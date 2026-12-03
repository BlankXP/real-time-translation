/*
 * BPFlow — Background Service Worker (MV3)
 * 职责：批量调度与并发控制 / 译文缓存 / 直播会话 / 快捷键 / 右键菜单
 * 引擎适配在 engines.js，纯函数（缓存键、分片）在 shared/translate-core.js
 */
/* global LF_RESOLVE_VOICE, LF_VALIDATE_ENDPOINT, LF_IS_BLOCKED_SITE, LF_CORE, LF_ENGINES, LF_SETTINGS, LF_CACHE, LF_TRANSLATION_QUEUE */
importScripts('../shared/langs.js', '../shared/defaults.js', '../shared/translate-core.js', 'settings.js', 'engines.js',
  'cache.js', 'translation-queue.js');
/* 注：MV3 Service Worker 默认严格模式 */

const { cacheKey, providerFingerprint, chunkTexts, splitLongText, laneConcurrency, assembleResults } = LF_CORE;
const { getSettings, getPublicSettings, editSettings, patchPublicSettings } = LF_SETTINGS;

function cacheLimit(settings) {
  const limit = Number(settings.advanced.maxCache);
  return Number.isFinite(limit) ? Math.max(50, Math.min(5000, Math.round(limit))) : 800;
}

/* ============================== 批量调度 ============================== */

/**
 * 并发池执行。
 * 任务级错误隔离：单个任务抛错只留一个 null 槽位，绝不让 worker 提前退出、
 * 更不能让 Promise.all 整池 reject —— 否则「一个分片 4xx」会把同批其余分片的结果全丢掉。
 * 调用方必须按 `if (!r)` 判空（见 translateTexts 的回填循环）。
 */
async function runPool(tasks, limit) {
  const results = new Array(tasks.length);
  let idx = 0;
  const workers = new Array(Math.min(limit, tasks.length)).fill(0).map(async () => {
    while (idx < tasks.length) {
      const i = idx++;
      try {
        results[i] = await tasks[i]();
      } catch (e) {
        results[i] = null;
        console.log('[LF-BG] 并发任务失败（槽位 ' + i + '）');
      }
    }
  });
  await Promise.all(workers);
  return results;
}

const pendingTexts = new Map();

function waitForTranslations(entries, signal) {
  const complete = Promise.all(entries.map((entry) => entry.result));
  if (!signal) return complete;
  return new Promise((resolve) => {
    const cancel = () => resolve(null);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    complete.then((results) => {
      signal.removeEventListener('abort', cancel);
      resolve(results);
    });
  });
}

async function runTranslationBatch(batch, prov, source, target, limit) {
  const signal = batch.controller.signal;
  let results;
  let error;
  try {
    const api = LF_ENGINES.API[prov.type] || { batch: 10 };
    const units = batch.entries.flatMap((entry, idx) => {
      const parts = splitLongText(entry.text, api.maxSize, api.measure);
      return parts.map((text, part) => ({ idx, part, total: parts.length, text, entry }));
    });
    const chunks = chunkTexts(units.map((unit) => unit.text), api.batch, api.maxSize, api.measure);
    let cursor = 0;
    const tasks = chunks.map((chunk) => {
      const group = units.slice(cursor, cursor + chunk.length);
      cursor += chunk.length;
      return async () => {
        try {
          const out = await LF_TRANSLATION_QUEUE.run(async () => {
            signal.throwIfAborted();
            const texts = group.filter((unit) => unit.entry.readers).map((unit) => unit.text);
            if (!texts.length) return [];
            // Keep response positions stable if an abandoned item is removed before dispatch.
            const active = group.map((unit) => !!unit.entry.readers);
            const translated = await LF_ENGINES.callEngine(prov, texts, source, target, signal);
            let index = 0;
            return active.map((included) => included ? translated[index++] : null);
          }, signal);
          return { ok: true, out };
        } catch (e) { return { ok: false, error: e.message }; }
      };
    });
    const chunkResults = await runPool(tasks, limit);
    const assembled = assembleResults({ units, chunkSizes: chunks.map((chunk) => chunk.length),
      chunkResults, count: batch.entries.length });
    results = assembled.values;
    error = assembled.firstError;
  } catch (e) { error = e.message; }
  batch.entries.forEach((entry, i) => {
    if (pendingTexts.get(entry.identity) === entry) pendingTexts.delete(entry.identity);
    entry.resolve({ value: results?.[i] ?? null, error });
  });
}

