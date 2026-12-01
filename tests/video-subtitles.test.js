'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ROOT } = require('./helpers');

const settle = () => new Promise(setImmediate);

function eventTarget(values = {}) {
  const listeners = new Map();
  return Object.assign(values, {
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    removeEventListener: (name, fn) => listeners.get(name)?.delete(fn),
    emit: (name) => listeners.get(name)?.forEach((fn) => fn()),
    count: (name) => listeners.get(name)?.size || 0
  });
}

function bootVideo(settings) {
  const requests = [];
  const timers = new Map();
  const nodes = new Map();
  let timerId = 0;
  let change;
  function element() {
    const classes = new Set();
    return eventTarget({
      textContent: '', classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name),
        toggle: (name, on) => on ? classes.add(name) : classes.delete(name), contains: (name) => classes.has(name) },
      style: { setProperty() {} }, clientWidth: 600, clientHeight: 360,
      appendChild: (node) => { node.isConnected = true; }, replaceChildren() {}, setAttribute() {},
      remove() { this.isConnected = false; }, attachShadow: () => ({ getElementById: node })
    });
  }
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  }
  const subtitles = eventTarget({ mode: 'showing', kind: 'subtitles', activeCues: [{ text: 'Same cue' }] });
  const metadata = eventTarget({ mode: 'hidden', kind: 'metadata', activeCues: [{ text: 'Player metadata' }] });
  const tracks = eventTarget([subtitles, metadata]);
  const video = eventTarget({ textTracks: tracks, parentElement: element(), isConnected: true,
    getBoundingClientRect: () => ({ width: 600, height: 360 }) });

  const sandbox = vm.createContext({
    URL, console,
    window: { chrome: true, innerHeight: 960, addEventListener() {}, removeEventListener() {} },
    location: { hostname: 'test.example' },
    document: { readyState: 'complete', body: element(), createElement: element,
      querySelector: () => null, querySelectorAll: (s) => s === 'video' ? [video] : [] },
    getComputedStyle: () => ({ position: 'relative' }),
    ResizeObserver: class { observe() {} disconnect() {} },
    chrome: { runtime: { id: 'test', onMessage: { addListener() {} } }, storage: { onChanged: { addListener: (fn) => { change = fn; } } } },
    LF_DOM: { send: (msg) => msg.type === 'lf:getSettings' ? Promise.resolve({ ok: true, settings })
      : new Promise((resolve) => requests.push({ msg, resolve })) },
    setTimeout(fn, ms) { timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimeout(id) { timers.delete(id); }, setInterval: () => ++timerId, clearInterval() {}
  });
  for (const file of ['shared/defaults.js', 'content/video.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
  }
  return { subtitles, metadata, tracks, video, requests, node,
    change: (settings) => change({ settings: { newValue: settings } }, 'sync'),
    runTimer(ms) {
      const timer = [...timers].find(([, value]) => value.ms === ms);
      assert.ok(timer, 'Missing timer ' + ms);
      timers.delete(timer[0]);
      timer[1].fn();
    } };
}

test('切换语言或引擎配置会重译当前字幕，并丢弃旧请求和旧缓存', async () => {
  const player = bootVideo({ targetLang: 'en' });
  await settle();
  player.runTimer(60);
  player.change({ targetLang: 'ja' });
  player.runTimer(60);
  assert.equal(player.requests.length, 2);
  player.requests[0].resolve({ ok: true, results: ['old response'] });
  await settle();
  assert.equal(player.node('lv-trans').textContent, '…');
  player.requests[1].resolve({ ok: true, results: ['new response'] });
  await settle();
  assert.equal(player.node('lv-trans').textContent, 'new response');

  const providers = [{ id: 'same', enabled: true, type: 'openai', baseUrl: 'https://api.example.test', model: 'm1' }];
  player.change({ targetLang: 'ja', activeProviderId: 'same', providers });
  player.runTimer(60);
  player.requests[2].resolve({ ok: true, results: ['model one'] });
  await settle();
  player.change({ targetLang: 'ja', activeProviderId: 'same', providers: [{ ...providers[0], model: 'm2' }] });
  player.runTimer(60);
  assert.equal(player.requests.length, 4);
  player.requests[3].resolve({ ok: true, results: ['model two'] });
  await settle();
  assert.equal(player.node('lv-trans').textContent, 'model two');
});

test('停用 CC 时恢复原生显示和注销监听，且跳过元数据轨道', async () => {
  const player = bootVideo({});
  await settle();
  assert.equal(player.subtitles.mode, 'hidden');
  assert.equal(player.subtitles.count('cuechange'), 1);
  assert.equal(player.metadata.count('cuechange'), 0);
  player.change({ videoSubtitle: { enabled: false } });
  assert.equal(player.subtitles.mode, 'showing');
  assert.equal(player.subtitles.count('cuechange'), 0);
  assert.equal(player.tracks.count('addtrack'), 0);
  assert.equal(player.tracks.count('change'), 0);
  assert.equal(player.video.count('loadedmetadata'), 0);
  player.change({ videoSubtitle: { enabled: true } });
  assert.equal(player.subtitles.count('cuechange'), 1);
  player.subtitles.mode = 'disabled';
  player.tracks.emit('change');
  player.change({ videoSubtitle: { enabled: false } });
  assert.equal(player.subtitles.mode, 'disabled');
});
