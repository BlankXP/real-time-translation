'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootBackground } = require('./helpers');

const options = { url: 'chrome-extension://test/options/options.html' };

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
