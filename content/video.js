/*
 * BPFlow — 视频 / 直播字幕模块（内容脚本）
 * 职责：
 *   1. 视频字幕实时翻译：观察 YouTube / Bilibili 字幕 DOM，接管通用 HTML5 <track> CC，
 *      译文叠加为播放器内双语字幕层（复用 background 翻译引擎与缓存）
 *   2. 直播滚动字幕：接收 background 推送的语音转写 + 翻译结果（lf:live* 消息），
 *      渲染滚动字幕条与「直播翻译中」徽标
 * 覆盖层为类纸风格：浅纸底 + 墨字，视频画面上像贴了一张字幕纸条。
 */
/* global LF_DEFAULTS, LF_MERGE, LF_DOM, LF_IS_BLOCKED_SITE */
(() => {
  'use strict';
  if (!window.chrome || !chrome.runtime || !chrome.runtime.id) return;
  if (window.__LF_VIDEO__) return;
  window.__LF_VIDEO__ = true;

  /* ============================== 状态 ============================== */

  const state = {
    settings: null,
    site: null,          // 'youtube' | 'bilibili' | 'generic'
    anchor: null,        // 覆盖层锚定的播放器/容器
    ui: null,            // { host, root, stack, line, orig, trans, badge }
    player: null,
    mainVideo: null,
    discoveryObserver: null,
    discoveryTimer: null,
    captionContainer: null,
    obs: null,           // 字幕 MutationObserver
    ro: null,            // ResizeObserver
    lastOrig: '',        // 上一条已渲染的字幕原文
    clearTimer: null,
    hideStyle: null,     // 隐藏原生字幕的 <style>
    live: false,
    gen: null,
    playbackDelayMs: 0,
    siteAllowed: false
  };

  /** 各站点字幕选择器（container 用于观察，line 用于取文本） */
  const SUBS = {
    youtube:   { container: '.ytp-caption-window-container', line: '.ytp-caption-segment', native: '.ytp-caption-window-container' },
    bilibili:  { container: '.bpx-player-subtitle-wrap', line: '.bpx-player-subtitle-line-text, .bilibili-player-video-subtitle-text', native: '.bpx-player-subtitle-wrap' }
  };

  /** 各站点播放器选择器（覆盖层锚定用；未命中自动走「视频父级」通用回退） */
  const PLAYER_SEL = {
    youtube:  '.html5-video-player',
    bilibili: '.bpx-player-video-wrap, .bilibili-player-video-container',
    twitch:   '.video-player__container, .video-player',
    douyu:    '.layout-Player-video, #player',
    huya:     '#player-yy, #player',
    douyin:   '.basicPlayer, #player'
  };
  const MEDIA_SELECTOR = ['video', 'bwp-video', 'bilibili-player', ...Object.values(PLAYER_SEL),
    ...Object.values(SUBS).map((site) => site.container)].join(',');

  /* ============================== 基础工具 ============================== */

  // 与 content.js / 设置页共用同一份实现（shared/dom-utils.js）
  const send = LF_DOM.send;

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync' || !changes.settings) return;
    applySettings(changes.settings.newValue || {});
  });

  function applySettings(settings) {
    const wasEnabled = videoEnabled();
    const previousProfile = LF_TRANSLATION_PROFILE(state.settings);
    const previousCache = state.settings?.advanced?.cacheEnabled;
    const previousStyle = bilingual();
    state.settings = LF_MERGE(LF_DEFAULTS, settings);
    state.siteAllowed = !LF_IS_BLOCKED_SITE(state.settings, location.hostname);
    if (!state.siteAllowed) endLiveVideo();
    const enabled = videoEnabled();
    const refresh = previousProfile !== LF_TRANSLATION_PROFILE(state.settings) || previousStyle !== bilingual()
      || previousCache !== state.settings.advanced?.cacheEnabled;
    const current = state.lastOrig;
    if (refresh || !enabled) resetCaption();
    if (enabled && !wasEnabled) start();
    else if (!enabled && wasEnabled) stop();
    else if (enabled && refresh && current) handleSubtitleText(current);
  }

  function videoEnabled() {
    const vs = state.settings && state.settings.videoSubtitle;
    return !!(state.siteAllowed && vs && vs.enabled !== false);
  }

  function bilingual() {
    const vs = state.settings && state.settings.videoSubtitle;
    return !vs || vs.bilingual !== false;
  }

  /* ============================== 站点 / 播放器识别 ============================== */

  function detectSite() {
    if (document.querySelector('.html5-video-player')) return 'youtube';
    if (document.querySelector(PLAYER_SEL.bilibili)) return 'bilibili';
    const h = location.hostname;
    if (/(^|\.)youtube\.com$/.test(h)) return 'youtube';
    if (/(^|\.)bilibili\.com$/.test(h)) return 'bilibili';
    // 主流直播平台（无 CC 字幕可观察，字幕走语音识别链路；选择器用于覆盖层锚定）
    if (/(^|\.)twitch\.tv$/.test(h)) return 'twitch';
    if (/(^|\.)douyu\.com$/.test(h)) return 'douyu';
    if (/(^|\.)huya\.com$/.test(h)) return 'huya';
    if (/(^|\.)douyin\.com$/.test(h)) return 'douyin';
    return 'generic';
  }

  function findPlayer(site, mainVideo) {
    // 已知站点：优先用专属选择器（未命中继续走通用回退，播放器晚加载也能兜住）
    const sel = PLAYER_SEL[site];
    if (sel) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    // 通用回退：主视频（面积最大者）最近的「已定位且足够大」的父级
    const v = mainVideo === undefined ? findMainVideo() : mainVideo;
    if (!v) return null;
    let p = v.parentElement;
    while (p && p !== document.body) {
      const st = getComputedStyle(p);
      if (st.position !== 'static' && p.clientWidth > 200 && p.clientHeight > 120) return p;
      p = p.parentElement;
    }
    return v.parentElement || document.body;
  }

  /* ============================== 字幕翻译 ============================== */

  const transCache = new Map(); // 原文 -> 译文（会话级小缓存；跨请求缓存由 background 负责）

  /**
   * 字幕请求调度状态。
   * 背景：YouTube / Bilibili 的 CC 是「逐词追加」的，原来每变一次就发一次翻译请求，
   * 一句话能产生 10+ 次付费调用。策略改为：
   *   新的一句 → 60ms 后立刻翻译首段（保证字幕不滞后一整句）
   *   同句增长 → 等文本稳定 500ms 再刷新一次（通常整句只刷新 1~2 次）
   */
  const sub = { timer: null, seq: 0, revision: 0, cueText: '' };

  function resetCaption() {
    sub.revision++;
    sub.seq++;
    clearTimeout(sub.timer);
    clearTimeout(state.clearTimer);
    state.lastOrig = '';
    sub.cueText = '';
    transCache.clear();
    if (state.ui) state.ui.line.classList.add('hidden');
  }

  async function translateLine(text, revision) {
    if (transCache.has(text)) return transCache.get(text);
    const r = await send({ type: 'lf:translate', texts: [text] });
    if (r && r.ok && r.results && r.results[0] != null) {
      if (revision === sub.revision && state.settings.advanced?.cacheEnabled !== false) {
        transCache.set(text, r.results[0]);
        if (transCache.size > 300) transCache.delete(transCache.keys().next().value);
      }
      return r.results[0];
    }
    return null;
  }

  function requestLine(t, seq) {
    if (!videoEnabled() || seq !== sub.seq) return;
    translateLine(t, sub.revision).then((tr) => {
      if (seq !== sub.seq || !videoEnabled()) return;
      if (tr == null) { renderCurrent(t, '⚠ 翻译失败', true); return; }
      renderCurrent(t, tr);
    });
  }

  function handleSubtitleText(text) {
    if (!videoEnabled()) return;
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t) return;
    clearTimeout(state.clearTimer);
    if (t === state.lastOrig) return;
    const seq = ++sub.seq;
    state.lastOrig = t;
    hideNativeCaptions();
    renderCurrent(t, null);

    const sameCue = !!(sub.cueText && t.indexOf(sub.cueText) === 0);
    sub.cueText = t;
    clearTimeout(sub.timer);
    sub.timer = setTimeout(() => requestLine(t, seq), sameCue ? 500 : 60);
  }

  function clearCurrentSoon() {
    clearTimeout(state.clearTimer);
    state.clearTimer = setTimeout(() => {
      if (state.ui) state.ui.line.classList.add('hidden');
      state.lastOrig = '';
      sub.cueText = '';        // 下一句按「新的一句」立即翻译
      sub.seq++;
      clearTimeout(sub.timer);
    }, 400);
  }

  /* ---------- YouTube / Bilibili：DOM 观察 ---------- */

  function observeDomSubtitles(site, player) {
    const conf = SUBS[site];
    const container = (conf && player && (player.querySelector(conf.container) || document.querySelector(conf.container))) || null;
    if (container === state.captionContainer) return;
    state.obs?.disconnect();
    if (state.captionContainer) {
      resetCaption();
      restoreNativeCaptions();
    }
    state.obs = null;
    state.captionContainer = container;
    if (!container) return;
    const read = () => {
      const texts = Array.from(container.querySelectorAll(conf.line), (line) => (line.textContent || '').trim()).filter(Boolean);
      if (texts.length) handleSubtitleText(texts.join(' '));
      else if (state.lastOrig) clearCurrentSoon();
    };
    state.obs = new MutationObserver(read);
    state.obs.observe(container, { childList: true, subtree: true, characterData: true });
    read();
  }

  /* ---------- 通用 HTML5：textTrack cuechange ---------- */

  const videoTracks = new Map();
  const hiddenTracks = new Map();

  function restoreTrack(track) {
    const mode = hiddenTracks.get(track);
    hiddenTracks.delete(track);
    if (mode && track.mode === 'hidden') track.mode = mode;
  }

  function removeTrackHooks(video, binding) {
    binding.list.removeEventListener('addtrack', binding.update);
    binding.list.removeEventListener('removetrack', binding.update);
    binding.list.removeEventListener('change', binding.update);
    video.removeEventListener('loadedmetadata', binding.update);
    for (const [track, handler] of binding.listeners) {
      track.removeEventListener('cuechange', handler);
      restoreTrack(track);
    }
    videoTracks.delete(video);
  }

  function syncGenericTracks(videos) {
    const current = new Set(videos);
    for (const [video, binding] of videoTracks) if (!current.has(video)) removeTrackHooks(video, binding);
    for (const video of current) {
      const list = video.textTracks;
      if (!list || videoTracks.has(video)) continue;
      const listeners = new Map();
      const update = () => {
        const tracks = new Set(Array.from(list).filter((track) => ['captions', 'subtitles'].includes(track.kind)));
        for (const [track, handler] of listeners) {
          if (tracks.has(track)) continue;
          track.removeEventListener('cuechange', handler);
          if (hiddenTracks.has(track)) clearCurrentSoon();
          restoreTrack(track);
          listeners.delete(track);
        }
        for (const track of tracks) {
          if (!listeners.has(track)) {
            const handler = () => onCueChange(track);
            listeners.set(track, handler);
            track.addEventListener('cuechange', handler);
          }
          if (track.mode === 'showing' && track.activeCues?.length) onCueChange(track);
          if (track.mode === 'disabled' && hiddenTracks.delete(track)) clearCurrentSoon();
        }
      };
      videoTracks.set(video, { list, listeners, update });
      list.addEventListener('addtrack', update);
      list.addEventListener('removetrack', update);
      list.addEventListener('change', update);
      video.addEventListener('loadedmetadata', update);
      update();
    }
  }

  function onCueChange(tt) {
    if (!videoEnabled()) return;
    if (tt.mode === 'disabled') { hiddenTracks.delete(tt); return; }
    if (tt.mode === 'showing') {
      hiddenTracks.set(tt, tt.mode);
      try { tt.mode = 'hidden'; } catch (e) { /* noop */ } // 由我们的覆盖层接管，避免原文重复
    } else if (!hiddenTracks.has(tt)) return;
    const cues = tt.activeCues;
    if (!cues || !cues.length) { clearCurrentSoon(); return; }
    const parts = [];
    for (let i = 0; i < cues.length; i++) parts.push(cues[i].text || '');
    handleSubtitleText(parts.join(' ').replace(/<[^>]+>/g, ' '));
  }

  /* ============================== 覆盖层 UI（Shadow DOM） ============================== */

  const OVERLAY_CSS = `
    :host {
      all: initial;
      --lf-paper: rgba(250, 245, 234, 0.94);
      --lf-ink: #241f1a;
      --lf-ink-2: #5a5145;
      --lf-ink-3: #8a8071;
      --lf-line: rgba(72, 58, 40, 0.22);
      --lf-seal: #b23a2f;
      --lf-serif: "Songti SC", "Noto Serif SC", "Source Han Serif SC", STSong, SimSun, Georgia, serif;
      font-family: -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: inherit; }

    .wrap {
      position: absolute; left: 0; right: 0;
      bottom: var(--lf-bottom, 76px);
      display: flex; flex-direction: column; align-items: center; gap: 6px;
      pointer-events: none;
    }

    /* ---- 视频字幕（当前行）：一张纸片 ---- */
    .line {
      max-width: 86%;
      background: var(--lf-paper);
      border: 1px solid var(--lf-line);
      border-radius: 6px;
      padding: 8px 14px;
      text-align: center;
      box-shadow: 0 2px 10px rgba(30, 20, 10, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.7);
      animation: lf-vin .18s ease both;
    }
    .line.hidden { display: none; }
    .line .orig {
      font-size: calc(var(--lf-fs, 20px) * 0.78);
      color: var(--lf-ink-2); opacity: 0.85; margin-bottom: 2px;
    }
    .line .orig.hidden { display: none; }
    .line .trans {
      font-size: var(--lf-fs, 20px); font-weight: 600; color: var(--lf-ink);
      font-family: var(--lf-serif);
      letter-spacing: 0.01em;
      word-break: break-word;
    }
    .line .trans.err { color: #8f2c23; font-weight: 400; font-size: calc(var(--lf-fs, 20px) * 0.8); }

    /* ---- 直播滚动字幕 ---- */
    .stack {
      display: flex; flex-direction: column; align-items: center; gap: 4px;
      max-width: 86%;
    }
    .stack .sl {
      background: rgba(250, 245, 234, 0.9);
      border: 1px solid var(--lf-line);
      border-radius: 5px;
      padding: 5px 12px;
      text-align: center;
      box-shadow: 0 1px 6px rgba(30, 20, 10, 0.22);
      animation: lf-vin .18s ease both;
    }
    .stack .sl .so {
      font-size: calc(var(--lf-fs, 20px) * 0.66);
      color: var(--lf-ink-2); opacity: 0.8;
    }
    .stack .sl .so.hidden { display: none; }
    .stack .sl .st.hidden { display: none; }
    .stack .sl .st {
      font-size: calc(var(--lf-fs, 20px) * 0.86);
      font-weight: 600; color: var(--lf-ink);
      font-family: var(--lf-serif);
      word-break: break-word;
    }
    .stack .sl.err .st { color: #8f2c23; font-weight: 400; }
    .stack .sl.hint .st {
      font-weight: 400; color: var(--lf-ink-3); opacity: 0.9;
      font-size: calc(var(--lf-fs, 20px) * 0.72);
      font-family: inherit;
    }
    .stack .sl.old { opacity: 0.62; }
    .stack .sl.old .st { font-size: calc(var(--lf-fs, 20px) * 0.72); }

    /* ---- 直播徽标：一枚小标签 ---- */
    .badge {
      position: absolute; top: 12px; right: 12px;
      display: flex; align-items: center; gap: 7px;
      background: rgba(250, 245, 234, 0.94);
      border: 1px solid var(--lf-line);
      color: var(--lf-ink); font-size: 12px; letter-spacing: 0.06em;
      padding: 5px 6px 5px 11px;
      border-radius: 4px;
      pointer-events: auto;
      box-shadow: 0 1px 8px rgba(30, 20, 10, 0.25), inset 0 1px 0 rgba(255, 255, 255, 0.7);
    }
    .badge.hidden { display: none; }
    .badge .pulse {
      width: 8px; height: 8px; border-radius: 50%;
      background: var(--lf-seal); animation: lf-blink 1.2s ease infinite;
    }
    .badge button {
      border: 1px solid var(--lf-line); background: rgba(72, 58, 40, 0.06); color: var(--lf-ink);
      width: 18px; height: 18px; border-radius: 3px;
      cursor: pointer; font-size: 10px;
      display: flex; align-items: center; justify-content: center;
    }
    .badge button:hover { background: rgba(72, 58, 40, 0.14); }

    @keyframes lf-vin { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
    @keyframes lf-blink { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }
  `;

  /**
   * 把宿主元素变成定位上下文（覆盖层用 absolute 铺满它），并记住原始内联值。
   * 之前只改不还原：停用后页面会莫名多出 position:relative，可能改变站点自己的布局。
   */
  function markPositioned(el) {
    if (!el || el === document.body || !el.style) return;
    if (getComputedStyle(el).position !== 'static') return;
    if (el.__lfPrevPos === undefined) el.__lfPrevPos = el.style.position || '';
    el.style.position = 'relative';
  }

  /** 还原 markPositioned 的改动；只在值仍是「我们设的那个」时回写，不覆盖页面后续改动 */
  function unmarkPositioned(el) {
    if (!el || !el.style || el.__lfPrevPos === undefined) return;
    if (el.style.position === 'relative') el.style.position = el.__lfPrevPos;
    delete el.__lfPrevPos;
  }

  function ensureOverlay(anchor, fixed) {
    if (state.ui) {
      if (state.anchor !== anchor || !state.ui.host.isConnected) mountOverlay(anchor, fixed);
      return state.ui;
    }
    document.querySelectorAll('#lf-video-host').forEach((n) => n.remove());

    const host = document.createElement('div');
    host.id = 'lf-video-host';
    host.setAttribute('data-lf-skip', '1');
    host.style.inset = '0';
    host.style.pointerEvents = 'none';
    host.style.zIndex = '2147483000';

    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>${OVERLAY_CSS}</style>
      <div class="wrap">
        <div class="stack" id="lv-stack"></div>
        <div class="line hidden" id="lv-line">
          <div class="orig hidden" id="lv-orig"></div>
          <div class="trans" id="lv-trans"></div>
        </div>
      </div>
      <div class="badge hidden" id="lv-badge">
        <span class="pulse"></span>直播翻译中
        <button id="lv-stop" title="停止直播翻译">✕</button>
      </div>
    `;

    state.ui = {
      host, root,
      stack: root.getElementById('lv-stack'),
      line: root.getElementById('lv-line'),
      orig: root.getElementById('lv-orig'),
      trans: root.getElementById('lv-trans'),
      badge: root.getElementById('lv-badge'),
      stop: root.getElementById('lv-stop')
    };
    state.ui.stop.addEventListener('click', async (event) => {
      if (!event.isTrusted || !state.live || !state.siteAllowed) return;
      const result = await send({ type: 'lf:stopLive' });
      if (!result?.ok && state.live) renderLiveLine(result?.error || '无法确认直播已停止，请重试', null, true, true);
    });
    // 直播进行中重建覆盖层时（播放器重渲染可能销毁旧覆盖层），徽标保持可见
    if (state.live) state.ui.badge.classList.remove('hidden');

    mountOverlay(anchor, fixed);
    window.addEventListener('resize', sizeFont, { passive: true });
    return state.ui;
  }

  function mountOverlay(anchor, fixed) {
    if (state.anchor !== anchor) unmarkPositioned(state.anchor);
    state.anchor = anchor;
    if (!fixed) markPositioned(anchor);
    state.ui.host.style.position = fixed ? 'fixed' : 'absolute';
    anchor.appendChild(state.ui.host);
    sizeFont();
    state.ro?.disconnect();
    try {
      state.ro = new ResizeObserver(sizeFont);
      state.ro.observe(anchor);
    } catch (e) { /* noop */ }
  }

  function removeOverlay() {
    if (!state.ui) return;
    window.removeEventListener('resize', sizeFont);
    state.ro?.disconnect();
    state.ro = null;
    state.ui.host.remove();
    state.ui = null;
    unmarkPositioned(state.anchor);
    state.anchor = null;
  }

  function sizeFont() {
    if (!state.ui) return;
    const h = (state.anchor && state.anchor.clientHeight) || window.innerHeight || 360;
    const fs = Math.max(14, Math.min(34, Math.round(h * 0.042)));
    const bottom = Math.max(56, Math.round(h * 0.14));
    state.ui.host.style.setProperty('--lf-fs', fs + 'px');
    state.ui.host.style.setProperty('--lf-bottom', bottom + 'px');
  }

  function renderCurrent(orig, trans, isError) {
    if (!state.ui) return;
    const { line, orig: o, trans: t } = state.ui;
    if (!orig && !trans) { line.classList.add('hidden'); return; }
    line.classList.remove('hidden');
    if (bilingual()) { o.classList.remove('hidden'); o.textContent = orig; }
    else o.classList.add('hidden');
    t.classList.toggle('err', !!isError);
    t.textContent = trans != null ? trans : '…';
  }

  /* ============================== 原生字幕隐藏 / 恢复 ============================== */

  function hideNativeCaptions() {
    if (state.hideStyle || !state.site || !SUBS[state.site]) return;
    const sel = SUBS[state.site].native;
    const st = document.createElement('style');
    st.setAttribute('data-lf-skip', '1');
    st.textContent = sel + '{visibility:hidden!important}';
    document.documentElement.appendChild(st);
    state.hideStyle = st;
  }

  function restoreNativeCaptions() {
    if (state.hideStyle) { state.hideStyle.remove(); state.hideStyle = null; }
  }

  /* ============================== 直播字幕 ============================== */

  function liveAnchor() {
    const site = detectSite();
    return findPlayer(site) || document.body;
  }

  function showLiveBadge() {
    const anchor = liveAnchor();
    ensureOverlay(anchor, anchor === document.body);
    if (!state.ui) return;
    state.ui.stack.innerHTML = '';
    state.ui.badge.classList.remove('hidden');
  }

  function hideLiveBadge() {
    if (state.ui) state.ui.badge.classList.add('hidden');
  }

  /** 创建直播字幕行 DOM（.so 原文 + .st 译文两个子节点） */
  function makeLiveRow() {
    const row = document.createElement('div');
    row.className = 'sl';
    const so = document.createElement('div');
    so.className = 'so';
    const st = document.createElement('div');
    st.className = 'st';
    row.appendChild(so);
    row.appendChild(st);
    return row;
  }

  /**
   * 渲染直播字幕行：一条字幕（分片转写结果）一行，
   * 整段显示 + 整段翻译（一段一段）。
   * 提示行（isHint）：独立成行，文本放主文本槽。
   */
  function renderLiveLine(original, translated, isError, isHint) {
    const anchor = liveAnchor();
    ensureOverlay(anchor, anchor === document.body);
    if (!state.ui) return;
    const stack = state.ui.stack;

    // 每条字幕独立成行
    const row = makeLiveRow();
    stack.appendChild(row);

    row.className = 'sl' + (isError ? ' err' : '') + (isHint ? ' hint' : '');

    const so = row.firstChild;
    const st = row.lastChild;
    if (isHint) {
      // 提示/错误信息直接放主文本槽，原文槽隐藏
      so.classList.add('hidden');
      so.textContent = '';
      st.classList.remove('hidden');
      st.textContent = original || '';
    } else {
      so.textContent = original || '';
      so.classList.toggle('hidden', !bilingual());
      if (translated != null) {
        st.classList.remove('hidden');
        st.textContent = translated;
      } else {
        // 无译文：显示占位并标红（isError）
        st.classList.remove('hidden');
        st.textContent = '…';
      }
    }

    // 最多保留 3 行，旧的先行淘汰
    while (stack.children.length > 3) {
      stack.removeChild(stack.firstChild);
    }
    Array.prototype.forEach.call(stack.children, (el, i, arr) => {
      el.classList.toggle('old', i < arr.length - 1);
    });
  }

  /**
   * 深度查找 video 元素：light DOM 直查未命中时，递归 open Shadow Root 与同源 iframe。
   * 背景：不少站点（如 Bilibili 新版播放器 bwp-video / bilibili-player）把 <video>
   * 封装在自定义元素的 Shadow DOM 里，document.querySelectorAll('video') 拿不到；
   * closed Shadow Root 与跨域 iframe 无法访问，由调用方的重试与提示兜底。
   * @param {Document|ShadowRoot} root 起始根节点
   * @param {number} depth 递归深度（防深嵌套失控）
   * @returns {HTMLVideoElement[]}
   */
  function deepFindVideos(root, depth) {
    const out = [];
    if (depth > 5 || !root) return out;
    let all;
    try { all = root.querySelectorAll('*'); } catch (e) { return out; }
    for (let i = 0; i < all.length && out.length < 20; i++) {
      const el = all[i];
      if (el.hasAttribute('data-lf-skip')) continue;
      if (el.tagName === 'VIDEO') { out.push(el); continue; }
      // open Shadow Root 宿主（bwp-video 等自定义元素）：进其内部继续找
      if (el.shadowRoot) {
        for (const v of deepFindVideos(el.shadowRoot, depth + 1)) {
          if (out.length >= 20) break;
          out.push(v);
        }
      }
      // 同源 iframe（跨域 contentDocument 为 null，自然跳过）
      if (el.tagName === 'IFRAME' && el.contentDocument) {
        for (const v of deepFindVideos(el.contentDocument, depth + 1)) {
          if (out.length >= 20) break;
          out.push(v);
        }
      }
    }
    return out;
  }

  /** 深查结果缓存（限频：light DOM 无视频时最多每 2 秒全量深查一次，避免大页面反复遍历） */
  const deepVideos = { at: 0, list: [] };

  /** 找页面主视频元素（面积最大者，即直播播放器；含 Shadow DOM / 同源 iframe 内的视频） */
  function findMainVideo() {
    let vids = Array.from(document.querySelectorAll('video'));
    if (!vids.length) {
      // light DOM 无 video：深查 Shadow DOM / 同源 iframe（限频 2s）
      const now = Date.now();
      if (now - deepVideos.at > 2000) {
        deepVideos.at = now;
        deepVideos.list = deepFindVideos(document, 0);
      }
      vids = deepVideos.list;
    }
    return largestVideo(vids);
  }

  function largestVideo(vids) {
    if (!vids.length) return null;
    let best = null, bestArea = 0;
    for (const v of vids) {
      const r = v.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea && r.width > 100) { best = v; bestArea = area; }
    }
    return best || vids[0];
  }

  const videoSync = LF_CREATE_VIDEO_SYNC({ findMainVideo, onError: (message) => {
    if (state.live && state.siteAllowed) renderLiveLine(message, null, true, true);
  } });

  /* ============================== 字幕定时上屏（同步延迟对齐） ============================== */

  const pendingCaptions = []; // { timer }：等待展示时刻的字幕

  /** 清空待展示字幕（启停直播时调用） */
  function clearPendingCaptions() {
    pendingCaptions.forEach((e) => clearTimeout(e.timer));
    pendingCaptions.length = 0;
  }

  function endLiveVideo() {
    state.live = false;
    state.gen = null;
    state.playbackDelayMs = 0;
    videoSync.stop();
    clearPendingCaptions();
    hideLiveBadge();
    if (state.ui) state.ui.stack.replaceChildren();
    if (!videoEnabled()) removeOverlay();
  }

  /**
   * 处理一条直播字幕：若开了同步延迟，按「语音发生时刻 + 延迟」定时上屏；
   * 无延迟或时刻已过则立即上屏。运行提示（liveNotice）不参与定时。
   * 每条字幕（分片转写结果）独立成行：整段显示、整段翻译。
   */
  function handleLiveCaption(msg) {
    const N = state.playbackDelayMs;
    const render = () => {
      // 无译文（translated=null）标红占位
      renderLiveLine(msg.original, msg.translated, msg.translated == null, false);
    };
    if (!(N > 0)) { render(); return; }
    const wait = (msg.speechAt || Date.now()) + N - Date.now();
    if (wait <= 0) { render(); return; }
    const entry = { timer: null };
    entry.timer = setTimeout(() => {
      const i = pendingCaptions.indexOf(entry);
      if (i >= 0) pendingCaptions.splice(i, 1);
      render();
    }, wait);
    pendingCaptions.push(entry);
    console.log('[LF-LIVE] 字幕延迟排队：' + Math.round(wait) + 'ms 后上屏（对齐 ' + (N / 1000) + 's 同步延迟）');
  }

  /* ============================== 消息 ============================== */

  chrome.runtime.onMessage.addListener((msg, sender, resp) => {
    if (!msg || !msg.type || !state.siteAllowed) return false;
    switch (msg.type) {
      case 'lf:liveStarted':
        videoSync.stop();
        state.live = true;
        state.gen = msg.gen;
        state.playbackDelayMs = msg.playbackDelayMs || 0;
        clearPendingCaptions();
        console.log('[LF-LIVE] liveStarted：覆盖层与徽标已就绪，等待音频分片…');
        showLiveBadge();
        renderLiveLine('正在监听本页声音，稍候出现字幕…', null, false, true);
        if (msg.syncVideo && state.playbackDelayMs > 0) {
          videoSync.start(state.playbackDelayMs, msg.videoDelayTrimMs || 0);
        }
        resp({ ok: true });
        return false;
      case 'lf:liveCaption':
        if (!state.live || msg.gen !== state.gen) { resp({ ok: true }); return false; }
        handleLiveCaption(msg); // 内部按「语音时刻 + 同步延迟」定时上屏
        resp({ ok: true });
        return false;
      case 'lf:liveNotice':
        // 转写/转码的运行状态与错误提示，直接显示在字幕区，避免"只有徽标没有字"
        if (!state.live || state.gen !== msg.gen) return false;
        renderLiveLine(msg.text || '', null, msg.level === 'error', true);
        resp({ ok: true });
        return false;
      case 'lf:liveEnd':
        if (state.gen && msg.gen && msg.gen !== state.gen) return false;
        console.log('[LF-LIVE] liveEnd：直播翻译已停止');
        endLiveVideo();
        if (msg.error) renderLiveLine(msg.error, null, true, true);
        resp({ ok: true });
        return false;
      default:
        return false;
    }
  });

  /* ============================== 启停 ============================== */

  function refreshPlayers() {
    if (!videoEnabled()) return;
    const site = detectSite();
    const videos = document.querySelectorAll('video');
    const mainVideo = largestVideo(videos);
    let player = findPlayer(site, mainVideo);
    if (!player && SUBS[site] && document.querySelector(SUBS[site].container)) {
      // 已找到站点字幕的页面才深查嵌入播放器，普通页面无需遍历整棵树。
      player = findPlayer(site, largestVideo(deepFindVideos(document, 0)));
    }
    if (site !== state.site || player !== state.player || mainVideo !== state.mainVideo) {
      resetCaption();
      restoreNativeCaptions();
    }
    state.site = site;
    state.player = player;
    state.mainVideo = mainVideo;
    if (player) ensureOverlay(player, player === document.body);
    else if (state.live) ensureOverlay(document.body, true);
    else removeOverlay();
    observeDomSubtitles(site, player);
    syncGenericTracks(site === 'generic' && mainVideo ? [mainVideo] : []);
  }

  function isMediaChange(node) {
    return node.nodeType === 1 && !node.hasAttribute('data-lf-skip')
      && (node.matches(MEDIA_SELECTOR) || !!node.querySelector(MEDIA_SELECTOR));
  }

  function schedulePlayerRefresh() {
    if (state.discoveryTimer !== null) return;
    state.discoveryTimer = setTimeout(() => {
      state.discoveryTimer = null;
      refreshPlayers();
    }, 40);
  }

  function onVideoMetadata(event) {
    if (event.target.tagName === 'VIDEO' && event.target.isConnected) schedulePlayerRefresh();
  }

  function start() {
    state.discoveryObserver = new MutationObserver((records) => {
      if (state.player?.isConnected === false || state.mainVideo?.isConnected === false
        || state.captionContainer?.isConnected === false || state.ui?.host.isConnected === false) {
        schedulePlayerRefresh();
        return;
      }
      for (const { addedNodes, removedNodes } of records) {
        if (Array.prototype.some.call(addedNodes, isMediaChange) || Array.prototype.some.call(removedNodes, isMediaChange)) {
          schedulePlayerRefresh();
          return;
        }
      }
    });
    state.discoveryObserver.observe(document.documentElement, { childList: true, subtree: true });
    document.addEventListener('loadedmetadata', onVideoMetadata, true);
    refreshPlayers();
  }

  function stop() {
    state.discoveryObserver?.disconnect();
    state.discoveryObserver = null;
    clearTimeout(state.discoveryTimer);
    state.discoveryTimer = null;
    document.removeEventListener('loadedmetadata', onVideoMetadata, true);
    syncGenericTracks([]);
    state.obs?.disconnect();
    state.obs = null;
    state.captionContainer = null;
    state.player = null;
    state.mainVideo = null;
    restoreNativeCaptions();
    // 直播进行中时保留覆盖层（徽标/滚动字幕还在用）
    if (!state.live) removeOverlay();
  }

  /* ============================== 调试钩子 ============================== */

  window.__LF_SYNC_DEBUG__ = () => JSON.stringify({ ...videoSync.status(), pendingCaptions: pendingCaptions.length });

  /* ============================== 初始化 ============================== */

  async function init() {
    const result = await send({ type: 'lf:getSettings' });
    if (!state.settings && result && result.ok) applySettings(result.settings);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
