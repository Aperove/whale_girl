'use strict';

/**
 * 知识库客服：解析 / 切块 / 混合检索 / 向量复用 / 向量服务适配 / 对话流程接入。
 * 向量服务全部用假实现（字符 bigram 哈希成 256 维），不联网。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const parse = require('../src/services/knowledge/parse');
const vectors = require('../src/services/knowledge/vectors');
const { KnowledgeService, systemRules, settingsOf } = require('../src/services/knowledge');
const embeddings = require('../src/adapters/embeddings');
const { Bot } = require('../src/pipeline/bot');
const { Store } = require('../src/memory/store');
const { DEFAULT_CONFIG } = require('../src/infra/config');

const FAQ_CSV = [
  '问题,答案,相似问题',
  '退货多久到账,审核通过后 3-5 个工作日原路退回。,退款几天到|退款什么时候到账',
  '怎么修改收货地址,下单后 30 分钟内可以在订单详情里改地址。,地址填错了怎么办',
  '"发什么快递","默认顺丰，偏远地区发 EMS，运费商家承担。",用什么快递',
].join('\n');

const MANUAL = [
  '# 产品手册',
  '## 保修',
  'XR-200 型号整机保修两年，电池保修一年。人为损坏不在保修范围内。',
  '## 充电',
  '使用原装 65W 充电器，大约 40 分钟充满。',
].join('\n');

/** 假向量：字符 bigram 哈希成 256 维。同文本向量相同，共享 bigram 越多越像。 */
function fakeVector(text) {
  const v = new Float32Array(256);
  const s = String(text).replace(/\s+/g, '');
  for (let i = 0; i + 1 < s.length; i += 1) {
    let h = 0;
    for (const c of s.slice(i, i + 2)) h = (h * 31 + c.codePointAt(0)) >>> 0;
    v[h % 256] += 1;
  }
  return v;
}

function fakeEmbedder() {
  const calls = [];
  const embed = async (texts) => {
    calls.push(texts.slice());
    return texts.map(fakeVector);
  };
  return { embed, calls, count: () => calls.reduce((n, c) => n + c.length, 0) };
}

function kbConfig(knowledge = {}) {
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  cfg.knowledge = {
    ...cfg.knowledge,
    enabled: true,
    embedding: { ...cfg.knowledge.embedding, provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', model: 'fake-embed' },
    ...knowledge,
  };
  cfg.paths = {};
  return cfg;
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-kb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }));
  return dir;
}

async function readyService(t, { knowledge = {}, embedder = fakeEmbedder() } = {}) {
  const dir = tempDir(t);
  const config = kbConfig(knowledge);
  const svc = new KnowledgeService({ config, dir, embed: embedder.embed }).load();
  svc.addDocument({ name: '售后FAQ.csv', content: FAQ_CSV });
  svc.addDocument({ name: '产品手册.md', content: MANUAL });
  await svc.job;
  return { svc, dir, config, embedder };
}

/* ------------------------------ 解析与切块 ------------------------------ */

test('CSV 问答表：识别表头、引号里的逗号、相似问法', () => {
  const items = parse.parseFaqCsv(FAQ_CSV);
  assert.equal(items.length, 3);
  assert.deepEqual(items[0].similar, ['退款几天到', '退款什么时候到账']);
  assert.equal(items[2].answer, '默认顺丰，偏远地区发 EMS，运费商家承担。');
});

test('CSV 没有表头时按「问题,答案,相似问法」列顺序读；Tab 分隔也认', () => {
  const items = parse.parseFaqCsv('营业时间,每天 9:00-21:00\n门店在哪,上海市某区某路 1 号');
  assert.equal(items.length, 2);
  assert.equal(items[0].question, '营业时间');
  const tsv = parse.parseFaqCsv('问题\t答案\n能开发票吗\t可以，下单时填写抬头');
  assert.equal(tsv[0].answer, '可以，下单时填写抬头');
});

