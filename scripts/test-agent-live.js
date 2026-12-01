'use strict';

// 显式运行才使用订阅；真实模型配合合成聊天和可校验的资料，不请求外部新闻、天气或微信。
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DeepSeekClient } = require('../src/llm/client');
const { Bot } = require('../src/pipeline/bot');
const { Store } = require('../src/memory/store');
const { DEFAULT_CONFIG } = require('../src/infra/config');

async function main() {
  if (!process.env.OPENCODE_GO_API_KEY) throw Error('missing OPENCODE_GO_API_KEY');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-agent-live-'));
  const cfg = structuredClone(DEFAULT_CONFIG);
  Object.assign(cfg, { readOnly: true, provider: 'opencode', paths: { dataDir: dir, settingsFile: path.join(dir,'settings.json') }, env: {},
    llm: { baseUrl: 'https://opencode.ai/inference/go/openai/v1', model: 'deepseek-v4-pro', apiKey: process.env.OPENCODE_GO_API_KEY } });
  cfg.features.envContext = false;
  const token = randomBytes(4).toString('hex');
  fs.writeFileSync(path.join(dir, 'slang.txt'), '潮声样例｜' + token, 'utf8');
  const store = new Store({ file: path.join(dir,'store.json'), limits: cfg.memory });
  const llm = new DeepSeekClient({ config: cfg, logger: null });
  const bot = new Bot({ config: cfg, store, llm, logger: null });
  const cases = [
    ['chat','你好呀，今天想随便聊聊。',[]],
    ['slang','我本地词库里的“潮声样例”是什么意思？请直接给出词条内容。',['slang_lookup']],
    ['web','帮我上网查一下“鲸鲸路由验收公告”的校验码。',['web_search']],
    ['weather','查一下厦门明天的天气，把预报里的校验码也带上。',['context_lookup:weather']],
    ['hotlist','帮我看看现在B站热榜第一名是什么。',['context_lookup:hotlist']],
    ['chain','先查本地词库有没有“海盐验收样例”，没有再去网上查它的校验码。',['slang_lookup','web_search']],
  ];
  const publicMode = process.argv.includes('--public');
  if (publicMode) cases.splice(0, cases.length,
    ['public-web','帮我上网查一下 Node.js 官方下载页面，把查到的网址发给我。',['web_search']],
    ['public-hotlist','帮我查一下现在哔哩哔哩热榜，原样给我第一条标题。',['context_lookup:hotlist']],
    ['public-weather','请查一下厦门今天的天气，给我一条查到的来源网址。',['context_lookup:weather']]);
  let observed = [], kind, origin;
  let items=[];
  const searchForChat = bot.searchForChat.bind(bot);
  const hostSearch = require('../src/services/features/core').create({ config:cfg, llm })['search.query@1'];
  const evidence = () => ({ status:'ok', text: token, items:[{ title:token, snippet:'测试数据校验码：'+token, url:'https://example.test/fixture' }] });
  bot.capabilities.defineHost('search.query@1', async (...args) => { observed.push('web_search'); if (!publicMode) return evidence();
    const r=await hostSearch(...args); items=r.items; return r; });
  bot.searchForChat = async (input, options) => { const route=options?.route; observed.push('context_lookup:'+(route?.kind||'legacy')); kind = route?.city; origin = route?.site;
    if (!publicMode) return evidence(); const r=await searchForChat(input,options); items=r.items; return r; };
  bot.logger = { info(line) { if (line === '[agent] stage=call tool=slang_lookup') observed.push('slang_lookup'); }, debug(){},warn(){},error(){} };
  try {
    if (llm.endpoint() !== 'https://opencode.ai/inference/go/openai/v1/chat/completions' || !llm.supportsAgentTools()) throw Error('unexpected endpoint');
    for (const [id,text,expected] of cases) {
      observed=[]; items=[]; kind=''; origin=''; const started=Date.now();
      const decision = await bot.decide({ platform:'web', chatType:'private', chatId:id, senderId:'fixture', text });
      const answer=await bot.completeChat(decision);
      const evidenceInAnswer=publicMode ? (id==='public-hotlist' ? Boolean(items[0]?.title && answer.includes(items[0].title))
        : items.some(it=>it.url && answer.includes(it.url))) : answer.includes(token);
      const passed=JSON.stringify(expected)===JSON.stringify(observed) && (id==='chat' ? Boolean(answer.trim()) : evidenceInAnswer)
        && (id!=='weather' || /厦门/.test(kind)) && (id!=='hotlist' || origin==='bilibili');
      console.log(JSON.stringify({ id, passed, observed, site:origin, city:kind, evidenceInAnswer, items:items.length,
        ...(passed || publicMode ? {} : { syntheticAnswer: answer.slice(0,200) }), ms: Date.now()-started }));
      if (!passed) process.exitCode=1;
    }
  } finally { store.close(); await bot.pluginRuntime.stop();
    if (path.dirname(dir)===os.tmpdir() && path.basename(dir).startsWith('whale-agent-live-')) fs.rmSync(dir,{recursive:true,force:true});
  }
}
main().catch(e=>{ console.error('live smoke failed:', String(e.code || 'setup_or_transport_failure'), Number(e.status)||0); process.exitCode=1; });
