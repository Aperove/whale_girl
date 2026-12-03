'use strict';

/**
 * 向量（embedding）服务：只认 OpenAI 兼容的 POST {baseUrl}/embeddings。
 *
 * 为什么单独一套而不是复用聊天客户端：
 *   - DeepSeek 官方没有 embedding 接口，客服用户最常见的组合是「DeepSeek 聊天 + 硅基流动 bge-m3 向量」，
 *     两边的地址、Key、模型必须能分开配；
 *   - embedding 是无状态的批量请求，不需要聊天客户端里的思考降级、流式、备用服务商那一大套。
 *
 * 失败一律抛带 code/status/detail 的 Error（describeError 能直接打结构证据），
 * 由知识库服务决定降级成「只用关键词检索」，不往对话流程里抛。
 */
const http = require('node:http');
const https = require('node:https');
const { loadSettings, resolveRuntime, isLocalUrl, normalizeBaseUrl } = require('../infra/config');

/**
 * 向量服务预设。batch 是单次请求最多几条文本：百炼 text-embedding-v3/v4 官方上限 10，
 * 其余服务都比 10 大，统一按服务商最保守的值走，避免一次 400 整批失败。
 */
const EMBEDDING_PROVIDERS = {
  siliconflow: {
    label: '硅基流动 SiliconFlow（bge-m3 免费）',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'BAAI/bge-m3',
    models: ['BAAI/bge-m3', 'Qwen/Qwen3-Embedding-0.6B', 'Qwen/Qwen3-Embedding-4B', 'netease-youdao/bce-embedding-base_v1'],
    needsKey: true,
    batch: 32,
  },
  zhipu: {
    label: '智谱 embedding-3',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'embedding-3',
    models: ['embedding-3', 'embedding-2'],
    needsKey: true,
    batch: 32,
  },
  qwen: {
    label: '通义千问 DashScope text-embedding',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'text-embedding-v4',
    models: ['text-embedding-v4', 'text-embedding-v3'],
    needsKey: true,
    batch: 10,
  },
  doubao: {
    label: '豆包 Doubao Embedding（火山方舟）',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    model: 'doubao-embedding-text-240715',
    models: ['doubao-embedding-text-240715'],
    needsKey: true,
    batch: 32,
  },
  ollama: {
    label: '本地 Ollama（免 Key）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'bge-m3',
    models: ['bge-m3', 'nomic-embed-text', 'qwen3-embedding'],
    needsKey: false,
    batch: 16,
  },
  custom: {
    label: '自定义 OpenAI 兼容接口',
    baseUrl: '',
    model: '',
    models: [],
    needsKey: false,
    batch: 10,
  },
};

const DEFAULT_TIMEOUT_MS = 30000;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
// 单条输入的字符上限：bge-m3 8192 token、百炼 v4 8192 token；中文 1 字≈1 token，
// 留足余量。知识库切块远小于这个值，这里只防用户手工塞超长文本把整批打成 400。
const MAX_INPUT_CHARS = 6000;

function embeddingError(message, { code = 'embedding_failed', status = 0, detail = '', retryable = false } = {}) {
  return Object.assign(new Error(message), { code, status, detail, retryable });
}

