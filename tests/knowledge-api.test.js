'use strict';

/**
 * 知识库接口端到端：真起内核 + 本机假向量服务（OpenAI 兼容 /v1/embeddings）。
 * 走一遍启动器的操作：看状态 → 导入问答表 → 等向量化 → 试搜 → 测向量服务 → 存 Key → 删除。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../server');

function fakeVector(text) {
  const v = new Array(64).fill(0);
  const s = String(text).replace(/\s+/g, '');
  for (let i = 0; i + 1 < s.length; i += 1) {
    let h = 0;
    for (const c of s.slice(i, i + 2)) h = (h * 31 + c.codePointAt(0)) >>> 0;
    v[h % 64] += 1;
  }
  return v;
}

async function startFakeEmbeddings() {
  const hits = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      hits.push({ url: req.url, auth: req.headers.authorization || '' });
      if (req.url !== '/v1/embeddings') {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end('{"error":{"message":"not found"}}');
      }
      const payload = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        model: payload.model,
        data: payload.input.map((t, index) => ({ object: 'embedding', index, embedding: fakeVector(t) })),
      }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, hits, close: () => new Promise((r) => server.close(r)) };
}

const post = async (base, url, body) => (await fetch(base + url, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body || {}),
})).json();

test('知识库接口：导入 → 向量化 → 试搜 → 测服务 → 存 Key → 删除', async (t) => {
  const fake = await startFakeEmbeddings();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-kb-api-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    watchConfig: false,
    knowledge: { enabled: true, embedding: { provider: 'ollama', baseUrl: fake.url + '/v1', model: 'bge-m3' } },
  }));
  const app = await startServer({ root, env: { WHALE_LOG_FILE: '' }, port: 0, host: '127.0.0.1', openBrowser: false });
  t.after(async () => {
    await app.close();
    await fake.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
  });

  let status = await (await fetch(app.url + '/api/knowledge')).json();
  assert.equal(status.ok, true);
  assert.equal(status.enabled, true);
  assert.equal(status.embedding.ready, true, '本机向量服务不需要 Key');
  assert.ok(status.providers.some((p) => p.id === 'siliconflow'));

  const added = await post(app.url, '/api/knowledge/docs', {
    name: 'faq.csv',
    content: '问题,答案,相似问题\n退货多久到账,审核通过后 3-5 个工作日原路退回,退款几天到\n发什么快递,默认顺丰,用什么快递',
  });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(added.doc.kind, 'faq');
  assert.equal(added.doc.chunkCount, 2);

  for (let i = 0; i < 100; i += 1) {
    status = await (await fetch(app.url + '/api/knowledge')).json();
    if (!status.indexing.running && status.embedded === status.chunks) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(status.embedded, 2, JSON.stringify(status.indexing));
  assert.ok(fake.hits.length >= 1);
  assert.equal(fs.existsSync(path.join(root, 'data', 'knowledge', 'manifest.json')), true);

  const found = await post(app.url, '/api/knowledge/search', { query: '退款几天到' });
  assert.equal(found.ok, true);
  assert.equal(found.mode, 'hybrid');
  assert.equal(found.hits[0].question, '退货多久到账');
  assert.equal(found.outcome, 'model', '没开直接回答时交给模型');

  const probe = await post(app.url, '/api/knowledge/test-embedding', {});
  assert.equal(probe.ok, true, JSON.stringify(probe));
  assert.equal(probe.dimensions, 64);

  const preview = await post(app.url, '/api/knowledge/doc', { id: added.doc.id });
  assert.equal(preview.doc.chunks[0].question, '退货多久到账');
  assert.deepEqual(preview.doc.chunks[0].similar, ['退款几天到']);

  // 向量 Key 走通用配置接口，读回来只报「已设置」不回显
  const saved = await post(app.url, '/api/config', { patch: { 'knowledge.embedding.apiKey': 'kb-secret-123', 'knowledge.directScore': 0.9 } });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.secrets['knowledge.embedding.apiKey'], true);
  assert.equal(saved.config.knowledge.embedding.apiKey, '');
  const direct = await post(app.url, '/api/knowledge/search', { query: '退货多久到账' });
  assert.equal(direct.outcome, 'direct');
  fake.hits.length = 0;
  await post(app.url, '/api/knowledge/test-embedding', {});
  assert.equal(fake.hits[0].auth, 'Bearer kb-secret-123', '存进去的 Key 要真的带上');

  const bad = await post(app.url, '/api/config', { patch: { 'knowledge.minScore': 3 } });
  assert.equal(bad.ok, false, '相似度闸超出 0~1 要拒绝');

  const removed = await post(app.url, '/api/knowledge/docs/delete', { id: added.doc.id });
  assert.equal(removed.ok, true);
  assert.equal(removed.status.docs.length, 0);
  const missing = await post(app.url, '/api/knowledge/docs/delete', { id: added.doc.id });
  assert.equal(missing.ok, false);
});
