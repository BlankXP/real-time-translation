/* 调度层：并发池的错误隔离、内容脚本车道数与总并发的关系 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { bootBackground } = require('./helpers');

/** google-free：batch=1，16 条文本 = 16 个分片，正好用来看池子的实际并发 */
const GOOGLE_SETTINGS = {
  providers: [{ id: 'g', type: 'google-free', name: 'Google', enabled: true, builtin: true }],
  activeProviderId: 'g',
  advanced: { concurrency: 4, cacheEnabled: false }
};

const OPENAI_SETTINGS = {
  providers: [{ id: 'o', type: 'openai', name: 'AI 模型', enabled: true, baseUrl: 'https://api.x/v1', model: 'm' }],
  activeProviderId: 'o',
  advanced: { concurrency: 2, cacheEnabled: false }
};

/** Google 逐句接口的响应形态：data[0] 是分段数组，每段首元素是译文 */
function googleOk() {
  return { ok: true, status: 200, text: async () => JSON.stringify([[['译']]]) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('runPool：单个任务抛错只留空槽位，不拖死同批其它任务', async () => {
  const ctx = bootBackground({ sync: { settings: GOOGLE_SETTINGS } });
  assert.strictEqual(typeof ctx.sandbox.runPool, 'function', 'runPool 应能在 SW 作用域内取到');

  const out = await ctx.sandbox.runPool([
    async () => 'a',
    async () => { throw new Error('boom'); },
    async () => 'c',
    async () => { throw new Error('boom2'); },
    async () => 'e'
  ], 2);

  assert.deepStrictEqual(Array.from(out), ['a', null, 'c', null, 'e']);
});

test('runPool：任务数为 0 时不启动 worker，也不报错', async () => {
  const ctx = bootBackground({ sync: { settings: GOOGLE_SETTINGS } });
  const out = await ctx.sandbox.runPool([], 4);
  assert.deepStrictEqual(Array.from(out), []);
});

test('单车道：单请求用满用户并发（4 条同时在飞）', async () => {
  const ctx = bootBackground({
    sync: { settings: GOOGLE_SETTINGS },
    fetch: async () => { await sleep(15); return googleOk(); }
  });
  const texts = Array.from({ length: 16 }, (_, i) => 'text ' + i);
  const r = await ctx.send({ type: 'lf:translate', texts, lanes: 1 });

  assert.ok(r && r.ok, '应成功：' + JSON.stringify(r && r.error));
  assert.strictEqual(r.results.length, 16);
  assert.strictEqual(ctx.fetchStats.maxInflight, 4, '并发应等于设置值 4');
});

test('双车道：总并发不被窗口并发放大（2×2 仍是 4）', async () => {
  const ctx = bootBackground({
    sync: { settings: GOOGLE_SETTINGS },
    fetch: async () => { await sleep(15); return googleOk(); }
  });
  const texts = Array.from({ length: 16 }, (_, i) => 'text ' + i);
  // 内容脚本窗口并发时，两批会同时到达后台：后台按车道数把池子减半
  const [r1, r2] = await Promise.all([
    ctx.send({ type: 'lf:translate', texts, lanes: 2 }),
    ctx.send({ type: 'lf:translate', texts: texts.map((text) => text + ' second'), lanes: 2, lane: 1 })
  ]);

  assert.ok(r1 && r1.ok && r2 && r2.ok);
  // 两批各 2 并发 → 峰值 4，而不是 8
  assert.strictEqual(ctx.fetchStats.maxInflight, 4, '峰值并发应仍为设置值 4');
});

test('双车道 + 奇数并发：峰值恰好等于设置值 3', async () => {
  const odd = JSON.parse(JSON.stringify(GOOGLE_SETTINGS));
  odd.advanced.concurrency = 3;
  const ctx = bootBackground({
    sync: { settings: odd },
    fetch: async () => { await sleep(15); return googleOk(); }
  });
  const texts = Array.from({ length: 16 }, (_, i) => 'text ' + i);
  // 车道 0 分到 2 条、车道 1 分到 1 条 → 峰值 3，既不浪费也不越界
  const [r1, r2] = await Promise.all([
    ctx.send({ type: 'lf:translate', texts, lanes: 2, lane: 0 }),
    ctx.send({ type: 'lf:translate', texts: texts.map((text) => text + ' second'), lanes: 2, lane: 1 })
  ]);

  assert.ok(r1 && r1.ok && r2 && r2.ok);
  assert.strictEqual(ctx.fetchStats.maxInflight, 3);
});

test('并发=1 时窗口车道不会把峰值顶到 2', async () => {
  const one = JSON.parse(JSON.stringify(GOOGLE_SETTINGS));
  one.advanced.concurrency = 1;
  const ctx = bootBackground({
    sync: { settings: one },
    fetch: async () => { await sleep(10); return googleOk(); }
  });
  const texts = Array.from({ length: 4 }, (_, i) => 'text ' + i);
  await ctx.send({ type: 'lf:translate', texts, lanes: 1 });
  assert.strictEqual(ctx.fetchStats.maxInflight, 1, '并发=1 必须严格串行');
});

test('分片全失败：返回 ok:false 且带原因，而不是静默成功', async () => {
  const ctx = bootBackground({
    sync: { settings: OPENAI_SETTINGS },
    fetch: async () => { throw new TypeError('Failed to fetch'); }
  });
  const r = await ctx.send({ type: 'lf:translate', texts: ['hello'] });

  assert.strictEqual(r.ok, false, '全部失败不能返回 ok:true');
  assert.ok(r.error, '必须带可读原因，否则 UI 只剩一句"翻译失败"');
});

test('部分分片失败：成功的结果照常返回，失败槽位为 null', async () => {
  let n = 0;
  const ctx = bootBackground({
    sync: { settings: GOOGLE_SETTINGS },
    fetch: async () => {
      n++;
      if (n % 2 === 0) throw new TypeError('Failed to fetch');
      return googleOk();
    }
  });
  const texts = Array.from({ length: 4 }, (_, i) => 'text ' + i);
  const r = await ctx.send({ type: 'lf:translate', texts, lanes: 1 });

  assert.ok(r.ok, '还有成功的分片时整体仍算成功');
  assert.ok(r.results.some((x) => x === '译'), '成功的分片要有译文');
  assert.ok(r.results.some((x) => x === null), '失败的分片应为 null');
});

test('多个标签页和引擎测试共用全局并发上限', async () => {
  const ctx = bootBackground({ sync: { settings: GOOGLE_SETTINGS },
    fetch: async () => { await sleep(15); return googleOk(); } });
  const message = (prefix, tabId) => ctx.send({ type: 'lf:translate', texts: Array.from({ length: 8 }, (_, i) => prefix + i) },
    { tab: { id: tabId, url: 'https://reader.example.test/' } });
  const results = await Promise.all([message('first ', 1), message('second ', 2),
    ctx.send({ type: 'lf:testProvider', providerId: 'g' }, { url: 'chrome-extension://test/options/options.html' })]);
  assert.ok(results.every((r) => r.ok));
  assert.strictEqual(ctx.fetchStats.maxInflight, 4);
});

test('不同批次共享重复原文，一个订阅者取消时另一个仍能获得译文', async () => {
  let started;
  const pending = new Promise((resolve) => { started = resolve; });
  const ctx = bootBackground({ sync: { settings: GOOGLE_SETTINGS }, fetch: (url, { signal }) => {
    if (new URL(url).searchParams.get('q') !== 'Shared text') return Promise.resolve(googleOk());
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      started(() => resolve(googleOk()));
    });
  } });
  const first = ctx.send({ type: 'lf:translate', texts: ['Shared text'] }, { url: 'https://first.example.test/' });
  const release = await pending;
  const second = ctx.send({ type: 'lf:translate', texts: ['Shared text', 'Second text'] }, { url: 'https://second.example.test/' });
  await new Promise(setImmediate);
  ctx.sandbox.chrome.storage.onChanged.emit({ settings: { newValue: { ...GOOGLE_SETTINGS, blacklist: ['first.example.test'] } } }, 'sync');
  assert.strictEqual((await first).ok, false);
  release();
  assert.deepStrictEqual(Array.from((await second).results), ['译', '译']);
  assert.strictEqual(ctx.calls.filter(({ url }) => new URL(url).searchParams.get('q') === 'Shared text').length, 1);
});

