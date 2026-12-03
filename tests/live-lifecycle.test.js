'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ROOT, bootBackground } = require('./helpers');

const turn = () => new Promise(setImmediate);
const offscreenSender = { url: 'chrome-extension://test/offscreen/offscreen.html' };
const popupSender = { url: 'chrome-extension://test/popup/popup.html' };

function liveBackground() {
  const ctx = bootBackground({ sync: { settings: { voice: {
    engine: 'openai', openai: { baseUrl: 'http://localhost:9000/v1' }
  } } } });
  const messages = [];
  const chrome = ctx.sandbox.chrome;
  let docs = 0;
  ctx.sandbox.console = { log() {}, warn() {} };
  chrome.runtime.getContexts = async () => docs ? [{}] : [];
  chrome.offscreen.createDocument = async () => { await turn(); docs++; };
  chrome.tabCapture = { getMediaStreamId: ({ targetTabId }, callback) => callback('mock-' + targetTabId) };
  chrome.runtime.sendMessage = (msg, callback) => { messages.push(msg); callback({ ok: true }); };
  chrome.tabs.get = async (id) => ({ id, url: 'https://www.site' + id + '.test/' });
  return { ...ctx, chrome, messages, offscreenCount: () => docs,
    start: (tabId) => ctx.send({ type: 'lf:startLive', tabId }, popupSender),
    stop: (tabId) => ctx.send({ type: 'lf:stopLive', tabId }, popupSender),
    status: (tabId) => ctx.send({ type: 'lf:liveStatus', tabId }, popupSender) };
}

test('两个标签页同时启动只创建一个 offscreen 文档，启停互不覆盖', async () => {
  const ctx = liveBackground();
  assert.ok((await Promise.all([ctx.start(11), ctx.start(12)])).every((result) => result.ok));
  assert.equal(ctx.offscreenCount(), 1);
  const first = await ctx.status(11);
  const second = await ctx.status(12);
  assert.ok(first.live && second.live);
  assert.notEqual(first.gen, second.gen);
  assert.equal((await ctx.stop(11)).ok, true);
  assert.equal((await ctx.status(11)).live, false);
  assert.equal((await ctx.status(12)).gen, second.gen);
});

test('停止尚未确认启动的直播后，迟到的确认不会登记会话', async () => {
  const ctx = liveBackground();
  let onStart;
  const pendingStart = new Promise((resolve) => { onStart = resolve; });
  ctx.chrome.runtime.sendMessage = (msg, callback) => {
    ctx.messages.push(msg);
    if (msg.type === 'lf:off:start') onStart(callback);
    else callback({ ok: true });
  };
  const startup = ctx.start(11);
  const confirmStarted = await pendingStart;
  assert.equal((await ctx.stop(11)).ok, true);
  confirmStarted({ ok: true });
  assert.equal((await startup).ok, false);
  assert.equal((await ctx.status(11)).live, false);
  assert.ok(ctx.messages.some((msg) => msg.type === 'lf:off:stop'));
});

test('旧会话的结束消息不会清掉重新开启的直播', async () => {
  const ctx = liveBackground();
  await ctx.start(11);
  const first = await ctx.status(11);
  await ctx.stop(11);
  await ctx.start(11);
  const renewed = await ctx.status(11);
  const end = { type: 'lf:off:stopped', tabId: 11, gen: first.gen };
  assert.equal((await ctx.send(end, offscreenSender)).ok, true);
  assert.equal((await ctx.status(11)).gen, renewed.gen);
  await ctx.send({ ...end, gen: renewed.gen }, offscreenSender);
  assert.equal((await ctx.status(11)).live, false);
});

test('将直播来源加入黑名单会停止该标签页的捕获', async () => {
  const ctx = liveBackground();
  await ctx.start(11);
  await ctx.start(12);
  ctx.sync.settings.blacklist = ['site11.test'];
  ctx.chrome.storage.onChanged.emit({ settings: { newValue: ctx.sync.settings } }, 'sync');
  await turn();
  assert.equal((await ctx.status(11)).live, false);
  assert.equal((await ctx.status(12)).live, true);
  assert.ok(ctx.messages.some((msg) => msg.type === 'lf:off:stop' && msg.tabId === 11));
});

