/* 引擎适配层：加载顺序 / 错误文案 / JSON 抠取 / 分发 —— 用 stub fetch 覆盖请求分支 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { loadShared, bootBackground } = require('./helpers');

// 与 background.js 的 importScripts 顺序保持一致：顺序错了这里会先炸
loadShared('shared/langs.js');
loadShared('shared/defaults.js');
loadShared('shared/translate-core.js');
loadShared('background/engines.js');

const { callEngine, humanError, extractJsonArray, API, humanFetchError, fetchJSON } = globalThis.LF_ENGINES;

test('Bing 冷启动并发共享鉴权，第一个调用者取消不影响其他批次', async () => {
  let finishAuth;
  let authSignal;
  const ctx = bootBackground({ fetch: (url, opts) => {
    if (url.endsWith('/auth')) {
      authSignal = opts.signal;
      return new Promise((resolve) => { finishAuth = resolve; });
    }
    const texts = JSON.parse(opts.body);
    return { ok: true, text: async () => JSON.stringify(texts.map(({ Text }) => ({ translations: [{ text: Text }] }))) };
  } });
  const translate = (text, signal) => ctx.sandbox.LF_ENGINES.callEngine({ type: 'bing-free' }, [text], 'en', 'zh-CN', signal);
  const first = new AbortController();
  const cancelled = translate('first', first.signal);
  const second = translate('second');
  const third = translate('third', new AbortController().signal);
  first.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(authSignal.aborted, false);
  assert.equal(ctx.calls.length, 1);
  finishAuth({ ok: true, text: async () => 'test-token' });
  assert.deepStrictEqual(Array.from(await second), ['second']);
  assert.deepStrictEqual(Array.from(await third), ['third']);
  assert.equal(ctx.calls.length, 3);
});

test('Bing 共享鉴权失败后，下一批请求可以重新鉴权', async () => {
  let authCalls = 0;
  const ctx = bootBackground({ fetch: async (url) => {
    if (!url.endsWith('/auth')) return { ok: true, text: async () => '[{"translations":[{"text":"恢复"}]}]' };
    if (++authCalls === 1) return { ok: false, status: 503 };
    return { ok: true, text: async () => 'test-token' };
  } });
  const translate = (text) => ctx.sandbox.LF_ENGINES.callEngine({ type: 'bing-free' }, [text], 'en', 'zh-CN');
  await Promise.all([assert.rejects(translate('one'), /503/), assert.rejects(translate('two'), /503/)]);
  assert.equal(authCalls, 1);
  assert.deepStrictEqual(Array.from(await translate('three')), ['恢复']);
  assert.equal(authCalls, 2);
});

test('按 Service Worker 的加载顺序可正常挂载模块', () => {
  assert.ok(globalThis.LF && globalThis.LF_DEFAULTS);
  assert.ok(globalThis.LF_CORE && typeof globalThis.LF_CORE.cacheKey === 'function');
  assert.ok(globalThis.LF_ENGINES && typeof globalThis.LF_ENGINES.callEngine === 'function');
});

/**
 * 用固定响应替换全局 fetch（每个用例后自动还原）。
 * 注意必须 async + `return await fn()`：直接 `return fn()` 会让 finally 在
 * promise 落定之前就执行，等于把真实 fetch 还回去了 —— 测试会悄悄打真实网络。
 */
async function withFetch(payload, status, fn) {
  const prev = globalThis.fetch;
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  globalThis.fetch = async () => ({
    ok: !status || (status >= 200 && status < 300),
    status: status || 200,
    text: async () => body
  });
  try {
    return await fn();
  } finally {
    globalThis.fetch = prev;
  }
}

test('humanError 把常见状态码翻成可执行提示', () => {
  assert.match(humanError(401, { error: { message: 'bad key' } }), /API Key 无效/);
  assert.match(humanError(403, {}), /API Key 无效/);
  assert.match(humanError(429, {}), /请求过于频繁/);
  assert.match(humanError(404, {}), /接口地址或模型名不存在/);
  assert.match(humanError(503, {}), /暂时不可用/);
  assert.match(humanError(400, 'private marker'), /HTTP 400/);
  assert.doesNotMatch(humanError(400, 'private marker'), /private marker/);
});

