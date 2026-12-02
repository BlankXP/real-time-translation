'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootBackground } = require('./helpers');

const options = { url: 'chrome-extension://test/options/options.html' };

function cacheClock() {
  const ctx = bootBackground();
  const timers = new Map();
  let id = 0;
  ctx.sandbox.setTimeout = (fn, delay) => {
    timers.set(++id, { fn, delay });
    return id;
  };
  ctx.sandbox.clearTimeout = (key) => timers.delete(key);
  return { ...ctx, cache: ctx.sandbox.LF_CACHE, timers,
    async tick(delay) {
      assert.deepEqual([...timers.values()].map((timer) => timer.delay), [delay]);
      const [key, { fn }] = timers.entries().next().value;
      timers.delete(key);
      await fn();
    } };
}

test('旧缓存可继续命中，并迁移到按需写入的缓存分片', async () => {
  const initial = bootBackground();
  const { cacheKey } = initial.sandbox.LF_CORE;
  const provider = initial.sandbox.LF_DEFAULTS.providers[0];
  const key = (text) => cacheKey(provider, 'auto', 'zh-CN', text);
  const legacy = key('old text');
  const ctx = bootBackground({ local: { 'lf:cache': [[legacy, '旧译文']] } });
  const hit = await ctx.send({ type: 'lf:translate', texts: ['old text'] });
  assert.equal(hit.results[0], '旧译文');
  assert.equal(ctx.calls.length, 0);
  const { LF_CACHE: cache } = ctx.sandbox;
  await cache.flush();
  assert.equal(ctx.local['lf:cache'], undefined);
  const oldBucket = Object.keys(ctx.local).find((name) => name.startsWith('lf:cache:'));
  assert.deepEqual(ctx.local[oldBucket][0].slice(0, 2), [legacy, '旧译文']);

  const writes = [];
  const set = ctx.sandbox.chrome.storage.local.set;
  ctx.sandbox.chrome.storage.local.set = async (values) => { writes.push(Object.keys(values)); await set(values); };
  const store = await cache.load(800);
  let index = 0;
  let newer;
  do { newer = key('new ' + index++); } while ('lf:cache:' + (parseInt(newer, 36) % 32) === oldBucket);
  store.set(newer, '新译文', 800);
  await cache.flush();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].length, 1);
  assert.notEqual(writes[0][0], oldBucket);
  const restarted = bootBackground({ local: ctx.local });
  assert.equal((await restarted.sandbox.LF_CACHE.load(800)).get(legacy), '旧译文');
});

test('缓存达到字节预算时逐出冷数据，清除后旧引用不能写回来', async () => {
  const ctx = bootBackground();
  const { LF_CACHE: cache, LF_CORE: { hashStr } } = ctx.sandbox;
  const store = await cache.load(800);
  const first = hashStr('first');
  const second = hashStr('second');
  const third = hashStr('third');
  const large = '译'.repeat(250000);
  store.set(first, large, 800);
  store.set(second, large, 800);
  assert.equal(store.get(first), large);
  store.set(third, large, 800);
  assert.equal(store.get(second), undefined);
  assert.ok(store.get(first) && store.get(third));
  await cache.flush();
  assert.equal((await ctx.send({ type: 'lf:clearCache' }, options)).ok, true);
  store.set(first, 'late', 800);
  await cache.flush();
  assert.equal((await ctx.send({ type: 'lf:cacheStats' }, options)).size, 0);
  assert.ok(!Object.keys(ctx.local).some((name) => name.startsWith('lf:cache')));
});

test('缓存首次写入失败后，无需新翻译即自动写回', async () => {
  const ctx = cacheClock();
  const store = await ctx.cache.load(2);
  store.set('a.a_a', 'A', 2);
  ctx.flags.failLocalSet = true;
  await ctx.tick(1000);
  assert.equal(ctx.flags.localSetCalls, 1);
  assert.deepEqual(ctx.local, {});
  ctx.flags.failLocalSet = false;
  await ctx.tick(1000);
  assert.equal(ctx.flags.localSetCalls, 2);
  assert.deepEqual(ctx.local['lf:cache:10'], [['a.a_a', 'A', 1]]);
  assert.equal(ctx.timers.size, 0);
});

test('持续写入失败时按上限退避，清空会取消旧实例的重试', async () => {
  const ctx = cacheClock();
  const store = await ctx.cache.load(2);
  store.set('a.a_a', 'A', 2);
  ctx.flags.failLocalSet = true;
  const delays = [1000, 1000, 2000, 4000, 8000, 16000, 30000, 30000];
  for (const delay of delays) {
    await ctx.tick(delay);
    store.get('a.a_a');
  }
  assert.equal(ctx.flags.localSetCalls, delays.length);
  const [retry] = ctx.timers.values();
  await ctx.cache.clear();
  assert.equal(ctx.timers.size, 0);
  ctx.flags.failLocalSet = false;
  const replacement = await ctx.cache.load(2);
  store.get('a.a_a');
  await retry.fn();
  assert.equal(replacement.size, 0);
  assert.equal(ctx.flags.localSetCalls, delays.length);
  assert.deepEqual(ctx.local, {});
});

test('写入期间的桶变化并入失败后的下一次写入', async () => {
  const ctx = cacheClock();
  const store = await ctx.cache.load(2);
  const local = ctx.sandbox.chrome.storage.local;
  const set = local.set;
  let rejectWrite;
  local.set = () => new Promise((resolve, reject) => { rejectWrite = reject; });
  store.set('a.a_a', 'A', 2);
  const writing = ctx.tick(1000);
  await Promise.resolve();
  store.set('b.b_b', 'B', 2);
  assert.equal(ctx.timers.size, 0);
  rejectWrite(new Error('暂时不可写'));
  await writing;
  local.set = set;
  await ctx.tick(1000);
  assert.deepEqual(ctx.local['lf:cache:10'], [['a.a_a', 'A', 1]]);
  assert.deepEqual(ctx.local['lf:cache:11'], [['b.b_b', 'B', 2]]);
});

test('缓存命中合并写盘，重启后按最近访问顺序淘汰', async () => {
  const ctx = cacheClock();
  const store = await ctx.cache.load(2);
  store.set('a.a_a', 'A', 2);
  store.set('b.b_b', 'B', 2);
  await ctx.tick(1000);
  for (let i = 0; i < 10; i++) assert.equal(store.get('a.a_a'), 'A');
  assert.equal(ctx.flags.localSetCalls, 1);
  await ctx.tick(1000);
  assert.equal(ctx.flags.localSetCalls, 2);
  assert.equal(ctx.timers.size, 0);

  const restarted = bootBackground({ local: ctx.local });
  const cache = restarted.sandbox.LF_CACHE;
  const afterRestart = await cache.load(2);
  afterRestart.set('c.c_c', 'C', 2);
  assert.equal(afterRestart.get('a.a_a'), 'A');
  assert.equal(afterRestart.get('b.b_b'), undefined);
  assert.equal(afterRestart.get('c.c_c'), 'C');
  await cache.flush();
});