test('.xlsx 文件名（启动器已转成 CSV 正文）自动按问答表读，多行答案保留', () => {
  const csv = '问题,答案,相似问题\n退货多久到账,"审核通过后 3-5 个工作日\n原路退回",退款几天到\n';
  const parsed = parse.parseDocument('售后问答.xlsx', csv);
  assert.equal(parsed.kind, 'faq');
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].answer, '审核通过后 3-5 个工作日\n原路退回');
  assert.deepEqual(parsed.items[0].similar, ['退款几天到']);
});

test('JSON 问答表：多种字段名都认，缺答案的条目跳过', () => {
  const items = parse.parseFaqJson(JSON.stringify({ faq: [
    { question: '支持货到付款吗', answer: '暂不支持', similar: ['能不能到付'] },
    { 问题: '几点发货', 答案: '下午四点前下单当天发' },
    { q: '只有问题' },
  ] }));
  assert.equal(items.length, 2);
  assert.deepEqual(items[0].similar, ['能不能到付']);
  assert.equal(items[1].question, '几点发货');
});

test('Markdown/文本里的「Q：/A：」问答对，答案可以跨多行', () => {
  const doc = parse.parseDocument('faq.md', 'Q：怎么退货？\nA：在订单页点申请售后。\n上传照片后等待审核。\n\n问：退货运费谁出？\n答：质量问题商家出。');
  assert.equal(doc.kind, 'faq');
  assert.equal(doc.items.length, 2);
  assert.match(doc.items[0].answer, /上传照片后等待审核/);
});

test('长文按标题分节、递归切块，不超过块大小，标题路径挂在块上', () => {
  const body = '这是一句比较长的说明文字，用来凑足长度。'.repeat(60);
  const chunks = parse.splitText(`# 手册\n## 安装\n${body}\n## 售后\n短段落。`, { chunkSize: 200, overlap: 30 });
  assert.ok(chunks.length > 3);
  for (const c of chunks) assert.ok(Array.from(c.text).length <= 200 + 30, c.text.length);
  assert.equal(chunks[0].heading, '手册 > 安装');
  assert.equal(chunks[chunks.length - 1].heading, '手册 > 售后');
  // 相邻块有重叠，跨块的一句话两边都能检索到
  assert.ok(chunks[1].text.startsWith('用来凑足长度') || chunks[1].text.includes('这是一句'));
});

test('format=text 强制按长文处理，format=faq 认不出问答时报错', () => {
  assert.equal(parse.parseDocument('a.csv', FAQ_CSV, { format: 'text' }).kind, 'text');
  const svc = new KnowledgeService({ config: kbConfig(), dir: path.join(os.tmpdir(), 'whale-kb-none-' + process.pid) });
  svc.loaded = true;
  assert.throws(() => svc.addDocument({ name: 'x.txt', content: '一段没有问答格式的话', format: 'faq' }), /没识别出问答/);
});

/* ------------------------------ 向量工具 ------------------------------ */

test('向量 base64 编解码往返一致，归一化后点积就是余弦', () => {
  const v = vectors.normalize(Float32Array.from([3, 4]));
  assert.ok(Math.abs(v[0] - 0.6) < 1e-6);
  const back = vectors.decode(vectors.encode(v));
  assert.deepEqual(Array.from(back), Array.from(v));
  assert.ok(Math.abs(vectors.dot(v, v) - 1) < 1e-6);
  assert.equal(vectors.dot(v, Float32Array.from([1, 0, 0])), 0, '维度不一致不算相似');
});

test('RRF：两路都靠前的排第一，只按名次不看原始分', () => {
  const fused = vectors.rrf([['a', 'b', 'c'], ['b', 'a']]);
  const order = [...fused.entries()].sort((x, y) => y[1] - x[1]).map(([id]) => id);
  assert.deepEqual(order.slice(0, 2).sort(), ['a', 'b']);
  assert.equal(order[2], 'c');
});

/* ------------------------------ 服务 ------------------------------ */

test('导入、向量化、落盘后重新载入，向量仍可用', async (t) => {
  const { svc, dir, config, embedder } = await readyService(t);
  const list = svc.list();
  assert.equal(list.length, 2);
  for (const d of list) assert.equal(d.embedded, d.chunkCount, d.name);
  // FAQ：每个问法一条 + 问答合并一条（4 + 3 + 3）；长文每块一条（2）
  assert.equal(embedder.count(), 4 + 3 + 3 + 2);
  const again = new KnowledgeService({ config, dir, embed: embedder.embed }).load();
  assert.equal(again.entries.length, 5);
  assert.ok(again.entries.every((e) => e.vecs.length > 0));
});

