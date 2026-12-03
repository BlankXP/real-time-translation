/*
 * BPFlow — 内容脚本主流程
 * 职责：翻译调度与取消 / 悬浮球与快捷面板（Shadow DOM）/ 划词翻译 / 增量翻译 / 站点规则
 */
/* global LF, LF_DEFAULTS, LF_MERGE, LF_SCAN, LF_MARKS, LF_UI_CSS, LF_VIEW, LF_DOM, LF_NORMALIZE_HOST, LF_IS_BLOCKED_SITE */
/*
 * 依赖 content/scan.js（LF_SCAN）：文本块扫描与脏块收集
 *      content/marks.js（LF_MARKS）：译文落地
 *      content/ui-css.js（LF_UI_CSS）：Shadow DOM 样式
 *      content/ui-view.js（LF_VIEW）：面板/提示/浮条定位与语言下拉构建
 */
(() => {
  'use strict';
  if (!window.chrome || !chrome.runtime || !chrome.runtime.id) return;
  if (window.__LF_CONTENT__) return;
  window.__LF_CONTENT__ = true;

  /* ============================== 状态 ============================== */

  const state = {
    settings: null,
    on: false,          // 当前页翻译是否开启
    translating: false,
    token: 0,           // 取消令牌
    ballPos: null,      // {x,y} 悬浮球左上角
    panelOpen: false,
    live: false         // 直播语音翻译进行中
  };

  /** 增量翻译的脏块集合（MutationObserver 收集，去抖后批量补翻） */
  const dirty = new Set();


  /* ============================== 工具 ============================== */

  const normText = (block) => LF_SCAN.textOf(block, LF_MARKS.originalOf(block));

  // 与设置页 / 弹窗共用同一份实现（shared/dom-utils.js）
  const send = LF_DOM.send;

  function chunk(arr, n) {
    const out = [];
    for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
    return out;
  }

  /* ============================== 设置 ============================== */

  let initialized = false;
  let siteActive = false;
  let selectionVersion = 0;
  let autoTimer;
  let siteObserver;

  async function updateSettings(patch) {
    if (!siteActive) return;
    const result = await send({ type: 'lf:patchSettings', patch });
    if (!result || !result.ok) {
      syncPanelFromSettings();
      showPanelError((result && result.error) || '无法保存设置');
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync' || !changes.settings) return;
    const oldS = state.settings;
    const newS = LF_MERGE(LF_DEFAULTS, changes.settings.newValue || {});
    state.settings = newS;
    updateSiteAvailability();
    if (!siteActive) return;
    syncPanelFromSettings();

    const profileChanged = LF_TRANSLATION_PROFILE(oldS) !== LF_TRANSLATION_PROFILE(newS);
    const modeChanged = oldS?.displayMode !== newS.displayMode;
    const styleChanged = JSON.stringify(oldS?.style) !== JSON.stringify(newS.style);
    if (styleChanged) reapplyStyles();
    if (profileChanged || newS.selectionToolbar === false) {
      hideSelBar();
      hideTooltip();
    }
    if (state.on && (profileChanged || modeChanged)) retranslate();
  });

  function siteRule(settings) {
    const rules = settings.siteRules || {};
    const host = LF_NORMALIZE_HOST(location.hostname);
    return host && (rules[host] || Object.entries(rules).find(([key]) => LF_NORMALIZE_HOST(key) === host)?.[1]);
  }

  function updateSiteAvailability() {
    if (!initialized) return;
    const allowed = !!state.settings && !LF_IS_BLOCKED_SITE(state.settings, location.hostname);
    if (allowed === siteActive) return;
    siteActive = allowed;
    if (!allowed) {
      clearTimeout(autoTimer);
      if (siteObserver) siteObserver.disconnect();
      if (state.on || state.translating) restore();
      hideSelBar();
      hideTooltip();
      state.live = false;
      state.liveGen = null;
      if (ui) ui.host.remove();
      return;
    }
    if (ui) document.documentElement.appendChild(ui.host);
    else buildUI();
    syncPanelFromSettings();
    observeMutations();
    autoTimer = setTimeout(() => {
      const rule = siteRule(state.settings);
      if (siteActive && !state.on && ((rule && rule.auto) || state.settings.autoTranslate)) translatePage();
    }, 900);
  }

  /* ============================== 翻译应用 ============================== */

  // 落地逻辑见 content/marks.js（LF_MARKS），这里只绑定当前设置
  function applyTranslation(block, translated, source) {
    return LF_MARKS.applyTranslation(block, translated, state.settings, source);
  }

  function reapplyStyles() {
    return LF_MARKS.reapplyStyles(document, state.settings);
  }

  function restore() {
    if (state.translating) send({ type: 'lf:cancelPageTranslation', jobId: state.token });
    state.token++;
    state.on = false;
    state.translating = false;
    dirty.clear();
    clearTimeout(moTimer);
    moTimer = null;
    LF_MARKS.restoreAll(document);
    hideProgress(0);
    hideTooltip();
    updateBallUI();
    updatePanelState();
  }

  function retranslate() {
    if (!state.on) return;
    restore();
    translatePage();
  }

  /* ============================== 翻译主流程 ============================== */

  /**
   * 翻译主流程。
   * @param {boolean} [silent] 增量补翻：不显示进度条、不弹「未发现文本」
   * @param {?Element[]} [presetBlocks] 只翻这些块（增量路径直接给脏块，避免全页重扫）
   */
  async function translatePage(silent, presetBlocks) {
    if (!siteActive || state.translating) return;
    const myToken = ++state.token;
    state.on = true;
    state.translating = true;
    updateBallUI();
    updatePanelState();

    const isCurrent = () => state.token === myToken && state.on && siteActive;
    try {
      await runPageTranslation(silent, presetBlocks, state.settings, myToken, isCurrent);
    } catch (error) {
      if (isCurrent()) {
        showPanelError(error.message || '翻译失败');
        if (!silent) toast('翻译失败，请重试');
      }
    } finally {
      if (isCurrent()) {
        state.translating = false;
        if (!silent) hideProgress(0.5);
        updateBallUI();
        updatePanelState();
        if (dirty.size) scheduleDirty();
      }
    }
  }

  async function runPageTranslation(silent, presetBlocks, settings, jobId, isCurrent) {
    const maxUnits = LF_NORMALIZE_NUMBER('advanced.maxUnits', settings.advanced?.maxUnits);
    const minLen = Math.max(1, (settings.advanced && settings.advanced.minTextLength) != null
      ? settings.advanced.minTextLength : 2);

    let list;
    let limited = false;
    if (presetBlocks) {
      list = presetBlocks;
    } else {
      const scanned = LF_SCAN.getUnits({ minLen, limit: maxUnits + 1 }).filter((b) => !b.dataset.lfDone);
      limited = scanned.length > maxUnits;
      list = limited ? scanned.slice(0, maxUnits) : scanned;
    }

    const snapshots = list.map((block) => ({ block, text: normText(block) }))
      .filter(({ text }) => text.length >= minLen && text.length <= LF_SCAN.MAX_BLOCK_CHARS);
    const visible = [], remaining = [];
    for (const entry of snapshots) {
      const rect = entry.block.getBoundingClientRect();
      (rect.bottom > 0 && rect.top < window.innerHeight ? visible : remaining).push(entry);
    }
    const byText = new Map();
    for (const entry of [...visible, ...remaining]) {
      if (!byText.has(entry.text)) byText.set(entry.text, []);
      byText.get(entry.text).push(entry);
    }
    const uniqueTexts = [...byText.keys()];

    if (!uniqueTexts.length) {
      if (!silent) toast('未发现可翻译的文本');
      return;
    }

    if (!silent) showProgress(0.04, '正在准备翻译…');

    let pending = [];
    let rendering;
    let done = 0;
    let anyOk = false;
    let lastError = null;
    let renderFailed = false;
    let failed = 0;
    const chunks = chunk(uniqueTexts, 16);
    const rawConc = Number(settings.advanced && settings.advanced.concurrency);
    const conc = Number.isFinite(rawConc) ? Math.max(1, Math.round(rawConc)) : 4;
    const LANES = Math.min(2, conc);
    let cursor = 0;

    const renderPending = async () => {
      try {
        while (pending.length) {
          await nextRenderFrame();
          if (!isCurrent()) break;
          const unchanged = pending.splice(0, 32).filter(({ block, text }) => {
            if (!block.isConnected) return false;
            const current = normText(block);
            if (current === text) return true;
            if (current) addDirty(block);
            return false;
          });
          for (const { block, text, translated } of unchanged) applyTranslation(block, translated, text);
        }
      } catch (error) {
        pending = [];
        renderFailed = true;
      } finally { rendering = undefined; }
    };

    const runLane = async (laneIdx) => {
      for (;;) {
        const bi = cursor++;
        if (bi >= chunks.length) return;
        if (!isCurrent()) return;
        const c = chunks[bi];
        const r = await send({ type: 'lf:translate', texts: c, lanes: LANES, lane: laneIdx, jobId });
        if (!isCurrent()) return;
        if (r && r.ok && Array.isArray(r.results)) {
          anyOk = true;
        } else {
          lastError = (r && r.error) || '网络错误，无法连接翻译服务';
        }
        c.forEach((text, i) => {
          const translated = r?.ok ? r.results?.[i] ?? null : null;
          if (translated == null) failed++;
          for (const entry of byText.get(text)) pending.push({ ...entry, translated });
        });
        rendering ||= renderPending();
        done += c.length;
        if (!silent) {
          showProgress(Math.min(0.97, 0.05 + 0.92 * (done / uniqueTexts.length)),
            '翻译中 ' + done + ' / ' + uniqueTexts.length);
        }
      }
    };
    await Promise.all(new Array(Math.min(LANES, chunks.length)).fill(0).map((v, i) => runLane(i)));
    await rendering;
    if (!isCurrent()) return;

    if (renderFailed) {
      showPanelError('页面译文未能显示，请重试');
    } else if (!anyOk && lastError) {
      showPanelError(lastError);
      if (!silent) toast('翻译失败：' + lastError);
    } else if (failed) {
      showPanelError(failed + ' 段翻译失败，可点击「重新翻译」重试');
    } else if (limited) {
      showPanelError('页面内容较多，已翻译前 ' + maxUnits + ' 个文本块');
    } else if (done > 0) {
      hidePanelError();
    }
  }

  function nextRenderFrame() {
    return new Promise((resolve) => {
      if (document.hidden) { setTimeout(resolve, 0); return; }
      const timeout = setTimeout(() => { cancelAnimationFrame(frame); resolve(); }, 100);
      const frame = requestAnimationFrame(() => { clearTimeout(timeout); resolve(); });
    });
  }

  /* ============================== 悬停模式 / 划词翻译 ============================== */

  document.addEventListener('mouseover', (e) => {
    const s = state.settings;
    if (!siteActive || !s || s.displayMode !== 'hover') return;
    const el = e.target && e.target.closest ? e.target.closest('.lf-hoverable') : null;
    if (el && el.dataset.lfHoverText) showTooltipFor(el.dataset.lfHoverText, el);
    else hideTooltip();
  }, true);

  document.addEventListener('mouseout', (e) => {
    const to = e.relatedTarget;
    if (to && to.closest && to.closest('.lf-hoverable')) return;
    hideTooltip();
  }, true);

  window.addEventListener('scroll', () => hideTooltip(), { passive: true, capture: true });

  function selectionSnapshot(selection) {
    const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
    return { anchorNode, anchorOffset, focusNode, focusOffset };
  }

  function matchesSelection(selection, snapshot) {
    return !!selection?.rangeCount && Object.keys(snapshot).every((key) => selection[key] === snapshot[key]);
  }

  async function handleSelection() {
    if (!siteActive) return;
    const version = ++selectionVersion;
    const sel = window.getSelection();
    const text = sel ? String(sel).trim() : '';
    if (!sel || text.length < 2 || !sel.rangeCount) return;
    const selection = selectionSnapshot(sel);
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    showTooltipAt('正在翻译…', rect);
    const r = await send({ type: 'lf:translate', texts: [text.slice(0, 1500)] });
    if (version !== selectionVersion) return;
    const current = window.getSelection();
    if (!matchesSelection(current, selection) || String(current).trim() !== text) { hideTooltip(); return; }
    if (r && r.ok && r.results && r.results[0] != null) {
      showTooltipAt(r.results[0] + (text.length > 1500 ? '\n（已翻译前 1500 个字符）' : ''), rect, 10000);
    }
    else showTooltipAt('⚠ ' + ((r && r.error) || '翻译失败'), rect, 5000);
  }

  /* ============================== Shadow DOM UI ============================== */

  let ui = null; // {host, root, ball, panel, ...}

  const SHADOW_CSS = LF_UI_CSS; // 样式见 content/ui-css.js

  function buildUI() {
    const host = document.createElement('div');
    host.id = 'lf-ui-host';
    host.setAttribute('data-lf-skip', '1');
    document.documentElement.appendChild(host);

    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>${SHADOW_CSS}</style>
      <button type="button" id="lf-ball" aria-label="BPFlow 实时翻译" aria-controls="lf-panel" aria-expanded="false">
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M3 6.5h9M7.5 4v2.5c0 4.5-2 8-4.5 10M5 12.5c1.5 3 4 5 7 6" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>
          <path d="M12.5 20.5l4-11 4 11M14 16.8h5" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <span class="dot"></span>
      </button>
      <div id="lf-panel" class="hidden">
        <div class="head">
          <div class="brand"><span class="logo">译</span>BPFlow</div>
          <button class="icon-btn" id="lf-btn-options" title="打开设置">⚙</button>
          <button class="icon-btn" id="lf-btn-close" title="收起">✕</button>
        </div>
        <div class="msg hidden" id="lf-panel-msg"></div>
        <div class="body">
          <div class="field">
            <label class="lbl" for="lf-sel-target">翻译至</label>
            <select id="lf-sel-target"></select>
          </div>
          <div class="field">
            <span class="lbl">展示方式</span>
            <div class="seg" id="lf-seg-mode">
              <button data-v="bilingual">双语对照</button>
              <button data-v="replace">替换原文</button>
              <button data-v="hover">悬停查看</button>
            </div>
          </div>
          <div class="actions">
            <button class="btn primary" id="lf-btn-go">翻译本页</button>
            <button class="btn ghost" id="lf-btn-restore">还原</button>
            <button class="btn ghost" id="lf-btn-live" title="直播字幕：需从工具栏图标 / 右键菜单 / Alt+Shift+L 启动捕获（浏览器安全限制）">直播字幕</button>
          </div>
          <label class="site-rule">
            <input type="checkbox" id="lf-chk-site">
            <span>在本站总是自动翻译</span>
          </label>
        </div>
        <div class="foot">
          <span class="engine" id="lf-engine-name">引擎：—</span>
          <span>Alt+Shift+Y</span>
        </div>
      </div>
      <div id="lf-progress" class="hidden"><div class="bar"></div><span class="label"></span></div>
      <div id="lf-tip" class="hidden"></div>
      <div id="lf-toast" class="hidden"></div>
      <div id="lf-selbar" class="hidden">
        <div class="sb-row">
          <button class="sb-btn primary" id="sb-translate">翻译</button>
          <button class="sb-btn" id="sb-copy">复制原文</button>
          <span class="sb-divider"></span>
          <button class="sb-btn icon" id="sb-close" title="关闭">✕</button>
        </div>
        <div class="sb-result hidden" id="sb-result"></div>
      </div>
    `;

    ui = {
      host, root,
      ball: root.getElementById('lf-ball'),
      panel: root.getElementById('lf-panel'),
      msg: root.getElementById('lf-panel-msg'),
      selTarget: root.getElementById('lf-sel-target'),
      segMode: root.getElementById('lf-seg-mode'),
      btnGo: root.getElementById('lf-btn-go'),
      btnRestore: root.getElementById('lf-btn-restore'),
      btnLive: root.getElementById('lf-btn-live'),
      btnOptions: root.getElementById('lf-btn-options'),
      btnClose: root.getElementById('lf-btn-close'),
      chkSite: root.getElementById('lf-chk-site'),
      engineName: root.getElementById('lf-engine-name'),
      progress: root.getElementById('lf-progress'),
      progressBar: root.querySelector('#lf-progress .bar'),
      progressLabel: root.querySelector('#lf-progress .label'),
      tip: root.getElementById('lf-tip'),
      toastEl: root.getElementById('lf-toast'),
      selbar: root.getElementById('lf-selbar'),
      selTranslate: root.getElementById('sb-translate'),
      selCopy: root.getElementById('sb-copy'),
      selClose: root.getElementById('sb-close'),
      selResult: root.getElementById('sb-result')
    };

    bindBall();
    bindPanel();
    bindSelBar();
    setBallPos(state.ballPos || defaultBallPos());
  }

  function defaultBallPos() {
    return { x: window.innerWidth - 66, y: window.innerHeight - 96 };
  }

  function setBallPos(p) {
    const pos = LF_VIEW.clampBall(p, { w: window.innerWidth, h: window.innerHeight }, 6);
    state.ballPos = pos;
    ui.ball.style.left = pos.x + 'px';
    ui.ball.style.top = pos.y + 'px';
  }

  function bindBall() {
    let drag = null;
    let suppressClick = false;
    ui.ball.addEventListener('pointerdown', (e) => {
      if (!e.isTrusted || e.button !== 0 || drag) return;
      suppressClick = false;
      const rect = ui.ball.getBoundingClientRect();
      drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: rect.left, oy: rect.top, moved: false };
      try { ui.ball.setPointerCapture(e.pointerId); } catch (err) { /* noop */ }
    });
    ui.ball.addEventListener('pointermove', (e) => {
      if (!e.isTrusted || !drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (!drag.moved && Math.hypot(dx, dy) < 5) return;
      drag.moved = true;
      ui.ball.classList.add('dragging');
      setBallPos({ x: drag.ox + dx, y: drag.oy + dy });
    });
    const clearDrag = (e) => {
      if (!e.isTrusted || !drag || e.pointerId !== drag.id) return;
      drag = null;
      ui.ball.classList.remove('dragging');
    };
    ui.ball.addEventListener('pointerup', (e) => {
      if (!e.isTrusted || !drag || e.pointerId !== drag.id) return;
      suppressClick = drag.moved;
      clearDrag(e);
      if (suppressClick) chrome.storage.sync.get('lf:ball').then((o) => {
        const data = o && o['lf:ball'] ? o['lf:ball'] : {};
        data.pos = state.ballPos;
        return chrome.storage.sync.set({ 'lf:ball': data });
      }).catch(() => { /* noop */ });
    });
    ui.ball.addEventListener('pointercancel', clearDrag);
    ui.ball.addEventListener('lostpointercapture', clearDrag);
    ui.ball.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      if (e.detail > 0 && suppressClick) {
        suppressClick = false;
        return;
      }
      togglePanel();
    });
    window.addEventListener('resize', () => { if (state.ballPos) setBallPos(state.ballPos); });
  }

  function bindPanel() {
    const closePanel = () => {
      togglePanel(false);
      ui.ball.focus();
    };
    ui.btnClose.addEventListener('click', closePanel);
    ui.panel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closePanel();
      }
    });
    ui.btnOptions.addEventListener('click', (event) => {
      if (siteActive && event.isTrusted) send({ type: 'lf:openOptions' });
    });
    ui.btnGo.addEventListener('click', (event) => {
      if (!event.isTrusted || state.translating) return;
      if (state.on) retranslate();
      else translatePage();
    });
    ui.btnRestore.addEventListener('click', (event) => { if (event.isTrusted) restore(); });
    ui.btnLive.addEventListener('click', async (event) => {
      if (!event.isTrusted || !siteActive) return;
      if (state.live) {
        ui.btnLive.disabled = true;
        const result = await send({ type: 'lf:stopLive' });
        if (!result?.ok) showPanelError(result?.error || '无法确认直播已停止，请重试');
        ui.btnLive.disabled = false;
        updateLiveBtn();
        return;
      }
      showPanelError('请从工具栏图标、右键菜单或 Alt+Shift+L 启动直播字幕');
    });
    ui.selTarget.addEventListener('change', (event) => {
      if (event.isTrusted) updateSettings({ targetLang: ui.selTarget.value });
    });
    ui.segMode.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', (event) => {
        if (event.isTrusted) updateSettings({ displayMode: b.dataset.v });
      });
    });
    ui.chkSite.addEventListener('change', (event) => {
      if (event.isTrusted) updateSettings({ siteAuto: ui.chkSite.checked });
    });
  }

  /* ============================== 划词浮条 ============================== */

  function bindSelBar() {
    ui.selTranslate.addEventListener('click', translateSelection);
    ui.selCopy.addEventListener('click', copySelection);
    ui.selClose.addEventListener('click', hideSelBar);
    // 让按下浮条按钮时仍保留网页选区。文档监听器收到的是 Shadow DOM 宿主。
    ui.selbar.addEventListener('mousedown', (event) => event.preventDefault());

    // 选中文字后弹出浮条（独立于整页翻译开关，受 selectionToolbar 设置控制）
    document.addEventListener('mouseup', (e) => {
      const s = state.settings;
      if (!e.isTrusted || !siteActive || !s || !s.selectionToolbar) return;
      if (e.composedPath().includes(ui.host)) return;
      // 等待选区稳定后再读取
      setTimeout(handleTextSelection, 0);
    }, true);

    // 在浮条之外按下，收起浮条（点按钮不会触发，因按钮在浮条内）
    document.addEventListener('mousedown', (e) => {
      if (e.composedPath().includes(ui.selbar)) return;
      hideSelBar();
    }, true);

    document.addEventListener('selectionchange', () => {
      if (state.selection && !matchesSelection(window.getSelection(), state.selection)) hideSelBar();
    });

    window.addEventListener('scroll', () => hideSelBar(), { passive: true, capture: true });
  }

  function handleTextSelection() {
    if (!siteActive) return;
    const sel = window.getSelection();
    const text = sel ? String(sel) : '';
    const minLen = Math.max(1, (state.settings && state.settings.advanced && state.settings.advanced.minTextLength) || 2);
    if (!sel || !sel.rangeCount || text.trim().length < minLen) { hideSelBar(); return; }
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0 && !rect.top)) { hideSelBar(); return; }
    state.selection = selectionSnapshot(sel);
    state.selText = text;
    showSelBar(rect);
  }

  function showSelBar(rect) {
    if (!ui) return;
    selectionVersion++;
    ui.selTranslate.disabled = false;
    ui.selTranslate.textContent = '翻译';
    ui.selCopy.textContent = '复制原文';
    state.selResultText = '';
    ui.selResult.textContent = '';
    ui.selResult.classList.add('hidden');
    ui.selResult.classList.remove('err');
    ui.selbar.classList.remove('hidden');
    positionSelBar(rect);
  }

  function positionSelBar(rect) {
    const sb = ui.selbar;
    const pos = LF_VIEW.selBarPosition(
      rect,
      { w: sb.offsetWidth, h: sb.offsetHeight },
      { w: window.innerWidth, h: window.innerHeight }
    );
    sb.style.left = pos.x + 'px';
    sb.style.top = pos.y + 'px';
  }

  function hideSelBar() {
    selectionVersion++;
    if (!ui) return;
    ui.selbar.classList.add('hidden');
    state.selText = '';
    state.selResultText = '';
    state.selection = null;
  }

  async function translateSelection(event) {
    if (!event.isTrusted || !siteActive) return;
    const text = state.selText;
    if (!text) return;
    const version = ++selectionVersion;
    state.selResultText = '';
    ui.selCopy.textContent = '复制原文';
    ui.selTranslate.disabled = true;
    ui.selTranslate.textContent = '翻译中…';
    ui.selResult.classList.add('hidden');
    ui.selResult.classList.remove('err');

    const r = await send({ type: 'lf:translate', texts: [text.trim().slice(0, 1500)] });
    if (!ui || version !== selectionVersion) return;
    const selection = window.getSelection();
    if (!matchesSelection(selection, state.selection) || String(selection) !== text) {
      hideSelBar();
      return;
    }
    ui.selTranslate.disabled = false;
    ui.selTranslate.textContent = '翻译';

    if (r && r.ok && r.results && r.results[0] != null) {
      state.selResultText = r.results[0];
      ui.selResult.textContent = r.results[0] + (text.trim().length > 1500 ? '\n（已翻译前 1500 个字符）' : '');
      ui.selResult.classList.remove('hidden', 'err');
      ui.selCopy.textContent = '复制译文';
    } else {
      ui.selResultText = '';
      ui.selResult.textContent = '⚠ ' + ((r && r.error) || '翻译失败');
      ui.selResult.classList.remove('hidden');
      ui.selResult.classList.add('err');
    }
    // 结果展开后重新定位，避免超出视口
    positionSelBar(selection.getRangeAt(0).getBoundingClientRect());
  }

  async function copySelection(event) {
    if (!event.isTrusted || !siteActive) return;
    const result = state.selResultText;
    const text = result || state.selText;
    if (!text) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch (e) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.focus(); ta.select();
        ok = document.execCommand('copy');
        ta.remove();
      } catch (_) { ok = false; }
    }
    toast(ok ? (result ? '译文已复制' : '原文已复制') : '复制失败');
  }

  function togglePanel(force) {
    const show = typeof force === 'boolean' ? force : !state.panelOpen;
    state.panelOpen = show;
    if (show) {
      syncPanelFromSettings();
      positionPanel();
    }
    ui.panel.classList.toggle('hidden', !show);
    ui.ball.setAttribute('aria-expanded', String(show));
  }

  function positionPanel() {
    const pos = LF_VIEW.panelPosition(
      state.ballPos || defaultBallPos(),
      { w: LF_VIEW.PANEL_WIDTH, h: ui.panel.offsetHeight || 380 },
      { w: window.innerWidth, h: window.innerHeight }
    );
    ui.panel.style.left = pos.x + 'px';
    ui.panel.style.top = pos.y + 'px';
  }

  function syncPanelFromSettings() {
    if (!ui || !state.settings) return;
    const s = state.settings;

    // 语言下拉（构建逻辑见 ui-view.js）
    ui.selTarget.innerHTML = LF_VIEW.targetOptions(
      [].concat(LF.LANGS, s.customLangs || []),
      s.quickLangs || [],
      s.targetLang
    );
    ui.selTarget.value = s.targetLang || 'zh-CN';

    // 模式分段
    ui.segMode.querySelectorAll('button').forEach((b) => {
      b.classList.toggle('active', b.dataset.v === s.displayMode);
    });

    // 站点规则
    const rule = siteRule(s);
    ui.chkSite.checked = !!(rule && rule.auto);

    // 引擎名
    const prov = LF_ACTIVE_PROVIDER(s);
    ui.engineName.innerHTML = '引擎：<b>' + LF_VIEW.esc(prov ? prov.name : '未配置') + '</b>';

    updatePanelState();
  }

  function updatePanelState() {
    if (!ui) return;
    ui.btnGo.textContent = state.translating ? '翻译中…' : (state.on ? '重新翻译' : '翻译本页');
    ui.btnGo.disabled = state.translating;
    ui.btnRestore.disabled = !state.on && !state.translating;
    updateLiveBtn();
  }

  function updateLiveBtn() {
    if (!ui || !ui.btnLive) return;
    ui.btnLive.textContent = state.live ? '停止直播' : '直播字幕';
    ui.btnLive.classList.toggle('active', !!state.live);
  }

  function updateBallUI() {
    if (!ui) return;
    ui.ball.classList.toggle('on', state.on);
    ui.ball.classList.toggle('working', state.translating);
  }

  function showPanelError(text) {
    if (!ui) return;
    ui.msg.textContent = text;
    ui.msg.classList.remove('hidden');
  }
  function hidePanelError() {
    if (!ui) return;
    ui.msg.classList.add('hidden');
  }

  let progressTimer;
  function showProgress(p, label) {
    if (!ui) return;
    clearTimeout(progressTimer);
    ui.progress.classList.remove('hidden');
    ui.progressBar.style.width = (p * 100).toFixed(1) + '%';
    ui.progressLabel.textContent = label || '';
  }
  function hideProgress(delay) {
    if (!ui) return;
    clearTimeout(progressTimer);
    const token = state.token;
    progressTimer = setTimeout(() => {
      if (token !== state.token) return;
      ui.progress.classList.add('hidden');
      ui.progressBar.style.width = '0%';
    }, (delay || 0) * 1000);
  }

  let tipTimer = null;

  /**
   * 在矩形锚点附近显示提示。
   * @param {string} text
   * @param {?{left:number,top:number,width:number,height:number}} rect 缺省时在视口上方居中
   * @param {number} [timeout] 毫秒；不传则常驻，由调用方 hideTooltip
   */
  function showTooltipAt(text, rect, timeout) {
    if (!ui) return;
    ui.tip.textContent = text;
    ui.tip.classList.remove('hidden');
    const r = rect || { left: window.innerWidth / 2, top: 100, width: 0, height: 0 };
    const pos = LF_VIEW.tipPosition(
      r,
      { w: ui.tip.offsetWidth, h: ui.tip.offsetHeight },
      { w: window.innerWidth, h: window.innerHeight }
    );
    ui.tip.style.left = pos.x + 'px';
    ui.tip.style.top = pos.y + 'px';
    clearTimeout(tipTimer);
    if (timeout) tipTimer = setTimeout(hideTooltip, timeout);
  }

  /** 以元素为锚点显示提示（悬停模式：取块的实时位置，滚动后也贴得住） */
  function showTooltipFor(text, el, timeout) {
    showTooltipAt(text, el ? el.getBoundingClientRect() : null, timeout);
  }

  function hideTooltip() {
    if (!ui) return;
    ui.tip.classList.add('hidden');
  }

  let toastTimer = null;
  function toast(text) {
    if (!ui) return;
    ui.toastEl.textContent = text;
    ui.toastEl.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => ui.toastEl.classList.add('hidden'), 3500);
  }

  /* ============================== 消息 ============================== */

  chrome.runtime.onMessage.addListener((msg, sender, resp) => {
    if (!msg || !msg.type) return false;
    if (!siteActive && ['lf:toggle', 'lf:status', 'lf:selection', 'lf:liveStarted'].includes(msg.type)) {
      resp({ ok: false, error: initialized ? '此站点已禁用 BPFlow' : 'BPFlow 正在读取站点设置' });
      return false;
    }
    switch (msg.type) {
      case 'lf:toggle':
        if (typeof msg.value === 'boolean') {
          if (msg.value) translatePage(); else restore();
        } else {
          if (state.on) restore(); else translatePage();
        }
        resp({ ok: true, on: state.on, translating: state.translating });
        return false;
      case 'lf:status':
        resp({ ok: true, on: state.on, translating: state.translating, host: location.hostname });
        return false;
      case 'lf:selection':
        handleSelection();
        resp({ ok: true });
        return false;
      case 'lf:liveStarted':
        state.live = true;
        state.liveGen = msg.gen;
        updateLiveBtn();
        resp({ ok: true });
        return false;
      case 'lf:liveEnd':
        if (state.liveGen && msg.gen && msg.gen !== state.liveGen) return false;
        state.live = false;
        state.liveGen = null;
        updateLiveBtn();
        if (siteActive && msg.error) toast('⚠ ' + msg.error);
        resp({ ok: true });
        return false;
      case 'lf:liveError':
        if (siteActive) toast('⚠ ' + (msg.error || '直播操作未完成'));
        resp({ ok: true });
        return false;
      default:
        return false;
    }
  });

  /* ============================== 增量翻译 ============================== */
  /*
   * 只翻「变动过的块」：MutationObserver 把新增子树 / 文本变化折算成 dirty 块集合，
   * 去抖后只对这批块发请求。旧实现每次都全页重扫（TreeWalker + getComputedStyle +
   * getClientRects），SPA 高频更新时主线程会被反复吃满。
   */

  let moTimer = null;

  function addDirty(block) {
    if (!block || dirty.size >= 500) return; // 上限：极端 SPA 不至于把内存拖爆
    if (!LF_SCAN.isTranslatableBlock(block) && LF_MARKS.markedAncestor(block) !== block) return;
    dirty.add(block);
  }

  /** 把一批 mutation 折算成脏块（只登记，不翻译） */
  function collectDirty(muts) {
    const isOutput = (node) => node.nodeType === 1 && ['LF-TRANSLATION', 'LF-TEXT'].includes(node.tagName);
    const queueElement = (element) => {
      if (!element) return;
      const block = LF_MARKS.markedAncestor(element);
      if (!LF_SCAN.isSkipped(element) || LF_MARKS.originalOf(block)?.contains(element)) {
        addDirty(block || LF_SCAN.findBlockAncestor(element));
      }
    };
    for (const m of muts) {
      if (m.type !== 'childList') {
        queueElement(m.target.nodeType === 1 ? m.target : m.target.parentElement);
        if (m.type === 'attributes' && !LF_SCAN.isSkipped(m.target)) {
          LF_SCAN.collectLeafBlocks(m.target, dirty, 500);
          m.target.querySelectorAll('[data-lf-marked]').forEach(addDirty);
        }
        continue;
      }
      for (const node of m.removedNodes) LF_MARKS.pruneRemoved(node);
      if ([...m.addedNodes, ...m.removedNodes].some((node) => !isOutput(node))) queueElement(m.target);
      for (const n of m.addedNodes) {
        if (n.nodeType === 1) {
          if (isOutput(n) || LF_SCAN.isSkipped(n)) continue;
          LF_SCAN.collectLeafBlocks(n, dirty, 500);
        }
      }
    }
  }

  function scheduleDirty() {
    if (!state.on || moTimer !== null) return;
    moTimer = setTimeout(() => { moTimer = null; translateDirty(); }, 800);
  }

  /** 补翻脏块：单批最多 60 块，剩下的一轮再补 */
  async function translateDirty() {
    if (!state.on || state.translating || !dirty.size) return;
    const s = state.settings || {};
    const minLen = Math.max(1, (s.advanced && s.advanced.minTextLength) != null ? s.advanced.minTextLength : 2);
    const list = [];
    const batchSize = Math.min(60, LF_NORMALIZE_NUMBER('advanced.maxUnits', s.advanced?.maxUnits));
    for (const b of dirty) {
      dirty.delete(b);
      if (!b.isConnected) { LF_MARKS.removeTranslation(b); continue; }
      const text = normText(b);
      if (LF_MARKS.isCurrent(b, text)) continue;
      LF_MARKS.removeTranslation(b);
      if (!LF_SCAN.isUsableBlock(b, minLen)) continue;
      list.push(b);
      if (list.length >= batchSize) break;
    }
    if (!list.length) {
      if (dirty.size) scheduleDirty();
      return;
    }
    await translatePage(true, list);
    if (dirty.size) scheduleDirty();
  }

  function observeMutations() {
    siteObserver ||= new MutationObserver((muts) => {
      if (!state.on) return;
      const before = dirty.size;
      collectDirty(muts);
      // 翻译中也不丢：新块先入 dirty，本轮结束后统一补
      if (dirty.size !== before) scheduleDirty();
    });
    siteObserver.observe(document.documentElement, { childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ['hidden', 'aria-hidden', 'translate', 'contenteditable', 'open'] });
  }

  /* ============================== 启动 ============================== */

  async function init() {
    const [result] = await Promise.all([send({ type: 'lf:getSettings' }), restoreBallPos()]);
    if (!state.settings && result && result.ok) state.settings = LF_MERGE(LF_DEFAULTS, result.settings);
    initialized = true;
    updateSiteAvailability();
  }

  async function restoreBallPos() {
    try {
      const o = await chrome.storage.sync.get('lf:ball');
      if (o && o['lf:ball'] && o['lf:ball'].pos) state.ballPos = o['lf:ball'].pos;
    } catch (e) { /* noop */ }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
