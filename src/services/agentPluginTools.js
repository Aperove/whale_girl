'use strict';

const { agentTools: policy } = require('./pluginProtocolRegistry.json');

function listAgentPluginTools(bot) {
  const runtime = bot?.pluginRuntime;
  const consent = id => {
    const config = bot?.config?.agentTools;
    return bot?.pluginRuntime === runtime && config?.enabled === true
      && Array.isArray(config?.plugins) && config.plugins.includes(id);
  };
  const config = bot?.config?.agentTools;
  if (config?.enabled !== true || !Array.isArray(config?.plugins) || !config.plugins.length || typeof runtime?.installed !== 'function'
    || typeof runtime.invoke !== 'function') return [];

  const tools = [];
  for (const flow of runtime.installed()) {
    if (!consent(flow.id) || flow.level !== policy.level || !flow.provides?.[policy.capability] || !flow.agentTools) continue;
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