function trimSlash(url) {
  let s = String(url || '').trim();
  while (s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

/**
 * 当前生效的向量配置。Key 查找顺序：
 *   1. config.json 的 knowledge.embedding.apiKey（启动器知识库页填的就是它）
 *   2. data/settings.json 的 keys[服务商]（聊天页切过这家服务商时存下的 Key）
 *   3. 聊天正在用同一家服务商（或同一个地址）时，直接用聊天那把 Key
 */
function resolveEmbeddingConfig(config) {
  const cfg = config || {};
  const k = cfg.knowledge || {};
  const e = k.embedding || {};
  const provider = Object.hasOwn(EMBEDDING_PROVIDERS, String(e.provider || '')) ? String(e.provider) : 'siliconflow';
  const preset = EMBEDDING_PROVIDERS[provider];
  const baseUrl = trimSlash(normalizeBaseUrl(String(e.baseUrl || '').trim() || preset.baseUrl));
  const model = String(e.model || '').trim() || preset.model;
  let apiKey = String(e.apiKey || '').trim();
  let keySource = apiKey ? 'knowledge' : '';
  if (!apiKey && provider !== 'custom') {
    try {
      const settings = cfg.paths && cfg.paths.settingsFile ? loadSettings(cfg) : {};
      const saved = settings && settings.keys ? String(settings.keys[provider] || '').trim() : '';
      if (saved) { apiKey = saved; keySource = 'saved'; }
    } catch { /* 读不到 settings.json 就继续往下找 */ }
  }
  if (!apiKey && cfg.paths) {
    try {
      const rt = resolveRuntime(cfg);
      const sameProvider = rt.provider === provider && provider !== 'custom';
      const sameUrl = trimSlash(rt.baseUrl).toLowerCase() === baseUrl.toLowerCase();
      if (rt.apiKey && (sameProvider || sameUrl)) { apiKey = String(rt.apiKey).trim(); keySource = 'chat'; }
    } catch { /* 取不到聊天运行时就当没有 */ }
  }
  const local = isLocalUrl(baseUrl);
  const needsKey = preset.needsKey && !local;
  const dimensions = Math.max(0, Math.floor(Number(e.dimensions) || 0));
  const batch = Math.max(1, Math.min(64, Math.floor(Number(e.batchSize) || preset.batch || 10)));
  const timeoutMs = Math.max(2000, Math.min(120000, Math.floor(Number(e.timeoutMs) || DEFAULT_TIMEOUT_MS)));
  const ready = Boolean(/^https?:\/\//i.test(baseUrl) && model && (apiKey || !needsKey));
  return {
    provider, label: preset.label, baseUrl, model, apiKey, keySource, needsKey, local,
    dimensions, batch, timeoutMs, ready,
    // 签名决定「已有向量还能不能用」：换模型 / 换地址 / 换维度都必须重建，向量空间不通用。
    signature: [provider, baseUrl.toLowerCase(), model, dimensions || 'auto'].join('|'),
  };
}

function postJson(url, body, { headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  const mod = url.protocol === 'http:' ? http : https;
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = mod.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'http:' ? 80 : 443),
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          req.destroy(embeddingError('向量服务返回内容过大', { code: 'embedding_too_large', detail: 'bytes>' + MAX_RESPONSE_BYTES }));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(embeddingError('向量服务响应超时', { code: 'embedding_timeout', retryable: true, detail: 'timeout ' + timeoutMs + 'ms' }));
    });
    req.on('error', (err) => {
      if (err && err.code && String(err.code).startsWith('embedding_')) return reject(err);
      reject(embeddingError('连不上向量服务', {
        code: 'embedding_network', retryable: true, detail: `${(err && err.code) || ''} ${(err && err.message) || ''}`.trim(),
      }));
    });
    if (signal) {
      const abort = () => req.destroy(embeddingError('已取消', { code: 'embedding_aborted' }));
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
      req.once('close', () => signal.removeEventListener('abort', abort));
    }
    req.end(payload);
  });
}

function friendlyStatus(status) {
  if (status === 401 || status === 403) return '向量服务拒绝了 Key（检查 Key 是否填对、是否开通了向量模型）';
  if (status === 404) return '向量服务地址或模型名不对（404）';
  if (status === 429) return '向量服务限流或额度用完（429）';
  if (status >= 500) return '向量服务暂时出错（' + status + '）';
  return '向量服务请求失败（' + status + '）';
}

/**
 * 一批文本 → 向量（Float32Array，未归一化；归一化由调用方做，免得两边各算一遍）。
 * @param {string[]} texts
 * @param {object} resolved resolveEmbeddingConfig 的返回
 * @param {{signal?:AbortSignal, request?:Function}} [opts] request 只给测试注入
 * @returns {Promise<Float32Array[]>}
 */