async function translateTexts(texts, overrideProvider, opts = {}) {
  const settings = opts.settings || await getSettings();
  const signal = opts.signal;
  const cancelled = { ok: false, error: '翻译已取消' };
  if (signal?.aborted) return cancelled;
  const prov = overrideProvider || LF_ACTIVE_PROVIDER(settings);
  if (!prov) return { ok: false, error: '没有可用的翻译引擎，请到设置中启用或配置一个' };

  const source = settings.sourceLang || 'auto';
  const target = settings.targetLang || 'zh-CN';
  const concurrency = settings.advanced.concurrency;
  LF_TRANSLATION_QUEUE.initialize(concurrency);
  const perLane = laneConcurrency(concurrency, opts.lanes, opts.lane);
  const maxEntries = cacheLimit(settings);
  const cache = !opts.bypassCache && settings.advanced.cacheEnabled !== false ? await LF_CACHE.load(maxEntries) : null;
  if (signal?.aborted) return cancelled;
  const results = new Array(texts.length);
  const missed = [];
  const batch = { entries: [], controller: new AbortController(), readers: 0 };
  const profile = JSON.stringify([prov.id, providerFingerprint(prov), prov.apiKey || '', source, target]);
  texts.forEach((t, i) => {
    const key = cache ? cacheKey(prov, source, target, t) : undefined;
    const hit = cache?.get(key);
    if (hit != null) { results[i] = hit; return; }
    const identity = opts.bypassCache ? undefined : profile + '\n' + t;
    let entry = pendingTexts.get(identity);
    if (!entry) {
      entry = { identity, text: t, batch, readers: 0 };
      entry.result = new Promise((resolve) => { entry.resolve = resolve; });
      batch.entries.push(entry);
      if (identity !== undefined) pendingTexts.set(identity, entry);
    }
    entry.readers++;
    entry.batch.readers++;
    missed.push({ i, key, entry });
  });
  if (batch.entries.length) runTranslationBatch(batch, prov, source, target, prov.type === 'openai' ? Math.min(2, perLane) : perLane);
  let fetched = 0, failed = 0;
  try {
    const answers = await waitForTranslations(missed.map(({ entry }) => entry), signal);
    if (!answers || signal?.aborted) return cancelled;
    missed.forEach(({ i, key }, pos) => {
      const { value } = answers[pos];
      results[i] = value;
      if (value == null) failed++;
      else {
        fetched++;
        cache?.set(key, value, maxEntries);
      }
    });
    if (failed && failed === texts.length) {
      return { ok: false, error: answers.find((item) => item.error)?.error || '引擎未返回有效译文', results: null };
    }
  } finally {
    for (const { entry } of missed) {
      entry.readers--;
      if (--entry.batch.readers || !signal?.aborted) continue;
      for (const item of entry.batch.entries) if (pendingTexts.get(item.identity) === item) pendingTexts.delete(item.identity);
      entry.batch.controller.abort();
    }
  }

  return {
    ok: true,
    results,
    stats: {
      engine: prov.type,
      provider: prov.name,
      model: prov.model || '',
      total: texts.length,
      cacheHits: texts.length - missed.length,
      fetched, failed
    }
  };
}

/* ============================== 直播语音翻译 ============================== */

/* 直播中的标签页：存 chrome.storage.session，避免 Service Worker 休眠后状态丢失 */
const LIVE_KEY = 'lf:live';

const MAX_LIVE_WAITING = 2;
const MAX_LIVE_WAIT_MS = 12000;
const MAX_LIVE_TRANSLATION_MS = 30000;
const asrQueues = new Map();
const liveTranslations = new Map();
const pendingPageTranslations = new Set();

function discardAsrQueue(tabId, gen) {
  const queue = asrQueues.get(tabId);
  if (!queue || (gen && gen !== queue.gen)) return;
  asrQueues.delete(tabId);
  queue.waiting.splice(0).forEach((item) => { clearTimeout(item.timer); item.resolve(false); });
}

function queueAsr(tabId, gen, receivedAt, task) {
  let queue = asrQueues.get(tabId);
  if (!queue || queue.gen !== gen) {
    discardAsrQueue(tabId);
    queue = { gen, running: false, waiting: [] };
    asrQueues.set(tabId, queue);
  }
  const expire = (item) => {
    const index = queue.waiting.indexOf(item);
    if (index !== -1) queue.waiting.splice(index, 1);
    clearTimeout(item.timer);
    item.resolve(false);
  };
  const pump = async () => {
    if (queue.running) return;
    queue.running = true;
    while (queue.waiting.length) {
      const item = queue.waiting.shift();
      clearTimeout(item.timer);
      try { item.resolve(Date.now() < item.expires && Boolean(await item.task())); }
      catch (error) { liveLog(tabId, '字幕任务未完成'); item.resolve(false); }
    }
    queue.running = false;
    if (asrQueues.get(tabId) === queue) asrQueues.delete(tabId);
  };
  return new Promise((resolve) => {
    if (queue.waiting.length >= MAX_LIVE_WAITING) expire(queue.waiting[0]);
    const expires = receivedAt + MAX_LIVE_WAIT_MS;
    const item = { task, expires, resolve, timer: setTimeout(() => expire(item), Math.max(0, expires - Date.now())) };
    queue.waiting.push(item);
    pump();
  });
}

