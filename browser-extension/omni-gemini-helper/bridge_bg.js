(function (root) {
  'use strict';

  const D =
    root.GMAH_DEFAULTS ||
    (typeof require === 'function' ? require('./defaults.js') : null);

  const STORAGE_KEY = (D && D.STORAGE_KEY) || 'gmah_settings_v1';
  const PAIRING_STORAGE_KEY = 'gmah_omni_pairing_v1';
  const EXTENSION_VERSION = '2.3.3';
  const WS_HEARTBEAT_MS = 18000;
  const ACTIVE_TASK_WATCHDOG_MS = 1400;
  const DISPATCH_STAGGER_MS = 650;
  const NEW_TAB_READY_TIMEOUT_MS = 14000;
  const PAIR_SESSION_TTL_MS = 10 * 60 * 1000;

  /**
   * Self-contained MAIN-world shim injected into background Gemini tabs executing active tasks.
   * Chromium pauses window.requestAnimationFrame while document.hidden === true, which can leave
   * Angular/Lit streaming markdown chunks or turn-completion action bars queued in rAF until focused.
   */
  function pumpHiddenTabAnimationFrames() {
    try {
      if (!window.__gmahHiddenRafPatched__ && typeof window.requestAnimationFrame === 'function') {
        window.__gmahHiddenRafPatched__ = true;
        const origRaf = window.requestAnimationFrame.bind(window);
        const origCancel =
          typeof window.cancelAnimationFrame === 'function'
            ? window.cancelAnimationFrame.bind(window)
            : null;
        const fallbackTimers = new Map();
        window.requestAnimationFrame = function (cb) {
          if (typeof cb !== 'function') return origRaf(cb);
          let ran = false;
          let rafId = 0;
          const wrapped = (ts) => {
            if (ran) return;
            ran = true;
            const tid = fallbackTimers.get(rafId);
            if (tid !== undefined) {
              fallbackTimers.delete(rafId);
              clearTimeout(tid);
            }
            cb(ts);
          };
          rafId = origRaf(wrapped);
          if (document.hidden) {
            const tid = setTimeout(() => {
              fallbackTimers.delete(rafId);
              if (ran) return;
              ran = true;
              if (origCancel) {
                try { origCancel(rafId); } catch (_) {}
              }
              try {
                cb(typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
              } catch (_) {}
            }, 48);
            fallbackTimers.set(rafId, tid);
          }
          return rafId;
        };
        if (origCancel) {
          window.cancelAnimationFrame = function (id) {
            const tid = fallbackTimers.get(id);
            if (tid !== undefined) {
              fallbackTimers.delete(id);
              clearTimeout(tid);
            }
            return origCancel(id);
          };
        }
      }
      return { ok: true, hidden: Boolean(document.hidden) };
    } catch (_) {
      return { ok: false };
    }
  }

  function detectPlatformTag() {
    try {
      const ua = (typeof navigator !== 'undefined' && navigator.userAgent) ? String(navigator.userAgent) : '';
      if (/Windows/i.test(ua)) return 'win';
      if (/Macintosh|Mac OS X/i.test(ua)) return 'mac';
      if (/Linux/i.test(ua)) return 'linux';
    } catch (_) {}
    return 'pc';
  }

  function generateDefaultBrowserName() {
    const tag = detectPlatformTag();
    const rand = Math.random().toString(36).slice(2, 6).replace(/[^a-z0-9]/g, 'a') || '01';
    return `chrome-${tag}-${rand}`;
  }

  function isGeminiChatTabUrl(url) {
    return typeof url === 'string' && /^https:\/\/gemini\.google\.com(\/|$|\?)/i.test(url);
  }

  function buildWsEndpoint(hubUrl) {
    const clean = D && D.sanitizeHubUrl ? D.sanitizeHubUrl(hubUrl, '') : String(hubUrl || '').trim().replace(/\/+$/, '');
    if (!clean) return '';
    try {
      const u = new URL(clean);
      const wsProto = u.protocol === 'https:' ? 'wss:' : 'ws:';
      const basePath = u.pathname.replace(/\/+$/, '');
      // Route via /agent/ws?role=browser so standard omni-mcp Nginx WebSocket Upgrade rules work out-of-the-box
      return `${wsProto}//${u.host}${basePath}/agent/ws?role=browser`;
    } catch (_) {
      return '';
    }
  }

  function isLoopbackUrl(hubUrl) {
    try {
      const u = new URL(hubUrl);
      const h = (u.hostname || '').toLowerCase();
      return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
    } catch (_) {
      return false;
    }
  }

  function createOmniBgBridge(options) {
    const opts = options || {};
    const api = opts.chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
    const WS = opts.WebSocketImpl || (typeof WebSocket !== 'undefined' ? WebSocket : null);
    const fetchFn = opts.fetchImpl
      ? (...a) => opts.fetchImpl(...a)
      : (typeof fetch === 'function' ? (...a) => fetch(...a) : null);
    const rawTimers = opts.timers || {};
    const timers = {
      setTimeout: rawTimers.setTimeout ? (...a) => rawTimers.setTimeout(...a) : (...a) => setTimeout(...a),
      clearTimeout: rawTimers.clearTimeout ? (...a) => rawTimers.clearTimeout(...a) : (...a) => clearTimeout(...a),
      setInterval: rawTimers.setInterval ? (...a) => rawTimers.setInterval(...a) : (...a) => setInterval(...a),
      clearInterval: rawTimers.clearInterval ? (...a) => rawTimers.clearInterval(...a) : (...a) => clearInterval(...a)
    };
    const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : () => Date.now();
    const staggerMs = typeof opts.staggerMs === 'number' ? opts.staggerMs : DISPATCH_STAGGER_MS;

    let settings = D ? D.mergeSettings(null) : {
      omniBridgeEnabled: true,
      omniHubUrl: 'https://mcp.wmxs.cloud',
      omniBrowserName: 'chrome-gemini',
      omniToken: '',
      omniDefaultMcpApp: 'm2f',
      omniMaxParallelTabs: 3,
      omniAutoOpenTabs: true
    };

    let ws = null;
    let connState = 'disconnected'; // disconnected | connecting | connected | reconnecting | auth_error | pairing
    let lastError = '';
    let reconnectAttempt = 0;
    let reconnectTimer = null;
    let heartbeatTimer = null;
    let lastDispatchAt = 0;
    let allocLock = Promise.resolve();

    // Pairing state
    let pairingSession = null; // { code, pollToken, approveUrl, hubUrl, browserName, expiresAt, timerId }
    let pollInFlight = false;

    // Live tab & task state
    const tabCache = new Map(); // tabId -> TabInfo
    const reservedTabs = new Set(); // tabIds currently mid-allocation
    const taskToTab = new Map(); // taskId -> tabId
    const pendingTaskUpdates = new Map(); // taskId -> latest ws task_update payload (flushed on WS ready)
    let activeTaskWatchdogTimer = null;
    let watchdogInFlight = false;

    function loadSettings(cb) {
      if (!api || !api.storage || !api.storage.local) {
        if (cb) cb(settings);
        return;
      }
      api.storage.local.get([STORAGE_KEY], (res) => {
        const raw = res && res[STORAGE_KEY];
        let needsPersistUniqueName = false;
        if (raw && D && typeof D.mergeSettings === 'function') {
          settings = D.mergeSettings(raw);
        } else if (raw && typeof raw === 'object') {
          settings = Object.assign({}, settings, raw);
        } else {
          // First install on this Chrome profile: assign a unique per-PC browser name so multiple PCs never collide
          const uniqueName = generateDefaultBrowserName();
          settings = D && typeof D.mergeSettings === 'function'
            ? D.mergeSettings({ omniBrowserName: uniqueName })
            : Object.assign({}, settings, { omniBrowserName: uniqueName });
          needsPersistUniqueName = true;
        }
        if (needsPersistUniqueName && typeof api.storage.local.set === 'function') {
          api.storage.local.set({ [STORAGE_KEY]: settings }, () => {
            void (api.runtime && api.runtime.lastError);
            if (cb) cb(settings);
          });
          return;
        }
        if (cb) cb(settings);
      });
    }

    function saveSettingsPatch(patch, cb) {
      if (!api || !api.storage || !api.storage.local) {
        settings = D && D.mergeSettings ? D.mergeSettings(Object.assign({}, settings, patch)) : Object.assign({}, settings, patch);
        if (cb) cb(settings);
        return;
      }
      api.storage.local.get([STORAGE_KEY], (res) => {
        const base = (res && res[STORAGE_KEY]) || settings;
        const merged = D && D.mergeSettings
          ? D.mergeSettings(Object.assign({}, base, patch))
          : Object.assign({}, base, patch);
        settings = merged;
        if (typeof api.storage.local.set !== 'function') {
          if (cb) cb(merged);
          return;
        }
        api.storage.local.set({ [STORAGE_KEY]: merged }, () => {
          void (api.runtime && api.runtime.lastError);
          if (cb) cb(merged);
        });
      });
    }

    function queryGeminiTabs() {
      return new Promise((resolve) => {
        if (!api || !api.tabs || typeof api.tabs.query !== 'function') {
          resolve([]);
          return;
        }
        try {
          api.tabs.query({ url: 'https://gemini.google.com/*' }, (tabs) => {
            void (api.runtime && api.runtime.lastError);
            resolve(Array.isArray(tabs) ? tabs : []);
          });
        } catch (_) {
          resolve([]);
        }
      });
    }

    function sendTabMessage(tabId, msg, timeoutMs) {
      return new Promise((resolve) => {
        if (!api || !api.tabs || typeof api.tabs.sendMessage !== 'function') {
          resolve(null);
          return;
        }
        let settled = false;
        const limit = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 3500;
        const tid = timers.setTimeout(() => {
          if (!settled) {
            settled = true;
            resolve(null);
          }
        }, limit);
        try {
          api.tabs.sendMessage(tabId, msg, (resp) => {
            void (api.runtime && api.runtime.lastError);
            if (!settled) {
              settled = true;
              timers.clearTimeout(tid);
              resolve(resp || null);
            }
          });
        } catch (_) {
          if (!settled) {
            settled = true;
            timers.clearTimeout(tid);
            resolve(null);
          }
        }
      });
    }

    function injectScriptsIfNeeded(tabId) {
      return new Promise((resolve) => {
        if (!api || !api.scripting || typeof api.scripting.executeScript !== 'function') {
          resolve(false);
          return;
        }
        let settled = false;
        const tid = timers.setTimeout(() => {
          if (!settled) {
            settled = true;
            resolve(false);
          }
        }, 2500);
        try {
          if (typeof api.scripting.insertCSS === 'function') {
            api.scripting.insertCSS({ target: { tabId }, files: ['hud.css'] }, () => {
              void (api.runtime && api.runtime.lastError);
            });
          }
          api.scripting.executeScript(
            { target: { tabId }, files: ['defaults.js', 'hud.js', 'content.js', 'bridge_content.js'] },
            () => {
              const hadErr = Boolean(api.runtime && api.runtime.lastError);
              if (!settled) {
                settled = true;
                timers.clearTimeout(tid);
                resolve(!hadErr);
              }
            }
          );
        } catch (_) {
          if (!settled) {
            settled = true;
            timers.clearTimeout(tid);
            resolve(false);
          }
        }
      });
    }

    async function probeSingleTab(tab) {
      if (!tab || typeof tab.id !== 'number' || !isGeminiChatTabUrl(tab.url)) return null;
      let resp = await sendTabMessage(tab.id, { type: 'GMAH_OMNI_TAB_PROBE' }, 1800);
      if ((!resp || !resp.ok) && tab.status === 'complete' && !tab.discarded) {
        const injected = await injectScriptsIfNeeded(tab.id);
        if (injected) {
          resp = await sendTabMessage(tab.id, { type: 'GMAH_OMNI_TAB_PROBE' }, 1800);
        }
      }
      const st = (resp && resp.status) || {};
      if (st.non_chat) return null;
      const isReserved = reservedTabs.has(tab.id);
      const info = {
        tab_id: tab.id,
        window_id: typeof tab.windowId === 'number' ? tab.windowId : 0,
        conversation_id: String(st.conversation_id || ''),
        url: String(st.url || tab.url || ''),
        title: String(st.title || tab.title || 'Gemini'),
        active: Boolean(tab.active),
        busy: Boolean(st.busy || isReserved),
        has_draft: Boolean(st.has_draft),
        active_task_id: String(st.active_task_id || ''),
        detected_mode: String(st.detected_mode || ''),
        detected_model: String(st.detected_model || ''),
        breaker_tripped: Boolean(st.breaker_tripped),
        breaker_reason: String(st.breaker_reason || '')
      };
      tabCache.set(tab.id, info);
      return info;
    }

    function wakeHiddenTaskTab(tabId) {
      if (!api || !api.scripting || typeof api.scripting.executeScript !== 'function') return;
      if (typeof tabId !== 'number') return;
      try {
        const res = api.scripting.executeScript(
          {
            target: { tabId },
            world: 'MAIN',
            func: pumpHiddenTabAnimationFrames
          },
          () => {
            void (api.runtime && api.runtime.lastError);
          }
        );
        if (res && typeof res.catch === 'function') res.catch(() => {});
      } catch (_) {}
    }

    async function pollActiveTaskTabsOnce() {
      if (watchdogInFlight) return;
      if (taskToTab.size === 0) {
        stopActiveTaskWatchdog();
        return;
      }
      watchdogInFlight = true;
      pingServiceWorkerKeepAlive();
      try {
        const uniqueTabIds = Array.from(new Set(taskToTab.values()));
        for (let i = 0; i < uniqueTabIds.length; i++) {
          const tabId = uniqueTabIds[i];
          wakeHiddenTaskTab(tabId);
          await sendTabMessage(tabId, { type: 'GMAH_OMNI_TAB_PROBE', tick_progress: true }, 1800);
        }
      } catch (_) {
      } finally {
        watchdogInFlight = false;
        if (taskToTab.size === 0) {
          stopActiveTaskWatchdog();
        }
      }
    }

    function startActiveTaskWatchdog() {
      if (activeTaskWatchdogTimer !== null || taskToTab.size === 0) return;
      activeTaskWatchdogTimer = timers.setInterval(() => {
        pollActiveTaskTabsOnce();
      }, ACTIVE_TASK_WATCHDOG_MS);
    }

    function stopActiveTaskWatchdog() {
      if (activeTaskWatchdogTimer !== null) {
        timers.clearInterval(activeTaskWatchdogTimer);
        activeTaskWatchdogTimer = null;
      }
    }

    async function collectLiveGeminiTabs() {
      const rawTabs = await queryGeminiTabs();
      const probed = await Promise.all(rawTabs.map((t) => probeSingleTab(t)));
      const liveIds = new Set();
      const list = [];
      for (let i = 0; i < probed.length; i++) {
        if (probed[i]) {
          liveIds.add(probed[i].tab_id);
          list.push(probed[i]);
        }
      }
      for (const cachedId of Array.from(tabCache.keys())) {
        if (!liveIds.has(cachedId)) tabCache.delete(cachedId);
      }
      return list;
    }

    function sendWsJson(obj) {
      if (!ws || ws.readyState !== 1) return false;
      try {
        ws.send(JSON.stringify(obj));
        return true;
      } catch (_) {
        return false;
      }
    }

    function flushPendingTaskUpdates() {
      if (!ws || ws.readyState !== 1 || connState !== 'connected') return;
      for (const [taskId, payload] of Array.from(pendingTaskUpdates.entries())) {
        if (sendWsJson(payload)) {
          pendingTaskUpdates.delete(taskId);
        }
      }
    }

    async function pushTabsSync() {
      if (!ws || ws.readyState !== 1 || connState !== 'connected') return;
      const tabs = await collectLiveGeminiTabs();
      sendWsJson({
        type: 'tabs_sync',
        default_mcp_app: settings.omniDefaultMcpApp,
        max_parallel_tabs: settings.omniMaxParallelTabs,
        tabs
      });
    }

    function clearWsTimers() {
      if (heartbeatTimer) {
        timers.clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (reconnectTimer) {
        timers.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    }

    function closeSocket() {
      clearWsTimers();
      if (ws) {
        const old = ws;
        ws = null;
        try {
          old.onopen = null;
          old.onmessage = null;
          old.onerror = null;
          old.onclose = null;
          old.close();
        } catch (_) {}
      }
    }

    function scheduleReconnect() {
      if (reconnectTimer || !settings.omniBridgeEnabled) return;
      if (connState === 'auth_error' || connState === 'pairing') return;
      const delays = [1500, 3000, 6000, 12000, 18000];
      const delay = delays[Math.min(reconnectAttempt, delays.length - 1)];
      reconnectAttempt += 1;
      connState = 'reconnecting';
      reconnectTimer = timers.setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    }

    function shouldAutoConnect() {
      if (!settings.omniBridgeEnabled || !WS) return false;
      const wsUrl = buildWsEndpoint(settings.omniHubUrl);
      if (!wsUrl) return false;
      if (settings.omniToken && settings.omniToken.trim().length > 0) return true;
      // Allow tokenless attempt only against local loopback debug servers
      return isLoopbackUrl(settings.omniHubUrl);
    }

    function connect(force) {
      if (force) {
        reconnectAttempt = 0;
        if (connState === 'auth_error') connState = 'disconnected';
      }
      if (!shouldAutoConnect()) {
        closeSocket();
        if (connState !== 'pairing' && connState !== 'auth_error') {
          connState = 'disconnected';
        }
        return;
      }
      if (!force && ws && (ws.readyState === 0 || ws.readyState === 1)) {
        return;
      }

      closeSocket();
      const endpoint = buildWsEndpoint(settings.omniHubUrl);
      if (!endpoint) return;

      connState = 'connecting';
      let socket;
      try {
        socket = new WS(endpoint);
      } catch (err) {
        lastError = String((err && err.message) || err);
        scheduleReconnect();
        return;
      }
      ws = socket;

      socket.onopen = () => {
        if (ws !== socket || socket.readyState !== 1) return;
        sendWsJson({
          type: 'hello',
          role: 'browser',
          name: settings.omniBrowserName || 'chrome-gemini',
          platform: detectPlatformTag(),
          token: settings.omniToken || '',
          version: EXTENSION_VERSION,
          default_mcp_app: settings.omniDefaultMcpApp || 'm2f',
          max_parallel_tabs: settings.omniMaxParallelTabs || 3,
          tabs: Array.from(tabCache.values())
        });
      };

      socket.onmessage = (ev) => {
        if (ws !== socket) return;
        let msg = null;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data || ''));
        } catch (_) {
          return;
        }
        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'ready') {
          connState = 'connected';
          lastError = '';
          reconnectAttempt = 0;
          if (heartbeatTimer) timers.clearInterval(heartbeatTimer);
          heartbeatTimer = timers.setInterval(async () => {
            if (ws !== socket || socket.readyState !== 1) return;
            const tabs = await collectLiveGeminiTabs();
            sendWsJson({
              type: 'heartbeat',
              default_mcp_app: settings.omniDefaultMcpApp,
              max_parallel_tabs: settings.omniMaxParallelTabs,
              tabs
            });
          }, WS_HEARTBEAT_MS);
          flushPendingTaskUpdates();
          pushTabsSync().catch(() => {});
          return;
        }

        if (msg.type === 'reject') {
          lastError = String(msg.error || '鉴权被拒绝');
          connState = 'auth_error';
          closeSocket();
          return;
        }

        if (msg.type === 'request' && msg.id && msg.method) {
          handleServerRpc(msg.id, msg.method, msg.params || {});
        }
      };

      socket.onerror = () => {
        // Detailed reconnect handled in onclose
      };

      socket.onclose = () => {
        if (ws !== socket) return;
        ws = null;
        if (heartbeatTimer) {
          timers.clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (connState !== 'auth_error' && connState !== 'pairing') {
          scheduleReconnect();
        }
      };
    }

    function waitMs(ms) {
      return new Promise((resolve) => timers.setTimeout(resolve, ms));
    }

    function createBackgroundGeminiTab() {
      return new Promise((resolve, reject) => {
        if (!api || !api.tabs || typeof api.tabs.create !== 'function') {
          reject(new Error('浏览器不支持自动新建标签页 API'));
          return;
        }
        api.tabs.create({ url: 'https://gemini.google.com/app', active: false }, (tab) => {
          const err = api.runtime && api.runtime.lastError;
          if (err || !tab || typeof tab.id !== 'number') {
            reject(new Error((err && err.message) || '创建后台 Gemini 标签页失败'));
            return;
          }
          if (typeof api.tabs.update === 'function') {
            try {
              api.tabs.update(tab.id, { autoDiscardable: false }, () => {
                void (api.runtime && api.runtime.lastError);
              });
            } catch (_) {}
          }
          resolve(tab);
        });
      });
    }

    async function waitForTabReady(tabId, timeoutMs) {
      const deadline = nowFn() + (timeoutMs || NEW_TAB_READY_TIMEOUT_MS);
      let injectedOnce = false;
      while (nowFn() < deadline) {
        const resp = await sendTabMessage(tabId, { type: 'GMAH_OMNI_TAB_PROBE' }, 1200);
        if (resp && resp.ok && resp.status && !resp.status.non_chat) {
          return resp.status;
        }
        if (!injectedOnce && api && api.tabs && typeof api.tabs.get === 'function') {
          const tabObj = await new Promise((r) => {
            api.tabs.get(tabId, (t) => {
              void (api.runtime && api.runtime.lastError);
              r(t || null);
            });
          });
          if (tabObj && tabObj.status === 'complete') {
            injectedOnce = true;
            await injectScriptsIfNeeded(tabId);
          }
        }
        await waitMs(350);
      }
      throw new Error(`新建的 Gemini 标签页 (#${tabId}) 在 14 秒内未能加载就绪`);
    }

    function allocateAndDispatch(params) {
      const next = allocLock.then(() => doAllocateAndDispatch(params));
      allocLock = next.catch(() => {});
      return next;
    }

    async function doAllocateAndDispatch(params) {
      const taskId = String((params && params.task_id) || '').trim();
      if (!taskId) {
        return { accepted: false, error: '缺少 task_id' };
      }

      // Human-like anti-risk-control stagger across concurrent parallel tasks
      const elapsedSinceLast = nowFn() - lastDispatchAt;
      if (lastDispatchAt > 0 && elapsedSinceLast < staggerMs) {
        await waitMs(staggerMs - elapsedSinceLast);
      }

      const tabs = await collectLiveGeminiTabs();
      const maxParallel = Math.max(1, Number(settings.omniMaxParallelTabs) || 3);
      const busyCount = tabs.filter((t) => t.busy || Boolean(t.active_task_id)).length;
      if (busyCount >= maxParallel) {
        return {
          accepted: false,
          error: `当前已有 ${busyCount} 个并行 Gemini 标签页在运行，已达扩展设定的并行上限 (${maxParallel})`
        };
      }

      let targetTabId = 0;
      const requestedTabId = Number(params.tab_id) || 0;

      if (requestedTabId > 0) {
        const hit = tabs.find((t) => t.tab_id === requestedTabId);
        if (!hit) {
          return { accepted: false, error: `未找到指定的 Gemini 标签页 tab#${requestedTabId}` };
        }
        if (hit.busy) {
          return { accepted: false, error: `指定的标签页 tab#${requestedTabId} 当前正忙` };
        }
        if (hit.has_draft) {
          return { accepted: false, error: `指定的标签页 tab#${requestedTabId} 含有未发送用户草稿，拒绝覆盖` };
        }
        if (hit.breaker_tripped) {
          return { accepted: false, error: `指定的标签页 tab#${requestedTabId} 已触发安全熔断` };
        }
        targetTabId = hit.tab_id;
      } else {
        if (!params.new_tab) {
          // Prefer a fresh /app landing idle tab first, then any idle draft-free tab
          const idleTabs = tabs.filter(
            (t) => !t.busy && !t.has_draft && !t.breaker_tripped && !reservedTabs.has(t.tab_id)
          );
          const landing = idleTabs.find((t) => t.conversation_id === 'landing');
          if (landing) {
            targetTabId = landing.tab_id;
          } else if (idleTabs.length > 0) {
            targetTabId = idleTabs[0].tab_id;
          }
        }

        if (targetTabId === 0) {
          if (!settings.omniAutoOpenTabs && !params.new_tab) {
            return {
              accepted: false,
              error: '没有空闲且无草稿的 Gemini 标签页（可在扩展设置开启「后台自动新建 /app 标签页」或传 new_tab=true）'
            };
          }
          const created = await createBackgroundGeminiTab();
          targetTabId = created.id;
          reservedTabs.add(targetTabId);
          try {
            await waitForTabReady(targetTabId, NEW_TAB_READY_TIMEOUT_MS);
          } catch (err) {
            reservedTabs.delete(targetTabId);
            return { accepted: false, error: String((err && err.message) || err) };
          }
        }
      }

      reservedTabs.add(targetTabId);
      taskToTab.set(taskId, targetTabId);
      lastDispatchAt = nowFn();
      wakeHiddenTaskTab(targetTabId);
      startActiveTaskWatchdog();

      try {
        const dispatchPayload = Object.assign({}, params, {
          mcp_app:
            typeof params.mcp_app === 'string' && params.mcp_app.trim()
              ? params.mcp_app.trim().replace(/^@+/, '')
              : settings.omniDefaultMcpApp || '',
          default_mode: settings.omniDefaultMode || '',
          default_model: settings.omniDefaultModel || '',
          default_thinking_level: settings.omniDefaultThinkingLevel || ''
        });
        const resp = await sendTabMessage(
          targetTabId,
          { type: 'GMAH_OMNI_DISPATCH', params: dispatchPayload },
          15000
        );
        reservedTabs.delete(targetTabId);
        if (!resp || !resp.accepted) {
          taskToTab.delete(taskId);
          if (taskToTab.size === 0) stopActiveTaskWatchdog();
          return {
            accepted: false,
            error: (resp && resp.error) || `向标签页 tab#${targetTabId} 投递任务超时`
          };
        }
        pushTabsSync();
        return {
          accepted: true,
          tab_id: targetTabId,
          conversation_id: resp.conversation_id || '',
          conversation_url: resp.conversation_url || '',
          state: resp.state || 'running'
        };
      } catch (err) {
        reservedTabs.delete(targetTabId);
        taskToTab.delete(taskId);
        if (taskToTab.size === 0) stopActiveTaskWatchdog();
        return { accepted: false, error: String((err && err.message) || err) };
      }
    }

    async function handleCancelTask(params) {
      const taskId = String((params && params.task_id) || '').trim();
      if (!taskId) return { cancelled: false, error: '缺少 task_id' };
      const tabId = taskToTab.get(taskId);
      if (typeof tabId === 'number') {
        const resp = await sendTabMessage(tabId, { type: 'GMAH_OMNI_CANCEL', task_id: taskId }, 3500);
        taskToTab.delete(taskId);
        if (taskToTab.size === 0) stopActiveTaskWatchdog();
        pushTabsSync();
        return resp || { cancelled: true };
      }
      // Fallback: broadcast cancel by task_id across Gemini tabs
      const tabs = await queryGeminiTabs();
      for (let i = 0; i < tabs.length; i++) {
        if (tabs[i] && typeof tabs[i].id === 'number') {
          await sendTabMessage(tabs[i].id, { type: 'GMAH_OMNI_CANCEL', task_id: taskId }, 1500);
        }
      }
      pushTabsSync();
      return { cancelled: true };
    }

    async function handleServerRpc(reqId, method, params) {
      try {
        if (method === 'list_tabs') {
          const tabs = await collectLiveGeminiTabs();
          sendWsJson({ type: 'response', id: reqId, result: { tabs } });
          return;
        }
        if (method === 'dispatch_task') {
          const result = await allocateAndDispatch(params);
          sendWsJson({ type: 'response', id: reqId, result });
          return;
        }
        if (method === 'cancel_task') {
          const result = await handleCancelTask(params);
          sendWsJson({ type: 'response', id: reqId, result });
          return;
        }
        sendWsJson({ type: 'response', id: reqId, error: `未知的浏览器指令 ${method}` });
      } catch (err) {
        sendWsJson({
          type: 'response',
          id: reqId,
          error: String((err && err.message) || err)
        });
      }
    }

    function cancelActivePairing(keepStorage) {
      if (pairingSession && pairingSession.timerId) {
        timers.clearInterval(pairingSession.timerId);
      }
      pairingSession = null;
      if (!keepStorage && api && api.storage && api.storage.local && typeof api.storage.local.remove === 'function') {
        try {
          api.storage.local.remove([PAIRING_STORAGE_KEY], () => {
            void (api.runtime && api.runtime.lastError);
          });
        } catch (_) {}
      }
    }

    function persistPairingSession(session) {
      if (!api || !api.storage || !api.storage.local || typeof api.storage.local.set !== 'function') return;
      try {
        api.storage.local.set(
          {
            [PAIRING_STORAGE_KEY]: {
              code: session.code,
              pollToken: session.pollToken,
              approveUrl: session.approveUrl,
              hubUrl: session.hubUrl,
              browserName: session.browserName,
              expiresAt: session.expiresAt
            }
          },
          () => {
            void (api.runtime && api.runtime.lastError);
          }
        );
      } catch (_) {}
    }

    function pingServiceWorkerKeepAlive() {
      if (api && api.runtime && typeof api.runtime.getPlatformInfo === 'function') {
        try {
          api.runtime.getPlatformInfo(() => {
            void (api.runtime && api.runtime.lastError);
          });
        } catch (_) {}
      }
    }

    async function pollPairingOnce(session) {
      if (!session || pairingSession !== session || !fetchFn || pollInFlight) return false;
      if (session.expiresAt && nowFn() > session.expiresAt) {
        cancelActivePairing();
        connState = 'disconnected';
        lastError = '配对码已过期';
        return false;
      }
      pollInFlight = true;
      pingServiceWorkerKeepAlive();
      try {
        const pollResp = await fetchFn(`${session.hubUrl}/agent/pair/poll`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: session.code, poll_token: session.pollToken })
        });
        const pollData = await pollResp.json();
        if (pairingSession !== session || !pollData) return false;

        if (pollData.status === 'approved' && pollData.token) {
          cancelActivePairing();
          await new Promise((resolve) => {
            saveSettingsPatch(
              {
                omniBridgeEnabled: true,
                omniHubUrl: session.hubUrl,
                omniBrowserName: pollData.name || session.browserName,
                omniToken: pollData.token
              },
              () => {
                connect(true);
                resolve();
              }
            );
          });
          return true;
        }
        if (pollData.status === 'rejected' || pollData.status === 'expired') {
          cancelActivePairing();
          connState = 'disconnected';
          lastError = pollData.status === 'rejected' ? '配对请求已被管理员拒绝' : '配对码已过期';
          return false;
        }
      } catch (_) {
        // Transient network blip during polling; retry on next tick
      } finally {
        pollInFlight = false;
      }
      return false;
    }

    function attachPairingPolling(session) {
      pairingSession = session;
      connState = 'pairing';
      session.timerId = timers.setInterval(() => pollPairingOnce(session), 2000);
    }

    function resumePersistedPairingIfAny(cb) {
      if (pairingSession) {
        pollPairingOnce(pairingSession).finally(() => {
          if (cb) cb(true);
        });
        return;
      }
      if (!api || !api.storage || !api.storage.local) {
        if (cb) cb(false);
        return;
      }
      api.storage.local.get([PAIRING_STORAGE_KEY], (res) => {
        const saved = res && res[PAIRING_STORAGE_KEY];
        if (
          !saved ||
          typeof saved !== 'object' ||
          !saved.code ||
          !saved.pollToken ||
          !saved.hubUrl ||
          (saved.expiresAt && nowFn() > saved.expiresAt)
        ) {
          if (saved && typeof api.storage.local.remove === 'function') {
            api.storage.local.remove([PAIRING_STORAGE_KEY], () => {});
          }
          if (cb) cb(false);
          return;
        }
        if (settings.omniToken && connState === 'connected') {
          if (typeof api.storage.local.remove === 'function') {
            api.storage.local.remove([PAIRING_STORAGE_KEY], () => {});
          }
          if (cb) cb(false);
          return;
        }
        const resumed = {
          code: String(saved.code),
          pollToken: String(saved.pollToken),
          approveUrl: String(saved.approveUrl || ''),
          hubUrl: String(saved.hubUrl),
          browserName: String(saved.browserName || settings.omniBrowserName || 'chrome-gemini'),
          expiresAt: Number(saved.expiresAt) || (nowFn() + PAIR_SESSION_TTL_MS),
          timerId: null
        };
        attachPairingPolling(resumed);
        pollPairingOnce(resumed).finally(() => {
          if (cb) cb(true);
        });
      });
    }

    async function startPairing(rawHubUrl, rawBrowserName) {
      if (!fetchFn) {
        throw new Error('当前环境不支持 fetch');
      }
      const hubUrl = D && D.sanitizeHubUrl ? D.sanitizeHubUrl(rawHubUrl || settings.omniHubUrl, '') : String(rawHubUrl || '').trim();
      const browserName = D && D.sanitizeBrowserName
        ? D.sanitizeBrowserName(rawBrowserName || settings.omniBrowserName, 'chrome-gemini')
        : 'chrome-gemini';
      if (!hubUrl) {
        throw new Error('请先填写有效的 Omni-MCP Hub 地址');
      }

      cancelActivePairing();
      closeSocket();
      connState = 'pairing';
      lastError = '';

      const resp = await fetchFn(`${hubUrl}/agent/pair/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: browserName, os: 'chrome-extension' })
      });
      let data = null;
      try {
        data = await resp.json();
      } catch (_) {}
      if (!resp.ok || !data || !data.code || !data.poll_token) {
        connState = 'disconnected';
        const msg = (data && data.error) || `HTTP ${resp.status}`;
        lastError = msg;
        throw new Error(msg);
      }

      const approveUrl = data.approve_url || `${hubUrl}/agents?code=${encodeURIComponent(data.code)}`;
      if (api && api.tabs && typeof api.tabs.create === 'function') {
        try {
          api.tabs.create({ url: approveUrl, active: true }, () => {
            void (api.runtime && api.runtime.lastError);
          });
        } catch (_) {}
      }

      const session = {
        code: data.code,
        pollToken: data.poll_token,
        approveUrl,
        hubUrl,
        browserName,
        expiresAt: nowFn() + ((Number(data.expires_in) > 0 ? Number(data.expires_in) * 1000 : PAIR_SESSION_TTL_MS)),
        timerId: null
      };
      persistPairingSession(session);
      attachPairingPolling(session);

      return {
        ok: true,
        code: session.code,
        approve_url: approveUrl
      };
    }

    function getBridgeStatus() {
      return {
        state: connState,
        connected: connState === 'connected',
        enabled: Boolean(settings.omniBridgeEnabled),
        hub_url: settings.omniHubUrl,
        browser_name: settings.omniBrowserName,
        default_mcp_app: settings.omniDefaultMcpApp,
        max_parallel_tabs: settings.omniMaxParallelTabs,
        has_token: Boolean(settings.omniToken),
        tab_count: tabCache.size,
        active_tasks: taskToTab.size,
        pairing_code: pairingSession ? pairingSession.code : '',
        approve_url: pairingSession ? pairingSession.approveUrl : '',
        last_error: lastError
      };
    }

    function handleRuntimeMessage(msg, sender, sendResponse) {
      if (!msg || typeof msg !== 'object') return false;
      const tabId = sender && sender.tab && sender.tab.id;

      if (msg.type === 'GMAH_OMNI_TAB_STATUS' && typeof tabId === 'number' && msg.status) {
        const st = msg.status;
        if (!st.non_chat) {
          tabCache.set(tabId, {
            tab_id: tabId,
            window_id: (sender.tab && sender.tab.windowId) || 0,
            conversation_id: String(st.conversation_id || ''),
            url: String(st.url || (sender.tab && sender.tab.url) || ''),
            title: String(st.title || (sender.tab && sender.tab.title) || 'Gemini'),
            active: Boolean(sender.tab && sender.tab.active),
            busy: Boolean(st.busy || reservedTabs.has(tabId)),
            has_draft: Boolean(st.has_draft),
            active_task_id: String(st.active_task_id || ''),
            detected_mode: String(st.detected_mode || ''),
            detected_model: String(st.detected_model || ''),
            breaker_tripped: Boolean(st.breaker_tripped),
            breaker_reason: String(st.breaker_reason || '')
          });
          if (ws && ws.readyState === 1 && connState === 'connected') {
            sendWsJson({
              type: 'tabs_sync',
              tabs: Array.from(tabCache.values())
            });
          }
        }
        if (typeof sendResponse === 'function') sendResponse({ ok: true });
        return false;
      }

      if (msg.type === 'GMAH_OMNI_TASK_UPDATE' && msg.task_id) {
        const terminal =
          msg.state === 'completed' || msg.state === 'failed' || msg.state === 'cancelled';
        if (terminal) {
          taskToTab.delete(msg.task_id);
          if (taskToTab.size === 0) stopActiveTaskWatchdog();
        }
        const wireMsg = {
          type: 'task_update',
          task_id: msg.task_id,
          state: msg.state || 'running',
          tab_id: typeof tabId === 'number' ? tabId : (msg.tab_id || 0),
          conversation_id: msg.conversation_id || '',
          conversation_url: msg.conversation_url || '',
          detected_model: msg.detected_model || '',
          allow_clicks: Number(msg.allow_clicks) || 0,
          continue_clicks: Number(msg.continue_clicks) || 0,
          response_text: msg.response_text || '',
          error: msg.error || ''
        };
        if (!sendWsJson(wireMsg)) {
          // Buffer terminal or latest update so WS reconnect delivers it without data loss
          pendingTaskUpdates.set(msg.task_id, wireMsg);
          ensureConnected();
        }
        if (typeof sendResponse === 'function') sendResponse({ ok: true });
        return false;
      }

      if (msg.type === 'GMAH_OMNI_GET_STATUS') {
        resumePersistedPairingIfAny(() => {
          if (typeof sendResponse === 'function') sendResponse({ ok: true, status: getBridgeStatus() });
        });
        return true;
      }

      if (msg.type === 'GMAH_OMNI_RECONNECT') {
        loadSettings(() => {
          resumePersistedPairingIfAny((wasPairing) => {
            if (!wasPairing || settings.omniToken) {
              connect(true);
            }
            if (typeof sendResponse === 'function') sendResponse({ ok: true, status: getBridgeStatus() });
          });
        });
        return true;
      }

      if (msg.type === 'GMAH_OMNI_PAIR_START') {
        startPairing(msg.hub_url, msg.browser_name).then(
          (res) => {
            if (typeof sendResponse === 'function') sendResponse(Object.assign({ status: getBridgeStatus() }, res));
          },
          (err) => {
            if (typeof sendResponse === 'function') {
              sendResponse({
                ok: false,
                error: String((err && err.message) || err),
                status: getBridgeStatus()
              });
            }
          }
        );
        return true;
      }

      return false;
    }

    function handleTabRemoved(tabId) {
      tabCache.delete(tabId);
      reservedTabs.delete(tabId);
      for (const [taskId, mappedTabId] of Array.from(taskToTab.entries())) {
        if (mappedTabId === tabId) {
          taskToTab.delete(taskId);
          if (taskToTab.size === 0) stopActiveTaskWatchdog();
          const abortMsg = {
            type: 'task_update',
            task_id: taskId,
            state: 'failed',
            tab_id: tabId,
            error: '执行该任务的 Gemini 浏览器标签页已被关闭'
          };
          if (!sendWsJson(abortMsg)) {
            pendingTaskUpdates.set(taskId, abortMsg);
          }
        }
      }
      if (ws && ws.readyState === 1 && connState === 'connected') {
        sendWsJson({ type: 'tabs_sync', tabs: Array.from(tabCache.values()) });
      }
    }

    function handleStorageChanged(changes, area) {
      if (area !== 'local' || !changes || !changes[STORAGE_KEY]) return;
      const nextRaw = changes[STORAGE_KEY].newValue;
      const prevUrl = settings.omniHubUrl;
      const prevToken = settings.omniToken;
      const prevName = settings.omniBrowserName;
      const prevEnabled = settings.omniBridgeEnabled;

      settings = D && D.mergeSettings ? D.mergeSettings(nextRaw) : Object.assign({}, settings, nextRaw);
      if (!settings.omniBridgeEnabled) {
        cancelActivePairing();
        closeSocket();
        connState = 'disconnected';
        return;
      }
      if (
        prevEnabled !== settings.omniBridgeEnabled ||
        prevUrl !== settings.omniHubUrl ||
        prevToken !== settings.omniToken ||
        prevName !== settings.omniBrowserName
      ) {
        connect(true);
      } else {
        pushTabsSync();
      }
    }

    function ensureConnected() {
      resumePersistedPairingIfAny();
      if (connState === 'pairing' || connState === 'auth_error') return;
      if (!ws || (ws.readyState !== 0 && ws.readyState !== 1)) {
        connect(false);
      }
    }

    function init() {
      loadSettings(() => {
        resumePersistedPairingIfAny((resumed) => {
          if (!resumed || settings.omniToken) {
            connect(false);
          }
        });
      });
    }

    function destroy() {
      cancelActivePairing(true);
      stopActiveTaskWatchdog();
      closeSocket();
      connState = 'disconnected';
    }

    return {
      init,
      destroy,
      connect,
      ensureConnected,
      startPairing,
      cancelActivePairing,
      getBridgeStatus,
      handleRuntimeMessage,
      handleTabRemoved,
      handleStorageChanged,
      collectLiveGeminiTabs,
      allocateAndDispatch
    };
  }

  const api = {
    createOmniBgBridge,
    buildWsEndpoint,
    isLoopbackUrl
  };

  root.GMAH_OMNI_BG = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