test('减小全局并发时，等在途请求降到新上限之后再派发', async () => {
  const grants = [];
  const ctx = bootBackground({ sync: { settings: GOOGLE_SETTINGS },
    fetch: () => new Promise((resolve) => grants.push(() => resolve(googleOk()))) });
  const send = ctx.send({ type: 'lf:translate', texts: ['a','b','c','d','e','f'] });
  await new Promise(setImmediate);
  assert.strictEqual(grants.length, 4);
  ctx.sandbox.chrome.storage.onChanged.emit({ settings: { newValue: { advanced: { concurrency: 1 } } } }, 'sync');
  grants.slice(0, 3).forEach((release) => release());
  await new Promise(setImmediate);
  assert.strictEqual(grants.length, 4);
  grants[3]();
  await new Promise(setImmediate);
  assert.strictEqual(grants.length, 5);
  grants[4]();
  await new Promise(setImmediate);
  assert.strictEqual(grants.length, 6);
  grants[5]();
  assert.strictEqual((await send).ok, true);
});

test('字幕翻译队列丢弃最旧积压和过期任务，保留其余任务顺序', async () => {
  const { sandbox } = bootBackground();
  const delivered = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const add = (value, at = Date.now()) => sandbox.queueAsr(1, 'live', at, async () => {
    if (value === 1) await gate;
    delivered.push(value);
    return true;
  });
  const first = add(1);
  const evicted = add(2);
  const third = add(3);
  const fourth = add(4);
  assert.strictEqual(await evicted, false);
  release();
  assert.deepStrictEqual(await Promise.all([first, third, fourth]), [true, true, true]);
  assert.strictEqual(await add(5, Date.now() - 30000), false);
  assert.deepStrictEqual(delivered, [1, 3, 4]);
});
