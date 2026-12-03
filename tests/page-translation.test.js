'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ROOT } = require('./helpers');

const settle = async () => { await new Promise(setImmediate); await new Promise(setImmediate); };

function bootPage(settings, texts = ['Original text']) {
  const marks = [];
  const requests = [];
  const cancellations = [];
  const timers = new Map();
  const nodes = new Map();
  const documentEvents = new Map();
  const translations = new Map();
  const copied = [];
  const syncWrites = [];
  let onMessage;
  let onSettings;
  let onMutation;
  let selection = null;
  let mounted = 0;
  let timerId = 0;

  const blocks = texts.map((text) => ({ nodeType: 1, isConnected: true, text, dataset: {},
    getBoundingClientRect: () => ({ top: 10, bottom: 30 }) }));
  const root = { getElementById: node, querySelector: node };
  function element() {
    const classes = new Set();
    return {
      style: {}, dataset: {}, offsetWidth: 20, offsetHeight: 20, events: new Map(), attributes: {},
      classList: {
        add: (...names) => names.forEach((name) => classes.add(name)), remove: (...names) => names.forEach((name) => classes.delete(name)),
        toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
        contains: (name) => classes.has(name)
      },
      focus() { this.focused = true; },
      remove() { mounted--; },
      attachShadow: () => root, setAttribute(key, value) { this.attributes[key] = value; },
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 46, height: 46 }), setPointerCapture() {},
      addEventListener(type, fn) { this.events.set(type, fn); }, querySelectorAll: () => []
    };
  }
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  }

  const sandbox = vm.createContext({
    URL,
    window: { chrome: true, innerWidth: 1024, innerHeight: 768, addEventListener() {}, getSelection: () => selection },
    location: { hostname: 'www.example.test' },
    document: { readyState: 'complete', documentElement: { appendChild() { mounted++; } },
      addEventListener: (type, fn) => documentEvents.set(type, fn), createElement: element, querySelectorAll: () => [] },
    navigator: { clipboard: { writeText: async (text) => copied.push(text) } },
    MutationObserver: class { constructor(fn) { onMutation = fn; } observe() {} disconnect() {} },
    chrome: { runtime: { id: 'test', onMessage: { addListener: (fn) => { onMessage = fn; } } },
      storage: { sync: { get: async () => ({}), set: async (values) => { syncWrites.push(values); } },
        onChanged: { addListener: (fn) => { onSettings = fn; } } } },
    setTimeout(fn, ms) { timers.set(++timerId, { fn, ms }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame: setImmediate,
    cancelAnimationFrame: clearImmediate,
    LF_UI_CSS: '',
    LF_DOM: { esc: String, send: (msg) => {
      if (msg.type === 'lf:getSettings') return Promise.resolve({ ok: true, settings });
      if (msg.type === 'lf:cancelPageTranslation') {
        cancellations.push(msg.jobId);
        return Promise.resolve({ ok: true });
      }
      return new Promise((resolve) => { requests.push({ msg, resolve }); });
    } },
    LF_SCAN: { MAX_BLOCK_CHARS: 3000, getUnits: () => blocks, textOf: (node) => node.text,
      isUsableBlock: (node) => !!node.text, isTranslatableBlock: () => true, isSkipped: () => false,
      findBlockAncestor: (node) => node },
    LF_MARKS: { applyTranslation(node, text, settings, source) {
      marks.push(text);
      translations.set(node, { text, source });
      if (text) node.dataset.lfDone = '1';
    }, reapplyStyles() {}, originalOf() {}, restoreAll() { translations.clear(); blocks.forEach((node) => delete node.dataset.lfDone); },
    markedAncestor: (node) => translations.has(node) ? node : null,
    isCurrent: (node, text) => translations.get(node)?.source === text && !!translations.get(node)?.text,
    removeTranslation: (node) => { translations.delete(node); delete node.dataset.lfDone; } }
  });
  for (const file of ['shared/langs.js', 'shared/defaults.js', 'content/ui-view.js', 'content/content.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), sandbox, { filename: file });
  }
  return {
    marks, requests, cancellations, block: blocks[0], blocks, mounted: () => mounted, node, copied, syncWrites, markup: () => root.innerHTML,
    send: (msg) => new Promise((resolve) => onMessage(msg, {}, resolve)),
    change: (oldValue, newValue) => onSettings({ settings: { oldValue, newValue } }, 'sync'),
    select(text) {
      const anchor = {};
      selection = { rangeCount: 1, anchorNode: anchor, focusNode: anchor, anchorOffset: 0, focusOffset: text.length,
        toString: () => text, getRangeAt: () => ({ getBoundingClientRect: () => ({ left: 20, top: 80, width: 40, height: 20 }) }) };
      documentEvents.get('selectionchange')();
      documentEvents.get('mouseup')({ isTrusted: true, composedPath: () => [] });
      this.runTimer(0);
    },
    mutate(node, text) {
      node.text = text;
      onMutation([{ type: 'characterData', target: { nodeType: 3, parentElement: node } }]);
    },
    runTimer(ms) {
      for (const [id, timer] of timers) {
        if (timer.ms === ms) { timers.delete(id); timer.fn(); return; }
      }
      assert.fail('Missing timer ' + ms);
    }
  };
}

test('还原后迟到的翻译不会写入 DOM 或关闭新任务的进度', async () => {
  const page = bootPage({});
  await settle();
  const toggle = (value) => page.send({ type: 'lf:toggle', value });
  await toggle(true);
  await toggle(false);
  assert.deepEqual(page.cancellations, [page.requests[0].msg.jobId]);
  assert.equal((await page.send({ type: 'lf:status' })).on, false);
  await toggle(true);

  page.requests[0].resolve({ ok: true, results: ['Old translation'] });
  await settle();
  assert.deepEqual(page.marks, []);
  assert.equal((await page.send({ type: 'lf:status' })).translating, true);
  assert.equal(page.node('lf-progress').classList.contains('hidden'), false);

  page.requests[1].resolve({ ok: true, results: ['New translation'] });
  await settle();
  assert.deepEqual(page.marks, ['New translation']);
  assert.equal((await page.send({ type: 'lf:status' })).translating, false);
});

test('原文在请求期间改变时跳过旧译文，并按新原文补翻', async () => {
  const page = bootPage({});
  await settle();
  await page.send({ type: 'lf:toggle', value: true });
  page.block.text = 'Updated original';
  page.requests[0].resolve({ ok: true, results: ['Old translation'] });
  await settle();
  assert.deepEqual(page.marks, []);
  page.runTimer(800);
  assert.equal(page.requests[1].msg.texts[0], 'Updated original');
  page.requests[1].resolve({ ok: true, results: ['Updated translation'] });
  await settle();
  assert.deepEqual(page.marks, ['Updated translation']);
});

test('等待请求期间加入黑名单会移除 UI，已禁用的页面拒绝所有手动翻译入口', async () => {
  const page = bootPage({});
  await settle();
  assert.equal(page.mounted(), 1);
  await page.send({ type: 'lf:toggle', value: true });
  page.change({}, { blacklist: ['example.test'] });
  assert.equal(page.mounted(), 0);
  for (const type of ['lf:toggle', 'lf:status', 'lf:selection']) {
    assert.match((await page.send({ type })).error, /禁用/);
  }
  page.requests[0].resolve({ ok: true, results: ['Late translation'] });
  await settle();
  assert.deepEqual(page.marks, []);
  page.change({ blacklist: ['example.test'] }, {});
  assert.equal(page.mounted(), 1);
});

test('进入已列入黑名单的 www 页面时不挂载 UI，也不会自动翻译', async () => {
  const page = bootPage({ autoTranslate: true, blacklist: ['EXAMPLE.test'] });
  await settle();
  assert.equal(page.mounted(), 0);
  assert.equal((await page.send({ type: 'lf:toggle' })).ok, false);
  assert.equal(page.requests.length, 0);
});

test('划词结果重新定位后仍可见，并复制当前译文', async () => {
  const page = bootPage({});
  await settle();
  page.select('Selected text');
  const action = page.node('sb-translate').events.get('click')({ isTrusted: true });
  page.requests[0].resolve({ ok: true, results: ['译文'] });
  await action;
  assert.equal(page.node('sb-result').textContent, '译文');
  assert.equal(page.node('sb-result').classList.contains('hidden'), false);
  assert.equal(page.node('sb-copy').textContent, '复制译文');
  await page.node('sb-copy').events.get('click')({ isTrusted: true });
  assert.deepEqual(page.copied, ['译文']);
});

test('选区变化和主动关闭都不会被旧划词请求重新覆盖', async () => {
  const page = bootPage({});
  await settle();
  page.select('First selection');
  const translate = page.node('sb-translate').events.get('click');
  const first = translate({ isTrusted: true });
  page.select('Second selection');
  const second = translate({ isTrusted: true });
  page.requests[0].resolve({ ok: true, results: ['Stale'] });
  await first;
  assert.equal(page.node('sb-result').textContent, '');
  assert.equal(page.node('sb-translate').disabled, true);
  page.node('sb-close').events.get('click')();
  page.requests[1].resolve({ ok: true, results: ['Also stale'] });
  await second;
  assert.equal(page.node('lf-selbar').classList.contains('hidden'), true);
});

test('滚动视口内的译文先请求，先返回的批次无需等最慢批次即可上屏', async () => {
  const page = bootPage({}, Array.from({ length: 17 }, (_, i) => 'Text ' + i));
  page.blocks.slice(0, 16).forEach((block) => { block.getBoundingClientRect = () => ({ top: 2000, bottom: 2010 }); });
  await settle();
  await page.send({ type: 'lf:toggle', value: true });
  assert.equal(page.requests.length, 2);
  assert.equal(page.requests[0].msg.texts[0], 'Text 16');
  page.requests[0].resolve({ ok: true, results: page.requests[0].msg.texts.map((text) => 'First ' + text) });
  await settle();
  assert.equal(page.marks.length, 16);
  assert.equal(page.marks[0], 'First Text 16');
  assert.equal((await page.send({ type: 'lf:status' })).translating, true);
  page.requests[1].resolve({ ok: true, results: ['Last'] });
  await settle();
  assert.equal(page.marks.at(-1), 'Last');
});

test('切换整页翻译引擎时取消旧任务并重译', async () => {
  const page = bootPage({ activeProviderId: 'bing-free' });
  await settle();
  await page.send({ type: 'lf:toggle', value: true });
  page.change({ activeProviderId: 'bing-free' }, { activeProviderId: 'google-free' });
  assert.deepEqual(page.cancellations, [page.requests[0].msg.jobId]);
  assert.notEqual(page.requests[1].msg.jobId, page.requests[0].msg.jobId);
  page.requests[0].resolve({ ok: true, results: ['Old'] });
  page.requests[1].resolve({ ok: true, results: ['Current'] });
  await settle();
  assert.deepEqual(page.marks, ['Current']);
});

test('增量块超过单轮上限时会留到下一轮', async () => {
  const initial = Array.from({ length: 60 }, (_, i) => 'Original ' + i);
  const page = bootPage({ advanced: { maxUnits: 50 } }, initial);
  let resolved = 0;
  const finish = async () => {
    while (resolved < page.requests.length) {
      for (const { msg, resolve } of page.requests.slice(resolved)) {
        resolved++;
        resolve({ ok: true, results: msg.texts.map((text) => 'Translated ' + text) });
      }
      await settle();
    }
  };
  await settle();
  await page.send({ type: 'lf:toggle', value: true });
  await finish();
  page.blocks.forEach((block, i) => page.mutate(block, 'Changed ' + i));
  page.runTimer(800);
  await finish();
  page.runTimer(800);
  await finish();
  assert.equal(page.marks.filter((text) => text.startsWith('Translated Changed')).length, 60);
});

test('长选区复制保留完整原文，译文请求仍有长度上限', async () => {
  const page = bootPage({});
  const source = 'Long selection '.repeat(150);
  await settle();
  page.select(source);
  await page.node('sb-copy').events.get('click')({ isTrusted: true });
  assert.deepEqual(page.copied, [source]);
  const translation = page.node('sb-translate').events.get('click')({ isTrusted: true });
  assert.equal(page.requests[0].msg.texts[0].length, 1500);
  page.requests[0].resolve({ ok: true, results: ['译文'] });
  await translation;
  assert.match(page.node('sb-result').textContent, /已翻译前 1500 个字符/);
});

test('已翻译块可随原文更新，失败块可在后续页面变更时重试', async () => {
  const page = bootPage({});
  await settle();
  await page.send({ type: 'lf:toggle', value: true });
  page.requests[0].resolve({ ok: true, results: ['First'] });
  await settle();
  page.mutate(page.block, 'Changed text');
  page.runTimer(800);
  assert.equal(page.requests[1].msg.texts[0], 'Changed text');
  page.requests[1].resolve({ ok: false, error: 'Temporary failure' });
  await settle();
  assert.equal(page.block.dataset.lfDone, undefined);
  page.mutate(page.block, 'Changed text');
  page.runTimer(800);
  page.requests[2].resolve({ ok: true, results: ['Retried'] });
  await settle();
  assert.deepEqual(page.marks, ['First', null, 'Retried']);
});

test('悬浮球使用原生按钮，键盘激活、拖动和关闭各自保持正确状态', async () => {
  const page = bootPage({});
  await settle();
  assert.match(page.markup(), /<button type="button" id="lf-ball"[^>]*aria-controls="lf-panel"[^>]*aria-expanded="false"/);
  const ball = page.node('lf-ball');
  const panel = page.node('lf-panel');
  ball.events.get('click')({ detail: 0, isTrusted: true });
  assert.equal(ball.attributes['aria-expanded'], 'true');
  panel.events.get('keydown')({ key: 'Escape', stopPropagation() {} });
  assert.equal(ball.attributes['aria-expanded'], 'false');
  assert.equal(ball.focused, true);

  const start = { pointerId: 1, button: 0, clientX: 20, clientY: 20, isTrusted: true };
  ball.events.get('pointerdown')(start);
  ball.events.get('pointermove')({ ...start, clientX: 40 });
  ball.events.get('pointerup')(start);
  ball.events.get('click')({ detail: 1, isTrusted: true });
  await settle();
  assert.equal(ball.attributes['aria-expanded'], 'false');
  assert.equal(page.syncWrites[0]['lf:ball'].pos.x, 30);
  ball.events.get('pointerdown')(start);
  ball.events.get('pointerup')(start);
  ball.events.get('click')({ detail: 1, isTrusted: true });
  assert.equal(ball.attributes['aria-expanded'], 'true');
});