test('extractJsonArray 容忍围栏与前后废话', () => {
  assert.deepStrictEqual(extractJsonArray(['a', 'b']), ['a', 'b']);
  assert.deepStrictEqual(extractJsonArray('["a","b"]'), ['a', 'b']);
  assert.deepStrictEqual(extractJsonArray('```json\n["a","b"]\n```'), ['a', 'b']);
  assert.deepStrictEqual(extractJsonArray('好的，结果如下：\n["a","b"]\n以上。'), ['a', 'b']);
  assert.strictEqual(extractJsonArray('not json'), null);
  assert.strictEqual(extractJsonArray('{"a":1}'), null);
});

test('callEngine 按类型分发（google / mymemory 单条包装）', async () => {
  await withFetch([[[ '你好', 'hello', null, null, 1 ]], null, 'en'], 200, async () => {
    const out = await callEngine({ type: 'google-free' }, ['hello'], 'auto', 'zh-CN');
    assert.deepStrictEqual(out, ['你好']);
  });

  await withFetch({ responseData: { translatedText: '你好世界' } }, 200, async () => {
    const out = await callEngine({ type: 'mymemory' }, ['hello world'], 'en', 'zh-CN');
    assert.deepStrictEqual(out, ['你好世界']);
  });
});

test('callEngine 未知类型直接报错', async () => {
  await assert.rejects(() => callEngine({ type: 'nope' }, ['x'], 'auto', 'zh-CN'), /未知引擎类型/);
});

test('DeepL 缺 Key 时给出可执行提示（不发请求）', async () => {
  await assert.rejects(
    () => callEngine({ type: 'deepl', plan: 'free', apiKey: '' }, ['x'], 'auto', 'zh-CN'),
    /请先在设置中填写 DeepL API Key/
  );
});

test('OpenAI 兼容：远程 http 地址被拒绝，不发请求', async () => {
  await assert.rejects(
    () => callEngine({ type: 'openai', baseUrl: 'http://api.example.com/v1', model: 'm' }, ['x'], 'auto', 'zh-CN'),
    /必须使用 https/
  );
});

test('OpenAI 兼容：局域网 http 地址可用（与设置页校验规则一致）', async () => {
  const payload = { choices: [{ message: { content: '["局域网"]' } }] };
  await withFetch(payload, 200, async () => {
    const out = await callEngine(
      { type: 'openai', baseUrl: 'http://192.168.1.9:8080/v1', model: 'm' },
      ['lan'], 'auto', 'zh-CN'
    );
    assert.deepStrictEqual(out, ['局域网']);
  });
});

test('OpenAI 兼容：正常返回等长数组', async () => {
  const payload = { choices: [{ message: { content: '["甲","乙"]' } }] };
  await withFetch(payload, 200, async () => {
    const out = await callEngine(
      { type: 'openai', baseUrl: 'https://api.x/v1', model: 'm', temperature: 0 },
      ['a', 'b'], 'auto', 'zh-CN'
    );
    assert.deepStrictEqual(out, ['甲', '乙']);
  });
});

test('OpenAI 兼容：空字符串、null、对象和错位的 JSON 数组不会被当成译文', async () => {
  const provider = { type: 'openai', baseUrl: 'https://api.example.test/v1', model: 'test' };
  for (const item of ['', '  ', null, { text: 'wrong shape' }]) {
    const payload = { choices: [{ message: { content: JSON.stringify([item]) } }] };
    await withFetch(payload, 200, () => assert.rejects(callEngine(provider, ['original'], 'en', 'zh-CN'), /空译文或格式异常/));
  }
  await withFetch({ choices: [{ message: { content: '["only one"]' } }] }, 200,
    () => assert.rejects(callEngine(provider, ['first', 'second'], 'en', 'zh-CN'), /数量与输入不一致/));
});

