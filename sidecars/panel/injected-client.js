/**
 * @fileoverview Colab Runner 注入至 Antigravity 主窗口的顶栏快捷按键与 Shadow DOM 控制台。
 *
 * 特性：
 * - 自动挂载到顶部工具栏 SlashDeck 按钮左侧（找不到工具栏时回退右上角悬浮药丸按钮）
 * - 美术风格全面对齐 SlashDeck（自适应宿主明暗主题 + #d97757 暖陶土橙强调色 + 胶囊页签与卡片）
 * - 支持一键复制引导脚本、智能粘贴连接、GPU 显存监控、训练预设、后台任务追尾日志、文件同步与快捷终端
 */
(() => {
  const GLOBAL_KEY = '__agColabRunnerRuntime';
  const CLEANUP_KEY = '__agColabRunnerCleanup';
  const BRIDGE_NAME = '__agColabRunnerBridge';

  if (typeof window[CLEANUP_KEY] === 'function') {
    try {
      window[CLEANUP_KEY]();
    } catch {}
  }

  const state = {
    connected: false,
    url: null,
    status: null,
    jobs: [],
    presets: [],
    bridgeError: null,
    open: false,
    activeTab: 'jobs',
    autoRefresh: true,
    logFollow: true,
    selectedJobId: null,
    logOffset: -1,
    currentBrowsePath: '/content',
    initializedTab: false,
    destroyed: false,
  };

  let toolbarBtnEl = null;
  let edgeBtnEl = null;
  let hoveredBtn = null;
  let pressedBtn = null;
  let tooltipEl = null;
  let tooltipAnchorBtn = null;
  let hostEl = null;
  let shadowRoot = null;
  let observer = null;
  let syncScheduled = false;
  let syncTimer = null;
  let statePollTimer = null;
  let logPollTimer = null;
  let toastTimer = null;
  let reqSeq = 1;
  const pendingReqs = new Map();
  const activeTimers = new Set();

  // ==================== 桥接通信 ====================

  function callBridge(action, payload = {}, timeoutMs = 60_000) {
    return new Promise((resolve, reject) => {
      const fn = window[BRIDGE_NAME];
      if (typeof fn !== 'function') {
        reject(new Error('Colab Runner 桥接尚未就绪'));
        return;
      }
      const reqId = `cr-${Date.now()}-${reqSeq++}`;
      const timer = setTimeout(() => {
        activeTimers.delete(timer);
        pendingReqs.delete(reqId);
        reject(new Error(`请求超时: ${action}`));
      }, timeoutMs);
      activeTimers.add(timer);
      pendingReqs.set(reqId, { resolve, reject, timer });
      try {
        fn(JSON.stringify({ reqId, action, payload }));
      } catch (err) {
        clearTimeout(timer);
        activeTimers.delete(timer);
        pendingReqs.delete(reqId);
        reject(err);
      }
    });
  }

  function resolveRequest(reqId, reply) {
    const entry = pendingReqs.get(reqId);
    if (!entry) return;
    pendingReqs.delete(reqId);
    clearTimeout(entry.timer);
    activeTimers.delete(entry.timer);
    if (reply && reply.ok === false) {
      entry.reject(new Error(reply.error || '操作失败'));
    } else {
      entry.resolve(reply || {});
    }
  }

  // ==================== 主题与工具 ====================

  function isColorDark(colorStr) {
    const m = String(colorStr || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (m) return (0.299 * +m[1] + 0.587 * +m[2] + 0.114 * +m[3]) / 255 < 0.5;
    if (colorStr.startsWith('#') && colorStr.length >= 7) {
      const r = parseInt(colorStr.slice(1, 3), 16);
      const g = parseInt(colorStr.slice(3, 5), 16);
      const b = parseInt(colorStr.slice(5, 7), 16);
      return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5;
    }
    return false;
  }

  function readHostTheme() {
    const root = document.documentElement;
    const cs = getComputedStyle(root);
    const bodyCs = document.body ? getComputedStyle(document.body) : cs;
    const palette = root.getAttribute('data-palette') || '';
    const scheme = (cs.colorScheme || '').toLowerCase();
    const bgRaw = cs.getPropertyValue('--background').trim() || bodyCs.backgroundColor || '#18181b';
    const fgRaw = cs.getPropertyValue('--foreground').trim() || bodyCs.color || '#f4f4f5';
    const isDark =
      palette.endsWith('-dark') ||
      root.classList.contains('dark') ||
      scheme.includes('dark') ||
      isColorDark(bgRaw);
    const accent =
      cs.getPropertyValue('--ag-cs-accent').trim() ||
      cs.getPropertyValue('--primary').trim() ||
      '#d97757';

    return {
      isDark,
      bg: isDark ? (palette === 'claude-dark' ? '#1f1e1c' : '#18191d') : palette === 'claude' ? '#faf9f5' : '#ffffff',
      card: isDark ? 'rgba(255, 255, 255, 0.045)' : 'rgba(15, 23, 42, 0.032)',
      cardHover: isDark ? 'rgba(255, 255, 255, 0.085)' : 'rgba(15, 23, 42, 0.065)',
      fg: fgRaw || (isDark ? '#eceef2' : '#181a1f'),
      muted: isDark ? '#969aa6' : '#646974',
      border: isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(15, 23, 42, 0.12)',
      inputBg: isDark ? '#121317' : '#ffffff',
      accent,
    };
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function clearChildren(node) {
    while (node && node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function copyToClipboard(text) {
    if (navigator.clipboard?.writeText) {
      return navigator.clipboard.writeText(text).then(() => true).catch(() => fallbackCopy(text));
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function parseConnectionFromText(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return null;
    const urlMatch = /https?:\/\/[^\s"'<>]+/i.exec(text);
    const tokenMatch =
      /(?:token|bearer)\s*[=:\s]\s*([a-zA-Z0-9._~+/-]{8,})/i.exec(text) ||
      /\b([a-f0-9]{24,})\b/i.exec(text);
    return {
      url: urlMatch ? urlMatch[0].replace(/[.,;)\]]+$/, '').replace(/\/+$/, '') : '',
      token: tokenMatch ? tokenMatch[1].trim() : '',
    };
  }

  // ==================== 顶栏按钮与 Tooltip ====================

  function findActiveToolbar() {
    const split = document.querySelector('[data-testid="aux-pane-split"]');
    const candidates = split
      ? Array.from(split.querySelectorAll('[data-testid="pane-titlebar-toolbar"]'))
      : Array.from(document.querySelectorAll('[data-testid="pane-titlebar-toolbar"]'));
    return (
      candidates.find(isVisible) ||
      Array.from(document.querySelectorAll('[data-testid="pane-titlebar-toolbar"]')).find(isVisible) ||
      null
    );
  }

  function createButtonSvg() {
    const dot = state.connected
      ? '<circle cx="19" cy="5" r="3" fill="#4ade80" stroke="none"/>'
      : '';
    return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5" stroke-opacity="0.48"/><path d="M13.5 7L9 13h3.8l-1.3 4L16 11h-3.8l1.3-4z"/>${dot}</svg>`;
  }

  function ensureTooltipEl() {
    if (tooltipEl && tooltipEl.isConnected) return tooltipEl;
    tooltipEl = document.createElement('div');
    tooltipEl.id = 'ag-colab-runner-tooltip';
    tooltipEl.className = 'notranslate';
    tooltipEl.setAttribute('data-ag-no-i18n', '1');
    tooltipEl.setAttribute('role', 'tooltip');
    tooltipEl.style.cssText = [
      'position:fixed',
      'top:-9999px',
      'left:-9999px',
      'z-index:2147483647',
      'padding:4px 8px',
      'border-radius:6px',
      'font-family:system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif',
      'font-size:11.5px',
      'font-weight:500',
      'line-height:1.35',
      'white-space:nowrap',
      'pointer-events:none',
      'opacity:0',
      'transform:translateY(-3px)',
      'transition:opacity 120ms ease,transform 120ms ease',
    ].join(';');
    if (document.body) document.body.appendChild(tooltipEl);
    return tooltipEl;
  }

  function getBtnTooltipText() {
    const statusLabel = state.connected ? '已连接' : state.bridgeError ? '隧道断开' : '未连接';
    return `Colab Runner · ${statusLabel} (Alt+G)`;
  }

  function showTooltip(btn) {
    if (state.destroyed || !btn || !btn.isConnected) return;
    const tip = ensureTooltipEl();
    if (!tip || !tip.isConnected) return;
    const theme = readHostTheme();
    tooltipAnchorBtn = btn;
    tip.textContent = getBtnTooltipText();
    tip.style.background = theme.isDark ? '#23242a' : '#ffffff';
    tip.style.color = theme.fg;
    tip.style.border = `1px solid ${theme.border}`;
    tip.style.boxShadow = theme.isDark
      ? '0 8px 24px rgba(0, 0, 0, 0.42)'
      : '0 8px 24px rgba(15, 23, 42, 0.14)';

    const btnRect = btn.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement.clientHeight || 800;

    let left = btnRect.left + btnRect.width / 2 - tipRect.width / 2;
    left = Math.max(8, Math.min(vw - tipRect.width - 8, left));
    let top = btnRect.bottom + 8;
    if (top + tipRect.height > vh - 8 && btnRect.top - tipRect.height - 8 >= 8) {
      top = btnRect.top - tipRect.height - 8;
    }

    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
    tip.style.opacity = '1';
    tip.style.transform = 'translateY(0)';
  }

  function hideTooltip() {
    tooltipAnchorBtn = null;
    if (!tooltipEl) return;
    tooltipEl.style.opacity = '0';
    tooltipEl.style.transform = 'translateY(-3px)';
  }

  function applyBorderButtonStyle(btn, isEdge) {
    const theme = readHostTheme();
    const isHovered = hoveredBtn === btn;
    const isPressed = pressedBtn === btn;
    const hoverWash = `var(--secondary, var(--ag-cs-hover-wash, ${
      theme.isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(6, 6, 6, 0.07)'
    }))`;

    if (isEdge) {
      const edgeHoverBg = `color-mix(in srgb, var(--foreground, ${theme.fg}) 8%, ${theme.bg})`;
      const edgeOpenBg = `color-mix(in srgb, ${theme.accent} 14%, ${theme.bg})`;
      btn.style.cssText = [
        'position:fixed',
        'top:54px',
        'right:96px',
        'z-index:2147483000',
        'height:30px',
        'padding:0 10px',
        'border-radius:999px',
        `border:1px solid ${state.open ? theme.accent : theme.border}`,
        `background:${state.open ? edgeOpenBg : isHovered ? edgeHoverBg : theme.bg}`,
        `color:var(--foreground, ${theme.fg})`,
        'display:inline-flex',
        'align-items:center',
        'gap:5px',
        'font-size:12px',
        'font-weight:600',
        'font-family:system-ui,-apple-system,"Segoe UI",sans-serif',
        'cursor:pointer',
        'box-shadow:0 4px 14px rgba(0,0,0,0.18)',
        `transform:${isPressed ? 'scale(0.95)' : 'none'}`,
        '-webkit-app-region:no-drag',
        'app-region:no-drag',
        'transition:background 120ms ease,color 120ms ease,transform 120ms ease,border-color 120ms ease',
      ].join(';');
    } else {
      const activeBg = `color-mix(in srgb, var(--ag-cs-accent, var(--primary, ${theme.accent})) 14%, transparent)`;
      const activeHoverBg = `color-mix(in srgb, var(--ag-cs-accent, var(--primary, ${theme.accent})) 20%, transparent)`;
      btn.style.cssText = [
        'width:28px',
        'height:28px',
        'padding:0',
        'margin-right:4px',
        'border:0',
        'border-radius:8px',
        `background:${state.open ? (isHovered ? activeHoverBg : activeBg) : isHovered ? hoverWash : 'transparent'}`,
        `color:var(--foreground, ${theme.fg})`,
        'display:inline-flex',
        'align-items:center',
        'justify-content:center',
        'flex-shrink:0',
        'cursor:pointer',
        `transform:${isPressed ? 'scale(0.95)' : 'none'}`,
        '-webkit-app-region:no-drag',
        'app-region:no-drag',
        'transition:background 120ms ease,transform 120ms ease,color 120ms ease',
      ].join(';');
    }
  }

  function attachButtonInteractions(btn, isEdge) {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      hideTooltip();
      setOpen(!state.open);
    });
    btn.addEventListener('mousedown', () => {
      pressedBtn = btn;
      applyBorderButtonStyle(btn, isEdge);
    });
    btn.addEventListener('mouseup', () => {
      if (pressedBtn === btn) {
        pressedBtn = null;
        applyBorderButtonStyle(btn, isEdge);
      }
    });
    btn.addEventListener('mouseenter', () => {
      hoveredBtn = btn;
      applyBorderButtonStyle(btn, isEdge);
      showTooltip(btn);
    });
    btn.addEventListener('mouseleave', () => {
      if (hoveredBtn === btn) hoveredBtn = null;
      if (pressedBtn === btn) pressedBtn = null;
      applyBorderButtonStyle(btn, isEdge);
      if (tooltipAnchorBtn === btn) hideTooltip();
    });
    btn.addEventListener('focusin', () => {
      hoveredBtn = btn;
      applyBorderButtonStyle(btn, isEdge);
      showTooltip(btn);
    });
    btn.addEventListener('focusout', () => {
      if (hoveredBtn === btn) hoveredBtn = null;
      if (pressedBtn === btn) pressedBtn = null;
      applyBorderButtonStyle(btn, isEdge);
      if (tooltipAnchorBtn === btn) hideTooltip();
    });
  }

  function syncBorderButton() {
    if (state.destroyed) return;
    const toolbar = findActiveToolbar();
    const tipText = getBtnTooltipText();

    if (toolbar) {
      if (hoveredBtn === edgeBtnEl) hoveredBtn = null;
      if (tooltipAnchorBtn === edgeBtnEl) hideTooltip();
      edgeBtnEl?.remove();
      if (!toolbarBtnEl) {
        toolbarBtnEl = document.createElement('button');
        toolbarBtnEl.type = 'button';
        toolbarBtnEl.className = 'ag-cr-toolbar-btn notranslate';
        toolbarBtnEl.setAttribute('data-ag-no-i18n', '1');
        toolbarBtnEl.setAttribute('data-testid', 'ag-colab-runner-btn');
        attachButtonInteractions(toolbarBtnEl, false);
      }
      toolbarBtnEl.innerHTML = createButtonSvg();
      toolbarBtnEl.removeAttribute('title');
      toolbarBtnEl.setAttribute('aria-label', tipText);
      applyBorderButtonStyle(toolbarBtnEl, false);

      const kids = Array.from(toolbar.children || []).filter((ch) => ch !== toolbarBtnEl);
      const slashDeckBtn = kids.find((ch) => ch.getAttribute?.('data-testid') === 'ag-slash-deck-btn');
      const refNode =
        slashDeckBtn ||
        kids.find(
          (ch) =>
            ch.classList?.contains('ag-cs-toolbar-pin-group') ||
            ch.classList?.contains('ag-cs-dock-toolbar-btn')
        ) ||
        kids.find((ch) => !ch.classList?.contains('wm-capsule-host')) ||
        null;

      if (refNode) {
        if (toolbarBtnEl.parentElement !== toolbar || toolbarBtnEl.nextElementSibling !== refNode) {
          toolbar.insertBefore(toolbarBtnEl, refNode);
        }
      } else if (toolbarBtnEl.parentElement !== toolbar) {
        toolbar.appendChild(toolbarBtnEl);
      }
    } else {
      if (hoveredBtn === toolbarBtnEl) hoveredBtn = null;
      if (tooltipAnchorBtn === toolbarBtnEl) hideTooltip();
      toolbarBtnEl?.remove();
      if (!edgeBtnEl) {
        edgeBtnEl = document.createElement('button');
        edgeBtnEl.type = 'button';
        edgeBtnEl.className = 'ag-cr-edge-btn notranslate';
        edgeBtnEl.setAttribute('data-ag-no-i18n', '1');
        edgeBtnEl.setAttribute('data-testid', 'ag-colab-runner-btn');
        attachButtonInteractions(edgeBtnEl, true);
      }
      edgeBtnEl.innerHTML = `${createButtonSvg()}<span>Colab</span>`;
      edgeBtnEl.removeAttribute('title');
      edgeBtnEl.setAttribute('aria-label', tipText);
      applyBorderButtonStyle(edgeBtnEl, true);
      if (edgeBtnEl.parentElement !== document.body && document.body) {
        document.body.appendChild(edgeBtnEl);
      }
    }

    if (tooltipAnchorBtn && hoveredBtn === tooltipAnchorBtn && tooltipAnchorBtn.isConnected) {
      showTooltip(tooltipAnchorBtn);
    }
  }

  // ==================== Shadow DOM 浮动控制台 ====================

  function syncThemeVars() {
    if (!hostEl) return;
    const theme = readHostTheme();
    hostEl.style.setProperty('--sd-bg', theme.bg);
    hostEl.style.setProperty('--sd-fg', theme.fg);
    hostEl.style.setProperty('--sd-muted', theme.muted);
    hostEl.style.setProperty('--sd-card', theme.card);
    hostEl.style.setProperty('--sd-card-hover', theme.cardHover);
    hostEl.style.setProperty('--sd-border', theme.border);
    hostEl.style.setProperty('--sd-input-bg', theme.inputBg);
    hostEl.style.setProperty('--sd-accent', theme.accent);
    hostEl.style.setProperty('color-scheme', theme.isDark ? 'dark' : 'light');
  }

  function showToast(msg, isError = false) {
    if (!shadowRoot) return;
    const toast = shadowRoot.getElementById('cr-toast');
    if (!toast) return;
    toast.textContent = msg;
    toast.style.background = isError ? '#991b1b' : '#18181b';
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('show');
    }, 3200);
  }

  function ensureOverlayRoot() {
    if (hostEl && hostEl.isConnected && shadowRoot) return;
    hostEl = document.createElement('div');
    hostEl.id = 'ag-colab-runner-host';
    hostEl.className = 'notranslate';
    hostEl.setAttribute('data-ag-no-i18n', '1');
    hostEl.style.cssText = 'position:fixed;inset:0;z-index:2147483505;pointer-events:none;display:none;';
    shadowRoot = hostEl.attachShadow({ mode: 'open' });

    shadowRoot.innerHTML = `
      <style>
        :host { all: initial; font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; font-size: 12.5px; }
        * { box-sizing: border-box; }
        .hidden { display: none !important; }
        .backdrop { position: fixed; inset: 0; pointer-events: auto; background: rgba(0, 0, 0, 0.22); }
        .panel {
          position: fixed; top: 48px; right: 16px;
          width: min(690px, calc(100vw - 28px)); max-height: min(82vh, 760px);
          display: flex; flex-direction: column; border-radius: 14px;
          border: 1px solid var(--sd-border); background: var(--sd-bg); color: var(--sd-fg);
          box-shadow: 0 18px 48px rgba(0, 0, 0, 0.34); pointer-events: auto; overflow: hidden;
        }
        .header { padding: 12px 14px 10px; border-bottom: 1px solid var(--sd-border); display: flex; flex-direction: column; gap: 8px; }
        .title-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
        .title-left { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 14px; }
        .badge-pill {
          font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px;
          background: color-mix(in srgb, var(--sd-accent) 16%, transparent); color: var(--sd-accent);
        }
        .badge-pill.ok { background: color-mix(in srgb, #22c55e 16%, transparent); color: #22c55e; }
        .badge-pill.err { background: color-mix(in srgb, #ef4444 16%, transparent); color: #ef4444; }
        .header-actions { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
        .icon-btn {
          height: 25px; padding: 0 8px; border-radius: 7px; border: 1px solid var(--sd-border);
          background: var(--sd-card); color: var(--sd-fg); font-size: 11px; cursor: pointer;
          display: inline-flex; align-items: center; gap: 4px; outline: none; font-family: inherit;
        }
        .icon-btn:hover { background: var(--sd-card-hover); }
        .icon-btn.active { border-color: var(--sd-accent); color: var(--sd-accent); }
        .env-strip {
          display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
          padding: 6px 9px; border-radius: 9px; border: 1px solid var(--sd-border); background: var(--sd-card);
          font-size: 11.5px;
        }
        .vram-wrap { display: inline-flex; align-items: center; gap: 6px; min-width: 150px; }
        .vram-bar { width: 72px; height: 6px; border-radius: 999px; background: color-mix(in srgb, var(--sd-fg) 12%, transparent); overflow: hidden; }
        .vram-fill { height: 100%; background: var(--sd-accent); border-radius: 999px; }
        .chip { font-size: 10.5px; padding: 1px 6px; border-radius: 5px; border: 1px solid var(--sd-border); color: var(--sd-muted); }
        .tabs { display: flex; flex-wrap: wrap; gap: 5px; }
        .tab {
          padding: 4px 10px; border-radius: 999px; border: 1px solid var(--sd-border);
          background: transparent; color: var(--sd-muted); font-size: 11.5px; cursor: pointer; font-family: inherit;
        }
        .tab:hover { color: var(--sd-fg); background: var(--sd-card); }
        .tab.active {
          background: color-mix(in srgb, var(--sd-accent) 16%, transparent);
          border-color: color-mix(in srgb, var(--sd-accent) 45%, transparent);
          color: var(--sd-accent); font-weight: 600;
        }
        .body {
          flex: 1; overflow-y: auto; padding: 10px 12px; display: flex; flex-direction: column; gap: 9px;
          scrollbar-width: thin; scrollbar-color: rgba(130, 138, 152, 0.55) transparent;
        }
        .tab-panel { display: none; flex-direction: column; gap: 9px; }
        .tab-panel.active { display: flex; }
        .card {
          border: 1px solid var(--sd-border); border-radius: 10px; padding: 10px 12px;
          background: var(--sd-card); display: flex; flex-direction: column; gap: 7px;
        }
        .card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
        .card-title { font-weight: 600; font-size: 12.5px; color: var(--sd-fg); }
        .muted { font-size: 11.5px; color: var(--sd-muted); }
        .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 7px; }
        .field { display: flex; flex-direction: column; gap: 3px; }
        .field label { font-size: 11px; color: var(--sd-muted); }
        .input-box, .select-box, .textarea-box {
          width: 100%; padding: 6px 9px; border-radius: 8px;
          border: 1px solid var(--sd-border); background: var(--sd-input-bg); color: var(--sd-fg);
          font-size: 12px; font-family: inherit; outline: none;
        }
        .textarea-box { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; resize: vertical; }
        .input-box:focus, .select-box:focus, .textarea-box:focus { border-color: var(--sd-accent); }
        .btn-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
        .act-btn {
          height: 26px; padding: 0 10px; border-radius: 7px; border: 1px solid var(--sd-border);
          background: var(--sd-bg); color: var(--sd-fg); font-size: 11.5px; font-weight: 500;
          cursor: pointer; font-family: inherit; white-space: nowrap;
        }
        .act-btn:hover { border-color: var(--sd-accent); color: var(--sd-accent); }
        .act-btn:disabled { opacity: 0.55; cursor: not-allowed; }
        .act-btn.primary { background: var(--sd-accent); border-color: var(--sd-accent); color: #fff; }
        .act-btn.primary:hover { filter: brightness(1.08); color: #fff; }
        .act-btn.danger { border-color: rgba(239, 68, 68, 0.5); color: #ef4444; }
        .act-btn.sm { height: 22px; padding: 0 8px; font-size: 11px; }
        .stack { display: flex; flex-direction: column; gap: 6px; }
        .sub-card {
          border: 1px solid var(--sd-border); border-radius: 8px; padding: 8px 10px;
          background: var(--sd-bg); display: flex; flex-direction: column; gap: 5px;
        }
        .sub-card:hover { background: var(--sd-card-hover); border-color: color-mix(in srgb, var(--sd-accent) 45%, var(--sd-border)); }
        .sub-card.selected { border-color: var(--sd-accent); }
        .mono-line {
          font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          font-size: 11px; color: var(--sd-muted); word-break: break-all; white-space: pre-wrap;
        }
        .terminal {
          margin: 0; padding: 9px 10px; border-radius: 8px; border: 1px solid rgba(255, 255, 255, 0.1);
          background: #111216; color: #e2e8f0;
          font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          font-size: 11.5px; line-height: 1.45; min-height: 140px; max-height: 240px;
          overflow: auto; white-space: pre-wrap; word-break: break-word;
          scrollbar-width: thin; scrollbar-color: #4b5563 #111216;
        }
        .path-bar { display: flex; gap: 6px; align-items: center; }
        .file-list { display: flex; flex-direction: column; gap: 4px; max-height: 220px; overflow-y: auto; }
        .file-row {
          display: flex; align-items: center; justify-content: space-between; gap: 8px;
          padding: 5px 8px; border-radius: 7px; border: 1px solid var(--sd-border);
          background: var(--sd-bg); color: var(--sd-fg); font-size: 11.5px; cursor: pointer; font-family: inherit;
        }
        .file-row:hover { border-color: var(--sd-accent); background: var(--sd-card-hover); }
        .alert-err {
          padding: 7px 10px; border-radius: 8px; border: 1px solid rgba(239, 68, 68, 0.55);
          background: rgba(239, 68, 68, 0.08); color: #ef4444; font-size: 11.5px; word-break: break-word;
        }
        .footer {
          padding: 7px 14px; border-top: 1px solid var(--sd-border);
          font-size: 11px; color: var(--sd-muted); display: flex; justify-content: space-between; align-items: center; gap: 8px;
        }
        .toast {
          position: fixed; bottom: 18px; right: 18px; padding: 7px 12px; border-radius: 8px;
          background: #18181b; color: #fff; font-size: 12px; font-weight: 600;
          opacity: 0; pointer-events: none; transition: opacity 140ms ease; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
        }
        .toast.show { opacity: 1; }
      </style>

      <div class="backdrop" id="cr-backdrop"></div>
      <div class="panel" role="dialog" aria-label="Colab Runner">
        <div class="header">
          <div class="title-row">
            <div class="title-left">
              <span>Colab Runner</span>
              <span class="badge-pill" id="cr-status-badge">未连接</span>
            </div>
            <div class="header-actions">
              <button type="button" class="icon-btn active" id="cr-auto-btn">自动刷新: 开</button>
              <button type="button" class="icon-btn" id="cr-refresh-btn">刷新</button>
              <button type="button" class="icon-btn" id="cr-close-btn">关闭</button>
            </div>
          </div>

          <div class="env-strip hidden" id="cr-env-strip"></div>

          <div class="tabs" id="cr-tabs">
            <button type="button" class="tab active" data-tab="jobs">训练任务</button>
            <button type="button" class="tab" data-tab="files">文件同步</button>
            <button type="button" class="tab" data-tab="exec">快捷终端</button>
            <button type="button" class="tab" data-tab="connect">连接设置</button>
          </div>
        </div>

        <div class="body">
          <!-- Tab 1: 训练任务 -->
          <div class="tab-panel active" id="panel-jobs">
            <form class="card" id="cr-job-form">
              <div class="card-head">
                <span class="card-title">启动后台训练</span>
                <span class="muted">自动注入 PYTHONUNBUFFERED=1</span>
              </div>
              <div class="grid-2">
                <div class="field">
                  <label>任务名称</label>
                  <input class="input-box" id="cr-job-name" type="text" placeholder="例如 sft-qwen" required />
                </div>
                <div class="field">
                  <label>远端工作目录</label>
                  <input class="input-box" id="cr-job-cwd" type="text" value="/content" placeholder="/content" />
                </div>
              </div>
              <div class="field">
                <label>训练命令</label>
                <textarea class="textarea-box" id="cr-job-cmd" rows="2" placeholder="python train.py --epochs 3" required></textarea>
              </div>
              <div class="grid-2">
                <div class="field">
                  <label>可选：启动前同步本地路径</label>
                  <input class="input-box" id="cr-sync-local" type="text" placeholder="例如 D:\\projects\\my-train" />
                </div>
                <div class="field">
                  <label>远端目标路径（留空同工作目录）</label>
                  <input class="input-box" id="cr-sync-remote" type="text" placeholder="/content/my-train" />
                </div>
              </div>
              <div class="grid-2">
                <div class="field">
                  <label>可选：Google Drive 数据集（自动注入 $DATASET_DIR）</label>
                  <input class="input-box" id="cr-ds-drive" type="text" placeholder="/content/drive/MyDrive/datasets/data.zip" />
                </div>
                <div class="field">
                  <label>数据集准备方式</label>
                  <select class="select-box" id="cr-ds-mode">
                    <option value="env_only">直接读取 Drive ($DATASET_DIR)</option>
                    <option value="symlink">软链到 /content/data</option>
                    <option value="copy">拷贝到 Colab SSD 加速</option>
                    <option value="extract">解压压缩包到 Colab SSD</option>
                  </select>
                </div>
              </div>
              <div class="field">
                <label>数据集本地目标路径（留空则自动放到 /content/data/&lt;名称&gt;）</label>
                <input class="input-box" id="cr-ds-local" type="text" placeholder="/content/data/my_dataset" />
              </div>
              <div class="btn-row">
                <button type="submit" class="act-btn primary" id="cr-start-job-btn">立即启动训练</button>
                <button type="button" class="act-btn" id="cr-save-preset-btn">存为预设</button>
              </div>
            </form>

            <div class="card">
              <div class="card-head">
                <span class="card-title">常用训练预设</span>
                <span class="muted" id="cr-preset-count">0 个</span>
              </div>
              <div class="stack" id="cr-presets-list"></div>
            </div>

            <div class="card">
              <div class="card-head">
                <span class="card-title">远端任务列表</span>
                <span class="muted" id="cr-jobs-count">0 个</span>
              </div>
              <div class="stack" id="cr-jobs-list"></div>
            </div>

            <div class="card">
              <div class="card-head">
                <div>
                  <span class="card-title">实时训练日志</span>
                  <span class="muted" id="cr-log-title">尚未选择任务</span>
                </div>
                <div class="btn-row">
                  <button type="button" class="act-btn sm" id="cr-follow-btn">追尾: 开</button>
                  <button type="button" class="act-btn sm" id="cr-log-refresh-btn">刷新日志</button>
                  <button type="button" class="act-btn sm" id="cr-log-copy-btn">复制</button>
                </div>
              </div>
              <pre class="terminal" id="cr-log-output">选择上方任务后，这里将实时显示训练输出...</pre>
            </div>
          </div>

          <!-- Tab 2: 文件同步 -->
          <div class="tab-panel" id="panel-files">
            <div class="card">
              <div class="card-head">
                <span class="card-title">Google Drive 数据集扫描与准备</span>
                <button type="button" class="act-btn primary sm" id="cr-drive-scan-btn">扫描 Drive 数据集</button>
              </div>
              <div class="path-bar">
                <input class="input-box" id="cr-drive-root" type="text" value="/content/drive/MyDrive" />
              </div>
              <div class="file-list" id="cr-drive-list"></div>
            </div>

            <form class="card" id="cr-upload-form">
              <span class="card-title">上传本地文件 / 目录到 Colab</span>
              <div class="grid-2">
                <div class="field">
                  <label>本地路径</label>
                  <input class="input-box" id="cr-up-local" type="text" placeholder="D:\\projects\\train" required />
                </div>
                <div class="field">
                  <label>Colab 目标路径</label>
                  <input class="input-box" id="cr-up-remote" type="text" value="/content/project" required />
                </div>
              </div>
              <div class="field">
                <label>额外排除模式（逗号分隔，默认已排除 .git / __pycache__ / .venv）</label>
                <input class="input-box" id="cr-up-exclude" type="text" placeholder="*.pt, data/raw" />
              </div>
              <div class="btn-row">
                <button type="submit" class="act-btn primary" id="cr-upload-btn">开始上传</button>
              </div>
            </form>

            <form class="card" id="cr-download-form">
              <span class="card-title">从 Colab 下载产物到本地</span>
              <div class="grid-2">
                <div class="field">
                  <label>Colab 源路径</label>
                  <input class="input-box" id="cr-dl-remote" type="text" placeholder="/content/output/metrics.json" required />
                </div>
                <div class="field">
                  <label>本地保存路径</label>
                  <input class="input-box" id="cr-dl-local" type="text" placeholder="D:\\downloads\\metrics.json" required />
                </div>
              </div>
              <div class="btn-row">
                <button type="submit" class="act-btn" id="cr-download-btn">下载到本地</button>
              </div>
            </form>

            <div class="card">
              <div class="card-head">
                <span class="card-title">远端文件浏览</span>
                <div class="btn-row">
                  <button type="button" class="act-btn sm quick-dir" data-path="/content">/content</button>
                  <button type="button" class="act-btn sm quick-dir" data-path="/content/drive/MyDrive">Drive</button>
                </div>
              </div>
              <div class="path-bar">
                <button type="button" class="act-btn sm" id="cr-dir-parent">上级</button>
                <input class="input-box" id="cr-dir-input" type="text" value="/content" />
                <button type="button" class="act-btn sm" id="cr-dir-go">进入</button>
              </div>
              <div class="file-list" id="cr-files-list"></div>
            </div>
          </div>

          <!-- Tab 3: 快捷终端 -->
          <div class="tab-panel" id="panel-exec">
            <form class="card" id="cr-exec-form">
              <div class="card-head">
                <span class="card-title">执行单次 Shell 命令</span>
                <div class="btn-row">
                  <button type="button" class="act-btn sm cmd-chip" data-cmd="nvidia-smi">nvidia-smi</button>
                  <button type="button" class="act-btn sm cmd-chip" data-cmd="df -h">df -h</button>
                  <button type="button" class="act-btn sm cmd-chip" data-cmd="git status">git status</button>
                  <button type="button" class="act-btn sm cmd-chip" data-cmd="pip list">pip list</button>
                </div>
              </div>
              <div class="field">
                <label>工作目录</label>
                <input class="input-box" id="cr-exec-cwd" type="text" value="/content" />
              </div>
              <div class="field">
                <label>命令（长训练请使用「训练任务」页签）</label>
                <textarea class="textarea-box" id="cr-exec-cmd" rows="2" placeholder='python -c "import torch; print(torch.cuda.is_available())"' required></textarea>
              </div>
              <div class="btn-row">
                <button type="submit" class="act-btn primary" id="cr-exec-run-btn">执行命令</button>
              </div>
            </form>
            <div class="card">
              <div class="card-head">
                <span class="card-title">命令输出</span>
                <span class="muted" id="cr-exec-meta">等待执行</span>
              </div>
              <pre class="terminal" id="cr-exec-output">执行结果将显示在这里...</pre>
            </div>
          </div>

          <!-- Tab 4: 连接设置 -->
          <div class="tab-panel" id="panel-connect">
            <div class="card">
              <div class="card-head">
                <span class="card-title">连接配置与引导脚本</span>
                <button type="button" class="act-btn primary sm" id="cr-copy-bootstrap-btn">一键复制引导脚本</button>
              </div>
              <div class="alert-err hidden" id="cr-bridge-err"></div>
              <div class="muted">在 Colab GPU 单元格粘贴运行引导脚本，然后把输出的整行连接信息贴入下方即可：</div>
              <div class="hidden" id="cr-manual-script-box">
                <textarea class="textarea-box" id="cr-bootstrap-ta" rows="5" readonly></textarea>
              </div>
              <div class="field">
                <label>智能粘贴（如：连接 Colab：URL=https://xxx.trycloudflare.com Token=...）</label>
                <input class="input-box" id="cr-smart-paste" type="text" placeholder="粘贴 Colab 输出整行自动解析" />
              </div>
              <div class="grid-2">
                <div class="field">
                  <label>隧道地址 (URL)</label>
                  <input class="input-box" id="cr-url-input" type="url" placeholder="https://xxxx.trycloudflare.com" />
                </div>
                <div class="field">
                  <label>鉴权密钥 (Token)</label>
                  <input class="input-box" id="cr-token-input" type="password" placeholder="粘贴 Token" />
                </div>
              </div>
              <div class="btn-row">
                <button type="button" class="act-btn primary" id="cr-connect-btn">连接 Colab</button>
                <button type="button" class="act-btn danger hidden" id="cr-disconnect-btn">断开连接</button>
              </div>
            </div>
          </div>
        </div>

        <div class="footer">
          <span id="cr-footer-status">未连接 Colab</span>
          <span>Alt + G</span>
        </div>
      </div>
      <div class="toast" id="cr-toast"></div>
    `;

    document.body.appendChild(hostEl);
    bindShadowEvents();
    syncThemeVars();
  }

  function bindShadowEvents() {
    const $ = (id) => shadowRoot.getElementById(id);

    $('cr-backdrop').addEventListener('click', () => setOpen(false));
    $('cr-close-btn').addEventListener('click', () => setOpen(false));

    $('cr-auto-btn').addEventListener('click', () => {
      state.autoRefresh = !state.autoRefresh;
      $('cr-auto-btn').textContent = `自动刷新: ${state.autoRefresh ? '开' : '关'}`;
      $('cr-auto-btn').classList.toggle('active', state.autoRefresh);
    });

    $('cr-refresh-btn').addEventListener('click', () => {
      void refreshFromHost(true);
    });

    shadowRoot.querySelectorAll('.tab').forEach((tabBtn) => {
      tabBtn.addEventListener('click', () => {
        switchTab(tabBtn.dataset.tab);
      });
    });

    // 连接设置
    $('cr-copy-bootstrap-btn').addEventListener('click', async () => {
      try {
        const res = await callBridge('getBootstrap');
        const script = res.script || '';
        const copied = await copyToClipboard(script);
        if (copied) {
          showToast('引导脚本已复制到剪贴板');
        } else {
          $('cr-bootstrap-ta').value = script;
          $('cr-manual-script-box').classList.remove('hidden');
          $('cr-bootstrap-ta').select();
          showToast('请手动复制文本框中的引导脚本');
        }
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('cr-smart-paste').addEventListener('input', () => {
      const parsed = parseConnectionFromText($('cr-smart-paste').value);
      if (parsed?.url) $('cr-url-input').value = parsed.url;
      if (parsed?.token) $('cr-token-input').value = parsed.token;
    });

    $('cr-connect-btn').addEventListener('click', async () => {
      const btn = $('cr-connect-btn');
      btn.disabled = true;
      try {
        await callBridge('connect', {
          url: $('cr-url-input').value.trim(),
          token: $('cr-token-input').value.trim(),
          rawText: $('cr-smart-paste').value.trim(),
        });
        showToast('Colab 连接成功！');
        await refreshFromHost(false);
        switchTab('jobs');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    $('cr-disconnect-btn').addEventListener('click', async () => {
      try {
        await callBridge('disconnect', {});
        state.selectedJobId = null;
        state.logOffset = -1;
        $('cr-token-input').value = '';
        $('cr-smart-paste').value = '';
        showToast('已断开本地连接');
        await refreshFromHost(false);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    // 训练表单与预设
    $('cr-job-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = $('cr-start-job-btn');
      btn.disabled = true;
      try {
        const res = await callBridge('startJob', {
          name: $('cr-job-name').value.trim(),
          cwd: $('cr-job-cwd').value.trim() || '/content',
          command: $('cr-job-cmd').value.trim(),
          sync_local_path: $('cr-sync-local').value.trim(),
          sync_remote_path: $('cr-sync-remote').value.trim(),
          dataset_drive_path: $('cr-ds-drive').value.trim(),
          dataset_mode: $('cr-ds-mode').value,
          dataset_local_path: $('cr-ds-local').value.trim(),
        }, 300_000);
        const dsTip = res.datasetResult?.resolved_path ? `（$DATASET_DIR=${res.datasetResult.resolved_path}）` : '';
        showToast(`已启动训练任务「${res.job.name}」${dsTip}`);
        await refreshFromHost(false);
        await selectJobForLogs(res.job.job_id, res.job.name);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    $('cr-save-preset-btn').addEventListener('click', async () => {
      try {
        const res = await callBridge('savePreset', {
          name: $('cr-job-name').value.trim(),
          cwd: $('cr-job-cwd').value.trim() || '/content',
          command: $('cr-job-cmd').value.trim(),
          local_sync_path: $('cr-sync-local').value.trim(),
          remote_sync_path: $('cr-sync-remote').value.trim(),
          dataset_drive_path: $('cr-ds-drive').value.trim(),
          dataset_mode: $('cr-ds-mode').value,
          dataset_local_path: $('cr-ds-local').value.trim(),
        });
        state.presets = res.presets || [];
        renderPresets();
        showToast(`已保存预设「${res.preset.name}」`);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('cr-drive-scan-btn').addEventListener('click', async () => {
      if (!state.connected) {
        showToast('请先连接 Colab', true);
        return;
      }
      const btn = $('cr-drive-scan-btn');
      const listEl = $('cr-drive-list');
      btn.disabled = true;
      clearChildren(listEl);
      try {
        const res = await callBridge('scanDriveDatasets', {
          root: $('cr-drive-root').value.trim() || '/content/drive/MyDrive',
        }, 45_000);
        if (!res.mounted) {
          const tip = document.createElement('div');
          tip.className = 'muted';
          tip.textContent = res.message || 'Google Drive 尚未挂载或目录不存在';
          listEl.appendChild(tip);
          return;
        }
        const items = Array.isArray(res.items) ? res.items : [];
        if (items.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'muted';
          empty.textContent = `在 ${res.root} 下未扫描到常见数据集文件或目录`;
          listEl.appendChild(empty);
          return;
        }
        for (const item of items) {
          const card = document.createElement('div');
          card.className = 'sub-card';
          const head = document.createElement('div');
          head.className = 'card-head';
          const title = document.createElement('span');
          title.className = 'card-title';
          const kindLabel = item.kind === 'archive' ? '[压缩包]' : item.kind === 'dir' ? '[目录]' : '[数据]';
          const sizeInfo = item.kind === 'dir' ? `${item.child_count ?? 0} 项` : formatBytes(item.size_bytes);
          title.textContent = `${kindLabel} ${item.name} (${sizeInfo})`;

          const btns = document.createElement('div');
          btns.className = 'btn-row';
          const useBtn = document.createElement('button');
          useBtn.type = 'button';
          useBtn.className = 'act-btn primary sm';
          useBtn.textContent = '设为训练数据集';
          useBtn.addEventListener('click', () => {
            $('cr-ds-drive').value = item.path;
            $('cr-ds-mode').value = item.kind === 'archive' ? 'extract' : 'env_only';
            switchTab('jobs');
            showToast(`已绑定数据集 ${item.name}`);
          });
          const prepBtn = document.createElement('button');
          prepBtn.type = 'button';
          prepBtn.className = 'act-btn sm';
          prepBtn.textContent = item.kind === 'archive' ? '解压到本地' : '软链到本地';
          prepBtn.addEventListener('click', async () => {
            prepBtn.disabled = true;
            try {
              const mode = item.kind === 'archive' ? 'extract' : 'symlink';
              const prep = await callBridge('prepareDriveDataset', { drive_path: item.path, mode }, 300_000);
              showToast(prep.detail || `已准备到 ${prep.resolved_path}`);
            } catch (err) {
              showToast(err.message, true);
            } finally {
              prepBtn.disabled = false;
            }
          });
          btns.append(useBtn, prepBtn);
          head.append(title, btns);
          const line = document.createElement('div');
          line.className = 'mono-line';
          line.textContent = item.path;
          card.append(head, line);
          listEl.appendChild(card);
        }
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    $('cr-follow-btn').addEventListener('click', () => {
      state.logFollow = !state.logFollow;
      $('cr-follow-btn').textContent = `追尾: ${state.logFollow ? '开' : '关'}`;
    });

    $('cr-log-refresh-btn').addEventListener('click', () => {
      void fetchSelectedLogs(false);
    });

    $('cr-log-copy-btn').addEventListener('click', async () => {
      const ok = await copyToClipboard($('cr-log-output').textContent || '');
      showToast(ok ? '日志已复制' : '复制失败', !ok);
    });

    // 文件同步
    $('cr-upload-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = $('cr-upload-btn');
      btn.disabled = true;
      try {
        const exRaw = $('cr-up-exclude').value.trim();
        const exclude = exRaw ? exRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
        const res = await callBridge('upload', {
          local_path: $('cr-up-local').value.trim(),
          remote_path: $('cr-up-remote').value.trim(),
          exclude,
        }, 240_000);
        showToast(
          res.is_tar_gz
            ? `上传完成：解压 ${res.extracted_files} 个文件`
            : `上传完成：${formatBytes(res.bytes_written)}`
        );
        void browseRemoteDir(state.currentBrowsePath);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    $('cr-download-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = $('cr-download-btn');
      btn.disabled = true;
      try {
        const res = await callBridge('download', {
          remote_path: $('cr-dl-remote').value.trim(),
          local_path: $('cr-dl-local').value.trim(),
        }, 180_000);
        showToast(`下载完成：${res.local_path}`);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    $('cr-dir-go').addEventListener('click', () => {
      void browseRemoteDir($('cr-dir-input').value);
    });

    $('cr-dir-parent').addEventListener('click', () => {
      const cur = (state.currentBrowsePath || '/content').replace(/\/+$/, '');
      const parent = cur.includes('/') ? cur.slice(0, cur.lastIndexOf('/')) || '/' : '/';
      void browseRemoteDir(parent);
    });

    shadowRoot.querySelectorAll('.quick-dir').forEach((b) => {
      b.addEventListener('click', () => void browseRemoteDir(b.dataset.path));
    });

    // 快捷终端
    shadowRoot.querySelectorAll('.cmd-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        $('cr-exec-cmd').value = chip.dataset.cmd || '';
      });
    });

    $('cr-exec-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = $('cr-exec-run-btn');
      btn.disabled = true;
      $('cr-exec-meta').textContent = '执行中...';
      try {
        const res = await callBridge('exec', {
          command: $('cr-exec-cmd').value.trim(),
          cwd: $('cr-exec-cwd').value.trim() || '/content',
        }, 180_000);
        $('cr-exec-meta').textContent = `exit=${res.exit_code} · ${res.duration_sec}s`;
        const parts = [];
        if (res.stdout) parts.push(res.stdout);
        if (res.stderr) parts.push(`[stderr]\n${res.stderr}`);
        $('cr-exec-output').textContent = parts.join('\n') || '(无输出)';
      } catch (err) {
        $('cr-exec-meta').textContent = '执行失败';
        $('cr-exec-output').textContent = err.message;
      } finally {
        btn.disabled = false;
      }
    });
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    if (!shadowRoot) return;
    shadowRoot.querySelectorAll('.tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    shadowRoot.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `panel-${tabName}`);
    });
    if (tabName === 'files' && state.connected && shadowRoot.getElementById('cr-files-list').children.length === 0) {
      void browseRemoteDir(state.currentBrowsePath);
    }
  }

  function renderPanelData() {
    if (!shadowRoot) return;
    const $ = (id) => shadowRoot.getElementById(id);

    const badge = $('cr-status-badge');
    if (state.connected) {
      badge.textContent = '已连接';
      badge.className = 'badge-pill ok';
      $('cr-disconnect-btn').classList.remove('hidden');
      $('cr-bridge-err').classList.add('hidden');
      $('cr-footer-status').textContent = state.url || '已连接 Colab';
    } else {
      badge.textContent = state.bridgeError ? '隧道断开' : '未连接';
      badge.className = state.bridgeError ? 'badge-pill err' : 'badge-pill';
      $('cr-disconnect-btn').classList.toggle('hidden', !state.url);
      $('cr-footer-status').textContent = state.bridgeError ? '隧道异常，请在连接设置重连' : '未连接 Colab';
      if (state.bridgeError) {
        $('cr-bridge-err').textContent = state.bridgeError;
        $('cr-bridge-err').classList.remove('hidden');
      } else {
        $('cr-bridge-err').classList.add('hidden');
      }
    }

    if (state.url && !$('cr-url-input').value) {
      $('cr-url-input').value = state.url;
    }

    // GPU 与环境条
    const envStrip = $('cr-env-strip');
    clearChildren(envStrip);
    if (state.connected && state.status) {
      envStrip.classList.remove('hidden');
      const gpus = Array.isArray(state.status.gpus) ? state.status.gpus : [];
      if (gpus.length > 0) {
        const g = gpus[0];
        const used = g.memory_used_mb ?? 0;
        const total = g.memory_total_mb ?? 0;
        const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;

        const nameSpan = document.createElement('strong');
        nameSpan.textContent = g.name;

        const vramWrap = document.createElement('span');
        vramWrap.className = 'vram-wrap';
        const bar = document.createElement('span');
        bar.className = 'vram-bar';
        const fill = document.createElement('span');
        fill.className = 'vram-fill';
        fill.style.width = `${pct}%`;
        bar.appendChild(fill);
        const vramTxt = document.createElement('span');
        vramTxt.className = 'muted';
        vramTxt.textContent = `${used}/${total}MB (${g.utilization_gpu_pct ?? '-'}%)`;
        vramWrap.append(bar, vramTxt);

        envStrip.append(nameSpan, vramWrap);
      } else {
        const cpuSpan = document.createElement('span');
        cpuSpan.className = 'muted';
        cpuSpan.textContent = 'CPU 运行时';
        envStrip.appendChild(cpuSpan);
      }

      if (state.status.disk) {
        const diskChip = document.createElement('span');
        diskChip.className = 'chip';
        diskChip.textContent = `磁盘余 ${state.status.disk.free_gb}GB`;
        envStrip.appendChild(diskChip);
      }
      if (state.status.torch?.installed) {
        const torchChip = document.createElement('span');
        torchChip.className = 'chip';
        torchChip.textContent = `Torch ${state.status.torch.version}`;
        envStrip.appendChild(torchChip);
      }
      const driveChip = document.createElement('span');
      driveChip.className = 'chip';
      driveChip.textContent = state.status.drive_mounted ? 'Drive 已挂载' : 'Drive 未挂载';
      envStrip.appendChild(driveChip);
    } else {
      envStrip.classList.add('hidden');
    }

    renderPresets();
    renderJobs();
  }

  function renderPresets() {
    if (!shadowRoot) return;
    const listEl = shadowRoot.getElementById('cr-presets-list');
    shadowRoot.getElementById('cr-preset-count').textContent = `${state.presets.length} 个`;
    clearChildren(listEl);

    if (state.presets.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = '暂无预设。填写上方训练表单后点击「存为预设」，以后可直接一键启动。';
      listEl.appendChild(empty);
      return;
    }

    for (const preset of state.presets) {
      const card = document.createElement('div');
      card.className = 'sub-card';

      const head = document.createElement('div');
      head.className = 'card-head';
      const title = document.createElement('span');
      title.className = 'card-title';
      title.textContent = preset.name;

      const btns = document.createElement('div');
      btns.className = 'btn-row';

      const runBtn = document.createElement('button');
      runBtn.type = 'button';
      runBtn.className = 'act-btn primary sm';
      runBtn.textContent = '一键启动';
      runBtn.addEventListener('click', async () => {
        try {
          const res = await callBridge('startJob', {
            name: preset.name,
            cwd: preset.cwd,
            command: preset.command,
            sync_local_path: preset.local_sync_path,
            sync_remote_path: preset.remote_sync_path,
            dataset_drive_path: preset.dataset_drive_path,
            dataset_local_path: preset.dataset_local_path,
            dataset_mode: preset.dataset_mode,
          }, 300_000);
          const dsTip = res.datasetResult?.resolved_path ? `（$DATASET_DIR=${res.datasetResult.resolved_path}）` : '';
          showToast(`已启动预设「${preset.name}」${dsTip}`);
          await refreshFromHost(false);
          await selectJobForLogs(res.job.job_id, res.job.name);
        } catch (err) {
          showToast(err.message, true);
        }
      });

      const fillBtn = document.createElement('button');
      fillBtn.type = 'button';
      fillBtn.className = 'act-btn sm';
      fillBtn.textContent = '填入';
      fillBtn.addEventListener('click', () => {
        shadowRoot.getElementById('cr-job-name').value = preset.name || '';
        shadowRoot.getElementById('cr-job-cwd').value = preset.cwd || '/content';
        shadowRoot.getElementById('cr-job-cmd').value = preset.command || '';
        shadowRoot.getElementById('cr-sync-local').value = preset.local_sync_path || '';
        shadowRoot.getElementById('cr-sync-remote').value = preset.remote_sync_path || '';
        shadowRoot.getElementById('cr-ds-drive').value = preset.dataset_drive_path || '';
        shadowRoot.getElementById('cr-ds-mode').value = preset.dataset_mode || 'env_only';
        shadowRoot.getElementById('cr-ds-local').value = preset.dataset_local_path || '';
        showToast(`已填入预设「${preset.name}」`);
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'act-btn danger sm';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', async () => {
        try {
          const res = await callBridge('deletePreset', { id: preset.id });
          state.presets = res.presets || [];
          renderPresets();
          showToast(`已删除预设「${preset.name}」`);
        } catch (err) {
          showToast(err.message, true);
        }
      });

      btns.append(runBtn, fillBtn, delBtn);
      head.append(title, btns);

      const line = document.createElement('div');
      line.className = 'mono-line';
      const syncTag = preset.local_sync_path ? ` · 代码: ${preset.local_sync_path}` : '';
      const dsTag = preset.dataset_drive_path ? ` · 数据集(${preset.dataset_mode || 'env_only'}): ${preset.dataset_drive_path}` : '';
      line.textContent = `[${preset.cwd || '/content'}] ${preset.command}${syncTag}${dsTag}`;

      card.append(head, line);
      listEl.appendChild(card);
    }
  }

  function renderJobs() {
    if (!shadowRoot) return;
    const listEl = shadowRoot.getElementById('cr-jobs-list');
    shadowRoot.getElementById('cr-jobs-count').textContent = `${state.jobs.length} 个`;
    clearChildren(listEl);

    if (state.jobs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.textContent = state.connected ? '当前没有后台训练任务。' : '请先在「连接设置」连上 Colab。';
      listEl.appendChild(empty);
      return;
    }

    for (const job of state.jobs) {
      const card = document.createElement('div');
      card.className = `sub-card ${state.selectedJobId === job.job_id ? 'selected' : ''}`;

      const head = document.createElement('div');
      head.className = 'card-head';

      const left = document.createElement('div');
      left.className = 'btn-row';
      const title = document.createElement('span');
      title.className = 'card-title';
      title.textContent = job.name;
      const statusBadge = document.createElement('span');
      statusBadge.className =
        job.status === 'running'
          ? 'badge-pill ok'
          : job.status === 'failed'
          ? 'badge-pill err'
          : 'badge-pill';
      statusBadge.textContent =
        job.status === 'running'
          ? '运行中'
          : job.status === 'completed'
          ? '已完成'
          : job.status === 'stopped'
          ? '已停止'
          : job.status || '失败';
      left.append(title, statusBadge);

      const btns = document.createElement('div');
      btns.className = 'btn-row';
      const logBtn = document.createElement('button');
      logBtn.type = 'button';
      logBtn.className = 'act-btn sm';
      logBtn.textContent = '日志';
      logBtn.addEventListener('click', () => void selectJobForLogs(job.job_id, job.name));
      btns.appendChild(logBtn);

      if (job.status === 'running') {
        const stopBtn = document.createElement('button');
        stopBtn.type = 'button';
        stopBtn.className = 'act-btn danger sm';
        stopBtn.textContent = '停止';
        stopBtn.addEventListener('click', async () => {
          try {
            await callBridge('stopJob', { job_id: job.job_id });
            showToast(`已停止任务「${job.name}」`);
            await refreshFromHost(false);
            if (state.selectedJobId === job.job_id) {
              await fetchSelectedLogs(false);
            }
          } catch (err) {
            showToast(err.message, true);
          }
        });
        btns.appendChild(stopBtn);
      }

      head.append(left, btns);
      const line = document.createElement('div');
      line.className = 'mono-line';
      const exitStr = job.exit_code !== null && job.exit_code !== undefined ? ` · exit=${job.exit_code}` : '';
      line.textContent = `${job.job_id} · pid=${job.pid}${exitStr}\n${job.command}`;

      card.append(head, line);
      listEl.appendChild(card);
    }
  }

  async function selectJobForLogs(jobId, jobName) {
    state.selectedJobId = jobId;
    state.logOffset = -1;
    if (shadowRoot) {
      shadowRoot.getElementById('cr-log-title').textContent = `${jobName} (${jobId})`;
      shadowRoot.getElementById('cr-log-output').textContent = '正在加载日志...';
    }
    renderJobs();
    await fetchSelectedLogs(false);
  }

  async function fetchSelectedLogs(incremental = true) {
    if (!state.selectedJobId || !state.connected || !shadowRoot) return;
    try {
      const useOffset = incremental && state.logOffset >= 0 ? state.logOffset : -1;
      const res = await callBridge('jobLogs', {
        job_id: state.selectedJobId,
        tail_lines: 120,
        byte_offset: useOffset,
      });
      const outEl = shadowRoot.getElementById('cr-log-output');
      if (useOffset >= 0) {
        if (res.content) {
          outEl.textContent =
            outEl.textContent === '正在加载日志...' ? res.content : outEl.textContent + res.content;
        }
      } else {
        outEl.textContent = res.content || '(暂无日志输出)';
      }
      if (typeof res.next_offset === 'number') {
        state.logOffset = res.next_offset;
      }
      const exitTxt = res.exit_code !== null && res.exit_code !== undefined ? ` · exit=${res.exit_code}` : '';
      shadowRoot.getElementById('cr-log-title').textContent = `${res.name} (${res.job_id}) · ${res.status}${exitTxt}`;
      if (state.logFollow) {
        outEl.scrollTop = outEl.scrollHeight;
      }
    } catch (err) {
      if (shadowRoot) {
        shadowRoot.getElementById('cr-log-title').textContent = `日志获取失败: ${err.message}`;
      }
    }
  }

  async function browseRemoteDir(targetPath) {
    if (!state.connected) {
      showToast('请先连接 Colab', true);
      return;
    }
    const reqPath = String(targetPath || '/content').trim() || '/content';
    try {
      const res = await callBridge('listFiles', { remote_path: reqPath, max_entries: 200 });
      state.currentBrowsePath = res.remote_path || reqPath;
      if (!shadowRoot) return;
      shadowRoot.getElementById('cr-dir-input').value = state.currentBrowsePath;
      const listEl = shadowRoot.getElementById('cr-files-list');
      clearChildren(listEl);

      const entries = Array.isArray(res.entries) ? res.entries : [];
      if (entries.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'muted';
        empty.textContent = '目录为空';
        listEl.appendChild(empty);
        return;
      }

      for (const entry of entries) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'file-row';
        const left = document.createElement('span');
        left.textContent = (entry.type === 'dir' ? '[目录] ' : '[文件] ') + entry.name;
        const right = document.createElement('span');
        right.className = 'muted';
        right.textContent = entry.type === 'dir' ? '进入' : formatBytes(entry.size);
        row.append(left, right);
        row.addEventListener('click', () => {
          if (entry.type === 'dir') {
            void browseRemoteDir(entry.path);
          } else {
            shadowRoot.getElementById('cr-dl-remote').value = entry.path;
            showToast(`已填入下载路径: ${entry.path}`);
          }
        });
        listEl.appendChild(row);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  }

  async function refreshFromHost(showFeedback = false) {
    try {
      const next = await callBridge('getState', {}, 35_000);
      applyState(next);
      if (showFeedback) showToast('状态已刷新');
    } catch (err) {
      if (showFeedback) showToast(err.message, true);
    }
  }

  function startPollers() {
    stopPollers();
    statePollTimer = setInterval(() => {
      if (state.open && state.autoRefresh && state.connected && !state.destroyed) {
        void refreshFromHost(false);
      }
    }, 5000);
    logPollTimer = setInterval(() => {
      if (state.open && state.logFollow && state.selectedJobId && state.connected && !state.destroyed) {
        void fetchSelectedLogs(true);
      }
    }, 3000);
  }

  function stopPollers() {
    if (statePollTimer) {
      clearInterval(statePollTimer);
      statePollTimer = null;
    }
    if (logPollTimer) {
      clearInterval(logPollTimer);
      logPollTimer = null;
    }
  }

  function setOpen(nextOpen) {
    state.open = Boolean(nextOpen);
    ensureOverlayRoot();
    syncThemeVars();
    hostEl.style.display = state.open ? 'block' : 'none';
    syncBorderButton();
    if (state.open) {
      if (!state.initializedTab) {
        state.initializedTab = true;
        switchTab(state.connected ? 'jobs' : 'connect');
      }
      renderPanelData();
      void refreshFromHost(false);
      startPollers();
    } else {
      stopPollers();
    }
  }

  function applyState(nextState) {
    if (!nextState || typeof nextState !== 'object') return;
    if ('connected' in nextState) state.connected = Boolean(nextState.connected);
    if ('url' in nextState) state.url = nextState.url || null;
    if ('status' in nextState) state.status = nextState.status || null;
    if (Array.isArray(nextState.jobs)) state.jobs = nextState.jobs;
    if (Array.isArray(nextState.presets)) state.presets = nextState.presets;
    if ('bridgeError' in nextState) state.bridgeError = nextState.bridgeError || null;

    syncBorderButton();
    if (state.open) {
      renderPanelData();
    }
  }

  function scheduleSync() {
    if (syncScheduled || state.destroyed) return;
    syncScheduled = true;
    requestAnimationFrame(() => {
      syncScheduled = false;
      syncBorderButton();
    });
  }

  function onKeyDown(ev) {
    if (state.destroyed) return;
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && (ev.key === 'g' || ev.key === 'G')) {
      ev.preventDefault();
      ev.stopPropagation();
      setOpen(!state.open);
      return;
    }
    if (ev.key === 'Escape' && state.open) {
      ev.preventDefault();
      ev.stopPropagation();
      setOpen(false);
    }
  }

  function onResize() {
    syncBorderButton();
    if (tooltipAnchorBtn && hoveredBtn === tooltipAnchorBtn) {
      showTooltip(tooltipAnchorBtn);
    }
  }

  function cleanup() {
    state.destroyed = true;
    stopPollers();
    for (const id of activeTimers) clearTimeout(id);
    activeTimers.clear();
    pendingReqs.clear();
    clearTimeout(toastTimer);
    if (syncTimer) clearInterval(syncTimer);
    observer?.disconnect();
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('resize', onResize);
    toolbarBtnEl?.remove();
    edgeBtnEl?.remove();
    tooltipEl?.remove();
    hostEl?.remove();
    if (window[GLOBAL_KEY]) delete window[GLOBAL_KEY];
    if (window[CLEANUP_KEY]) delete window[CLEANUP_KEY];
  }

  window[GLOBAL_KEY] = {
    setState: applyState,
    resolveRequest,
    open: () => setOpen(true),
    close: () => setOpen(false),
    toggle: () => setOpen(!state.open),
  };
  window[CLEANUP_KEY] = cleanup;

  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('resize', onResize);

  if (document.documentElement) {
    observer = new MutationObserver(() => scheduleSync());
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-palette', 'class', 'style'],
    });
  }

  syncTimer = setInterval(() => syncBorderButton(), 1500);
  syncBorderButton();
})();
