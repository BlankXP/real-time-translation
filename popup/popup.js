/* BPFlow — Popup 逻辑 */
/* global LF, LF_DEFAULTS, LF_MERGE, LF_DOM */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const els = {
    previewBadge: $('preview-badge'),
    btnOptions: $('btn-options'),
    toggleCard: $('toggle-card'),
    btnToggle: $('btn-toggle'),
    toggleSub: $('toggle-sub'),
    selSource: $('sel-source'),
    selTarget: $('sel-target'),
    btnSwap: $('btn-swap'),
    segMode: $('seg-mode'),
    selEngine: $('sel-engine'),
    engineHint: $('engine-hint'),
    btnManage: $('btn-manage'),
    pageHint: $('page-hint'),
    liveCard: $('live-card'),
    btnLive: $('btn-live'),
    liveSub: $('live-sub'),
    ver: $('ver')
  };

  const state = { settings: null, tab: null, pageOn: false, pageAvailable: true, live: false, liveErr: '', liveStarting: false };
  let liveAction = 0;

  /* ---------- 与后台通信 ---------- */

  // 转义与消息发送各只有一份实现（shared/dom-utils.js）
  const { esc, send } = LF_DOM;

  async function refreshLiveState() {
    if (window.__LF_PREVIEW__ || !state.tab || state.tab.id == null) return;
    const r = await send({ type: 'lf:liveStatus', tabId: state.tab.id });
    state.live = !!(r && r.live);
    syncLiveUI();
  }

  function syncLiveUI() {
    els.liveCard.classList.toggle('on', !!state.live);
    els.btnLive.textContent = state.liveStarting ? '取消启动' : state.live ? '停止' : '开始';
    els.liveSub.textContent = state.liveErr
      || (state.liveStarting ? '正在启动音频捕获…' : state.live ? '正在转写本页声音…' : '捕获本页声音 → 实时转写翻译');
  }

  /* ---------- 初始化 ---------- */

  async function init() {
    if (window.__LF_PREVIEW__) els.previewBadge.classList.remove('hidden');

    try { els.ver.textContent = chrome.runtime.getManifest().version; } catch (e) { /* noop */ }

    // 只取公开设置（不含 apiKey，密钥在 storage.local 由后台合并使用）
    const pub = await send({ type: 'lf:getSettings' });
    state.settings = LF_MERGE(LF_DEFAULTS, (pub && pub.ok && pub.settings) ? pub.settings : {});

    // 当前标签页与翻译状态
    if (window.__LF_PREVIEW__) {
      state.pageAvailable = true; // 预览模式：仅展示交互
    } else {
      try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      state.tab = tabs && tabs[0];
      if (state.tab && state.tab.id != null) {
        const status = await new Promise((resolve) => {
          try {
            chrome.tabs.sendMessage(state.tab.id, { type: 'lf:status' }, (r) => {
              void chrome.runtime.lastError;
              resolve(r || null);
            });
          } catch (e) { resolve(null); }
        });
        if (status && status.ok) {
          state.pageOn = status.on;
          state.pageAvailable = true;
        } else {
          state.pageAvailable = false;
          if (status && status.error) els.pageHint.textContent = status.error;
        }
      } else {
        state.pageAvailable = false;
      }
    } catch (e) {
      state.pageAvailable = false;
    }
    }

    buildLangSelects();
    buildEngineSelect();
    syncUI();
    await refreshLiveState();

    if (!state.pageAvailable) {
      els.btnToggle.disabled = true;
      els.pageHint.classList.remove('hidden');
    }

    bindEvents();

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync' || !changes.settings) return;
      state.settings = LF_MERGE(LF_DEFAULTS, changes.settings.newValue || {});
      syncUI();
    });
  }

  /* ---------- 下拉构建 ---------- */

  function buildLangSelects() {
    const all = [].concat(LF.LANGS, state.settings.customLangs || []);
    const name = (c) => { const l = all.find((x) => x.code === c); return l ? (l.name || l.label) : c; };
    const opt = (c) => '<option value="' + esc(c) + '">' + esc(name(c)) + '</option>';

    // 源语言：auto + 全部
    els.selSource.innerHTML = all.map((l) => opt(l.code)).join('');

    // 目标语言：常用优先，其余折叠在后面
    const quick = (state.settings.quickLangs || []).filter((c) => c !== 'auto' && all.some((l) => l.code === c));
    if (!quick.includes(state.settings.targetLang)) quick.unshift(state.settings.targetLang);
    const rest = all.filter((l) => l.code !== 'auto' && !quick.includes(l.code));
    let html = quick.map(opt).join('');
    if (rest.length) {
      html += '<option disabled value="__sep__">────────</option>' + rest.map((l) => opt(l.code)).join('');
    }
    els.selTarget.innerHTML = html;
  }

  function buildEngineSelect() {
    const enabled = (state.settings.providers || []).filter((p) => p.enabled !== false);
    els.selEngine.innerHTML = enabled.map((p) =>
      '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>'
    ).join('');
    if (!enabled.some((p) => p.id === state.settings.activeProviderId) && enabled.length) {
      state.settings.activeProviderId = enabled[0].id;
    }
    const prov = enabled.find((p) => p.id === state.settings.activeProviderId);
    if (prov) {
      const meta = LF.ENGINES[prov.type] || {};
      els.engineHint.innerHTML = esc(meta.desc || '') + (prov.model ? ' · <b>' + esc(prov.model) + '</b>' : '');
    } else {
      els.engineHint.textContent = '尚未启用任何引擎，请到设置中配置';
    }
  }

  /* ---------- UI 同步 ---------- */

  function syncUI() {
    const s = state.settings;
    els.selSource.value = s.sourceLang || 'auto';
    els.selTarget.value = s.targetLang || 'zh-CN';
    els.selEngine.value = s.activeProviderId || '';
    els.segMode.querySelectorAll('button').forEach((b) => {
      b.classList.toggle('active', b.dataset.v === s.displayMode);
    });
    els.btnToggle.setAttribute('aria-checked', String(!!state.pageOn));
    els.toggleCard.classList.toggle('on', !!state.pageOn);
    els.toggleSub.textContent = state.pageOn
      ? '本页已开启 · 点击还原原文'
      : '点击开启，再次点击还原';
  }

  /* ---------- 事件 ---------- */

  async function patch(diff) {
    if (window.__LF_PREVIEW__) {
      state.settings = LF_MERGE(state.settings, diff);
      await chrome.storage.sync.set({ settings: state.settings });
    } else {
      const result = await send({ type: 'lf:patchSettings', patch: diff });
      if (result && result.ok) state.settings = LF_MERGE(LF_DEFAULTS, result.settings);
      else {
        syncUI();
        els.engineHint.textContent = (result && result.error) || '无法保存设置';
        return;
      }
    }
    buildEngineSelect();
    syncUI();
  }

  function sendToTab(msg) {
    return new Promise((resolve) => {
      if (!state.tab || state.tab.id == null) return resolve(null);
      try {
        chrome.tabs.sendMessage(state.tab.id, msg, (r) => {
          void chrome.runtime.lastError;
          resolve(r || null);
        });
      } catch (e) { resolve(null); }
    });
  }

  function bindEvents() {
    els.btnOptions.addEventListener('click', () => {
      try { chrome.runtime.openOptionsPage(); } catch (e) { /* noop */ }
    });
    els.btnManage.addEventListener('click', (e) => {
      e.preventDefault();
      try { chrome.runtime.openOptionsPage(); } catch (e2) { /* noop */ }
    });

    els.btnToggle.addEventListener('click', async () => {
      if (!state.pageAvailable) return;
      const target = !state.pageOn;
      const r = await sendToTab({ type: 'lf:toggle', value: target });
      if (r && r.ok) {
        state.pageOn = !!r.on;
      } else {
        els.pageHint.textContent = (r && r.error) || '当前页面暂不支持翻译';
        els.pageHint.classList.remove('hidden');
      }
      syncUI();
    });

    els.btnLive.addEventListener('click', async () => {
      if (window.__LF_PREVIEW__) { state.live = !state.live; syncLiveUI(); return; }
      const action = ++liveAction;
      const stop = state.live || state.liveStarting;
      els.btnLive.disabled = stop;
      state.liveStarting = !stop;
      state.liveErr = '';
      syncLiveUI();
      // 弹窗由「点击工具栏图标」唤起，满足 tabCapture 对用户手势的要求
      const r = await send({ type: stop ? 'lf:stopLive' : 'lf:startLive', tabId: state.tab ? state.tab.id : undefined });
      if (action !== liveAction) return;
      els.btnLive.disabled = false;
      state.liveStarting = false;
      if (r && r.ok) {
        state.live = !stop;
      } else {
        state.liveErr = (r && r.error) || (stop ? '无法确认直播已停止，请重试' : '启动失败，请检查语音转写引擎');
        await refreshLiveState();
      }
      syncLiveUI();
    });

    els.selSource.addEventListener('change', () => patch({ sourceLang: els.selSource.value }));
    els.selTarget.addEventListener('change', () => patch({ targetLang: els.selTarget.value }));
    els.selEngine.addEventListener('change', () => patch({ activeProviderId: els.selEngine.value }));

    els.btnSwap.addEventListener('click', async () => {
      const s = state.settings;
      let src = s.sourceLang;
      let tgt = s.targetLang;
      if (src === 'auto') src = 'en'; // 无法与 auto 交换，退化为 en
      await patch({ sourceLang: tgt, targetLang: src });
      syncUI();
    });

    els.segMode.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => patch({ displayMode: b.dataset.v }));
    });
  }

  document.addEventListener('DOMContentLoaded', init, { once: true });
})();
