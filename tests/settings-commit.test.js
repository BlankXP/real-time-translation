'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bootBackground } = require('./helpers');

const provider = { id: 'p1', type: 'openai', enabled: true, baseUrl: 'https://first.example.test/v1', model: 'test' };
const credential = { scope: 'openai https://first.example.test', key: 'previous' };
const seed = () => bootBackground({
  sync: { settings: { providers: [provider], activeProviderId: 'p1' } },
  local: { 'lf:secrets': { providers: { p1: credential }, voice: {} } }
});

const options = { url: 'chrome-extension://test/options/options.html' };
const page = { url: 'https://www.example.test/page', tab: { id: 1, url: 'https://www.example.test/page' } };
const settings = async (ctx) => (await ctx.send({ type: 'lf:getEditableSettings' }, options)).settings;
const save = (ctx, baseline, draft, replaceCredentials) => ctx.send({
  type: 'lf:saveSettings', baseline, settings: draft, replaceCredentials
}, options);

test('同步写入失败时保留原有配置和密钥', async () => {
  const ctx = seed();
  const baseline = await settings(ctx);
  const draft = structuredClone(baseline);
  draft.providers[0].name = 'Changed';
  draft.providers[0].apiKey = 'new';
  ctx.sandbox.chrome.storage.sync.set = async () => { throw new Error('QUOTA_BYTES'); };

  assert.equal((await save(ctx, baseline, draft)).ok, false);
  assert.deepEqual(ctx.sync.settings.providers, [provider]);
  assert.deepEqual(ctx.local['lf:secrets'].providers.p1, credential);
  assert.equal((await settings(ctx)).providers[0].apiKey, 'previous');
});

test('本地回滚写入也失败时，未提交的暂存密钥仍不会被后台使用', async () => {
  const ctx = seed();
  const baseline = await settings(ctx);
  const draft = structuredClone(baseline);
  draft.targetLang = 'de';
  draft.providers[0].apiKey = 'new';
  ctx.sandbox.chrome.storage.sync.set = async () => {
    ctx.flags.failLocalSet = true;
    throw new Error('sync unavailable');
  };

  assert.equal((await save(ctx, baseline, draft)).ok, false);
  assert.equal(ctx.local['lf:secrets'].pending.secrets.providers.p1.key, 'new');
  assert.equal((await settings(ctx)).providers[0].apiKey, 'previous');
});

test('同步已提交但本地暂存清理失败时，后台读到已提交的密钥', async () => {
  const ctx = seed();
  const baseline = await settings(ctx);
  const draft = structuredClone(baseline);
  draft.targetLang = 'fr';
  draft.providers[0].apiKey = 'new';
  const setSync = ctx.sandbox.chrome.storage.sync.set;
  ctx.sandbox.chrome.storage.sync.set = async (values) => {
    await setSync(values);
    ctx.flags.failLocalSet = true;
  };
  assert.equal((await save(ctx, baseline, draft)).ok, true);
  assert.equal((await settings(ctx)).providers[0].apiKey, 'new');
  assert.equal(ctx.sync.settings.targetLang, 'fr');
});

test('预先校验同步配额，超限时不暂存新密钥', async () => {
  const ctx = seed();
  const baseline = await settings(ctx);
  const draft = structuredClone(baseline);
  draft.providers[0].apiKey = 'new';
  draft.providers[0].promptTemplate = '译'.repeat(2900);
  assert.match((await save(ctx, baseline, draft)).error, /8KB/);
  assert.equal(ctx.flags.localSetCalls, 0);
});

test('设置快照合并缓存命中的读取，并在同步或本机凭据变化后刷新', async () => {
  const ctx = seed();
  const { sync, local, onChanged } = ctx.sandbox.chrome.storage;
  let reads = 0;
  const getSync = sync.get;
  sync.get = async (keys) => { reads++; return getSync(keys); };
  await Promise.all(Array.from({ length: 8 }, () => settings(ctx)));
  assert.equal(reads, 1);
  await sync.set({ settings: { ...ctx.sync.settings, targetLang: 'ja' } });
  onChanged.emit({ settings: { newValue: ctx.sync.settings } }, 'sync');
  assert.equal((await settings(ctx)).targetLang, 'ja');
  await local.set({ 'lf:secrets': { providers: { p1: { ...credential, key: 'updated' } } } });
  onChanged.emit({ 'lf:secrets': {} }, 'local');
  assert.equal((await settings(ctx)).providers[0].apiKey, 'updated');
  assert.equal(reads, 3);
});

test('后台拒绝保存零个启用引擎，也拒绝把 URL 凭据写入同步设置', async () => {
  const ctx = seed();
  const baseline = await settings(ctx);
  const draft = structuredClone(baseline);
  draft.providers[0].enabled = false;
  assert.match((await save(ctx, baseline, draft)).error, /至少需要保留一个启用/);
  draft.providers[0].enabled = true;
  draft.providers[0].baseUrl = 'https://first.example.test/v1?token=private-marker';
  assert.match((await save(ctx, baseline, draft)).error, /接口地址不能包含/);
  assert.deepEqual(ctx.sync.settings.providers, [provider]);
});

test('旧同步配置中的 URL 查询参数会从公开设置及同步存储清除', async () => {
  const ctx = seed();
  ctx.sync.settings.providers[0].baseUrl += '?token=private-marker';
  ctx.sync.settings.voice = { openai: { baseUrl: 'https://user:pass@asr.example.test/v1' } };
  const publicSettings = await ctx.send({ type: 'lf:getSettings' }, page);
  assert.ok(publicSettings.ok);
  assert.equal(publicSettings.settings.providers[0].baseUrl, provider.baseUrl);
  assert.equal(publicSettings.settings.voice.openai.baseUrl, 'https://asr.example.test/v1');
  assert.doesNotMatch(JSON.stringify(ctx.sync.settings), /private-marker|user:pass/);
});