async function embedBatch(texts, resolved, { signal, request = postJson } = {}) {
  const list = (Array.isArray(texts) ? texts : []).map((t) => String(t == null ? '' : t).slice(0, MAX_INPUT_CHARS));
  if (!list.length) return [];
  if (!resolved || !resolved.ready) {
    throw embeddingError('向量服务还没配好（缺地址、模型或 Key）', { code: 'embedding_not_configured' });
  }
  let url;
  try {
    url = new URL(resolved.baseUrl + '/embeddings');
  } catch {
    throw embeddingError('向量服务地址不合法', { code: 'embedding_bad_url', detail: 'invalid baseUrl' });
  }
  // 空字符串会让部分服务整批 400，用一个空格占位，向量照样一一对应。
  const body = { model: resolved.model, input: list.map((t) => (t.trim() ? t : ' ')), encoding_format: 'float' };
  if (resolved.dimensions > 0) body.dimensions = resolved.dimensions;
  const headers = {};
  if (resolved.apiKey) headers.Authorization = 'Bearer ' + resolved.apiKey;
  const { status, text } = await request(url, body, { headers, timeoutMs: resolved.timeoutMs, signal });
  if (status < 200 || status >= 300) {
    // detail 只留服务端错误摘要（不含输入正文），describeError 还会再做一遍脱敏
    let detail = '';
    try {
      const err = JSON.parse(text);
      detail = String((err && (err.error && (err.error.message || err.error.code) || err.message || err.msg)) || '').slice(0, 200);
    } catch { detail = String(text || '').slice(0, 120); }
    throw embeddingError(friendlyStatus(status), { code: 'embedding_http', status, detail, retryable: status === 429 || status >= 500 });
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw embeddingError('向量服务返回的不是 JSON', { code: 'embedding_bad_response', status, detail: 'non-json body' });
  }
  const data = Array.isArray(json && json.data) ? json.data : null;
  if (!data || data.length !== list.length) {
    throw embeddingError('向量服务返回的条数不对', {
      code: 'embedding_bad_response', status, detail: `want=${list.length} got=${data ? data.length : 'none'}`,
    });
  }
  const out = new Array(list.length);
  data.forEach((item, position) => {
    const index = Number.isInteger(item && item.index) ? item.index : position;
    const values = item && item.embedding;
    if (!Array.isArray(values) || !values.length || index < 0 || index >= list.length) {
      throw embeddingError('向量服务返回了无法识别的向量', { code: 'embedding_bad_response', status, detail: 'bad embedding item' });
    }
    out[index] = Float32Array.from(values, (v) => (Number.isFinite(Number(v)) ? Number(v) : 0));
  });
  if (out.some((v) => !v)) throw embeddingError('向量服务漏返回了部分向量', { code: 'embedding_bad_response', status, detail: 'missing index' });
  const dims = out[0].length;
  if (out.some((v) => v.length !== dims)) {
    throw embeddingError('向量维度不一致', { code: 'embedding_bad_response', status, detail: 'mixed dimensions' });
  }
  return out;
}

/**
 * 任意多条文本 → 向量，按服务商批量上限切批，失败的批次重试一次（只重试可重试错误）。
 * @param {string[]} texts
 * @param {object} resolved
 * @param {{signal?:AbortSignal, request?:Function, onProgress?:Function}} [opts]
 */
async function embedAll(texts, resolved, { signal, request, onProgress } = {}) {
  const list = Array.isArray(texts) ? texts : [];
  const out = [];
  const step = Math.max(1, Number(resolved && resolved.batch) || 10);
  for (let i = 0; i < list.length; i += step) {
    if (signal && signal.aborted) throw embeddingError('已取消', { code: 'embedding_aborted' });
    const slice = list.slice(i, i + step);
    let vectors;
    try {
      vectors = await embedBatch(slice, resolved, { signal, request });
    } catch (err) {
      if (!err || err.retryable !== true) throw err;
      await new Promise((r) => setTimeout(r, 800));
      vectors = await embedBatch(slice, resolved, { signal, request });
    }
    out.push(...vectors);
    if (typeof onProgress === 'function') onProgress(Math.min(list.length, i + step), list.length);
  }
  return out;
}

module.exports = {
  EMBEDDING_PROVIDERS,
  resolveEmbeddingConfig,
  embedBatch,
  embedAll,
  postJson,
};