test('OpenAI 兼容：损坏的 JSON 和非文本消息不会触发按行兜底', async () => {
  const provider = { type: 'openai', baseUrl: 'https://api.example.test/v1', model: 'test' };
  for (const content of ['["unfinished"', '{"bad": true}', { text: 'not a message string' }]) {
    await withFetch({ choices: [{ message: { content } }] }, 200,
      () => assert.rejects(callEngine(provider, ['original'], 'en', 'zh-CN'), /格式异常/));
  }
});

test('OpenAI 兼容：非 JSON 格式按行兜底，数量仍不一致时报错', async () => {
  await withFetch({ choices: [{ message: { content: '1. 甲\n2. 乙' } }] }, 200, async () => {
    const out = await callEngine(
      { type: 'openai', baseUrl: 'https://api.x/v1', model: 'm' }, ['a', 'b'], 'auto', 'zh-CN'
    );
    assert.deepStrictEqual(out, ['甲', '乙']);
  });
  await withFetch({ choices: [{ message: { content: '只有一行' } }] }, 200, async () => {
    await assert.rejects(
      () => callEngine({ type: 'openai', baseUrl: 'https://api.x/v1', model: 'm' }, ['a', 'b'], 'auto', 'zh-CN'),
      /译文数量与输入不一致/
    );
  });
});

test('各引擎上限表齐备（调度层依赖它切批）', () => {
  ['bing-free', 'google-free', 'mymemory', 'deepl', 'openai'].forEach((t) => {
    assert.ok(API[t] && API[t].batch >= 1 && API[t].maxSize > 0, '缺少引擎配置：' + t);
  });
});

test('MyMemory 按 UTF-8 字节切分，Google 按 URL 编码后长度切分', () => {
  const { splitLongText } = LF_CORE;
  const source = '译😀'.repeat(230);
  const mm = API.mymemory;
  const pieces = splitLongText(source, mm.maxSize, mm.measure);
  assert.equal(pieces.join(''), source);
  assert.ok(pieces.length > 1 && pieces.every((part) => Buffer.byteLength(part) <= 500));
  const google = API['google-free'];
  const encoded = splitLongText(source.repeat(2), google.maxSize, google.measure);
  assert.equal(encoded.join(''), source.repeat(2));
  assert.ok(encoded.length > 1 && encoded.every((part) => encodeURIComponent(part).length <= 7000));
});

test('DeepL 按序列化字节控制完整请求体，包括引号和控制字符的转义', async () => {
  const provider = { type: 'deepl', apiKey: 'dummy' };
  const { splitLongText, chunkTexts } = LF_CORE;
  const { batch, maxSize, measure } = API.deepl;
  const chunks = chunkTexts(splitLongText('"\u0001译'.repeat(26000), maxSize, measure), batch, maxSize, measure);
  assert.ok(chunks.length > 1);
  const originalFetch = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    assert.ok(Buffer.byteLength(options.body) <= 112 * 1024);
    sent++;
    return { ok: true, text: async () => JSON.stringify({ translations: body.text.map(() => ({ text: 'ok' })) }) };
  };
  try {
    for (const chunk of chunks) await callEngine(provider, chunk, 'en', 'zh-CN');
    await assert.rejects(callEngine(provider, ['译'.repeat(40000)], 'en', 'zh-CN'), /请求体超出/);
    assert.equal(sent, chunks.length);
  } finally { globalThis.fetch = originalFetch; }
});

/* ---------- 网络层错误文案 & 返回条数校验 ---------- */

/** 按 URL 关键字路由的 fetch 桩：Bing 要先取 token 再翻译，两次响应形态不同 */
async function withFetchByUrl(routes, fn) {
  const prev = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const key = Object.keys(routes).find((k) => String(url).indexOf(k) !== -1);
    if (!key) throw new Error('测试桩未预置该请求：' + url);
    const r = routes[key];
    const body = typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return {
      ok: r.status ? (r.status >= 200 && r.status < 300) : true,
      status: r.status || 200,
      text: async () => body
    };
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = prev;
  }
}