async function readLive() {
  const o = await chrome.storage.session.get(LIVE_KEY);
  return o[LIVE_KEY] || {};
}

let liveWrites = Promise.resolve();
function updateLive(update) {
  const operation = liveWrites.then(async () => {
    const live = { ...await readLive() };
    if (update(live)) await chrome.storage.session.set({ [LIVE_KEY]: live });
  });
  liveWrites = operation.catch(() => {});
  return operation;
}

/**
 * 是否已存在 offscreen 文档。
 * 优先 runtime.getContexts（Chrome 116+，与 tabCapture→offscreen 链路要求的版本一致），
 * 不用 chrome.offscreen.hasDocument()——该方法在不同 Chrome 版本上可用性不一致
 * （官方文档标注 Chrome 150+），低版本直接是 TypeError。
 */
async function hasOffscreenDocument() {
  try {
    if (chrome.runtime.getContexts) {
      const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      if (ctx && ctx.length) return true;
    }
  } catch (e) { /* noop */ }
  // 兜底：offscreen 文档是 SW 的 client，按扩展内 URL 前缀匹配
  try {
    const clients = await self.clients.matchAll();
    const prefix = chrome.runtime.getURL('offscreen/');
    return clients.some((c) => c.url.indexOf(prefix) === 0);
  } catch (e) { return false; }
}

let creatingOffscreen;
function ensureOffscreen() {
  if (!creatingOffscreen) {
    creatingOffscreen = (async () => {
      if (await hasOffscreenDocument()) return;
      await chrome.offscreen.createDocument({
        url: 'offscreen/offscreen.html',
        reasons: ['USER_MEDIA'],
        justification: '捕获标签页音频，用于直播语音实时转写与翻译字幕'
      });
    })().finally(() => { creatingOffscreen = undefined; });
  }
  return creatingOffscreen;
}

function sendOffscreen(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      const error = chrome.runtime.lastError;
      resolve(response || { ok: false, error: error && error.message });
    });
  });
}

function notifyTab(tabId, msg) {
  try {
    chrome.tabs.sendMessage(tabId, msg, () => { void chrome.runtime.lastError; });
  } catch (e) { /* noop */ }
}

function liveLog(tabId, step) {
  console.log('[LF-BG] 直播标签页 ' + tabId + ' · ' + step);
}

/* ============================== 直播转写消息（分片结果：一段一段显示、一段一段翻译） ============================== */

/**
 * 解析目标标签页：
 * 优先消息显式传入（弹窗/右键菜单），其次 sender.tab（内容脚本），最后取当前活动标签页。
 */
async function resolveTabId(sender, msg) {
  if (sender && sender.tab && sender.tab.id != null) return sender.tab.id;
  if (msg && Number.isInteger(msg.tabId) && msg.tabId >= 0) return msg.tabId;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return (tabs && tabs[0] && tabs[0].id != null) ? tabs[0].id : null;
  } catch (e) { return null; }
}

/**
 * tabCapture 的错误对用户几乎不可读 → 转成可执行建议 + 机器可读 code。
 * code 供内容脚本判断是否要显示「先唤起扩展」的引导。
 */
function captureErrorInfo(raw) {
  const s = String(raw || '');
  if (/not been invoked|activeTab/i.test(s)) {
    return {
      code: 'needInvocation',
      error: '浏览器安全要求：需先「唤起」扩展才能捕获页面声音。请点工具栏的 BPFlow 图标 → 开始，或按 Alt+Shift+L / 右键菜单启动'
    };
  }
  if (/active stream|already captur/i.test(s)) {
    return {
      code: 'busy',
      error: '本页已有未释放的音频捕获（常见于扩展重载或上一次会话异常退出）。请刷新本页（F5）后重新开启直播字幕'
    };
  }
  if (/Chrome pages|chrome:\/\//i.test(s)) {
    return { code: 'internalPage', error: '浏览器内部页面（chrome:// 等）无法捕获声音，请在普通网页上使用' };
  }
  return { code: 'unknown', error: '浏览器未能授权捕获当前标签页的音频' };
}

/* 并发启动锁：防止弹窗与快捷键同时触发导致双重捕获（第二次会报 active stream） */
const startingLive = new Map();
const stoppingLive = new Map();