test('同名文档重新导入只给变化的条目补向量', async (t) => {
  const { svc, embedder } = await readyService(t);
  const before = embedder.count();
  svc.addDocument({ name: '售后FAQ.csv', content: FAQ_CSV + '\n能开发票吗,可以，下单时备注抬头。' });
  await svc.job;
  assert.equal(embedder.count() - before, 2, '只多了一条问答：问法 + 问答合并');
  assert.equal(svc.list().length, 2, '同名替换，不新增文档');
});

test('换向量模型后旧向量作废，检索退回关键词并提示需要重建', async (t) => {
  const { svc, config } = await readyService(t);
  config.knowledge.embedding.model = 'another-model';
  const result = await svc.search('XR-200 保修');
  assert.equal(result.mode, 'keyword');
  assert.ok(result.hits.length >= 1);
  assert.equal(svc.list().every((d) => d.embedded === 0), true);
});

test('问法完全一致：开了直接回答就原样回答案，没开就交给模型', async (t) => {
  const { svc, config } = await readyService(t);
  let r = await svc.retrieve('退货多久到账？');
  assert.equal(r.direct, '', '默认 directScore=0 不直接回答');
  assert.match(r.block, /3-5 个工作日/);
  config.knowledge.directScore = 0.9;
  r = await svc.retrieve('退款几天到');
  assert.equal(r.direct, '审核通过后 3-5 个工作日原路退回。');
});

test('没检索到：资料块写明不要编造；配了固定兜底且支持 {question}', async (t) => {
  const { svc, config } = await readyService(t);
  let r = await svc.retrieve('今天天气怎么样');
  assert.equal(r.noHit, true);
  assert.match(r.block, /不要编造/);
  assert.equal(r.fallback, '');
  config.knowledge.noHitReply = '「{question}」这个问题我先记下，稍后人工客服回复您';
  r = await svc.retrieve('今天天气怎么样');
  assert.equal(r.fallback, '「今天天气怎么样」这个问题我先记下，稍后人工客服回复您');
});

test('型号这类词靠关键词也能命中；寒暄不命中', async (t) => {
  const { svc } = await readyService(t);
  const r = await svc.retrieve('XR-200保修多久');
  assert.equal(r.hits[0].docName, '产品手册.md');
  assert.match(r.block, /章节：产品手册 > 保修/);
  assert.equal((await svc.retrieve('你好')).noHit, true);
});

/** 「概念」向量：含保修的文本指向同一方向，其余各自正交，用来稳定地测追问逻辑。 */
function conceptEmbedder() {
  const embed = async (texts) => texts.map((text) => {
    const v = new Float32Array(4);
    if (/保修/.test(text)) v[0] = 1;
    else if (/充电/.test(text)) v[1] = 1;
    else if (/退|快递|地址/.test(text)) v[2] = 1;
    else v[3] = 1;
    return v;
  });
  return { embed, calls: [], count: () => 0 };
}

test('短追问带上一句再查', async (t) => {
  const { svc } = await readyService(t, { embedder: conceptEmbedder() });
  const alone = await svc.retrieve('那电池呢');
  assert.equal(alone.noHit, true);
  const followed = await svc.retrieve('那电池呢', { previous: 'XR-200 保修多久' });
  assert.equal(followed.usedPrevious, true);
  assert.equal(followed.hits[0].docName, '产品手册.md');
  // 极短的残句（「多少钱」）本身就是在接上一句
  assert.equal((await svc.retrieve('电池呢', { previous: 'XR-200 保修多久' })).usedPrevious, true);
});

