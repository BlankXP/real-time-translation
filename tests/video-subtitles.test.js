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
    emit: (name, event) => listeners.get(name)?.forEach((fn) => fn(event)),
    count: (name) => listeners.get(name)?.size || 0
  });
}

function bootVideo(settings, { initialVideo = true, hostname = 'test.example' } = {}) {
  const requests = [];
  const timers = new Map();
  const intervals = new Set();
  const nodes = new Map();
  const observers = new Set();
  const documentQueries = [];
  let timerId = 0;
  let change;
  function element(tagName = 'DIV', selectors = []) {
    const classes = new Set();
    const attrs = new Set();
    return eventTarget({
      nodeType: 1, tagName, children: [], isConnected: false,
      textContent: '', classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name),
        toggle: (name, on) => on ? classes.add(name) : classes.delete(name), contains: (name) => classes.has(name) },
      style: { setProperty() {} }, clientWidth: 600, clientHeight: 360,
      matches(selector) { return selector.split(',').some((part) => part === tagName.toLowerCase() || selectors.includes(part) || part === '*'); },
      querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
      querySelectorAll(selector) {
        return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
      },
      appendChild(child) {
        if (child.parentElement) child.remove();
        this.children.push(child);
        child.parentElement = this;
        child.isConnected = true;
      },
      replaceChildren() {}, setAttribute: (key) => attrs.add(key), hasAttribute: (key) => attrs.has(key),
      remove() {
        this.isConnected = false;
        if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
        this.parentElement = null;
      },
      attachShadow: () => ({ getElementById: node })
    });
  }
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  }
  const documentElement = element('HTML');
  const body = element('BODY');
  documentElement.appendChild(body);
  function makeVideo(text = 'Same cue') {
    const subtitles = eventTarget({ mode: 'showing', kind: 'subtitles', activeCues: [{ text }] });
    const metadata = eventTarget({ mode: 'hidden', kind: 'metadata', activeCues: [{ text: 'Player metadata' }] });
    const tracks = eventTarget([subtitles, metadata]);
    const video = Object.assign(element('VIDEO'), { textTracks: tracks,
      getBoundingClientRect: () => ({ width: 600, height: 360 }) });
    const anchor = element();
    anchor.appendChild(video);
    return { anchor, subtitles, metadata, tracks, video };
  }
  const media = makeVideo();
  if (initialVideo) body.appendChild(media.anchor);
  const doc = eventTarget({ readyState: 'complete', body, documentElement, createElement: () => element(),
    querySelector: (selector) => doc.querySelectorAll(selector)[0] || null,
    querySelectorAll: (selector) => { documentQueries.push(selector); return documentElement.querySelectorAll(selector); } });

  const sandbox = vm.createContext({
    URL, console,
    window: { chrome: true, innerHeight: 960, addEventListener() {}, removeEventListener() {} },
    location: { hostname },
    document: doc,
    getComputedStyle: () => ({ position: 'relative' }),
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe(target) { this.target = target; observers.add(this); }
      disconnect() { observers.delete(this); }
    },
    chrome: { runtime: { id: 'test', onMessage: { addListener() {} } }, storage: { onChanged: { addListener: (fn) => { change = fn; } } } },
    LF_DOM: { send: (msg) => msg.type === 'lf:getSettings' ? Promise.resolve({ ok: true, settings })
      : new Promise((resolve) => requests.push({ msg, resolve })) },
    setTimeout(fn, ms) { timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    setInterval() { intervals.add(++timerId); return timerId; }, clearInterval(id) { intervals.delete(id); }
  });
  for (const file of ['shared/defaults.js', 'content/video-sync.js', 'content/video.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
  }
  return { ...media, requests, node, body, documentElement, element, makeVideo, timers, intervals, documentQueries, observers, doc,
    change: (settings) => change({ settings: { newValue: settings } }, 'sync'),
    mutate(target, addedNodes = [], removedNodes = []) {
      for (const observer of observers) if (observer.target === target) observer.callback([{ addedNodes, removedNodes }]);
    },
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

test('次要播放器保留原生字幕和自己的字幕轨', async () => {
  const page = bootVideo({});
  await settle();
  const secondary = page.makeVideo('Secondary cue');
  secondary.video.getBoundingClientRect = () => ({ width: 300, height: 180 });
  page.body.appendChild(secondary.anchor);
  page.mutate(page.documentElement, [secondary.anchor]);
  page.runTimer(40);
  assert.equal(page.subtitles.mode, 'hidden');
  assert.equal(secondary.subtitles.mode, 'showing');
  assert.equal(secondary.subtitles.count('cuechange'), 0);
  page.runTimer(60);
  assert.equal(page.requests[0].msg.texts[0], 'Same cue');
});

test('无视频页面不创建轮询或全树深查，无关 DOM 变动不触发新的播放器扫描', async () => {
  const page = bootVideo({}, { initialVideo: false });
  await settle();
  assert.equal(page.observers.size, 1);
  assert.equal(page.intervals.size, 0);
  assert.equal(page.timers.size, 0);
  assert.ok(!page.documentQueries.includes('*'));
  const scans = page.documentQueries.length;
  const unrelated = [page.element('ARTICLE'), page.element('P')];
  for (const node of unrelated) page.body.appendChild(node);
  page.mutate(page.documentElement, unrelated);
  assert.equal(page.documentQueries.length, scans);
  assert.equal(page.timers.size, 0);
});

test('延迟插入与替换视频时合并相关变更，挂载字幕并释放旧播放器', async () => {
  const page = bootVideo({}, { initialVideo: false });
  await settle();
  page.body.appendChild(page.anchor);
  page.mutate(page.documentElement, [page.anchor]);
  page.doc.emit('loadedmetadata', { target: page.video });
  assert.equal(page.timers.size, 1);
  page.runTimer(40);
  assert.equal(page.video.count('loadedmetadata'), 1);
  assert.equal(page.subtitles.count('cuechange'), 1);
  page.runTimer(60);
  assert.equal(page.requests[0].msg.texts[0], 'Same cue');

  const replacement = page.makeVideo('New cue');
  page.anchor.remove();
  page.video.isConnected = false;
  page.body.appendChild(replacement.anchor);
  page.mutate(page.documentElement, [replacement.anchor], [page.anchor]);
  page.runTimer(40);
  assert.equal(page.subtitles.count('cuechange'), 0);
  assert.equal(page.subtitles.mode, 'showing');
  assert.equal(replacement.subtitles.count('cuechange'), 1);
  assert.ok(replacement.anchor.children.some((child) => child.id === 'lf-video-host'));
  page.requests[0].resolve({ ok: true, results: ['old result'] });
  await settle();
  assert.equal(page.node('lv-trans').textContent, '…');
  page.runTimer(60);
  assert.equal(page.requests[1].msg.texts[0], 'New cue');
  assert.equal(page.intervals.size, 0);
});

test('站点字幕容器可延迟出现和替换，停用后也清除待处理的发现任务', async () => {
  const page = bootVideo({}, { initialVideo: false, hostname: 'www.youtube.com' });
  const player = page.element('DIV', ['.html5-video-player']);
  page.body.appendChild(player);
  await settle();
  assert.equal(page.intervals.size, 0);
  function makeCaptions(text) {
    const container = page.element('DIV', ['.ytp-caption-window-container']);
    const line = page.element('SPAN', ['.ytp-caption-segment']);
    line.textContent = text;
    container.appendChild(line);
    player.appendChild(container);
    return container;
  }
  const old = makeCaptions('First caption');
  page.mutate(page.documentElement, [old]);
  page.runTimer(40);
  page.runTimer(60);
  assert.equal(page.requests[0].msg.texts[0], 'First caption');

  old.remove();
  const next = makeCaptions('Next caption');
  page.mutate(page.documentElement, [next], [old]);
  page.runTimer(40);
  page.runTimer(60);
  assert.ok(![...page.observers].some((observer) => observer.target === old));
  assert.equal(page.requests[1].msg.texts[0], 'Next caption');

  next.remove();
  page.mutate(page.documentElement, [], [next]);
  assert.equal(page.timers.size, 1);
  page.change({ videoSubtitle: { enabled: false } });
  assert.equal(page.timers.size, 0);
  assert.equal(page.observers.size, 0);
  assert.equal(page.doc.count('loadedmetadata'), 0);
});