/**
 * 针对指定标签页启动直播字幕（含并发锁）。
 * 注意：必须由扩展自身的用户手势链路发起（action 点击 / 右键菜单 / 快捷键），
 * 内容脚本发起的调用不满足 tabCapture 的「唤起」要求。
 */
async function startLiveForTab(tabId) {
  if (startingLive.has(tabId) || stoppingLive.has(tabId)) {
    return { ok: false, error: '正在启动或停止直播翻译，请勿重复操作' };
  }
  const attempt = { gen: crypto.randomUUID(), cancelled: false, sent: false, started: false, url: '' };
  startingLive.set(tabId, attempt);
  try {
    return await startLiveForTabInner(tabId, attempt);
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    if (attempt.sent && !attempt.started) {
      try { await sendOffscreen({ type: 'lf:off:stop', tabId, gen: attempt.gen }); } catch (error) {
        liveLog(tabId, '启动失败后的捕获清理未能确认');
      }
    }
    if (startingLive.get(tabId) === attempt) startingLive.delete(tabId);
  }
}

async function startLiveForTabInner(tabId, attempt) {
  const { gen } = attempt;
  const cancelled = { ok: false, error: '启动已取消' };
  const live = await readLive();
  if (live[tabId]) return { ok: false, error: '本页直播翻译已在进行中' };

  const tab = await chrome.tabs.get(tabId);
  attempt.url = tab.url;
  const settings = await getSettings();
  if (attempt.cancelled) return cancelled;
  if (LF_IS_BLOCKED_SITE(settings, attempt.url)) return { ok: false, error: '此站点已禁用 BPFlow' };
  // 双配置（阿里云百炼 / OpenAI 兼容）→ 解析出运行时扁平配置：
  // 百炼侧按所选模型自动推导 protocol / baseUrl / sampleRate
  const voice = LF_RESOLVE_VOICE(settings.voice);
  liveLog(tabId, '启动直播转写');
  if (!voice.baseUrl) {
    liveLog(tabId, '启动中止：未配置转写引擎 baseUrl');
    return { ok: false, error: '请先在 设置 → 视频直播 中配置语音转写引擎' };
  }
  // paraformer-v1 / v2 为「录音文件识别」异步接口，只接受公网音频 URL，浏览器端实时链路用不了
  if (voice.protocol === 'paraformer-async') {
    liveLog(tabId, '启动中止：所选模型 ' + voice.model + ' 为异步录音文件转写，需公网音频 URL');
    return {
      ok: false,
      error: '模型 ' + voice.model + ' 走百炼「录音文件识别」异步接口，只接受公网可访问的音频 URL，无法用于浏览器端实时转写。'
        + '请到 设置 → 视频直播 改用 fun-asr-flash-2026-06-15'
    };
  }
  // 接口地址安全校验：远程必须 https，否则 Key 与录音数据会明文外发
  const ep = LF_VALIDATE_ENDPOINT(voice.baseUrl);
  if (!ep.ok) {
    liveLog(tabId, '启动中止：接口地址不合规');
    return { ok: false, error: '语音转写接口地址不安全：' + ep.error };
  }
  if (!voice.apiKey && !ep.local) {
    liveLog(tabId, '启动中止：非本地引擎缺少 API Key');
    return { ok: false, error: '语音转写需要 API Key，请到 设置 → 视频直播 填写' };
  }

  await ensureOffscreen();
  if (attempt.cancelled) return cancelled;
  liveLog(tabId, 'offscreen 文档就绪');

  let streamId;
  try {
    streamId = await new Promise((resolve, reject) => {
      chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
        const err = chrome.runtime.lastError;
        if (err || !id) reject(new Error((err && err.message) || '无法捕获本页音频'));
        else resolve(id);
      });
    });
    liveLog(tabId, '已获取页面音频捕获授权（MediaStreamId）');
  } catch (e) {
    const info = captureErrorInfo(e && e.message);
    liveLog(tabId, '音频捕获授权失败（' + info.code + '）');
    return { ok: false, code: info.code, error: info.error };
  }

  if (attempt.cancelled) return cancelled;
  attempt.sent = true;
  const r = await sendOffscreen({ type: 'lf:off:start', tabId, streamId, voice, gen });
  if (attempt.cancelled) return cancelled;
  if (!r.ok) return { ok: false, error: r.error || '音频捕获失败' };

  await updateLive((current) => {
    if (attempt.cancelled) return false;
    current[tabId] = { gen, url: attempt.url, at: Date.now(), playbackDelayMs: r.playbackDelayMs || 0 };
    return true;
  });
  if (attempt.cancelled) return cancelled;
  attempt.started = true;
  notifyTab(tabId, { type: 'lf:liveStarted', gen, playbackDelayMs: r.playbackDelayMs || 0,
    syncVideo: voice.syncVideo, videoDelayTrimMs: voice.videoDelayTrimMs });
  liveLog(tabId, '直播翻译已启动');
  return { ok: true };
}

