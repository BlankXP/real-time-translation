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
    const previousProfile = captionProfile(state.settings);
    const previousStyle = bilingual();
    state.settings = LF_MERGE(LF_DEFAULTS, settings);
    state.siteAllowed = !LF_IS_BLOCKED_SITE(state.settings, location.hostname);
    if (!state.siteAllowed) endLiveVideo();
    const enabled = videoEnabled();
    const refresh = previousProfile !== captionProfile(state.settings) || previousStyle !== bilingual();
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

  function captionProfile(settings) {
    if (!settings) return '';
    const providers = (settings.providers || []).filter((provider) => provider.enabled !== false);
    const active = providers.find((provider) => provider.id === settings.activeProviderId) || providers[0] || {};
    return JSON.stringify([settings.sourceLang, settings.targetLang, active.id, active.type, active.baseUrl,
      active.model, active.plan, active.temperature, active.promptTemplate, settings.advanced?.cacheEnabled]);
  }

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
    state.ui.stop.addEventListener('click', () => { send({ type: 'lf:stopLive' }); });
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

  /* ============================== 画面同步（视频延迟覆盖层） ============================== */
  /*
   * 原理：页面播放器的 <video> 元素调用 captureStream() 获取其媒体流（解码帧，
   * 非屏幕像素——不受遮挡影响、无回环），MediaRecorder 以 1 秒分片录制，
   * 分片在队列中滞留 N 秒后喂给 MediaSource，由覆盖层 <video> 延迟重放。
   * 覆盖层精确覆盖原视频矩形（原视频保持播放，仅被遮住；控制条在其上层仍可用）。
   * 声音由 offscreen 的 DelayNode 同步延迟；字幕按 speechAt+N 定时 —— 三者对齐。
   */

  const sync = {
    active: false,
    delayMs: 0,
    anchor: null, host: null, video: null,   // 覆盖层宿主与视频
    srcVideo: null, stream: null, rec: null, // 原视频与其媒体流、录制器
    queue: [],        // [{at, data}] 已录制、尚未放行的分片
    appendQueue: [],  // 待追加进 MSE 的分片
    appending: false,
    ms: null, sb: null, url: '',
    mime: '', appended: 0, appendRetries: 0,
    recStartWall: 0,  // 录制起点的墙钟时间（实测画面延迟 = now - (recStartWall + currentTime)）
    videoBps: 2500000, // 录制码率（按源分辨率动态设定）
    findRetries: 0,    // 「未找到视频元素」重试计数（日志节流用）
    pumpTimer: null, evictTimer: null, posTimer: null, stallTimer: null, retryTimer: null,
    ro: null
  };

  /**
   * 选取 Recorder 与 MSE 均支持的视频编码（webm 容器）。
   * VP8 优先：软编码速度显著快于 VP9，长时间实时编码更稳（VP9 过载丢帧会引发卡顿）。
   */
  function pickSyncMime() {
    const cands = ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm'];
    for (const m of cands) {
      try {
        if (MediaRecorder.isTypeSupported(m) && MediaSource.isTypeSupported(m)) return m;
      } catch (e) { /* noop */ }
    }
    return '';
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

  /** 覆盖层视频对齐原视频矩形（相对宿主坐标系） */
  function positionSyncVideo() {
    if (!sync.active || !sync.host || !sync.srcVideo || !sync.video) return;
    try {
      const vr = sync.srcVideo.getBoundingClientRect();
      const hr = sync.host.getBoundingClientRect();
      const v = sync.video;
      v.style.left = (vr.left - hr.left) + 'px';
      v.style.top = (vr.top - hr.top) + 'px';
      v.style.width = vr.width + 'px';
      v.style.height = vr.height + 'px';
    } catch (e) { /* noop */ }
  }

  /** 确保 MSE 与 SourceBuffer 就绪（懒初始化，返回 Promise） */
  function ensureSyncMSE() {
    if (sync.sb) return Promise.resolve();
    if (!sync.ms) {
      sync.ms = new MediaSource();
      sync.url = URL.createObjectURL(sync.ms);
      sync.video.src = sync.url;
      sync.ms.addEventListener('sourceopen', () => {
        try {
          sync.sb = sync.ms.addSourceBuffer(sync.mime || 'video/webm');
          sync.sb.mode = 'segments';
        } catch (e) {
          console.log('[LF-SYNC] addSourceBuffer 失败');
        }
      }, { once: true });
      sync.video.play().catch(() => { /* noop */ });
    }
    return new Promise((resolve) => {
      const t0 = Date.now();
      const check = () => {
        if (sync.sb || !sync.active || Date.now() - t0 > 5000) resolve();
        else setTimeout(check, 100);
      };
      check();
    });
  }

  /**
   * 追加一个分片到 SourceBuffer。
   * 关键：分片永不丢弃——SourceBuffer 正在更新（常见于 evict 的 remove 进行中）时
   * appendBuffer 会抛 InvalidStateError，若吞掉该分片将造成时间戳跳变 + 编码参考链
   * 断裂（后续 P 帧找不到参考帧 → 画面撕裂花屏）。此处返回 'retry' 由调用方重新入队。
   * @returns {Promise<'ok'|'retry'|'skip'>}
   */
  function appendSyncOne(blob) {
    return new Promise((resolve) => {
      const sb = sync.sb;
      if (!sb || !sync.active) { resolve('skip'); return; }
      // 正在更新：等 updateend 后重试（1 秒安全阀）
      if (sb.updating) {
        const onUpdateEnd = () => { sb.removeEventListener('updateend', onUpdateEnd); resolve('retry'); };
        sb.addEventListener('updateend', onUpdateEnd);
        setTimeout(() => { sb.removeEventListener('updateend', onUpdateEnd); resolve('retry'); }, 1000);
        return;
      }
      let settled = false;
      let timer = 0;
      // 必须保存同一个函数引用再移除：匿名箭头函数无法 removeEventListener，
      // 每片泄漏 2 个监听器，直播一小时后 updateend 要遍历数千个死回调。
      const finish = (r) => {
        if (settled) return;
        settled = true;
        sb.removeEventListener('updateend', onUpdateEnd);
        sb.removeEventListener('error', onError);
        if (timer) clearTimeout(timer);
        resolve(r);
      };
      const onUpdateEnd = () => finish('ok');
      const onError = () => finish('retry');
      sb.addEventListener('updateend', onUpdateEnd);
      sb.addEventListener('error', onError);
      timer = setTimeout(() => finish('retry'), 3000); // 异常卡住时重试，不丢分片
      blob.arrayBuffer().then((buf) => {
        try { sb.appendBuffer(buf); }
        catch (e) {
          // 抛错（updating 竞态等）：重试而非丢弃，避免撕裂
          finish('retry');
        }
      }).catch(() => finish('retry'));
    });
  }

  /** 串行消费追加队列（'retry' 的分片回到队首，等下一轮泵再试） */
  async function drainSyncAppends() {
    if (sync.appending || !sync.appendQueue.length) return;
    sync.appending = true;
    try {
      while (sync.appendQueue.length && sync.active) {
        await ensureSyncMSE();
        if (!sync.sb) break;
        const blob = sync.appendQueue.shift();
        const r = await appendSyncOne(blob);
        if (r === 'retry') {
          sync.appendQueue.unshift(blob); // 放回队首，保持顺序
          sync.appendRetries = (sync.appendRetries || 0) + 1;
          if (sync.appendRetries === 20 || sync.appendRetries % 200 === 0) {
            console.log('[LF-SYNC] appendBuffer 持续重试中（已 ' + sync.appendRetries + ' 次，分片未丢弃）');
          }
          break; // 本轮结束，等 pumpTimer 下个 tick 再试
        }
        sync.appended++;
      }
    } finally {
      sync.appending = false;
    }
  }

  /**
   * 追加队列上限（片）。MSE 永久性失败（编码器异常 / 资源耗尽）时，appendBuffer 每轮只
   * 退一片、ondataavailable 却每秒灌一片，队列（每片 ~0.5-1MB）会无限膨胀。
   * 超限即熔断画面同步 —— 保住声音与字幕，好过把整个标签页拖到 OOM。
   */
  const SYNC_APPEND_MAX = 30;

  /** 定时泵：放行滞留满 N 秒的分片进 MSE（150ms 间隔，降低一次放行多片的突发） */
  function pumpSyncQueue() {
    if (!sync.active) return;
    const now = Date.now();
    while (sync.queue.length && now - sync.queue[0].at >= sync.delayMs) {
      sync.appendQueue.push(sync.queue.shift().data);
    }
    if (sync.appendQueue.length > SYNC_APPEND_MAX) {
      console.warn('[LF-SYNC] 追加队列积压 ' + sync.appendQueue.length + ' 片，判定 MSE 已不可用，停用画面同步');
      // 提示失败也必须保证熔断先发生，否则这个 150ms 定时器会一直重复抛错
      try { renderLiveLine('画面同步已停用（视频解码异常）；字幕不受影响，声音延迟仍生效', null, false, true); } catch (e) { /* noop */ }
      stopSyncVideo();
      return;
    }
    drainSyncAppends();
  }

  /**
   * 定期回收已播放的缓冲（防 SourceBuffer 撑满）。
   * 与追加协调：追加队列为空时才执行 remove（remove 期间 updating 会阻塞 appendBuffer，
   * 虽有重试兜底，仍以不竞争为上）；删除幅度温和，保留最近 5 秒已播数据。
   */
  function evictSyncBuffer() {
    const sb = sync.sb;
    if (!sb || sb.updating || sync.appendQueue.length || sync.appending) return; // 追加优先
    if (!sync.video || !sync.video.currentTime) return;
    try { sb.remove(0, Math.max(0, sync.video.currentTime - 5)); } catch (e) { /* noop */ }
  }

  /**
   * stall 看门狗：覆盖层视频缓冲耗尽定格（readyState 低）且缓冲已有新数据 →
   * 跳到缓冲尾部附近恢复播放（丢 <1 秒内容，优于无限定格）；
   * 播放持续落后缓冲尾部（帧率抖动累积）→ 短时 1.02 倍速追赶，追上后回 1.0。
   */
  function watchSyncStall() {
    const v = sync.video;
    if (!sync.active || !v || !v.buffered || !v.buffered.length) return;
    const end = v.buffered.end(v.buffered.length - 1);
    if (v.readyState <= 2 && end - v.currentTime > 1.5) {
      // 缓冲就绪但播放停滞：跳到尾部前 0.3 秒恢复
      try {
        v.currentTime = Math.max(v.buffered.start(v.buffered.length - 1), end - 0.3);
        console.log('[LF-SYNC] stall 恢复：跳至 ' + v.currentTime.toFixed(1) + 's（缓冲尾部 ' + end.toFixed(1) + 's）');
      } catch (e) { /* noop */ }
    } else if (v.readyState >= 3 && end - v.currentTime > 2.5) {
      if (v.playbackRate === 1) {
        v.playbackRate = 1.02; // 微速追赶，避免停顿累积
        console.log('[LF-SYNC] 播放落后缓冲 ' + (end - v.currentTime).toFixed(1) + 's，1.02x 追赶中');
      }
    } else if (v.playbackRate !== 1) {
      v.playbackRate = 1; // 追上了，恢复正常速
    }
  }

  /** 视频轨道结束（换清晰度/换元素）→ 重建同步链路（保留当前实际队列延迟） */
  function rebuildSync() {
    if (!sync.active) return;
    console.log('[LF-SYNC] 视频轨道结束（换源/换清晰度），2 秒后重建画面同步');
    const delay = sync.delayMs; // 已含 trim 的实际队列延迟，重建时沿用
    stopSyncVideo();
    sync.retryTimer = setTimeout(() => {
      if (state.live) startSyncVideo(delay);
    }, 2000);
  }

  /**
   * 启动画面同步：captureStream → MediaRecorder(1s 分片) → N 秒队列 → MSE 覆盖层重放。
   * @param {number} baseDelayMs 基础延迟毫秒数（= playbackDelayMs）
   * @param {number} [trimMs] 画面延迟微调（videoDelayTrimMs，±3s）：
   *                          画面链路固有延迟比声音链路多，负值让画面提前补偿
   */
  function startSyncVideo(baseDelayMs, trimMs) {
    // 队列延迟 = 基础延迟 + 微调；下限 1s（MSE 1 秒分片的最小可行缓冲）
    const delayMs = Math.max(1000, baseDelayMs + (trimMs || 0));
    if (sync.active || !(delayMs > 0)) return;
    const v = findMainVideo();
    if (!v) {
      // 深查也未见（closed Shadow Root / 跨域 iframe / 尚未加载）：日志节流，避免每 2 秒刷屏
      sync.findRetries = (sync.findRetries || 0) + 1;
      if (sync.findRetries <= 3 || sync.findRetries % 15 === 0) {
        console.log('[LF-SYNC] 未找到视频元素（第 ' + sync.findRetries + ' 次，可能位于受保护的播放器内或尚未加载），'
          + '2 秒后重试；声音与字幕不受影响');
      }
      sync.retryTimer = setTimeout(() => { if (state.live) startSyncVideo(baseDelayMs, trimMs); }, 2000);
      return;
    }
    sync.findRetries = 0;
    let stream = null;
    try {
      const cap = v.captureStream || v.webkitCaptureStream;
      if (!cap) throw new Error('浏览器不支持 captureStream');
      stream = cap.call(v);
    } catch (e) {
      console.log('[LF-SYNC] captureStream 失败（视频可能受保护）');
      return;
    }
    const track = stream && stream.getVideoTracks()[0];
    if (!track) {
      console.log('[LF-SYNC] 视频流无视频轨，2 秒后重试');
      sync.retryTimer = setTimeout(() => { if (state.live) startSyncVideo(baseDelayMs, trimMs); }, 2000);
      return;
    }

    sync.active = true;
    sync.delayMs = delayMs;
    sync.srcVideo = v;
    sync.stream = stream;
    sync.mime = pickSyncMime();
    sync.recStartWall = Date.now();

    // 覆盖层宿主：挂在原视频的父元素、紧随其后插入。
    // 关键：不靠 z-index 压制（Twitch 等站点的控制条 z-index 为 auto/0，若覆盖层用更高
    // z-index 会视觉遮挡控制条）；同层级下 DOM 顺序后者绘制在上——紧随原视频即可盖住它，
    // 而控制条等后续兄弟元素仍在覆盖层之上。z-index 与原视频取同值（同值时 DOM 序决胜）。
    const anchor = v.parentElement || liveAnchor();
    const host = document.createElement('div');
    host.id = 'lf-sync-host';
    host.setAttribute('data-lf-skip', '1');
    host.style.position = 'absolute';
    host.style.inset = '0';
    try {
      const vz = getComputedStyle(v).zIndex;
      if (vz && vz !== 'auto') host.style.zIndex = vz; // 同值 + DOM 序在后 → 必盖住原视频
    } catch (e) { /* noop */ }
    host.style.pointerEvents = 'none';
    host.style.overflow = 'hidden';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        video { position: absolute; object-fit: contain; background: #000; }
      </style>
      <video id="sv" muted autoplay playsinline></video>
    `;
    anchor.insertBefore(host, v.nextSibling);
    sync.anchor = anchor;
    sync.host = host;
    sync.video = root.getElementById('sv');

    // 轨道结束（换源）→ 重建
    track.addEventListener('ended', rebuildSync);

    // 仅录制视频轨（声音由 offscreen 延迟回放，避免双声）
    const vOnly = new MediaStream();
    vOnly.addTrack(track);
    // 码率按源分辨率动态设定：1080p≈8Mbps / 720p≈3.5Mbps（覆盖 60fps 高运动画面，
    // 码率不足会产生块效应——高运动场景的"撕裂感"多源于此）；上限 10Mbps
    const vw = v.videoWidth || 1280, vh = v.videoHeight || 720;
    sync.videoBps = Math.min(10000000, Math.max(2500000, Math.round(vw * vh * 3.8)));
    try {
      sync.rec = sync.mime
        ? new MediaRecorder(vOnly, { mimeType: sync.mime, videoBitsPerSecond: sync.videoBps })
        : new MediaRecorder(vOnly);
    } catch (e) {
      console.log('[LF-SYNC] MediaRecorder 创建失败');
      stopSyncVideo();
      return;
    }
    sync.rec.ondataavailable = (e) => {
      if (e.data && e.data.size && sync.active) sync.queue.push({ at: Date.now(), data: e.data });
    };
    sync.rec.start(1000); // 每秒一片（首片含容器头，可独立喂 MSE）

    // 泵 / 缓冲回收 / stall 看门狗 / 位置跟随
    sync.pumpTimer = setInterval(pumpSyncQueue, 150);
    sync.evictTimer = setInterval(evictSyncBuffer, 15000);
    sync.stallTimer = setInterval(watchSyncStall, 1000);
    positionSyncVideo();
    try {
      sync.ro = new ResizeObserver(positionSyncVideo);
      sync.ro.observe(v);
      if (anchor !== document.body) sync.ro.observe(anchor);
    } catch (e) { /* noop */ }
    window.addEventListener('resize', positionSyncVideo);
    document.addEventListener('fullscreenchange', positionSyncVideo);
    sync.posTimer = setInterval(positionSyncVideo, 2000); // 兜底轮询

    const trimInfo = (trimMs || 0) ? '，微调 ' + ((trimMs > 0 ? '+' : '') + (trimMs / 1000) + 's') : '';
    console.log('[LF-SYNC] 画面同步已启动：画面队列延迟 ' + (delayMs / 1000) + 's' + trimInfo
      + '（声音延迟 ' + (baseDelayMs / 1000) + 's；对照口型可调「画面延迟微调」）');
  }

  /** 停止画面同步并清理（原视频全程未被修改，移除覆盖层即恢复） */
  function stopSyncVideo() {
    clearTimeout(sync.retryTimer);
    sync.findRetries = 0; // 重置「未找到视频」重试计数（下次启动从头计）
    if (!sync.active) return;
    sync.active = false;
    clearInterval(sync.pumpTimer); clearInterval(sync.evictTimer); clearInterval(sync.posTimer);
    clearInterval(sync.stallTimer);
    if (sync.ro) { try { sync.ro.disconnect(); } catch (e) { /* noop */ } sync.ro = null; }
    window.removeEventListener('resize', positionSyncVideo);
    document.removeEventListener('fullscreenchange', positionSyncVideo);
    try { if (sync.rec && sync.rec.state !== 'inactive') sync.rec.stop(); } catch (e) { /* noop */ }
    if (sync.stream) sync.stream.getTracks().forEach((track) => track.stop());
    try { if (sync.video && sync.video.playbackRate !== 1) sync.video.playbackRate = 1; } catch (e) { /* noop */ }
    try { if (sync.sb) sync.sb.abort(); } catch (e) { /* noop */ }
    try { if (sync.ms) sync.ms.endOfStream(); } catch (e) { /* noop */ }
    if (sync.url) { try { URL.revokeObjectURL(sync.url); } catch (e) { /* noop */ } }
    if (sync.host) { try { sync.host.remove(); } catch (e) { /* noop */ } }
    sync.host = null; sync.video = null; sync.srcVideo = null; sync.stream = null;
    sync.rec = null; sync.ms = null; sync.sb = null; sync.url = '';
    sync.queue = []; sync.appendQueue = []; sync.appending = false; sync.appended = 0; sync.appendRetries = 0;
    console.log('[LF-SYNC] 画面同步已停止');
  }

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
    stopSyncVideo();
    clearPendingCaptions();
    hideLiveBadge();
    if (state.ui) state.ui.stack.replaceChildren();
  }

  /**
   * 处理一条直播字幕：若开了同步延迟，按「语音发生时刻 + 延迟」定时上屏；
   * 无延迟或时刻已过则立即上屏。运行提示（liveNotice）不参与定时。
   * 每条字幕（分片转写结果）独立成行：整段显示、整段翻译。
   */
  function handleLiveCaption(msg) {
    const N = (state.settings && state.settings.voice && state.settings.voice.playbackDelayMs) || 0;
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
        state.live = true;
        state.gen = msg.gen;
        clearPendingCaptions();
        console.log('[LF-LIVE] liveStarted：覆盖层与徽标已就绪，等待音频分片…');
        showLiveBadge();
        renderLiveLine('正在监听本页声音，稍候出现字幕…', null, false, true);
        // 开启「同步画面」且有延迟时，启动视频延迟覆盖层（修改设置需重开直播生效）
        {
          const vv = (state.settings && state.settings.voice) || {};
          if (vv.syncVideo && (vv.playbackDelayMs || 0) > 0) {
            startSyncVideo(vv.playbackDelayMs, vv.videoDelayTrimMs || 0);
          }
        }
        resp({ ok: true });
        return false;
      case 'lf:liveCaption':
        // 不在这里置 live=true：停止后迟到的字幕会把状态改回去，徽标/按钮随之错乱。
        // 直播标记只由 lf:liveStarted / lf:liveEnd / lf:liveError 维护。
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
    syncGenericTracks(site === 'generic' ? videos : []);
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

  /** 画面同步状态（隔离世界内可调）：window.__LF_SYNC_DEBUG__() */
  window.__LF_SYNC_DEBUG__ = () => JSON.stringify({
    active: sync.active,
    delayMs: sync.delayMs,
    queued: sync.queue.length,
    appending: sync.appendQueue.length,
    appended: sync.appended,
    appendRetries: sync.appendRetries, // appendBuffer 冲突重试次数（非零属正常，分片未丢）
    videoBps: sync.videoBps,
    pendingCaptions: pendingCaptions.length,
    // 实测画面延迟：now - (录制起点 + 播放位置) = 分片滞留 + 链路固有延迟（分片/MSE/解码）
    // 与声音延迟相减即「画面-声音」偏差，可直接作为「画面延迟微调」的参考值
    measuredVideoDelayMs: (sync.active && sync.video && sync.recStartWall)
      ? Math.round(Date.now() - (sync.recStartWall + sync.video.currentTime * 1000))
      : null,
    overlayVideo: sync.video ? {
      readyState: sync.video.readyState,
      paused: sync.video.paused,
      currentTime: +sync.video.currentTime.toFixed(1),
      buffered: (sync.video.buffered && sync.video.buffered.length)
        ? [+(sync.video.buffered.start(0)).toFixed(1), +(sync.video.buffered.end(0)).toFixed(1)]
        : null
    } : null,
    srcVideo: sync.srcVideo ? {
      readyState: sync.srcVideo.readyState,
      paused: sync.srcVideo.paused,
      currentTime: +sync.srcVideo.currentTime.toFixed(1)
    } : null
  });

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