test('换了话题的短问题不拼上一句：不能拿上一个话题的资料回答', async (t) => {
  // 本地冒烟实测：问完发货再问「你们老板叫什么名字」，旧逻辑拼上上一句后查到发货条目，答成了发货时间
  const { svc } = await readyService(t, { embedder: conceptEmbedder() });
  const r = await svc.retrieve('你们老板叫什么名字', { previous: 'XR-200 保修多久' });
  assert.equal(r.usedPrevious, false);
  assert.equal(r.noHit, true);
});

test('向量服务挂了：本轮只用关键词，不抛错', async (t) => {
  const embedder = fakeEmbedder();
  const { svc } = await readyService(t, { embedder });
  svc.embedFn = async () => { throw Object.assign(new Error('连不上向量服务'), { code: 'embedding_network' }); };
  svc.queryCache.clear();
  const r = await svc.search('XR-200 保修');
  assert.equal(r.mode, 'keyword');
  assert.match(r.vectorError, /连不上/);
  assert.ok(r.hits.length >= 1);
});

test('没配向量服务：导入后不向量化，直接用关键词检索', async (t) => {
  const dir = tempDir(t);
  const config = kbConfig({ embedding: { provider: 'siliconflow', apiKey: '' } });
  let called = 0;
  const svc = new KnowledgeService({ config, dir, embed: async () => { called += 1; return []; } }).load();
  svc.addDocument({ name: 'faq.csv', content: FAQ_CSV });
  assert.equal(svc.job, null);
  const r = await svc.retrieve('怎么修改收货地址');
  assert.equal(called, 0);
  assert.equal(r.mode, 'keyword');
  assert.equal(r.hits[0].question, '怎么修改收货地址');
});

test('删除文档：文件和索引一起清掉；scope 控制哪些会话用知识库', async (t) => {
  const { svc, dir, config } = await readyService(t);
  const id = svc.list().find((d) => d.name === '产品手册.md').id;
  assert.equal(svc.removeDocument(id), true);
  assert.equal(fs.existsSync(path.join(dir, 'docs', id + '.json')), false);
  assert.equal(svc.entries.length, 3);
  assert.equal(svc.appliesTo({ chatType: 'group' }), true);
  config.knowledge.scope = 'private';
  assert.equal(svc.appliesTo({ chatType: 'group' }), false);
  config.knowledge.enabled = false;
  assert.equal(svc.appliesTo({ chatType: 'private' }), false);
});

test('非法参数回到默认值；严格模式写进静态规则', () => {
  const s = settingsOf(kbConfig({ topK: 99, minScore: 'x', scope: 'nope' }));
  assert.equal(s.topK, 10);
  assert.equal(s.minScore, 0.5);
  assert.equal(s.scope, 'all');
  assert.match(systemRules(kbConfig()), /一律不要编造/);
  assert.doesNotMatch(systemRules(kbConfig({ strict: false })), /一律不要编造/);
});

/* ------------------------------ 向量服务适配 ------------------------------ */

test('embedBatch：按 index 对齐、带 Key 与维度参数；HTTP 错误给出结构证据', async () => {
  const resolved = { ready: true, baseUrl: 'https://example.test/v1', model: 'm', apiKey: 'k-123456', dimensions: 512, timeoutMs: 1000, batch: 10 };
  let seen = null;
  const out = await embeddings.embedBatch(['a', 'b'], resolved, {
    request: async (url, body, opts) => {
      seen = { url: String(url), body, auth: opts.headers.Authorization };
      return { status: 200, text: JSON.stringify({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] }) };
    },
  });
  assert.equal(seen.url, 'https://example.test/v1/embeddings');
  assert.equal(seen.body.dimensions, 512);
  assert.equal(seen.auth, 'Bearer k-123456');
  assert.deepEqual(Array.from(out[0]), [1, 0]);
  await assert.rejects(
    embeddings.embedBatch(['a'], resolved, { request: async () => ({ status: 401, text: '{"error":{"message":"invalid key"}}' }) }),
    (err) => err.code === 'embedding_http' && err.status === 401 && /Key/.test(err.message),
  );
});

