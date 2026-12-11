(function (root) {
  'use strict';

  const D =
    root.GMAH_DEFAULTS ||
    (typeof require === 'function' ? require('./defaults.js') : null);

  const STORAGE_KEY = (D && D.STORAGE_KEY) || 'gmah_settings_v1';
  const PAIRING_STORAGE_KEY = 'gmah_omni_pairing_v1';
  const EXTENSION_VERSION = '2.3.13';
  const WS_HEARTBEAT_MS = 18000;
  const ACTIVE_TASK_WATCHDOG_MS = 3000;
  const RAF_PATCH_REFRESH_MS = 30000;
  const DISPATCH_STAGGER_MS = 650;
  const NEW_TAB_READY_TIMEOUT_MS = 22000;
  const PAIR_SESSION_TTL_MS = 10 * 60 * 1000;
  const TERMINAL_PROGRESS_RE =
    /^(?:complete|completed|done|finished|all\s+done|task\s+complete(?:d)?|已完成|完成|任务已完成|任務已完成)$/i;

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

  /**
   * Self-contained MAIN-world atomic step executor driven by Service Worker unthrottled timers.
   * Eliminates:
   *  1) Double-click toggle race (Isolated World + MAIN World clicking dropdown triggers twice);
   *  2) Chromium 1000ms nested setTimeout clamping inside hidden background tabs;
   *  3) Material Symbol icon ligature pollution ("check", "arrow_right") inside menu item titles;
   *  4) CSS class / ShadowRoot drift via Pre-Click vs Post-Click visible DOM diffing.
   */
  function mainWorldDispatchStep(step, payload, docOverride, winOverride) {
    const d = docOverride || (typeof document !== 'undefined' ? document : null);
    const w = winOverride || (typeof window !== 'undefined' ? window : null);
    const args = payload && typeof payload === 'object' ? payload : {};
    if (!d || !w) return { handled: false };

    const ICON_TAGS = new Set(['MAT-ICON', 'SVG', 'PATH', 'CIRCLE', 'RECT', 'POLYGON', 'POLYLINE', 'LINE', 'G', 'DEFS']);
    const ICON_CLASS_RE = /\b(?:google-symbols|material-symbols(?:-outlined|-rounded|-sharp)?|material-icons|cdk-visually-hidden|visually-hidden|sr-only)\b/i;
    const HIDDEN_CLASS_RE = /\b(?:ng-hide|cdk-visually-hidden|visually-hidden|display-none|d-none|invisible)\b/i;
    const CHAT_WORDS = new Set(['chat', '对话', '對話', '聊天', 'チャット']);
    const TASK_WORDS = new Set(['task', 'tasks', '任务', '任務', 'タスク']);
    const SEND_LIGATURES = new Set(['send', 'send_spark', 'arrow_upward', 'arrow_upward_alt', 'north']);
    const BLOCKED_COMPOSER_LIGATURES = new Set([
      'add', 'add_2', 'add_circle', 'attach_file', 'upload', 'mic', 'mic_none', 'graphic_eq',
      'voice_chat', 'audio_spark', 'stop', 'stop_circle', 'keyboard_arrow_down', 'keyboard_arrow_up',
      'expand_more', 'expand_less', 'arrow_drop_down', 'arrow_drop_up', 'unfold_more', 'tune', 'more_vert'
    ]);
    const NON_SEND_VOCAB_RE =
      /(?:^|[\s_-])(?:stop|pause|microphone|mic|voice|audio|speech|record|dictat\w*|live|attach|upload|add|plus|tools?|model|mode|picker|switcher|settings|menu|more|feedback|copy|share|regenerate|canvas|research)(?:[\s_-]|$)|停止|中止|暂停|暫停|麦克风|麥克風|语音|語音|听写|聽寫|ディクテーション|音声入力|上传|上傳|添加|新增|模型|模式|反馈|意見回饋/i;

    const ALIAS_GROUPS = [
      ['fast', 'flash', 'hydrogen', '4 hydrogen', 'everyday help', '快速', '高速', '日常帮助', '日常協助'],
      ['thinking', 'neon', '4 neon', 'deeper analysis', '思考', '思考模式', '思考モード', '深度思考', '深度分析', '深入分析'],
      ['pro', 'carbon', '4 carbon', 'code & complex work', '代码与复杂工作', '程式碼與複雜工作'],
      ['auto', '自动', '自動']
    ];

    function getCls(el) {
      if (!el) return '';
      return typeof el.className === 'string' ? el.className : ((el.getAttribute && el.getAttribute('class')) || '');
    }

    function isIconNode(node) {
      if (!node || node.nodeType !== 1) return false;
      const tg = (node.tagName || '').toUpperCase();
      if (ICON_TAGS.has(tg)) return true;
      if (ICON_CLASS_RE.test(getCls(node))) return true;
      if (node.getAttribute && node.getAttribute('aria-hidden') === 'true' && tg === 'SPAN' && String(node.textContent || '').trim().length <= 24) {
        const t = String(node.textContent || '').trim();
        if (/^[a-z0-9_]+$/.test(t) && ( t.includes('_') || t === 'check' || t === 'done' || t === 'add' || t === 'mic' || t === 'send')) {
          return true;
        }
      }
      return false;
    }

    function isVis(el, strictOpacity) {
      if (!el || el.nodeType !== 1 || el.isConnected === false) return false;
      if (el.hidden === true) return false;
      if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && depth++ < 32) {
        if (cur.hidden === true) return false;
        if (cur.getAttribute && cur.getAttribute('aria-hidden') === 'true') return false;
        if (HIDDEN_CLASS_RE.test(getCls(cur))) return false;
        if (typeof w.getComputedStyle === 'function') {
          try {
            const st = w.getComputedStyle(cur);
            if (st) {
              if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
              if (strictOpacity !== false && st.opacity !== '' && Number.isFinite(parseFloat(st.opacity)) && parseFloat(st.opacity) <= 0.02) {
                return false;
              }
            }
          } catch (_) {}
        }
        cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
      }
      return true;
    }

    function isDisabled(el) {
      if (!el) return true;
      if (el.disabled === true) return true;
      if (/\b(?:disabled|mat-mdc-button-disabled)\b/i.test(getCls(el))) return true;
      if (el.getAttribute) {
        if (el.getAttribute('disabled') !== null || el.getAttribute('aria-disabled') === 'true') return true;
      }
      return false;
    }

    // Extracts visible human text lines from an element while stripping Material icon ligatures & hidden SR spans.
    function extractCleanLines(el) {
      if (!el) return [];
      const chunks = [];
      const BLOCK_TAGS = new Set(['DIV', 'P', 'LI', 'TR', 'H1', 'H2', 'H3', 'H4', 'BR', 'SECTION', 'HEADER']);
      let walkedChildNodes = false;
      function walkText(node) {
        if (!node) return;
        if (node.nodeType === 3) {
          walkedChildNodes = true;
          chunks.push(node.nodeValue || '');
          return;
        }
        if (node.nodeType !== 1) return;
        if (isIconNode(node) || HIDDEN_CLASS_RE.test(getCls(node)) || node.hidden === true) return;
        if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return;
        const tg = (node.tagName || '').toUpperCase();
        if (tg === 'BR') {
          chunks.push('\n');
          return;
        }
        const isBlk = BLOCK_TAGS.has(tg);
        if (isBlk) chunks.push('\n');
        if (node.childNodes && node.childNodes.length > 0) {
          for (let i = 0; i < node.childNodes.length; i++) walkText(node.childNodes[i]);
        } else if (Array.isArray(node.children) && node.children.length > 0) {
          walkedChildNodes = true;
          if (typeof node._ownText === 'string' && node._ownText) {
            chunks.push(node._ownText);
          }
          for (let i = 0; i < node.children.length; i++) {
            walkText(node.children[i]);
            chunks.push('\n');
          }
        } else if (typeof node.innerText === 'string' || typeof node.textContent === 'string') {
          walkedChildNodes = true;
          chunks.push(String(node.innerText || node.textContent || ''));
        }
        if (isBlk) chunks.push('\n');
      }
      walkText(el);
      let joined = walkedChildNodes ? chunks.join('') : String(el.innerText || el.textContent || '');
      if (!joined.trim() && !(el.childNodes && el.childNodes.length > 0) && (el.innerText || el.textContent)) {
        joined = String(el.innerText || el.textContent || '');
      }
      return joined
        .split(/\r?\n/)
        .map((l) => l.replace(/[\u200B-\u200D\uFEFF✓✔▸›>]+/g, ' ').replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    }

    function walkDeep(rootNode, maxNodes) {
      const out = [];
      const visited = new Set();
      const cap = maxNodes || 4500;
      function visit(node, depth) {
        if (!node || depth > 26 || visited.has(node) || out.length >= cap) return;
        visited.add(node);
        if (node.nodeType === 1) {
          if (node.id === 'gmah-hud') return;
          const tg = (node.tagName || '').toUpperCase();
          if (tg === 'SCRIPT' || tg === 'STYLE' || tg === 'NOSCRIPT') return;
          out.push(node);
          if (node.shadowRoot) visit(node.shadowRoot, depth + 1);
        }
        if (node.children && node.children.length > 0) {
          for (let i = 0; i < node.children.length; i++) visit(node.children[i], depth + 1);
        } else if (typeof node.querySelectorAll === 'function') {
          try {
            const all = node.querySelectorAll('*');
            for (let i = 0; i < all.length && out.length < cap; i++) {
              const item = all[i];
              if (!visited.has(item)) {
                visited.add(item);
                if (item.id !== 'gmah-hud') out.push(item);
                if (item.shadowRoot) visit(item.shadowRoot, depth + 1);
              }
            }
          } catch (_) {}
        }
      }
      visit(rootNode || d.body || d, 0);
      return out;
    }

    function hasDisallowedAncestor(el, disallowRe) {
      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && depth++ < 28) {
        if (cur.id === 'gmah-hud') return true;
        const tg = (cur.tagName || '').toUpperCase();
        if (disallowRe.test(tg)) return true;
        cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
      }
      return false;
    }

    function unwrapClickable(el) {
      if (!el || el.nodeType !== 1) return el;
      const tg = (el.tagName || '').toUpperCase();
      if (tg === 'BUTTON') return el;
      try {
        if (el.shadowRoot && typeof el.shadowRoot.querySelector === 'function') {
          const sb = el.shadowRoot.querySelector('button, [role="button"], [role="menuitem"], [role="menuitemradio"], [role="option"], [role="tab"]');
          if (sb && !isDisabled(sb)) return sb;
        }
        if (typeof el.querySelector === 'function') {
          const ib = el.querySelector('button, [role="button"], [role="menuitem"], [role="menuitemradio"], [role="option"], [role="tab"]');
          if (ib && !isDisabled(ib)) return ib;
        }
      } catch (_) {}
      return el;
    }

    function centerCoords(target) {
      if (target && typeof target.getBoundingClientRect === 'function') {
        try {
          const r = target.getBoundingClientRect();
          if (r && r.width > 0 && r.height > 0) {
            return {
              clientX: Math.round((Number.isFinite(r.left) ? r.left : 0) + r.width * 0.5),
              clientY: Math.round((Number.isFinite(r.top) ? r.top : 0) + r.height * 0.5)
            };
          }
        } catch (_) {}
      }
      return {};
    }

    function fireHoverOnly(el) {
      const target = unwrapClickable(el);
      if (!target) return false;
      const targets = el && el !== target ? [el, target] : [target];
      for (let t = 0; t < targets.length; t++) {
        const node = targets[t];
        if (!node) continue;
        const coords = centerCoords(node);
        if (typeof node.focus === 'function') {
          try { node.focus({ preventScroll: true }); } catch (_) { try { node.focus(); } catch (_) {} }
        }
        const base = Object.assign({ bubbles: true, cancelable: true, composed: true, button: 0 }, typeof w.addEventListener === 'function' ? { view: w } : {}, coords);
        const enter = Object.assign({ bubbles: false, cancelable: false, composed: true, buttons: 0 }, typeof w.addEventListener === 'function' ? { view: w } : {}, coords);
        try {
          if (typeof w.PointerEvent === 'function') {
            node.dispatchEvent(new w.PointerEvent('pointerenter', Object.assign({ pointerId: 1, isPrimary: true }, enter)));
            node.dispatchEvent(new w.PointerEvent('pointerover', Object.assign({ pointerId: 1, isPrimary: true }, base)));
            node.dispatchEvent(new w.PointerEvent('pointermove', Object.assign({ pointerId: 1, isPrimary: true }, base)));
          }
          if (typeof w.MouseEvent === 'function') {
            node.dispatchEvent(new w.MouseEvent('mouseenter', enter));
            node.dispatchEvent(new w.MouseEvent('mouseover', base));
            node.dispatchEvent(new w.MouseEvent('mousemove', base));
          }
        } catch (_) {}
      }
      return true;
    }

    function fireSingleClick(el) {
      const target = unwrapClickable(el);
      if (!target) return false;
      const coords = centerCoords(target);
      if (typeof target.focus === 'function') {
        try { target.focus({ preventScroll: true }); } catch (_) { try { target.focus(); } catch (_) {} }
      }
      const base = Object.assign({ bubbles: true, cancelable: true, composed: true, button: 0 }, typeof w.addEventListener === 'function' ? { view: w } : {}, coords);
      const enter = Object.assign({ bubbles: false, cancelable: false, composed: true, buttons: 0 }, typeof w.addEventListener === 'function' ? { view: w } : {}, coords);
      try {
        if (typeof w.PointerEvent === 'function') {
          target.dispatchEvent(new w.PointerEvent('pointerenter', Object.assign({ pointerId: 1, isPrimary: true }, enter)));
          target.dispatchEvent(new w.PointerEvent('pointerover', Object.assign({ pointerId: 1, isPrimary: true }, base)));
          target.dispatchEvent(new w.PointerEvent('pointerdown', Object.assign({ pointerId: 1, isPrimary: true, buttons: 1, detail: 1 }, base)));
        }
        if (typeof w.MouseEvent === 'function') {
          target.dispatchEvent(new w.MouseEvent('mouseenter', enter));
          target.dispatchEvent(new w.MouseEvent('mouseover', base));
          target.dispatchEvent(new w.MouseEvent('mousedown', Object.assign({ buttons: 1, detail: 1 }, base)));
        }
        if (typeof w.PointerEvent === 'function') {
          target.dispatchEvent(new w.PointerEvent('pointerup', Object.assign({ pointerId: 1, isPrimary: true, buttons: 0, detail: 1 }, base)));
        }
        if (typeof w.MouseEvent === 'function') {
          target.dispatchEvent(new w.MouseEvent('mouseup', Object.assign({ buttons: 0, detail: 1 }, base)));
        }
      } catch (_) {}
      if (typeof target.click === 'function') {
        target.click();
      } else if (typeof w.MouseEvent === 'function') {
        target.dispatchEvent(new w.MouseEvent('click', Object.assign({ buttons: 0, detail: 1 }, base)));
      }
      return true;
    }

    function normModel(s) {
      return String(s || '')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .replace(/[▾▼⌄▴▲⌃^▸›>✓✔]+/g, ' ')
        .replace(/\b(\d+)\.0\b/g, '$1')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase()
        .replace(/^gemini\s+/i, '')
        .trim();
    }

    function isThinkingMenuRow(title, fullText) {
      const t = normModel(title);
      const f = normModel(fullText);
      return (
        /^(?:thinking\s*(?:level|depth|effort|budget)|思考(?:级别|等級|强度|強度|档位|檔位|深度)|思考レベル)(?:\b|\s|$)/i.test(t) ||
        /^(?:thinking\s*(?:level|depth|effort|budget)|思考(?:级别|等級|强度|強度|档位|檔位|深度)|思考レベル)(?:\b|\s|$)/i.test(f)
      );
    }

    function aliasGroupOf(norm) {
      if (!norm) return -1;
      for (let i = 0; i < ALIAS_GROUPS.length; i++) {
        if (ALIAS_GROUPS[i].indexOf(norm) >= 0) return i;
      }
      return -1;
    }

    function wordMatch(hay, needle) {
      if (!hay || !needle) return false;
      if (/^[a-z0-9 .&-]+$/i.test(needle)) {
        const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?:^|[^a-z0-9_])${esc}(?:$|[^a-z0-9_])`, 'i').test(hay);
      }
      return hay.includes(needle);
    }

    function scoreModel(title, fullText, target) {
      const tNorm = normModel(title);
      const fNorm = normModel(fullText || title);
      const want = normModel(target);
      if (!want || (!tNorm && !fNorm)) return 0;
      if (isThinkingMenuRow(tNorm, fNorm)) return 0;
      if (/\b(?:upgrade|subscribe|google one|learn more)\b|升级|升級|订阅|訂閱|开通|開通/i.test(fNorm)) return 0;
      if (tNorm === want) return 100;
      const wantGrp = aliasGroupOf(want);
      const titleGrp = aliasGroupOf(tNorm);
      if (wantGrp >= 0 && titleGrp >= 0) return wantGrp === titleGrp ? 92 : 0;
      // Check leading group conflict (e.g. "thinking with 3 pro" vs "pro")
      for (let g = 0; g < ALIAS_GROUPS.length; g++) {
        for (let k = 0; k < ALIAS_GROUPS[g].length; k++) {
          const al = ALIAS_GROUPS[g][k];
          if (tNorm.startsWith(al + ' ') && wantGrp >= 0 && g !== wantGrp) return 0;
        }
      }
      if (tNorm && wordMatch(tNorm, want)) return 82;
      if (fNorm && wordMatch(fNorm, want)) return 80;
      if (wantGrp >= 0) {
        for (let k = 0; k < ALIAS_GROUPS[wantGrp].length; k++) {
          const al = ALIAS_GROUPS[wantGrp][k];
          if (wordMatch(tNorm, al)) return 86;
          if (wordMatch(fNorm, al)) return 76;
        }
      }
      return 0;
    }

    function isInsideComposer(el) {
      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && depth++ < 16) {
        const tg = (cur.tagName || '').toUpperCase();
        if (tg === 'RICH-TEXTAREA' || tg === 'INPUT-AREA-V2' || tg === 'INPUT-AREA') return true;
        if (/\b(?:input-area-container|input-area|text-input-field|prompt-input|composer)\b/i.test(getCls(cur))) {
          return true;
        }
        cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
      }
      return false;
    }

    function findComposerContainer(ed) {
      if (!ed) return null;
      let best = null;
      let cur = ed;
      let depth = 0;
      while (cur && cur.nodeType === 1 && depth++ < 16) {
        const tg = (cur.tagName || '').toUpperCase();
        if (tg === 'BODY' || tg === 'MAIN') break;
        if (
          tg === 'INPUT-AREA-V2' ||
          tg === 'INPUT-AREA' ||
          tg === 'RICH-TEXTAREA' ||
          tg === 'FORM' ||
          /\b(?:input-area-container|input-area|text-input-field|prompt-input|composer)\b/i.test(getCls(cur))
        ) {
          best = cur;
        }
        cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
      }
      return best;
    }

    function findEditor() {
      const all = walkDeep(d.body || d);
      const sels = [
        (n) => /\bql-editor\b/i.test(getCls(n)) && n.getAttribute && n.getAttribute('contenteditable') === 'true',
        (n) => n.getAttribute && n.getAttribute('contenteditable') === 'true' && (n.getAttribute('role') === 'textbox' || hasTagAncestor(n, 'RICH-TEXTAREA')),
        (n) => (n.tagName || '').toUpperCase() === 'TEXTAREA'
      ];
      const disallowRe =
        /^(?:NAV|ASIDE|HEADER|USER-QUERY|MODEL-RESPONSE|MESSAGE-CONTENT|PRE|CODE|DIALOG|MAT-DIALOG-CONTAINER)$/;
      for (let s = 0; s < sels.length; s++) {
        let fallback = null;
        for (let i = 0; i < all.length; i++) {
          const n = all[i];
          if (!sels[s](n)) continue;
          if (hasDisallowedAncestor(n, disallowRe)) continue;
          if (/\b(?:user-message|human-message|model-response)\b/i.test(getCls(n))) continue;
          if (n.readOnly === true || (n.getAttribute && n.getAttribute('aria-readonly') === 'true')) continue;
          if (!isVis(n, false)) continue;
          if (isInsideComposer(n)) return n;
          if (!fallback) fallback = n;
        }
        if (fallback) return fallback;
      }
      return null;
    }

    function hasTagAncestor(el, wantTag) {
      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && depth++ < 14) {
        if ((cur.tagName || '').toUpperCase() === wantTag) return true;
        cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
      }
      return false;
    }

    function readEditor(el) {
      if (!el) return '';
      const tg = (el.tagName || '').toUpperCase();
      if (tg === 'TEXTAREA' || tg === 'INPUT') {
        return String(el.value || '')
          .replace(/[\u200B-\u200F\u2028-\u202F\u205F\u2060\uFEFF]/g, '')
          .replace(/[\u00A0\u3000]/g, ' ')
          .trim();
      }
      const isBlank = /\bql-blank\b/i.test(getCls(el));
      let raw = '';
      if (el.childNodes && el.childNodes.length > 0) {
        const parts = [];
        const walk = (node) => {
          if (!node) return;
          if (node.nodeType === 3) {
            parts.push(node.nodeValue || '');
            return;
          }
          if (node.nodeType !== 1) return;
          if (node.hidden === true || isIconNode(node)) return;
          const nCls = getCls(node);
          if (HIDDEN_CLASS_RE.test(nCls) || /\b(?:placeholder|ql-clipboard)\b/i.test(nCls)) return;
          if (node.getAttribute) {
            if (node.getAttribute('aria-hidden') === 'true') return;
            if (isBlank && node.getAttribute('data-placeholder') !== null) return;
          }
          if ((node.tagName || '').toUpperCase() === 'BR') {
            parts.push('\n');
            return;
          }
          if (node.childNodes && node.childNodes.length > 0) {
            for (let i = 0; i < node.childNodes.length; i++) walk(node.childNodes[i]);
          } else {
            parts.push(String(node.innerText || node.textContent || ''));
          }
        };
        walk(el);
        raw = parts.join('');
      } else {
        raw = String(el.innerText || el.textContent || '');
        if (!raw && Array.isArray(el.children) && el.children.length > 0) {
          raw = el.children
            .filter((c) => c && !isIconNode(c) && !HIDDEN_CLASS_RE.test(getCls(c)))
            .map((c) => String((c && (c.innerText || c.textContent)) || ''))
            .join('\n');
        }
      }
      const cleaned = raw
        .replace(/[\u200B-\u200F\u2028-\u202F\u205F\u2060\uFEFF]/g, '')
        .replace(/[\u00A0\u3000]/g, ' ')
        .trim();
      if (isBlank) {
        const ph = String((el.getAttribute && el.getAttribute('data-placeholder')) || '').trim();
        if (!cleaned || (ph && cleaned === ph)) return '';
      }
      return cleaned;
    }

    function readUserDraft(el, mcpAppHint) {
      const txt = readEditor(el);
      if (!txt) return '';
      const appNorm = String(mcpAppHint || '').trim().replace(/^@+/, '').toLowerCase();
      if (appNorm && txt.startsWith('@') && txt.replace(/^@+/, '').trim().toLowerCase() === appNorm) {
        return '';
      }
      return txt;
    }

    function findModelSwitcher() {
      const all = walkDeep(d.body || d);
      let best = null;
      let bestScore = -1;
      for (let i = 0; i < all.length; i++) {
        const n = all[i];
        const tg = (n.tagName || '').toUpperCase();
        const role = (n.getAttribute && n.getAttribute('role')) || '';
        if (tg !== 'BUTTON' && role !== 'button') continue;
        if (!isVis(n, false) || isDisabled(n)) continue;
        if (hasDisallowedAncestor(n, /^(?:NAV|ASIDE|USER-QUERY|MODEL-RESPONSE)$/)) continue;
        if (isInsideOverlayMenu(n)) continue;
        const testId = (n.getAttribute && (n.getAttribute('data-test-id') || n.getAttribute('data-testid'))) || '';
        const aria = (n.getAttribute && n.getAttribute('aria-label')) || '';
        const cls = getCls(n);
        const lines = extractCleanLines(n);
        const label = (lines[0] || '').replace(/[▾▼⌄▴▲⌃^▸›>]+$/g, '').trim();
        const explicit =
          testId === 'bard-mode-menu-button' ||
          /bard-mode|model-selector|model-switcher|mode-switcher/i.test(testId) ||
          /\b(?:gds-mode-switch-button|input-area-switch|model-picker-button|model-selector-button)\b/i.test(cls) ||
          hasTagAncestor(n, 'BARD-MODE-SWITCHER') ||
          hasTagAncestor(n, 'MODEL-PICKER') ||
          hasTagAncestor(n, 'MODEL-SWITCHER') ||
          /(?:switch|choose|select)\s+model|mode\s+picker|模型|模式选择|モデル/i.test(aria);
        const hasPopup = n.getAttribute && ['menu', 'listbox', 'dialog', 'true'].indexOf(n.getAttribute('aria-haspopup') || '') >= 0;
        let hasChevron = /[▾▼⌄▴▲⌃^]/.test(String(n.textContent || ''));
        if (!hasChevron && typeof n.querySelectorAll === 'function') {
          try {
            const ic = n.querySelectorAll('mat-icon, .google-symbols, .material-symbols-outlined, .material-symbols-rounded');
            for (let k = 0; k < ic.length; k++) {
              const lt = String(ic[k].textContent || '').trim();
              if (/keyboard_arrow_(?:down|up)|expand_(?:more|less)|arrow_drop_(?:down|up)|unfold_more/.test(lt)) {
                hasChevron = true;
                break;
              }
            }
          } catch (_) {}
        }
        const modelHint = /\b(?:carbon|neon|hydrogen|auto|pro|thinking|fast|flash|2\.5|3|4)\b|快速|思考|自动/i.test(label);
        if (!explicit && !((hasPopup || hasChevron) && modelHint)) continue;
        const sc = (explicit ? 100 : 40) + (label ? 20 : 0) + (hasChevron ? 10 : 0) + (hasPopup ? 10 : 0);
        if (sc > bestScore) {
          bestScore = sc;
          best = { el: n, label };
        }
      }
      return best;
    }

    function isInsideOverlayMenu(el) {
      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && depth++ < 20) {
        const tg = (cur.tagName || '').toUpperCase();
        const role = (cur.getAttribute && cur.getAttribute('role')) || '';
        const cls = getCls(cur);
        if (
          tg === 'BARD-MODE-SWITCHER-MENU' ||
          tg === 'MAT-BOTTOM-SHEET-CONTAINER' ||
          tg === 'MAT-MENU' ||
          tg === 'MD-MENU' ||
          tg === 'GDS-MENU' ||
          role === 'menu' ||
          role === 'listbox' ||
          /\b(?:cdk-overlay-pane|mat-mdc-menu-panel|mat-menu-panel|mdc-menu-surface|bard-mode-list)\b/i.test(cls) ||
          (cur.getAttribute && cur.getAttribute('data-mat-menu-panel') !== null) ||
          (cur.getAttribute && cur.getAttribute('popover') !== null)
        ) {
          return true;
        }
        cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
      }
      return false;
    }

    function collectMenuRows(diffWeakSet, switcherEl) {
      const all = walkDeep(d.body || d);
      const rawRows = [];
      const isInteractiveRow = (n) => {
        const tg = (n.tagName || '').toUpperCase();
        const role = ((n.getAttribute && n.getAttribute('role')) || '').toLowerCase();
        const cls = getCls(n);
        if (
          role === 'menuitem' ||
          role === 'menuitemradio' ||
          role === 'option' ||
          role === 'radio' ||
          role === 'button' ||
          role === 'tab' ||
          tg === 'BUTTON' ||
          tg === 'MAT-OPTION' ||
          tg === 'MD-MENU-ITEM' ||
          tg === 'GDS-MENU-ITEM' ||
          tg === 'LI' ||
          /\b(?:mat-mdc-menu-item|mat-menu-item|cdk-menu-item|mat-mdc-option|bard-mode-list-button|mode-option|model-option|menu-item)\b/i.test(cls) ||
          (n.getAttribute && n.getAttribute('tabindex') !== null)
        ) {
          return true;
        }
        if (typeof w.getComputedStyle === 'function') {
          try {
            const st = w.getComputedStyle(n);
            if (st && st.cursor === 'pointer') return true;
          } catch (_) {}
        }
        return false;
      };

      for (let i = 0; i < all.length; i++) {
        const n = all[i];
        if (n === switcherEl) continue;
        if (!isVis(n, true) || isDisabled(n)) continue;
        if (hasDisallowedAncestor(n, /^(?:NAV|ASIDE|HEADER|USER-QUERY|MODEL-RESPONSE|RICH-TEXTAREA)$/)) continue;
        const inOverlay = isInsideOverlayMenu(n);
        const inDiff = Boolean(diffWeakSet && !diffWeakSet.has(n));
        if (!inOverlay && !inDiff) continue;
        if (!isInteractiveRow(n)) continue;
        const lines = extractCleanLines(n);
        if (lines.length === 0) continue;
        const fullText = lines.join(' ').trim();
        if (!fullText || fullText.length > 120) continue;
        rawRows.push({ el: n, title: lines[0], lines, fullText });
      }

      // Exclude outer wrapper rows that contain 2+ interactive child rows
      // or 1 interactive child row with identical text (preferring the inner button/menuitem).
      const rowEls = rawRows.map((r) => r.el);
      const filtered = rawRows.filter((r) => {
        let childCount = 0;
        let firstChildIdx = -1;
        for (let k = 0; k < rowEls.length; k++) {
          if (rowEls[k] !== r.el && typeof r.el.contains === 'function' && r.el.contains(rowEls[k])) {
            childCount++;
            if (firstChildIdx < 0) firstChildIdx = k;
            if (childCount >= 2) return false;
          }
        }
        if (childCount === 1 && firstChildIdx >= 0 && rawRows[firstChildIdx].fullText === r.fullText) {
          return false;
        }
        return true;
      });

      return filtered.map((r) => {
        const rawTxt = String(r.el.innerText || r.el.textContent || '');
        let hasCheckIcon = /[✓✔]/.test(rawTxt);
        if (!hasCheckIcon && r.el.getAttribute) {
          if (r.el.getAttribute('aria-checked') === 'true' || r.el.getAttribute('aria-selected') === 'true') {
            hasCheckIcon = true;
          }
        }
        if (!hasCheckIcon && typeof r.el.querySelectorAll === 'function') {
          try {
            const ic = r.el.querySelectorAll('mat-icon, .google-symbols, .material-symbols-outlined, .material-symbols-rounded');
            for (let k = 0; k < ic.length; k++) {
              const lt = String(ic[k].textContent || (ic[k].getAttribute && (ic[k].getAttribute('fonticon') || ic[k].getAttribute('data-mat-icon-name'))) || '').trim();
              if ((lt === 'check' || lt === 'done' || lt === 'radio_button_checked') && isVis(ic[k], true)) {
                hasCheckIcon = true;
                break;
              }
            }
          } catch (_) {}
        }
        return { el: r.el, title: r.title, fullText: r.fullText, selected: hasCheckIcon };
      });
    }

    function closeMenus(keepDiffRef) {
      let closed = 0;
      try {
        const sw = findModelSwitcher();
        const all = walkDeep(d.body || d);
        const overlays = all.filter((n) => /\b(?:cdk-overlay-backdrop)\b/i.test(getCls(n)) && isVis(n, false));
        for (let i = overlays.length - 1; i >= 0; i--) {
          try { overlays[i].click(); closed++; } catch (_) {}
        }
        const menus = all.filter((n) => isInsideOverlayMenu(n) && isVis(n, true));
        const diffRows = w.__gmahPreMenuEls ? collectMenuRows(w.__gmahPreMenuEls, sw ? sw.el : null) : [];
        const swExpanded = Boolean(sw && sw.el && sw.el.getAttribute && sw.el.getAttribute('aria-expanded') === 'true');
        if (menus.length > 0 || diffRows.length > 0 || swExpanded) {
          const esc = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true, composed: true };
          if (typeof w.KeyboardEvent === 'function') {
            for (const tgt of [diffRows[0] && diffRows[0].el, menus[menus.length - 1], d.activeElement, d.body]) {
              if (tgt && typeof tgt.dispatchEvent === 'function') {
                try {
                  tgt.dispatchEvent(new w.KeyboardEvent('keydown', esc));
                  tgt.dispatchEvent(new w.KeyboardEvent('keyup', esc));
                  closed++;
                } catch (_) {}
              }
            }
          }
          // Dispatch neutral outside click on top-left corner of body to dismiss click-outside popovers
          // (NEVER synchronously click sw.el here, because Angular Material fade-out takes ~150ms!)
          if (d.body && typeof d.body.dispatchEvent === 'function' && typeof w.MouseEvent === 'function') {
            try {
              const outOpts = Object.assign({ bubbles: true, cancelable: true, composed: true, clientX: 4, clientY: 4, button: 0 }, typeof w.addEventListener === 'function' ? { view: w } : {});
              d.body.dispatchEvent(new w.MouseEvent('mousedown', Object.assign({ buttons: 1 }, outOpts)));
              d.body.dispatchEvent(new w.MouseEvent('mouseup', Object.assign({ buttons: 0 }, outOpts)));
              d.body.dispatchEvent(new w.MouseEvent('click', Object.assign({ buttons: 0 }, outOpts)));
              closed++;
            } catch (_) {}
          }
        }
        if (!keepDiffRef) {
          w.__gmahPreMenuEls = null;
          w.__gmahPreSubmenuEls = null;
        }
      } catch (_) {}
      return closed;
    }

    function findModeControls() {
      const all = walkDeep(d.body || d);
      const chats = [];
      const tasks = [];
      const seenChat = new Set();
      const seenTask = new Set();

      function isInteractiveModeNode(el) {
        if (!el || el.nodeType !== 1) return false;
        const tg = (el.tagName || '').toUpperCase();
        const role = ((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
        return (
          tg === 'BUTTON' ||
          tg === 'MAT-BUTTON-TOGGLE' ||
          tg === 'MAT-CHIP-OPTION' ||
          tg === 'MAT-CHIP' ||
          tg === 'LABEL' ||
          role === 'tab' ||
          role === 'radio' ||
          role === 'button' ||
          Boolean(el.getAttribute && el.getAttribute('tabindex') !== null)
        );
      }

      function climbModeTarget(node, wordSet) {
        let best = null;
        const desc = walkDeep(node, 24);
        for (let i = 0; i < desc.length; i++) {
          if (isInteractiveModeNode(desc[i])) {
            const dl = extractCleanLines(desc[i]).join(' ').trim().toLowerCase();
            if (wordSet.has(dl)) {
              best = desc[i];
              if ((desc[i].tagName || '').toUpperCase() === 'BUTTON') return desc[i];
            }
          }
        }
        let cur = node;
        let depth = 0;
        while (cur && cur.nodeType === 1 && depth++ < 5) {
          const lines = extractCleanLines(cur);
          const joined = lines.join(' ').trim().toLowerCase();
          if (!wordSet.has(joined)) break;
          if (isInteractiveModeNode(cur)) {
            best = cur;
            if ((cur.tagName || '').toUpperCase() === 'BUTTON') return cur;
          }
          cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
        }
        return best || node;
      }

      for (let i = 0; i < all.length; i++) {
        const n = all[i];
        if (!isVis(n, false) || isDisabled(n)) continue;
        if (hasDisallowedAncestor(n, /^(?:NAV|ASIDE|HEADER|USER-QUERY|MODEL-RESPONSE|RICH-TEXTAREA)$/)) continue;
        if (isInsideOverlayMenu(n)) continue;
        const lines = extractCleanLines(n);
        if (lines.length !== 1) continue;
        const txt = lines[0].toLowerCase();
        if (CHAT_WORDS.has(txt)) {
          const tgt = climbModeTarget(n, CHAT_WORDS);
          if (!seenChat.has(tgt)) {
            seenChat.add(tgt);
            chats.push(tgt);
          }
        } else if (TASK_WORDS.has(txt)) {
          const tgt = climbModeTarget(n, TASK_WORDS);
          if (!seenTask.has(tgt)) {
            seenTask.add(tgt);
            tasks.push(tgt);
          }
        }
      }

      let bestPair = null;
      let bestScore = -1;
      for (let i = 0; i < chats.length; i++) {
        const c = chats[i];
        for (let j = 0; j < tasks.length; j++) {
          const t = tasks[j];
          let sc = 0;
          // Shared ancestor up to 8 hops (crossing shadow hosts)
          const cAncs = new Map();
          let cur = c;
          for (let h = 0; cur && h <= 8; h++) {
            const tg = (cur.tagName || '').toUpperCase();
            if (tg === 'BODY' || tg === 'HTML') break;
            cAncs.set(cur, h);
            cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
          }
          cur = t;
          for (let h = 0; cur && h <= 8; h++) {
            if (cAncs.has(cur)) {
              sc += Math.max(20, 120 - (cAncs.get(cur) + h) * 8);
              break;
            }
            cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
          }
          if (typeof c.getBoundingClientRect === 'function' && typeof t.getBoundingClientRect === 'function') {
            try {
              const rc = c.getBoundingClientRect();
              const rt = t.getBoundingClientRect();
              if (rc.width > 0 && rt.width > 0 && Math.abs(rc.top - rt.top) <= 26 && Math.abs(rt.left - rc.left) <= 260) {
                sc += 60;
              }
            } catch (_) {}
          }
          if (sc > bestScore) {
            bestScore = sc;
            bestPair = { chatEl: c, taskEl: t };
          }
        }
      }

      if (!bestPair) return { chatEl: null, taskEl: null, activeMode: '' };

      const checkSel = (el) => {
        for (const node of [el, unwrapClickable(el), el.parentElement]) {
          if (!node || node.nodeType !== 1) continue;
          if (node.getAttribute) {
            for (const a of ['aria-selected', 'aria-pressed', 'aria-checked', 'data-selected', 'data-active']) {
              const v = node.getAttribute(a);
              if (v === 'true') return true;
              if (v === 'false') return false;
            }
          }
          if (/\b(?:selected|active|checked|is-active|is-selected|mat-button-toggle-checked|mdc-tab--active|mat-mdc-chip-selected)\b/i.test(getCls(node))) {
            return true;
          }
        }
        return null;
      };

      const isOpaqueBg = (el) => {
        if (typeof w.getComputedStyle !== 'function') return false;
        for (const node of [el, unwrapClickable(el), el.parentElement]) {
          if (!node || node.nodeType !== 1) continue;
          try {
            const st = w.getComputedStyle(node);
            const bg = String((st && st.backgroundColor) || '').trim().toLowerCase();
            if (!bg || bg === 'transparent' || bg === 'none') continue;
            const m = bg.match(/^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([0-9.]+)\s*\)$/);
            if (m) {
              if (parseFloat(m[1]) > 0.08) return true;
            } else if (bg.startsWith('rgb(') || bg.startsWith('#')) {
              return true;
            }
          } catch (_) {}
        }
        return false;
      };

      let activeMode = '';
      const cs = checkSel(bestPair.chatEl);
      const ts = checkSel(bestPair.taskEl);
      if (cs === true && ts !== true) activeMode = 'chat';
      else if (ts === true && cs !== true) activeMode = 'task';
      else {
        const co = isOpaqueBg(bestPair.chatEl);
        const to = isOpaqueBg(bestPair.taskEl);
        if (co && !to) activeMode = 'chat';
        else if (to && !co) activeMode = 'task';
      }

      return { chatEl: bestPair.chatEl, taskEl: bestPair.taskEl, activeMode };
    }

    function findLiveStop() {
      const all = walkDeep(d.body || d);
      for (let i = 0; i < all.length; i++) {
        const n = all[i];
        const tg = (n.tagName || '').toUpperCase();
        const role = (n.getAttribute && n.getAttribute('role')) || '';
        if (tg !== 'BUTTON' && role !== 'button') continue;
        if (!isVis(n, true) || isDisabled(n)) continue;
        if (hasDisallowedAncestor(n, /^(?:NAV|ASIDE|HEADER|USER-QUERY|MODEL-RESPONSE)$/)) continue;
        const aria = `${(n.getAttribute && n.getAttribute('aria-label')) || ''} ${getCls(n)}`;
        if (/\bstop(?:-button)?\b|停止|取消生成|终止|終止|中止/i.test(aria)) return n;
        if (typeof n.querySelectorAll === 'function') {
          try {
            const ic = n.querySelectorAll('mat-icon, .google-symbols, .material-symbols-outlined, .material-symbols-rounded');
            for (let k = 0; k < ic.length; k++) {
              const lt = String(ic[k].textContent || (ic[k].getAttribute && (ic[k].getAttribute('fonticon') || ic[k].getAttribute('data-mat-icon-name'))) || '').trim();
              if (lt === 'stop' || lt === 'stop_circle') return n;
            }
          } catch (_) {}
        }
      }
      return null;
    }

    function hasSendWrapperAncestor(el) {
      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && depth++ < 6) {
        const tg = (cur.tagName || '').toUpperCase();
        const cls = getCls(cur);
        if (
          tg === 'SEND-BUTTON' ||
          /\b(?:send-button-container|submit-button-container|composer-send-button)\b/i.test(cls)
        ) {
          return true;
        }
        cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
      }
      return false;
    }

    function hasBlockedComposerIcon(btn) {
      if (!btn || typeof btn.querySelectorAll !== 'function') return false;
      try {
        const ic = btn.querySelectorAll(
          'mat-icon, .google-symbols, .material-symbols-outlined, .material-symbols-rounded, [fonticon], [data-mat-icon-name]'
        );
        for (let k = 0; k < ic.length; k++) {
          const lt = String(
            (ic[k].getAttribute && (ic[k].getAttribute('fonticon') || ic[k].getAttribute('data-mat-icon-name'))) ||
              ic[k].textContent ||
              ''
          )
            .trim()
            .toLowerCase();
          if (BLOCKED_COMPOSER_LIGATURES.has(lt)) return true;
        }
      } catch (_) {}
      return false;
    }

    function findSend(editorEl, sendOpts) {
      const allowDisabled = Boolean(sendOpts && sendOpts.allowDisabled);
      // In hidden or unfocused background tabs, Chromium pauses CSS fade-in transitions at frame 0,
      // leaving newly mounted .send-button-container / button.send-button at computed opacity "0".
      const relaxOpacity = Boolean(d.hidden || (typeof d.hasFocus === 'function' && !d.hasFocus()));
      const strictVis = !relaxOpacity;
      const all = walkDeep(d.body || d);
      const isGoodBtn = (b) => {
        if (!b || b.nodeType !== 1) return false;
        if (!isVis(b, strictVis)) return false;
        if (!allowDisabled && isDisabled(b)) return false;
        if (hasDisallowedAncestor(b, /^(?:NAV|ASIDE|HEADER|USER-QUERY|MODEL-RESPONSE)$/)) return false;
        if (isInsideOverlayMenu(b)) return false;
        if (b.getAttribute && ['menu', 'listbox'].indexOf(b.getAttribute('aria-haspopup') || '') >= 0) return false;
        const vocab = [
          (b.getAttribute && b.getAttribute('aria-label')) || '',
          (b.getAttribute && b.getAttribute('title')) || '',
          (b.getAttribute && b.getAttribute('mattooltip')) || '',
          (b.getAttribute && (b.getAttribute('data-test-id') || b.getAttribute('data-testid'))) || '',
          getCls(b)
        ].join(' ');
        if (NON_SEND_VOCAB_RE.test(vocab)) return false;
        if (hasBlockedComposerIcon(b)) return false;
        return true;
      };

      // Pass 1: explicit send/submit attributes, classes, or icon ligatures ("send", "arrow_upward", etc.)
      for (let i = 0; i < all.length; i++) {
        const n = all[i];
        const tg = (n.tagName || '').toUpperCase();
        const role = (n.getAttribute && n.getAttribute('role')) || '';
        if (tg !== 'BUTTON' && role !== 'button') continue;
        if (!isGoodBtn(n)) continue;
        const vocab = [
          (n.getAttribute && n.getAttribute('aria-label')) || '',
          (n.getAttribute && n.getAttribute('title')) || '',
          (n.getAttribute && n.getAttribute('mattooltip')) || '',
          (n.getAttribute && (n.getAttribute('data-test-id') || n.getAttribute('data-testid'))) || '',
          getCls(n)
        ].join(' ');
        if (
          hasSendWrapperAncestor(n) ||
          /\b(?:send|submit)(?:-button|_button|\b)|ask\s+gemini|start\s+task|run\s+prompt|发送|傳送|送信|提交|开始任务|開始任務|向\s*Gemini\s*提问/i.test(vocab)
        ) {
          return n;
        }
        if (typeof n.querySelectorAll === 'function') {
          try {
            const ic = n.querySelectorAll('mat-icon, .google-symbols, .material-symbols-outlined, .material-symbols-rounded, [fonticon], [data-mat-icon-name]');
            for (let k = 0; k < ic.length; k++) {
              const lt = String(
                (ic[k].getAttribute && (ic[k].getAttribute('fonticon') || ic[k].getAttribute('data-mat-icon-name'))) ||
                  ic[k].textContent ||
                  ''
              ).trim().toLowerCase();
              if (SEND_LIGATURES.has(lt)) return n;
            }
          } catch (_) {}
        }
      }

      // Pass 2: Composer rightmost enabled icon button after editor
      const ed = editorEl || findEditor();
      if (ed && readEditor(ed).length > 0) {
        let box = null;
        let cur = ed.parentElement || (ed.getRootNode && ed.getRootNode().host) || null;
        for (let depth = 0; cur && cur.nodeType === 1 && depth < 8; depth++) {
          const tg = (cur.tagName || '').toUpperCase();
          if (tg === 'BODY' || tg === 'MAIN') break;
          const sub = walkDeep(cur, 120);
          if (sub.some((x) => /^(?:USER-QUERY|MODEL-RESPONSE)$/.test((x.tagName || '').toUpperCase()))) break;
          const btnCnt = sub.filter((x) => (x.tagName || '').toUpperCase() === 'BUTTON').length;
          if (btnCnt >= 2) {
            box = cur;
            if (/\b(?:text-input-field|input-area|composer)\b/i.test(getCls(cur)) || tg === 'INPUT-AREA-V2') break;
          }
          cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
        }
        if (box) {
          const subBtns = walkDeep(box, 160).filter((x) => {
            const tg = (x.tagName || '').toUpperCase();
            return (tg === 'BUTTON' || (x.getAttribute && x.getAttribute('role') === 'button')) && isGoodBtn(x);
          });
          const cands = [];
          for (let i = 0; i < subBtns.length; i++) {
            const b = subBtns[i];
            const ariaRaw = `${(b.getAttribute && b.getAttribute('aria-label')) || ''} ${(b.getAttribute && b.getAttribute('title')) || ''}`;
            if (/\^⇧D|dictat|听写|聽寫|麦克风|麥克風|音声/i.test(ariaRaw)) continue;
            const lines = extractCleanLines(b);
            const lbl = lines.join(' ').replace(/[↑➤→⬆]/g, '').trim().toLowerCase();
            if (lbl === '+' || CHAT_WORDS.has(lbl) || TASK_WORDS.has(lbl) || lbl.length > 6) continue;
            if (typeof ed.compareDocumentPosition === 'function') {
              try {
                if (ed.compareDocumentPosition(b) & 2) continue;
              } catch (_) {}
            }
            cands.push(b);
          }
          if (cands.length > 0) return cands[cands.length - 1];
        }
      }
      return null;
    }

    function countTopLevelTurns(allNodes, isMatch) {
      const hits = [];
      for (let i = 0; i < allNodes.length; i++) {
        if (isMatch(allNodes[i])) hits.push(allNodes[i]);
      }
      if (hits.length <= 1) return hits.length;
      let count = 0;
      for (let i = 0; i < hits.length; i++) {
        const node = hits[i];
        let nested = false;
        for (let j = 0; j < hits.length; j++) {
          if (i === j) continue;
          const other = hits[j];
          if (other && typeof other.contains === 'function') {
            try {
              if (other.contains(node)) {
                nested = true;
                break;
              }
            } catch (_) {}
          }
        }
        if (!nested) count++;
      }
      return count;
    }

    function findNewChatTrigger(allNodes) {
      const nodes = Array.isArray(allNodes) ? allNodes : walkDeep(d.body || d);
      const NEW_CHAT_RE = /^(?:new\s*chat|start\s*new\s*chat|新对话|新對話|发起新对话|發起新對話|新しいチャット)$/i;
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const tg = (n.tagName || '').toUpperCase();
        const role = (n.getAttribute && n.getAttribute('role')) || '';
        if (tg !== 'A' && tg !== 'BUTTON' && role !== 'button' && role !== 'link') continue;
        if (!isVis(n, false) || isDisabled(n)) continue;
        const href = (n.getAttribute && n.getAttribute('href')) || '';
        const testId = (n.getAttribute && (n.getAttribute('data-test-id') || n.getAttribute('data-testid'))) || '';
        const aria = (n.getAttribute && (n.getAttribute('aria-label') || n.getAttribute('title'))) || '';
        const txt = extractCleanLines(n).join(' ').trim();
        if (
          /^\/(?:u\/\d+\/)?app\/?$/i.test(href) ||
          /new[-_]?chat/i.test(testId) ||
          NEW_CHAT_RE.test(aria.trim()) ||
          NEW_CHAT_RE.test(txt)
        ) {
          return n;
        }
      }
      return null;
    }

    // --- Execute requested atomic step ---
    if (step === 'prepare') {
      if (!args.skipCloseMenus) closeMenus(false);
      const ed = findEditor();
      if (!ed) return { handled: true, ok: false, pendingComposer: true };
      const all = walkDeep(d.body || d);
      const composerRoot = findComposerContainer(ed);
      const attachDisallowRe =
        /^(?:NAV|ASIDE|HEADER|USER-QUERY|MODEL-RESPONSE|MESSAGE-CONTENT|PRE|CODE|DIALOG|MAT-DIALOG-CONTAINER)$/;
      const hasAttach = all.some(
        (n) => {
          if (!/\b(?:file-preview|xap-filed-upload-preview|attachment-preview)\b/i.test(getCls(n))) return false;
          if (!isVis(n, true)) return false;
          if (hasDisallowedAncestor(n, attachDisallowRe)) return false;
          if (composerRoot && typeof composerRoot.contains === 'function' && !composerRoot.contains(n)) {
            return false;
          }
          return true;
        }
      );
      const draft = readUserDraft(ed, args.mcpApp || '');
      const userTurns = countTopLevelTurns(
        all,
        (n) => /^(?:USER-QUERY)$/.test((n.tagName || '').toUpperCase()) || /\b(?:user-message|human-message)\b/i.test(getCls(n))
      );
      const asstTurns = countTopLevelTurns(
        all,
        (n) => /^(?:MODEL-RESPONSE)$/.test((n.tagName || '').toUpperCase()) || /\bmodel-response\b/i.test(getCls(n))
      );
      const sw = findModelSwitcher();
      const md = findModeControls();
      const hasTaskMarkers =
        (userTurns > 0 || asstTurns > 0) &&
        all.some(
          (n) =>
            (n.tagName || '').toUpperCase() === 'SPARK-THINKING-STEPS' ||
            /\bremy-plan-pill\b/i.test(getCls(n))
        );
      return {
        handled: true,
        ok: true,
        hasDraft: draft.length > 0 || hasAttach,
        url: String((w.location && w.location.href) || ''),
        userTurns,
        asstTurns,
        currentModel: (sw && sw.label) || '',
        currentMode: md.activeMode || '',
        inferredThreadMode: md.activeMode || (hasTaskMarkers ? 'task' : ''),
        hasModeControls: Boolean(md.chatEl && md.taskEl)
      };
    }

    if (step === 'click_new_chat') {
      const btn = findNewChatTrigger();
      if (!btn) return { handled: true, ok: false, reason: 'new_chat_trigger_not_found' };
      fireSingleClick(btn);
      return { handled: true, ok: true };
    }

    if (step === 'switch_mode') {
      const want = String(args.mode || '').toLowerCase();
      const md = findModeControls();
      const targetEl = want === 'task' ? md.taskEl : md.chatEl;
      if (!targetEl) {
        return { handled: true, ok: false, reason: 'mode_controls_not_found', activeMode: md.activeMode };
      }
      if (md.activeMode === want) {
        return { handled: true, ok: true, already: true, activeMode: md.activeMode };
      }
      const clickTarget =
        args.retryAlt && targetEl.parentElement && (targetEl.parentElement.tagName || '').toUpperCase() !== 'DIV'
          ? targetEl.parentElement
          : targetEl;
      fireSingleClick(clickTarget);
      return { handled: true, ok: true, clicked: true, before: md.activeMode };
    }

    if (step === 'verify_mode') {
      const md = findModeControls();
      return { handled: true, activeMode: md.activeMode || '' };
    }

    if (step === 'check_or_open_model_menu') {
      const sw = findModelSwitcher();
      if (!sw || !sw.el) return { handled: true, ok: false, reason: 'model_switcher_not_found' };
      const cur = sw.label || '';
      const already = Boolean(args.targetModel && cur && scoreModel(cur, cur, args.targetModel) >= 60);
      if (already && !args.forceOpen) {
        return { handled: true, ok: true, already: true, currentModel: cur };
      }
      const swExpanded = Boolean(sw.el.getAttribute && sw.el.getAttribute('aria-expanded') === 'true');
      const existingRows = collectMenuRows(w.__gmahPreMenuEls || null, sw.el);
      if (existingRows.length >= 2 || (swExpanded && existingRows.length >= 1)) {
        return { handled: true, ok: true, menuAlreadyOpen: true, currentModel: cur };
      }
      w.__gmahPreMenuEls = new WeakSet(walkDeep(d.body || d).filter((n) => isVis(n, true)));
      fireSingleClick(sw.el);
      return { handled: true, ok: true, opened: true, currentModel: cur };
    }

    if (step === 'reopen_model_menu') {
      const sw = findModelSwitcher();
      if (!sw || !sw.el) return { handled: true, ok: false, reason: 'model_switcher_not_found' };
      w.__gmahPreMenuEls = new WeakSet(walkDeep(d.body || d).filter((n) => isVis(n, true)));
      fireSingleClick(sw.el);
      return { handled: true, ok: true, reopened: true, currentModel: sw.label || '' };
    }

    if (step === 'select_model_option') {
      const sw = findModelSwitcher();
      const rows = collectMenuRows(w.__gmahPreMenuEls || null, sw ? sw.el : null);
      if (rows.length === 0) return { handled: true, ok: false, pending: true };
      let best = null;
      let bestSc = 0;
      for (let i = 0; i < rows.length; i++) {
        const sc = scoreModel(rows[i].title, rows[i].fullText, args.targetModel);
        if (sc >= 60 && sc > bestSc) {
          bestSc = sc;
          best = rows[i];
        }
      }
      if (!best) {
        return {
          handled: true,
          ok: false,
          reason: 'model_option_not_matched',
          seenOptions: rows.map((r) => r.fullText).slice(0, 8)
        };
      }
      fireSingleClick(best.el);
      return { handled: true, ok: true, chosen: best.fullText, score: bestSc };
    }

    if (step === 'open_thinking_submenu') {
      const sw = findModelSwitcher();
      const rows = collectMenuRows(w.__gmahPreMenuEls || null, sw ? sw.el : null);
      if (rows.length === 0) return { handled: true, ok: false, pending: true };
      const trig = rows.find((r) => isThinkingMenuRow(r.title, r.fullText));
      if (!trig) {
        return {
          handled: true,
          ok: false,
          reason: 'thinking_trigger_not_present',
          seenOptions: rows.map((r) => r.fullText).slice(0, 8)
        };
      }
      w.__gmahPreSubmenuEls = new WeakSet(walkDeep(d.body || d).filter((n) => isVis(n, true)));
      if (args.useClick) {
        try {
          if (typeof w.KeyboardEvent === 'function') {
            trig.el.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, which: 39, bubbles: true, cancelable: true, composed: true }));
          }
        } catch (_) {}
        fireSingleClick(trig.el);
      } else {
        fireHoverOnly(trig.el);
      }
      return { handled: true, ok: true, triggerText: trig.fullText };
    }

    if (step === 'select_thinking_level') {
      const wantLvl = String(args.thinkingLevel || '').toLowerCase();
      const lvlRe =
        wantLvl === 'low'
          ? /^(?:low|低)(?:\b|\s|$)/i
          : wantLvl === 'medium'
            ? /^(?:medium|med|中|均衡|标准|標準)(?:\b|\s|$)/i
            : /^(?:high|高)(?:\b|\s|$)/i;
      const sw = findModelSwitcher();
      const subRows = collectMenuRows(w.__gmahPreSubmenuEls || w.__gmahPreMenuEls || null, sw ? sw.el : null);
      const hit = subRows.find(
        (r) => !isThinkingMenuRow(r.title, r.fullText) && (lvlRe.test(r.title) || lvlRe.test(r.fullText))
      );
      if (!hit) return { handled: true, ok: false, pending: true, seenSubOptions: subRows.map((r) => r.title) };
      if (hit.selected) {
        return { handled: true, ok: true, already: true, chosen: hit.fullText };
      }
      fireSingleClick(hit.el);
      return { handled: true, ok: true, chosen: hit.fullText };
    }

    if (step === 'close_menus') {
      const closed = closeMenus(Boolean(args.keepDiffRef));
      const sw = findModelSwitcher();
      return { handled: true, ok: true, closed, currentModel: (sw && sw.label) || '' };
    }

    if (step === 'finalize_close_menus') {
      let toggled = false;
      const sw = findModelSwitcher();
      try {
        if (sw && sw.el) {
          const swExpanded = Boolean(sw.el.getAttribute && sw.el.getAttribute('aria-expanded') === 'true');
          const stillOpen = w.__gmahPreMenuEls ? collectMenuRows(w.__gmahPreMenuEls, sw.el) : collectMenuRows(null, sw.el);
          if (swExpanded || stillOpen.length >= 2) {
            fireSingleClick(sw.el);
            toggled = true;
          }
        }
      } catch (_) {}
      w.__gmahPreMenuEls = null;
      w.__gmahPreSubmenuEls = null;
      return { handled: true, ok: true, toggled, currentModel: (sw && sw.label) || '' };
    }

    function isQuillLike(obj) {
      return Boolean(
        obj &&
          typeof obj === 'object' &&
          typeof obj.insertText === 'function' &&
          typeof obj.deleteText === 'function' &&
          typeof obj.getLength === 'function' &&
          typeof obj.getText === 'function'
      );
    }

    function findQuillInstance(ed) {
      if (!ed) return null;
      let cur = ed;
      for (let depth = 0; cur && depth < 7; depth++) {
        try {
          if (isQuillLike(cur.__quill)) return cur.__quill;
          if (w.Quill && typeof w.Quill.find === 'function') {
            const qf = w.Quill.find(cur);
            if (isQuillLike(qf)) return qf;
          }
          for (const key of ['quill', '_quill', 'editor', 'quillEditor']) {
            if (isQuillLike(cur[key])) return cur[key];
          }
          if (Array.isArray(cur.__ngContext__)) {
            for (let k = 0; k < cur.__ngContext__.length && k < 64; k++) {
              const slot = cur.__ngContext__[k];
              if (isQuillLike(slot)) return slot;
              if (slot && typeof slot === 'object') {
                for (const subKey of ['quill', '_quill', 'editor', 'quillEditor']) {
                  if (isQuillLike(slot[subKey])) return slot[subKey];
                }
              }
            }
          }
        } catch (_) {}
        cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
      }
      return null;
    }

    function flushEditorState(ed) {
      if (!ed) return;
      try {
        const q = findQuillInstance(ed);
        if (q && typeof q.update === 'function') q.update('user');
      } catch (_) {}
      try {
        if (ed.__blot && ed.__blot.blot && typeof ed.__blot.blot.update === 'function') {
          ed.__blot.blot.update();
        } else if (ed.parentElement && ed.parentElement.__blot && typeof ed.parentElement.__blot.update === 'function') {
          ed.parentElement.__blot.update();
        }
      } catch (_) {}
      try {
        if (typeof w.InputEvent === 'function') {
          ed.dispatchEvent(new w.InputEvent('input', { bubbles: true, cancelable: true, composed: true, inputType: 'insertText' }));
        }
        if (typeof w.Event === 'function') {
          ed.dispatchEvent(new w.Event('change', { bubbles: true }));
        }
      } catch (_) {}
    }

    function tryPasteTextIntoEditor(ed, val) {
      if (!ed || typeof w.ClipboardEvent !== 'function' || typeof w.DataTransfer !== 'function') return false;
      try {
        const dt = new w.DataTransfer();
        dt.setData('text/plain', val);
        const pasteEv = new w.ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          composed: true,
          clipboardData: dt
        });
        ed.dispatchEvent(pasteEv);
        return true;
      } catch (_) {
        return false;
      }
    }

    function pressEnterOnEditor(ed) {
      if (!ed) return false;
      if (typeof ed.focus === 'function') {
        try { ed.focus({ preventScroll: true }); } catch (_) { try { ed.focus(); } catch (_) {} }
      }
      const keyOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
      for (const kt of ['keydown', 'keypress', 'keyup']) {
        try {
          if (typeof w.KeyboardEvent === 'function') {
            ed.dispatchEvent(new w.KeyboardEvent(kt, keyOpts));
          } else if (typeof ed.dispatchEvent === 'function') {
            ed.dispatchEvent(Object.assign({ type: kt, target: ed }, keyOpts));
          }
        } catch (_) {}
      }
      try {
        const form = ed.closest && ed.closest('form');
        if (form && typeof form.requestSubmit === 'function') form.requestSubmit();
      } catch (_) {}
      return true;
    }

    if (step === 'write_editor') {
      const ed = findEditor();
      if (!ed) return { handled: true, ok: false, reason: 'editor_not_found' };
      const val = typeof args.text === 'string' ? args.text : '';
      const mode = args.mode || 'replace';
      if (typeof ed.focus === 'function') {
        try { ed.focus({ preventScroll: true }); } catch (_) { try { ed.focus(); } catch (_) {} }
      }
      const tg = (ed.tagName || '').toUpperCase();
      if (tg === 'TEXTAREA' || tg === 'INPUT') {
        const nextVal = mode === 'clear' ? '' : mode === 'append' ? `${String(ed.value || '').trim()} ${val.trim()}`.trim() : val;
        try {
          const proto = tg === 'TEXTAREA' ? w.HTMLTextAreaElement && w.HTMLTextAreaElement.prototype : w.HTMLInputElement && w.HTMLInputElement.prototype;
          const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
          if (desc && typeof desc.set === 'function') desc.set.call(ed, nextVal);
          else ed.value = nextVal;
        } catch (_) { ed.value = nextVal; }
        try {
          if (typeof w.InputEvent === 'function') ed.dispatchEvent(new w.InputEvent('input', { bubbles: true, cancelable: true, composed: true, inputType: 'insertText', data: nextVal }));
          if (typeof w.Event === 'function') ed.dispatchEvent(new w.Event('change', { bubbles: true }));
        } catch (_) {}
        return { handled: true, ok: true, length: readEditor(ed).length };
      }

      const quill = findQuillInstance(ed);

      if (mode === 'clear') {
        if (quill) {
          try {
            if (typeof quill.setText === 'function') quill.setText('', 'user');
            else quill.deleteText(0, quill.getLength(), 'user');
            if (typeof quill.update === 'function') quill.update('user');
          } catch (_) {}
        }
        if (quill && readEditor(ed).length === 0) {
          return { handled: true, ok: true, length: 0 };
        }
        ed.textContent = '';
        if (ed.classList && ed.classList.contains('ql-editor')) {
          const p = d.createElement('p');
          p.appendChild(d.createElement('br'));
          ed.appendChild(p);
          ed.classList.add('ql-blank');
        }
        try {
          if (typeof w.InputEvent === 'function') ed.dispatchEvent(new w.InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContentBackward' }));
        } catch (_) {}
        return { handled: true, ok: true, length: 0 };
      }

      if (ed.classList && typeof ed.classList.remove === 'function') {
        try { ed.classList.remove('ql-blank'); } catch (_) {}
      }

      if (mode === 'append') {
        const beforeLen = readEditor(ed).length;
        let ok = false;
        if (quill) {
          try {
            const insertAt = Math.max(0, Number(quill.getLength()) - 1);
            quill.insertText(insertAt, val, 'user');
            if (typeof quill.setSelection === 'function') {
              try { quill.setSelection(Math.max(0, Number(quill.getLength()) - 1), 0, 'silent'); } catch (_) {}
            }
            if (typeof quill.update === 'function') quill.update('user');
            ok = readEditor(ed).length > beforeLen;
          } catch (_) {
            ok = false;
          }
        }
        if (!ok) {
          try {
            const range = d.createRange();
            range.selectNodeContents(ed);
            range.collapse(false);
            const sel = w.getSelection();
            if (sel) { sel.removeAllRanges(); sel.addRange(range); }
            ok = Boolean(d.execCommand('insertText', false, val)) && readEditor(ed).length > beforeLen;
          } catch (_) { ok = false; }
        }
        if (!ok || readEditor(ed).length <= beforeLen) {
          tryPasteTextIntoEditor(ed, val);
          ok = readEditor(ed).length > beforeLen;
        }
        if (!ok || readEditor(ed).length <= beforeLen) {
          const container = ed.lastElementChild && ed.lastElementChild.tagName === 'P' ? ed.lastElementChild : ed;
          container.appendChild(d.createTextNode(val));
          try {
            if (typeof w.InputEvent === 'function') {
              ed.dispatchEvent(new w.InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true, inputType: 'insertText', data: val }));
            }
          } catch (_) {}
          flushEditorState(ed);
        }
        return { handled: true, ok: true, length: readEditor(ed).length };
      }

      // mode === 'replace'
      w.__gmahPreMentionEls = new WeakSet(walkDeep(d.body || d).filter((n) => isVis(n, true)));
      let inserted = false;
      if (quill) {
        try {
          if (typeof quill.setText === 'function') {
            quill.setText(val, 'user');
          } else {
            quill.deleteText(0, quill.getLength(), 'user');
            quill.insertText(0, val, 'user');
          }
          if (typeof quill.setSelection === 'function') {
            try { quill.setSelection(Math.max(0, Number(quill.getLength()) - 1), 0, 'silent'); } catch (_) {}
          }
          if (typeof quill.update === 'function') quill.update('user');
          inserted = readEditor(ed) === val.trim();
        } catch (_) {
          inserted = false;
        }
      }
      if (!inserted) {
        try {
          const range = d.createRange();
          range.selectNodeContents(ed);
          const sel = w.getSelection();
          if (sel) { sel.removeAllRanges(); sel.addRange(range); }
          inserted = Boolean(d.execCommand('insertText', false, val)) && readEditor(ed) === val.trim();
        } catch (_) { inserted = false; }
      }
      if (!inserted || readEditor(ed) !== val.trim()) {
        // Unfocused background tab: clear existing DOM first, set selection inside <p>, and fire genuine
        // ClipboardEvent('paste') so Quill's Clipboard module updates Delta & enables Angular's Send button!
        ed.textContent = '';
        if (/\bql-editor\b/i.test(getCls(ed))) {
          const emptyP = d.createElement('p');
          emptyP.appendChild(d.createElement('br'));
          ed.appendChild(emptyP);
          try {
            const r = d.createRange();
            r.setStart(emptyP, 0);
            r.collapse(true);
            const sel = w.getSelection();
            if (sel) { sel.removeAllRanges(); sel.addRange(r); }
          } catch (_) {}
        }
        tryPasteTextIntoEditor(ed, val);
        inserted = readEditor(ed) === val.trim();
      }
      if (!inserted || readEditor(ed) !== val.trim()) {
        ed.textContent = '';
        if (/\bql-editor\b/i.test(getCls(ed))) {
          const p = d.createElement('p');
          p.textContent = val;
          ed.appendChild(p);
        } else {
          ed.textContent = val;
        }
        try {
          if (typeof w.InputEvent === 'function') {
            ed.dispatchEvent(new w.InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true, inputType: 'insertText', data: val }));
          }
        } catch (_) {}
        flushEditorState(ed);
      }
      if (args.triggerMention) {
        try {
          const lastCh = val.slice(-1) || '@';
          if (typeof w.KeyboardEvent === 'function') {
            ed.dispatchEvent(new w.KeyboardEvent('keydown', { key: lastCh, bubbles: true, composed: true }));
            ed.dispatchEvent(new w.KeyboardEvent('keyup', { key: lastCh, bubbles: true, composed: true }));
          }
        } catch (_) {}
      }
      return { handled: true, ok: true, length: readEditor(ed).length };
    }

    function collectMentionRows(diffWeakSet, editorEl) {
      const all = walkDeep(d.body || d);
      const rawRows = [];
      const isInsideMentionContainer = (el) => {
        let cur = el;
        let depth = 0;
        while (cur && cur.nodeType === 1 && depth++ < 18) {
          const tg = (cur.tagName || '').toUpperCase();
          const role = ((cur.getAttribute && cur.getAttribute('role')) || '').toLowerCase();
          const cls = getCls(cur);
          if (
            isInsideOverlayMenu(cur) ||
            role === 'listbox' ||
            tg === 'MAT-AUTOCOMPLETE' ||
            /\b(?:mat-mdc-autocomplete-panel|mat-autocomplete-panel|mention-menu|at-mention|autocomplete)\b/i.test(cls)
          ) {
            return true;
          }
          cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
        }
        return false;
      };
      const isInteractiveMentionItem = (n) => {
        const tg = (n.tagName || '').toUpperCase();
        const role = ((n.getAttribute && n.getAttribute('role')) || '').toLowerCase();
        const cls = getCls(n);
        if (
          role === 'option' ||
          role === 'menuitem' ||
          role === 'menuitemradio' ||
          role === 'button' ||
          tg === 'MAT-OPTION' ||
          tg === 'MD-MENU-ITEM' ||
          tg === 'GDS-MENU-ITEM' ||
          tg === 'BUTTON' ||
          tg === 'LI' ||
          /\b(?:mat-mdc-option|mat-option|mat-mdc-menu-item|cdk-menu-item|mention-item|mention-option|autocomplete-item)\b/i.test(cls) ||
          (n.getAttribute && n.getAttribute('tabindex') !== null)
        ) {
          return true;
        }
        if (typeof w.getComputedStyle === 'function') {
          try {
            const st = w.getComputedStyle(n);
            if (st && st.cursor === 'pointer') return true;
          } catch (_) {}
        }
        return false;
      };

      for (let i = 0; i < all.length; i++) {
        const n = all[i];
        if (editorEl && (n === editorEl || (typeof editorEl.contains === 'function' && editorEl.contains(n)))) {
          continue;
        }
        // Allow mention popups mounted inside <rich-textarea> or <input-area-v2>; only exclude chat history & chrome bars.
        if (hasDisallowedAncestor(n, /^(?:NAV|ASIDE|HEADER|USER-QUERY|MODEL-RESPONSE)$/)) continue;
        if (!isVis(n, false) || isDisabled(n)) continue;
        const inContainer = isInsideMentionContainer(n);
        const inDiff = Boolean(diffWeakSet && !diffWeakSet.has(n));
        if (!inContainer && !inDiff) continue;
        if (!isInteractiveMentionItem(n)) continue;
        const vocab = `${(n.getAttribute && n.getAttribute('aria-label')) || ''} ${getCls(n)}`;
        if (NON_SEND_VOCAB_RE.test(vocab) && !inContainer) continue;
        const lines = extractCleanLines(n);
        if (lines.length === 0) continue;
        const fullText = lines.join(' ').trim();
        if (!fullText || fullText.length > 120) continue;
        rawRows.push({ el: n, title: lines[0], fullText });
      }

      const rowEls = rawRows.map((r) => r.el);
      return rawRows.filter((r) => {
        let childCount = 0;
        let firstChildIdx = -1;
        for (let k = 0; k < rowEls.length; k++) {
          if (rowEls[k] !== r.el && typeof r.el.contains === 'function' && r.el.contains(rowEls[k])) {
            childCount++;
            if (firstChildIdx < 0) firstChildIdx = k;
            if (childCount >= 2) return false;
          }
        }
        if (childCount === 1 && firstChildIdx >= 0 && rawRows[firstChildIdx].fullText === r.fullText) {
          return false;
        }
        return true;
      });
    }

    if (step === 'pick_mention') {
      const ed = findEditor();
      const targetNorm = String(args.mcpApp || '').trim().replace(/^@+/, '').toLowerCase();
      const rows = collectMentionRows(w.__gmahPreMentionEls || null, ed);
      let best = null;
      let bestSc = 0;
      for (let i = 0; i < rows.length; i++) {
        const clean = rows[i].fullText.replace(/^@+/, '').trim().toLowerCase();
        const titleClean = rows[i].title.replace(/^@+/, '').trim().toLowerCase();
        if (clean === targetNorm || titleClean === targetNorm) {
          best = rows[i];
          bestSc = 100;
          break;
        }
        if (
          clean.startsWith(targetNorm + ' ') ||
          clean.startsWith(targetNorm + '·') ||
          clean.startsWith(targetNorm + '-') ||
          titleClean.startsWith(targetNorm + ' ')
        ) {
          if (85 > bestSc) { best = rows[i]; bestSc = 85; }
        } else if (targetNorm.length >= 2 && wordMatch(clean, targetNorm)) {
          if (70 > bestSc) { best = rows[i]; bestSc = 70; }
        }
      }
      if (!best) return { handled: true, ok: false, pending: true, openMentionRows: rows.length };
      fireSingleClick(best.el);
      return { handled: true, ok: true, chosen: best.fullText };
    }

    if (step === 'dismiss_mention_menu') {
      const ed = findEditor();
      const openRows = collectMentionRows(w.__gmahPreMentionEls || null, ed);
      const all = walkDeep(d.body || d);
      const backdrops = all.filter((n) => /\b(?:cdk-overlay-backdrop)\b/i.test(getCls(n)) && isVis(n, false));
      let dismissed = 0;
      if (openRows.length > 0 || backdrops.length > 0 || args.forceEscape) {
        const esc = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true, composed: true };
        if (typeof w.KeyboardEvent === 'function') {
          for (const tgt of [ed, openRows[0] && openRows[0].el, d.activeElement, d.body]) {
            if (tgt && typeof tgt.dispatchEvent === 'function') {
              try {
                tgt.dispatchEvent(new w.KeyboardEvent('keydown', esc));
                tgt.dispatchEvent(new w.KeyboardEvent('keyup', esc));
                dismissed++;
              } catch (_) {}
            }
          }
        }
        for (let i = backdrops.length - 1; i >= 0; i--) {
          try { backdrops[i].click(); dismissed++; } catch (_) {}
        }
      }
      w.__gmahPreMentionEls = null;
      return { handled: true, ok: true, dismissed, hadOpenRows: openRows.length };
    }

    if (step === 'pulse_editor') {
      const ed = findEditor();
      if (!ed) return { handled: true, ok: false };
      if (typeof ed.focus === 'function') {
        try { ed.focus({ preventScroll: true }); } catch (_) { try { ed.focus(); } catch (_) {} }
      }
      try {
        const tg = (ed.tagName || '').toUpperCase();
        if (tg !== 'TEXTAREA' && tg !== 'INPUT') {
          const range = d.createRange();
          range.selectNodeContents(ed);
          range.collapse(false);
          const sel = w.getSelection();
          if (sel) { sel.removeAllRanges(); sel.addRange(range); }
          if (d.execCommand('insertText', false, ' ')) {
            d.execCommand('delete', false, null);
          }
        }
      } catch (_) {}
      flushEditorState(ed);
      return { handled: true, ok: true, length: readEditor(ed).length };
    }

    if (step === 'click_send') {
      const ed = findEditor();
      const curLen = readEditor(ed).length;
      const btn = findSend(ed, { allowDisabled: false });
      if (!btn) {
        const disabledBtn = curLen > 0 ? findSend(ed, { allowDisabled: true }) : null;
        if (disabledBtn && ed) {
          flushEditorState(ed);
        }
        if (args.allowEnterFallback && ed) {
          pressEnterOnEditor(ed);
          return {
            handled: true,
            ok: true,
            method: 'enter_key',
            clickedButton: false,
            hadDisabledSendBtn: Boolean(disabledBtn),
            editorLen: curLen
          };
        }
        return {
          handled: true,
          ok: false,
          pending: true,
          clickedButton: false,
          hadDisabledSendBtn: Boolean(disabledBtn),
          editorLen: curLen
        };
      }
      const clickBtn = unwrapClickable(btn) || btn;
      const aria =
        (clickBtn.getAttribute && (clickBtn.getAttribute('aria-label') || clickBtn.getAttribute('data-test-id'))) ||
        (btn.getAttribute && (btn.getAttribute('aria-label') || btn.getAttribute('data-test-id'))) ||
        getCls(clickBtn).slice(0, 24) ||
        'send-btn';
      fireSingleClick(clickBtn);
      if (btn !== clickBtn && typeof btn.click === 'function') {
        try { btn.click(); } catch (_) {}
      }
      if (args.alsoPressEnter && ed) {
        pressEnterOnEditor(ed);
        return { handled: true, ok: true, method: `click:${aria}+enter`, clickedButton: true, editorLen: curLen };
      }
      return { handled: true, ok: true, method: `click:${aria}`, clickedButton: true, editorLen: curLen };
    }

    if (step === 'check_submitted') {
      const ed = findEditor();
      const remLen = readEditor(ed).length;
      const all = walkDeep(d.body || d);
      const userTurns = countTopLevelTurns(
        all,
        (n) => /^(?:USER-QUERY)$/.test((n.tagName || '').toUpperCase()) || /\b(?:user-message|human-message)\b/i.test(getCls(n))
      );
      const asstTurns = countTopLevelTurns(
        all,
        (n) => /^(?:MODEL-RESPONSE)$/.test((n.tagName || '').toUpperCase()) || /\bmodel-response\b/i.test(getCls(n))
      );
      const curUrl = String((w.location && w.location.href) || '');
      const urlMoved = Boolean(
        curUrl &&
          curUrl !== args.preUrl &&
          !/\/(?:u\/\d+\/)?app\/?(?:\?|#|$)/i.test(curUrl)
      );
      const liveStop = Boolean(findLiveStop());
      const clearedAfterWrite = Boolean(args.wroteNonEmpty && remLen === 0);
      const submitted = Boolean(
        urlMoved ||
          userTurns > Number(args.userTurnsBefore || 0) ||
          asstTurns > Number(args.asstTurnsBefore || 0) ||
          liveStop ||
          clearedAfterWrite
      );
      return {
        handled: true,
        submitted,
        url: curUrl,
        remLen,
        userTurns,
        asstTurns,
        liveStop
      };
    }

    return { handled: false };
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
      omniHubUrl: '',
      omniBrowserName: 'chrome-gemini',
      omniToken: '',
      omniDefaultMcpApp: 'omni-mcp',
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
    let transientFocusLock = Promise.resolve();

    // Pairing state
    let pairingSession = null; // { code, pollToken, approveUrl, hubUrl, browserName, expiresAt, timerId }
    let pollInFlight = false;

    // Live tab & task state
    const tabCache = new Map(); // tabId -> TabInfo
    const reservedTabs = new Set(); // tabIds currently mid-allocation
    const taskToTab = new Map(); // taskId -> tabId
    const rafPatchedAt = new Map(); // tabId -> last MAIN-world rAF shim injection timestamp
    const cancelledPendingTasks = new Set();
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
      const probeMsg = {
        type: 'GMAH_OMNI_TAB_PROBE',
        default_mcp_app: settings.omniDefaultMcpApp || ''
      };
      let resp = await sendTabMessage(tab.id, probeMsg, 1800);
      if ((!resp || !resp.ok) && tab.status === 'complete' && !tab.discarded) {
        const injected = await injectScriptsIfNeeded(tab.id);
        if (injected) {
          resp = await sendTabMessage(tab.id, probeMsg, 1800);
        }
      }
      const st = (resp && resp.status) || {};
      if (st.non_chat) return null;
      const isReserved = reservedTabs.has(tab.id);
      const rawProgress = String(st.progress_text || '').trim();
      const isTerminalProgress = Boolean(rawProgress && TERMINAL_PROGRESS_RE.test(rawProgress));
      const rawBusy = Boolean(st.busy) && !(isTerminalProgress && !st.active_task_id);
      const prevCached = tabCache.get(tab.id);
      const info = {
        tab_id: tab.id,
        window_id: typeof tab.windowId === 'number' ? tab.windowId : 0,
        conversation_id: String(st.conversation_id || ''),
        url: String(st.url || tab.url || ''),
        title: String(st.title || tab.title || 'Gemini'),
        active: Boolean(tab.active),
        busy: Boolean(rawBusy || isReserved),
        has_draft: Boolean(st.has_draft),
        active_task_id: String(st.active_task_id || ''),
        detected_mode: String(st.detected_mode || (prevCached && prevCached.detected_mode) || ''),
        detected_model: String(st.detected_model || ''),
        progress_text: isTerminalProgress && !st.active_task_id ? '' : rawProgress,
        breaker_tripped: Boolean(st.breaker_tripped),
        breaker_reason: String(st.breaker_reason || '')
      };
      tabCache.set(tab.id, info);
      return info;
    }

    function wakeHiddenTaskTab(tabId, force) {
      if (!api || !api.scripting || typeof api.scripting.executeScript !== 'function') return;
      if (typeof tabId !== 'number') return;
      const now = nowFn();
      const prevAt = rafPatchedAt.get(tabId) || 0;
      if (!force && prevAt > 0 && now - prevAt < RAF_PATCH_REFRESH_MS) {
        return;
      }
      rafPatchedAt.set(tabId, now);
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

    function execMainWorldStep(tabId, step, stepArgs) {
      return new Promise((resolve) => {
        if (!api || !api.scripting || typeof api.scripting.executeScript !== 'function' || typeof tabId !== 'number') {
          resolve(null);
          return;
        }
        let settled = false;
        const tid = timers.setTimeout(() => {
          if (!settled) {
            settled = true;
            resolve(null);
          }
        }, 3000);
        try {
          const res = api.scripting.executeScript(
            {
              target: { tabId },
              world: 'MAIN',
              func: mainWorldDispatchStep,
              args: [step, stepArgs || {}]
            },
            (results) => {
              void (api.runtime && api.runtime.lastError);
              if (!settled) {
                settled = true;
                timers.clearTimeout(tid);
                const out = Array.isArray(results) && results[0] ? results[0].result : null;
                resolve(out && out.handled ? out : null);
              }
            }
          );
          if (res && typeof res.catch === 'function') {
            res.catch(() => {
              if (!settled) {
                settled = true;
                timers.clearTimeout(tid);
                resolve(null);
              }
            });
          }
        } catch (_) {
          if (!settled) {
            settled = true;
            timers.clearTimeout(tid);
            resolve(null);
          }
        }
      });
    }

    function getTabInfoSafe(tabId) {
      return new Promise((resolve) => {
        if (!api || !api.tabs || typeof api.tabs.get !== 'function' || typeof tabId !== 'number') {
          resolve(null);
          return;
        }
        try {
          api.tabs.get(tabId, (tab) => {
            void (api.runtime && api.runtime.lastError);
            resolve(tab || null);
          });
        } catch (_) {
          resolve(null);
        }
      });
    }

    function queryActiveTabInWindow(windowId) {
      return new Promise((resolve) => {
        if (!api || !api.tabs || typeof api.tabs.query !== 'function') {
          resolve(null);
          return;
        }
        const q = typeof windowId === 'number' && windowId > 0 ? { windowId, active: true } : { active: true, currentWindow: true };
        try {
          api.tabs.query(q, (tabs) => {
            void (api.runtime && api.runtime.lastError);
            const hit = Array.isArray(tabs) ? tabs.find((t) => t && t.active === true) : null;
            resolve(hit || null);
          });
        } catch (_) {
          resolve(null);
        }
      });
    }

    function setTabActiveSafe(tabId) {
      return new Promise((resolve) => {
        if (!api || !api.tabs || typeof api.tabs.update !== 'function' || typeof tabId !== 'number') {
          resolve(false);
          return;
        }
        try {
          api.tabs.update(tabId, { active: true }, (tab) => {
            const hadErr = Boolean(api.runtime && api.runtime.lastError);
            resolve(!hadErr && Boolean(tab || true));
          });
        } catch (_) {
          resolve(false);
        }
      });
    }

    /**
     * Serializes brief tab-level activation around the final prompt write + Send button DOM click
     * when dispatching onto an inactive background tab (active: false).
     * Does NOT call chrome.windows.update({ focused: true }), so OS focus stays in the user's
     * terminal / IDE (Claude Code, Codex, VS Code), while inside Chrome Blink gets an active
     * FrameSelection for native execCommand('insertText') + Angular Send button click, and the
     * user's previous active Chrome tab is restored immediately in finally.
     */
    function withTransientTabActivation(tabId, fn) {
      const run = transientFocusLock.then(async () => {
        let transientlyActivated = false;
        let restoreTabId = null;
        if (api && api.tabs && typeof api.tabs.update === 'function' && typeof api.tabs.get === 'function') {
          const targetTab = await getTabInfoSafe(tabId);
          if (targetTab && targetTab.active === false) {
            const prevActive = await queryActiveTabInWindow(targetTab.windowId);
            if (prevActive && typeof prevActive.id === 'number' && prevActive.id !== tabId) {
              restoreTabId = prevActive.id;
            }
            transientlyActivated = await setTabActiveSafe(tabId);
            if (transientlyActivated) {
              await waitMs(110);
            }
          }
        }
        try {
          return await fn({ transientlyActivated });
        } finally {
          if (transientlyActivated && restoreTabId !== null) {
            await setTabActiveSafe(restoreTabId);
          }
        }
      });
      transientFocusLock = run.then(() => undefined, () => undefined);
      return run;
    }

    /**
     * Drives full Mode (Chat/Task) -> Model (Carbon/Neon/Hydrogen/Auto) -> Thinking Level (Low/Medium/High)
     * -> @MCP Mention -> Prompt Fill -> ↑ Send directly from Service Worker unthrottled timers + single-shot MAIN world.
     * Returns null if scripting.executeScript is a no-op stub (e.g. unit test mocks) so content-script fallback runs.
     */
    async function orchestrateMainWorldDispatch(tabId, dispatchPayload, execSpec, isColdNewTab, expectFreshChat) {
      const isCancelled = () => cancelledPendingTasks.has(String(dispatchPayload.task_id || '').trim());
      const cancelledResult = () => ({ accepted: false, error: '任务在提交过程中已取消' });
      const hintMcpApp = String(dispatchPayload.mcp_app || settings.omniDefaultMcpApp || '')
        .trim()
        .replace(/^@+/, '');
      async function closeMenusAndSettle() {
        await execMainWorldStep(tabId, 'close_menus', { keepDiffRef: true });
        await waitMs(170);
        return await execMainWorldStep(tabId, 'finalize_close_menus', {});
      }

      let prep = null;
      for (let i = 0; i < 25; i++) {
        prep = await execMainWorldStep(tabId, 'prepare', { mcpApp: hintMcpApp });
        if (!prep) return null; // scripting stub in mock tests -> fallback to bridge_content
        if (prep.ok) break;
        await waitMs(140);
      }
      if (!prep || !prep.ok) {
        return { accepted: false, error: '未找到 Gemini 输入框（请确认已登录 gemini.google.com）' };
      }
      if (isCancelled()) return cancelledResult();

      // Guard against Gemini SPA redirecting a newly opened /app tab onto a stale historical conversation
      const isStaleRedirect = (p) =>
        Boolean(p && (extractConvSlug(p.url) !== '' || (p.userTurns || 0) > 0 || (p.asstTurns || 0) > 0));
      if (expectFreshChat && isStaleRedirect(prep)) {
        const ncRes = await execMainWorldStep(tabId, 'click_new_chat', {});
        if (ncRes && ncRes.ok) {
          for (let r = 0; r < 22; r++) {
            if (isCancelled()) return cancelledResult();
            await waitMs(200);
            const freshPrep = await execMainWorldStep(tabId, 'prepare', { skipCloseMenus: true, mcpApp: hintMcpApp });
            if (freshPrep && freshPrep.ok) {
              prep = freshPrep;
              if (!isStaleRedirect(prep)) break;
            }
          }
        }
        if (isStaleRedirect(prep)) {
          return {
            accepted: false,
            error: `新建的 Gemini 标签页被重定向到历史会话 (${prep.url || 'unknown'})，已中止派发以避免污染旧对话`
          };
        }
      }

      if (prep.hasDraft) {
        return { accepted: false, error: '当前标签页含有用户未发送草稿，已跳过以保护草稿' };
      }

      // On newly opened cold background /app tabs, .ql-editor mounts ~0.8-1.5s before Angular finishes
      // hydrating the Carbon ^ model switcher and Chat | Task mode bar. Wait briefly if requested controls are pending.
      const needsHydration = () => {
        const missingModel = Boolean((execSpec.model || execSpec.thinkingLevel) && !prep.currentModel);
        const missingMode = Boolean(execSpec.mode && !prep.hasModeControls && prep.userTurns === 0 && prep.asstTurns === 0);
        return missingModel || missingMode;
      };
      if (needsHydration()) {
        // Model and mode controls hydrate independently. In particular, a loaded model label does
        // not mean the Chat/Task pills have mounted yet on a cold background tab (allow up to 12s).
        const maxHydrateTicks = isColdNewTab ? 60 : 50;
        for (let h = 0; h < maxHydrateTicks && needsHydration(); h++) {
          if (isCancelled()) return cancelledResult();
          await waitMs(200);
          const nextPrep = await execMainWorldStep(tabId, 'prepare', { skipCloseMenus: true, mcpApp: hintMcpApp });
          if (nextPrep && nextPrep.ok) prep = nextPrep;
        }
      }
      if (isCancelled()) return cancelledResult();

      const trace = [];
      let resolvedThreadMode = prep.currentMode || prep.inferredThreadMode || '';

      // 1. Switch Mode (Chat / Task)
      if (execSpec.mode) {
        const m1 = await execMainWorldStep(tabId, 'switch_mode', { mode: execSpec.mode, retryAlt: false });
        if (!m1) return null; // MAIN-world scripting unavailable; content-script fallback performs a verified switch.
        if (!m1.ok) {
          const existingConvHasTurns = Boolean((prep.userTurns || 0) > 0 || (prep.asstTurns || 0) > 0);
          const cachedTab = tabCache.get(tabId);
          const knownMode = String(
            prep.currentMode || prep.inferredThreadMode || (cachedTab && cachedTab.detected_mode) || ''
          ).toLowerCase();
          const canReuseExistingThread =
            m1.reason === 'mode_controls_not_found' &&
            existingConvHasTurns &&
            Boolean(dispatchPayload.reusing_existing_tab) &&
            (!knownMode || knownMode === execSpec.mode);
          if (!canReuseExistingThread) {
            return {
              accepted: false,
              error:
                m1.reason === 'mode_controls_not_found' && existingConvHasTurns && knownMode && knownMode !== execSpec.mode
                  ? `当前已有会话锁定为 ${knownMode.toUpperCase()} 模式，无法在中途切换为 ${execSpec.mode.toUpperCase()} 模式（如需切换模式请传 new_tab=true）`
                  : m1.reason === 'mode_controls_not_found'
                    ? `未找到 Gemini 的 Chat/Task 模式控件，无法按要求切换到 ${execSpec.mode.toUpperCase()} 模式`
                    : `Gemini 模式切换失败：${m1.reason || '无法确认目标模式'}`
            };
          }
          resolvedThreadMode = knownMode || execSpec.mode;
          trace.push(`模式=${resolvedThreadMode}(沿用当前会话)`);
        } else if (m1 && m1.already) {
          resolvedThreadMode = execSpec.mode;
          trace.push(`模式=${execSpec.mode}(已就绪)`);
        } else if (m1 && m1.clicked) {
          const waitForRequestedMode = async () => {
            let latest = null;
            for (let attempt = 0; attempt < 16; attempt++) {
              latest = await execMainWorldStep(tabId, 'verify_mode', {});
              if (latest && latest.activeMode === execSpec.mode) return latest;
              await waitMs(140);
            }
            return latest;
          };
          let mv = await waitForRequestedMode();
          if ((!mv || mv.activeMode !== execSpec.mode) && mv && mv.activeMode) {
            // Retry only when the page positively reports that it stayed in the other mode.
            // An unknown selected state is ambiguous; clicking again could toggle away from target.
            await execMainWorldStep(tabId, 'switch_mode', { mode: execSpec.mode, retryAlt: true });
            mv = await waitForRequestedMode();
          }
          if (!mv || mv.activeMode !== execSpec.mode) {
            return {
              accepted: false,
              error: `Gemini 未确认切换到 ${execSpec.mode.toUpperCase()} 模式；当前检测为 ${mv && mv.activeMode ? mv.activeMode.toUpperCase() : '未知'}`
            };
          }
          resolvedThreadMode = mv.activeMode;
          trace.push(`模式=${m1.before || '?'}->${mv.activeMode}`);
        } else {
          return {
            accepted: false,
            error: `Gemini 未确认切换到 ${execSpec.mode.toUpperCase()} 模式`
          };
        }
      }
      if (isCancelled()) return cancelledResult();

      // 2. Switch Model (Carbon / Neon / Hydrogen / Auto / Pro / Thinking / Fast)
      if (execSpec.model) {
        const mo = await execMainWorldStep(tabId, 'check_or_open_model_menu', {
          targetModel: execSpec.model,
          forceOpen: false
        });
        if (mo && mo.already) {
          trace.push(`模型=${mo.currentModel}(已匹配${execSpec.model})`);
        } else if (mo && mo.ok) {
          let picked = null;
          let retriedOpen = false;
          for (let i = 0; i < 9; i++) {
            await waitMs(130);
            picked = await execMainWorldStep(tabId, 'select_model_option', { targetModel: execSpec.model });
            if (!picked || !picked.pending) break;
            if (i === 3 && !retriedOpen) {
              retriedOpen = true;
              await execMainWorldStep(tabId, 'reopen_model_menu', {});
            }
          }
          if (picked && picked.ok) {
            await waitMs(260);
            const afterClose = await closeMenusAndSettle();
            trace.push(`模型=${mo.currentModel || '?'}->${(afterClose && afterClose.currentModel) || picked.chosen}`);
          } else {
            await closeMenusAndSettle();
            trace.push(
              picked && picked.pending
                ? `模型菜单未展开(${execSpec.model})`
                : `模型未匹配(${execSpec.model})`
            );
          }
        } else {
          trace.push(`模型切换器未找到(${execSpec.model})`);
        }
      }
      if (isCancelled()) return cancelledResult();

      // 3. Switch Thinking Level (Low / Medium / High)
      if (execSpec.thinkingLevel) {
        const openForThink = await execMainWorldStep(tabId, 'check_or_open_model_menu', {
          targetModel: '',
          forceOpen: true
        });
        if (openForThink && openForThink.ok) {
          let trigRes = null;
          let retriedOpen = false;
          for (let i = 0; i < 8; i++) {
            await waitMs(130);
            trigRes = await execMainWorldStep(tabId, 'open_thinking_submenu', { useClick: false });
            if (!trigRes || !trigRes.pending) break;
            if (i === 3 && !retriedOpen) {
              retriedOpen = true;
              await execMainWorldStep(tabId, 'reopen_model_menu', {});
            }
          }
          if (trigRes && trigRes.ok) {
            let lvlRes = null;
            for (let i = 0; i < 3; i++) {
              await waitMs(140);
              lvlRes = await execMainWorldStep(tabId, 'select_thinking_level', {
                thinkingLevel: execSpec.thinkingLevel
              });
              if (lvlRes && lvlRes.ok) break;
            }
            if (!lvlRes || !lvlRes.ok) {
              await execMainWorldStep(tabId, 'open_thinking_submenu', { useClick: true });
              for (let i = 0; i < 5; i++) {
                await waitMs(140);
                lvlRes = await execMainWorldStep(tabId, 'select_thinking_level', {
                  thinkingLevel: execSpec.thinkingLevel
                });
                if (lvlRes && lvlRes.ok) break;
              }
            }
            await closeMenusAndSettle();
            trace.push(
              lvlRes && lvlRes.ok
                ? `思考档位=${execSpec.thinkingLevel}(${lvlRes.already ? '已就绪' : '已选'})`
                : `思考档位=${execSpec.thinkingLevel}(子菜单未命中)`
            );
          } else {
            await closeMenusAndSettle();
            trace.push(
              trigRes && trigRes.pending
                ? `思考档位=${execSpec.thinkingLevel}(模型菜单未展开)`
                : `思考档位=${execSpec.thinkingLevel}(当前模型无此菜单)`
            );
          }
        } else {
          trace.push(`思考档位=${execSpec.thinkingLevel}(切换器未找到)`);
        }
      }
      if (isCancelled()) return cancelledResult();

      const mcpApp = String(dispatchPayload.mcp_app || '').trim().replace(/^@+/, '');
      const useMention = dispatchPayload.use_mention !== false && Boolean(mcpApp);
      const promptText = String(dispatchPayload.prompt || '').trim();
      if (isCancelled()) return cancelledResult();

      // 4 & 5. Briefly activate inactive background tab (tab-only, without stealing OS window focus)
      // right before writing @MCP mention + prompt and clicking the Send button DOM, then immediately restore.
      return await withTransientTabActivation(tabId, async ({ transientlyActivated }) => {
        if (isCancelled()) return cancelledResult();
        const preSendSnap =
          (await execMainWorldStep(tabId, 'prepare', { skipCloseMenus: true, mcpApp: hintMcpApp })) || prep;
        if (expectFreshChat && isStaleRedirect(preSendSnap)) {
          return {
            accepted: false,
            error: `发送前检测到新建标签页被异步重定向到历史会话 (${preSendSnap.url || 'unknown'})，已中止写入以避免污染旧对话`
          };
        }
        let mentionSelected = false;
        let wroteLen = 0;

        if (useMention) {
          await execMainWorldStep(tabId, 'write_editor', {
            text: `@${mcpApp}`,
            mode: 'replace',
            triggerMention: true
          });
          let mPick = null;
          for (let i = 0; i < 8; i++) {
            await waitMs(100);
            mPick = await execMainWorldStep(tabId, 'pick_mention', { mcpApp });
            if (mPick && mPick.ok) break;
          }
          if (mPick && mPick.ok) {
            mentionSelected = true;
            await waitMs(130);
            await execMainWorldStep(tabId, 'dismiss_mention_menu', {});
            const wApp = await execMainWorldStep(tabId, 'write_editor', {
              text: ` ${promptText}`,
              mode: 'append',
              triggerMention: false
            });
            wroteLen = (wApp && wApp.length) || 0;
          } else {
            // Close unpicked @mention autocomplete popup before & after writing full text so it never blocks Send!
            await execMainWorldStep(tabId, 'dismiss_mention_menu', { forceEscape: true });
            await waitMs(60);
            const wFull = await execMainWorldStep(tabId, 'write_editor', {
              text: `@${mcpApp} ${promptText}`,
              mode: 'replace',
              triggerMention: false
            });
            wroteLen = (wFull && wFull.length) || 0;
            await execMainWorldStep(tabId, 'dismiss_mention_menu', { forceEscape: true });
          }
        } else {
          const wPlain = await execMainWorldStep(tabId, 'write_editor', {
            text: promptText,
            mode: 'replace',
            triggerMention: false
          });
          wroteLen = (wPlain && wPlain.length) || 0;
        }

        if (wroteLen === 0) {
          return { accepted: false, error: `未能将任务文本写入输入框 (${trace.join(' · ')})` };
        }
        if (isCancelled()) {
          await execMainWorldStep(tabId, 'write_editor', { text: '', mode: 'clear' });
          return cancelledResult();
        }

        // Ensure no open @mention popup intercepts the Send button click
        await execMainWorldStep(tabId, 'dismiss_mention_menu', {});
        await waitMs(110);

        let sendRes = null;
        for (let i = 0; i < 12; i++) {
          if (isCancelled()) {
            await execMainWorldStep(tabId, 'write_editor', { text: '', mode: 'clear' });
            return cancelledResult();
          }
          sendRes = await execMainWorldStep(tabId, 'click_send', { allowEnterFallback: i === 11 });
          if (sendRes && sendRes.clickedButton) break;
          if (sendRes && sendRes.ok && i === 11) break;
          await waitMs(100);
        }

        let confirmed = false;
        let finalUrl = preSendSnap.url || '';
        for (let step = 0; step < 18; step++) {
          await waitMs(140);
          const chk = await execMainWorldStep(tabId, 'check_submitted', {
            preUrl: preSendSnap.url || '',
            userTurnsBefore: preSendSnap.userTurns || 0,
            asstTurnsBefore: preSendSnap.asstTurns || 0,
            wroteNonEmpty: true
          });
          if (chk) finalUrl = chk.url || finalUrl;
          if (chk && chk.submitted) {
            confirmed = true;
            break;
          }
          if (step === 3) {
            // Self-heal 1: dismiss any residual @mention popup, fire a native Blink edit pulse, and click Send DOM again
            if (isCancelled()) {
              await execMainWorldStep(tabId, 'write_editor', { text: '', mode: 'clear' });
              return cancelledResult();
            }
            await execMainWorldStep(tabId, 'dismiss_mention_menu', { forceEscape: true });
            await execMainWorldStep(tabId, 'pulse_editor', {});
            await waitMs(70);
            const retryPulse = await execMainWorldStep(tabId, 'click_send', { allowEnterFallback: false });
            if (retryPulse && retryPulse.clickedButton) sendRes = retryPulse;
          } else if (step === 8 && useMention && !mentionSelected) {
            // Self-heal 2: in Gemini modes (such as Task mode) where @extension chips aren't selectable and
            // an unresolved leading @token blocks submission, rewrite clean promptText and click Send DOM.
            if (isCancelled()) {
              await execMainWorldStep(tabId, 'write_editor', { text: '', mode: 'clear' });
              return cancelledResult();
            }
            await execMainWorldStep(tabId, 'dismiss_mention_menu', { forceEscape: true });
            await execMainWorldStep(tabId, 'write_editor', {
              text: promptText,
              mode: 'replace',
              triggerMention: false
            });
            await waitMs(90);
            const retryPlain = await execMainWorldStep(tabId, 'click_send', { allowEnterFallback: false });
            if (retryPlain && retryPlain.clickedButton) sendRes = retryPlain;
          } else if (step === 13) {
            if (isCancelled()) {
              await execMainWorldStep(tabId, 'write_editor', { text: '', mode: 'clear' });
              return cancelledResult();
            }
            await execMainWorldStep(tabId, 'dismiss_mention_menu', { forceEscape: true });
            const retryFinal = await execMainWorldStep(tabId, 'click_send', {
              allowEnterFallback: true,
              alsoPressEnter: true
            });
            if (retryFinal && (retryFinal.clickedButton || (retryFinal.ok && (!sendRes || !sendRes.clickedButton)))) {
              sendRes = retryFinal;
            }
          }
        }

        if (!confirmed) {
          await execMainWorldStep(tabId, 'write_editor', { text: '', mode: 'clear' });
          const rawMethod = (sendRes && sendRes.method) || 'none';
          const methodTag = transientlyActivated && !rawMethod.startsWith('focus+') ? `focus+${rawMethod}` : rawMethod;
          return {
            accepted: false,
            error: `消息已写入但发送未生效（${trace.join(' · ')} · send=${methodTag}）`
          };
        }

        if (sendRes && sendRes.method) {
          const methodTag =
            transientlyActivated && !sendRes.method.startsWith('focus+')
              ? `focus+${sendRes.method}`
              : sendRes.method;
          trace.push(`发送=${methodTag}`);
        }
        return {
          accepted: true,
          handledByMainWorld: true,
          mentionChipSelected: mentionSelected,
          baselineTurnCount: preSendSnap.asstTurns || 0,
          conversationUrl: finalUrl,
          detectedMode: preSendSnap.currentMode || resolvedThreadMode || execSpec.mode || '',
          detectedModel: preSendSnap.currentModel || '',
          uiTrace: trace.join(' · ')
        };
      });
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
          default_mcp_app: settings.omniDefaultMcpApp || 'omni-mcp',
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

    function normalizeContinuationUrl(raw) {
      const s = String(raw || '').trim();
      if (!s) return '';
      try {
        const parsed = new URL(s);
        if (parsed.protocol !== 'https:' || parsed.hostname !== 'gemini.google.com') return '';
        if (!/^\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]+/i.test(parsed.pathname || '')) return '';
        return parsed.toString();
      } catch (_) {
        return '';
      }
    }

    function extractConvSlug(rawUrl) {
      const m = String(rawUrl || '').match(/\/app\/([a-zA-Z0-9_-]+)/i);
      return m && m[1] ? m[1] : '';
    }

    function createBackgroundGeminiTab(initialUrl) {
      return new Promise((resolve, reject) => {
        if (!api || !api.tabs || typeof api.tabs.create !== 'function') {
          reject(new Error('浏览器不支持自动新建标签页 API'));
          return;
        }
        const openUrl = normalizeContinuationUrl(initialUrl) || 'https://gemini.google.com/app';
        api.tabs.create({ url: openUrl, active: false }, (tab) => {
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
            wakeHiddenTaskTab(tabId);
            await injectScriptsIfNeeded(tabId);
          }
        }
        await waitMs(350);
      }
      throw new Error(`新建的 Gemini 标签页 (#${tabId}) 在 22 秒内未能加载就绪`);
    }

    function allocateAndDispatch(params) {
      // Serialize only slot/tab reservation. Page loading, mode selection, and prompt submission
      // happen concurrently in their own tabs, so one slow Gemini page cannot block every worker.
      const reservation = allocLock.then(() => reserveTaskTab(params));
      allocLock = reservation.then(() => undefined, () => undefined);
      return reservation.then((result) => {
        if (!result || result.accepted === false) return result;
        return dispatchReservedTask(result);
      });
    }

    async function reserveTaskTab(params) {
      const taskId = String((params && params.task_id) || '').trim();
      if (!taskId) {
        return { accepted: false, error: '缺少 task_id' };
      }
      if (taskToTab.has(taskId)) {
        return { accepted: false, error: `任务 ${taskId} 已经预留了浏览器标签页` };
      }

      const tabs = await collectLiveGeminiTabs();
      const maxParallel = Math.max(1, Number(settings.omniMaxParallelTabs) || 3);
      const assignedTabIds = new Set(taskToTab.values());
      const untrackedBusyCount = tabs.filter(
        (t) => (t.busy || Boolean(t.active_task_id)) && !assignedTabIds.has(t.tab_id)
      ).length;
      const busyCount = taskToTab.size + untrackedBusyCount;
      if (busyCount >= maxParallel) {
        return {
          accepted: false,
          error: `当前已有 ${busyCount} 个并行 Gemini 标签页在运行，已达扩展设定的并行上限 (${maxParallel})`
        };
      }

      const requestedTabId = Number(params.tab_id) || 0;
      const wantConvUrl = normalizeContinuationUrl(params.conversation_url);
      const wantSlug = extractConvSlug(wantConvUrl);
      const explicitModeRequested = Boolean(params && typeof params.mode === 'string' && params.mode.trim());
      const reusingStartedConversation = Boolean(
        wantConvUrl ||
          (requestedTabId > 0 &&
            tabs.some(
              (t) => t.tab_id === requestedTabId && t.conversation_id && t.conversation_id !== 'landing'
            ))
      );
      const effectiveFallbackMode = reusingStartedConversation && !explicitModeRequested ? '' : settings.omniDefaultMode;

      const execSpec =
        D && typeof D.parseDispatchExecutionSpec === 'function'
          ? D.parseDispatchExecutionSpec({
              mode: params.mode,
              model: params.model,
              thinking_level: params.thinking_level,
              fallbackMode: effectiveFallbackMode,
              fallbackModel: settings.omniDefaultModel,
              fallbackThinkingLevel: settings.omniDefaultThinkingLevel
            })
          : {
              mode: String(params.mode || '').trim().toLowerCase(),
              model: String(params.model || '').trim(),
              thinkingLevel: String(params.thinking_level || '').trim().toLowerCase()
            };

      let targetTabId = 0;
      let createdColdTab = false;
      const tabMatchesContinuation = (t) => {
        if (!t || !wantSlug) return false;
        const tabSlug = extractConvSlug(t.url) || String(t.conversation_id || '').replace(/^chat:/i, '');
        return tabSlug === wantSlug;
      };

      if (wantConvUrl) {
        // Multi-turn continuation: prefer the original tab if still on that conversation, else any open tab on that conversation,
        // else automatically re-open the exact conversation URL in the background!
        let contHit = null;
        if (requestedTabId > 0) {
          const byId = tabs.find((t) => t.tab_id === requestedTabId);
          if (byId && !reservedTabs.has(byId.tab_id) && !assignedTabIds.has(byId.tab_id) && (!wantSlug || tabMatchesContinuation(byId) || !extractConvSlug(byId.url))) {
            contHit = byId;
          }
        }
        if (!contHit && wantSlug) {
          contHit = tabs.find((t) => tabMatchesContinuation(t) && !reservedTabs.has(t.tab_id) && !assignedTabIds.has(t.tab_id)) || null;
        }
        if (contHit) {
          if (contHit.busy) {
            return { accepted: false, error: `续接的目标会话标签页 tab#${contHit.tab_id} 当前正忙` };
          }
          if (contHit.has_draft) {
            return { accepted: false, error: `续接的目标会话标签页 tab#${contHit.tab_id} 含有未发送用户草稿，拒绝覆盖` };
          }
          if (contHit.breaker_tripped) {
            return { accepted: false, error: `续接的目标会话标签页 tab#${contHit.tab_id} 已触发安全熔断` };
          }
          targetTabId = contHit.tab_id;
        } else {
          const reopened = await createBackgroundGeminiTab(wantConvUrl);
          targetTabId = reopened.id;
          createdColdTab = true;
        }
      } else if (requestedTabId > 0) {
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
        if (reservedTabs.has(hit.tab_id) || assignedTabIds.has(hit.tab_id)) {
          return { accepted: false, error: `指定的标签页 tab#${requestedTabId} 已分配给另一个待处理任务` };
        }
        targetTabId = hit.tab_id;
      } else {
        if (!params.new_tab) {
          // Prefer a fresh /app landing idle tab first; when Chat/Task mode switch is requested,
          // ONLY reuse a landing tab (existing /app/<id> conversations no longer display mode pills).
          const idleTabs = tabs.filter(
            (t) => !t.busy && !t.has_draft && !t.breaker_tripped && !reservedTabs.has(t.tab_id) && !assignedTabIds.has(t.tab_id)
          );
          const landing = idleTabs.find((t) => t.conversation_id === 'landing');
          if (landing) {
            targetTabId = landing.tab_id;
          } else if (idleTabs.length > 0 && !execSpec.mode) {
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
          createdColdTab = true;
        }
      }

      reservedTabs.add(targetTabId);
      taskToTab.set(taskId, targetTabId);
      startActiveTaskWatchdog();

      const expectFreshChat = Boolean(!wantConvUrl && createdColdTab);
      return { taskId, targetTabId, createdColdTab, expectFreshChat, params, execSpec };
    }

    async function dispatchReservedTask(reservation) {
      const { taskId, targetTabId, createdColdTab, expectFreshChat, params, execSpec } = reservation;
      const releaseReservation = () => {
        reservedTabs.delete(targetTabId);
        taskToTab.delete(taskId);
        cancelledPendingTasks.delete(taskId);
        if (taskToTab.size === 0) stopActiveTaskWatchdog();
      };

      try {
        if (cancelledPendingTasks.has(taskId)) {
          releaseReservation();
          return { accepted: false, error: '任务在浏览器标签页分配期间已取消' };
        }
        if (createdColdTab) {
          await waitForTabReady(targetTabId, NEW_TAB_READY_TIMEOUT_MS);
        }
        if (cancelledPendingTasks.has(taskId)) {
          releaseReservation();
          return { accepted: false, error: '任务在等待 Gemini 页面就绪期间已取消' };
        }

        // Stagger actual submissions while allowing each page to hydrate independently.
        const elapsedSinceLast = nowFn() - lastDispatchAt;
        if (lastDispatchAt > 0 && elapsedSinceLast < staggerMs) {
          await waitMs(staggerMs - elapsedSinceLast);
        }
        lastDispatchAt = nowFn();
        wakeHiddenTaskTab(targetTabId, true);

        const isReusingTab = Boolean(
          normalizeContinuationUrl(params && params.conversation_url) || (Number(params && params.tab_id) || 0) > 0
        );
        const dispatchPayload = Object.assign({}, params, {
          mcp_app:
            typeof params.mcp_app === 'string' && params.mcp_app.trim()
              ? params.mcp_app.trim().replace(/^@+/, '')
              : settings.omniDefaultMcpApp || '',
          default_mode:
            isReusingTab && !(typeof params.mode === 'string' && params.mode.trim())
              ? ''
              : settings.omniDefaultMode || '',
          default_model: settings.omniDefaultModel || '',
          default_thinking_level: settings.omniDefaultThinkingLevel || '',
          reusing_existing_tab: isReusingTab
        });

        const mwOutcome = await orchestrateMainWorldDispatch(
          targetTabId,
          dispatchPayload,
          execSpec,
          createdColdTab,
          expectFreshChat
        );
        if (mwOutcome && !mwOutcome.accepted) {
          releaseReservation();
          return { accepted: false, error: mwOutcome.error || '页面主世界提交失败' };
        }
        if (mwOutcome && mwOutcome.handledByMainWorld) {
          dispatchPayload.already_submitted_in_main_world = true;
          dispatchPayload.baseline_turn_count = mwOutcome.baselineTurnCount || 0;
          dispatchPayload.mention_chip_selected = Boolean(mwOutcome.mentionChipSelected);
          dispatchPayload.detected_mode = mwOutcome.detectedMode || '';
          dispatchPayload.detected_model = mwOutcome.detectedModel || '';
          dispatchPayload.ui_trace = mwOutcome.uiTrace || '';
        }

        const resp = await sendTabMessage(
          targetTabId,
          { type: 'GMAH_OMNI_DISPATCH', params: dispatchPayload },
          15000
        );
        if (!resp || !resp.accepted) {
          releaseReservation();
          return {
            accepted: false,
            error: (resp && resp.error) || `向标签页 tab#${targetTabId} 投递任务超时`
          };
        }
        reservedTabs.delete(targetTabId);
        if (cancelledPendingTasks.has(taskId)) {
          await sendTabMessage(targetTabId, { type: 'GMAH_OMNI_CANCEL', task_id: taskId }, 3500);
          taskToTab.delete(taskId);
          cancelledPendingTasks.delete(taskId);
          if (taskToTab.size === 0) stopActiveTaskWatchdog();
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
        releaseReservation();
        return { accepted: false, error: String((err && err.message) || err) };
      }
    }

    async function handleCancelTask(params) {
      const taskId = String((params && params.task_id) || '').trim();
      if (!taskId) return { cancelled: false, error: '缺少 task_id' };
      const tabId = taskToTab.get(taskId);
      if (typeof tabId === 'number') {
        cancelledPendingTasks.add(taskId);
        const resp = await sendTabMessage(tabId, { type: 'GMAH_OMNI_CANCEL', task_id: taskId }, 3500);
        if (resp && resp.cancelled) {
          taskToTab.delete(taskId);
          cancelledPendingTasks.delete(taskId);
          reservedTabs.delete(tabId);
          if (taskToTab.size === 0) stopActiveTaskWatchdog();
        }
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

    function removeChromeTab(tabId) {
      return new Promise((resolve) => {
        if (!api || !api.tabs || typeof api.tabs.remove !== 'function' || typeof tabId !== 'number') {
          resolve({ ok: false, error: 'tabs_remove_unavailable' });
          return;
        }
        try {
          api.tabs.remove(tabId, () => {
            const err = api.runtime && api.runtime.lastError;
            if (err) {
              resolve({ ok: false, error: err.message || 'remove_failed' });
            } else {
              resolve({ ok: true });
            }
          });
        } catch (err) {
          resolve({ ok: false, error: String((err && err.message) || err) });
        }
      });
    }

    async function handleCloseTabs(params) {
      const p = params && typeof params === 'object' ? params : {};
      const force = Boolean(p.force);
      const closeIdle = Boolean(p.close_idle);
      const requestedIds = [];
      const seenReq = new Set();
      if (Number(p.tab_id) > 0) {
        const id = Number(p.tab_id);
        seenReq.add(id);
        requestedIds.push(id);
      }
      if (Array.isArray(p.tab_ids)) {
        for (let i = 0; i < p.tab_ids.length; i++) {
          const id = Number(p.tab_ids[i]);
          if (Number.isFinite(id) && id > 0 && !seenReq.has(id)) {
            seenReq.add(id);
            requestedIds.push(id);
          }
        }
      }

      const liveTabs = await collectLiveGeminiTabs();
      const liveById = new Map();
      for (let i = 0; i < liveTabs.length; i++) {
        liveById.set(liveTabs[i].tab_id, liveTabs[i]);
      }

      const targets = [];
      const closed = [];
      const skipped = [];

      if (requestedIds.length > 0) {
        for (let i = 0; i < requestedIds.length; i++) {
          const id = requestedIds[i];
          const info = liveById.get(id);
          if (!info) {
            skipped.push({ tab_id: id, reason: 'not_found_or_not_gemini_tab' });
            continue;
          }
          targets.push(info);
        }
      } else if (closeIdle) {
        for (let i = 0; i < liveTabs.length; i++) {
          const t = liveTabs[i];
          // Protect fresh /app landing tabs, busy tabs, reserved tabs, and draft tabs when close_idle=true
          const isHistoricalChat = Boolean(extractConvSlug(t.url) || (t.conversation_id && t.conversation_id !== 'landing'));
          if (!isHistoricalChat) continue;
          if (!force && (t.busy || t.active_task_id || reservedTabs.has(t.tab_id) || t.has_draft)) continue;
          targets.push(t);
        }
      } else {
        return { closed: [], skipped: [], remaining_tabs: liveTabs.length, error: '请提供 tab_id / tab_ids 或设置 close_idle=true' };
      }

      for (let i = 0; i < targets.length; i++) {
        const info = targets[i];
        const tid = info.tab_id;
        const isBusy = Boolean(info.busy || info.active_task_id || reservedTabs.has(tid));
        if (!force && isBusy) {
          skipped.push({ tab_id: tid, reason: 'tab_busy' });
          continue;
        }
        if (!force && info.has_draft) {
          skipped.push({ tab_id: tid, reason: 'has_draft' });
          continue;
        }
        const remRes = await removeChromeTab(tid);
        if (remRes.ok) {
          closed.push(tid);
          tabCache.delete(tid);
          reservedTabs.delete(tid);
          rafPatchedAt.delete(tid);
          for (const [mappedTaskId, mappedTabId] of Array.from(taskToTab.entries())) {
            if (mappedTabId === tid) {
              taskToTab.delete(mappedTaskId);
              cancelledPendingTasks.delete(mappedTaskId);
              const closeAbortMsg = {
                type: 'task_update',
                task_id: mappedTaskId,
                state: 'cancelled',
                tab_id: tid,
                error: '执行该任务的 Gemini 浏览器标签页已被主控 Agent 关闭'
              };
              if (!sendWsJson(closeAbortMsg)) {
                pendingTaskUpdates.set(mappedTaskId, closeAbortMsg);
              }
            }
          }
          if (taskToTab.size === 0) stopActiveTaskWatchdog();
        } else {
          skipped.push({ tab_id: tid, reason: remRes.error || 'remove_failed' });
        }
      }

      if (closed.length > 0 && ws && ws.readyState === 1 && connState === 'connected') {
        sendWsJson({ type: 'tabs_sync', tabs: Array.from(tabCache.values()) });
      }
      return {
        closed,
        skipped,
        remaining_tabs: tabCache.size
      };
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
        if (method === 'close_tabs' || method === 'close_tab') {
          const result = await handleCloseTabs(params);
          sendWsJson({ type: 'response', id: reqId, result });
          return;
        }
        if (method === 'reload_extension') {
          sendWsJson({ type: 'response', id: reqId, result: { reloading: true, version: EXTENSION_VERSION } });
          timers.setTimeout(() => {
            if (api && api.runtime && typeof api.runtime.reload === 'function') {
              try { api.runtime.reload(); } catch (_) {}
            }
          }, 120);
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
            progress_text: String(st.progress_text || ''),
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
          cancelledPendingTasks.delete(msg.task_id);
          if (typeof tabId === 'number') {
            reservedTabs.delete(tabId);
            const cached = tabCache.get(tabId);
            if (cached) {
              cached.busy = false;
              cached.active_task_id = '';
              cached.progress_text = '';
              if (msg.detected_mode) cached.detected_mode = String(msg.detected_mode);
              if (msg.detected_model) cached.detected_model = String(msg.detected_model);
            }
          }
          if (taskToTab.size === 0) stopActiveTaskWatchdog();
        }
        const wireMsg = {
          type: 'task_update',
          task_id: msg.task_id,
          state: msg.state || 'running',
          tab_id: typeof tabId === 'number' ? tabId : (msg.tab_id || 0),
          conversation_id: msg.conversation_id || '',
          conversation_url: msg.conversation_url || '',
          detected_mode: msg.detected_mode || '',
          detected_model: msg.detected_model || '',
          progress_text: String(msg.progress_text || ''),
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
      rafPatchedAt.delete(tabId);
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
      allocateAndDispatch,
      handleCloseTabs
    };
  }

  const api = {
    createOmniBgBridge,
    mainWorldDispatchStep,
    buildWsEndpoint,
    isLoopbackUrl
  };

  root.GMAH_OMNI_BG = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
