'use strict';

const { lookupSlang } = require('../persona/prompt');
const { listAgentPluginTools } = require('../services/agentPluginTools');

// 首版保留原生搜索、插件接管和链接处理的原有语义，每一轮只有一个搜索决策者。
function eligible(bot) {
  return bot.config.agentTools?.enabled === true && !bot.llm.isMock && bot.llm.supportsAgentTools?.() === true
    && !bot.llm.supportsWebSearch?.() && !bot.capabilities.hasProviders('chat.search@1')
    && !bot.capabilities.hasProviders('chat.generate@1');
}

function field(name, maxLength) {
  return { type: 'object', properties: { [name]: { type: 'string', minLength: 1, maxLength } },
    required: [name], additionalProperties: false };
}

function catalog(bot, onUse) {
  const netOn = () => bot.config.agentTools?.webSearch === true && bot.config.websearch?.enabled !== false;
  const tools = [{ name: 'slang_lookup', description: '按词条查询本地中文梗词库。未收录时返回 found:false。',
    parameters: field('term', 80), execute: ({ term }) => lookupSlang(bot.config, term) }];
  if (netOn()) tools.push({ name: 'web_search', description: '用简短查询词搜索公开网页。不要发送聊天记录、账号或私密信息。',
    parameters: field('query', 100), async execute({ query }, { signal }) {
      if (!netOn()) throw new Error('agent_tool_disabled');
      const { status, items } = await bot.capabilities.invokeHost('search.query@1', { query }, { signal });
      return { status, items: items.slice(0, 4).map(({ title, url, snippet }) =>
        ({ title: title.slice(0, 160), url: url.slice(0, 768), snippet: snippet.slice(0, 600) })) };
    } });
  if (netOn()) tools.push({ name: 'context_lookup', description: '查询当前本地时间(time)、当前城市(place)、今明天气(weather)或平台热榜(hotlist)。天气提供用户指定的城市；B站榜单须填 site=bilibili，微博填 weibo，头条填 toutiao。个别新闻、历史或远期天气用 web_search。',
    parameters: { type: 'object', additionalProperties: false, required: ['kind', 'query'], properties: {
      kind: { type: 'string', enum: ['time', 'place', 'weather', 'hotlist'] }, query: { type: 'string', minLength: 1, maxLength: 100 },
      city: { type: 'string', maxLength: 40 }, site: { type: 'string', enum: ['bilibili', 'weibo', 'toutiao'] },
    } }, async execute({ kind, query, city, site }, { signal }) {
      if (!netOn()) throw new Error('agent_tool_disabled');
      // 定位只取宿主事实；不能让模型在 place 调用中自填城市充当查询结果。
      const route = { need: true, kind, query, city: kind === 'weather' ? city : '', site: kind === 'hotlist' ? site : '' };
      const result = await bot.searchForChat({ message: { text: query } }, { route, signal });
      return { status: result.status, items: result.items.slice(0, kind === 'hotlist' ? 10 : 4) };
    } });
  return tools.concat(listAgentPluginTools(bot)).map(tool => ({ ...tool, execute(args, ctx) {
    onUse?.(tool.name);
    if (ctx.signal?.aborted || !eligible(bot)) throw new Error('agent_tool_disabled');
    return tool.execute(args, ctx);
  } }));
}

module.exports = { eligible, catalog };
