/*
 * BPFlow — 翻译引擎适配层
 * 依赖：shared/langs.js（LF 语言编码映射）、globalThis.fetch
 * 由 background.js 通过 importScripts('engines.js') 加载，挂到 LF_ENGINES。
 *
 * 每个适配器只负责「一次请求 → 与输入等长的译文数组」，
 * 分片、并发、缓存、重试策略都在 background.js 的调度层，互不纠缠。
 */
/* global LF, LF_VALIDATE_ENDPOINT */
(function (g) {
  'use strict';

  const encoder = new TextEncoder();
  const utf8Size = (text) => encoder.encode(text).length;
  const googleQuerySize = (text) => encodeURIComponent(text.toWellFormed()).length;
  const MAX_DEEPL_BODY = 112 * 1024; // 128 KiB 全请求预算中为 HTTP 首部留 16 KiB。

  /** measure 计算文本部分的预算，适配器发送前再核对完整 URL 或请求体。 */
  const API = {
    'bing-free':   { batch: 20, maxSize: 40000 },
    'google-free': { batch: 1, maxSize: 7000, measure: googleQuerySize },
    'mymemory':    { batch: 1, maxSize: 500, measure: utf8Size },
    'deepl':       { batch: 25, maxSize: MAX_DEEPL_BODY - 1024, measure: (text) => utf8Size(JSON.stringify(text)) - 2 },
    'openai':      { batch: 16, maxSize: 6000 }
  };

  /**
   * 网络层失败的可读化。
   * fetch 自身失败（断网 / DNS / TLS / 被拦截）抛的是 `TypeError: Failed to fetch`，
   * 中文用户读不懂；超时则是我们自己 abort 出来的 AbortError —— 两者都不带 HTTP 状态码，
   * 因此不会被 humanError 覆盖。这里是错误文案链路的最后一层。
   */
  function humanFetchError(e, timeoutMs) {
    const name = (e && e.name) || '';
    const msg = String((e && e.message) || e || '');
    if (name === 'AbortError' || /aborted|abort/i.test(msg)) {
      return '翻译服务响应超时（' + Math.round((Number(timeoutMs) || 20000) / 1000) + ' 秒无响应），请稍后重试或更换引擎';
    }
    const hint = /\bERR_CERT_[A-Z_]+\b/.test(msg) ? '，证书验证失败' : '';
    return '无法连接翻译服务' + hint + '，请检查网络连接或接口地址是否正确';
  }

  async function fetchJSON(url, options, timeoutMs, signal) {
    const ctrl = new AbortController();
    signal?.throwIfAborted();
    const cancel = () => ctrl.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    const limit = timeoutMs || 20000;
    const timer = setTimeout(() => ctrl.abort(), limit);
    try {
      let res;
      let text;
      try {
        res = await fetch(url, Object.assign({}, options, { signal: ctrl.signal }));
        if (res.ok) text = await res.text();
      } catch (e) {
        throw new Error(humanFetchError(e, limit));
      }
      if (!res.ok) {
        const err = new Error(humanError(res.status));
        err.status = res.status;
        throw err;
      }
      try { return JSON.parse(text); } catch (e) { return text; }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }

  /** 服务端错误体可能回显输入或凭据，仅根据状态码生成提示。 */
  function humanError(status) {
    if (status === 401 || status === 403) return 'API Key 无效或未授权（HTTP ' + status + '）';
    if (status === 429) return '请求过于频繁，已被限流，请稍后重试';
    if (status === 404) return '接口地址或模型名不存在（HTTP 404）';
    if (status >= 500) return '翻译服务暂时不可用（HTTP ' + status + '）';
    return '请求失败（HTTP ' + status + '），请检查接口地址、模型和请求参数';
  }

  /* ---------- Bing（免费，Edge 同源接口） ---------- */

  let bingTokenCache = null; // {token, exp}
  let bingTokenRequest;

  async function requestBingToken() {
    const data = await fetchJSON('https://edge.microsoft.com/translate/auth');
    const token = typeof data === 'string' ? data.trim() : '';
    if (!token) throw new Error('无法获取 Bing 翻译令牌');
    // JWT 有效期约 10 分钟，保守按 8 分钟计
    bingTokenCache = { token, exp: Date.now() + 8 * 60 * 1000 };
    return token;
  }

  async function bingToken(signal) {
    signal?.throwIfAborted();
    if (bingTokenCache && bingTokenCache.exp > Date.now() + 30000) return bingTokenCache.token;
    bingTokenRequest ??= requestBingToken().finally(() => { bingTokenRequest = undefined; });
    if (!signal) return bingTokenRequest;

    // 单次调用取消时，只结束本次等待。共享请求使用 fetchJSON 自身的超时。
    let cancel;
    try {
      return await new Promise((resolve, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
        bingTokenRequest.then(resolve, reject);
      });
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  async function callBing(texts, source, target, signal) {
    const token = await bingToken(signal);
    let url = 'https://api-edge.cognitive.microsofttranslator.com/translate?api-version=3.0&to=' + encodeURIComponent(LF.toBing(target));
    if (source && source !== 'auto') url += '&from=' + encodeURIComponent(LF.toBing(source));
    const data = await fetchJSON(url, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(texts.map((t) => ({ Text: t })))
    }, undefined, signal);
    if (!Array.isArray(data)) throw new Error('Bing 翻译返回格式异常');
    // 条数必须严格相等：少一条会让后续分片整体错位，多一条说明服务端把输入拆开了，
    // 两者都不可信。旧实现只按 data 长度 map，缺项时下游只会得到"没有原因的失败"。
    if (data.length !== texts.length) {
      throw new Error('Bing 返回条数与输入不一致（期望 ' + texts.length + '，实际 ' + data.length + '），请重试');
    }
    // 缺译文时不再回退成原文：那等于把"没翻"当"翻好了"显示，比报错更难发现
    return data.map((item) => {
      const t = item && item.translations && item.translations[0] && item.translations[0].text;
      if (typeof t !== 'string' || !t.trim()) throw new Error('Bing 返回缺少译文，请重试');
      return t;
    });
  }

  /* ---------- Google（免费公共接口，逐句） ---------- */

  async function callGoogle(text, source, target, signal) {
    const sl = (!source || source === 'auto') ? 'auto' : source;
    const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&dt=t'
      + '&sl=' + encodeURIComponent(sl) + '&tl=' + encodeURIComponent(target)
      + '&q=' + encodeURIComponent(text.toWellFormed());
    if (url.length > 8192) throw new Error('Google 请求地址超出长度上限');
    const data = await fetchJSON(url, { method: 'GET' }, undefined, signal);
    if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error('Google 翻译返回格式异常');
    return data[0].map((seg) => (typeof seg?.[0] === 'string' ? seg[0] : '')).join('');
  }

  /* ---------- MyMemory（免费，逐句，不支持 auto） ---------- */

  async function callMyMemory(text, source, target, signal) {
    if (utf8Size(text) > API.mymemory.maxSize) throw new Error('MyMemory 原文超过 500 字节');
    const src = (!source || source === 'auto') ? LF.quickDetect(text) : source;
    const url = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(text.toWellFormed())
      + '&langpair=' + encodeURIComponent(src + '|' + target);
    const data = await fetchJSON(url, { method: 'GET' }, undefined, signal);
    if (data && (data.responseStatus == null || Number(data.responseStatus) === 200) && data.responseData?.translatedText) {
      return data.responseData.translatedText;
    }
    throw new Error('MyMemory 翻译失败');
  }

  /* ---------- DeepL ---------- */

  async function callDeepl(prov, texts, source, target, signal) {
    if (!prov.apiKey) throw new Error('请先在设置中填写 DeepL API Key');
    const base = prov.plan === 'pro' ? 'https://api.deepl.com' : 'https://api-free.deepl.com';
    const body = { text: texts, target_lang: LF.toDeeplTarget(target) };
    if (source && source !== 'auto') body.source_lang = LF.toDeeplSource(source);
    const payload = JSON.stringify(body);
    if (utf8Size(payload) > MAX_DEEPL_BODY) throw new Error('DeepL 请求体超出大小上限');
    const data = await fetchJSON(base + '/v2/translate', {
      method: 'POST',
      headers: { 'Authorization': 'DeepL-Auth-Key ' + prov.apiKey, 'Content-Type': 'application/json' },
      body: payload
    }, undefined, signal);
    if (!data || !Array.isArray(data.translations)) throw new Error('DeepL 返回格式异常');
    if (data.translations.length !== texts.length) {
      throw new Error('DeepL 返回条数与输入不一致（期望 ' + texts.length + '，实际 ' + data.translations.length + '），请重试');
    }
    return data.translations.map((t) => {
      if (!t || typeof t.text !== 'string') throw new Error('DeepL 返回缺少译文，请重试');
      return t.text;
    });
  }

  /* ---------- OpenAI 兼容（自定义模型） ---------- */

  /** 从模型输出里抠出 JSON 数组（容忍 ```json 围栏与前后废话） */
  function extractJsonArray(raw) {
    if (Array.isArray(raw)) return raw;
    const s = String(raw || '').trim();
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
    const body = fence ? fence[1].trim() : s;
    const m = body.match(/\[[\s\S]*\]/);
    if (!m) return null;
    try {
      const arr = JSON.parse(m[0]);
      return Array.isArray(arr) ? arr : null;
    } catch (e) {
      return null;
    }
  }

  async function callOpenAI(prov, texts, source, target, signal) {
    if (!prov.baseUrl) throw new Error('请先在设置中填写接口地址（Base URL）');
    if (!prov.model) throw new Error('请先在设置中填写模型名称');

    const srcName = (!source || source === 'auto') ? '自动识别的源语言' : LF.langName(source);
    const tgtName = LF.langName(target);

    let sys;
    if (prov.promptTemplate && prov.promptTemplate.trim()) {
      const values = { source: srcName, target: tgtName, texts: JSON.stringify(texts) };
      sys = prov.promptTemplate
        .replace(/\{(source|target|texts)\}/g, (match, key) => values[key]);
    } else {
      sys = '你是一个专业的网页翻译引擎。请将用户给出的 JSON 字符串数组中的每段文本从' + srcName + '翻译为' + tgtName
        + '。要求：忠实原意、符合' + tgtName + '表达习惯、保留专有名词与数字格式、不添加任何解释。'
        + '仅输出一个等长的 JSON 字符串数组（' + texts.length + ' 个元素），不要输出其他任何内容。';
    }

    const url = String(prov.baseUrl).replace(/\/+$/, '') + '/chat/completions';
    // 纵深防御：老配置里可能残留 http:// 远程地址，绝不把 Bearer Key 明文发出去。
    // 规则必须与设置页一致（LF_VALIDATE_ENDPOINT 放行局域网 http），否则会出现
    // 「保存时通过、请求时被拒」——配了局域网 Ollama 却永远翻不了。
    const ep = LF_VALIDATE_ENDPOINT(url);
    if (!ep.ok) throw new Error(ep.error);
    const data = await fetchJSON(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        ...(prov.apiKey ? { 'Authorization': 'Bearer ' + prov.apiKey } : {})
      },
      body: JSON.stringify({
        model: prov.model,
        temperature: typeof prov.temperature === 'number' ? prov.temperature : 0.1,
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: JSON.stringify(texts) }
        ]
      })
    }, 45000, signal);

    const content = data && data.choices && data.choices[0] && data.choices[0].message
      && data.choices[0].message.content;
    const arr = extractJsonArray(content);
    if (!arr) {
      // 只给普通文本按行兜底，损坏的结构化响应不应出现在译文中。
      if (typeof content !== 'string' || /^(?:\[|\{|```)/.test(content.trim())) {
        throw new Error('模型返回格式异常，请更换模型或调整提示词');
      }
      const lines = content.split(/\n+/).map((s) => s.replace(/^\s*\d+[.、)\]]\s*/, '').trim()).filter(Boolean);
      if (lines.length === texts.length) return lines;
      throw new Error('模型返回的译文数量与输入不一致（期望 ' + texts.length + '），请更换模型或调整提示词');
    }
    return arr;
  }

  /* ---------- 统一入口 ---------- */

  /**
   * 按引擎类型分发一次翻译请求。
   * @param {object} prov provider（含 type/apiKey/plan/baseUrl/model…）
   * @param {string[]} texts 已按批切好的文本（google/mymemory 只会传 1 条）
   * @returns {Promise<string[]>} 与 texts 等长
   */
  async function callEngine(prov, texts, source, target, signal) {
    let results;
    switch (prov.type) {
      case 'bing-free': results = await callBing(texts, source, target, signal); break;
      case 'google-free': results = [await callGoogle(texts[0], source, target, signal)]; break;
      case 'mymemory': results = [await callMyMemory(texts[0], source, target, signal)]; break;
      case 'deepl': results = await callDeepl(prov, texts, source, target, signal); break;
      case 'openai': results = await callOpenAI(prov, texts, source, target, signal); break;
      default: throw new Error('未知引擎类型：' + prov.type);
    }
    if (results.length !== texts.length) throw new Error('引擎返回的译文数量与输入不一致，请重试');
    if (results.some((text) => typeof text !== 'string' || !text.trim())) throw new Error('引擎返回空译文或格式异常，请重试');
    return results;
  }

  g.LF_ENGINES = { API, callEngine, fetchJSON, humanError, humanFetchError, extractJsonArray, bingToken };
})(globalThis);