function stopLive(tabId) {
  if (stoppingLive.has(tabId)) return stoppingLive.get(tabId);
  const pending = startingLive.get(tabId);
  if (pending) pending.cancelled = true;
  liveTranslations.get(tabId)?.controller.abort();
  discardAsrQueue(tabId);
  const operation = (async () => {
    liveLog(tabId, '停止直播翻译');
    const response = await sendOffscreen({ type: 'lf:off:stop', tabId });
    if (!response.ok && await hasOffscreenDocument()) throw new Error(response.error || '未能确认音频捕获已停止');
    await endLiveSession(tabId);
  })().finally(() => { stoppingLive.delete(tabId); });
  stoppingLive.set(tabId, operation);
  return operation;
}

async function endLiveSession(tabId, gen, error) {
  discardAsrQueue(tabId, gen);
  const inFlight = liveTranslations.get(tabId);
  if (inFlight && (!gen || inFlight.gen === gen)) inFlight.controller.abort();
  const pending = startingLive.get(tabId);
  const pendingMatch = pending && (!gen || gen === pending.gen);
  if (pendingMatch) pending.cancelled = true;
  let removed;
  await updateLive((live) => {
    const current = live[tabId];
    if (!current || (gen && gen !== current.gen)) return false;
    removed = current;
    delete live[tabId];
    return true;
  });
  if (removed || pendingMatch) notifyTab(tabId, { type: 'lf:liveEnd', gen: gen || (removed && removed.gen) || pending.gen, error });
}

async function toggleLiveForTab(tabId) {
  const live = await readLive();
  if (live[tabId] || startingLive.has(tabId)) {
    await stopLive(tabId);
    return { ok: true, live: false };
  }
  const r = await startLiveForTab(tabId);
  return { ok: r.ok, live: !!r.ok, error: r.error, code: r.code };
}

chrome.tabs.onRemoved.addListener((tabId) => {
  cancelPageJobs((job) => job.tabId === tabId);
  const check = async () => {
    if (startingLive.has(tabId) || (await readLive())[tabId]) await stopLive(tabId);
  };
  check().catch(() => console.warn('[LF-BG] 标签页捕获清理失败'));
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  const documentLoading = change.status === 'loading';
  if (!documentLoading && !change.url) return;
  const origin = (url) => {
    try { return new URL(url).origin; } catch (error) { return ''; }
  };
  const shouldStop = (url) => documentLoading || (url && origin(url) !== origin(change.url));
  cancelPageJobs((job) => job.tabId === tabId && shouldStop(job.urls[0]));
  const attempt = startingLive.get(tabId);
  if (attempt && shouldStop(attempt.url)) attempt.cancelled = true;
  readLive().then((live) => {
    if ((attempt?.cancelled && startingLive.get(tabId) === attempt) || (live[tabId] && shouldStop(live[tabId].url))) {
      return stopLive(tabId);
    }
  }).catch(() => console.warn('[LF-BG] 导航时直播捕获清理失败'));
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync' || !changes.settings) return;
  const settings = changes.settings.newValue;
  LF_TRANSLATION_QUEUE.setLimit(settings?.advanced?.concurrency);
  for (const job of pendingPageTranslations) {
    if (job.urls.some((url) => LF_IS_BLOCKED_SITE(settings, url))) job.controller.abort();
  }
  readLive().then(async (live) => {
    const sessions = new Map(Object.entries(live).map(([id, session]) => [Number(id), session]));
    for (const [id, attempt] of startingLive) sessions.set(id, attempt);
    const stops = [];
    for (const [id, session] of sessions) {
      if (LF_IS_BLOCKED_SITE(settings, session.url)) stops.push(stopLive(id));
    }
    await Promise.all(stops);
  }).catch(() => console.warn('[LF-BG] 站点禁用后的捕获清理失败'));
});

/**
 * SW 冷启动清理：扩展被重载后，storage.session 里的 lf:live 状态会残留，
 * 但承载捕获流的 offscreen 文档已随重载销毁。若检测到这种不一致，直接回收状态，
 * 避免下次启动误判「已在进行中」。
 */
async function cleanupStaleLive() {
  try {
    const live = await readLive();
    const ids = Object.keys(live);
    if (!ids.length) return;
    const hasOffscreen = await hasOffscreenDocument();
    if (!hasOffscreen) {
      await updateLive((current) => {
        let removed = false;
        for (const id of ids) {
          if (current[id] && current[id].gen === live[id].gen) {
            delete current[id];
            removed = true;
          }
        }
        return removed;
      });
      console.log('[LF-BG] 启动清理：回收残留直播状态 ' + ids.join(','));
    }
  } catch (e) { /* noop */ }
}
cleanupStaleLive();

