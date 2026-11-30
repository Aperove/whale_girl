'use strict';

/**
 * 插件外部副作用任务的授权围栏。
 *
 * 队列可能在内存/磁盘里活过授权重签，因此只记 id + hash 不够：
 * epoch 与 authRevision 绑定完整授权代次，calls 则确认原调用仍获批。
 */

function failure(code) {
  return Object.assign(new Error(code), { code });
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function capturePluginAuthorization(plugin) {
  const pluginHash = plugin && (plugin.packageHash || plugin.hash);
  if (!plugin || !nonEmptyString(plugin.id) || !nonEmptyString(pluginHash)
    || !nonEmptyString(plugin.epoch) || !nonEmptyString(plugin.authRevision)
    || !Array.isArray(plugin.calls)) {
    throw failure('grant_revoked');
  }
  return {
    pluginId: plugin.id.slice(0, 80),
    pluginHash: pluginHash.slice(0, 128),
    pluginEpoch: plugin.epoch.slice(0, 80),
    pluginAuthRevision: plugin.authRevision.slice(0, 128),
    pluginCalls: plugin.calls.slice(0, 64),
  };
}

function pluginEnabled(plugins) {
  if (!plugins || plugins.closed === true) return false;
  if (typeof plugins.enabled !== 'function') return true;
  try {
    return plugins.enabled() !== false;
  } catch {
    return false;
  }
}

/**
 * 只接受完整代次和已批准 call 的插件任务。调用方应显式传 callName；
 * 省略时用任务自身冻结的 pluginCall，避免不同队列各自猜能力名。
 */
function isPluginTaskAuthorized(plugins, item, callName = item && item.pluginCall) {
  if (!plugins || !item || !nonEmptyString(callName) || !pluginEnabled(plugins)) return false;
  if (!nonEmptyString(item.pluginId) || !nonEmptyString(item.pluginHash)
    || !nonEmptyString(item.pluginEpoch) || !nonEmptyString(item.pluginAuthRevision)) return false;
  if (!Array.isArray(item.pluginCalls) || !item.pluginCalls.includes(callName)) return false;

  const flow = {
    id: item.pluginId,
    packageHash: item.pluginHash,
    hash: item.pluginHash,
    epoch: item.pluginEpoch,
    authRevision: item.pluginAuthRevision,
    calls: item.pluginCalls.slice(),
  };
  let approved = null;
  try {
    if (typeof plugins.current === 'function') approved = plugins.current(flow);
    else if (typeof plugins.isApproved === 'function') {
      approved = plugins.isApproved(flow) ? flow : null;
    }
  } catch {
    return false;
  }
  if (!approved) return false;
  // 真运行时会返回刚读出的完整 flow；纯适配器/测试若只有 isApproved，
  // 仍要求队列冻结的批准 calls，不能退化成 id/hash 检查。
  if (typeof approved === 'object' && Array.isArray(approved.calls)
    && !approved.calls.includes(callName)) return false;
  return true;
}

module.exports = { capturePluginAuthorization, isPluginTaskAuthorized };
