'use strict';

/**
 * 知识库管理接口（只允许本机，启动器「知识库」页用）：
 *   GET  /api/knowledge                 状态 + 文档清单 + 向量服务预设
 *   POST /api/knowledge/docs            导入 / 替换文档 { name, content, format? }
 *   POST /api/knowledge/docs/delete     删除文档 { id }
 *   POST /api/knowledge/doc             查看一个文档切好的条目 { id }
 *   POST /api/knowledge/rebuild         补向量 { force? }（后台跑，返回 202，轮询 GET 看进度）
 *   POST /api/knowledge/resplit         按当前分块参数重切全部文档
 *   POST /api/knowledge/search          试搜 { query, all? }：返回分数，方便调相似度闸
 *   POST /api/knowledge/test-embedding  测一次向量服务
 *
 * 设置项（开关、阈值、向量服务）走通用的 POST /api/config，这里不重复一套。
 * 文档内容是商家自己的业务资料，只在本机回环里流动；日志只打计数和长度。
 */

const { json, readBody } = require('../util');
const { isLoopbackRequest } = require('../security');
const { describeError, errorMessage } = require('../../infra/errors');
const { redactSecrets } = require('../../infra/redact');

// 启动器读文件后把正文放进 JSON；200 万字的 UTF-8 加转义按 8MB 放行。
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

function local(req) {
  if (!isLoopbackRequest(req)) throw Object.assign(new Error('知识库接口只允许本机访问'), { statusCode: 403 });
}

function service(runtime) {
  if (!runtime.knowledge) throw Object.assign(new Error('知识库服务没有启动，请看日志'), { statusCode: 503 });
  return runtime.knowledge;
}

module.exports = function register(router) {
  router.get('/api/knowledge', (runtime, req, res) => {
    local(req);
    return json(res, 200, { ok: true, ...service(runtime).status() });
  });

  router.post('/api/knowledge/docs', async (runtime, req, res) => {
    local(req);
    const kb = service(runtime);
    const body = await readBody(req, MAX_UPLOAD_BYTES);
    const doc = kb.addDocument({
      name: body && body.name,
      content: body && body.content,
      format: body && body.format,
    });
    return json(res, 200, { ok: true, doc, status: kb.status() });
  });

  router.post('/api/knowledge/docs/delete', async (runtime, req, res) => {
    local(req);
    const kb = service(runtime);
    const body = await readBody(req);
    if (!kb.removeDocument(body && body.id)) return json(res, 404, { ok: false, error: '没有这个文档，请刷新列表' });
    return json(res, 200, { ok: true, status: kb.status() });
  });

  router.post('/api/knowledge/doc', async (runtime, req, res) => {
    local(req);
    const body = await readBody(req);
    const doc = service(runtime).preview(body && body.id, { limit: Number(body && body.limit) || 200 });
    if (!doc) return json(res, 404, { ok: false, error: '没有这个文档，请刷新列表' });
    return json(res, 200, { ok: true, doc });
  });

  router.post('/api/knowledge/rebuild', async (runtime, req, res) => {
    local(req);
    const kb = service(runtime);
    const body = await readBody(req);
    const e = kb.embeddingConfig();
    if (!e.ready) {
      return json(res, 400, { ok: false, error: e.needsKey && !e.apiKey ? '向量服务还没填 Key' : '向量服务的地址或模型还没填好' });
    }
    // 向量化可能跑几分钟：触发即返回，启动器轮询 GET /api/knowledge 看 indexing 进度
    kb.scheduleEmbedding({ force: Boolean(body && body.force === true) });
    return json(res, 202, { ok: true, status: kb.status() });
  });

  router.post('/api/knowledge/resplit', async (runtime, req, res) => {
    local(req);
    const kb = service(runtime);
    const count = kb.resplitAll();
    return json(res, 200, { ok: true, count, status: kb.status() });
  });

  router.post('/api/knowledge/search', async (runtime, req, res) => {
    local(req);
    const body = await readBody(req);
    const query = String((body && body.query) || '').trim();
    if (!query) return json(res, 400, { ok: false, error: '先输入要试搜的问题' });
    const kb = service(runtime);
    const started = Date.now();
    const result = await kb.search(query, { all: body && body.all === true, topK: Number(body && body.topK) || 0 });
    const decided = await kb.retrieve(query);
    return json(res, 200, {
      ok: true,
      ...result,
      ms: Date.now() - started,
      // 真实回复时会怎么处理：直接回答案 / 固定兜底 / 交给模型
      outcome: decided.direct ? 'direct' : (decided.noHit ? (decided.fallback ? 'fallback' : 'model_no_hit') : 'model'),
    });
  });

  router.post('/api/knowledge/test-embedding', async (runtime, req, res) => {
    local(req);
    const kb = service(runtime);
    try {
      const out = await kb.testEmbedding();
      return json(res, 200, { ...out, embedding: kb.status().embedding });
    } catch (err) {
      runtime.logger.warn('[knowledge] 测试向量服务失败 ' + describeError(err));
      return json(res, 200, { ok: false, error: errorMessage(err, '向量服务测试失败'), detail: redactSecrets(String((err && err.detail) || '')).slice(0, 200), embedding: kb.status().embedding });
    }
  });
};
