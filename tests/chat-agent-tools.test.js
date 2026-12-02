'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Bot } = require('../src/pipeline/bot');
const { Store } = require('../src/memory/store');
const { DEFAULT_CONFIG } = require('../src/infra/config');
const { eligible, catalog } = require('../src/pipeline/chatAgentTools');
const { createHash, randomUUID } = require('node:crypto');
const sample = require('./fixtures/plugin-agent-tool/plugin.json');
const { buildPlugin } = require('./fixtures/plugin-agent-tool/build');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-agent-chat-'));
  const config = structuredClone(DEFAULT_CONFIG);
  config.paths = { root, dataDir: root, configFile: path.join(root, 'config.json') };
  config.agentTools = { enabled: true, webSearch: true, plugins: [] };
  const store = new Store({ file: path.join(root, 'store.json'), limits: config.memory });
  const llm = { isMock: false, supportsAgentTools: () => true, reload() {}, describe() { return {}; } };
  const bot = new Bot({ config, store, llm, logger: null, mockChunkDelayMs: 0 });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }); });
  return bot;
}
const call = (id, name, args) => ({ finishReason: 'tool_calls', message: { role: 'assistant', content: '不应提前显示',
  tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } });
const stop = content => ({ finishReason: 'stop', message: { role: 'assistant', content } });
const msg = { platform: 'web', chatId: 's1', chatType: 'private', senderId: 'u1', senderName: '测试', text: '这个说法是什么意思？' };

test('兼容模型默认可用内置工具，第三方默认不授权', () => {
  assert.deepEqual(DEFAULT_CONFIG.agentTools, { enabled: true, webSearch: true, plugins: [] });
});

test('只有读过不可信工具数据的回合才剥离模型动作标记', async t => {
  for (const useTool of [false, true]) {
    const bot = fixture(t); let steps = 0;
    bot.llm.completeAgent = async () => ++steps === 1 && useTool ? call('r', 'slang_lookup', { term: '破防' }) : stop('好呀[[sticker:开心]]');
    const d = await bot.decide(msg); const answer = await bot.completeChat(d);
    assert.equal(answer.includes('[[sticker:'), !useTool);
  }
});

for (const kind of ['time', 'place', 'weather', 'hotlist']) test('专用查询从聊天回传且不再调用旧路由器：' + kind, async t => {
  const bot = fixture(t); let steps = 0, dispatches = 0;
  bot.searchForChat = async (input, options) => {
    dispatches++; assert.equal(options.route.kind, kind); assert.ok(options.signal);
    return { status: 'ok', items: [{ title: '旧服务证据', snippet: 'case-' + kind }] };
  };
  bot.llm.completeAgent = async ({ continuation }) => {
    if (++steps === 1) return call('r', 'context_lookup', { kind, query: '样例问题', ...(kind === 'weather' ? { city: '上海' } : {}) });
    assert.match(continuation.at(-1).content, new RegExp('case-' + kind)); return stop('已核对样例记录');
  };
  const decision = await bot.decide(msg); assert.equal(await bot.completeChat(decision), '已核对样例记录'); assert.equal(dispatches, 1);
});

test('聊天模型实际选中获准的作者样例，受限 worker 的结果成为下一步输入', async t => {
  const bot = fixture(t);
  bot.config.features.plugins = true; bot.config.agentTools.plugins = [sample.id];
  const dir = path.join(bot.config.paths.dataDir, 'plugins', sample.id);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  const wasm = buildPlugin(), manifest = Buffer.from(JSON.stringify(sample));
  const hash = data => createHash('sha256').update(data).digest('hex');
  fs.writeFileSync(path.join(dir, 'plugin.json'), manifest);
  fs.writeFileSync(path.join(dir, sample.entry), wasm);
  fs.writeFileSync(path.join(dir, 'grant.json'), JSON.stringify({ enabled: true, epoch: randomUUID(), level: 2,
    fullAccess: false, nodeFullConfirmed: false, chatConfirmed: false,
    packageHash: hash(Buffer.concat([manifest, wasm])), manifestHash: hash(manifest), entryHash: hash(wasm),
    approvedProviders: ['agent.tool@1'], approvedCalls: [], approvedDataAccess: [], settings: {} }));
  let step = 0;
  assert.ok(catalog(bot).some(tool => tool.name === 'plugin_unit-facts_units'), '作者插件安装及批准有效');
  bot.llm.completeAgent = async ({ tools, continuation }) => {
    assert.ok(tools.some(x => x.name === 'plugin_unit-facts_units'));
    if (++step === 1) return call('units1', 'plugin_unit-facts_units', { metric: true });
    assert.equal(continuation.at(-1).content, '100 cm = 1 m');
    return stop('一米等于一百厘米');
  };
  try { const decision = await bot.decide(msg); assert.equal(decision.action, 'reply');
    assert.match(await bot.completeChat(decision), /一百厘米/); assert.equal(step, 2);
    bot.llm.completeAgent = async () => stop('好呀[[sticker:开心]]');
    const another = await bot.decide({ ...msg, chatId: 'other' });
    assert.doesNotMatch(await bot.completeChat(another), /sticker:/, '不必运行插件，描述已经暴露给模型'); }
  finally { await bot.pluginRuntime.stop(); }
});

