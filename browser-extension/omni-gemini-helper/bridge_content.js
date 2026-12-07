(function (root) {
  'use strict';

  const D =
    root.GMAH_DEFAULTS ||
    (typeof require === 'function' ? require('./defaults.js') : null);
  const E =
    root.GMAH_ENGINE ||
    (typeof require === 'function' ? require('./content.js') : null);

  const DRAFT_ATTACHMENT_SELECTOR =
    '.file-preview, .xap-filed-upload-preview, .attachment-preview, [data-test-id*="attachment-preview"]';
  const USER_TURN_SELECTOR =
    'user-query, .user-message, .human-message, [data-role="user"]';
  const MENTION_OVERLAY_SELECTORS = [
    '.cdk-overlay-pane',
    'mat-autocomplete-panel',
    '[role="listbox"]',
    '[role="menu"]',
    '.mention-menu',
    '.at-menu',
    '.connected-apps-menu'
  ];
  const MENTION_OPTION_SELECTORS = [
    '[role="option"]',
    '[role="menuitem"]',
    'mat-option',
    '.mat-mdc-option',
    'mat-list-item',
    '.mat-mdc-list-item',
    'button'
  ];
  const NON_SEND_ARIA_RE =
    /(?:^|[\s_-])(?:stop|pause|microphone|mic|voice|audio|dictation|attach|upload|add\s*files?|tools?|model|settings|menu|more)(?:[\s_-]|$)|停止|中止|暂停|暫停|麦克风|語音|上传|上傳/i;
  const DONE_MARKER_RE = /【任务完成】|\[OMNI_TASK_DONE\]/i;

  function queryDeep(doc, selector) {
    if (!doc) return [];
    if (E && typeof E.collectClickableElements === 'function') {
      // Reuse deep shadow traversal via document & open shadow roots
    }
    const visited = new Set();
    const out = [];
    function walk(node, depth) {
      if (!node || depth > 24 || visited.has(node)) return;
      visited.add(node);
      if (typeof node.querySelectorAll === 'function') {
        let hits = [];
        try {
          hits = node.querySelectorAll(selector);
        } catch (_) {
          hits = [];
        }
        for (let i = 0; i < hits.length; i++) {
          out.push(hits[i]);
        }
        let all = [];
        try {
          all = node.querySelectorAll('*');
        } catch (_) {
          all = [];
        }
        for (let i = 0; i < all.length; i++) {
          const sr = all[i] && all[i].shadowRoot;
          if (sr && !visited.has(sr)) walk(sr, depth + 1);
        }
      }
    }
    walk(doc.body || doc, 0);
    return out;
  }

  function hasDraftAttachments(doc, win) {
    const nodes = queryDeep(doc, DRAFT_ATTACHMENT_SELECTOR);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n || (E && E.isIgnoredAncestor && E.isIgnoredAncestor(n))) continue;
      if (!E || !E.isElementVisible || E.isElementVisible(n, win, doc, { relaxHiddenLayout: true })) {
        return true;
      }
    }
    return false;
  }

  function findMentionOption(doc, win, mcpApp) {
    const targetNorm = String(mcpApp || '').trim().replace(/^@+/, '').toLowerCase();
    if (!targetNorm || !doc) return null;

    const overlays = queryDeep(doc, MENTION_OVERLAY_SELECTORS.join(','));
    const candidates = [];
    const seen = new Set();

    const collectFrom = (container) => {
      if (!container || typeof container.querySelectorAll !== 'function') return;
      let items = [];
      try {
        items = container.querySelectorAll(MENTION_OPTION_SELECTORS.join(','));
      } catch (_) {
        items = [];
      }
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (!item || seen.has(item)) continue;
        seen.add(item);
        if (item.disabled === true || (item.getAttribute && item.getAttribute('aria-disabled') === 'true')) {
          continue;
        }
        if (item.closest && item.closest('#gmah-hud, nav, aside, user-query, model-response, rich-textarea')) {
          continue;
        }
        if (E && E.isElementVisible && !E.isElementVisible(item, win, doc, { relaxHiddenLayout: true })) {
          continue;
        }
        const rawLabel =
          (E && E.getElementLabel ? E.getElementLabel(item) : '') ||
          String(item.innerText || item.textContent || '');
        const norm = rawLabel
          .replace(/[\u200B-\u200D\uFEFF]/g, '')
          .replace(/\s+/g, ' ')
          .trim()
          .replace(/^@+/, '')
          .toLowerCase();
        if (!norm || norm.length > 96) continue;
        if (norm === targetNorm) {
          candidates.push({ el: item, score: 100 });
        } else if (
          norm.startsWith(targetNorm + ' ') ||
          norm.startsWith(targetNorm + '·') ||
          norm.startsWith(targetNorm + '-') ||
          norm.includes(' ' + targetNorm)
        ) {
          candidates.push({ el: item, score: 70 });
        }
      }
    };

    for (let i = 0; i < overlays.length; i++) {
      collectFrom(overlays[i]);
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0].el;
  }

  function triggerEditorTyping(el, text, doc, win) {
    if (!el) return false;
    const d = doc || el.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const w = win || (d && d.defaultView) || (typeof window !== 'undefined' ? window : null);

    if (typeof el.focus === 'function') {
      try {
        el.focus({ preventScroll: true });
      } catch (_) {
        try { el.focus(); } catch (_) {}
      }
    }

    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'INPUT') {
      return E.defaultFillPromptInput(el, text, d, w);
    }

    if (el.classList && typeof el.classList.remove === 'function') {
      try { el.classList.remove('ql-blank'); } catch (_) {}
    }

    let ok = false;
    if (d && typeof d.execCommand === 'function') {
      try {
        if (w && typeof w.getSelection === 'function' && typeof d.createRange === 'function') {
          const range = d.createRange();
          range.selectNodeContents(el);
          const sel = w.getSelection();
          if (sel) {
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
        ok = Boolean(d.execCommand('insertText', false, text));
      } catch (_) {
        ok = false;
      }
    }

    if (!ok) {
      try {
        el.textContent = '';
        if (/\bql-editor\b/i.test(String(el.className || '')) && d && typeof d.createElement === 'function') {
          const p = d.createElement('p');
          p.textContent = text;
          el.appendChild(p);
        } else {
          el.textContent = text;
        }
      } catch (_) {
        el.textContent = text;
      }
    }

    try {
      if (w && typeof w.InputEvent === 'function') {
        el.dispatchEvent(new w.InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true, inputType: 'insertText', data: text }));
        el.dispatchEvent(new w.InputEvent('input', { bubbles: true, cancelable: true, composed: true, inputType: 'insertText', data: text }));
      } else if (w && typeof w.Event === 'function') {
        el.dispatchEvent(new w.Event('input', { bubbles: true }));
      }
      const lastChar = text.slice(-1) || '@';
      if (w && typeof w.KeyboardEvent === 'function') {
        el.dispatchEvent(new w.KeyboardEvent('keyup', { key: lastChar, bubbles: true, composed: true }));
      }
    } catch (_) {}
    return true;
  }

  function appendPromptPreservingChips(el, suffixText, doc, win) {
    if (!el) return false;
    const d = doc || el.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const w = win || (d && d.defaultView) || (typeof window !== 'undefined' ? window : null);

    if (typeof el.focus === 'function') {
      try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
    }

    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'INPUT') {
      const cur = String(el.value || '').trim();
      return E.defaultFillPromptInput(el, cur ? `${cur} ${suffixText.trim()}` : suffixText.trim(), d, w);
    }

    let inserted = false;
    if (d && typeof d.execCommand === 'function') {
      try {
        if (w && typeof w.getSelection === 'function' && typeof d.createRange === 'function') {
          const range = d.createRange();
          range.selectNodeContents(el);
          range.collapse(false); // Move caret strictly to the end so existing @mention chips stay intact
          const sel = w.getSelection();
          if (sel) {
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
        inserted = Boolean(d.execCommand('insertText', false, suffixText));
      } catch (_) {
        inserted = false;
      }
    }

    if (!inserted && d && typeof d.createTextNode === 'function') {
      const targetContainer = (el.lastElementChild && el.lastElementChild.tagName === 'P') ? el.lastElementChild : el;
      targetContainer.appendChild(d.createTextNode(suffixText));
      try {
        if (w && typeof w.InputEvent === 'function') {
          el.dispatchEvent(new w.InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: suffixText }));
        } else if (w && typeof w.Event === 'function') {
          el.dispatchEvent(new w.Event('input', { bubbles: true }));
        }
      } catch (_) {}
    }
    return true;
  }

  function isSafeSendControl(btn) {
    if (!btn || btn.disabled === true) return false;
    if (btn.getAttribute) {
      if (btn.getAttribute('aria-disabled') === 'true' || btn.getAttribute('aria-hidden') === 'true') return false;
      const aria = `${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('title') || ''} ${btn.className || ''}`;
      if (NON_SEND_ARIA_RE.test(aria)) return false;
    }
    return true;
  }

  function createOmniContentBridge(options) {
    const opts = options || {};
    const doc = opts.doc || (typeof document !== 'undefined' ? document : null);
    const win = opts.win || (typeof window !== 'undefined' ? window : null);
    const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
    const rawTimers = opts.timers || {};
    const timers = {
      setTimeout: rawTimers.setTimeout ? (...a) => rawTimers.setTimeout(...a) : (...a) => setTimeout(...a),
      clearTimeout: rawTimers.clearTimeout ? (...a) => rawTimers.clearTimeout(...a) : (...a) => clearTimeout(...a),
      setInterval: rawTimers.setInterval ? (...a) => rawTimers.setInterval(...a) : (...a) => setInterval(...a),
      clearInterval: rawTimers.clearInterval ? (...a) => rawTimers.clearInterval(...a) : (...a) => clearInterval(...a)
    };
    const sendBg =
      typeof opts.sendToBackground === 'function'
        ? opts.sendToBackground
        : (msg, cb) => {
            if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
              try {
                chrome.runtime.sendMessage(msg, (res) => {
                  void (chrome.runtime && chrome.runtime.lastError);
                  if (cb) cb(res);
                });
              } catch (_) {}
            }
          };

    function getRuntime() {
      return opts.runtime || (win && win.__GMAH_ACTIVE_RUNTIME__) || null;
    }

    function getEngine() {
      const rt = getRuntime();
      return (rt && rt.engine) || opts.engine || null;
    }

    let activeTask = null; // { taskId, phase, startedAt, baselineTurnSet, baselineTurnCount, baselineFp, lastSeenFp, lastProgressAt, sawActivity, baseAllow, baseCont, lastReportedAllow, timerId, mcpApp, mentionChipSelected }
    let mainWorldSeq = 0;

    function requestMainWorldClick(el, kind) {
      if (!el || !el.setAttribute) return;
      mainWorldSeq += 1;
      const token = `omni_mw_${nowFn()}_${mainWorldSeq}`;
      try {
        el.setAttribute('data-gmah-click-target', token);
      } catch (_) {
        return;
      }
      sendBg({ type: 'GMAH_MAIN_WORLD_CLICK', token, attempt: 2, kind: kind || 'generic' });
    }

    function clickControl(el, kind) {
      if (!el) return;
      const clickFn = (E && E.defaultClickElement) || ((node) => node && node.click && node.click());
      clickFn(el, win, 1);
      if (E && E.isBackgroundOrUnfocused && E.isBackgroundOrUnfocused(doc, win)) {
        requestMainWorldClick(el, kind);
      }
    }

    function extractConvId(url) {
      if (!D || typeof D.extractConversationKey !== 'function') return '';
      const key = D.extractConversationKey(url || (win && win.location && win.location.href) || '');
      return key || '';
    }

    function getAllowCount() {
      const eng = getEngine();
      return (eng && eng.stats && Number(eng.stats.allowCount)) || 0;
    }

    function getContinueCount() {
      const eng = getEngine();
      return (eng && eng.stats && Number(eng.stats.continueCount)) || 0;
    }

    function getDetectedModel() {
      const eng = getEngine();
      if (!eng) return '';
      if (eng.detectedModel) return String(eng.detectedModel);
      if (typeof eng.detectCurrentModelInfo === 'function') {
        try {
          const info = eng.detectCurrentModelInfo();
          if (info && info.detectedModel) return String(info.detectedModel);
        } catch (_) {}
      }
      return '';
    }

    function getTabStatus() {
      const url = (win && win.location && win.location.href) || '';
      const nonChat = E && E.isNonChatGeminiUrl ? E.isNonChatGeminiUrl(url) : false;
      const eng = getEngine();
      const inputEl = !nonChat && E && E.findPromptInput ? E.findPromptInput(doc, win) : null;
      const draftText =
        activeTask && activeTask.phase === 'submitting'
          ? ''
          : inputEl && E && E.readPromptInputText
            ? E.readPromptInputText(inputEl)
            : '';
      const hasDraft = !nonChat && !activeTask && (draftText.length > 0 || hasDraftAttachments(doc, win));
      const stopBtn = !nonChat && E && E.findStopButton ? E.findStopButton(doc, win) : null;
      const toolBusy = !nonChat && E && E.hasActiveToolOrThinking ? E.hasActiveToolOrThinking(doc, win) : false;
      const engBusy = Boolean(eng && (eng.isGenerating || eng.stallRecovery));
      const breakerTripped = Boolean(eng && eng.circuitBreaker && eng.circuitBreaker.tripped);
      const breakerReason = breakerTripped ? String((eng.circuitBreaker && eng.circuitBreaker.reason) || '') : '';

      return {
        url,
        title: (doc && doc.title) || 'Gemini',
        non_chat: nonChat,
        conversation_id: extractConvId(url),
        busy: Boolean(activeTask || stopBtn || toolBusy || engBusy),
        has_draft: hasDraft,
        active_task_id: activeTask ? activeTask.taskId : '',
        detected_model: getDetectedModel(),
        breaker_tripped: breakerTripped,
        breaker_reason: breakerReason
      };
    }

    function emitTaskUpdate(state, extra) {
      if (!activeTask && !(extra && extra.task_id)) return;
      const url = (win && win.location && win.location.href) || '';
      const allowDelta = activeTask ? Math.max(0, getAllowCount() - activeTask.baseAllow) : 0;
      const contDelta = activeTask ? Math.max(0, getContinueCount() - activeTask.baseCont) : 0;
      const payload = Object.assign(
        {
          type: 'GMAH_OMNI_TASK_UPDATE',
          task_id: activeTask ? activeTask.taskId : '',
          state,
          conversation_id: extractConvId(url),
          conversation_url: url,
          detected_model: getDetectedModel(),
          allow_clicks: allowDelta,
          continue_clicks: contDelta
        },
        extra || {}
      );
      sendBg(payload);
      sendBg({ type: 'GMAH_OMNI_TAB_STATUS', status: getTabStatus() });
    }

    function finishActiveTask(state, fields) {
      if (!activeTask) return;
      const task = activeTask;
      if (task.timerId) {
        timers.clearInterval(task.timerId);
        task.timerId = null;
      }
      const eng = getEngine();
      if (eng && typeof eng.addLog === 'function') {
        const tag = state === 'completed' ? '✓' : '!';
        eng.addLog(`[Omni ${tag}] #${task.taskId.slice(-6)} -> ${state}`);
      }
      const url = (win && win.location && win.location.href) || '';
      const allowDelta = Math.max(0, getAllowCount() - task.baseAllow);
      const contDelta = Math.max(0, getContinueCount() - task.baseCont);
      activeTask = null;
      sendBg(
        Object.assign(
          {
            type: 'GMAH_OMNI_TASK_UPDATE',
            task_id: task.taskId,
            state,
            conversation_id: extractConvId(url),
            conversation_url: url,
            detected_model: getDetectedModel(),
            allow_clicks: allowDelta,
            continue_clicks: contDelta
          },
          fields || {}
        )
      );
      sendBg({ type: 'GMAH_OMNI_TAB_STATUS', status: getTabStatus() });
    }

    function checkActiveTaskProgress() {
      if (!activeTask || activeTask.phase !== 'watching') return;
      const task = activeTask;
      const now = nowFn();
      const rt = getRuntime();
      const eng = getEngine();

      // Run KenEasy scan first so any newly-appeared MCP "Always Allow" or "Continue" button is clicked right away
      if (rt && typeof rt.runScanAndSchedule === 'function') {
        try { rt.runScanAndSchedule(); } catch (_) {}
      } else if (eng && typeof eng.scan === 'function') {
        try { eng.scan(); } catch (_) {}
      }

      if (eng && eng.circuitBreaker && eng.circuitBreaker.tripped) {
        finishActiveTask('failed', {
          error: `页面自动化熔断：${eng.circuitBreaker.reason || eng.circuitBreaker.reasonCode || 'tripped'}`
        });
        return;
      }

      const curAllow = Math.max(0, getAllowCount() - task.baseAllow);
      if (curAllow > task.lastReportedAllow) {
        task.lastReportedAllow = curAllow;
        task.sawActivity = true;
        task.lastProgressAt = now;
        emitTaskUpdate('running');
      }

      const curUrl = (win && win.location && win.location.href) || '';
      if (curUrl && curUrl !== task.lastUrl) {
        task.lastUrl = curUrl;
        emitTaskUpdate('running');
      }

      const stopBtn = E && E.findStopButton ? E.findStopButton(doc, win) : null;
      const toolBusy = E && E.hasActiveToolOrThinking ? E.hasActiveToolOrThinking(doc, win) : false;
      const engBusy = Boolean(eng && (eng.isGenerating || eng.stallRecovery));
      const isGeneratingNow = Boolean(stopBtn || toolBusy || engBusy);

      const turns = E && E.getAssistantTurns ? E.getAssistantTurns(doc) : [];
      const curFp = E && E.computeResponseFingerprint ? E.computeResponseFingerprint(turns) : null;
      const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
      const hasNewTurn = Boolean(
        latestTurn &&
          (!task.baselineTurnSet.has(latestTurn) ||
            turns.length > task.baselineTurnCount ||
            (curFp && curFp !== task.baselineFp))
      );

      if (isGeneratingNow) {
        task.sawActivity = true;
        task.lastProgressAt = now;
      }
      if (curFp && curFp !== task.lastSeenFp) {
        task.lastSeenFp = curFp;
        task.lastProgressAt = now;
        if (hasNewTurn) task.sawActivity = true;
      }

      if (isGeneratingNow) return;

      // Guard if send never triggered any response after 25s
      if (!task.sawActivity && !hasNewTurn) {
        if (now - task.submittedAt > 25000) {
          finishActiveTask('failed', {
            error: '任务提交后 25 秒内未检测到 Gemini 开始生成响应（可能页面未登录或网络受阻）'
          });
        }
        return;
      }

      if (!hasNewTurn) return;

      const latestText = latestTurn ? String(latestTurn.innerText || latestTurn.textContent || '').trim() : '';
      if (!latestText) return;

      const idleSettleMs = (eng && eng.settings && Number(eng.settings.idleSettleMs)) || 1800;
      const hasDoneMarker = DONE_MARKER_RE.test(latestText);
      const requiredSettleMs = hasDoneMarker
        ? Math.max(1100, Math.round(idleSettleMs * 0.7))
        : Math.max(2800, idleSettleMs + 1200);

      if (now - task.lastProgressAt >= requiredSettleMs) {
        finishActiveTask('completed', {
          response_text: latestText
        });
      }
    }

    function waitMs(ms) {
      return new Promise((resolve) => timers.setTimeout(resolve, ms));
    }

    async function waitForComposer(timeoutMs) {
      const maxTries = Math.max(1, Math.ceil((timeoutMs || 4500) / 120));
      for (let i = 0; i < maxTries; i++) {
        const inputEl = E && E.findPromptInput ? E.findPromptInput(doc, win) : null;
        if (inputEl) return inputEl;
        await waitMs(120);
      }
      return E && E.findPromptInput ? E.findPromptInput(doc, win) : null;
    }

    async function dispatchTask(params) {
      const taskId = String((params && params.task_id) || '').trim();
      const promptText = String((params && params.prompt) || '').trim();
      if (!taskId || !promptText) {
        return { accepted: false, error: '缺少 task_id 或 prompt' };
      }

      const preStatus = getTabStatus();
      if (preStatus.non_chat) {
        return { accepted: false, error: '当前标签页不是 Gemini 对话页' };
      }
      if (preStatus.breaker_tripped) {
        return { accepted: false, error: `当前标签页处于熔断停机状态：${preStatus.breaker_reason}` };
      }
      if (activeTask) {
        return { accepted: false, error: `当前标签页正在执行任务 ${activeTask.taskId}` };
      }
      if (preStatus.busy) {
        return { accepted: false, error: '当前标签页正在流式输出或执行工具中' };
      }
      if (preStatus.has_draft) {
        return { accepted: false, error: '当前标签页含有用户未发送草稿，已跳过以保护草稿' };
      }

      const inputEl = await waitForComposer(4500);
      if (!inputEl) {
        return { accepted: false, error: '未找到 Gemini 输入框（请确认已登录 gemini.google.com）' };
      }

      // Double-check draft after composer hydration
      const liveDraft = E && E.readPromptInputText ? E.readPromptInputText(inputEl) : '';
      if (liveDraft.length > 0 || hasDraftAttachments(doc, win)) {
        return { accepted: false, error: '当前标签页含有用户未发送草稿，已跳过以保护草稿' };
      }

      const eng = getEngine();
      // Reset task continue counter & clear soft breaker if any before starting fresh Agent task
      if (eng) {
        eng.taskContinueCount = 0;
        eng.stallRecoveryCount = 0;
        if (typeof eng.addLog === 'function') {
          eng.addLog(`[Omni →] 接收子任务 #${taskId.slice(-6)}${params.mcp_app ? ' (@' + params.mcp_app + ')' : ''}`);
        }
      }

      const baselineTurns = E && E.getAssistantTurns ? E.getAssistantTurns(doc) : [];
      const baselineFp = E && E.computeResponseFingerprint ? E.computeResponseFingerprint(baselineTurns) : null;
      const startNow = nowFn();

      activeTask = {
        taskId,
        phase: 'submitting',
        startedAt: startNow,
        submittedAt: startNow,
        baselineTurnSet: new WeakSet(baselineTurns),
        baselineTurnCount: baselineTurns.length,
        baselineFp,
        lastSeenFp: baselineFp,
        lastProgressAt: startNow,
        sawActivity: false,
        baseAllow: getAllowCount(),
        baseCont: getContinueCount(),
        lastReportedAllow: 0,
        lastUrl: (win && win.location && win.location.href) || '',
        mcpApp: String(params.mcp_app || '').trim().replace(/^@+/, ''),
        mentionChipSelected: false,
        timerId: null
      };

      try {
        // Optional per-task model selection
        if (params.model && eng && typeof eng.forceModelCheckOrSwitch === 'function') {
          try {
            eng.forceModelCheckOrSwitch({ inspectOnly: false, model: String(params.model) });
            for (let i = 0; i < 15 && eng.modelGuard; i++) {
              await waitMs(120);
              if (typeof eng.scan === 'function') eng.scan();
            }
          } catch (_) {}
        }

        const mcpApp = activeTask.mcpApp;
        const useMention = params.use_mention !== false && Boolean(mcpApp);

        if (useMention) {
          triggerEditorTyping(inputEl, `@${mcpApp}`, doc, win);
          let optionEl = null;
          for (let i = 0; i < 10; i++) {
            await waitMs(95);
            optionEl = findMentionOption(doc, win, mcpApp);
            if (optionEl) break;
          }
          if (optionEl) {
            clickControl(optionEl, 'mention_option');
            activeTask.mentionChipSelected = true;
            await waitMs(170);
            const refreshedInput = (E && E.findPromptInput ? E.findPromptInput(doc, win) : null) || inputEl;
            appendPromptPreservingChips(refreshedInput, ` ${promptText}`, doc, win);
          } else {
            // Autocomplete did not pop up; send clean "@mcpApp <prompt>" literal fallback
            E.defaultFillPromptInput(inputEl, `@${mcpApp} ${promptText}`, doc, win);
          }
        } else {
          E.defaultFillPromptInput(inputEl, promptText, doc, win);
        }

        // Wait up to 3.8s for Gemini's Send button to activate
        const curInput = (E && E.findPromptInput ? E.findPromptInput(doc, win) : null) || inputEl;
        const userCountBefore = queryDeep(doc, USER_TURN_SELECTOR).length;
        let sent = false;
        for (let i = 0; i < 32; i++) {
          const btn = E && E.findSendButton ? E.findSendButton(doc, win) : null;
          if (btn && isSafeSendControl(btn)) {
            clickControl(btn, 'send');
            sent = true;
            break;
          }
          await waitMs(120);
        }

        if (!sent) {
          // Fallback to Enter key submission
          const keyOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
          for (const kt of ['keydown', 'keypress', 'keyup']) {
            try {
              curInput.dispatchEvent(win && win.KeyboardEvent ? new win.KeyboardEvent(kt, keyOpts) : Object.assign({ type: kt }, keyOpts));
            } catch (_) {}
          }
        } else {
          // Verify within 550ms that submission took effect; if background click was swallowed, escalate once
          await waitMs(500);
          const stopNow = E && E.findStopButton ? E.findStopButton(doc, win) : null;
          const userCountAfter = queryDeep(doc, USER_TURN_SELECTOR).length;
          const remText = E && E.readPromptInputText ? E.readPromptInputText(curInput) : '';
          if (!stopNow && userCountAfter <= userCountBefore && remText.length > 0) {
            const retryBtn = E && E.findSendButton ? E.findSendButton(doc, win) : null;
            if (retryBtn && isSafeSendControl(retryBtn)) {
              requestMainWorldClick(retryBtn, 'send');
            }
          }
        }

        if (!activeTask || activeTask.taskId !== taskId) {
          return { accepted: false, error: '任务在提交期间已被取消' };
        }

        activeTask.phase = 'watching';
        activeTask.submittedAt = nowFn();
        activeTask.lastProgressAt = nowFn();
        activeTask.timerId = timers.setInterval(checkActiveTaskProgress, 500);

        const url = (win && win.location && win.location.href) || '';
        sendBg({ type: 'GMAH_OMNI_TAB_STATUS', status: getTabStatus() });
        return {
          accepted: true,
          state: 'running',
          conversation_id: extractConvId(url),
          conversation_url: url,
          mention_chip_selected: activeTask.mentionChipSelected
        };
      } catch (err) {
        if (activeTask && activeTask.timerId) timers.clearInterval(activeTask.timerId);
        activeTask = null;
        sendBg({ type: 'GMAH_OMNI_TAB_STATUS', status: getTabStatus() });
        return {
          accepted: false,
          error: `提交任务异常: ${String((err && err.message) || err)}`
        };
      }
    }

    function cancelTask(taskId) {
      if (!activeTask) return { cancelled: false, reason: 'no_active_task' };
      if (taskId && activeTask.taskId !== taskId) {
        return { cancelled: false, reason: 'task_id_mismatch' };
      }
      const stopBtn = E && E.findStopButton ? E.findStopButton(doc, win) : null;
      if (stopBtn) {
        clickControl(stopBtn, 'stop');
      }
      finishActiveTask('cancelled', { error: '已按主控 Agent 请求停止生成' });
      return { cancelled: true };
    }

    function handleMessage(msg, _sender, sendResponse) {
      if (!msg || typeof msg !== 'object') return false;
      if (msg.type === 'GMAH_OMNI_TAB_PROBE') {
        sendResponse({ ok: true, status: getTabStatus() });
        return false;
      }
      if (msg.type === 'GMAH_OMNI_DISPATCH') {
        dispatchTask(msg.params || {}).then(
          (res) => sendResponse(res),
          (err) => sendResponse({ accepted: false, error: String((err && err.message) || err) })
        );
        return true; // async sendResponse
      }
      if (msg.type === 'GMAH_OMNI_CANCEL') {
        sendResponse(cancelTask(msg.task_id));
        return false;
      }
      return false;
    }

    let unsubTick = null;
    function init() {
      const rt = getRuntime();
      if (rt && typeof rt.onTick === 'function') {
        unsubTick = rt.onTick(() => checkActiveTaskProgress());
      }
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
        chrome.runtime.onMessage.addListener(handleMessage);
      }
      sendBg({ type: 'GMAH_OMNI_TAB_STATUS', status: getTabStatus() });
    }

    function destroy() {
      if (unsubTick) {
        unsubTick();
        unsubTick = null;
      }
      if (activeTask && activeTask.timerId) {
        timers.clearInterval(activeTask.timerId);
      }
      activeTask = null;
    }

    return {
      init,
      destroy,
      getTabStatus,
      dispatchTask,
      cancelTask,
      checkActiveTaskProgress,
      handleMessage
    };
  }

  const api = {
    createOmniContentBridge,
    findMentionOption,
    triggerEditorTyping,
    appendPromptPreservingChips,
    hasDraftAttachments,
    isSafeSendControl
  };

  root.GMAH_OMNI_CONTENT = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }

  if (
    typeof window !== 'undefined' &&
    window.location &&
    window.location.hostname === 'gemini.google.com' &&
    !window.__GMAH_OMNI_CONTENT_MOUNTED__
  ) {
    window.__GMAH_OMNI_CONTENT_MOUNTED__ = true;
    const bridge = createOmniContentBridge();
    bridge.init();
    window.__GMAH_OMNI_BRIDGE__ = bridge;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