test('humanFetchError：断网与超时都翻成可执行中文', () => {
  const net = humanFetchError(new TypeError('Failed to fetch'), 20000);
  assert.match(net, /无法连接翻译服务/);
  assert.ok(!/Failed to fetch/.test(net), '浏览器英文原文不该出现在提示里');

  const abort = new Error('The user aborted a request.');
  abort.name = 'AbortError';
  assert.match(humanFetchError(abort, 45000), /超时（45 秒无响应）/);

  const cert = humanFetchError(new Error('net::ERR_CERT_AUTHORITY_INVALID private marker'), 20000);
  assert.match(cert, /证书验证失败/);
  assert.doesNotMatch(cert, /private marker|ERR_CERT/);
});

test('fetchJSON：fetch 抛 TypeError 时不把英文原文抛给用户', async () => {
  const prev = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  try {
    await assert.rejects(
      () => fetchJSON('https://api.x/v1/translate', {}),
      (e) => {
        assert.match(e.message, /无法连接翻译服务/);
        assert.ok(!/Failed to fetch/.test(e.message));
        return true;
      }
    );
  } finally {
    globalThis.fetch = prev;
  }
});

test('Bing：返回条数少于输入时直接报错（不再让分片错位）', async () => {
  await withFetchByUrl({
    'edge.microsoft.com/translate/auth': { body: 'fake-token' },
    'api-edge.cognitive': { body: [{ translations: [{ text: '甲' }] }] }
  }, async () => {
    await assert.rejects(
      () => callEngine({ type: 'bing-free' }, ['a', 'b'], 'auto', 'zh-CN'),
      /返回条数与输入不一致（期望 2，实际 1）/
    );
  });
});

test('Bing：缺译文时报错，而不是把原文当译文返回', async () => {
  await withFetchByUrl({
    'edge.microsoft.com/translate/auth': { body: 'fake-token' },
    'api-edge.cognitive': { body: [{ translations: [{ text: '甲' }] }, {}] }
  }, async () => {
    await assert.rejects(
      () => callEngine({ type: 'bing-free' }, ['a', 'b'], 'auto', 'zh-CN'),
      /返回缺少译文/
    );
  });
});

test('Bing：正常返回等长数组', async () => {
  await withFetchByUrl({
    'edge.microsoft.com/translate/auth': { body: 'fake-token' },
    'api-edge.cognitive': { body: [{ translations: [{ text: '甲' }] }, { translations: [{ text: '乙' }] }] }
  }, async () => {
    const out = await callEngine({ type: 'bing-free' }, ['a', 'b'], 'auto', 'zh-CN');
    assert.deepStrictEqual(out, ['甲', '乙']);
  });
});

test('DeepL：返回条数与输入不一致时报错，而不是回退原文', async () => {
  await withFetch({
    translations: [{ text: '甲' }]
  }, 200, async () => {
    await assert.rejects(
      () => callEngine({ type: 'deepl', plan: 'free', apiKey: 'k' }, ['a', 'b'], 'auto', 'zh-CN'),
      /返回条数与输入不一致（期望 2，实际 1）/
    );
  });
});

test('DeepL 分别发送源语言编码和对应的简繁中文目标编码', async () => {
  const ctx = bootBackground({ fetch: async () => ({ ok: true,
    text: async () => JSON.stringify({ translations: [{ text: '译文' }] }) }) });
  const translate = ctx.sandbox.LF_ENGINES.callEngine;
  const provider = { type: 'deepl', apiKey: 'test' };
  await translate(provider, ['test'], 'en', 'zh-TW');
  await translate(provider, ['test'], 'pt', 'zh-CN');
  assert.deepStrictEqual(ctx.calls.map((call) => {
    const request = JSON.parse(call.opts.body);
    return [request.source_lang, request.target_lang];
  }), [['EN', 'ZH-HANT'], ['PT', 'ZH-HANS']]);
});