/* ============================== 消息路由 ============================== */

const MESSAGE_ROLES = {
  'lf:translate': ['page'], 'lf:getSettings': ['page', 'popup'], 'lf:patchSettings': ['page', 'popup'],
  'lf:cancelPageTranslation': ['page'],
  'lf:getEditableSettings': ['options'], 'lf:saveSettings': ['options'], 'lf:testProvider': ['options'],
  'lf:cacheStats': ['options'], 'lf:clearCache': ['options'], 'lf:openOptions': ['page'],
  'lf:startLive': ['popup'], 'lf:toggleLive': ['popup'],
  'lf:stopLive': ['page', 'popup'], 'lf:liveStatus': ['page', 'popup'],
  'lf:asrResult': ['offscreen'], 'lf:off:stopped': ['offscreen'], 'lf:off:notice': ['offscreen']
};

function messageRole(sender) {
  if (sender?.id !== chrome.runtime.id) return '';
  if (sender.url === chrome.runtime.getURL('options/options.html')) return 'options';
  if (!sender.tab && sender.url === chrome.runtime.getURL('popup/popup.html')) return 'popup';
  if (!sender.tab && sender.url === chrome.runtime.getURL('offscreen/offscreen.html')) return 'offscreen';
  if (Number.isSafeInteger(sender.tab?.id) && sender.frameId === 0 && /^(https?|file):/.test(sender.url)) return 'page';
  return '';
}

function validMessage(msg, role) {
  const string = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;
  const tabId = (id) => Number.isSafeInteger(id) && id >= 0;
  const jobId = (id) => Number.isSafeInteger(id) && id > 0;
  const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
  if (role === 'offscreen' && !(tabId(msg.tabId) && string(msg.gen, 80))) return false;
  switch (msg.type) {
    case 'lf:translate':
      return Array.isArray(msg.texts) && msg.texts.length > 0 && msg.texts.length <= 16
        && msg.texts.every((text) => string(text, 16000) && text.trim())
        && (msg.jobId === undefined || jobId(msg.jobId))
        && (msg.lanes === undefined || [1, 2].includes(msg.lanes))
        && (msg.lane === undefined || (Number.isInteger(msg.lane) && msg.lane >= 0 && msg.lane < (msg.lanes || 1)));
    case 'lf:cancelPageTranslation': return jobId(msg.jobId);
    case 'lf:patchSettings':
      return object(msg.patch) && Object.entries(msg.patch).every(([key, value]) => {
        if (key === 'siteAuto') return role === 'page' && typeof value === 'boolean';
        if (key === 'displayMode') return ['bilingual', 'replace', 'hover'].includes(value);
        if (key === 'targetLang' || (key === 'sourceLang' && role === 'popup')) {
          return string(value, 24) && /^[a-z][a-z0-9-]+$/i.test(value) && (key === 'sourceLang' || value !== 'auto');
        }
        return key === 'activeProviderId' && role === 'popup' && string(value, 96);
      });
    case 'lf:saveSettings': return object(msg.baseline) && object(msg.settings) && Array.isArray(msg.settings.providers);
    case 'lf:testProvider': return string(msg.providerId, 96);
    case 'lf:startLive': case 'lf:toggleLive': case 'lf:stopLive': case 'lf:liveStatus':
      return msg.tabId === undefined || tabId(msg.tabId);
    case 'lf:asrResult': return string(msg.text, 12000) && msg.text.trim() && Number.isFinite(msg.speechAt) && msg.speechAt > 0;
    case 'lf:off:stopped': return msg.error === undefined || string(msg.error, 500);
    case 'lf:off:notice': return ['info', 'error'].includes(msg.level) && string(msg.text, 500);
    default: return true;
  }
}

function cancelPageJobs(matches) {
  for (const job of pendingPageTranslations) if (matches(job)) job.controller.abort();
}