test('页面重新加载和跨源导航会停止对应直播，站内地址变化保留会话', async () => {
  const ctx = liveBackground();
  for (const tabId of [11, 12]) assert.equal((await ctx.start(tabId)).ok, true);
  ctx.chrome.tabs.onUpdated.emit(11, { url: 'https://www.site11.test/#section' });
  await turn();
  assert.equal((await ctx.status(11)).live, true);
  ctx.chrome.tabs.onUpdated.emit(11, { url: 'https://other.test/' });
  ctx.chrome.tabs.onUpdated.emit(12, { status: 'loading' });
  await turn();
  assert.equal((await ctx.status(11)).live, false);
  assert.equal((await ctx.status(12)).live, false);
});

test('直播字幕翻译与网页共用请求上限，日志不包含实际字幕文本', async () => {
  const ctx = liveBackground();
  ctx.sync.settings.providers = [{ id: 'google', type: 'google-free', enabled: true }];
  ctx.sync.settings.activeProviderId = 'google';
  ctx.sync.settings.advanced = { concurrency: 1, cacheEnabled: false };
  const grants = [], logs = [], captions = [];
  ctx.sandbox.fetch = () => new Promise((resolve) => grants.push(resolve));
  ctx.sandbox.console.log = (line) => logs.push(line);
  ctx.chrome.tabs.sendMessage = (tabId, msg, done) => {
    if (msg.type === 'lf:liveCaption') captions.push(msg);
    done?.();
  };
  assert.equal((await ctx.start(11)).ok, true);
  const { gen } = await ctx.status(11);
  const page = ctx.send({ type: 'lf:translate', texts: ['Page text'] });
  await turn();
  assert.equal(grants.length, 1);
  const speech = ctx.send({ type: 'lf:asrResult', tabId: 11, gen, text: 'private transcript marker', speechAt: Date.now() }, offscreenSender);
  await turn();
  assert.equal(grants.length, 1);
  const translated = { ok: true, text: async () => JSON.stringify([[['private translation marker']]]) };
  grants[0](translated);
  assert.equal((await page).ok, true);
  await turn();
  assert.equal(grants.length, 2);
  grants[1](translated);
  assert.equal((await speech).ok, true);
  assert.equal(captions[0].original, 'private transcript marker');
  assert.equal(captions[0].translated, 'private translation marker');
  assert.doesNotMatch(logs.join(' '), /private /);
});