test('embedAll 按服务商批量上限切批', async () => {
  const sizes = [];
  const resolved = { ready: true, baseUrl: 'https://example.test/v1', model: 'm', apiKey: 'k', batch: 10, timeoutMs: 1000 };
  const texts = Array.from({ length: 23 }, (_, i) => 't' + i);
  const out = await embeddings.embedAll(texts, resolved, {
    request: async (url, body) => {
      sizes.push(body.input.length);
      return { status: 200, text: JSON.stringify({ data: body.input.map((_, i) => ({ index: i, embedding: [1, 2] })) }) };
    },
  });
  assert.deepEqual(sizes, [10, 10, 3]);
  assert.equal(out.length, 23);
});

test('向量 Key 查找：知识库自己的 Key → 设置里同服务商的 Key → 同服务商的聊天 Key', (t) => {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  const settingsFile = path.join(root, 'data', 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ provider: 'siliconflow', keys: { siliconflow: 'sf-saved-key' } }));
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  cfg.paths = { settingsFile, root, dataDir: path.join(root, 'data') };
  let r = embeddings.resolveEmbeddingConfig(cfg);
  assert.equal(r.provider, 'siliconflow');
  assert.equal(r.model, 'BAAI/bge-m3');
  assert.equal(r.apiKey, 'sf-saved-key');
  assert.equal(r.ready, true);
  cfg.knowledge.embedding.apiKey = 'own-key-1';
  r = embeddings.resolveEmbeddingConfig(cfg);
  assert.equal(r.apiKey, 'own-key-1');
  assert.equal(r.keySource, 'knowledge');
  const sigA = r.signature;
  cfg.knowledge.embedding.model = 'Qwen/Qwen3-Embedding-0.6B';
  assert.notEqual(embeddings.resolveEmbeddingConfig(cfg).signature, sigA, '换模型必须换签名');
  // DeepSeek 聊天 Key 不能拿去打智谱
  fs.writeFileSync(settingsFile, JSON.stringify({ provider: 'deepseek', apiKey: 'ds-chat-key' }));
  cfg.knowledge.embedding = { provider: 'zhipu', apiKey: '' };
  r = embeddings.resolveEmbeddingConfig(cfg);
  assert.equal(r.apiKey, '');
  assert.equal(r.ready, false);
});

/* ------------------------------ 对话流程 ------------------------------ */

function makeBot(t, { knowledge = {}, chat = {}, llmReply = '审核通过后 3-5 个工作日原路退回' } = {}) {
  const dir = tempDir(t);
  const config = kbConfig(knowledge);
  Object.assign(config.chat, chat);
  config.paths = { root: dir, dataDir: path.join(dir, 'data'), configFile: path.join(dir, 'config.json'), settingsFile: path.join(dir, 'data/settings.json') };
  fs.writeFileSync(config.paths.configFile, JSON.stringify(config));
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  t.after(() => store.close());
  const captured = { calls: 0 };
  const llm = {
    isMock: false,
    model: 'fake-chat',
    reload() {},
    async complete({ system, turns, purpose }) {
      // 只数聊天生成；搜索路由等辅助调用不算
      if (purpose !== 'chat') { captured.aux = (captured.aux || 0) + 1; return '{"need":false}'; }
      captured.calls += 1;
      captured.system = system;
      captured.turns = turns;
      return typeof llmReply === 'function' ? llmReply() : llmReply;
    },
  };
  const bot = new Bot({ config, store, llm, logger: null, mockChunkDelayMs: 0 });
  const embedder = fakeEmbedder();
  bot.knowledge = new KnowledgeService({ config, dir: path.join(dir, 'data', 'knowledge'), embed: embedder.embed }).load();
  bot.knowledge.addDocument({ name: '售后FAQ.csv', content: FAQ_CSV });
  bot.knowledge.addDocument({ name: '产品手册.md', content: MANUAL });
  return { bot, config, captured, ready: () => bot.knowledge.job };
}

const privateMsg = (text) => ({ platform: 'web', chatId: 'c1', chatType: 'private', senderId: 'u1', senderName: '客户A', text });

