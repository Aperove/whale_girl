'use strict';

/**
 * 基础能力：状态、设置、开关、主动搭话、微信/桥接状态、插件摘要、检索、模型。
 *
 * 这些能力都是「问宿主现状」或「借宿主通道」，不含领域数据读写，
 * 所以统一放在 core，由宿主内部和插件共用同一条口子。
 */

const registry = require('../pluginProtocolRegistry.json');
const searchService = require('../search');
const time = require('../../infra/time');
const features = require('../../infra/features');
const settings = require('../settings');
const careService = require('../care');
const { capturePluginAuthorization, isPluginTaskAuthorized } = require('../pluginTaskAuthorization');
const { error, text, list } = require('./helpers');

function create(runtime, { search = searchService.search } = {}) {
  return {
    'status.read@1': () => ({ version: String(runtime.version || ''), running: true, pluginProtocol: registry.format }),

    'settings.read@1': () => settings.getSettings(runtime),

    'features.read@1': () => ({ features: features.list(runtime.config) }),

    // 只允许 4 级插件临时叠加“禁用”。检查闭包绑定原授权快照，设置变更、撤权、
    // 停用或卸载后下一次读取会让旧覆盖自动失效，不需要插件或配置代理来清理。
    'features.control@1': (input, plugin) => {
      if (!plugin?.id) throw error('feature_control_forbidden');
      const authorization = capturePluginAuthorization(plugin);
      const allowed = () => isPluginTaskAuthorized(runtime.plugins, authorization, 'features.control@1');
      if (!allowed()) throw error('grant_revoked');
      const state = input.action === 'disable'
        ? features.disable(runtime.config, input.key, plugin, allowed)
        : features.release(runtime.config, input.key, plugin);
      if (!state) throw error('feature_control_not_allowed');
      return { action: input.action, ...state };
    },

    // 判定投影给两拨调用方：桥接要 windows/gap/wait 这些排期字段，
    // 插件只需要 due/reason/target；返回一份完整结果，避免两边各算一遍。
    'care.decide@1': input => {
      const result = careService.careDecide(runtime.config, {
        contacts: runtime.contacts || null,
        lastSentTs: Number(input.lastSentTs) || 0,
        sentToday: Number(input.sentToday) || 0,
        activeWxids: list(input.activeWxids, 200).map(item => text(item, 120)),
      });
      return {
        due: Boolean(result.due), reason: text(result.reason, 80), target: result.target || null,
        targets: list(result.targets, 200).map(item => ({
          wxid: text(item?.wxid, 120), name: text(item?.name, 80),
          isGroup: item?.isGroup === true, kind: ['master', 'other', 'group'].includes(item?.kind) ? item.kind : 'other',
        })).filter(item => item.wxid),
        windows: list(result.windows, 20).map(item => text(item, 40)),
        gapMinutes: Number.isFinite(result.gapMinutes) ? result.gapMinutes : null,
        waitMinutes: Number.isFinite(result.waitMinutes) ? result.waitMinutes : null,
        sentToday: Number(result.sentToday) || 0,
        maxPerDay: Number(result.maxPerDay) || 0,
        now: text(result.now, 40),
      };
    },

    // 旧版 care 插件直接读 config.care；这里只投影排期和发送目标所需的字段。
    'care.context@1': () => {
      const care = careService.normalizeCare(runtime.config);
      const contacts = runtime.contacts || null;
      return {
        enabled: care.enabled,
        windows: care.windows.map(item => text(item.raw, 40)),
        everyMinutes: care.everyMinutes,
        jitterMinutes: care.jitterMinutes,
        maxPerDay: care.maxPerDay,
        quietAfterMinutes: care.quietAfterMinutes,
        timezone: time.resolveTimeZone(runtime.config),
        permissions: careService.carePermissions(runtime.config),
        whitelist: careService.careWhitelist(runtime.config).map(item => text(item, 120)).filter(Boolean),
        targets: careService.careTargets(runtime.config, { contacts }).map(item => ({
          wxid: text(item.wxid, 120), name: text(item.name, 80),
          isGroup: item.isGroup === true, kind: ['master', 'other', 'group'].includes(item.kind) ? item.kind : 'other',
        })).filter(item => item.wxid),
      };
    },

    'wechat.status@1': () => {
      const gateway = runtime.gateways?.get?.('wechat');
      if (!gateway) throw error('wechat_gateway_unavailable');
      return gateway.status();
    },

    'bridge.status@1': () => {
      const gateway = runtime.gateways?.get?.('wechat');
      if (!gateway) throw error('wechat_gateway_unavailable');
      return gateway.bridgeStatus();
    },

    'plugins.status@1': () => ({
      enabled: Boolean(runtime.plugins.enabled()),
      active: runtime.plugins.active,
      items: runtime.plugins.installed().map(({ id, level, version }) => ({ id, level, version })),
    }),

    // 预算只在这一次调用内有效：先按输入 clamp 出「想借多久」，再用 deadline 压住。
    // 不能用 Math.max(下限, 剩余) 去兜 deadline——那会把不足 500ms 的剩余预算重新借回
    // 来，调用方以为还能跑很久，实际早已超时。
    'search.query@1': async (input, _plugin, { signal, deadline }) => {
      if (signal?.aborted) throw error('capability_aborted');
      const budget = Math.max(500, Math.min(30000, Number(input.timeoutMs) || 10000));
      const started = Date.now();
      const bounded = Number.isFinite(deadline);
      // 放行与真正发起检索之间还有窗口（排队、事件循环），过期就不再启动下层请求。
      if (bounded && deadline - started <= 0) throw error('capability_timeout');
      // 剩余不足 1ms 时保留小数：不能 ceil 成 1ms 再把时间借回来。
      const timeoutMs = bounded ? Math.min(budget, deadline - started) : budget;
      const result = await search({
        text: input.query, freshness: input.freshness, dateRange: input.dateRange, force: true, llm: runtime.llm,
        config: { ...(runtime.config.websearch || {}), enabled: true, timeoutMs },
        dataDir: runtime.config.paths?.dataDir || 'data',
        now: new Date(), timeZone: time.resolveTimeZone(runtime.config), signal,
      });
      return {
        text: text(result?.text, 32000),
        status: ['ok', 'empty', 'failed'].includes(result?.status) ? result.status : 'failed',
        ...(typeof result?.reason === 'string' ? { reason: text(result.reason, 80) } : {}),
        ...(typeof result?.dateFilter === 'string' ? { dateFilter: text(result.dateFilter, 80) } : {}),
        ...(result?.requested ? { requested: { query: text(result.requested.query, 2000),
          freshness: text(result.requested.freshness, 20), dateRange: result.requested.dateRange || null } } : {}),
        ...(Array.isArray(result?.attempts) ? { attempts: list(result.attempts, 40).filter(row => row && typeof row === 'object').map(row => ({
          provider: text(row.provider, 40), status: text(row.status, 40),
          ...(typeof row.code === 'string' ? { code: text(row.code, 80) } : {}),
          ...(Number.isFinite(row.elapsedMs) ? { elapsedMs: Math.max(0, row.elapsedMs) } : {}),
        })) } : {}),
        items: list(result?.items, 30).map(item => ({
          title: text(item.title, 500), url: text(item.url, 4096), snippet: text(item.snippet || item.text, 12000),
          publishedAt: item.publishedAt || null, fetchedAt: item.fetchedAt || null,
          ...(typeof item.provider === 'string' ? { provider: text(item.provider, 40) } : {}),
        })),
      };
    },

    'model.complete@1': async (input, _plugin, { signal }) => ({
      text: text(await runtime.llm.complete({
        system: text(input.system, 64000), turns: input.turns,
        maxTokens: Math.max(1, Math.min(32000, Number(input.maxTokens) || 2000)), purpose: 'plugin', signal,
      }), 64000),
    }),
  };
}

module.exports = { create };
