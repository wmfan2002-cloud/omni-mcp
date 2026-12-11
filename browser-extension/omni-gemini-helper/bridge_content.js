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
    /(?:^|[\s_-])(?:stop|pause|microphone|mic|voice|audio|dictation|live|attach|upload|add\s*files?|plus|tools?|model|mode|picker|switcher|settings|menu|more|feedback|copy|share|regenerate)(?:[\s_-]|$)|停止|中止|暂停|暫停|麦克风|麥克風|语音|語音|上传|上傳|添加|新增|模型|模式|反馈|意見回饋/i;
  const DONE_MARKER_RE = /【任务完成】|\[OMNI_TASK_DONE\]/i;

  const CHAT_MODE_LABELS = new Set(['chat', '对话', '對話', '聊天', 'チャット']);
  const TASK_MODE_LABELS = new Set(['task', 'tasks', '任务', '任務', 'タスク']);

  const THINKING_LEVEL_PATTERNS = {
    low: /^(?:low|低)(?:\b|\s|$)/i,
    medium: /^(?:medium|med|中|均衡|标准|標準)(?:\b|\s|$)/i,
    high: /^(?:high|高)(?:\b|\s|$)/i
  };

  const TURN_COMPLETION_ACTION_SELECTOR = [
    'message-actions button',
    'button[aria-label*="Good response" i]',
    'button[aria-label*="Bad response" i]',
    'button[aria-label*="Copy" i]',
    'button[aria-label*="Redo" i]',
    'button[aria-label*="Regenerate" i]',
    'button[aria-label*="Modify response" i]',
    'button[aria-label*="回答不错"]',
    'button[aria-label*="回答不好"]',
    'button[aria-label*="复制"]',
    'button[aria-label*="複製"]',
    'button[aria-label*="重新生成"]',
    'button[aria-label*="コピー"]',
    'button[data-test-id*="copy-button"]',
    'button[data-test-id*="thumbs-up"]',
    'mat-icon[fonticon="thumb_up"]',
    'mat-icon[data-mat-icon-name="thumb_up"]',
    'mat-icon[fonticon="content_copy"]',
    'mat-icon[data-mat-icon-name="content_copy"]'
  ].join(',');

  const STRICT_TURN_FOOTER_SELECTOR = [
    'message-actions button',
    'button[aria-label*="Good response" i]',
    'button[aria-label*="Bad response" i]',
    'button[aria-label*="Redo" i]',
    'button[aria-label*="Regenerate" i]',
    'button[aria-label*="Modify response" i]',
    'button[aria-label*="回答不错"]',
    'button[aria-label*="回答不好"]',
    'button[aria-label*="重新生成"]',
    'button[data-test-id*="thumbs-up"]',
    'mat-icon[fonticon="thumb_up"]',
    'mat-icon[data-mat-icon-name="thumb_up"]'
  ].join(',');

  const ACTIVE_TURN_SPINNER_SELECTOR = [
    'mat-progress-spinner',
    'mat-progress-bar',
    '[role="progressbar"]',
    '[aria-busy="true"]',
    '.response-streaming',
    '.streaming-indicator',
    '.pending-response'
  ].join(',');

  const LIVE_PROGRESS_SELECTOR = [
    'spark-thinking-steps',
    'thinking-overlay',
    'model-thoughts',
    '.thinking-steps',
    '.thinking-indicator',
    '[data-test-id*="thinking"]',
    'mcp-tool-call',
    'tool-call',
    '.mcp-tool-call',
    '.tool-execution'
  ].join(',');

  const PROGRESS_NOISE_LINE_RE =
    /^(?:thinking|show\s*thinking|hide\s*thinking|thought\s*process|thoughts?|expand|collapse|check|done|expand_more|expand_less|chevron_right|keyboard_arrow_down|keyboard_arrow_up|psychology|auto_awesome|思考(?:中|过程)?|显示思路|隐藏思路|展开|收起)$/i;

  const TERMINAL_PROGRESS_RE =
    /^(?:complete|completed|done|finished|all\s+done|task\s+complete(?:d)?|已完成|完成|任务已完成|任務已完成)$/i;

  function isStrictlyVisibleElement(el, win) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden === true || el.disabled === true) return false;
    if (el.getAttribute) {
      if (el.getAttribute('aria-hidden') === 'true' || el.getAttribute('aria-disabled') === 'true') {
        return false;
      }
    }
    const cls = typeof el.className === 'string' ? el.className : '';
    if (/\b(?:ng-hide|cdk-visually-hidden|visually-hidden|display-none|d-none|invisible)\b/i.test(cls)) {
      return false;
    }
    if (win && typeof win.getComputedStyle === 'function') {
      try {
        const st = win.getComputedStyle(el);
        if (st) {
          if (st.display === 'none' || st.visibility === 'hidden') return false;
          if (st.opacity !== '' && Number.isFinite(parseFloat(st.opacity)) && parseFloat(st.opacity) <= 0.02) {
            return false;
          }
        }
      } catch (_) {}
    }
    return true;
  }

  function isInsideCodeBlock(el) {
    if (!el || typeof el.closest !== 'function') return false;
    try {
      return Boolean(el.closest('pre, code, code-block, .code-block'));
    } catch (_) {
      return false;
    }
  }

  function hasTurnCompletionActions(turnEl, win) {
    if (!turnEl || typeof turnEl.querySelectorAll !== 'function') return false;
    try {
      const hits = turnEl.querySelectorAll(TURN_COMPLETION_ACTION_SELECTOR);
      for (let i = 0; i < hits.length; i++) {
        if (!isInsideCodeBlock(hits[i]) && isStrictlyVisibleElement(hits[i], win)) return true;
      }
      const syms = turnEl.querySelectorAll('mat-icon, .google-symbols, .material-symbols-outlined, .material-symbols-rounded');
      for (let i = 0; i < syms.length; i++) {
        if (isInsideCodeBlock(syms[i])) continue;
        const txt = String(syms[i].textContent || '').trim().toLowerCase();
        if ((txt === 'thumb_up' || txt === 'content_copy') && isStrictlyVisibleElement(syms[i], win)) {
          return true;
        }
      }
    } catch (_) {}
    return false;
  }

  function hasStrictTurnFooterActions(turnEl, win) {
    if (!turnEl || typeof turnEl.querySelectorAll !== 'function') return false;
    try {
      const hits = turnEl.querySelectorAll(STRICT_TURN_FOOTER_SELECTOR);
      for (let i = 0; i < hits.length; i++) {
        if (!isInsideCodeBlock(hits[i]) && isStrictlyVisibleElement(hits[i], win)) return true;
      }
      const syms = turnEl.querySelectorAll('mat-icon, .google-symbols, .material-symbols-outlined, .material-symbols-rounded');
      for (let i = 0; i < syms.length; i++) {
        if (isInsideCodeBlock(syms[i])) continue;
        const txt = String(syms[i].textContent || '').trim().toLowerCase();
        if (txt === 'thumb_up' && isStrictlyVisibleElement(syms[i], win)) {
          return true;
        }
      }
    } catch (_) {}
    return false;
  }

  function isDeterminateFinishedProgressBar(el) {
    if (!el || el.nodeType !== 1) return false;
    const tg = (el.tagName || '').toUpperCase();
    const role = ((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
    if (tg !== 'MAT-PROGRESS-BAR' && tg !== 'MAT-PROGRESS-SPINNER' && role !== 'progressbar') {
      return false;
    }
    if (el.getAttribute) {
      const mode = String(el.getAttribute('mode') || '').toLowerCase();
      const nowAttr = el.getAttribute('aria-valuenow');
      const maxAttr = el.getAttribute('aria-valuemax');
      if (nowAttr !== null && nowAttr !== '') {
        const nowNum = Number(nowAttr);
        const maxNum = maxAttr !== null && maxAttr !== '' ? Number(maxAttr) : 100;
        if (Number.isFinite(nowNum) && Number.isFinite(maxNum) && maxNum > 0 && nowNum >= maxNum) {
          return true;
        }
      }
      if (mode === 'determinate' && (nowAttr === null || nowAttr === '' || Number(nowAttr) >= 100)) {
        return true;
      }
    }
    return false;
  }

  function hasActiveTurnSpinner(turnEl, win) {
    if (turnEl && typeof turnEl.querySelectorAll === 'function') {
      try {
        const spinners = turnEl.querySelectorAll(ACTIVE_TURN_SPINNER_SELECTOR);
        for (let i = 0; i < spinners.length; i++) {
          const sp = spinners[i];
          if (!sp || (E && E.isIgnoredAncestor && E.isIgnoredAncestor(sp))) continue;
          if (isDeterminateFinishedProgressBar(sp)) continue;
          if (isStrictlyVisibleElement(sp, win)) return true;
        }
      } catch (_) {}
    }
    return false;
  }

  function hasPendingMcpApproval(turnEl, doc, win, eng, searchRoots) {
    // Check if an unclicked MCP tool approval button ("Always allow" / "始终允许" / "Allow") is awaiting click
    if (doc && D && Array.isArray(D.DEFAULT_SETTINGS && D.DEFAULT_SETTINGS.alwaysAllowKeywords)) {
      const allowKws = D.DEFAULT_SETTINGS.alwaysAllowKeywords.concat(D.DEFAULT_SETTINGS.singleAllowKeywords || []);
      const btns = queryDeep(doc, 'button, [role="button"], [role="menuitem"]', searchRoots);
      for (let i = 0; i < btns.length; i++) {
        const b = btns[i];
        if (!b || b.disabled === true) continue;
        if (E && E.isIgnoredAncestor && E.isIgnoredAncestor(b)) continue;
        if (eng && eng.clickedElements && typeof eng.clickedElements.has === 'function' && eng.clickedElements.has(b)) {
          continue;
        }
        if (b.closest && b.closest('#gmah-hud, nav, aside, header, rich-textarea')) continue;
        if (b.closest) {
          try {
            const ownerTurn = b.closest('model-response, .model-response');
            if (ownerTurn && turnEl && ownerTurn !== turnEl) continue;
          } catch (_) {}
        }
        if (!isStrictlyVisibleElement(b, win)) continue;
        const lbl = (E && E.getElementLabel ? E.getElementLabel(b) : String(b.innerText || b.textContent || '')).trim();
        if (lbl && lbl.length <= 28 && D.matchButtonLabel && D.matchButtonLabel(lbl, allowKws, { mode: 'exact' })) {
          return true;
        }
      }
    }
    return false;
  }

  function hasActiveTurnSpinnerOrPendingApproval(turnEl, doc, win, eng) {
    return hasActiveTurnSpinner(turnEl, win) || hasPendingMcpApproval(turnEl, doc, win, eng);
  }

  function extractLiveThinkingProgress(turnEl, doc, win, searchRoots) {
    const nodes = [];
    if (turnEl && typeof turnEl.querySelectorAll === 'function') {
      try {
        const localHits = turnEl.querySelectorAll(LIVE_PROGRESS_SELECTOR);
        for (let i = 0; i < localHits.length; i++) nodes.push(localHits[i]);
      } catch (_) {}
    }
    if (nodes.length === 0 && doc) {
      const globalHits = queryDeep(doc, LIVE_PROGRESS_SELECTOR, searchRoots);
      for (let i = 0; i < globalHits.length; i++) nodes.push(globalHits[i]);
    }
    let bestLine = '';
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (!node || (node.closest && node.closest('#gmah-hud, nav, aside, header'))) continue;
      if (!isStrictlyVisibleElement(node, win)) continue;
      const raw = String(node.innerText || node.textContent || '');
      if (!raw.trim()) continue;
      const lines = raw
        .split(/\r?\n/)
        .map((l) => l.replace(/[\u200B-\u200D\uFEFF]+/g, '').replace(/\s+/g, ' ').trim())
        .filter((l) => l.length >= 2 && !PROGRESS_NOISE_LINE_RE.test(l));
      if (lines.length > 0) {
        bestLine = lines[lines.length - 1];
      }
    }
    if (bestLine.length > 180) {
      bestLine = bestLine.slice(0, 180) + '…';
    }
    return bestLine;
  }

  /**
   * Extracts clean assistant reply Markdown/text from a Gemini turn element,
   * stripping screen-reader "Gemini said" / "Gemini 说" headings and collapsed thought toggles.
   */
  function extractCleanAssistantText(turnEl) {
    if (!turnEl) return '';
    let raw = '';
    if (typeof turnEl.querySelectorAll === 'function') {
      try {
        const bodySelectors = [
          'message-content .markdown',
          '.model-response-text .markdown',
          '.markdown-main-panel',
          '.model-response-text',
          'message-content'
        ];
        for (let i = 0; i < bodySelectors.length; i++) {
          const nodes = turnEl.querySelectorAll(bodySelectors[i]);
          if (nodes && nodes.length > 0) {
            const parts = [];
            for (let j = 0; j < nodes.length; j++) {
              const n = nodes[j];
              if (n.closest && n.closest('model-thoughts, .thoughts-container, [data-test-id*="thought"]')) {
                continue;
              }
              const t = String(n.innerText || n.textContent || '').trim();
              if (t) parts.push(t);
            }
            if (parts.length > 0) {
              raw = parts.join('\n\n');
              break;
            }
          }
        }
      } catch (_) {}
    }
    if (!raw) {
      raw = String(turnEl.innerText || turnEl.textContent || '');
    }
    return raw
      .replace(/^\s*(?:Gemini\s+said|Gemini\s*说|Gemini\s*說|Gemini\s*の回答)\s*(?:\r?\n)+/i, '')
      .replace(/^\s*(?:Show\s+thinking|Hide\s+thinking|显示思路|隐藏思路|顯示思路|隱藏思路)\s*(?:\r?\n)+/i, '')
      .trim();
  }

  function getSharedSearchRoots(doc) {
    if (!doc) return null;
    if (E && typeof E.collectSearchRoots === 'function') {
      return E.collectSearchRoots(doc.body || doc, []);
    }
    return null;
  }

  function queryDeep(doc, selector, searchRoots) {
    if (!doc) return [];
    if (E && typeof E.queryAllFromRoots === 'function') {
      const roots = Array.isArray(searchRoots) ? searchRoots : getSharedSearchRoots(doc);
      if (Array.isArray(roots) && roots.length > 0) {
        return E.queryAllFromRoots(roots, selector, []);
      }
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

  function findOuterComposerContainer(inputEl) {
    if (!inputEl) return null;
    let best = null;
    let cur = inputEl;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth++ < 14) {
      const tg = (cur.tagName || '').toUpperCase();
      if (tg === 'BODY' || tg === 'MAIN') break;
      const cls =
        typeof cur.className === 'string'
          ? cur.className
          : (cur.getAttribute && cur.getAttribute('class')) || '';
      if (
        tg === 'INPUT-AREA-V2' ||
        tg === 'INPUT-AREA' ||
        tg === 'RICH-TEXTAREA' ||
        tg === 'FORM' ||
        /\b(?:input-area-container|input-area|text-input-field|composer|prompt-input)\b/i.test(cls)
      ) {
        best = cur;
      }
      cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
    }
    return best;
  }

  function isInsideChatHistoryTurn(el) {
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth++ < 24) {
      const tg = (cur.tagName || '').toUpperCase();
      if (
        tg === 'USER-QUERY' ||
        tg === 'MODEL-RESPONSE' ||
        tg === 'MESSAGE-CONTENT' ||
        tg === 'DIALOG' ||
        tg === 'MAT-DIALOG-CONTAINER'
      ) {
        return true;
      }
      const cls =
        typeof cur.className === 'string'
          ? cur.className
          : (cur.getAttribute && cur.getAttribute('class')) || '';
      if (/\b(?:user-message|human-message|model-response|message-content)\b/i.test(cls)) {
        return true;
      }
      cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
    }
    return false;
  }

  function hasDraftAttachments(doc, win, anchorInputEl) {
    const nodes = queryDeep(doc, DRAFT_ATTACHMENT_SELECTOR);
    if (nodes.length === 0) return false;
    const inputEl = anchorInputEl || (E && E.findPromptInput ? E.findPromptInput(doc, win) : null);
    const composerRoot = findOuterComposerContainer(inputEl);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n || (E && E.isIgnoredAncestor && E.isIgnoredAncestor(n))) continue;
      if (isInsideChatHistoryTurn(n)) continue;
      if (composerRoot && typeof composerRoot.contains === 'function' && !composerRoot.contains(n)) {
        continue;
      }
      if (!E || !E.isElementVisible || E.isElementVisible(n, win, doc, { relaxHiddenLayout: true })) {
        return true;
      }
    }
    return false;
  }

  function normalizeUserDraftText(rawText, mcpAppHint) {
    const cleaned = String(rawText || '')
      .replace(/[\u200B-\u200F\u2028-\u202F\u205F\u2060\uFEFF]/g, '')
      .replace(/[\u00A0\u3000]/g, ' ')
      .trim();
    if (!cleaned) return '';
    const appNorm = String(mcpAppHint || '').trim().replace(/^@+/, '').toLowerCase();
    if (appNorm && cleaned.replace(/^@+/, '').trim().toLowerCase() === appNorm && cleaned.startsWith('@')) {
      // A solo pinned @connector chip left over from an earlier turn is not an unsent user draft.
      return '';
    }
    return cleaned;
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
    const cls = typeof btn.className === 'string' ? btn.className : '';
    if (/\b(?:disabled|mat-mdc-button-disabled)\b/i.test(cls)) return false;
    if (btn.getAttribute) {
      if (
        btn.getAttribute('disabled') !== null ||
        btn.getAttribute('aria-disabled') === 'true' ||
        btn.getAttribute('aria-hidden') === 'true' ||
        btn.getAttribute('aria-haspopup') === 'menu' ||
        btn.getAttribute('aria-haspopup') === 'listbox'
      ) {
        return false;
      }
      const aria = `${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('title') || ''} ${btn.getAttribute('mattooltip') || ''} ${cls}`;
      if (NON_SEND_ARIA_RE.test(aria)) return false;
    }
    return true;
  }

  function cleanModeControlText(el) {
    if (!el) return '';
    const raw =
      (E && E.getElementLabel ? E.getElementLabel(el) : '') ||
      String(el.innerText || el.textContent || '') ||
      (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) ||
      '';
    return raw
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function unwrapModeButton(el) {
    if (!el || el.nodeType !== 1) return el;
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'BUTTON') return el;
    if (typeof el.querySelector === 'function') {
      try {
        const inner = el.querySelector('button, [role="tab"], [role="radio"], [role="button"]');
        if (inner) return inner;
      } catch (_) {}
    }
    return el;
  }

  function isOpaqueBackgroundColor(bg) {
    if (!bg || typeof bg !== 'string') return false;
    const s = bg.trim().toLowerCase();
    if (!s || s === 'transparent' || s === 'none') return false;
    const rgba = s.match(/^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([0-9.]+)\s*\)$/);
    if (rgba) return parseFloat(rgba[1]) > 0.08;
    return s.startsWith('rgb(') || s.startsWith('#');
  }

  function checkExplicitSelectedState(el) {
    const checkOne = (node) => {
      if (!node || node.nodeType !== 1) return null;
      if (node.getAttribute) {
        for (const attr of ['aria-selected', 'aria-pressed', 'aria-checked', 'data-selected', 'data-active']) {
          const v = node.getAttribute(attr);
          if (v === 'true') return true;
          if (v === 'false') return false;
        }
      }
      const cls = typeof node.className === 'string' ? node.className : '';
      if (/\b(?:selected|active|checked|is-active|is-selected|mat-button-toggle-checked|mdc-tab--active|mat-mdc-chip-selected)\b/i.test(cls)) {
        return true;
      }
      return null;
    };
    const self = checkOne(el);
    if (self !== null) return self;
    if (el && el.parentElement) {
      const p = checkOne(el.parentElement);
      if (p !== null) return p;
    }
    return null;
  }

  /**
   * Locates Gemini's Chat / Task mode pill switcher below/around the composer.
   * Returns { chatEl, taskEl, activeMode: 'chat' | 'task' | '' }.
   */
  function findComposerModeControls(doc, win, searchRoots) {
    if (!doc) return { chatEl: null, taskEl: null, activeMode: '' };
    const nodes = queryDeep(
      doc,
      'button, [role="tab"], [role="radio"], [role="button"], mat-button-toggle, mat-chip-option',
      searchRoots
    );
    const chatCandidates = [];
    const taskCandidates = [];

    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n || n.disabled === true) continue;
      if (n.closest) {
        try {
          if (
            n.closest(
              '#gmah-hud, nav, aside, header, user-query, model-response, rich-textarea, .cdk-overlay-pane, [role="menu"], [role="listbox"]'
            )
          ) {
            continue;
          }
        } catch (_) {}
      }
      if (E && E.isElementVisible && !E.isElementVisible(n, win, doc, { relaxHiddenLayout: true })) {
        continue;
      }
      const txt = cleanModeControlText(n);
      if (!txt || txt.length > 12) continue;
      if (CHAT_MODE_LABELS.has(txt)) {
        chatCandidates.push(n);
      } else if (TASK_MODE_LABELS.has(txt)) {
        taskCandidates.push(n);
      }
    }

    let bestChat = null;
    let bestTask = null;
    // Prefer a sibling/peer pair sharing a nearby common group container (within 7 levels) or horizontal alignment
    for (let i = 0; i < chatCandidates.length && !bestChat; i++) {
      const c = chatCandidates[i];
      for (let j = 0; j < taskCandidates.length; j++) {
        const t = taskCandidates[j];
        let anc = c.parentElement;
        for (let depth = 0; anc && depth < 7; depth++, anc = anc.parentElement) {
          const tg = (anc.tagName || '').toUpperCase();
          if (tg === 'BODY' || tg === 'MAIN') break;
          if (typeof anc.contains === 'function' && anc.contains(t)) {
            bestChat = unwrapModeButton(c);
            bestTask = unwrapModeButton(t);
            break;
          }
        }
        if (bestChat) break;
      }
    }

    if (!bestChat && chatCandidates.length === 1 && taskCandidates.length === 1) {
      bestChat = unwrapModeButton(chatCandidates[0]);
      bestTask = unwrapModeButton(taskCandidates[0]);
    }

    let activeMode = '';
    if (bestChat && bestTask) {
      const chatSel = checkExplicitSelectedState(bestChat);
      const taskSel = checkExplicitSelectedState(bestTask);
      if (chatSel === true && taskSel !== true) {
        activeMode = 'chat';
      } else if (taskSel === true && chatSel !== true) {
        activeMode = 'task';
      } else if (win && typeof win.getComputedStyle === 'function') {
        try {
          const csChat = win.getComputedStyle(bestChat);
          const csTask = win.getComputedStyle(bestTask);
          const chatOpaque = isOpaqueBackgroundColor(csChat && csChat.backgroundColor);
          const taskOpaque = isOpaqueBackgroundColor(csTask && csTask.backgroundColor);
          if (chatOpaque && !taskOpaque) activeMode = 'chat';
          else if (taskOpaque && !chatOpaque) activeMode = 'task';
        } catch (_) {}
      }
    }

    return { chatEl: bestChat, taskEl: bestTask, activeMode };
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
    const settledTurns = new WeakSet();
    let lastSettledFp = '';
    let lastKnownMode = '';
    let lastKnownMcpApp = '';
    let mainWorldSeq = 0;
    const bgSupportsCallback =
      typeof opts.sendToBackground !== 'function' || opts.sendToBackground.length >= 2;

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

    function requestMainWorldClickAsync(el, kind, attempt) {
      return new Promise((resolve) => {
        if (!el || !el.setAttribute) {
          resolve({ ok: false });
          return;
        }
        mainWorldSeq += 1;
        const token = `omni_mw_${nowFn()}_${mainWorldSeq}`;
        try {
          el.setAttribute('data-gmah-click-target', token);
        } catch (_) {
          resolve({ ok: false });
          return;
        }
        const msg = {
          type: 'GMAH_MAIN_WORLD_CLICK',
          token,
          attempt: Number(attempt) || 2,
          kind: kind || 'generic'
        };
        if (!bgSupportsCallback) {
          sendBg(msg);
          resolve({ ok: true });
          return;
        }
        let done = false;
        const tid = timers.setTimeout(() => {
          if (!done) {
            done = true;
            resolve({ ok: false, timeout: true });
          }
        }, 850);
        sendBg(msg, (res) => {
          if (!done) {
            done = true;
            timers.clearTimeout(tid);
            resolve(res || { ok: true });
          }
        });
      });
    }

    function requestMainWorldEditorAsync(el, text, mode) {
      return new Promise((resolve) => {
        if (!el || !el.setAttribute) {
          resolve({ ok: false });
          return;
        }
        mainWorldSeq += 1;
        const token = `omni_ed_${nowFn()}_${mainWorldSeq}`;
        try {
          el.setAttribute('data-gmah-editor-target', token);
        } catch (_) {
          resolve({ ok: false });
          return;
        }
        const msg = {
          type: 'GMAH_MAIN_WORLD_EDITOR',
          token,
          text: typeof text === 'string' ? text : '',
          mode: mode || 'replace'
        };
        if (!bgSupportsCallback) {
          sendBg(msg);
          resolve({ ok: true });
          return;
        }
        let done = false;
        const tid = timers.setTimeout(() => {
          if (!done) {
            done = true;
            resolve({ ok: false, timeout: true });
          }
        }, 850);
        sendBg(msg, (res) => {
          if (!done) {
            done = true;
            timers.clearTimeout(tid);
            resolve(res || { ok: true });
          }
        });
      });
    }

    function clickControl(el, kind) {
      if (!el) return;
      const clickFn = (E && E.defaultClickElement) || ((node) => node && node.click && node.click());
      clickFn(el, win, 1);
      if (E && E.isBackgroundOrUnfocused && E.isBackgroundOrUnfocused(doc, win)) {
        requestMainWorldClick(el, kind);
      }
    }

    async function clickControlAsync(el, kind, attempt) {
      if (!el) return;
      if (kind === 'hover_and_click' && win) {
        try {
          if (typeof win.PointerEvent === 'function') {
            el.dispatchEvent(new win.PointerEvent('pointerenter', { bubbles: false, composed: true, pointerId: 1, isPrimary: true }));
            el.dispatchEvent(new win.PointerEvent('pointerover', { bubbles: true, composed: true, pointerId: 1, isPrimary: true }));
            el.dispatchEvent(new win.PointerEvent('pointermove', { bubbles: true, composed: true, pointerId: 1, isPrimary: true }));
          }
          if (typeof win.MouseEvent === 'function') {
            el.dispatchEvent(new win.MouseEvent('mouseenter', { bubbles: false, composed: true }));
            el.dispatchEvent(new win.MouseEvent('mouseover', { bubbles: true, composed: true }));
          }
        } catch (_) {}
      }
      const clickFn = (E && E.defaultClickElement) || ((node) => node && node.click && node.click());
      clickFn(el, win, attempt || 1);
      // Avoid double-toggling menus/mode pills when Isolated-World click already opened or selected them
      if (kind === 'model_trigger') {
        if (collectOpenMenuItems().length > 0) return;
      } else if (kind === 'hover_and_click') {
        return;
      }
      if (E && E.isBackgroundOrUnfocused && E.isBackgroundOrUnfocused(doc, win)) {
        await requestMainWorldClickAsync(el, kind || 'generic', attempt || 2);
      }
    }

    async function fillEditorAsync(el, text, mode) {
      if (!el) return false;
      if (mode === 'append') {
        appendPromptPreservingChips(el, text, doc, win);
      } else if (mode === 'clear') {
        try {
          if ((el.tagName || '').toUpperCase() === 'TEXTAREA' || (el.tagName || '').toUpperCase() === 'INPUT') {
            el.value = '';
          } else {
            el.textContent = '';
          }
        } catch (_) {}
      } else if (mode === 'typing') {
        triggerEditorTyping(el, text, doc, win);
      } else {
        if (E && E.defaultFillPromptInput) {
          E.defaultFillPromptInput(el, text, doc, win);
        } else {
          triggerEditorTyping(el, text, doc, win);
        }
      }
      await requestMainWorldEditorAsync(el, text, mode === 'typing' ? 'replace' : (mode || 'replace'));
      return true;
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

    function getTabStatus(mcpAppHint, precomputedRoots) {
      const url = (win && win.location && win.location.href) || '';
      const nonChat = E && E.isNonChatGeminiUrl ? E.isNonChatGeminiUrl(url) : false;
      const eng = getEngine();
      const searchRoots = !nonChat ? (Array.isArray(precomputedRoots) ? precomputedRoots : getSharedSearchRoots(doc)) : null;
      const effectiveMcpApp = mcpAppHint || (activeTask && activeTask.mcpApp) || lastKnownMcpApp || '';
      const inputEl = !nonChat && E && E.findPromptInput ? E.findPromptInput(doc, win, searchRoots) : null;
      const rawDraftText =
        activeTask && activeTask.phase === 'submitting'
          ? ''
          : inputEl && E && E.readPromptInputText
            ? E.readPromptInputText(inputEl)
            : '';
      const draftText = normalizeUserDraftText(rawDraftText, effectiveMcpApp);
      const hasDraft = !nonChat && !activeTask && (draftText.length > 0 || hasDraftAttachments(doc, win, inputEl));
      const stopBtn = !nonChat && E && E.findStopButton ? E.findStopButton(doc, win, searchRoots) : null;
      const strictStop = !nonChat && stopBtn && isStrictlyVisibleElement(stopBtn, win) ? stopBtn : null;
      const turns = !nonChat && E && E.getAssistantTurns ? E.getAssistantTurns(doc, searchRoots) : [];
      const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
      const curFp =
        !nonChat && turns.length > 0 && E && E.computeResponseFingerprint
          ? E.computeResponseFingerprint(turns)
          : '';
      const rawProgress = !nonChat ? extractLiveThinkingProgress(latestTurn, doc, win, searchRoots) : '';
      const isTerminalProgress = Boolean(rawProgress && TERMINAL_PROGRESS_RE.test(rawProgress.trim()));
      const turnAlreadySettled = Boolean(
        !activeTask &&
          !strictStop &&
          latestTurn &&
          (settledTurns.has(latestTurn) ||
            (lastSettledFp && curFp && curFp === lastSettledFp) ||
            isTerminalProgress ||
            hasTurnCompletionActions(latestTurn, win))
      );
      const spinnerBusy = !nonChat && !turnAlreadySettled ? hasActiveTurnSpinner(latestTurn, win) : false;
      const approvalBusy = !nonChat ? hasPendingMcpApproval(latestTurn, doc, win, eng, searchRoots) : false;
      const toolBusy = Boolean(spinnerBusy || approvalBusy);
      const engBusy = Boolean(eng && eng.stallRecovery);
      const breakerTripped = Boolean(eng && eng.circuitBreaker && eng.circuitBreaker.tripped);
      const breakerReason = breakerTripped ? String((eng.circuitBreaker && eng.circuitBreaker.reason) || '') : '';
      const modeInfo =
        !nonChat && !(activeTask && activeTask.detectedMode)
          ? findComposerModeControls(doc, win, searchRoots)
          : { activeMode: (activeTask && activeTask.detectedMode) || '' };
      if (modeInfo.activeMode) lastKnownMode = modeInfo.activeMode;
      const isBusy = Boolean(activeTask || strictStop || toolBusy || engBusy);
      const liveProgress =
        isBusy && !nonChat && !(isTerminalProgress && !activeTask)
          ? rawProgress || (activeTask && activeTask.lastProgressText) || ''
          : '';

      return {
        url,
        title: (doc && doc.title) || 'Gemini',
        non_chat: nonChat,
        conversation_id: extractConvId(url),
        busy: isBusy,
        has_draft: hasDraft,
        active_task_id: activeTask ? activeTask.taskId : '',
        detected_mode: modeInfo.activeMode || (activeTask && activeTask.detectedMode) || lastKnownMode || '',
        detected_model: getDetectedModel() || (activeTask && activeTask.detectedModel) || '',
        progress_text: liveProgress,
        breaker_tripped: breakerTripped,
        breaker_reason: breakerReason
      };
    }

    function emitTaskUpdate(state, extra, searchRoots) {
      if (!activeTask && !(extra && extra.task_id)) return;
      const url = (win && win.location && win.location.href) || '';
      const allowDelta = activeTask ? Math.max(0, getAllowCount() - activeTask.baseAllow) : 0;
      const contDelta = activeTask ? Math.max(0, getContinueCount() - activeTask.baseCont) : 0;
      const liveMode =
        (activeTask && activeTask.detectedMode) ||
        findComposerModeControls(doc, win, searchRoots).activeMode;
      const payload = Object.assign(
        {
          type: 'GMAH_OMNI_TASK_UPDATE',
          task_id: activeTask ? activeTask.taskId : '',
          state,
          conversation_id: extractConvId(url),
          conversation_url: url,
          detected_mode: liveMode || (activeTask && activeTask.detectedMode) || '',
          detected_model: getDetectedModel() || (activeTask && activeTask.detectedModel) || '',
          progress_text: state === 'running' ? ((activeTask && activeTask.lastProgressText) || '') : '',
          allow_clicks: allowDelta,
          continue_clicks: contDelta
        },
        extra || {}
      );
      sendBg(payload);
      sendBg({ type: 'GMAH_OMNI_TAB_STATUS', status: getTabStatus(null, searchRoots) });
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
      const liveMode = findComposerModeControls(doc, win).activeMode;
      if (liveMode || task.detectedMode) {
        lastKnownMode = liveMode || task.detectedMode;
      }
      if (task.mcpApp) {
        lastKnownMcpApp = task.mcpApp;
      }
      try {
        const endTurns = E && E.getAssistantTurns ? E.getAssistantTurns(doc) : [];
        if (endTurns.length > 0) {
          settledTurns.add(endTurns[endTurns.length - 1]);
          if (E && E.computeResponseFingerprint) {
            lastSettledFp = E.computeResponseFingerprint(endTurns) || '';
          }
        }
      } catch (_) {}
      activeTask = null;
      if (eng) eng.omniManagedTaskActive = false;
      sendBg(
        Object.assign(
          {
            type: 'GMAH_OMNI_TASK_UPDATE',
            task_id: task.taskId,
            state,
            conversation_id: extractConvId(url),
            conversation_url: url,
            detected_mode: liveMode || task.detectedMode || '',
            detected_model: getDetectedModel() || task.detectedModel || '',
            allow_clicks: allowDelta,
            continue_clicks: contDelta
          },
          fields || {}
        )
      );
      sendBg({ type: 'GMAH_OMNI_TAB_STATUS', status: getTabStatus() });
    }

    function abandonActiveTask() {
      if (activeTask && activeTask.timerId) {
        timers.clearInterval(activeTask.timerId);
      }
      activeTask = null;
      const eng = getEngine();
      if (eng) eng.omniManagedTaskActive = false;
      sendBg({ type: 'GMAH_OMNI_TAB_STATUS', status: getTabStatus() });
    }

    function checkActiveTaskProgress(tickMeta) {
      if (!activeTask || activeTask.phase !== 'watching') return;
      const task = activeTask;
      const now = nowFn();
      if (
        tickMeta &&
        tickMeta.fromTick &&
        task.lastProgressCheckAt &&
        now - task.lastProgressCheckAt < 350
      ) {
        return;
      }
      task.lastProgressCheckAt = now;
      const rt = getRuntime();
      const eng = getEngine();

      // Run KenEasy scan first so any newly-appeared MCP "Always Allow" or "Continue" button is clicked right away
      if (!(tickMeta && tickMeta.justScanned)) {
        if (rt && typeof rt.runScanAndSchedule === 'function') {
          try { rt.runScanAndSchedule({ minIntervalMs: 600 }); } catch (_) {}
        } else if (eng && typeof eng.scanOnce === 'function') {
          try { eng.scanOnce(); } catch (_) {}
        } else if (eng && typeof eng.scan === 'function') {
          try { eng.scan(); } catch (_) {}
        }
      }

      if (eng && eng.circuitBreaker && eng.circuitBreaker.tripped) {
        finishActiveTask('failed', {
          error: `页面自动化熔断：${eng.circuitBreaker.reason || eng.circuitBreaker.reasonCode || 'tripped'}`
        });
        return;
      }

      const searchRoots = getSharedSearchRoots(doc);

      const curAllow = Math.max(0, getAllowCount() - task.baseAllow);
      if (curAllow > task.lastReportedAllow) {
        task.lastReportedAllow = curAllow;
        task.sawActivity = true;
        task.lastProgressAt = now;
        emitTaskUpdate('running', null, searchRoots);
      }

      const curUrl = (win && win.location && win.location.href) || '';
      if (curUrl && curUrl !== task.lastUrl) {
        task.lastUrl = curUrl;
        emitTaskUpdate('running', null, searchRoots);
      }

      const turns = E && E.getAssistantTurns ? E.getAssistantTurns(doc, searchRoots) : [];
      const curFp = E && E.computeResponseFingerprint ? E.computeResponseFingerprint(turns) : null;
      const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
      const hasNewTurn = Boolean(
        latestTurn &&
          (!task.baselineTurnSet.has(latestTurn) ||
            turns.length > task.baselineTurnCount ||
            (curFp && curFp !== task.baselineFp))
      );

      const rawStopBtn =
        (E && E.findStopButton ? E.findStopButton(doc, win, searchRoots, true) : null) ||
        (E && E.findStopButton ? E.findStopButton(doc, win, searchRoots, false) : null);
      const liveStopBtn = rawStopBtn && isStrictlyVisibleElement(rawStopBtn, win) ? rawStopBtn : null;
      const approvalPending = hasPendingMcpApproval(latestTurn, doc, win, eng, searchRoots);
      if (
        approvalPending &&
        (!task.lastApprovalForceScanAt || now - task.lastApprovalForceScanAt >= 1200)
      ) {
        task.lastApprovalForceScanAt = now;
        if (eng && typeof eng.scanOnce === 'function') {
          try { eng.scanOnce(); } catch (_) {}
        } else if (rt && typeof rt.runScanAndSchedule === 'function') {
          try { rt.runScanAndSchedule({ minIntervalMs: 0 }); } catch (_) {}
        }
      }
      const turnSpinner = hasActiveTurnSpinner(latestTurn, win);
      const turnSpinnerOrApproval = Boolean(turnSpinner || approvalPending);
      const engRecovering = Boolean(eng && eng.stallRecovery);
      const turnHasFooterActions = hasNewTurn && hasTurnCompletionActions(latestTurn, win);
      const turnHasStrictFooter = hasNewTurn && hasStrictTurnFooterActions(latestTurn, win);
      const liveProgress = extractLiveThinkingProgress(latestTurn, doc, win, searchRoots);
      const isTerminalProgress = Boolean(liveProgress && TERMINAL_PROGRESS_RE.test(liveProgress.trim()));
      if (liveProgress && liveProgress !== task.lastProgressText) {
        task.lastProgressText = liveProgress;
        task.sawActivity = true;
        task.lastProgressAt = now;
        if (!isTerminalProgress && (!task.lastProgressEmitAt || now - task.lastProgressEmitAt >= 1200)) {
          task.lastProgressEmitAt = now;
          emitTaskUpdate('running', { progress_text: liveProgress }, searchRoots);
        }
      }

      if (curFp && curFp !== task.lastSeenFp) {
        task.lastSeenFp = curFp;
        task.lastFpChangeAt = now;
        task.lastProgressAt = now;
        if (hasNewTurn) task.sawActivity = true;
      }

      // Detect genuine generation while preventing background frozen 0x0/opacity:0 stop icons or finished
      // historical <mcp-tool-call> / [data-test-id*="thinking"] blocks from wedging the task forever.
      let isGeneratingNow = Boolean(liveStopBtn || turnSpinnerOrApproval || engRecovering);
      if (isGeneratingNow && hasNewTurn && !engRecovering) {
        const sinceTextChanged = now - (task.lastFpChangeAt || task.submittedAt);
        if (!liveStopBtn && !approvalPending && isTerminalProgress) {
          isGeneratingNow = false;
        } else if (turnHasFooterActions && !approvalPending && !liveStopBtn && sinceTextChanged >= 1600) {
          isGeneratingNow = false;
        } else if (turnHasStrictFooter && !approvalPending && sinceTextChanged >= 8000) {
          // Strict turn-footer actions (thumbs-up / regenerate) are visible and output is unchanged for >= 8s:
          // release even if a hidden-tab ghost stop button froze in DOM.
          isGeneratingNow = false;
        } else if (!liveStopBtn && !approvalPending && sinceTextChanged >= 5500) {
          isGeneratingNow = false;
        }
      }

      if (isGeneratingNow) {
        task.sawActivity = true;
        task.lastProgressAt = now;
        return;
      }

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

      const idleSettleMs = (eng && eng.settings && Number(eng.settings.idleSettleMs)) || 1800;
      let latestText = extractCleanAssistantText(latestTurn);
      if (!latestText) {
        const sinceIdle = now - (task.lastFpChangeAt || task.lastProgressAt);
        if (
          (turnHasStrictFooter || turnHasFooterActions || isTerminalProgress) &&
          sinceIdle >= Math.max(4000, idleSettleMs + 1500)
        ) {
          latestText = liveProgress
            ? `[Task completed: ${liveProgress}]`
            : '[Task completed — summary collapsed in Gemini UI]';
        } else {
          return;
        }
      }

      const hasDoneMarker = DONE_MARKER_RE.test(latestText);
      const requiredSettleMs = hasDoneMarker || turnHasFooterActions
        ? Math.max(1100, Math.round(idleSettleMs * 0.7))
        : Math.max(2800, idleSettleMs + 1200);

      if (!approvalPending && now - (task.lastFpChangeAt || task.lastProgressAt) >= requiredSettleMs) {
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

    function closeAnyOpenOverlayMenus() {
      if (!doc) return;
      try {
        const openMenus = queryDeep(
          doc,
          'bard-mode-switcher-menu, .mat-mdc-menu-panel, .cdk-overlay-pane [role="menu"], .cdk-overlay-pane [role="listbox"]'
        ).filter((n) => !E || !E.isElementVisible || E.isElementVisible(n, win, doc, { relaxHiddenLayout: true }));
        if (openMenus.length === 0) return;
        const escOpts = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true, composed: true };
        for (const target of [openMenus[openMenus.length - 1], doc.body, doc]) {
          if (target && typeof target.dispatchEvent === 'function') {
            try {
              target.dispatchEvent(win && win.KeyboardEvent ? new win.KeyboardEvent('keydown', escOpts) : Object.assign({ type: 'keydown' }, escOpts));
              target.dispatchEvent(win && win.KeyboardEvent ? new win.KeyboardEvent('keyup', escOpts) : Object.assign({ type: 'keyup' }, escOpts));
            } catch (_) {}
          }
        }
        if (typeof doc.querySelectorAll === 'function') {
          const backdrops = doc.querySelectorAll('.cdk-overlay-backdrop');
          for (let i = backdrops.length - 1; i >= 0; i--) {
            if (backdrops[i] && typeof backdrops[i].click === 'function') {
              try { backdrops[i].click(); } catch (_) {}
            }
          }
        }
      } catch (_) {}
    }

    function collectOpenMenuItems() {
      if (!doc) return [];
      const containers = queryDeep(
        doc,
        'bard-mode-switcher-menu, .mat-mdc-menu-panel, mat-bottom-sheet-container, [role="menu"], [role="listbox"], .cdk-overlay-pane'
      );
      const seen = new Set();
      const items = [];
      for (let i = 0; i < containers.length; i++) {
        const c = containers[i];
        if (!c || typeof c.querySelectorAll !== 'function') continue;
        if (E && E.isElementVisible && !E.isElementVisible(c, win, doc, { relaxHiddenLayout: true })) continue;
        let raw = [];
        try {
          raw = c.querySelectorAll('[role="menuitemradio"], [role="menuitem"], [role="option"], button.mat-mdc-menu-item, button.bard-mode-list-button, button');
        } catch (_) {
          raw = [];
        }
        for (let j = 0; j < raw.length; j++) {
          const el = raw[j];
          if (!el || seen.has(el) || el.disabled === true) continue;
          seen.add(el);
          if (el.closest && el.closest('#gmah-hud, nav, aside, header, user-query, model-response, rich-textarea')) continue;
          if (E && E.isElementVisible && !E.isElementVisible(el, win, doc, { relaxHiddenLayout: true })) continue;
          const fullText = String(el.innerText || el.textContent || (E && E.getElementLabel ? E.getElementLabel(el) : '') || '')
            .replace(/[\u200B-\u200D\uFEFF]/g, '')
            .replace(/\s+/g, ' ')
            .trim();
          if (!fullText || fullText.length > 110) continue;
          // Extract primary first line / title block before subtitle (e.g. "Code & complex work" before "4 Carbon")
          const rawLines = String(el.innerText || el.textContent || '')
            .split(/\r?\n/)
            .map((l) => l.replace(/[\u200B-\u200D\uFEFF✓✔▸›>]/g, '').trim())
            .filter(Boolean);
          const title = rawLines.length > 0 ? rawLines[0] : fullText;
          const selected =
            checkExplicitSelectedState(el) === true ||
            /[✓✔]/.test(String(el.innerText || el.textContent || '')) ||
            Boolean(
              typeof el.querySelector === 'function' &&
                el.querySelector('mat-icon[fonticon="check"], mat-icon[fonticon="done"], mat-icon[data-mat-icon-name="check"], .check-icon')
            );
          items.push({ el, title, fullText, selected });
        }
      }
      return items;
    }

    async function switchComposerMode(targetMode) {
      const wanted = D && D.sanitizeComposerMode ? D.sanitizeComposerMode(targetMode, '') : '';
      if (!wanted) return { ok: true, skipped: true };
      let controls = findComposerModeControls(doc, win);
      for (let i = 0; i < 60 && !(controls.chatEl && controls.taskEl); i++) {
        await waitMs(200);
        controls = findComposerModeControls(doc, win);
      }
      const targetEl = wanted === 'task' ? controls.taskEl : controls.chatEl;
      if (!targetEl) {
        return { ok: false, reason: 'mode_controls_not_found' };
      }
      if (controls.activeMode === wanted) {
        return { ok: true, mode: wanted, alreadySelected: true };
      }
      await clickControlAsync(targetEl, 'mode_switch', 2);
      for (let i = 0; i < 16; i++) {
        await waitMs(140);
        controls = findComposerModeControls(doc, win);
        if (controls.activeMode === wanted) {
          return { ok: true, mode: wanted };
        }
      }
      return { ok: false, reason: 'mode_selection_unverified', activeMode: controls.activeMode || '' };
    }

    async function openModelDropdownAndCollect(preferredModel) {
      let items = collectOpenMenuItems();
      if (items.length > 0) return { items };
      const eng = getEngine();
      let switcher = null;
      if (eng && typeof eng.detectCurrentModelInfo === 'function') {
        try {
          const info = eng.detectCurrentModelInfo();
          switcher = info && info.switcher ? info.switcher : null;
        } catch (_) {}
      }
      if (!switcher && E && typeof E.findModelSwitcherButton === 'function') {
        switcher = E.findModelSwitcherButton(doc, win, null, preferredModel || '');
      }
      if (!switcher || !switcher.el) {
        return { items: [], switcher: null };
      }
      await clickControlAsync(switcher.el, 'model_trigger', 2);
      for (let i = 0; i < 12; i++) {
        await waitMs(120);
        items = collectOpenMenuItems();
        if (items.length > 0) return { items, switcher };
      }
      return { items: [], switcher };
    }

    async function switchModelAndThinkingLevel(targetModel, targetThinkingLevel) {
      const eng = getEngine();
      let modelSwitched = false;

      if (targetModel) {
        let curLabel = getDetectedModel();
        const alreadyMatches = Boolean(curLabel && D && D.isModelNameMatch && D.isModelNameMatch(curLabel, targetModel));
        if (!alreadyMatches) {
          const opened = await openModelDropdownAndCollect(targetModel);
          if (opened.items.length > 0) {
            let best = null;
            let bestScore = 0;
            for (let i = 0; i < opened.items.length; i++) {
              const it = opened.items[i];
              const sc = D && D.scoreModelMatch ? D.scoreModelMatch(it.title, it.fullText, targetModel) : 0;
              if (sc >= 60 && sc > bestScore) {
                bestScore = sc;
                best = it;
              }
            }
            if (best) {
              if (!best.selected) {
                await clickControlAsync(best.el, 'model_option', 2);
                modelSwitched = true;
                await waitMs(320);
              } else {
                closeAnyOpenOverlayMenus();
                await waitMs(120);
              }
            } else if (eng && typeof eng.forceModelCheckOrSwitch === 'function') {
              // Legacy fallback via GmahEngine state machine
              closeAnyOpenOverlayMenus();
              eng.forceModelCheckOrSwitch({ inspectOnly: false, model: String(targetModel) });
              for (let i = 0; i < 12 && eng.modelGuard; i++) {
                await waitMs(120);
                if (typeof eng.scan === 'function') eng.scan();
              }
            }
          } else if (eng && typeof eng.forceModelCheckOrSwitch === 'function') {
            eng.forceModelCheckOrSwitch({ inspectOnly: false, model: String(targetModel) });
            for (let i = 0; i < 12 && eng.modelGuard; i++) {
              await waitMs(120);
              if (typeof eng.scan === 'function') eng.scan();
            }
          }
        }
      }

      if (targetThinkingLevel && THINKING_LEVEL_PATTERNS[targetThinkingLevel]) {
        const opened = await openModelDropdownAndCollect(targetModel || '');
        if (opened.items.length > 0) {
          const thinkingTrigger = opened.items.find((it) =>
            (D && D.isThinkingLevelLabel && D.isThinkingLevelLabel(it.title)) ||
            /thinking\s*(?:level|depth|effort)|思考(?:级别|等級|强度|強度|档位|檔位)|思考レベル/i.test(it.fullText)
          );
          if (thinkingTrigger) {
            await clickControlAsync(thinkingTrigger.el, 'hover_and_click', 2);
            const levelRe = THINKING_LEVEL_PATTERNS[targetThinkingLevel];
            let levelOpt = null;
            for (let i = 0; i < 10; i++) {
              await waitMs(120);
              const allItems = collectOpenMenuItems();
              levelOpt = allItems.find(
                (it) => it.el !== thinkingTrigger.el && (levelRe.test(it.title) || levelRe.test(it.fullText))
              );
              if (levelOpt) break;
            }
            if (levelOpt && !levelOpt.selected) {
              await clickControlAsync(levelOpt.el, 'model_option', 2);
              await waitMs(240);
            }
          }
        }
      }

      closeAnyOpenOverlayMenus();
      if (modelSwitched) await waitMs(120);
    }

    function summarizeComposerButtons() {
      if (!doc) return 'none';
      const btns = queryDeep(doc, 'button, [role="button"]')
        .filter((b) => {
          if (!b || (b.closest && b.closest('#gmah-hud, nav, aside, header, user-query, model-response'))) return false;
          return !E || !E.isElementVisible || E.isElementVisible(b, win, doc, { relaxHiddenLayout: true });
        })
        .slice(0, 8)
        .map((b) => {
          const aria = (b.getAttribute && (b.getAttribute('aria-label') || b.getAttribute('data-test-id'))) || '';
          const txt = String(b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 18);
          const dis = b.disabled ? ':disabled' : '';
          return `${(b.tagName || 'BTN').toLowerCase()}[${aria || txt || (b.className || '').slice(0, 20)}]${dis}`;
        });
      return btns.join(', ') || 'none';
    }

    async function dispatchTask(params) {
      const taskId = String((params && params.task_id) || '').trim();
      const promptText = String((params && params.prompt) || '').trim();
      if (!taskId || !promptText) {
        return { accepted: false, error: '缺少 task_id 或 prompt' };
      }

      // Fast-path handoff when Service Worker's unthrottled MAIN-world orchestrator already switched
      // mode/model/thinking, typed @mcp_app + prompt, clicked ↑ Send, and confirmed submission!
      if (params && params.already_submitted_in_main_world) {
        const engFast = getEngine();
        lastSettledFp = '';
        if (params.mcp_app) lastKnownMcpApp = String(params.mcp_app).trim().replace(/^@+/, '');
        if (params.detected_mode) lastKnownMode = String(params.detected_mode);
        if (engFast) {
          engFast.omniManagedTaskActive = true;
          engFast.taskContinueCount = 0;
          engFast.stallRecoveryCount = 0;
          if (typeof engFast.addLog === 'function') {
            engFast.addLog(
              `[Omni →] 已提交 #${taskId.slice(-6)}${params.ui_trace ? ' (' + params.ui_trace + ')' : ''}`
            );
          }
        }
        const curTurns = E && E.getAssistantTurns ? E.getAssistantTurns(doc) : [];
        const baseCount =
          typeof params.baseline_turn_count === 'number' ? params.baseline_turn_count : 0;
        const baseSlice = curTurns.slice(0, baseCount);
        const baseFp = E && E.computeResponseFingerprint ? E.computeResponseFingerprint(baseSlice) : null;
        const nowTs = nowFn();
        const curUrl = (win && win.location && win.location.href) || '';
        activeTask = {
          taskId,
          phase: 'watching',
          startedAt: nowTs,
          submittedAt: nowTs,
          baselineTurnSet: new WeakSet(baseSlice),
          baselineTurnCount: baseCount,
          baselineFp: baseFp,
          lastSeenFp: baseFp,
          lastFpChangeAt: nowTs,
          lastProgressAt: nowTs,
          lastProgressText: '',
          lastProgressEmitAt: 0,
          sawActivity: true,
          baseAllow: getAllowCount(),
          baseCont: getContinueCount(),
          lastReportedAllow: 0,
          lastUrl: curUrl,
          mcpApp: String(params.mcp_app || '').trim().replace(/^@+/, ''),
          mentionChipSelected: Boolean(params.mention_chip_selected),
          detectedMode: String(params.detected_mode || '') || findComposerModeControls(doc, win).activeMode || '',
          detectedModel: String(params.detected_model || '') || getDetectedModel() || '',
          timerId: null
        };
        activeTask.timerId = timers.setInterval(checkActiveTaskProgress, 1200);
        sendBg({ type: 'GMAH_OMNI_TAB_STATUS', status: getTabStatus() });
        return {
          accepted: true,
          state: 'running',
          conversation_id: extractConvId(curUrl),
          conversation_url: curUrl,
          mention_chip_selected: activeTask.mentionChipSelected
        };
      }

      const reqMcpApp = String((params && params.mcp_app) || lastKnownMcpApp || '').trim().replace(/^@+/, '');
      if (reqMcpApp) lastKnownMcpApp = reqMcpApp;
      const preStatus = getTabStatus(reqMcpApp);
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
      const rawLiveDraft = E && E.readPromptInputText ? E.readPromptInputText(inputEl) : '';
      const liveDraft = normalizeUserDraftText(rawLiveDraft, reqMcpApp);
      if (liveDraft.length > 0 || hasDraftAttachments(doc, win, inputEl)) {
        return { accepted: false, error: '当前标签页含有用户未发送草稿，已跳过以保护草稿' };
      }

      const eng = getEngine();
      lastSettledFp = '';
      const taskIsActive = () => Boolean(activeTask && activeTask.taskId === taskId);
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
        lastFpChangeAt: startNow,
        lastProgressAt: startNow,
        lastProgressText: '',
        lastProgressEmitAt: 0,
        sawActivity: false,
        baseAllow: getAllowCount(),
        baseCont: getContinueCount(),
        lastReportedAllow: 0,
        lastUrl: (win && win.location && win.location.href) || '',
        mcpApp: String(params.mcp_app || '').trim().replace(/^@+/, ''),
        mentionChipSelected: false,
        timerId: null
      };
      if (eng) eng.omniManagedTaskActive = true;

      try {
        // Ensure no lingering dropdown backdrop blocks the composer
        closeAnyOpenOverlayMenus();

        const execSpec =
          D && typeof D.parseDispatchExecutionSpec === 'function'
            ? D.parseDispatchExecutionSpec({
                mode: params.mode,
                model: params.model,
                thinking_level: params.thinking_level,
                fallbackMode: params.default_mode,
                fallbackModel: params.default_model,
                fallbackThinkingLevel: params.default_thinking_level
              })
            : {
                mode: '',
                model: params.model ? String(params.model).trim() : '',
                thinkingLevel: ''
              };

        // 1. Optional autonomous Chat / Task mode switch
        if (execSpec.mode) {
          const modeRes = await switchComposerMode(execSpec.mode);
          if (!modeRes || !modeRes.ok) {
            const existingThreadHasTurns =
              baselineTurns.length > 0 || queryDeep(doc, USER_TURN_SELECTOR).length > 0;
            const reusingThread = Boolean(params.conversation_url || Number(params.tab_id) > 0 || params.reusing_existing_tab);
            const inferredTaskMarkers = queryDeep(doc, 'spark-thinking-steps, .remy-plan-pill').length > 0;
            const knownMode = String(lastKnownMode || (inferredTaskMarkers ? 'task' : '')).toLowerCase();
            const canReuseLockedThreadMode =
              modeRes &&
              modeRes.reason === 'mode_controls_not_found' &&
              existingThreadHasTurns &&
              reusingThread &&
              (!knownMode || knownMode === execSpec.mode);
            if (!canReuseLockedThreadMode) {
              abandonActiveTask();
              return {
                accepted: false,
                error:
                  knownMode && knownMode !== execSpec.mode
                    ? `当前已有会话锁定为 ${knownMode.toUpperCase()} 模式，无法在中途切换为 ${execSpec.mode.toUpperCase()} 模式（请传 new_tab=true）`
                    : `未能确认 Gemini 已切换到 ${execSpec.mode.toUpperCase()} 模式${modeRes && modeRes.reason ? `（${modeRes.reason}）` : ''}`
              };
            }
          } else if (eng && typeof eng.addLog === 'function' && !modeRes.skipped && !modeRes.alreadySelected) {
            eng.addLog(`[Omni] 切换模式 -> ${execSpec.mode.toUpperCase()}`);
          }
          if (modeRes && modeRes.ok) {
            lastKnownMode = execSpec.mode;
          }
        }
        if (!taskIsActive()) return { accepted: false, error: '任务在模式切换期间已取消' };

        // 2. Optional autonomous Model (Carbon / Neon / Hydrogen / Auto / Pro / Thinking / Fast) & Thinking level (Low / Medium / High)
        if (execSpec.model || execSpec.thinkingLevel) {
          try {
            await switchModelAndThinkingLevel(execSpec.model, execSpec.thinkingLevel);
          } catch (_) {}
        }
        if (!taskIsActive()) return { accepted: false, error: '任务在模型切换期间已取消' };

        const mcpApp = activeTask.mcpApp;
        const useMention = params.use_mention !== false && Boolean(mcpApp);
        let curInput = (await waitForComposer(3000)) || inputEl;

        if (useMention) {
          await fillEditorAsync(curInput, `@${mcpApp}`, 'typing');
          let optionEl = null;
          for (let i = 0; i < 11; i++) {
            await waitMs(95);
            optionEl = findMentionOption(doc, win, mcpApp);
            if (optionEl) break;
          }
          if (optionEl) {
            await clickControlAsync(optionEl, 'mention_option', 2);
            activeTask.mentionChipSelected = true;
            await waitMs(170);
            curInput = (E && E.findPromptInput ? E.findPromptInput(doc, win) : null) || curInput;
            await fillEditorAsync(curInput, ` ${promptText}`, 'append');
          } else {
            // Autocomplete did not pop up; send clean "@mcpApp <prompt>" literal fallback
            await fillEditorAsync(curInput, `@${mcpApp} ${promptText}`, 'replace');
          }
        } else {
          await fillEditorAsync(curInput, promptText, 'replace');
        }
        if (!taskIsActive()) return { accepted: false, error: '任务在填写提示词期间已取消' };

        // Allow Angular/Quill microtask to update form validity & enable the blue ↑ submit button
        await waitMs(90);
        curInput = (E && E.findPromptInput ? E.findPromptInput(doc, win) : null) || curInput;
        const wroteNonEmpty = Boolean(
          (E && E.readPromptInputText ? E.readPromptInputText(curInput) : '').length > 0
        );
        const userCountBefore = queryDeep(doc, USER_TURN_SELECTOR).length;
        const preSubmitUrl = (win && win.location && win.location.href) || '';

        const hasSubmissionStarted = () => {
          const rawStop = E && E.findStopButton ? E.findStopButton(doc, win, null, true) : null;
          if (rawStop && isStrictlyVisibleElement(rawStop, win)) return true;
          if (queryDeep(doc, USER_TURN_SELECTOR).length > userCountBefore) return true;
          const turnsNow = E && E.getAssistantTurns ? E.getAssistantTurns(doc) : [];
          if (turnsNow.length > baselineTurns.length) return true;
          const liveUrl = (win && win.location && win.location.href) || '';
          if (liveUrl && liveUrl !== preSubmitUrl && !(E && E.isFreshChatLandingUrl && E.isFreshChatLandingUrl(liveUrl))) {
            return true;
          }
          const liveInput = (E && E.findPromptInput ? E.findPromptInput(doc, win) : null) || curInput;
          const rem = E && E.readPromptInputText ? E.readPromptInputText(liveInput) : '';
          return wroteNonEmpty && rem.length === 0;
        };

        let sent = false;
        for (let i = 0; i < 28; i++) {
          const btn = E && E.findSendButton ? E.findSendButton(doc, win, null, curInput) : null;
          if (btn && isSafeSendControl(btn)) {
            const clickFn = (E && E.defaultClickElement) || ((node) => node && node.click && node.click());
            clickFn(btn, win, 1);
            await waitMs(120);
            if (!hasSubmissionStarted()) {
              await requestMainWorldClickAsync(btn, 'send', 2);
            }
            sent = true;
            break;
          }
          await waitMs(120);
        }

        if (!sent) {
          // Fallback to MAIN-world + Isolated-world Enter key submission
          await requestMainWorldEditorAsync(curInput, '', 'enter');
          const keyOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
          for (const kt of ['keydown', 'keypress', 'keyup']) {
            try {
              curInput.dispatchEvent(win && win.KeyboardEvent ? new win.KeyboardEvent(kt, keyOpts) : Object.assign({ type: kt }, keyOpts));
            } catch (_) {}
          }
        }

        // Closed-loop verification: confirm within 1.8s that message actually left the input box or triggered generation
        let confirmed = hasSubmissionStarted();
        for (let step = 0; step < 10 && !confirmed; step++) {
          await waitMs(180);
          if (hasSubmissionStarted()) {
            confirmed = true;
            break;
          }
          if (step === 2 || step === 6) {
            closeAnyOpenOverlayMenus();
            const liveInput = (E && E.findPromptInput ? E.findPromptInput(doc, win) : null) || curInput;
            const retryBtn = E && E.findSendButton ? E.findSendButton(doc, win, null, liveInput) : null;
            if (retryBtn && isSafeSendControl(retryBtn)) {
              await requestMainWorldClickAsync(retryBtn, 'send', 3);
            }
            if (step === 6) {
              await requestMainWorldEditorAsync(liveInput, '', 'enter');
            }
          }
        }

        if (!confirmed) {
          const liveInput = (E && E.findPromptInput ? E.findPromptInput(doc, win) : null) || curInput;
          const stuckText = E && E.readPromptInputText ? E.readPromptInputText(liveInput) : '';
          if (stuckText.length > 0) {
            const diag = summarizeComposerButtons();
            await fillEditorAsync(liveInput, '', 'clear');
            abandonActiveTask();
            return {
              accepted: false,
              error: `文本已填入输入框但未能触发发送（可见按钮: ${diag}）`
            };
          }
        }

        if (!activeTask || activeTask.taskId !== taskId) {
          return { accepted: false, error: '任务在提交期间已被取消' };
        }

        activeTask.phase = 'watching';
        activeTask.submittedAt = nowFn();
        activeTask.lastFpChangeAt = nowFn();
        activeTask.lastProgressAt = nowFn();
        activeTask.timerId = timers.setInterval(checkActiveTaskProgress, 1200);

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
        abandonActiveTask();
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
        if (msg.default_mcp_app) {
          lastKnownMcpApp = String(msg.default_mcp_app).trim().replace(/^@+/, '');
        }
        if (activeTask && activeTask.phase === 'watching') {
          try {
            checkActiveTaskProgress();
          } catch (_) {}
        }
        sendResponse({ ok: true, status: getTabStatus(lastKnownMcpApp) });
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
        unsubTick = rt.onTick((_source, meta) =>
          checkActiveTaskProgress({ fromTick: true, justScanned: Boolean(meta && meta.justScanned) })
        );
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
      const eng = getEngine();
      if (eng) eng.omniManagedTaskActive = false;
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
    findComposerModeControls,
    extractCleanAssistantText,
    extractLiveThinkingProgress,
    hasTurnCompletionActions,
    hasStrictTurnFooterActions,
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