test('回复前检索：资料进最后一条 user 消息，客服规则进 system', async (t) => {
  const { bot, captured, ready } = makeBot(t);
  await ready();
  const out = await bot.handle(privateMsg('退款几天到账'));
  assert.equal(out.action, 'reply');
  assert.match(captured.system, /【客服知识库规则】/);
  const last = captured.turns[captured.turns.length - 1].content;
  assert.match(last, /【知识库资料】/);
  assert.match(last, /3-5 个工作日原路退回/);
  assert.doesNotMatch(captured.system, /3-5 个工作日/, '资料不进 system，免得打断前缀缓存');
});

test('知识库关着：提示词里没有任何知识库内容', async (t) => {
  const { bot, captured, config, ready } = makeBot(t);
  await ready();
  config.knowledge.enabled = false;
  await bot.handle(privateMsg('退款几天到账'));
  assert.doesNotMatch(captured.system, /客服知识库/);
  assert.doesNotMatch(captured.turns[captured.turns.length - 1].content, /知识库资料/);
});

test('直接回答：不调模型，整段原文一条发出，不按聊天字数截断', async (t) => {
  const longAnswer = '退货流程：1. 订单页点申请售后；2. 选择退货原因并上传照片；3. 审核通过后按页面地址寄回！运费险会自动理赔。'.repeat(3);
  const { bot, captured, ready } = makeBot(t, { knowledge: { directScore: 0.9 }, chat: { privateMaxChars: 40, maxBubbles: 2 } });
  bot.knowledge.addDocument({ name: '退货.csv', content: '问题,答案\n怎么退货,"' + longAnswer + '"' });
  await ready();
  const out = await bot.handle(privateMsg('怎么退货？'));
  assert.equal(captured.calls, 0);
  assert.deepEqual(out.bubbles, [longAnswer]);
  assert.equal(out.reply, longAnswer);
});

test('未命中固定兜底：不调模型；没配兜底时交给模型并写明别编', async (t) => {
  const { bot, captured, config, ready } = makeBot(t, { knowledge: { noHitReply: '这个问题我帮您转人工' } });
  await ready();
  let out = await bot.handle(privateMsg('你们老板叫什么名字'));
  assert.equal(captured.calls, 0);
  assert.equal(out.reply, '这个问题我帮您转人工');
  config.knowledge.noHitReply = '';
  out = await bot.handle(privateMsg('你们老板到底叫什么名字'));
  assert.equal(captured.calls, 1);
  assert.match(captured.turns[captured.turns.length - 1].content, /没有检索到/);
});

test('客服模式不掐客服话、同一问题再答一遍不被换成「你说呢」', async (t) => {
  const { bot, ready } = makeBot(t, { llmReply: '审核通过后 3-5 个工作日原路退回，还有什么可以帮您' });
  await ready();
  const first = await bot.handle(privateMsg('退款几天到账'));
  assert.match(first.reply, /还有什么可以帮您/);
  const second = await bot.handle(privateMsg('退款到底几天到账'));
  assert.doesNotMatch(second.reply, /你说呢|尴尬/);
  assert.match(second.reply, /3-5 个工作日/);
});

test('客服模式下模型出错：不把排障话术或人设撒娇发给客户，换成中性稍候话术', async (t) => {
  // 本地冒烟实测：模型服务断开时，客户收到了「连不上本地模型…Ollama 启动了吗」
  const { LlmError } = require('../src/llm/client');
  const { bot, ready } = makeBot(t, { llmReply: () => { throw new LlmError('连不上本地模型…Ollama 启动了吗', { code: 'network' }); } });
  await ready();
  const out = await bot.handle(privateMsg('退款几天到账'));
  assert.equal(out.action, 'reply');
  assert.equal(out.reason, 'llm_error');
  assert.doesNotMatch(out.reply, /Ollama|模型|Key|深海|人家/);
  assert.match(out.reply, /稍后|稍等/);
});

test('严格知识库客服不走联网搜索路由；关掉严格模式恢复', async (t) => {
  const { bot, captured, config, ready } = makeBot(t);
  await ready();
  await bot.handle(privateMsg('退款几天到账'));
  assert.equal(captured.aux || 0, 0, '严格模式不该多花一次搜索路由调用');
  config.knowledge.strict = false;
  await bot.handle(privateMsg('快递用的哪家'));
  assert.ok(captured.aux >= 1, '非严格模式照常经过搜索路由');
});