for (const stream of [false, true]) test('聊天只读闭环，本地未命中再搜索，只发最终回答 stream=' + stream, async t => {
  const bot = fixture(t);
  let step = 0, searches = 0, preSearch = 0;
  bot.searchForChat = async () => { preSearch++; return null; };
  bot.capabilities.defineHost('search.query@1', ({ query }) => {
    assert.equal(query, '夹具查询'); searches++;
    return { status: 'ok', text: '检索摘要', items: [{ title: '示例', url: 'https://example.org', snippet: '测试证据' }] };
  });
  bot.llm.completeAgent = async ({ tools, continuation, toolChoice }) => {
    assert.deepEqual(tools.map(x => x.name), ['slang_lookup', 'web_search', 'context_lookup']);
    if (++step === 1) return call('a', 'slang_lookup', { term: '不存在的夹具词条' });
    if (step === 2) { assert.deepEqual(JSON.parse(continuation.at(-1).content), { found: false }); return call('b', 'web_search', { query: '夹具查询' }); }
    assert.equal(toolChoice, 'none'); assert.match(continuation.at(-1).content, /测试证据/);
    return stop('查到的是一个测试说法');
  };
  if (stream) {
    const decision = await bot.decide(msg); const pieces = [];
    for await (const text of bot.generate(decision)) pieces.push(text);
    assert.deepEqual(pieces, ['查到的是一个测试说法']);
  } else {
    assert.match((await bot.handle(msg)).reply, /测试说法/);
  }
  assert.deepEqual([step, searches, preSearch], [3, 1, 0]);
});

test('兼容路径、关闭联网和中途撤销开关', async t => {
  const bot = fixture(t);
  const tools = catalog(bot); bot.config.agentTools.webSearch = false;
  assert.deepEqual(catalog(bot).map(t => t.name), ['slang_lookup']);
  await assert.rejects(tools[1].execute({ query: 'test' }, {}), /disabled/);
  assert.equal(tools[0].execute({ term: '破防' }, {}).found, true);
  bot.config.agentTools.enabled = false;
  assert.throws(() => tools[0].execute({ term: 'test' }, {}), /disabled/);
  assert.equal(eligible(bot), false); bot.config.agentTools.enabled = true;
  bot.llm.supportsWebSearch = () => true; assert.equal(eligible(bot), false);
  bot.llm.supportsWebSearch = () => false;
  for (const active of ['chat.search@1', 'chat.generate@1']) {
    bot.capabilities.hasProviders = name => name === active; assert.equal(eligible(bot), false);
  }
});

test('Node search then detail use the existing two-call loop and never disclose settings to the model', async t => {
  const bot = fixture(t); bot.config.features.plugins = true;
  const manifest = { format: 'whale-plugin/1', id: 'gengwiki-fixture', name: '查梗测试', author: '测试', version: '1.0.0',
    minAppVersion: '4.3.0', level: 4, runtime: 'node-full', entry: 'plugin.js', description: '只返回合成资料',
    provides: { 'agent.tool@1': { mode: 'tool', scope: 'agent' } }, calls: [], agentTools: {
      search_memes: { description: '用简短关键词搜索示例词条', parameters: { type: 'object', additionalProperties: false, required: ['q'], properties: { q: { type: 'string', maxLength: 80 } } } },
      get_meme: { description: '读取示例词条详情', parameters: { type: 'object', additionalProperties: false, required: ['slug'], properties: { slug: { type: 'string', maxLength: 160 } } } },
    }, settingsSchema: { type: 'object', properties: { allowAgentQueries: { type: 'boolean' }, apiKey: { type: 'string', maxLength: 256 } }, additionalProperties: false } };
  const dir = path.join(bot.config.paths.dataDir, 'plugins', manifest.id);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  const bytes = Buffer.from(JSON.stringify(manifest));
  const source = Buffer.from(`exports.providers = {'agent.tool@1': (input, {settings}) => {
    if (settings.apiKey !== 'synthetic-private-key') throw Error('missing key');
    return {text: JSON.stringify(input.tool === 'search_memes' ? {untrusted:true,items:[{slug:'fixture',name:'合成梗'}]} : {untrusted:true,body:'合成梗解释，不是真实词条'})};
  }};`);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(path.join(dir, 'plugin.json'), bytes); fs.writeFileSync(path.join(dir, 'plugin.js'), source);
  fs.writeFileSync(path.join(dir, 'grant.json'), JSON.stringify({ enabled: true, epoch: randomUUID(), level: 4,
    fullAccess: true, nodeFullConfirmed: true, chatConfirmed: false, packageHash: hash(Buffer.concat([bytes, source])),
    manifestHash: hash(bytes), entryHash: hash(source), approvedProviders: ['agent.tool@1'], approvedCalls: [], approvedDataAccess: [],
    settings: { allowAgentQueries: true, apiKey: 'synthetic-private-key' } }));
  let step = 0;
  bot.llm.completeAgent = async ({ tools, continuation, toolChoice }) => {
    assert.doesNotMatch(JSON.stringify({ tools, continuation }), /synthetic-private-key|allowAgentQueries/);
    if (++step === 1) return call('search', 'plugin_gengwiki-fixture_search_memes', { q: '合成梗' });
    if (step === 2) { assert.match(continuation.at(-1).content, /fixture/); return call('detail', 'plugin_gengwiki-fixture_get_meme', { slug: 'fixture' }); }
    assert.equal(toolChoice, 'none'); assert.match(continuation.at(-1).content, /不是真实词条/);
    return stop('根据查询，这是用于测试的合成梗解释。');
  };
  try {
    const decision = await bot.decide(msg);
    assert.match(await bot.completeChat(decision), /合成梗解释/); assert.equal(step, 3);
  } finally { await bot.pluginRuntime.stop(); }
});
