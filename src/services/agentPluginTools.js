'use strict';

const { agentTools: policy } = require('./pluginProtocolRegistry.json');

function listAgentPluginTools(bot) {
  const runtime = bot?.pluginRuntime;
  const consent = id => {
    const config = bot?.config?.agentTools;
    if (bot?.pluginRuntime !== runtime || config?.enabled !== true) return false;
    const flow = runtime.read(id);
    if (flow?.level === 4) return flow.settings?.[policy.nodeConsentSetting] === true
      && config.webSearch === true && bot.config.websearch?.enabled !== false;
    return Array.isArray(config?.plugins) && config.plugins.includes(id);
  };
  const config = bot?.config?.agentTools;
  if (config?.enabled !== true || typeof runtime?.installed !== 'function'
    || typeof runtime.invoke !== 'function') return [];

  const tools = [];
  for (const flow of runtime.installed()) {
    if (!consent(flow.id) || !policy.levels.includes(flow.level) || !flow.provides?.[policy.capability] || !flow.agentTools) continue;
    // Keep approval identity, not plugin code/settings or mutable model-facing metadata.
    const { id, packageHash, epoch, authRevision } = flow;
    const approval = { id, packageHash, epoch, authRevision };
    for (const key of Object.keys(flow.agentTools).sort()) {
      const { description, parameters } = flow.agentTools[key];
      tools.push({
        name: `plugin_${id}_${key}`,
        description,
        parameters: structuredClone(parameters),
        async execute(args, { signal } = {}) {
          const value = await runtime.invoke(approval, policy.capability, { tool: key, args }, { signal, agentConsent: consent });
          return value.text;
        },
      });
      if (tools.length === policy.maxListed) return tools;
    }
  }
  return tools;
}

module.exports = { listAgentPluginTools };
