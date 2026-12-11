'use strict';

const assert = require('assert');
const D = require('../defaults.js');
const E = require('../content.js');
const { createOmniContentBridge, findMentionOption, extractLiveThinkingProgress, hasTurnCompletionActions } = require('../bridge_content.js');
const { createOmniBgBridge, mainWorldDispatchStep, buildWsEndpoint } = require('../bridge_bg.js');

function makeSimpleElement(tag, props) {
  const attrs = new Map();
  const children = [];
  const el = {
    nodeType: 1,
    tagName: String(tag || 'DIV').toUpperCase(),
    className: '',
    textContent: '',
    innerText: '',
    disabled: false,
    hidden: false,
    isConnected: true,
    parentElement: null,
    parentNode: null,
    children,
    style: { display: 'block', visibility: 'visible' },
    classList: {
      remove(cls) {
        el.className = String(el.className || '')
          .split(/\s+/)
          .filter((c) => c && c !== cls)
          .join(' ');
      },
      add(cls) {
        const set = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
        set.add(cls);
        el.className = Array.from(set).join(' ');
      }
    },
    getAttribute(k) {
      if (k === 'class') return el.className;
      return attrs.has(k) ? attrs.get(k) : null;
    },
    setAttribute(k, v) {
      if (k === 'class') el.className = String(v);
      else attrs.set(k, String(v));
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    getBoundingClientRect() {
      return { left: 20, top: 20, width: 160, height: 42, right: 180, bottom: 62 };
    },
    getClientRects() {
      return [{ width: 160, height: 42 }];
    },
    appendChild(child) {
      if (child) {
        child.parentElement = el;
        child.parentNode = el;
        children.push(child);
      }
      return child;
    },
    closest() {
      return null;
    },
    focus() {},
    click() {
      if (typeof el.onclick === 'function') el.onclick();
    },
    dispatchEvent(ev) {
      if (ev && ev.type === 'input' && typeof el.oninput === 'function') el.oninput(ev);
      return true;
    },
    querySelectorAll() {
      return [];
    },
    querySelector() {
      return null;
    }
  };
  Object.assign(el, props || {});
  if (el.attrs && typeof el.attrs === 'object') {
    for (const [k, v] of Object.entries(el.attrs)) attrs.set(k, String(v));
  }
  return el;
}

function runTests(test) {
  test('omni defaults: sanitizes Hub URL, browser name, @MCP app name, and builds /agent/ws?role=browser endpoint', () => {
    assert.strictEqual(D.DEFAULT_SETTINGS.omniHubUrl, '');
    assert.strictEqual(D.DEFAULT_SETTINGS.omniDefaultMcpApp, 'omni-mcp');
    assert.strictEqual(D.sanitizeHubUrl('https://mcp.example.com/mcp/'), 'https://mcp.example.com');
    assert.strictEqual(D.sanitizeHubUrl('http://127.0.0.1:8485/'), 'http://127.0.0.1:8485');
    assert.strictEqual(D.sanitizeBrowserName('Local'), 'chrome-gemini');
    assert.strictEqual(D.sanitizeBrowserName('My_Office PC!'), 'my-office-pc');
    assert.strictEqual(D.sanitizeMcpAppName('@@omni-mcp '), 'omni-mcp');
    assert.strictEqual(
      buildWsEndpoint('https://mcp.example.com/mcp'),
      'wss://mcp.example.com/agent/ws?role=browser'
    );
    assert.strictEqual(
      buildWsEndpoint('http://127.0.0.1:8485'),
      'ws://127.0.0.1:8485/agent/ws?role=browser'
    );

    const merged = D.mergeSettings({
      omniHubUrl: 'mcp.example.com/mcp',
      omniBrowserName: '99-win',
      omniDefaultMcpApp: '@omni-mcp',
      omniMaxParallelTabs: 99
    });
    assert.strictEqual(merged.omniHubUrl, 'https://mcp.example.com');
    assert.strictEqual(merged.omniBrowserName, 'chrome-99-win');
    assert.strictEqual(merged.omniDefaultMcpApp, 'omni-mcp');
    assert.strictEqual(merged.omniMaxParallelTabs, 8);
  });

  test('content bridge: refuses overwriting tabs that hold unsent user text or attachment drafts (Web2Term guard)', async () => {
    const editor = makeSimpleElement('DIV', {
      className: 'ql-editor textarea new-input-ui',
      innerText: '用户正在写一半的提示词',
      textContent: '用户正在写一半的提示词',
      attrs: { contenteditable: 'true', role: 'textbox' }
    });
    const doc = {
      nodeType: 9,
      title: 'Gemini',
      body: {
        nodeType: 1,
        querySelectorAll(sel) {
          if (sel.includes('ql-editor') || sel.includes('contenteditable')) return [editor];
          return [];
        }
      }
    };
    const win = {
      location: { href: 'https://gemini.google.com/app', hostname: 'gemini.google.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
    };

    const bridge = createOmniContentBridge({ doc, win, sendToBackground() {} });
    const status = bridge.getTabStatus();
    assert.strictEqual(status.has_draft, true, 'must detect user unsent text draft');

    const res = await bridge.dispatchTask({ task_id: 'gwt_1', prompt: '执行子任务' });
    assert.strictEqual(res.accepted, false);
    assert.ok(res.error.includes('草稿'), `expected draft protection error, got: ${res.error}`);
  });

  test('content bridge: triggers @omni-mcp autocomplete chip, preserves chip on prompt append, and completes after 【任务完成】', async () => {
    const sentBgMessages = [];
    let currentNow = 10000;
    let overlayVisible = false;
    let chipInserted = false;
    let stopVisible = false;
    const assistantTurns = [];

    const mentionItem = makeSimpleElement('MAT-OPTION', {
      innerText: '@omni-mcp',
      textContent: '@omni-mcp',
      attrs: { role: 'option' },
      onclick() {
        chipInserted = true;
        overlayVisible = false;
        editor.children.length = 0;
        const chipNode = makeSimpleElement('SPAN', { className: 'connected-app-chip', textContent: '@omni-mcp' });
        editor.appendChild(chipNode);
        editor.textContent = '@omni-mcp';
        editor.innerText = '@omni-mcp';
      }
    });

    const overlayPane = makeSimpleElement('DIV', {
      className: 'cdk-overlay-pane',
      querySelectorAll(sel) {
        if (overlayVisible && sel.includes('mat-option')) return [mentionItem];
        return [];
      }
    });

    const editor = makeSimpleElement('DIV', {
      className: 'ql-editor textarea new-input-ui',
      attrs: { contenteditable: 'true', role: 'textbox' },
      oninput() {
        if (String(editor.textContent || '').startsWith('@omni-mcp') && !chipInserted) {
          overlayVisible = true;
        }
      }
    });

    let sendClicked = false;
    const sendBtn = makeSimpleElement('BUTTON', {
      className: 'send-button',
      attrs: { 'aria-label': 'Send message' },
      onclick() {
        sendClicked = true;
        stopVisible = true;
        win.location.href = 'https://gemini.google.com/app/chat_parallel_01';
      }
    });

    const stopBtn = makeSimpleElement('BUTTON', {
      className: 'stop-button',
      attrs: { 'aria-label': 'Stop response' }
    });

    const doc = {
      nodeType: 9,
      title: 'Gemini',
      createElement: (t) => makeSimpleElement(t),
      createTextNode: (txt) => {
        editor.textContent = (editor.textContent || '') + txt;
        editor.innerText = editor.textContent;
        return { nodeType: 3, textContent: txt };
      },
      execCommand(cmd, _ui, val) {
        if (cmd === 'insertText') {
          editor.textContent = (editor.textContent || '') + val;
          editor.innerText = editor.textContent;
          if (val === '@omni-mcp') overlayVisible = true;
          return true;
        }
        return false;
      },
      createRange: () => ({ selectNodeContents() {}, collapse() {} }),
      body: {
        nodeType: 1,
        querySelectorAll(sel) {
          if (sel.includes('cdk-overlay-pane')) return overlayVisible ? [overlayPane] : [];
          if (sel.includes('ql-editor') || sel.includes('contenteditable')) return [editor];
          if (sel.includes('stop-button') || (sel.includes('stop') && !sel.includes('send-button,'))) {
            return stopVisible ? [stopBtn] : [];
          }
          if (sel.includes('send-button')) return !stopVisible ? [sendBtn] : [];
          if (sel.includes('model-response')) return assistantTurns;
          return [];
        }
      }
    };

    const win = {
      location: { href: 'https://gemini.google.com/app', hostname: 'gemini.google.com' },
      getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
    };

    const mockEngine = {
      stats: { allowCount: 1, continueCount: 0 },
      settings: { idleSettleMs: 1200 },
      circuitBreaker: { tripped: false },
      isGenerating: false,
      detectedModel: '2.5 Pro',
      logs: [],
      addLog(m) {
        this.logs.push(m);
      },
      scan() {}
    };

    const bridge = createOmniContentBridge({
      doc,
      win,
      now: () => currentNow,
      engine: mockEngine,
      sendToBackground(msg) {
        sentBgMessages.push(msg);
      }
    });

    const dispRes = await bridge.dispatchTask({
      task_id: 'gwt_parallel_01',
      mcp_app: 'omni-mcp',
      use_mention: true,
      prompt: '重构 auth 模块并写入检查点'
    });

    assert.strictEqual(dispRes.accepted, true, `dispatch failed: ${JSON.stringify(dispRes)}`);
    assert.strictEqual(mockEngine.omniManagedTaskActive, true, 'bridge must mark managed turns against generic stall auto-recovery');
    assert.strictEqual(dispRes.mention_chip_selected, true, 'must select @omni-mcp Connected App chip');
    assert.strictEqual(sendClicked, true, 'must click Send button');
    assert.strictEqual(editor.children.length >= 1, true, 'must preserve chip child node when appending prompt');
    assert.ok(editor.textContent.includes('重构 auth 模块'), 'prompt body must be appended after @omni-mcp chip');

    // Simulate KenEasy auto-clicking 2 MCP "Always Allow" confirmations while tool executes
    mockEngine.stats.allowCount = 3;
    currentNow += 1000;
    bridge.checkActiveTaskProgress();

    // Simulate Gemini finishing stream with 【任务完成】
    stopVisible = false;
    assistantTurns.push(
      makeSimpleElement('MODEL-RESPONSE', {
        innerText: '已通过 omni-mcp 完成重构并通过单测。\n【任务完成】',
        textContent: '已通过 omni-mcp 完成重构并通过单测。\n【任务完成】'
      })
    );
    currentNow += 500;
    bridge.checkActiveTaskProgress(); // Sees new turn, starts settle timer
    currentNow += 1500;
    bridge.checkActiveTaskProgress(); // Passes settle gate -> completed!

    const completedMsg = sentBgMessages.find(
      (m) => m.type === 'GMAH_OMNI_TASK_UPDATE' && m.state === 'completed'
    );
    assert.ok(completedMsg, 'must emit completed GMAH_OMNI_TASK_UPDATE');
    assert.strictEqual(completedMsg.task_id, 'gwt_parallel_01');
    assert.strictEqual(completedMsg.allow_clicks, 2, 'must report exact delta of auto-allow clicks');
    assert.strictEqual(completedMsg.conversation_id, 'chat:chat_parallel_01');
    assert.ok(completedMsg.response_text.includes('【任务完成】'));
    assert.strictEqual(mockEngine.omniManagedTaskActive, false, 'completion must release stall-recovery suppression');
    bridge.destroy();
  });

  test('content bridge: a requested Chat/Task mode must be confirmed before any prompt is sent', async () => {
    let timerId = 0;
    const editor = makeSimpleElement('DIV', {
      className: 'ql-editor textarea new-input-ui',
      attrs: { contenteditable: 'true', role: 'textbox' }
    });
    const doc = {
      nodeType: 9,
      title: 'Gemini',
      body: {
        nodeType: 1,
        querySelectorAll(selector) {
          if (selector.includes('ql-editor') || selector.includes('contenteditable')) return [editor];
          return [];
        }
      },
      querySelectorAll() { return []; }
    };
    const win = {
      location: { href: 'https://gemini.google.com/app', hostname: 'gemini.google.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
    };
    const bridge = createOmniContentBridge({
      doc,
      win,
      timers: {
        setTimeout(fn) { const id = ++timerId; queueMicrotask(fn); return id; },
        clearTimeout() {},
        setInterval() { return ++timerId; },
        clearInterval() {}
      },
      engine: { stats: { allowCount: 0, continueCount: 0 }, settings: { idleSettleMs: 1200 }, addLog() {}, scan() {} },
      sendToBackground(_msg, callback) { if (callback) callback({ ok: true }); }
    });

    const result = await bridge.dispatchTask({ task_id: 'gwt_mode_missing', mode: 'task', use_mention: false, prompt: '执行任务' });
    assert.strictEqual(result.accepted, false, 'dispatch must fail when the requested mode cannot be located');
    assert.ok(result.error.includes('TASK'), `expected a mode error, got ${result.error}`);
    assert.strictEqual(E.readPromptInputText(editor), '', 'must not place or send a prompt in the page default mode');
    bridge.destroy();
  });

  test('bg bridge: 1-click pairing, WS hello/ready, parallel tab allocation (skips draft tab & auto-opens background /app tab), and reconnect flush', async () => {
    const sockets = [];
    class FakeWS {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.sent = [];
        sockets.push(this);
      }
      send(raw) {
        this.sent.push(JSON.parse(raw));
      }
      close() {
        this.readyState = 3;
        if (this.onclose) this.onclose();
      }
      openServer() {
        this.readyState = 1;
        if (this.onopen) this.onopen();
      }
      receiveServer(obj) {
        if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) });
      }
    }

    const storageData = {
      [D.STORAGE_KEY]: D.mergeSettings({
        omniBridgeEnabled: true,
        omniHubUrl: 'https://mcp.example.com',
        omniBrowserName: 'office-chrome',
        omniDefaultMcpApp: 'omni-gateway',
        omniMaxParallelTabs: 3,
        omniAutoOpenTabs: true,
        omniToken: ''
      })
    };

    const openTabs = [
      // Tab 10 has an unsent user draft -> MUST be skipped!
      { id: 10, windowId: 1, url: 'https://gemini.google.com/app', title: 'Gemini', active: true, status: 'complete', hasDraft: true, busy: false },
      // Tab 11 is idle landing -> gets Task 1
      { id: 11, windowId: 1, url: 'https://gemini.google.com/app', title: 'Gemini', active: false, status: 'complete', hasDraft: false, busy: false }
    ];
    const createdUrls = [];
    let nextTabId = 50;

    const mockChrome = {
      runtime: { lastError: null },
      storage: {
        local: {
          get(_keys, cb) {
            cb(Object.assign({}, storageData));
          },
          set(patch, cb) {
            Object.assign(storageData, patch);
            if (cb) cb();
          }
        }
      },
      scripting: {
        insertCSS(_o, cb) { if (cb) cb(); },
        executeScript(_o, cb) { if (cb) cb(); }
      },
      tabs: {
        query(q, cb) {
          if (q && q.url) {
            cb(openTabs.filter((t) => t.url.startsWith('https://gemini.google.com')));
          } else {
            cb(openTabs);
          }
        },
        create(props, cb) {
          createdUrls.push(props);
          const tab = {
            id: ++nextTabId,
            windowId: 1,
            url: props.url,
            title: 'Gemini',
            active: Boolean(props.active),
            status: 'complete',
            hasDraft: false,
            busy: false
          };
          if (props.url.startsWith('https://gemini.google.com')) {
            openTabs.push(tab);
          }
          if (cb) cb(tab);
        },
        update(_id, _props, cb) {
          if (cb) cb();
        },
        get(id, cb) {
          cb(openTabs.find((t) => t.id === id) || null);
        },
        sendMessage(tabId, msg, cb) {
          const tab = openTabs.find((t) => t.id === tabId);
          if (!tab) {
            cb(null);
            return;
          }
          if (msg.type === 'GMAH_OMNI_TAB_PROBE') {
            cb({
              ok: true,
              status: {
                url: tab.url,
                title: tab.title,
                non_chat: false,
                conversation_id: 'landing',
                busy: Boolean(tab.busy),
                has_draft: Boolean(tab.hasDraft),
                active_task_id: tab.activeTaskId || '',
                detected_model: '2.5 Pro',
                breaker_tripped: false
              }
            });
            return;
          }
          if (msg.type === 'GMAH_OMNI_DISPATCH') {
            tab.busy = true;
            tab.activeTaskId = msg.params.task_id;
            tab.dispatchedParams = msg.params;
            cb({
              accepted: true,
              state: 'running',
              conversation_id: `chat:${msg.params.task_id}`,
              conversation_url: `https://gemini.google.com/app/${msg.params.task_id}`
            });
            return;
          }
          cb({ ok: true });
        }
      }
    };

    let pollCallbacks = [];
    const mockTimers = {
      setTimeout: (fn, ms) => setTimeout(fn, Math.min(Number(ms) || 0, 20)),
      clearTimeout: (id) => clearTimeout(id),
      setInterval: (fn) => { pollCallbacks.push(fn); return pollCallbacks.length; },
      clearInterval: () => {}
    };

    const mockFetch = async (url) => {
      if (url.endsWith('/agent/pair/start')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 'ABCD-2345',
            poll_token: 'ptok_123',
            approve_url: 'https://mcp.example.com/agents?code=ABCD-2345'
          })
        };
      }
      if (url.endsWith('/agent/pair/poll')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 'approved',
            name: 'office-chrome',
            token: 'paired_secret_token_999'
          })
        };
      }
      throw new Error('unexpected url ' + url);
    };

    const bgBridge = createOmniBgBridge({
      chromeApi: mockChrome,
      WebSocketImpl: FakeWS,
      fetchImpl: mockFetch,
      timers: mockTimers,
      staggerMs: 0
    });

    // 1. Initiate 1-click pairing -> opens /agents?code=ABCD-2345 -> poll approves -> connects WS
    const pairStart = await bgBridge.startPairing('https://mcp.example.com', 'office-chrome');
    assert.strictEqual(pairStart.code, 'ABCD-2345');
    assert.ok(createdUrls.some((c) => c.url === 'https://mcp.example.com/agents?code=ABCD-2345' && c.active === true));

    await pollCallbacks[0](); // Trigger pairing poll -> approved -> connect(true)
    assert.strictEqual(sockets.length, 1);
    assert.strictEqual(sockets[0].url, 'wss://mcp.example.com/agent/ws?role=browser');

    await sockets[0].openServer();
    await new Promise((r) => setImmediate(r));
    const hello = sockets[0].sent.find((m) => m.type === 'hello');
    assert.ok(hello, 'must send hello frame on WS open');
    assert.strictEqual(hello.token, 'paired_secret_token_999');
    assert.strictEqual(hello.name, 'office-chrome');

    // Buffer a task completion while WS is not yet ready, then verify ready flushes it
    bgBridge.handleRuntimeMessage(
      {
        type: 'GMAH_OMNI_TASK_UPDATE',
        task_id: 'gwt_buffered',
        state: 'completed',
        response_text: '离线期间完成的任务'
      },
      { tab: { id: 11 } },
      () => {}
    );
    sockets[0].receiveServer({ type: 'ready', name: 'office-chrome' });
    assert.strictEqual(bgBridge.getBridgeStatus().connected, true);
    assert.ok(
      sockets[0].sent.some((m) => m.type === 'task_update' && m.task_id === 'gwt_buffered'),
      'must flush buffered task_update immediately upon receiving ready'
    );

    // 2. Dispatch 2 parallel tasks:
    // - Tab 10 has draft -> skipped!
    // - Task A takes idle Tab 11
    // - Task B finds no idle tab left -> auto-creates background Tab 52 (active: false) and dispatches there!
    sockets[0].receiveServer({
      type: 'request',
      id: 'rpc_a',
      method: 'dispatch_task',
      params: { task_id: 'gwt_a', prompt: '子任务 A', use_mention: true }
    });
    sockets[0].receiveServer({
      type: 'request',
      id: 'rpc_b',
      method: 'dispatch_task',
      params: { task_id: 'gwt_b', prompt: '子任务 B', mcp_app: 'omni-mcp', use_mention: true }
    });

    await new Promise((r) => setTimeout(r, 30));

    const respA = sockets[0].sent.find((m) => m.type === 'response' && m.id === 'rpc_a');
    const respB = sockets[0].sent.find((m) => m.type === 'response' && m.id === 'rpc_b');
    assert.ok(respA && respA.result && respA.result.accepted, `Task A must be accepted: ${JSON.stringify(respA)}`);
    assert.ok(respB && respB.result && respB.result.accepted, `Task B must be accepted: ${JSON.stringify(respB)}`);
    assert.notStrictEqual(respA.result.tab_id, 10, 'Draft tab #10 must NEVER be overwritten');
    assert.strictEqual(respA.result.tab_id, 11, 'Task A must use idle tab #11');
    assert.notStrictEqual(respB.result.tab_id, 11, 'Task B must get a separate parallel tab');
    assert.ok(
      createdUrls.some((c) => c.url === 'https://gemini.google.com/app' && c.active === false),
      'Task B must open a non-intrusive background /app tab'
    );

    const tab11 = openTabs.find((t) => t.id === 11);
    const tabB = openTabs.find((t) => t.id === respB.result.tab_id);
    assert.strictEqual(tab11.dispatchedParams.mcp_app, 'omni-gateway', 'Task A inherits default @omni-gateway');
    assert.strictEqual(tabB.dispatchedParams.mcp_app, 'omni-mcp', 'Task B uses explicit @omni-mcp');

    bgBridge.destroy();
  });

  test('bg bridge: a slow Gemini tab does not serialize dispatches for other worker tabs', async () => {
    const openTabs = [{ id: 1, windowId: 1, url: 'https://gemini.google.com/app', title: 'Gemini', active: false, status: 'complete' }];
    const dispatchedTabIds = [];
    let releaseFirstDispatch;
    const mockChrome = {
      runtime: { lastError: null },
      storage: {
        local: {
          get(_keys, callback) {
            callback({ [D.STORAGE_KEY]: D.mergeSettings({
              omniBridgeEnabled: true,
              omniAutoOpenTabs: true,
              omniMaxParallelTabs: 3,
              omniDefaultMcpApp: ''
            }) });
          },
          set(_values, callback) { if (callback) callback(); }
        }
      },
      tabs: {
        query(_query, callback) { callback(openTabs.slice()); },
        get(id, callback) { callback(openTabs.find((tab) => tab.id === id) || null); },
        create(props, callback) {
          const tab = { id: openTabs.length + 1, windowId: 1, url: props.url, title: 'Gemini', active: false, status: 'complete' };
          openTabs.push(tab);
          callback(tab);
        },
        update(_id, _props, callback) { if (callback) callback(); },
        sendMessage(tabId, msg, callback) {
          if (msg.type === 'GMAH_OMNI_TAB_PROBE') {
            callback({ ok: true, status: { url: openTabs.find((tab) => tab.id === tabId).url, conversation_id: 'landing', busy: false, has_draft: false } });
            return;
          }
          if (msg.type === 'GMAH_OMNI_DISPATCH') {
            dispatchedTabIds.push(tabId);
            if (msg.params.task_id === 'gwt_slow_a') {
              releaseFirstDispatch = () => callback({ accepted: true, state: 'running', conversation_url: 'https://gemini.google.com/app/a' });
              return;
            }
            callback({ accepted: true, state: 'running', conversation_url: 'https://gemini.google.com/app/b' });
            return;
          }
          callback({ ok: true });
        }
      }
    };
    const bridge = createOmniBgBridge({
      chromeApi: mockChrome,
      staggerMs: 0,
      timers: {
        setTimeout(fn, ms) { return setTimeout(fn, Math.min(Number(ms) || 0, 10)); },
        clearTimeout(id) { clearTimeout(id); },
        setInterval() { return 1; },
        clearInterval() {}
      }
    });

    try {
      const first = bridge.allocateAndDispatch({ task_id: 'gwt_slow_a', prompt: 'slow worker', use_mention: false });
      for (let attempt = 0; attempt < 20 && !releaseFirstDispatch; attempt++) await new Promise((resolve) => setTimeout(resolve, 2));
      assert.ok(releaseFirstDispatch, 'first task should reach its tab and wait on the simulated slow page');

      const second = bridge.allocateAndDispatch({ task_id: 'gwt_fast_b', prompt: 'fast worker', use_mention: false });
      const secondResult = await Promise.race([
        second,
        new Promise((resolve) => setTimeout(() => resolve(null), 100))
      ]);
      releaseFirstDispatch();
      const firstResult = await first;

      assert.ok(secondResult && secondResult.accepted, 'second worker should dispatch before the first page responds');
      assert.ok(firstResult.accepted);
      assert.strictEqual(dispatchedTabIds.length, 2);
      assert.notStrictEqual(dispatchedTabIds[0], dispatchedTabIds[1], 'concurrent workers must reserve different tabs');
    } finally {
      if (releaseFirstDispatch) releaseFirstDispatch();
      bridge.destroy();
    }
  });

  test('bg bridge: enforces strict Chrome V8 WebIDL timer/fetch binding (zero Illegal invocation) & survives MV3 SW restart during pairing', async () => {
    const sockets = [];
    class FakeWS {
      constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.sent = [];
        sockets.push(this);
        Promise.resolve().then(() => {
          if (this.onopen) this.onopen();
        });
      }
      send(raw) {
        this.sent.push(JSON.parse(raw));
      }
      close() {
        this.readyState = 3;
      }
    }

    const storageData = {};
    let keepAlivePings = 0;
    const mockChrome = {
      runtime: {
        lastError: null,
        getPlatformInfo(cb) {
          keepAlivePings += 1;
          if (cb) cb({ os: 'win' });
        }
      },
      storage: {
        local: {
          get(_keys, cb) {
            cb(Object.assign({}, storageData));
          },
          set(patch, cb) {
            Object.assign(storageData, patch);
            if (cb) cb();
          },
          remove(keys, cb) {
            for (const k of keys) delete storageData[k];
            if (cb) cb();
          }
        }
      },
      tabs: {
        query(_q, cb) { cb([]); },
        create(_props, cb) { if (cb) cb({ id: 99, url: _props.url }); }
      }
    };

    // Simulate real Chrome V8 WebIDL host methods that throw Illegal invocation if `this` is a wrapper object!
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const activeIntervals = [];

    function assertWebIDLThis(ctx, fnName) {
      if (ctx !== undefined && ctx !== globalThis) {
        throw new TypeError(`Illegal invocation on ${fnName}`);
      }
    }
    globalThis.setTimeout = function (fn, ms) {
      assertWebIDLThis(this, 'setTimeout');
      return origSetTimeout(fn, Math.min(Number(ms) || 0, 15));
    };
    globalThis.clearTimeout = function (id) {
      assertWebIDLThis(this, 'clearTimeout');
      return origClearTimeout(id);
    };
    globalThis.setInterval = function (fn) {
      assertWebIDLThis(this, 'setInterval');
      activeIntervals.push(fn);
      return activeIntervals.length;
    };
    globalThis.clearInterval = function () {
      assertWebIDLThis(this, 'clearInterval');
    };

    let approved = false;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async function (url) {
      assertWebIDLThis(this, 'fetch');
      if (String(url).endsWith('/agent/pair/start')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 'SJ3C-AET3',
            poll_token: 'poll_secret_v231',
            approve_url: 'https://mcp.example.com/agents?code=SJ3C-AET3',
            expires_in: 600
          })
        };
      }
      if (String(url).endsWith('/agent/pair/poll')) {
        return {
          ok: true,
          status: 200,
          json: async () =>
            approved
              ? { status: 'approved', name: 'office-chrome', token: 'tok_after_sw_restart' }
              : { status: 'pending', name: 'office-chrome' }
        };
      }
      throw new Error('unexpected url: ' + url);
    };

    try {
      // SW Instance #1 starts pairing (using real globalThis timers & fetch with WebIDL `this` enforcement!)
      const sw1 = createOmniBgBridge({ chromeApi: mockChrome, WebSocketImpl: FakeWS });
      sw1.init();
      await new Promise((r) => origSetTimeout(r, 10));
      assert.ok(
        /^chrome-(win|mac|linux|pc)-[a-z0-9]+$/.test(sw1.getBridgeStatus().browser_name),
        `First install must generate unique per-PC browser name, got: ${sw1.getBridgeStatus().browser_name}`
      );

      const started = await sw1.startPairing('https://mcp.example.com', 'office-chrome');
      assert.strictEqual(started.code, 'SJ3C-AET3');
      assert.ok(storageData.gmah_omni_pairing_v1, 'pairing session must be persisted in chrome.storage.local');

      // Simulate Chrome killing MV3 Service Worker #1 while user logs into /agents (>30s)
      sw1.destroy();

      // User clicks "Approve" on /agents while SW is dead!
      approved = true;

      // User opens Popup -> wakes fresh Service Worker Instance #2!
      const sw2 = createOmniBgBridge({ chromeApi: mockChrome, WebSocketImpl: FakeWS });
      await new Promise((resolve) => {
        sw2.handleRuntimeMessage({ type: 'GMAH_OMNI_GET_STATUS' }, {}, () => resolve());
      });
      await new Promise((r) => origSetTimeout(r, 20));

      assert.ok(keepAlivePings >= 1, 'must ping chrome.runtime.getPlatformInfo during pairing poll');
      assert.strictEqual(storageData.gmah_omni_pairing_v1, undefined, 'completed pairing session must be cleaned up');
      assert.strictEqual(storageData[D.STORAGE_KEY].omniToken, 'tok_after_sw_restart');
      assert.strictEqual(sockets.length >= 1, true, 'SW #2 must immediately connect WebSocket after recovering paired token');
      assert.strictEqual(sockets[sockets.length - 1].sent[0].type, 'hello', 'must send hello immediately on WS open');
      assert.strictEqual(sockets[sockets.length - 1].sent[0].token, 'tok_after_sw_restart');
      sw2.destroy();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      globalThis.fetch = prevFetch;
    }
  });

  test('Gemini 4 UI: switches Chat/Task mode, selects Carbon/Neon/Hydrogen & Thinking level (Low/Medium/High), and clicks arrow_upward ↑ send button', async () => {
    // 1. Verify model matching & composite spec parser against Gemini 4 menu items
    assert.ok(D.scoreModelMatch('Code & complex work', 'Code & complex work 4 Carbon', 'Carbon') >= 78);
    assert.ok(D.scoreModelMatch('Code & complex work', 'Code & complex work 4 Carbon', '4 Carbon') >= 78);
    assert.ok(D.scoreModelMatch('Code & complex work', 'Code & complex work 4 Carbon', 'Pro') >= 85);
    assert.ok(D.scoreModelMatch('Deeper analysis', 'Deeper analysis 4 Neon', 'Neon') >= 78);
    assert.ok(D.scoreModelMatch('Deeper analysis', 'Deeper analysis 4 Neon', 'Thinking') >= 85);
    assert.ok(D.scoreModelMatch('Everyday help', 'Everyday help 4 Hydrogen', 'Hydrogen') >= 78);
    assert.ok(D.scoreModelMatch('Everyday help', 'Everyday help 4 Hydrogen', 'Fast') >= 85);
    assert.ok(D.scoreModelMatch('Auto', 'Auto Adapts to your needs', 'Auto') >= 95);
    // "Thinking" must NEVER accidentally match the "Thinking level ▸" submenu trigger
    assert.strictEqual(D.scoreModelMatch('Thinking level', 'Thinking level', 'Thinking'), 0);

    const parsed = D.parseDispatchExecutionSpec({ model: 'Task / Carbon:High' });
    assert.strictEqual(parsed.mode, 'task');
    assert.strictEqual(parsed.model, 'Carbon');
    assert.strictEqual(parsed.thinkingLevel, 'high');

    // 2. Simulate full Gemini 4 landing DOM: Chat|Task pills, Carbon^ dropdown + Thinking level flyout, and arrow_upward ↑ send button
    let activeMode = 'chat';
    let activeModel = 'Hydrogen';
    let activeThinkingLevel = 'low';
    let menuOpen = false;
    let submenuOpen = false;
    let submittedPrompt = '';
    let stopVisible = false;
    const bgCalls = [];

    const modeGroup = makeSimpleElement('DIV', { className: 'mode-pill-group' });
    const chatPill = makeSimpleElement('BUTTON', {
      textContent: 'Chat',
      innerText: 'Chat',
      attrs: { 'aria-pressed': 'true' },
      onclick() {
        activeMode = 'chat';
        chatPill.setAttribute('aria-pressed', 'true');
        taskPill.setAttribute('aria-pressed', 'false');
      }
    });
    const taskPill = makeSimpleElement('BUTTON', {
      textContent: 'Task',
      innerText: 'Task',
      attrs: { 'aria-pressed': 'false' },
      onclick() {
        activeMode = 'task';
        taskPill.setAttribute('aria-pressed', 'true');
        chatPill.setAttribute('aria-pressed', 'false');
      }
    });
    modeGroup.appendChild(chatPill);
    modeGroup.appendChild(taskPill);

    const modelTrigger = makeSimpleElement('BUTTON', {
      className: 'input-area-switch',
      textContent: 'Hydrogen ^',
      innerText: 'Hydrogen ^',
      attrs: { 'aria-haspopup': 'menu', 'data-test-id': 'bard-mode-menu-button' },
      onclick() {
        menuOpen = !menuOpen;
        if (!menuOpen) submenuOpen = false;
      }
    });

    const optHydrogen = makeSimpleElement('BUTTON', {
      className: 'mat-mdc-menu-item',
      innerText: 'Everyday help\n4 Hydrogen',
      textContent: 'Everyday help 4 Hydrogen',
      attrs: { role: 'menuitemradio' },
      onclick() {
        activeModel = 'Hydrogen';
        modelTrigger.innerText = 'Hydrogen ^';
        modelTrigger.textContent = 'Hydrogen ^';
        menuOpen = false;
        submenuOpen = false;
      }
    });
    const optCarbon = makeSimpleElement('BUTTON', {
      className: 'mat-mdc-menu-item',
      innerText: 'Code & complex work\n4 Carbon',
      textContent: 'Code & complex work 4 Carbon',
      attrs: { role: 'menuitemradio' },
      onclick() {
        activeModel = 'Carbon';
        modelTrigger.innerText = 'Carbon ^';
        modelTrigger.textContent = 'Carbon ^';
        menuOpen = false;
        submenuOpen = false;
      }
    });
    const optThinkingTrigger = makeSimpleElement('BUTTON', {
      className: 'mat-mdc-menu-item',
      innerText: 'Thinking level\n▸',
      textContent: 'Thinking level ▸',
      attrs: { role: 'menuitem' },
      onclick() {
        submenuOpen = true;
      }
    });
    const optThinkLow = makeSimpleElement('BUTTON', {
      className: 'mat-mdc-menu-item',
      innerText: 'Low\nFast and efficient',
      textContent: 'Low Fast and efficient',
      attrs: { role: 'menuitemradio' },
      onclick() {
        activeThinkingLevel = 'low';
        menuOpen = false;
        submenuOpen = false;
      }
    });
    const optThinkHigh = makeSimpleElement('BUTTON', {
      className: 'mat-mdc-menu-item',
      innerText: 'High\nExtra thorough',
      textContent: 'High Extra thorough',
      attrs: { role: 'menuitemradio' },
      onclick() {
        activeThinkingLevel = 'high';
        menuOpen = false;
        submenuOpen = false;
      }
    });

    const menuOverlay = makeSimpleElement('DIV', {
      className: 'cdk-overlay-pane',
      querySelectorAll() {
        if (!menuOpen) return [];
        const list = [optHydrogen, optCarbon, optThinkingTrigger];
        if (submenuOpen) list.push(optThinkLow, optThinkHigh);
        return list;
      }
    });

    // Composer with '+' button, editor, modelTrigger, mic button, and blue ↑ arrow_upward button (without 'send-button' class!)
    const composerBox = makeSimpleElement('DIV', { className: 'text-input-field composer' });
    const plusBtn = makeSimpleElement('BUTTON', { attrs: { 'aria-label': 'Add files' }, textContent: '+' });
    const editor = makeSimpleElement('DIV', {
      className: 'ql-editor textarea new-input-ui',
      attrs: { contenteditable: 'true', role: 'textbox' }
    });
    const micBtn = makeSimpleElement('BUTTON', { attrs: { 'aria-label': 'Microphone' } });
    const arrowIcon = makeSimpleElement('SPAN', { className: 'google-symbols', textContent: 'arrow_upward' });
    const upArrowSendBtn = makeSimpleElement('BUTTON', {
      className: 'gds-icon-btn primary-circle',
      onclick() {
        submittedPrompt = editor.textContent;
        editor.textContent = '';
        editor.innerText = '';
        stopVisible = true;
        win.location.href = 'https://gemini.google.com/app/gemini4_task_01';
      }
    });
    upArrowSendBtn.appendChild(arrowIcon);
    composerBox.appendChild(plusBtn);
    composerBox.appendChild(editor);
    composerBox.appendChild(modelTrigger);
    composerBox.appendChild(micBtn);
    composerBox.appendChild(upArrowSendBtn);

    const stopBtn = makeSimpleElement('BUTTON', {
      className: 'stop-button',
      attrs: { 'aria-label': 'Stop response' }
    });

    const doc = {
      nodeType: 9,
      title: 'Gemini',
      createElement: (t) => makeSimpleElement(t),
      createTextNode: (txt) => ({ nodeType: 3, textContent: txt }),
      createRange: () => ({ selectNodeContents() {}, collapse() {} }),
      execCommand(cmd, _ui, val) {
        if (cmd === 'insertText') {
          editor.textContent = val;
          editor.innerText = val;
          return true;
        }
        return false;
      },
      querySelectorAll(sel) {
        if (sel.includes('cdk-overlay-backdrop')) return [];
        return [];
      },
      body: {
        nodeType: 1,
        querySelectorAll(sel) {
          const out = [];
          if (sel.includes('cdk-overlay-pane') && menuOpen) out.push(menuOverlay);
          if (sel.includes('ql-editor') || sel.includes('contenteditable')) out.push(editor);
          if (sel.includes('bard-mode-menu-button') || sel.includes('input-area-switch')) out.push(modelTrigger);
          if (sel.includes('google-symbols')) out.push(arrowIcon);
          if (sel.includes('stop-button') && stopVisible) out.push(stopBtn);
          if (sel.startsWith('button,')) {
            out.push(plusBtn, modelTrigger, micBtn, upArrowSendBtn, chatPill, taskPill);
          }
          return out;
        }
      }
    };

    const win = {
      location: { href: 'https://gemini.google.com/app', hostname: 'gemini.google.com' },
      getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'transparent' })
    };

    const mockEngine = {
      stats: { allowCount: 0, continueCount: 0 },
      settings: { idleSettleMs: 1200 },
      circuitBreaker: { tripped: false },
      isGenerating: false,
      get detectedModel() {
        return activeModel;
      },
      logs: [],
      addLog(m) { this.logs.push(m); },
      scan() {}
    };

    const bridge = createOmniContentBridge({
      doc,
      win,
      engine: mockEngine,
      sendToBackground(msg, cb) {
        bgCalls.push(msg.type);
        if (cb) cb({ ok: true });
      }
    });

    assert.strictEqual(bridge.getTabStatus().detected_mode, 'chat');

    const res = await bridge.dispatchTask({
      task_id: 'gwt_g4_01',
      use_mention: false,
      model: 'Task / Carbon:High',
      prompt: '这是一条连通性测试。请只回复四个字符：pong'
    });

    assert.strictEqual(res.accepted, true, `Gemini 4 dispatch failed: ${JSON.stringify(res)}`);
    assert.strictEqual(activeMode, 'task', 'must autonomously switch from Chat to Task mode');
    assert.strictEqual(activeModel, 'Carbon', 'must autonomously switch model to 4 Carbon');
    assert.strictEqual(activeThinkingLevel, 'high', 'must open Thinking level submenu and select High');
    assert.strictEqual(submittedPrompt, '这是一条连通性测试。请只回复四个字符：pong', 'must click arrow_upward ↑ send button');
    assert.ok(bgCalls.includes('GMAH_MAIN_WORLD_EDITOR'), 'must execute MAIN-world editor sync');
    assert.strictEqual(bridge.getTabStatus().detected_mode, 'task');
    bridge.destroy();
  });

  test('hidden background tab (doc.hidden=true): completes without foreground focus despite finished thinking/tool cards & opacity:0 stop button, and strips "Gemini said"', async () => {
    let currentNow = 50000;
    const sentBgMessages = [];
    const assistantTurns = [];
    let sendClicked = false;

    const editor = makeSimpleElement('DIV', {
      className: 'ql-editor textarea new-input-ui',
      attrs: { contenteditable: 'true', role: 'textbox' }
    });

    // Lingering opacity:0 stop button left in DOM after generation finished while tab is hidden (doc.hidden = true)
    const hiddenOpacityZeroStopBtn = makeSimpleElement('BUTTON', {
      className: 'stop-button',
      attrs: { 'aria-label': 'Stop response' },
      __opacity: '0'
    });
    // Finished historical <mcp-tool-call> and [data-test-id="thinking-toggle"] inside the completed turn
    const finishedToolCard = makeSimpleElement('DIV', {
      className: 'mcp-tool-call',
      attrs: { 'data-test-id': 'mcp-tool-call-card' },
      textContent: 'Ran omni-mcp:servers'
    });
    const finishedThinkingHeader = makeSimpleElement('BUTTON', {
      attrs: { 'data-test-id': 'thinking-header-toggle' },
      textContent: 'Show thinking'
    });
    const copyBtn = makeSimpleElement('BUTTON', {
      attrs: { 'aria-label': 'Copy response' }
    });

    const sendBtn = makeSimpleElement('BUTTON', {
      className: 'send-button',
      attrs: { 'aria-label': 'Send message' },
      onclick() {
        sendClicked = true;
        editor.textContent = '';
        editor.innerText = '';
        win.location.href = 'https://gemini.google.com/app/75a0f3eecc702618';
        const turn = makeSimpleElement('MODEL-RESPONSE', {
          innerText: 'Gemini said\n\npong',
          textContent: 'Gemini said\n\npong',
          querySelectorAll(sel) {
            if (sel.includes('Copy') || sel.includes('Good response')) return [copyBtn];
            return [];
          }
        });
        assistantTurns.push(turn);
      }
    });

    const doc = {
      nodeType: 9,
      hidden: true,
      visibilityState: 'hidden',
      hasFocus: () => false,
      title: '连通性测试',
      createElement: (t) => makeSimpleElement(t),
      createTextNode: (txt) => ({ nodeType: 3, textContent: txt }),
      createRange: () => ({ selectNodeContents() {}, collapse() {} }),
      execCommand(cmd, _ui, val) {
        if (cmd === 'insertText') {
          editor.textContent = val;
          editor.innerText = val;
          return true;
        }
        return false;
      },
      querySelectorAll: () => [],
      body: {
        nodeType: 1,
        querySelectorAll(sel) {
          if (sel.includes('ql-editor') || sel.includes('contenteditable')) return [editor];
          if (sel.includes('stop-button') || (sel.includes('Stop') && !sel.includes('Send'))) {
            return sendClicked ? [hiddenOpacityZeroStopBtn] : [];
          }
          if (sel.includes('tool-call') || sel.includes('thinking')) {
            return sendClicked ? [finishedToolCard, finishedThinkingHeader] : [];
          }
          if (sel.includes('send-button') && !sendClicked) return [sendBtn];
          if (sel.includes('model-response')) return assistantTurns;
          return [];
        }
      }
    };

    const win = {
      location: { href: 'https://gemini.google.com/app', hostname: 'gemini.google.com' },
      getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
      getComputedStyle: (el) => ({
        display: 'block',
        visibility: 'visible',
        opacity: el && el.__opacity !== undefined ? el.__opacity : '1',
        backgroundColor: 'transparent'
      })
    };

    const bridge = createOmniContentBridge({
      doc,
      win,
      now: () => currentNow,
      engine: {
        stats: { allowCount: 0, continueCount: 0 },
        settings: { idleSettleMs: 1200 },
        circuitBreaker: { tripped: false },
        // Even if KenEasy engine still had isGenerating=true from relaxed hidden stop scan, bridge must not wedge!
        isGenerating: true,
        detectedModel: 'Carbon',
        addLog() {},
        scan() {}
      },
      sendToBackground(msg, cb) {
        sentBgMessages.push(msg);
        if (cb) cb({ ok: true });
      }
    });

    const disp = await bridge.dispatchTask({
      task_id: 'gwt_bg_pong',
      use_mention: false,
      prompt: '连通性测试 2。请只回复四个字符：pong'
    });
    assert.strictEqual(disp.accepted, true);

    // Tab stays strictly in background (doc.hidden === true) — bridge_bg probes via GMAH_OMNI_TAB_PROBE!
    currentNow += 400;
    bridge.handleMessage({ type: 'GMAH_OMNI_TAB_PROBE', tick_progress: true }, {}, () => {});
    currentNow += 1500;
    let probeResp = null;
    bridge.handleMessage({ type: 'GMAH_OMNI_TAB_PROBE', tick_progress: true }, {}, (r) => {
      probeResp = r;
    });

    const completed = sentBgMessages.find((m) => m.type === 'GMAH_OMNI_TASK_UPDATE' && m.state === 'completed');
    assert.ok(completed, 'hidden background tab must complete via probe without ever bringing tab to foreground');
    assert.strictEqual(completed.response_text, 'pong', 'must strip "Gemini said" accessibility prefix cleanly');
    assert.strictEqual(probeResp && probeResp.status && probeResp.status.busy, false, 'tab status must immediately clear busy=false');
    bridge.destroy();
  });

  test('Service Worker MAIN-world orchestrator (v2.3.4): zero double-click toggle, strips mat-icon ligatures ("check"/"arrow_right"), DOM-diff discovers custom Gemini 4 menus, switches Chat->Task + Carbon->Hydrogen + Thinking Medium, and submits', async () => {
    let activeMode = 'chat';
    let activeModel = 'Carbon';
    let activeThinking = 'low';
    let modelMenuOpen = false;
    let thinkingFlyoutOpen = false;
    let modelTriggerClickCount = 0;
    let submittedText = '';

    const rootBody = makeSimpleElement('BODY', {});

    // Deeply nested (5 levels!) Chat / Task pills styled only via backgroundColor contrast (no aria-pressed!)
    const modeOuter = makeSimpleElement('DIV', { className: 'gds-mode-pill-bar' });
    const chatWrap = makeSimpleElement('DIV', {});
    const taskWrap = makeSimpleElement('DIV', {});
    const chatBtn = makeSimpleElement('BUTTON', {
      textContent: 'Chat',
      innerText: 'Chat',
      __bg: 'rgb(255, 255, 255)',
      onclick() {
        activeMode = 'chat';
        chatBtn.__bg = 'rgb(255, 255, 255)';
        taskBtn.__bg = 'rgba(0, 0, 0, 0)';
      }
    });
    const taskBtn = makeSimpleElement('BUTTON', {
      textContent: 'Task',
      innerText: 'Task',
      __bg: 'rgba(0, 0, 0, 0)',
      onclick() {
        activeMode = 'task';
        taskBtn.__bg = 'rgb(255, 255, 255)';
        chatBtn.__bg = 'rgba(0, 0, 0, 0)';
      }
    });
    chatWrap.appendChild(chatBtn);
    taskWrap.appendChild(taskBtn);
    modeOuter.appendChild(chatWrap);
    modeOuter.appendChild(taskWrap);

    // Composer with Carbon ^ button that TOGGLES open/closed on every click (catches any double-click bug!)
    const composer = makeSimpleElement('DIV', { className: 'text-input-field' });
    const editor = makeSimpleElement('DIV', {
      className: 'ql-editor',
      attrs: { contenteditable: 'true', role: 'textbox' }
    });
    const chevronIcon = makeSimpleElement('MAT-ICON', { className: 'google-symbols', textContent: 'keyboard_arrow_up' });
    const modelLabelSpan = makeSimpleElement('SPAN', { textContent: 'Carbon', innerText: 'Carbon' });
    const switcherBtn = makeSimpleElement('BUTTON', {
      className: 'input-area-switch',
      onclick() {
        modelTriggerClickCount += 1;
        modelMenuOpen = !modelMenuOpen;
        if (!modelMenuOpen) thinkingFlyoutOpen = false;
      }
    });
    switcherBtn.appendChild(modelLabelSpan);
    switcherBtn.appendChild(chevronIcon);

    const upIcon = makeSimpleElement('SPAN', { className: 'google-symbols', textContent: 'arrow_upward' });
    const sendBtn = makeSimpleElement('BUTTON', {
      className: 'gds-submit-circle',
      onclick() {
        submittedText = editor.textContent;
        editor.textContent = '';
        editor.innerText = '';
        mockWin.location.href = 'https://gemini.google.com/app/g4_mw_99';
      }
    });
    sendBtn.appendChild(upIcon);
    sendBtn.querySelectorAll = () => [upIcon];
    switcherBtn.querySelectorAll = () => [chevronIcon];

    composer.appendChild(editor);
    composer.appendChild(switcherBtn);
    composer.appendChild(sendBtn);

    // Custom popover WITHOUT .cdk-overlay-pane or [role="menu"] (only discoverable via Pre/Post Click DOM Diff!),
    // AND every row contains <mat-icon class="google-symbols">check</mat-icon> or "arrow_right" ligatures!
    const customPopover = makeSimpleElement('DIV', { className: 'gds-floating-card' });
    const makeMenuRow = (iconLig, line1, line2, onSelect) => {
      const row = makeSimpleElement('BUTTON', { onclick: onSelect });
      if (iconLig) {
        row.appendChild(makeSimpleElement('MAT-ICON', { className: 'google-symbols', textContent: iconLig }));
      }
      row.appendChild(makeSimpleElement('DIV', { textContent: line1, innerText: line1 }));
      if (line2) row.appendChild(makeSimpleElement('DIV', { textContent: line2, innerText: line2 }));
      row.textContent = `${iconLig || ''} ${line1} ${line2 || ''}`.trim();
      row.innerText = `${iconLig ? iconLig + '\n' : ''}${line1}${line2 ? '\n' + line2 : ''}`;
      return row;
    };

    const rowHydrogen = makeMenuRow('', 'Everyday help', '4 Hydrogen', () => {
      activeModel = 'Hydrogen';
      modelLabelSpan.textContent = 'Hydrogen';
      modelLabelSpan.innerText = 'Hydrogen';
      modelMenuOpen = false;
      thinkingFlyoutOpen = false;
    });
    const rowCarbon = makeMenuRow('check', 'Code & complex work', '4 Carbon', () => {
      activeModel = 'Carbon';
      modelLabelSpan.textContent = 'Carbon';
      modelLabelSpan.innerText = 'Carbon';
      modelMenuOpen = false;
      thinkingFlyoutOpen = false;
    });
    const rowThinkingTrigger = makeMenuRow('arrow_right', 'Thinking level', '', () => {
      thinkingFlyoutOpen = true;
    });
    // Also open flyout on hover (mouseenter/pointerenter)!
    const origDispatch = rowThinkingTrigger.dispatchEvent;
    rowThinkingTrigger.dispatchEvent = (ev) => {
      if (ev && (ev.type === 'mouseenter' || ev.type === 'pointerenter' || ev.type === 'mouseover')) {
        thinkingFlyoutOpen = true;
      }
      return origDispatch(ev);
    };

    const flyoutCard = makeSimpleElement('DIV', { className: 'gds-thinking-flyout' });
    const rowLow = makeMenuRow('check', 'Low', 'Fast and efficient', () => {
      activeThinking = 'low';
      modelMenuOpen = false;
      thinkingFlyoutOpen = false;
    });
    const rowMedium = makeMenuRow('', 'Medium', 'Balanced depth', () => {
      activeThinking = 'medium';
      modelMenuOpen = false;
      thinkingFlyoutOpen = false;
    });
    flyoutCard.appendChild(rowLow);
    flyoutCard.appendChild(rowMedium);

    customPopover.appendChild(rowHydrogen);
    customPopover.appendChild(rowCarbon);
    customPopover.appendChild(rowThinkingTrigger);

    rootBody.appendChild(composer);
    rootBody.appendChild(modeOuter);
    rootBody.appendChild(customPopover);
    rootBody.appendChild(flyoutCard);

    const isInClosedPopover = (el) => {
      let cur = el;
      while (cur) {
        if (cur === customPopover && !modelMenuOpen) return true;
        if (cur === flyoutCard && !thinkingFlyoutOpen) return true;
        cur = cur.parentElement;
      }
      return false;
    };

    const mockDoc = {
      nodeType: 9,
      body: rootBody,
      createElement: (t) => makeSimpleElement(t),
      createTextNode: (txt) => ({ nodeType: 3, nodeValue: txt, textContent: txt }),
      createRange: () => ({ selectNodeContents() {}, collapse() {} }),
      execCommand(cmd, _ui, val) {
        if (cmd === 'insertText') {
          editor.textContent = val;
          editor.innerText = val;
          return true;
        }
        return false;
      }
    };
    const mockWin = {
      location: { href: 'https://gemini.google.com/app', hostname: 'gemini.google.com' },
      getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
      getComputedStyle: (el) => ({
        display: isInClosedPopover(el) ? 'none' : 'block',
        visibility: 'visible',
        opacity: '1',
        backgroundColor: (el && el.__bg) || 'rgba(0, 0, 0, 0)'
      })
    };

    // Wire mock chrome.scripting.executeScript so bridge_bg runs mainWorldDispatchStep directly!
    const tabObj = {
      id: 77,
      windowId: 1,
      url: 'https://gemini.google.com/app',
      title: 'Gemini',
      active: false,
      status: 'complete'
    };
    let watchHandoffParams = null;
    const mockChrome = {
      runtime: { lastError: null },
      storage: {
        local: {
          get(_k, cb) {
            cb({
              [D.STORAGE_KEY]: D.mergeSettings({
                omniBridgeEnabled: true,
                omniToken: 'tok_mw',
                omniDefaultMcpApp: ''
              })
            });
          },
          set(_p, cb) { if (cb) cb(); }
        }
      },
      scripting: {
        insertCSS(_o, cb) { if (cb) cb(); },
        executeScript(opts, cb) {
          if (opts && opts.func === mainWorldDispatchStep) {
            const res = mainWorldDispatchStep(opts.args[0], opts.args[1], mockDoc, mockWin);
            if (cb) cb([{ result: res }]);
            return;
          }
          if (cb) cb([{ result: { ok: true } }]);
        }
      },
      tabs: {
        query(_q, cb) { cb([tabObj]); },
        get(_id, cb) { cb(tabObj); },
        sendMessage(_id, msg, cb) {
          if (msg.type === 'GMAH_OMNI_TAB_PROBE') {
            cb({
              ok: true,
              status: {
                url: mockWin.location.href,
                conversation_id: 'landing',
                busy: false,
                has_draft: false,
                detected_mode: activeMode,
                detected_model: activeModel
              }
            });
            return;
          }
          if (msg.type === 'GMAH_OMNI_DISPATCH') {
            watchHandoffParams = msg.params;
            cb({
              accepted: true,
              state: 'running',
              conversation_id: 'chat:g4_mw_99',
              conversation_url: mockWin.location.href
            });
            return;
          }
          cb({ ok: true });
        }
      }
    };

    const bgBridge = createOmniBgBridge({
      chromeApi: mockChrome,
      staggerMs: 0,
      timers: {
        setTimeout: (fn, ms) => setTimeout(fn, Math.min(Number(ms) || 0, 5)),
        clearTimeout: (id) => clearTimeout(id),
        setInterval: (fn, ms) => setInterval(fn, Math.max(Number(ms) || 50, 50)),
        clearInterval: (id) => clearInterval(id)
      }
    });

    const outcome = await bgBridge.allocateAndDispatch({
      task_id: 'gwt_mw_full',
      mode: 'task',
      model: 'Fast',
      thinking_level: 'medium',
      use_mention: false,
      prompt: 'pong-mw-test'
    });

    assert.strictEqual(outcome.accepted, true, `expected accepted=true, got: ${JSON.stringify(outcome)}`);
    assert.strictEqual(activeMode, 'task', 'must switch Chat -> Task pill via visual background contrast');
    assert.strictEqual(activeModel, 'Hydrogen', 'must switch Carbon -> 4 Hydrogen when model="Fast" without double-click closing menu');
    assert.strictEqual(activeThinking, 'medium', 'must hover Thinking level and select Medium');
    assert.strictEqual(submittedText, 'pong-mw-test', 'must fill prompt and click arrow_upward ↑ send button');
    assert.strictEqual(modelTriggerClickCount, 2, 'must click model trigger once for model switch and once for thinking level (zero double-clicks!)');
    assert.ok(watchHandoffParams && watchHandoffParams.already_submitted_in_main_world === true);
    assert.ok(watchHandoffParams.ui_trace.includes('Hydrogen') && watchHandoffParams.ui_trace.includes('medium'));
    bgBridge.destroy();
  });

  test('v2.3.5 regression: rejects Dictate (^⇧D) mic button, submits via Enter/paste when unfocused, and avoids 0ms close-menu re-toggle across consecutive dispatches', async () => {
    let activeMode = 'chat';
    let activeModel = 'Carbon';
    let activeThinking = 'low';
    let popoverOpen = false;
    let popoverFadingOut = false;
    let flyoutOpen = false;
    let dictateClicks = 0;
    let sendBtnEnabled = false;
    let submittedVia = '';
    let submittedPrompt = '';

    const rootBody = makeSimpleElement('BODY', {});
    const modeBar = makeSimpleElement('DIV', { className: 'composer-mode-bar' });
    const chatBtn = makeSimpleElement('BUTTON', {
      textContent: 'Chat',
      innerText: 'Chat',
      onclick() {
        activeMode = 'chat';
        chatBtn.__bg = 'rgb(255, 255, 255)';
        taskBtn.__bg = 'rgba(0, 0, 0, 0)';
      }
    });
    chatBtn.__bg = 'rgb(255, 255, 255)';
    const taskBtn = makeSimpleElement('BUTTON', {
      textContent: 'Task',
      innerText: 'Task',
      onclick() {
        activeMode = 'task';
        taskBtn.__bg = 'rgb(255, 255, 255)';
        chatBtn.__bg = 'rgba(0, 0, 0, 0)';
      }
    });
    taskBtn.__bg = 'rgba(0, 0, 0, 0)';
    modeBar.appendChild(chatBtn);
    modeBar.appendChild(taskBtn);

    const composer = makeSimpleElement('DIV', { className: 'text-input-field composer' });
    const plusBtn = makeSimpleElement('BUTTON', { attrs: { 'aria-label': 'Open upload file menu' }, textContent: '+' });
    const editor = makeSimpleElement('DIV', {
      className: 'ql-editor textarea new-input-ui',
      attrs: { contenteditable: 'true', role: 'textbox' }
    });
    // Simulate Quill keyboard Enter handler when Send button hasn't yet enabled
    const origDispatch = editor.dispatchEvent.bind(editor);
    editor.dispatchEvent = (ev) => {
      origDispatch(ev);
      if (ev && ev.type === 'keydown' && (ev.key === 'Enter' || ev.keyCode === 13)) {
        const childTxt = editor.children.map((c) => c.innerText || c.textContent || '').join('\n');
        const txt = String(editor.innerText || editor.textContent || childTxt || '').trim();
        if (txt) {
          submittedPrompt = txt;
          submittedVia = 'enter';
          editor.textContent = '';
          editor.innerText = '';
          editor.children.length = 0;
          mockWin.location.href = `https://gemini.google.com/app/conv_${Date.now()}`;
        }
      }
      return true;
    };

    const modelBtn = makeSimpleElement('BUTTON', {
      className: 'gds-mode-switch-button',
      innerText: 'Carbon',
      textContent: 'Carbon',
      onclick() {
        popoverFadingOut = false;
        popoverOpen = !popoverOpen;
        if (!popoverOpen) flyoutOpen = false;
      }
    });
    const modelLabelSpan = makeSimpleElement('SPAN', { textContent: 'Carbon', innerText: 'Carbon' });
    const chevron = makeSimpleElement('SPAN', { className: 'google-symbols', textContent: 'keyboard_arrow_down' });
    modelBtn.appendChild(modelLabelSpan);
    modelBtn.appendChild(chevron);

    // Real Gemini 4 microphone button: aria-label="Dictate (^⇧D)" with inline SVG (NOT mat-icon "mic"!)
    const dictateBtn = makeSimpleElement('BUTTON', {
      className: 'speech-dictation-mic-button',
      attrs: { 'aria-label': 'Dictate (^⇧D)' },
      onclick() {
        dictateClicks += 1;
      }
    });
    const sendBtn = makeSimpleElement('BUTTON', {
      className: 'send-button',
      attrs: { 'aria-label': 'Send message', 'aria-disabled': 'true' },
      onclick() {
        if (!sendBtnEnabled) return;
        submittedPrompt = String(editor.innerText || editor.textContent || '').trim();
        submittedVia = 'send_btn';
        editor.textContent = '';
        editor.innerText = '';
        mockWin.location.href = `https://gemini.google.com/app/conv_${Date.now()}`;
      }
    });
    composer.appendChild(plusBtn);
    composer.appendChild(editor);
    composer.appendChild(modelBtn);
    composer.appendChild(dictateBtn);
    composer.appendChild(sendBtn);

    // Custom popover without cdk-overlay-pane; Hydrogen has NO Thinking level trigger!
    // Also simulates Angular Material's delayed close animation on Escape (stays visible during 0ms sync check, closes asynchronously).
    const popoverCard = makeSimpleElement('DIV', { className: 'gds-floating-card' });
    const rowHydrogen = makeSimpleElement('DIV', {
      attrs: { tabindex: '0' },
      onclick() {
        activeModel = 'Hydrogen';
        modelLabelSpan.innerText = 'Hydrogen';
        modelLabelSpan.textContent = 'Hydrogen';
        popoverOpen = false;
        flyoutOpen = false;
      }
    });
    rowHydrogen.appendChild(makeSimpleElement('DIV', { textContent: 'Everyday help', innerText: 'Everyday help' }));
    rowHydrogen.appendChild(makeSimpleElement('DIV', { textContent: '4 Hydrogen', innerText: '4 Hydrogen' }));

    const rowCarbon = makeSimpleElement('DIV', {
      attrs: { tabindex: '0' },
      onclick() {
        activeModel = 'Carbon';
        modelLabelSpan.innerText = 'Carbon';
        modelLabelSpan.textContent = 'Carbon';
        popoverOpen = false;
        flyoutOpen = false;
      }
    });
    rowCarbon.appendChild(makeSimpleElement('DIV', { textContent: 'Code & complex work', innerText: 'Code & complex work' }));
    rowCarbon.appendChild(makeSimpleElement('DIV', { textContent: '4 Carbon', innerText: '4 Carbon' }));

    const rowThinking = makeSimpleElement('DIV', {
      attrs: { tabindex: '0' },
      onclick() { flyoutOpen = true; }
    });
    rowThinking.appendChild(makeSimpleElement('DIV', { textContent: 'Thinking level', innerText: 'Thinking level' }));
    const origThinkDispatch = rowThinking.dispatchEvent.bind(rowThinking);
    rowThinking.dispatchEvent = (ev) => {
      origThinkDispatch(ev);
      if (ev && (ev.type === 'pointerenter' || ev.type === 'mouseenter' || ev.type === 'mouseover')) {
        flyoutOpen = true;
      }
      return true;
    };

    const flyout = makeSimpleElement('DIV', { className: 'gds-flyout' });
    const rowHigh = makeSimpleElement('DIV', {
      attrs: { tabindex: '0' },
      onclick() {
        activeThinking = 'high';
        popoverOpen = false;
        flyoutOpen = false;
      }
    });
    rowHigh.appendChild(makeSimpleElement('DIV', { textContent: 'High', innerText: 'High' }));
    rowHigh.appendChild(makeSimpleElement('DIV', { textContent: 'Extra thorough', innerText: 'Extra thorough' }));
    flyout.appendChild(rowHigh);

    popoverCard.appendChild(rowHydrogen);
    popoverCard.appendChild(rowCarbon);
    popoverCard.appendChild(rowThinking);
    rootBody.appendChild(composer);
    rootBody.appendChild(modeBar);
    rootBody.appendChild(popoverCard);
    rootBody.appendChild(flyout);

    // Escape on body triggers async fade-out (NOT synchronous 0ms removal!)
    const origBodyDispatch = rootBody.dispatchEvent.bind(rootBody);
    rootBody.dispatchEvent = (ev) => {
      origBodyDispatch(ev);
      if (ev && ev.type === 'keydown' && ev.key === 'Escape' && popoverOpen) {
        popoverFadingOut = true;
        setTimeout(() => {
          if (popoverFadingOut) {
            popoverOpen = false;
            flyoutOpen = false;
            popoverFadingOut = false;
          }
        }, 3);
      }
      return true;
    };

    const isHidden = (el) => {
      let cur = el;
      while (cur) {
        if (cur === rowThinking && activeModel === 'Hydrogen') return true;
        if (cur === popoverCard && !popoverOpen) return true;
        if (cur === flyout && !flyoutOpen) return true;
        cur = cur.parentElement;
      }
      return false;
    };

    const mockDoc = {
      nodeType: 9,
      body: rootBody,
      createElement: (t) => makeSimpleElement(t),
      createTextNode: (txt) => ({ nodeType: 3, nodeValue: txt, textContent: txt }),
      createRange: () => ({ selectNodeContents() {}, setStart() {}, collapse() {} }),
      // Unfocused background tab: execCommand('insertText') returns false!
      execCommand: () => false
    };
    const mockWin = {
      location: { href: 'https://gemini.google.com/app', hostname: 'gemini.google.com' },
      getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
      KeyboardEvent: function (type, init) { return Object.assign({ type }, init || {}); },
      MouseEvent: function (type, init) { return Object.assign({ type }, init || {}); },
      PointerEvent: function (type, init) { return Object.assign({ type }, init || {}); },
      getComputedStyle: (el) => ({
        display: isHidden(el) ? 'none' : 'block',
        visibility: 'visible',
        opacity: '1',
        cursor: 'auto',
        backgroundColor: (el && el.__bg) || 'rgba(0, 0, 0, 0)'
      })
    };

    const tabObj = { id: 88, windowId: 1, url: 'https://gemini.google.com/app', title: 'Gemini', active: false, status: 'complete' };
    const mockChrome = {
      runtime: { lastError: null },
      storage: {
        local: {
          get(_k, cb) { cb({ [D.STORAGE_KEY]: D.mergeSettings({ omniBridgeEnabled: true, omniToken: 'tok_v235', omniDefaultMcpApp: '' }) }); },
          set(_p, cb) { if (cb) cb(); }
        }
      },
      scripting: {
        insertCSS(_o, cb) { if (cb) cb(); },
        executeScript(opts, cb) {
          if (opts && opts.func === mainWorldDispatchStep) {
            const res = mainWorldDispatchStep(opts.args[0], opts.args[1], mockDoc, mockWin);
            if (cb) cb([{ result: res }]);
            return;
          }
          if (cb) cb([{ result: { ok: true } }]);
        }
      },
      tabs: {
        query(_q, cb) { cb([tabObj]); },
        get(_id, cb) { cb(tabObj); },
        sendMessage(_id, msg, cb) {
          if (msg.type === 'GMAH_OMNI_TAB_PROBE') {
            cb({
              ok: true,
              status: {
                url: 'https://gemini.google.com/app',
                conversation_id: 'landing',
                busy: false,
                has_draft: false,
                detected_mode: activeMode,
                detected_model: activeModel
              }
            });
            return;
          }
          if (msg.type === 'GMAH_OMNI_DISPATCH') {
            cb({ accepted: true, state: 'running', conversation_id: 'chat:v235', conversation_url: mockWin.location.href });
            return;
          }
          cb({ ok: true });
        }
      }
    };

    const bgBridge = createOmniBgBridge({
      chromeApi: mockChrome,
      staggerMs: 0,
      timers: {
        setTimeout: (fn, ms) => setTimeout(fn, Math.min(Number(ms) || 0, 8)),
        clearTimeout: (id) => clearTimeout(id),
        setInterval: (fn, ms) => setInterval(fn, Math.max(Number(ms) || 50, 50)),
        clearInterval: (id) => clearInterval(id)
      }
    });

    // Dispatch 1: Carbon -> Fast (Hydrogen) + Task + medium (Hydrogen has NO Thinking level, Escape fades out async!)
    const res1 = await bgBridge.allocateAndDispatch({
      task_id: 'gwt_v235_1',
      mode: 'task',
      model: 'Fast',
      thinking_level: 'medium',
      use_mention: false,
      prompt: 'first-unfocused-submit'
    });
    assert.strictEqual(res1.accepted, true, `Dispatch 1 failed: ${JSON.stringify(res1)}`);
    assert.strictEqual(dictateClicks, 0, 'must NEVER click Dictate (^⇧D) microphone button');
    assert.strictEqual(activeMode, 'task');
    assert.strictEqual(activeModel, 'Hydrogen');
    assert.strictEqual(submittedPrompt, 'first-unfocused-submit');
    assert.strictEqual(submittedVia, 'enter', 'must fall back to Enter key on .ql-editor when Send button remains aria-disabled');
    assert.strictEqual(popoverOpen, false, 'menu must remain cleanly closed after async Escape fade-out (zero re-toggle!)');
    bgBridge.handleRuntimeMessage(
      { type: 'GMAH_OMNI_TASK_UPDATE', task_id: 'gwt_v235_1', state: 'completed' },
      { tab: { id: 88 } },
      () => {}
    );

    // Reset mock URL to /app landing and immediately run Dispatch 2: Hydrogen -> Carbon + Chat + High thinking level!
    mockWin.location.href = 'https://gemini.google.com/app';
    const res2 = await bgBridge.allocateAndDispatch({
      task_id: 'gwt_v235_2',
      mode: 'chat',
      model: 'Carbon',
      thinking_level: 'high',
      use_mention: false,
      prompt: 'second-carbon-high'
    });
    assert.strictEqual(res2.accepted, true, `Dispatch 2 failed: ${JSON.stringify(res2)}`);
    assert.strictEqual(dictateClicks, 0, 'must still NEVER click Dictate (^⇧D)');
    assert.strictEqual(activeMode, 'chat', 'must switch Task -> Chat');
    assert.strictEqual(activeModel, 'Carbon', 'must switch Hydrogen -> Carbon cleanly on consecutive dispatch');
    assert.strictEqual(activeThinking, 'high', 'must open Carbon Thinking level submenu and select High (<div tabindex="0">)');
    assert.strictEqual(submittedPrompt, 'second-carbon-high');
    bgBridge.destroy();
  });

  test('v2.3.7: extracts live <spark-thinking-steps> progress_text, ignores .remy-plan-pill while matching Task plan confirm, and reopens closed conversation_url on continuation', async () => {
    // 1. Live <spark-thinking-steps> extraction strips noise headers and returns latest clean step
    const turn = makeSimpleElement('MODEL-RESPONSE');
    const spark = makeSimpleElement('SPARK-THINKING-STEPS', {
      innerText: 'Thinking\nexpand_more\n正在读取 internal/mcp/server.go\n正在执行 go test ./...',
      textContent: 'Thinking\nexpand_more\n正在读取 internal/mcp/server.go\n正在执行 go test ./...'
    });
    turn.appendChild(spark);
    turn.querySelectorAll = (sel) => (String(sel).includes('spark-thinking-steps') ? [spark] : []);
    const mockWin = {
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
    };
    const prog = extractLiveThinkingProgress(turn, null, mockWin);
    assert.strictEqual(prog, '正在执行 go test ./...', 'must extract latest clean step line from <spark-thinking-steps>');

    // 2. .remy-plan-pill drawer toggle is excluded by isIgnoredAncestor, while Task-mode inline approval keywords match
    const planDrawerPill = makeSimpleElement('DIV', { className: 'remy-plan-pill' });
    const pillBtn = makeSimpleElement('BUTTON', { textContent: '确认', innerText: '确认' });
    planDrawerPill.appendChild(pillBtn);
    assert.strictEqual(E.isIgnoredAncestor(pillBtn), true, 'button inside .remy-plan-pill must be ignored');
    assert.ok(
      D.matchButtonLabel('确认计划', D.DEFAULT_SETTINGS.singleAllowKeywords, { mode: 'exact' }),
      'Task-mode 确认计划 must match singleAllowKeywords'
    );
    assert.ok(
      D.matchButtonLabel('Confirm plan', D.DEFAULT_SETTINGS.continueKeywords, { mode: 'exact' }),
      'Task-mode Confirm plan must match continueKeywords'
    );

    // 3. Multi-turn continuation automatically re-opens closed conversation_url in background tab
    const openedUrls = [];
    const reopenedTab = {
      id: 309,
      windowId: 1,
      url: 'https://gemini.google.com/app/75a0f3eecc702618',
      title: 'Gemini',
      active: false,
      status: 'complete'
    };
    let liveTabs = [];
    const mockChromeCont = {
      runtime: { lastError: null },
      storage: {
        local: {
          get(_k, cb) {
            cb({ [D.STORAGE_KEY]: D.mergeSettings({ omniBridgeEnabled: true, omniToken: 'tok_v237' }) });
          },
          set(_p, cb) { if (cb) cb(); }
        }
      },
      scripting: {
        insertCSS(_o, cb) { if (cb) cb(); },
        executeScript(_o, cb) { if (cb) cb([{ result: null }]); } // fallback to GMAH_OMNI_DISPATCH
      },
      tabs: {
        query(_q, cb) { cb(liveTabs); },
        get(_id, cb) { cb(reopenedTab); },
        create(createProps, cb) {
          openedUrls.push(createProps.url);
          liveTabs = [reopenedTab];
          cb(reopenedTab);
        },
        update(_id, _p, cb) { if (cb) cb(); },
        sendMessage(_id, msg, cb) {
          if (msg.type === 'GMAH_OMNI_TAB_PROBE') {
            cb({
              ok: true,
              status: {
                url: reopenedTab.url,
                conversation_id: 'chat:75a0f3eecc702618',
                busy: false,
                has_draft: false
              }
            });
            return;
          }
          if (msg.type === 'GMAH_OMNI_DISPATCH') {
            cb({
              accepted: true,
              state: 'running',
              conversation_id: 'chat:75a0f3eecc702618',
              conversation_url: reopenedTab.url
            });
            return;
          }
          cb({ ok: true });
        }
      }
    };
    const bgCont = createOmniBgBridge({
      chromeApi: mockChromeCont,
      staggerMs: 0
    });
    const contRes = await bgCont.allocateAndDispatch({
      task_id: 'gwt_cont_1',
      tab_id: 999, // original tab 999 was closed!
      conversation_url: 'https://gemini.google.com/app/75a0f3eecc702618',
      prompt: '补充边界测试'
    });
    assert.strictEqual(contRes.accepted, true, `continuation dispatch failed: ${JSON.stringify(contRes)}`);
    assert.strictEqual(contRes.tab_id, 309, 'must dispatch onto reopened conversation tab');
    assert.deepStrictEqual(
      openedUrls,
      ['https://gemini.google.com/app/75a0f3eecc702618'],
      'must reopen the exact conversation_url in background instead of blank /app'
    );
    bgCont.destroy();
  });

  test('v2.3.9: unfocused hidden tab directly clicks opacity:0 Send button DOM (via Quill instance or paste without clobber) instead of enter_key', () => {
    const rootBody = makeSimpleElement('BODY', {});
    const qlContainer = makeSimpleElement('DIV', { className: 'ql-container' });
    const editor = makeSimpleElement('DIV', {
      className: 'ql-editor textarea',
      attrs: { contenteditable: 'true', role: 'textbox' }
    });
    qlContainer.appendChild(editor);

    let sendEnabled = false;
    let sendClickedCount = 0;
    let enterPressedCount = 0;
    const sendContainer = makeSimpleElement('DIV', { className: 'send-button-container' });
    sendContainer.__opacity = '0'; // Chromium pauses :enter CSS fade-in at opacity: 0 when hidden!
    const sendBtn = makeSimpleElement('BUTTON', {
      className: 'send-button submit',
      attrs: { 'aria-label': 'Start task', 'aria-disabled': 'true' },
      onclick() {
        if (sendEnabled) sendClickedCount += 1;
      }
    });
    sendBtn.__opacity = '0';
    sendContainer.appendChild(sendBtn);
    rootBody.appendChild(qlContainer);
    rootBody.appendChild(sendContainer);

    // Live Quill instance attached to .ql-container enables Send button only when updated via Quill API ('user')
    qlContainer.__quill = {
      _text: '\n',
      getLength() { return this._text.length; },
      getText() { return this._text; },
      setText(t, source) {
        this._text = `${t}\n`;
        editor.textContent = t;
        editor.innerText = t;
        if (source === 'user' && t.trim().length > 0) {
          sendEnabled = true;
          sendBtn.setAttribute('aria-disabled', 'false');
        }
      },
      insertText(idx, t, source) {
        const base = this._text.slice(0, idx) + t + this._text.slice(idx);
        this._text = base;
        const clean = base.replace(/\n$/, '');
        editor.textContent = clean;
        editor.innerText = clean;
        if (source === 'user' && clean.trim().length > 0) {
          sendEnabled = true;
          sendBtn.setAttribute('aria-disabled', 'false');
        }
      },
      deleteText() {},
      update() {}
    };

    const origDispatch = editor.dispatchEvent.bind(editor);
    editor.dispatchEvent = (ev) => {
      origDispatch(ev);
      if (ev && ev.type === 'keydown' && ev.key === 'Enter') enterPressedCount += 1;
      return true;
    };

    const mockHiddenDoc = {
      hidden: true,
      hasFocus: () => false,
      body: rootBody,
      activeElement: null,
      createElement: (tg) => makeSimpleElement(tg, {}),
      createTextNode: (t) => ({ nodeType: 3, nodeValue: t, textContent: t }),
      createRange: () => ({ selectNodeContents() {}, collapse() {}, setStart() {} }),
      execCommand: () => false // Unfocused background tab always returns false for execCommand!
    };
    const mockWin = {
      location: { href: 'https://gemini.google.com/app' },
      getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
      getComputedStyle: (node) => ({
        display: 'block',
        visibility: 'visible',
        opacity: node && node.__opacity !== undefined ? node.__opacity : '1',
        backgroundColor: 'transparent'
      })
    };

    const wRes = mainWorldDispatchStep('write_editor', { text: '后台直点发送测试', mode: 'replace' }, mockHiddenDoc, mockWin);
    assert.strictEqual(wRes.ok, true);
    assert.strictEqual(sendEnabled, true, 'Quill user-source sync must immediately enable Send button even when unfocused');

    const cRes = mainWorldDispatchStep('click_send', { allowEnterFallback: false }, mockHiddenDoc, mockWin);
    assert.strictEqual(cRes.ok, true, 'click_send must find opacity:0 Send button in hidden background tab');
    assert.strictEqual(cRes.clickedButton, true, 'must directly click Send button DOM rather than Enter fallback');
    assert.strictEqual(cRes.method, 'click:Start task');
    assert.strictEqual(sendClickedCount, 1);
    assert.strictEqual(enterPressedCount, 0);
  });

  test('v2.3.9: stubborn background tab that refuses unfocused submit transiently activates tab, clicks Send button DOM, and restores user foreground tab', async () => {
    let currentActiveTabId = 101; // User's active foreground tab
    let workerTabActive = false;
    let sendBtnEnabled = false;
    let sendBtnClicks = 0;
    const activationSequence = [];

    const rootBody = makeSimpleElement('BODY', {});
    const composer = makeSimpleElement('DIV', { className: 'text-input-field composer' });
    const editor = makeSimpleElement('DIV', {
      className: 'ql-editor textarea',
      attrs: { contenteditable: 'true', role: 'textbox' }
    });
    const sendBtn = makeSimpleElement('BUTTON', {
      className: 'send-button',
      attrs: { 'aria-label': 'Send message', 'aria-disabled': 'true' },
      onclick() {
        if (!sendBtnEnabled) return;
        sendBtnClicks += 1;
        editor.textContent = '';
        editor.innerText = '';
        mockWin.location.href = 'https://gemini.google.com/app/conv_focused_ok';
      }
    });
    composer.appendChild(editor);
    composer.appendChild(sendBtn);
    rootBody.appendChild(composer);

    const mockWin = {
      location: { href: 'https://gemini.google.com/app' },
      getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'transparent' })
    };
    const mockDoc = {
      get hidden() { return !workerTabActive; },
      hasFocus: () => workerTabActive,
      body: rootBody,
      activeElement: editor,
      createElement: (tg) => makeSimpleElement(tg, {}),
      createTextNode: (t) => ({ nodeType: 3, nodeValue: t, textContent: t }),
      createRange: () => ({ selectNodeContents() {}, collapse() {}, setStart() {} }),
      // Simulate Chromium + Quill where ONLY focused execCommand enables the Send button, and Enter while unfocused does nothing!
      execCommand(cmd, _ui, val) {
        if (cmd === 'insertText' && workerTabActive) {
          editor.textContent = val;
          editor.innerText = val;
          sendBtnEnabled = true;
          sendBtn.setAttribute('aria-disabled', 'false');
          return true;
        }
        return false;
      }
    };

    const userFgTab = { id: 101, windowId: 1, url: 'https://example.com/work', title: 'Work', active: true, status: 'complete' };
    const workerTab = { id: 202, windowId: 1, url: 'https://gemini.google.com/app', title: 'Gemini', active: false, status: 'complete' };
    let handoffTrace = '';

    const mockChrome = {
      runtime: { lastError: null },
      storage: {
        local: {
          get(_k, cb) { cb({ [D.STORAGE_KEY]: D.mergeSettings({ omniBridgeEnabled: true, omniToken: 'tok_v239' }) }); },
          set(_p, cb) { if (cb) cb(); }
        }
      },
      scripting: {
        insertCSS(_o, cb) { if (cb) cb(); },
        executeScript(opts, cb) {
          if (opts && opts.world === 'MAIN' && typeof opts.func === 'function' && Array.isArray(opts.args)) {
            const res = mainWorldDispatchStep(opts.args[0], opts.args[1], mockDoc, mockWin);
            if (cb) cb([{ result: res }]);
            return Promise.resolve([{ result: res }]);
          }
          if (cb) cb([{ result: { ok: true } }]);
          return Promise.resolve([{ result: { ok: true } }]);
        }
      },
      tabs: {
        query(q, cb) {
          if (q && q.active === true) {
            cb([currentActiveTabId === 202 ? workerTab : userFgTab]);
            return;
          }
          cb([workerTab]);
        },
        get(id, cb) {
          cb(id === 202 ? Object.assign({}, workerTab, { active: workerTabActive }) : Object.assign({}, userFgTab, { active: currentActiveTabId === 101 }));
        },
        update(id, props, cb) {
          if (props && props.active === true) {
            currentActiveTabId = id;
            workerTabActive = id === 202;
            workerTab.active = workerTabActive;
            userFgTab.active = id === 101;
            activationSequence.push(id);
          }
          if (cb) cb(id === 202 ? workerTab : userFgTab);
        },
        sendMessage(_id, msg, cb) {
          if (msg.type === 'GMAH_OMNI_TAB_PROBE') {
            cb({ ok: true, status: { url: mockWin.location.href, conversation_id: 'landing', busy: false, has_draft: false } });
            return;
          }
          if (msg.type === 'GMAH_OMNI_DISPATCH') {
            handoffTrace = (msg.params && msg.params.ui_trace) || '';
            cb({ accepted: true, state: 'running', conversation_id: 'chat:conv_focused_ok', conversation_url: mockWin.location.href });
            return;
          }
          cb({ ok: true });
        }
      }
    };

    const fastTimers = {
      setTimeout: (fn) => setTimeout(fn, 0),
      clearTimeout: (id) => clearTimeout(id),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (id) => clearInterval(id)
    };
    const bridge = createOmniBgBridge({ chromeApi: mockChrome, timers: fastTimers, staggerMs: 0 });
    const res = await bridge.allocateAndDispatch({
      task_id: 'gwt_focus_fallback',
      use_mention: false,
      prompt: '顽固后台页瞬时唤醒直点发送'
    });

    assert.strictEqual(res.accepted, true, `expected transient focus fallback to succeed, got: ${JSON.stringify(res)}`);
    assert.strictEqual(sendBtnClicks, 1, 'must click the real Send button DOM once tab is transiently activated');
    assert.deepStrictEqual(activationSequence, [202, 101], 'must activate worker tab 202 and immediately restore user foreground tab 101');
    assert.strictEqual(currentActiveTabId, 101, 'user foreground tab 101 must remain active after dispatch');
    assert.ok(handoffTrace.includes('focus+click:Send message'), `expected focus+click trace, got: ${handoffTrace}`);
    bridge.destroy();
  });

  test('v2.3.10: cold tab waits up to 12s for Chat/Task controls, picks @mention inside <rich-textarea> or dismisses unpicked @menu so Send is never blocked', async () => {
    // Part A: @mention option mounted inside <rich-textarea> is discovered & picked cleanly
    const bodyA = makeSimpleElement('BODY', {});
    const richTa = makeSimpleElement('RICH-TEXTAREA', {});
    const edA = makeSimpleElement('DIV', {
      className: 'ql-editor',
      attrs: { contenteditable: 'true', role: 'textbox' }
    });
    const popupInsideRichTa = makeSimpleElement('DIV', {
      className: 'mention-menu',
      attrs: { role: 'listbox' }
    });
    let pickedChip = false;
    const optConnector = makeSimpleElement('MAT-OPTION', {
      attrs: { role: 'option' },
      textContent: 'omni-mcp',
      innerText: 'omni-mcp',
      onclick() {
        pickedChip = true;
        popupInsideRichTa.hidden = true;
      }
    });
    popupInsideRichTa.appendChild(optConnector);
    popupInsideRichTa.hidden = true;
    richTa.appendChild(edA);
    richTa.appendChild(popupInsideRichTa);
    bodyA.appendChild(richTa);

    const docA = {
      hidden: false,
      hasFocus: () => true,
      body: bodyA,
      activeElement: edA,
      createElement: (tg) => makeSimpleElement(tg, {}),
      createTextNode: (t) => ({ nodeType: 3, nodeValue: t, textContent: t }),
      createRange: () => ({ selectNodeContents() {}, collapse() {}, setStart() {} }),
      execCommand(cmd, _ui, val) {
        if (cmd === 'insertText') {
          edA.textContent = (edA.textContent || '') + val;
          edA.innerText = edA.textContent;
          if (String(val).startsWith('@')) popupInsideRichTa.hidden = false;
          return true;
        }
        return false;
      }
    };
    const winA = {
      location: { href: 'https://gemini.google.com/app' },
      getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'transparent' })
    };

    mainWorldDispatchStep('write_editor', { text: '@omni-mcp', mode: 'replace', triggerMention: true }, docA, winA);
    const pickRes = mainWorldDispatchStep('pick_mention', { mcpApp: 'omni-mcp' }, docA, winA);
    assert.strictEqual(pickRes.ok, true, 'must discover @mention option even when mounted inside <rich-textarea>');
    assert.strictEqual(pickedChip, true);

    // Part B: Cold new tab whose Chat/Task pills mount after 42 hydration ticks (~8.4s), AND whose @mention menu has NO match
    // (blocking Send until Escape dismisses the open @ menu!)
    let hydrateCalls = 0;
    let modeMounted = false;
    let activeMode = 'chat';
    let mentionPopupBlockingSend = false;
    let submittedFinal = '';

    const bodyB = makeSimpleElement('BODY', {});
    const modeBarB = makeSimpleElement('DIV', { className: 'mode-bar' });
    const chatB = makeSimpleElement('BUTTON', {
      textContent: 'Chat',
      innerText: 'Chat',
      attrs: { 'aria-pressed': 'true' },
      onclick() {
        activeMode = 'chat';
        chatB.setAttribute('aria-pressed', 'true');
        taskB.setAttribute('aria-pressed', 'false');
      }
    });
    const taskB = makeSimpleElement('BUTTON', {
      textContent: 'Task',
      innerText: 'Task',
      attrs: { 'aria-pressed': 'false' },
      onclick() {
        activeMode = 'task';
        taskB.setAttribute('aria-pressed', 'true');
        chatB.setAttribute('aria-pressed', 'false');
      }
    });
    const compB = makeSimpleElement('DIV', { className: 'text-input-field composer' });
    const edB = makeSimpleElement('DIV', {
      className: 'ql-editor',
      attrs: { contenteditable: 'true', role: 'textbox' }
    });
    const origEdBDispatch = edB.dispatchEvent.bind(edB);
    edB.dispatchEvent = (ev) => {
      origEdBDispatch(ev);
      if (ev && ev.type === 'keydown' && ev.key === 'Escape') {
        mentionPopupBlockingSend = false;
        unmatchedMenu.hidden = true;
      }
      return true;
    };
    const unmatchedMenu = makeSimpleElement('DIV', { className: 'mention-menu', attrs: { role: 'listbox' } });
    unmatchedMenu.appendChild(makeSimpleElement('MAT-OPTION', { attrs: { role: 'option' }, textContent: 'Gmail', innerText: 'Gmail' }));
    unmatchedMenu.hidden = true;

    const sendB = makeSimpleElement('BUTTON', {
      className: 'send-button',
      attrs: { 'aria-label': 'Send message' },
      onclick() {
        if (mentionPopupBlockingSend) return; // Simulates open @ dropdown swallowing/blocking Send!
        const txt = String(edB.innerText || edB.textContent || '').trim();
        if (!txt) return;
        submittedFinal = txt;
        edB.textContent = '';
        edB.innerText = '';
        winB.location.href = 'https://gemini.google.com/app/conv_v2310_ok';
      }
    });
    compB.appendChild(edB);
    compB.appendChild(unmatchedMenu);
    compB.appendChild(sendB);
    bodyB.appendChild(modeBarB);
    bodyB.appendChild(compB);

    const winB = {
      location: { href: 'https://gemini.google.com/app' },
      KeyboardEvent: function (type, init) { return Object.assign({ type }, init || {}); },
      getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'transparent' })
    };
    const docB = {
      hidden: false,
      hasFocus: () => true,
      body: bodyB,
      activeElement: edB,
      createElement: (tg) => makeSimpleElement(tg, {}),
      createTextNode: (t) => ({ nodeType: 3, nodeValue: t, textContent: t }),
      createRange: () => ({ selectNodeContents() {}, collapse() {}, setStart() {} }),
      execCommand(cmd, _ui, val) {
        if (cmd === 'insertText') {
          edB.textContent = val;
          edB.innerText = val;
          if (String(val).startsWith('@')) {
            mentionPopupBlockingSend = true;
            unmatchedMenu.hidden = false;
          }
          return true;
        }
        return false;
      }
    };

    const coldTab = { id: 303, windowId: 1, url: 'https://gemini.google.com/app', title: 'Gemini', active: false, status: 'complete' };
    const fgTab = { id: 101, windowId: 1, url: 'https://example.com', title: 'FG', active: true, status: 'complete' };
    let curActive = 101;
    const mockChromeB = {
      runtime: { lastError: null },
      storage: {
        local: {
          get(_k, cb) { cb({ [D.STORAGE_KEY]: D.mergeSettings({ omniBridgeEnabled: true, omniToken: 'tok_v2310' }) }); },
          set(_p, cb) { if (cb) cb(); }
        }
      },
      scripting: {
        insertCSS(_o, cb) { if (cb) cb(); },
        executeScript(opts, cb) {
          if (opts && opts.world === 'MAIN' && Array.isArray(opts.args)) {
            if (opts.args[0] === 'prepare') {
              hydrateCalls += 1;
              if (hydrateCalls >= 42 && !modeMounted) {
                modeMounted = true;
                modeBarB.appendChild(chatB);
                modeBarB.appendChild(taskB);
              }
            }
            const res = mainWorldDispatchStep(opts.args[0], opts.args[1], docB, winB);
            if (cb) cb([{ result: res }]);
            return Promise.resolve([{ result: res }]);
          }
          if (cb) cb([{ result: { ok: true } }]);
          return Promise.resolve([{ result: { ok: true } }]);
        }
      },
      tabs: {
        query(q, cb) {
          if (q && q.active === true) { cb([curActive === 303 ? coldTab : fgTab]); return; }
          cb([coldTab]);
        },
        get(id, cb) { cb(id === 303 ? coldTab : fgTab); },
        create(_p, cb) { cb(coldTab); },
        update(id, props, cb) {
          if (props && props.active === true) {
            curActive = id;
            coldTab.active = id === 303;
            fgTab.active = id === 101;
          }
          if (cb) cb(id === 303 ? coldTab : fgTab);
        },
        sendMessage(_id, msg, cb) {
          if (msg.type === 'GMAH_OMNI_TAB_PROBE') {
            cb({ ok: true, status: { url: winB.location.href, conversation_id: 'landing', busy: false, has_draft: false } });
            return;
          }
          if (msg.type === 'GMAH_OMNI_DISPATCH') {
            cb({ accepted: true, state: 'running', conversation_id: 'chat:conv_v2310_ok', conversation_url: winB.location.href });
            return;
          }
          cb({ ok: true });
        }
      }
    };

    const bridgeB = createOmniBgBridge({
      chromeApi: mockChromeB,
      timers: {
        setTimeout: (fn) => setTimeout(fn, 0),
        clearTimeout: (id) => clearTimeout(id),
        setInterval: (fn, ms) => setInterval(fn, ms),
        clearInterval: (id) => clearInterval(id)
      },
      staggerMs: 0
    });
    const outB = await bridgeB.allocateAndDispatch({
      task_id: 'gwt_cold_10s',
      new_tab: true,
      mode: 'task',
      mcp_app: 'custom-connector',
      prompt: '冷启动延迟水合与弹窗关闭测试'
    });
    assert.strictEqual(outB.accepted, true, `expected cold tab 42-tick hydration + Escape @menu dismissal to succeed, got: ${JSON.stringify(outB)}`);
    assert.strictEqual(activeMode, 'task', 'must wait >8s (42 ticks) for Task mode pill and switch cleanly');
    assert.strictEqual(mentionPopupBlockingSend, false, 'must dismiss unpicked @mention dropdown via Escape before clicking Send');
    assert.ok(submittedFinal.includes('冷启动延迟水合与弹窗关闭测试'));
    assert.strictEqual(curActive, 101, 'must restore foreground tab 101 after submission');
    bridgeB.destroy();
  });

  test('v2.3.11: tab_id reuse on completed Neon/Task thread ignores history inputs/file-previews, ql-blank placeholders & pinned @chip, and inherits locked thread mode', async () => {
    const body = makeSimpleElement('BODY', {});

    // 1. Historical <user-query> with inline edit textarea + attachment preview (must NOT be mistaken for composer draft!)
    const prevUserTurn = makeSimpleElement('USER-QUERY', {});
    const historyEditTa = makeSimpleElement('TEXTAREA', { value: '上一轮已发送的提示词' });
    historyEditTa.value = '上一轮已发送的提示词';
    const historyUserAttach = makeSimpleElement('DIV', { className: 'file-preview' });
    prevUserTurn.appendChild(historyEditTa);
    prevUserTurn.appendChild(historyUserAttach);

    // 2. Historical <model-response> with <spark-thinking-steps> + generated .attachment-preview card
    const prevModelTurn = makeSimpleElement('MODEL-RESPONSE', {
      innerText: '上一轮 Neon 回复结果',
      textContent: '上一轮 Neon 回复结果'
    });
    prevModelTurn.appendChild(makeSimpleElement('SPARK-THINKING-STEPS', { innerText: 'Complete', textContent: 'Complete' }));
    prevModelTurn.appendChild(makeSimpleElement('DIV', { className: 'attachment-preview' }));

    // 3. Bottom composer (<input-area-v2> -> <rich-textarea> -> .ql-editor.ql-blank) with residual hidden/placeholder nodes & NBSP
    const inputArea = makeSimpleElement('INPUT-AREA-V2', { className: 'input-area-container' });
    const richTa = makeSimpleElement('RICH-TEXTAREA', { className: 'text-input-field composer' });
    const composerEd = makeSimpleElement('DIV', {
      className: 'ql-editor ql-blank textarea new-input-ui',
      attrs: { contenteditable: 'true', role: 'textbox', 'data-placeholder': 'Ask Gemini' }
    });
    const hiddenSr = makeSimpleElement('SPAN', {
      className: 'cdk-visually-hidden',
      innerText: 'Ask Gemini',
      textContent: 'Ask Gemini'
    });
    const phNode = makeSimpleElement('SPAN', {
      className: 'placeholder',
      attrs: { 'data-placeholder': 'Ask Gemini' },
      innerText: 'Ask Gemini',
      textContent: 'Ask Gemini'
    });
    const blankP = makeSimpleElement('P', { innerText: '\u00A0\u200B', textContent: '\u00A0\u200B' });
    composerEd.childNodes = [hiddenSr, phNode, blankP];
    composerEd.appendChild(hiddenSr);
    composerEd.appendChild(phNode);
    composerEd.appendChild(blankP);

    const modelBtn = makeSimpleElement('BUTTON', {
      className: 'gds-mode-switch-button',
      innerText: '4 Neon',
      textContent: '4 Neon'
    });
    modelBtn.appendChild(makeSimpleElement('SPAN', { innerText: '4 Neon', textContent: '4 Neon' }));

    let sentReusePrompt = '';
    let userTurnCount = 1;
    const sendBtn = makeSimpleElement('BUTTON', {
      className: 'send-button',
      attrs: { 'aria-label': 'Send message' },
      onclick() {
        const txt = String(composerEd.innerText || composerEd.textContent || '').trim();
        if (!txt) return;
        sentReusePrompt = txt;
        userTurnCount += 1;
        const newTurn = makeSimpleElement('USER-QUERY', { innerText: txt, textContent: txt });
        body.appendChild(newTurn);
        composerEd.textContent = '';
        composerEd.innerText = '';
        composerEd.childNodes = [];
      }
    });

    richTa.appendChild(composerEd);
    inputArea.appendChild(richTa);
    inputArea.appendChild(modelBtn);
    inputArea.appendChild(sendBtn);
    body.appendChild(prevUserTurn);
    body.appendChild(prevModelTurn);
    body.appendChild(inputArea);

    const doc = {
      hidden: false,
      hasFocus: () => true,
      body,
      activeElement: composerEd,
      createElement: (tg) => makeSimpleElement(tg, {}),
      createTextNode: (t) => ({ nodeType: 3, nodeValue: t, textContent: t }),
      createRange: () => ({ selectNodeContents() {}, collapse() {}, setStart() {} }),
      execCommand(cmd, _ui, val) {
        if (cmd === 'insertText') {
          composerEd.classList.remove('ql-blank');
          composerEd.childNodes = [{ nodeType: 3, nodeValue: val, textContent: val }];
          composerEd.textContent = val;
          composerEd.innerText = val;
          return true;
        }
        return false;
      }
    };
    const win = {
      location: { href: 'https://gemini.google.com/app/neon_done_90', hostname: 'gemini.google.com' },
      KeyboardEvent: function (type, init) { return Object.assign({ type }, init || {}); },
      getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', backgroundColor: 'transparent' })
    };

    const prepCheck = mainWorldDispatchStep('prepare', { mcpApp: 'omni-mcp' }, doc, win);
    assert.strictEqual(prepCheck.ok, true);
    assert.strictEqual(prepCheck.hasDraft, false, 'completed Task/Neon tab must NOT false-trigger hasDraft on history previews or ql-blank placeholders');
    assert.strictEqual(prepCheck.inferredThreadMode, 'task', 'must infer task mode from existing <spark-thinking-steps>');

    // Also verify a solo pinned @omni-mcp chip in composer does not trigger hasDraft, while real user draft still does!
    composerEd.classList.remove('ql-blank');
    composerEd.childNodes = [{ nodeType: 3, nodeValue: '@omni-mcp ', textContent: '@omni-mcp ' }];
    assert.strictEqual(
      mainWorldDispatchStep('prepare', { mcpApp: 'omni-mcp' }, doc, win).hasDraft,
      false,
      'solo pinned @omni-mcp chip from previous turn must not block reuse'
    );
    composerEd.childNodes = [{ nodeType: 3, nodeValue: '用户手写一半的真实草稿', textContent: '用户手写一半的真实草稿' }];
    assert.strictEqual(
      mainWorldDispatchStep('prepare', { mcpApp: 'omni-mcp' }, doc, win).hasDraft,
      true,
      'real user text in composer MUST still trigger Web2Term draft guard'
    );
    // Reset to empty ql-blank for full E2E tab_id reuse dispatch (note: no Chat/Task mode pills on /app/neon_done_90!)
    composerEd.classList.add('ql-blank');
    composerEd.childNodes = [hiddenSr, phNode, blankP];

    const neonTab = {
      id: 538590,
      windowId: 1,
      url: 'https://gemini.google.com/app/neon_done_90',
      title: 'Neon Worker',
      active: true,
      status: 'complete'
    };
    let traceOut = '';
    const mockChrome = {
      runtime: { lastError: null },
      storage: {
        local: {
          get(_k, cb) { cb({ [D.STORAGE_KEY]: D.mergeSettings({ omniBridgeEnabled: true, omniToken: 'tok_v2311', omniDefaultMode: 'task' }) }); },
          set(_p, cb) { if (cb) cb(); }
        }
      },
      scripting: {
        insertCSS(_o, cb) { if (cb) cb(); },
        executeScript(opts, cb) {
          if (opts && opts.world === 'MAIN' && Array.isArray(opts.args)) {
            const res = mainWorldDispatchStep(opts.args[0], opts.args[1], doc, win);
            if (cb) cb([{ result: res }]);
            return Promise.resolve([{ result: res }]);
          }
          if (cb) cb([{ result: { ok: true } }]);
          return Promise.resolve([{ result: { ok: true } }]);
        }
      },
      tabs: {
        query(_q, cb) { cb([neonTab]); },
        get(_id, cb) { cb(neonTab); },
        update(_id, _p, cb) { if (cb) cb(neonTab); },
        sendMessage(_id, msg, cb) {
          if (msg.type === 'GMAH_OMNI_TAB_PROBE') {
            cb({
              ok: true,
              status: {
                url: win.location.href,
                conversation_id: 'chat:neon_done_90',
                busy: false,
                has_draft: false,
                detected_mode: 'task',
                detected_model: '4 Neon'
              }
            });
            return;
          }
          if (msg.type === 'GMAH_OMNI_DISPATCH') {
            traceOut = (msg.params && msg.params.ui_trace) || '';
            cb({ accepted: true, state: 'running', conversation_id: 'chat:neon_done_90', conversation_url: win.location.href });
            return;
          }
          cb({ ok: true });
        }
      }
    };
    const bg = createOmniBgBridge({
      chromeApi: mockChrome,
      timers: {
        setTimeout: (fn) => setTimeout(fn, 0),
        clearTimeout: (id) => clearTimeout(id),
        setInterval: (fn, ms) => setInterval(fn, ms),
        clearInterval: (id) => clearInterval(id)
      },
      staggerMs: 0
    });
    const reuseOut = await bg.allocateAndDispatch({
      task_id: 'gwt_reuse_neon',
      tab_id: 538590,
      mode: 'task',
      model: 'Neon',
      use_mention: false,
      prompt: '复用空闲 Neon 页执行第二轮任务'
    });
    assert.strictEqual(reuseOut.accepted, true, `tab_id reuse failed: ${JSON.stringify(reuseOut)}`);
    assert.strictEqual(sentReusePrompt, '复用空闲 Neon 页执行第二轮任务');
    assert.strictEqual(userTurnCount, 2);
    assert.ok(traceOut.includes('沿用当前会话'), `expected locked thread mode reuse trace, got: ${traceOut}`);
    bg.destroy();
  });

  test('v2.3.11: completed Task turn with [进度:Complete] and residual progressbar releases busy=false immediately so continue_task_id succeeds', async () => {
    const completedTurn = makeSimpleElement('MODEL-RESPONSE', {
      innerText: '解答完毕\n【任务完成】',
      textContent: '解答完毕\n【任务完成】'
    });
    const sparkDone = makeSimpleElement('SPARK-THINKING-STEPS', {
      innerText: 'Thinking\nComplete',
      textContent: 'Thinking\nComplete'
    });
    const finishedBar = makeSimpleElement('DIV', {
      attrs: { role: 'progressbar', 'aria-valuenow': '100', 'aria-valuemax': '100' }
    });
    const lingeringIndeterminateBar = makeSimpleElement('MAT-PROGRESS-BAR', {});
    const copyBtn = makeSimpleElement('BUTTON', {
      attrs: { 'aria-label': 'Copy response' }
    });
    completedTurn.appendChild(sparkDone);
    completedTurn.appendChild(finishedBar);
    completedTurn.appendChild(lingeringIndeterminateBar);
    completedTurn.appendChild(copyBtn);
    completedTurn.querySelectorAll = (sel) => {
      const s = String(sel);
      const hits = [];
      if (s.includes('spark-thinking-steps')) hits.push(sparkDone);
      if (s.includes('progressbar') || s.includes('mat-progress-bar')) {
        hits.push(finishedBar, lingeringIndeterminateBar);
      }
      if (s.includes('Copy')) hits.push(copyBtn);
      return hits;
    };

    const composerEd = makeSimpleElement('DIV', {
      className: 'ql-editor ql-blank',
      attrs: { contenteditable: 'true', role: 'textbox' }
    });
    const doc = {
      nodeType: 9,
      title: 'web49',
      body: {
        nodeType: 1,
        querySelectorAll(sel) {
          const s = String(sel);
          if (s.includes('model-response')) return [completedTurn];
          if (s.includes('ql-editor') || s.includes('contenteditable')) return [composerEd];
          if (s.includes('spark-thinking-steps')) return [sparkDone];
          return [];
        }
      },
      querySelectorAll(sel) { return this.body.querySelectorAll(sel); }
    };
    const win = {
      location: { href: 'https://gemini.google.com/app/web49slug', hostname: 'gemini.google.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
    };

    const cBridge = createOmniContentBridge({ doc, win, sendToBackground() {} });
    const st = cBridge.getTabStatus('omni-mcp');
    assert.strictEqual(st.busy, false, 'completed Task turn showing Complete + footer actions must NOT stay busy=true');
    assert.strictEqual(st.progress_text, '', 'idle completed tab must clear progress_text so [生成中 · 进度:Complete] never lingers');
    assert.strictEqual(st.has_draft, false);
    cBridge.destroy();

    // Belt-and-suspenders: even if an older content script reported busy=true with progress_text="Complete" and active_task_id="",
    // bg bridge clears the stale Complete busy flag so continue_task_id dispatches smoothly!
    const web49Tab = {
      id: 538578,
      windowId: 1,
      url: 'https://gemini.google.com/app/web49slug',
      title: 'web49',
      active: false,
      status: 'complete'
    };
    const mockChromeCont = {
      runtime: { lastError: null },
      storage: {
        local: {
          get(_k, cb) { cb({ [D.STORAGE_KEY]: D.mergeSettings({ omniBridgeEnabled: true, omniToken: 'tok_cont49' }) }); },
          set(_p, cb) { if (cb) cb(); }
        }
      },
      scripting: {
        insertCSS(_o, cb) { if (cb) cb(); },
        executeScript(_o, cb) { if (cb) cb([{ result: null }]); }
      },
      tabs: {
        query(_q, cb) { cb([web49Tab]); },
        get(_id, cb) { cb(web49Tab); },
        update(_id, _p, cb) { if (cb) cb(web49Tab); },
        sendMessage(_id, msg, cb) {
          if (msg.type === 'GMAH_OMNI_TAB_PROBE') {
            cb({
              ok: true,
              status: {
                url: web49Tab.url,
                conversation_id: 'chat:web49slug',
                busy: true,
                progress_text: 'Complete',
                active_task_id: '',
                has_draft: false
              }
            });
            return;
          }
          if (msg.type === 'GMAH_OMNI_DISPATCH') {
            cb({ accepted: true, state: 'running', conversation_id: 'chat:web49slug', conversation_url: web49Tab.url });
            return;
          }
          cb({ ok: true });
        }
      }
    };
    const bgCont = createOmniBgBridge({ chromeApi: mockChromeCont, staggerMs: 0 });
    const contOut = await bgCont.allocateAndDispatch({
      task_id: 'gwt_cont_web49',
      tab_id: 538578,
      conversation_url: 'https://gemini.google.com/app/web49slug',
      prompt: '基于上一轮诊断继续给出代码补丁'
    });
    assert.strictEqual(contOut.accepted, true, `continue_task_id on completed web49 tab failed: ${JSON.stringify(contOut)}`);
    assert.strictEqual(contOut.tab_id, 538578);
    bgCont.destroy();
  });

  test('v2.3.12: collectSearchRoots caches large DOM shadow roots & response fingerprints avoid innerText reflow', () => {
    const sr = { nodeType: 11, querySelectorAll: () => [] };
    const dummyNodes = [];
    for (let i = 0; i < 350; i++) {
      dummyNodes.push(i === 10 ? { nodeType: 1, shadowRoot: sr } : { nodeType: 1 });
    }
    sr.host = { isConnected: true };
    let starScans = 0;
    const largeBody = {
      nodeType: 1,
      querySelectorAll(sel) {
        if (sel === '*') {
          starScans += 1;
          return dummyNodes;
        }
        return [];
      }
    };
    E.invalidateSearchRootCache();
    for (let k = 0; k < 5; k++) {
      const roots = E.collectSearchRoots(largeBody, []);
      assert.strictEqual(roots.length, 2, 'should include body and cached ShadowRoot');
      assert.strictEqual(roots[1], sr);
    }
    assert.strictEqual(starScans, 1, `expected single querySelectorAll("*") scan on cached large DOM, got ${starScans}`);
    E.invalidateSearchRootCache();
    E.collectSearchRoots(largeBody, []);
    assert.strictEqual(starScans, 2, 'invalidateSearchRootCache must force fresh scan');

    let innerTextReads = 0;
    const bigTurn = {
      nodeType: 1,
      textContent: 'A'.repeat(6000) + ' final_unique_tail_marker',
      get innerText() {
        innerTextReads += 1;
        return this.textContent;
      }
    };
    const fp1 = E.computeResponseFingerprint([bigTurn]);
    const fp2 = E.computeContentFingerprint([bigTurn]);
    assert.ok(fp1 && fp1.includes('final_unique_tail_marker'));
    assert.ok(fp2 && fp2.includes('final_unique_tail_marker'));
    assert.strictEqual(innerTextReads, 0, 'fingerprints must read textContent without forcing innerText reflow');
  });

  test('v2.3.12: collapsed empty-text Task turn & ghost hidden stop button complete cleanly while code Copy button is ignored', async () => {
    const codeCopyBtn = {
      nodeType: 1,
      tagName: 'BUTTON',
      getAttribute(k) { return k === 'aria-label' ? 'Copy code' : ''; },
      closest(sel) { return String(sel).includes('pre') || String(sel).includes('code') ? {} : null; }
    };
    const streamingCodeTurn = {
      nodeType: 1,
      tagName: 'MODEL-RESPONSE',
      querySelectorAll(sel) {
        return String(sel).includes('Copy') ? [codeCopyBtn] : [];
      }
    };
    const win = {
      location: { href: 'https://gemini.google.com/app/task_hang_test', hostname: 'gemini.google.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
    };
    assert.strictEqual(
      hasTurnCompletionActions(streamingCodeTurn, win),
      false,
      'code block Copy button must NOT be mistaken for turn completion actions'
    );

    const thumbUpBtn = {
      nodeType: 1,
      tagName: 'BUTTON',
      getAttribute(k) { return k === 'aria-label' ? 'Good response' : ''; },
      closest() { return null; }
    };
    const collapsedDoneTurn = {
      nodeType: 1,
      tagName: 'MODEL-RESPONSE',
      textContent: '',
      innerText: '',
      querySelectorAll(sel) {
        const s = String(sel);
        if (s.includes('Good response') || s.includes('message-actions')) return [thumbUpBtn];
        if (s.includes('spark-thinking-steps')) {
          return [{ nodeType: 1, innerText: 'Complete', textContent: 'Complete', closest: () => null }];
        }
        return [];
      }
    };
    const ghostStopBtn = {
      nodeType: 1,
      tagName: 'BUTTON',
      className: 'stop-button',
      getAttribute(k) { return k === 'aria-label' ? 'Stop' : ''; },
      closest() { return null; }
    };
    const doc = {
      nodeType: 9,
      hidden: true,
      title: 'Gemini Task',
      body: {
        nodeType: 1,
        querySelectorAll(sel) {
          const s = String(sel);
          if (s.includes('model-response')) return [collapsedDoneTurn];
          if (s.includes('stop-button') || s.includes('Stop')) return [ghostStopBtn];
          if (s.includes('spark-thinking-steps')) {
            return [{ nodeType: 1, innerText: 'Complete', textContent: 'Complete', closest: () => null }];
          }
          return [];
        }
      },
      querySelectorAll(sel) { return this.body.querySelectorAll(sel); }
    };

    let now = 100000;
    const sentEvents = [];
    const cBridge = createOmniContentBridge({
      doc,
      win,
      now: () => now,
      timers: { setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {} },
      sendToBackground(msg) { sentEvents.push(msg); }
    });
    const dispRes = await cBridge.dispatchTask({
      task_id: 'gwt_collapsed_hang',
      prompt: 'test task',
      already_submitted_in_main_world: true,
      baseline_turn_count: 0,
      detected_mode: 'task',
      detected_model: 'Neon'
    });
    assert.strictEqual(dispRes.accepted, true);

    // Advance 9s with unchanged DOM: ghost stop button + empty collapsed text must still settle & complete!
    now += 9000;
    cBridge.checkActiveTaskProgress();
    const completedEvt = sentEvents.find((e) => e.type === 'GMAH_OMNI_TASK_UPDATE' && e.state === 'completed');
    assert.ok(completedEvt, `expected collapsed Task with ghost stop button to complete cleanly, events=${JSON.stringify(sentEvents)}`);
    assert.ok(completedEvt.response_text.includes('Task completed'), `expected fallback summary, got: ${completedEvt.response_text}`);
    cBridge.destroy();
  });

  test('v2.3.12: new_tab stale conversation redirect recovers via click_new_chat or rejects cleanly without hijacking old thread', async () => {
    const makeMockChrome = (recoverOnNewChat) => {
      let currentUrl = 'https://gemini.google.com/app/b84d4b6863246ee6';
      let currentTurns = 2;
      let newChatClicks = 0;
      const createdTab = { id: 901, windowId: 1, url: 'https://gemini.google.com/app', active: false, status: 'complete' };
      const chromeApi = {
        runtime: { lastError: null },
        storage: {
          local: {
            get(_k, cb) { cb({ [D.STORAGE_KEY]: D.mergeSettings({ omniBridgeEnabled: true, omniToken: 'tok_stale', omniAutoOpenTabs: true }) }); },
            set(_p, cb) { if (cb) cb(); }
          }
        },
        scripting: {
          insertCSS(_o, cb) { if (cb) cb(); },
          executeScript(spec, cb) {
            const step = spec.args && spec.args[0];
            if (!step) { cb([{ result: { ok: true } }]); return; }
            if (step === 'prepare') {
              cb([{
                result: {
                  handled: true,
                  ok: true,
                  hasDraft: false,
                  url: currentUrl,
                  userTurns: currentTurns,
                  asstTurns: currentTurns,
                  currentModel: 'Carbon',
                  currentMode: currentTurns === 0 ? 'task' : '',
                  hasModeControls: currentTurns === 0
                }
              }]);
              return;
            }
            if (step === 'click_new_chat') {
              newChatClicks += 1;
              if (recoverOnNewChat) {
                currentUrl = 'https://gemini.google.com/app';
                currentTurns = 0;
                cb([{ result: { handled: true, ok: true } }]);
              } else {
                cb([{ result: { handled: true, ok: false, reason: 'new_chat_trigger_not_found' } }]);
              }
              return;
            }
            if (step === 'switch_mode') { cb([{ result: { handled: true, ok: true, already: true, activeMode: 'task' } }]); return; }
            if (step === 'write_editor') { cb([{ result: { handled: true, ok: true, length: 12 } }]); return; }
            if (step === 'click_send') { cb([{ result: { handled: true, ok: true, method: 'click:Send', clickedButton: true } }]); return; }
            if (step === 'check_submitted') { cb([{ result: { handled: true, submitted: true, url: 'https://gemini.google.com/app/fresh_new_id' } }]); return; }
            cb([{ result: { handled: true, ok: true } }]);
          }
        },
        tabs: {
          query(_q, cb) { cb([]); },
          create(_opts, cb) { cb(createdTab); },
          get(_id, cb) { cb(createdTab); },
          update(_id, _p, cb) { if (cb) cb(createdTab); },
          sendMessage(_id, msg, cb) {
            if (msg.type === 'GMAH_OMNI_TAB_PROBE') {
              cb({ ok: true, status: { url: currentUrl, conversation_id: currentTurns ? 'chat:b84d4b6863246ee6' : 'landing', non_chat: false } });
              return;
            }
            if (msg.type === 'GMAH_OMNI_DISPATCH') {
              cb({ accepted: true, state: 'running', conversation_id: 'chat:fresh_new_id', conversation_url: 'https://gemini.google.com/app/fresh_new_id' });
              return;
            }
            cb({ ok: true });
          }
        }
      };
      return { chromeApi, getNewChatClicks: () => newChatClicks };
    };

    // Case 1: click_new_chat recovers to fresh /app -> dispatch succeeds
    const rec = makeMockChrome(true);
    const bg1 = createOmniBgBridge({ chromeApi: rec.chromeApi, staggerMs: 0 });
    const r1 = await bg1.allocateAndDispatch({
      task_id: 'gwt_stale_recover',
      prompt: 'fresh task',
      new_tab: true,
      mode: 'task',
      use_mention: false
    });
    assert.strictEqual(r1.accepted, true, `expected recovery to succeed: ${JSON.stringify(r1)}`);
    assert.strictEqual(rec.getNewChatClicks(), 1);
    bg1.destroy();

    // Case 2: cannot recover -> rejects cleanly without polluting stale conversation
    const fail = makeMockChrome(false);
    const bg2 = createOmniBgBridge({ chromeApi: fail.chromeApi, staggerMs: 0 });
    const r2 = await bg2.allocateAndDispatch({
      task_id: 'gwt_stale_abort',
      prompt: 'fresh task',
      new_tab: true,
      mode: 'task',
      use_mention: false
    });
    assert.strictEqual(r2.accepted, false);
    assert.ok(String(r2.error || '').includes('重定向到历史会话'), `expected stale redirect guard error, got: ${r2.error}`);
    bg2.destroy();
  });

  test('v2.3.12: close_tabs RPC protects non-Gemini, landing, busy, and draft tabs while supporting close_idle and force', async () => {
    let tabsState = [
      { id: 10, windowId: 1, url: 'https://gemini.google.com/app', active: false, status: 'complete', _st: { conversation_id: 'landing', busy: false, has_draft: false } },
      { id: 11, windowId: 1, url: 'https://gemini.google.com/app/done_old', active: false, status: 'complete', _st: { conversation_id: 'chat:done_old', busy: false, has_draft: false } },
      { id: 12, windowId: 1, url: 'https://gemini.google.com/app/running_now', active: false, status: 'complete', _st: { conversation_id: 'chat:running_now', busy: true, active_task_id: 'gwt_busy12', has_draft: false } },
      { id: 13, windowId: 1, url: 'https://gemini.google.com/app/has_draft', active: false, status: 'complete', _st: { conversation_id: 'chat:has_draft', busy: false, has_draft: true } }
    ];
    const removedIds = [];
    const mockChrome = {
      runtime: { lastError: null },
      storage: {
        local: {
          get(_k, cb) { cb({ [D.STORAGE_KEY]: D.mergeSettings({ omniBridgeEnabled: true, omniToken: 'tok_close' }) }); },
          set(_p, cb) { if (cb) cb(); }
        }
      },
      tabs: {
        query(_q, cb) { cb(tabsState.slice()); },
        remove(id, cb) {
          removedIds.push(id);
          tabsState = tabsState.filter((t) => t.id !== id);
          if (cb) cb();
        },
        sendMessage(id, msg, cb) {
          const hit = tabsState.find((t) => t.id === id);
          if (msg.type === 'GMAH_OMNI_TAB_PROBE' && hit) {
            cb({ ok: true, status: Object.assign({ url: hit.url, title: 'Gemini', non_chat: false }, hit._st) });
            return;
          }
          cb({ ok: true });
        }
      }
    };

    const bg = createOmniBgBridge({ chromeApi: mockChrome, staggerMs: 0 });

    // 1. close_idle closes ONLY idle historical tab 11 (keeps landing 10, busy 12, draft 13)
    const resIdle = await bg.handleCloseTabs({ close_idle: true });
    assert.deepStrictEqual(resIdle.closed, [11]);
    assert.strictEqual(resIdle.remaining_tabs, 3);

    // 2. Explicit close without force skips busy 12, draft 13, and unknown/non-Gemini 999
    const resSafe = await bg.handleCloseTabs({ tab_ids: [12, 13, 999], force: false });
    assert.deepStrictEqual(resSafe.closed, []);
    assert.strictEqual(resSafe.skipped.length, 3);
    assert.strictEqual(resSafe.skipped.find((s) => s.tab_id === 12).reason, 'tab_busy');
    assert.strictEqual(resSafe.skipped.find((s) => s.tab_id === 13).reason, 'has_draft');
    assert.strictEqual(resSafe.skipped.find((s) => s.tab_id === 999).reason, 'not_found_or_not_gemini_tab');

    // 3. Explicit close with force=true closes busy tab 12 cleanly
    const resForce = await bg.handleCloseTabs({ tab_ids: [12], force: true });
    assert.deepStrictEqual(resForce.closed, [12]);
    assert.deepStrictEqual(removedIds, [11, 12]);
    bg.destroy();
  });

  test('v2.3.13: pending MCP approval card never falsely completes after 18s and forces immediate scanOnce()', async () => {
    let approvalVisible = true;
    let forceScanCount = 0;
    const allowBtn = {
      nodeType: 1,
      tagName: 'BUTTON',
      disabled: false,
      textContent: 'Allow',
      innerText: 'Allow',
      closest() { return null; }
    };
    const pausedTurn = {
      nodeType: 1,
      tagName: 'MODEL-RESPONSE',
      textContent: 'Let Gemini share info with omni-mcp',
      innerText: 'Let Gemini share info with omni-mcp',
      querySelectorAll() { return []; }
    };
    const doc = {
      nodeType: 9,
      hidden: true,
      title: 'Gemini Task',
      body: {
        nodeType: 1,
        querySelectorAll(sel) {
          const s = String(sel);
          if (s.includes('model-response')) return [pausedTurn];
          if (s.includes('button') && approvalVisible) return [allowBtn];
          return [];
        }
      },
      querySelectorAll(sel) { return this.body.querySelectorAll(sel); }
    };
    const win = {
      location: { href: 'https://gemini.google.com/app/approval_hold_test', hostname: 'gemini.google.com' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
    };

    let now = 200000;
    const sentEvents = [];
    const mockEng = {
      settings: { idleSettleMs: 1800 },
      stats: { allowCount: 0 },
      clickedElements: new Set(),
      scanOnce() {
        forceScanCount += 1;
        return { action: 'noop' };
      }
    };
    const cBridge = createOmniContentBridge({
      doc,
      win,
      now: () => now,
      engine: mockEng,
      timers: { setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {} },
      sendToBackground(msg) { sentEvents.push(msg); }
    });
    const dispRes = await cBridge.dispatchTask({
      task_id: 'gwt_approval_hold',
      prompt: 'test mcp approval',
      already_submitted_in_main_world: true,
      baseline_turn_count: 0,
      detected_mode: 'task',
      detected_model: 'Carbon'
    });
    assert.strictEqual(dispRes.accepted, true);

    // Advance 30s with approval card still visible and NO stop button: must NOT falsely complete!
    now += 30000;
    cBridge.checkActiveTaskProgress({ fromTick: true, justScanned: true });
    assert.strictEqual(
      sentEvents.some((e) => e.type === 'GMAH_OMNI_TASK_UPDATE' && e.state === 'completed'),
      false,
      `task must NEVER complete while MCP approval is pending, events=${JSON.stringify(sentEvents)}`
    );
    assert.ok(forceScanCount >= 1, `expected forced eng.scanOnce() on pending approval, got ${forceScanCount}`);

    // Once approval is cleared and final response settles, task completes normally
    approvalVisible = false;
    pausedTurn.textContent = 'All files updated successfully.';
    pausedTurn.innerText = 'All files updated successfully.';
    now += 1000;
    cBridge.checkActiveTaskProgress();
    now += 4000;
    cBridge.checkActiveTaskProgress();
    const doneEvt = sentEvents.find((e) => e.type === 'GMAH_OMNI_TASK_UPDATE' && e.state === 'completed');
    assert.ok(doneEvt && doneEvt.response_text.includes('All files updated'), `expected normal completion after approval cleared, events=${JSON.stringify(sentEvents)}`);
    cBridge.destroy();
  });

  test('v2.3.13: late async stale-conversation redirect right before write_editor aborts cleanly without writing', async () => {
    let prepareCount = 0;
    let writeEditorCalls = 0;
    const createdTab = { id: 902, windowId: 1, url: 'https://gemini.google.com/app', active: false, status: 'complete' };
    const chromeApi = {
      runtime: { lastError: null },
      storage: {
        local: {
          get(_k, cb) { cb({ [D.STORAGE_KEY]: D.mergeSettings({ omniBridgeEnabled: true, omniToken: 'tok_late_stale', omniAutoOpenTabs: true }) }); },
          set(_p, cb) { if (cb) cb(); }
        }
      },
      scripting: {
        insertCSS(_o, cb) { if (cb) cb(); },
        executeScript(spec, cb) {
          const step = spec.args && spec.args[0];
          if (!step) { cb([{ result: { ok: true } }]); return; }
          if (step === 'prepare') {
            prepareCount += 1;
            // Initial prepare sees clean /app; preSendSnap right before write_editor sees late SPA hijack!
            const hijacked = prepareCount >= 2;
            cb([{
              result: {
                handled: true,
                ok: true,
                hasDraft: false,
                url: hijacked ? 'https://gemini.google.com/app/86a996ddd012959b' : 'https://gemini.google.com/app',
                userTurns: hijacked ? 1 : 0,
                asstTurns: hijacked ? 1 : 0,
                currentModel: 'Carbon',
                currentMode: 'task',
                hasModeControls: !hijacked
              }
            }]);
            return;
          }
          if (step === 'switch_mode') { cb([{ result: { handled: true, ok: true, already: true, activeMode: 'task' } }]); return; }
          if (step === 'write_editor') {
            writeEditorCalls += 1;
            cb([{ result: { handled: true, ok: true, length: 10 } }]);
            return;
          }
          cb([{ result: { handled: true, ok: true } }]);
        }
      },
      tabs: {
        query(_q, cb) { cb([]); },
        create(_opts, cb) { cb(createdTab); },
        get(_id, cb) { cb(createdTab); },
        update(_id, _p, cb) { if (cb) cb(createdTab); },
        sendMessage(_id, msg, cb) {
          if (msg.type === 'GMAH_OMNI_TAB_PROBE') {
            cb({ ok: true, status: { url: 'https://gemini.google.com/app', conversation_id: 'landing', non_chat: false } });
            return;
          }
          cb({ ok: true });
        }
      }
    };
    const bg = createOmniBgBridge({ chromeApi, staggerMs: 0 });
    const res = await bg.allocateAndDispatch({
      task_id: 'gwt_late_stale_abort',
      prompt: 'fresh task should not hijack',
      new_tab: true,
      mode: 'task',
      use_mention: false
    });
    assert.strictEqual(res.accepted, false);
    assert.strictEqual(writeEditorCalls, 0, 'must abort BEFORE calling write_editor on late stale redirect');
    assert.ok(String(res.error || '').includes('异步重定向到历史会话'), `expected late stale redirect error, got: ${res.error}`);
    bg.destroy();
  });
}

module.exports = { runTests };