function offscreenHarness({ acquire, failRecorder = false, fetch } = {}) {
  const timers = new Map();
  const messages = [];
  const logs = [];
  let timerId = 0;
  let listener;
  let sampler;
  const stats = { tracksStopped: 0, contextsClosed: 0, recordingsStarted: 0 };
  const tracks = { readyState: 'live', stop: () => stats.tracksStopped++, addEventListener() {} };
  const stream = { getAudioTracks: () => [tracks], getTracks: () => [tracks] };
  const worker = { id: 'test', url: 'chrome-extension://test/background/background.js' };
  const sandbox = vm.createContext({
    console: { log: (line) => logs.push(line) }, fetch, Blob, FormData, AbortController,
    navigator: { mediaDevices: { getUserMedia: acquire || (async () => stream) } },
    document: { createElement: () => ({ play: async () => {}, pause() {}, remove() {} }), body: { appendChild() {} } },
    chrome: { runtime: { id: 'test', getURL: (p) => 'chrome-extension://test/' + p,
      onMessage: { addListener(fn) { listener = fn; } }, sendMessage: (msg) => messages.push(msg) } },
    AudioContext: class {
      state = 'running';
      currentTime = 0;
      audioWorklet = { addModule: async () => { if (failRecorder) throw new Error('Recorder unavailable'); } };
      async resume() {}
      async close() { stats.contextsClosed++; }
      createMediaStreamSource() { return { connect: (node) => node }; }
    },
    AudioWorkletNode: class {
      constructor() { sampler = this; stats.recordingsStarted++; }
      port = { close() {} };
      connect() {}
      disconnect() {}
    },
    setTimeout(fn, ms) { timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimeout(id) { timers.delete(id); }
  });
  const file = path.join(ROOT, 'offscreen/offscreen.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  function send(msg) { return new Promise((resolve) => listener({ tabId: 1, gen: 'first', ...msg }, worker, resolve)); }
  return { stats, stream, messages, timers, logs,
    emitSamples: (pcm, beganFrame) => sampler.port.onmessage?.({ data: { pcm, beganFrame } }),
    evaluate: (code) => vm.runInContext(code, sandbox),
    start: (delay = 0, gen = 'first') => send({ type: 'lf:off:start', streamId: 'mock',
      voice: { protocol: 'openai', baseUrl: 'http://localhost:9000/v1', playbackDelayMs: delay }, gen }),
    stop: (gen = 'first') => send({ type: 'lf:off:stop', gen }),
    runTimer(ms) {
      const [id, timer] = [...timers].find(([, entry]) => entry.ms === ms);
      timers.delete(id);
      timer.fn();
    } };
}

test('等待 getUserMedia 时停止，迟到的音轨会被释放', async () => {
  let acquired;
  const capture = new Promise((resolve) => { acquired = resolve; });
  const offscreen = offscreenHarness({ acquire: () => capture });
  const start = offscreen.start();
  await offscreen.stop();
  acquired(offscreen.stream);
  assert.equal((await start).ok, false);
  assert.equal(offscreen.stats.tracksStopped, 1);
  assert.equal(offscreen.stats.recordingsStarted, 0);
});

test('等待延迟回放初始化时停止会立即释放音轨和 AudioContext', async () => {
  const offscreen = offscreenHarness();
  const start = offscreen.start(1000);
  await turn();
  assert.ok([...offscreen.timers.values()].some(({ ms }) => ms === 800));
  await offscreen.stop();
  assert.equal((await start).ok, false);
  assert.equal(offscreen.stats.tracksStopped, 1);
  assert.equal(offscreen.stats.contextsClosed, 1);
  assert.equal(offscreen.stats.recordingsStarted, 0);
  assert.equal(offscreen.timers.size, 0);
});

test('录音重试用尽会终止捕获，并上报对应会话代号', async () => {
  const offscreen = offscreenHarness({ failRecorder: true });
  assert.equal((await offscreen.start()).ok, true);
  for (let retry = 0; retry < 3; retry++) {
    await turn();
    offscreen.runTimer(3000);
  }
  await turn();
  assert.equal(offscreen.stats.tracksStopped, 1);
  assert.equal(offscreen.timers.size, 0);
  const error = offscreen.messages.find((msg) => msg.type === 'lf:off:stopped');
  assert.equal(error.gen, 'first');
  assert.match(error.error, /录音器无法启动/);
  assert.equal((await offscreen.start(0, 'next')).ok, true);
  await offscreen.stop('first');
  assert.equal(offscreen.stats.tracksStopped, 1);
  await offscreen.stop('next');
  assert.equal(offscreen.stats.tracksStopped, 2);
});

test('慢转写最多两片在途、四片排队，停止后不再上传', async () => {
  const pending = [];
  const offscreen = offscreenHarness({ fetch: (url, { signal, body }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    pending.push({ signal, wav: body.get('file'), finish: () => resolve({ ok: true, json: async () => ({ text: '' }) }) });
  }) });
  assert.equal((await offscreen.start()).ok, true);
  await turn();
  const pcm = Float32Array.from({ length: 80000 }, (_, i) => 0.25 * Math.sin(2 * Math.PI * i / 80));
  for (let i = 0; i < 10; i++) offscreen.emitSamples(pcm, i * pcm.length);
  assert.equal(pending.length, 2);
  for (let i = 3; i <= 6; i++) assert.ok(offscreen.logs.some((line) => line.includes('丢弃片#' + i + '（')));
  assert.equal(pending[0].wav.size, 44 + 2 * pcm.length);
  pending[0].finish();
  await turn();
  assert.equal(pending.length, 3);
  assert.ok(offscreen.logs.some((line) => line.includes('片#7 WAV')));
  await offscreen.stop();
  await turn();
  assert.ok(pending.slice(1).every(({ signal }) => signal.aborted));
  offscreen.emitSamples(pcm, pcm.length * 10);
  assert.equal(pending.length, 3);
  assert.equal(offscreen.timers.size, 0);
});

test('百炼 HTTP 400 只有明确无语音才跳过，接口错误包含提示且不回显响应体', async () => {
  const offscreen = offscreenHarness();
  const empty = await offscreen.evaluate('dashscopeError({status:400, text: async () => "{}"})');
  assert.equal(empty.skip, undefined);
  assert.match(empty.message, /HTTP 400.*接口地址和转写模型/);
  const noWords = await offscreen.evaluate('dashscopeError({status:400, text: async () => \'{"code":"CLIENT_ERROR","message":"ASR_RESPONSE_HAVE_NO_WORDS"}\'})');
  assert.equal(noWords.skip, true);
  const unexpected = await offscreen.evaluate('dashscopeError({status:401, text: async () => "private response marker"})');
  assert.match(unexpected.message, /HTTP 401/);
  assert.doesNotMatch(unexpected.message, /private response marker/);
});

test('转写日志只报告状态，失败通知也不会回显上游敏感文本', async () => {
  let call = 0;
  const offscreen = offscreenHarness({ fetch: async () => ++call === 1
    ? { ok: true, json: async () => ({ text: 'private transcript marker' }) }
    : { ok: false, status: 401, text: async () => 'private credential marker' } });
  assert.equal((await offscreen.start()).ok, true);
  const execute = () => offscreen.evaluate(`transcribe(new Blob(['test audio']), 1,
    { protocol:'openai', baseUrl:'http://localhost:9000/v1', apiKey:'private request marker' }, sessions.get(1))`);
  assert.equal(await execute(), 'private transcript marker');
  assert.equal(await execute(), '');
  assert.match(offscreen.logs.join(' '), /转写完成，耗时/);
  assert.doesNotMatch(offscreen.logs.join(' '), /private /);
  const notice = offscreen.messages.find((msg) => msg.type === 'lf:off:stopped');
  assert.match(notice.error, /HTTP 401/);
  assert.doesNotMatch(notice.error, /private /);
  assert.equal(offscreen.stats.tracksStopped, 1);
});

test('转写限流时遵循 Retry-After，暂停后续音频上传', async () => {
  let uploads = 0;
  const offscreen = offscreenHarness({ fetch: async () => {
    uploads++;
    return { ok: false, status: 429, headers: new Headers({ 'Retry-After': '30' }) };
  } });
  assert.equal((await offscreen.start()).ok, true);
  await turn();
  const pcm = Float32Array.from({ length: 80000 }, (_, i) => 0.25 * Math.sin(2 * Math.PI * i / 80));
  offscreen.emitSamples(pcm, 0);
  await turn();
  assert.equal(uploads, 1);
  assert.ok(offscreen.evaluate('sessions.get(1).retryAt - Date.now() > 20000'));
  offscreen.emitSamples(pcm, pcm.length);
  assert.equal(uploads, 1);
  await offscreen.stop();
});

test('弹窗可以取消启动，迟到的启动成功响应不会把按钮改回停止', async () => {
  const nodes = new Map();
  const requests = [];
  let init;
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, {
      classList: { remove() {}, toggle() {} }, querySelectorAll: () => [], setAttribute() {},
      addEventListener(type, handler) { this[type] = handler; }
    });
    return nodes.get(id);
  }
  const sandbox = vm.createContext({
    window: {},
    document: { getElementById: node, addEventListener: (name, handler) => { init = handler; } },
    chrome: {
      tabs: { query: async () => [{ id: 1 }], sendMessage(id, msg, cb) { cb({ ok: true }); } },
      runtime: { getManifest: () => ({ version: 'test' }) },
      storage: { onChanged: { addListener() {} } }
    },
    LF_DOM: { esc: String, send: (msg) => {
      if (msg.type === 'lf:getSettings') return Promise.resolve({ ok: true, settings: {} });
      if (msg.type === 'lf:liveStatus') return Promise.resolve({ ok: true, live: false });
      return new Promise((resolve) => requests.push({ type: msg.type, resolve }));
    } }
  });
  for (const file of ['shared/langs.js', 'shared/defaults.js', 'popup/popup.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
  }
  await init();
  const button = node('btn-live');
  const start = button.click();
  assert.equal(button.textContent, '取消启动');
  assert.equal(button.disabled, false);
  const stop = button.click();
  assert.deepEqual(requests.map(({ type }) => type), ['lf:startLive', 'lf:stopLive']);
  requests[1].resolve({ ok: true });
  await stop;
  requests[0].resolve({ ok: true });
  await start;
  assert.equal(button.textContent, '开始');
});