async function translateFromPage(msg, sender) {
  const job = { tabId: sender.tab.id, documentId: sender.documentId ?? sender.url, id: msg.jobId,
    urls: [sender.url, sender.tab.url], controller: new AbortController() };
  pendingPageTranslations.add(job);
  try {
    const settings = await getSettings();
    if (job.controller.signal.aborted) return { ok: false, error: '翻译已取消' };
    if (job.urls.some((url) => LF_IS_BLOCKED_SITE(settings, url))) {
      return { ok: false, error: '此站点已禁用 BPFlow' };
    }
    return await translateTexts(msg.texts, null, {
      lanes: msg.lanes, lane: msg.lane, settings, signal: job.controller.signal
    });
  } finally {
    pendingPageTranslations.delete(job);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string' || ['lf:off:start', 'lf:off:stop'].includes(msg.type)) return false;
  (async () => {
    try {
      const role = messageRole(sender);
      if (!Object.hasOwn(MESSAGE_ROLES, msg.type) || !MESSAGE_ROLES[msg.type].includes(role)) {
        sendResponse({ ok: false, error: '消息来源不受信任' });
        return;
      }
      if (!validMessage(msg, role)) return sendResponse({ ok: false, error: '消息格式无效' });
      switch (msg.type) {
        case 'lf:translate': {
          sendResponse(await translateFromPage(msg, sender));
          break;
        }
        case 'lf:cancelPageTranslation': {
          cancelPageJobs((job) => job.tabId === sender.tab.id && job.id === msg.jobId
            && job.documentId === (sender.documentId ?? sender.url));
          sendResponse({ ok: true });
          break;
        }
        case 'lf:getSettings': {
          sendResponse({ ok: true, settings: await getPublicSettings() });
          break;
        }
        case 'lf:getEditableSettings': {
          sendResponse({ ok: true, settings: await getSettings() });
          break;
        }
        case 'lf:saveSettings': {
          const { baseline, settings } = msg;
          sendResponse({ ok: true, settings: await editSettings(baseline, settings, msg.replaceCredentials === true) });
          break;
        }
        case 'lf:patchSettings': {
          sendResponse({ ok: true, settings: await patchPublicSettings(msg.patch, sender) });
          break;
        }
        case 'lf:testProvider': {
          const settings = await getSettings();
          const prov = settings.providers.find((p) => p.id === msg.providerId);
          if (!prov) return sendResponse({ ok: false, error: '未找到该引擎' });
          const t0 = Date.now();
          // 必须绕缓存：否则改完配置点「测试」会直接返回旧译文，造成"测试通过"的假象
          const r = await translateTexts(['Hello! This is a connection test.'], prov, { bypassCache: true, settings });
          const ms = Date.now() - t0;
          if (r.ok && r.results && r.results[0]) {
            sendResponse({ ok: true, sample: r.results[0], ms });
          } else {
            sendResponse({ ok: false, error: (r && r.error) || '测试失败', ms });
          }
          break;
        }
        case 'lf:openOptions':
          chrome.runtime.openOptionsPage();
          sendResponse({ ok: true });
          break;
        case 'lf:cacheStats': {
          const c = await LF_CACHE.load(cacheLimit(await getPublicSettings()));
          sendResponse({ ok: true, size: c.size });
          break;
        }
        case 'lf:clearCache':
          await LF_CACHE.clear();
          sendResponse({ ok: true });
          break;
        case 'lf:startLive': {
          const tid = await resolveTabId(sender, msg);
          if (tid == null) return sendResponse({ ok: false, error: '找不到当前标签页' });
          sendResponse(await startLiveForTab(tid));
          break;
        }
        case 'lf:toggleLive': {
          const tid = await resolveTabId(sender, msg);
          if (tid == null) return sendResponse({ ok: false, error: '找不到当前标签页' });
          sendResponse(await toggleLiveForTab(tid));
          break;
        }
        case 'lf:stopLive': {
          const tid = await resolveTabId(sender, msg);
          if (tid != null) await stopLive(tid);
          sendResponse({ ok: true });
          break;
        }
        case 'lf:liveStatus': {
          const tid = await resolveTabId(sender, msg);
          const live = await readLive();
          const current = tid != null && live[tid];
          sendResponse({ ok: true, live: !!current, gen: current ? current.gen : undefined });
          break;
        }
        case 'lf:asrResult': {
          // 来自 offscreen：分片转写文本 → 翻译 → 推送到页面滚动字幕（一段一段显示、一段一段翻译）
          const tabId = msg.tabId;
          const text = msg.text.trim();
          const receivedAt = Date.now();
          const liveNow = await readLive();
          const cur = liveNow[tabId];
          // 会话已停止（或被新一轮直播取代）→ 丢弃迟到结果，避免「停止后仍在出字幕」
          if (!cur || msg.gen !== cur.gen || stoppingLive.has(tabId)) {
            liveLog(tabId, '丢弃迟到转写结果（会话已结束或已更换）');
            sendResponse({ ok: false, dropped: true });
            break;
          }
          // 串行处理：保证「先录制的分片先上屏」，同时天然限制同一标签页的翻译并发
          const delivered = await queueAsr(tabId, msg.gen, receivedAt, async () => {
            const before = await readLive();
            const c0 = before[tabId];
            if (!c0 || msg.gen !== c0.gen || stoppingLive.has(tabId)) {
              liveLog(tabId, '排队期间会话已结束，丢弃该条字幕');
              return;
            }
            const settings = await getSettings();
            if (LF_IS_BLOCKED_SITE(settings, c0.url)) return;
            const current = (await readLive())[tabId];
            if (current?.gen !== msg.gen || stoppingLive.has(tabId)) return;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), Math.max(0, receivedAt + MAX_LIVE_TRANSLATION_MS - Date.now()));
            liveTranslations.set(tabId, { gen: msg.gen, controller });
            let r;
            try {
              r = await translateTexts([text.slice(0, 1500)], null, { settings, signal: controller.signal });
            } finally {
              clearTimeout(timer);
              if (liveTranslations.get(tabId)?.controller === controller) liveTranslations.delete(tabId);
            }
            if (controller.signal.aborted) return;
            // 翻译期间用户可能已点停止：返回后再校验一次，宁可丢一条也不上屏
            const liveAfter = await readLive();
            const still = liveAfter[tabId];
            if (!still || msg.gen !== still.gen || stoppingLive.has(tabId)) {
              liveLog(tabId, '翻译返回时会话已结束，丢弃该条字幕');
              return;
            }
            const translated = (r.ok && r.results && r.results[0] != null) ? r.results[0] : null;
            liveLog(tabId, (translated == null ? '字幕翻译失败' : '字幕翻译完成') + '，耗时 ' + (Date.now() - receivedAt) + 'ms');
            notifyTab(tabId, { type: 'lf:liveCaption', original: text, translated, speechAt: msg.speechAt, gen: msg.gen });
            return true;
          });
          sendResponse(delivered ? { ok: true } : { ok: false, dropped: true });
          break;
        }
        case 'lf:off:stopped': {
          await endLiveSession(msg.tabId, msg.gen, msg.error);
          sendResponse({ ok: true });
          break;
        }
        case 'lf:off:notice': {
          const pending = startingLive.get(msg.tabId);
          const current = (await readLive())[msg.tabId];
          if (stoppingLive.has(msg.tabId) || (current?.gen !== msg.gen && (pending?.gen !== msg.gen || pending.cancelled))) {
            return sendResponse({ ok: false, dropped: true });
          }
          notifyTab(msg.tabId, { type: 'lf:liveNotice', gen: msg.gen, level: msg.level, text: msg.text });
          sendResponse({ ok: true });
          break;
        }
        default:
          sendResponse({ ok: false, error: '未知消息类型' });
      }
    } catch (e) {
      try { sendResponse({ ok: false, error: e && e.message ? e.message : String(e) }); } catch (e2) { /* noop */ }
    }
  })();
  return true; // 异步 sendResponse
});