test('同时保存的独立字段和站点规则不会相互覆盖', async () => {
  const ctx = seed();
  const baseline = await settings(ctx);
  const tasks = [
    ctx.send({ type: 'lf:patchSettings', patch: { targetLang: 'ja' } }, { url: 'chrome-extension://test/popup/popup.html' }),
    ctx.send({ type: 'lf:patchSettings', patch: { siteAuto: true } }, page),
    save(ctx, baseline, { ...baseline, displayMode: 'hover' })
  ];
  assert.ok((await Promise.all(tasks)).every((result) => result.ok));
  const result = await settings(ctx);
  assert.equal(result.targetLang, 'ja');
  assert.equal(result.displayMode, 'hover');
  assert.equal(result.siteRules['example.test'].auto, true);
  assert.equal(result.providers[0].apiKey, 'previous');
  assert.equal((await ctx.send({ type: 'lf:getEditableSettings' }, page)).ok, false);
});

test('本机设置或同步配置更换来源后，实际翻译请求不带旧凭据', async () => {
  const ctx = seed();
  const baseline = await settings(ctx);
  const draft = structuredClone(baseline);
  draft.providers[0].baseUrl = 'https://second.example.test/v1';
  assert.equal((await save(ctx, baseline, draft)).ok, true);
  assert.equal((await ctx.send({ type: 'lf:testProvider', providerId: 'p1' }, options)).ok, true);
  assert.equal(ctx.calls.at(-1).opts.headers.Authorization, undefined);

  const synced = seed();
  synced.sync.settings.providers[0].baseUrl = draft.providers[0].baseUrl;
  assert.equal((await synced.send({ type: 'lf:testProvider', providerId: 'p1' }, options)).ok, true);
  assert.equal(synced.calls.at(-1).opts.headers.Authorization, undefined);
});

test('同步切换接口后的无关设置编辑会保留暂时不匹配的已绑定密钥', async () => {
  const ctx = seed();
  ctx.sync.settings.providers[0].baseUrl = 'https://other.example.test/v1';
  const baseline = await settings(ctx);
  assert.equal(baseline.providers[0].apiKey, undefined);
  assert.equal((await save(ctx, baseline, { ...baseline, displayMode: 'hover' })).ok, true);
  assert.deepEqual(ctx.local['lf:secrets'].providers.p1, credential);
});

test('显式替换设置中的凭据会清除暂时不匹配的本地密钥', async () => {
  const ctx = seed();
  ctx.sync.settings.providers[0].baseUrl = 'https://other.example.test/v1';
  const baseline = await settings(ctx);
  assert.equal((await save(ctx, baseline, baseline, true)).ok, true);
  assert.deepEqual(ctx.local['lf:secrets'].providers, {});
});

test('黑名单拒绝来自站点的翻译和直播，即使请求自带另一个标签页 ID', async () => {
  const ctx = seed();
  ctx.sync.settings.blacklist = ['EXAMPLE.test.'];
  ctx.sandbox.chrome.tabs.get = async (id) => {
    assert.equal(id, page.tab.id);
    return page.tab;
  };
  assert.match((await ctx.send({ type: 'lf:translate', texts: ['text'] }, page)).error, /禁用/);
  assert.match((await ctx.send({ type: 'lf:startLive', tabId: 2 }, page)).error, /来源不受信任/);
  assert.match((await ctx.send({ type: 'lf:startLive', tabId: 1 }, { url: 'chrome-extension://test/popup/popup.html' })).error, /禁用/);
  assert.equal(ctx.calls.length, 0);
});

test('本地存储仅开放给受信任上下文，消息权限和参数在触发操作前校验', async () => {
  const ctx = seed();
  assert.equal(ctx.flags.localAccess, 'TRUSTED_CONTEXTS');
  assert.equal((await ctx.send({ type: 'lf:clearCache' }, page)).ok, false);
  assert.equal((await ctx.send({ type: 'lf:off:notice', tabId: 1, text: 'test' }, page)).ok, false);
  assert.equal((await ctx.send({ type: 'lf:getEditableSettings' }, { ...options, id: 'foreign' })).ok, false);
  for (const texts of [[], ['ok', 42], Array(17).fill('test'), ['x'.repeat(16001)]]) {
    assert.match((await ctx.send({ type: 'lf:translate', texts }, page)).error, /格式无效/);
  }
  assert.match((await ctx.send({ type: 'lf:patchSettings', patch: { activeProviderId: 'p1' } }, page)).error, /格式无效/);
  assert.match((await ctx.send({ type: 'lf:patchSettings', patch: { displayMode: 'invalid' } }, page)).error, /格式无效/);
  assert.match((await ctx.send({ type: 'lf:patchSettings', patch: { targetLang: 'unconfigured' } }, page)).error, /语言未配置/);
  assert.equal(ctx.calls.length, 0);
});

test('新增黑名单规则取消在途请求，并阻止同一批次余下的文本发送', async () => {
  let started;
  const firstFetch = new Promise((resolve) => { started = resolve; });
  const ctx = bootBackground({ sync: { settings: { activeProviderId: 'google-free', advanced: { concurrency: 1 } } },
    fetch: (url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      started();
    }) });
  const result = ctx.send({ type: 'lf:translate', texts: ['first', 'second'] }, page);
  await firstFetch;
  ctx.sync.settings.blacklist = ['example.test'];
  ctx.sandbox.chrome.storage.onChanged.emit({ settings: { newValue: ctx.sync.settings } }, 'sync');
  assert.equal((await result).ok, false);
  assert.equal(ctx.calls.length, 1);
});