/* ============================== 快捷键 / 右键菜单 ============================== */

async function sendToActiveTab(msg) {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs && tabs[0];
  if (!tab || !tab.id) return;
  try {
    chrome.tabs.sendMessage(tab.id, msg, () => { void chrome.runtime.lastError; });
  } catch (e) { /* noop */ }
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'translate-page') {
    sendToActiveTab({ type: 'lf:toggle', value: undefined });
    return;
  }
  // 快捷键同样构成扩展「唤起」，可安全启动 tabCapture
  if (command === 'live-captions') {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    if (!tab || tab.id == null) return;
    await reportLiveToggle(tab.id);
  }
});

async function reportLiveToggle(tabId) {
  try {
    const result = await toggleLiveForTab(tabId);
    if (!result.ok && result.error) notifyTab(tabId, { type: 'lf:liveError', error: result.error });
  } catch (error) {
    notifyTab(tabId, { type: 'lf:liveError', error: error.message || '直播操作未完成，请重试' });
  }
}

chrome.runtime.onInstalled.addListener(() => {
  // 右键菜单：划词翻译 + 直播字幕
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'lf-selection',
      title: 'BPFlow：翻译选中文字',
      contexts: ['selection']
    });
    chrome.contextMenus.create({
      id: 'lf-live',
      title: 'BPFlow：直播字幕翻译（捕获本页声音）',
      contexts: ['page', 'frame', 'video', 'audio']
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || tab.id == null) return;
  if (info.menuItemId === 'lf-selection') {
    try {
      chrome.tabs.sendMessage(tab.id, { type: 'lf:selection' }, () => { void chrome.runtime.lastError; });
    } catch (e) { /* noop */ }
  } else if (info.menuItemId === 'lf-live') {
    // 右键菜单点击属于扩展「唤起」，满足 tabCapture 前提
    reportLiveToggle(tab.id);
  }
});
