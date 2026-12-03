'use strict';

/**
 * 功能开关登记表。
 *
 * 约定（从现在开始每个新功能都要遵守）：
 *   1. 功能必须有开关，默认值写在这里，并进 DEFAULT_CONFIG；
 *   2. 开关必须能通过 API 改；启动器按所属能力专页或设置维护区提供唯一入口；
 *   3. 开关写回 config.json，重启/热重载都还在；
 *   4. 关闭语义按每项说明；布局开关不回滚人格，不能把普通维护项都称为实验功能。
 */

const { getByPath } = require('./objpath');
const { parseBoolean } = require('./configValues');

const REGISTRY = [
  {
    key: 'stickers',
    path: 'features.stickers',
    label: '表情包（实验性）',
    desc: '默认关闭。开启后可按傲娇、炸毛、其他三类上传表情包；关闭立即取消未发送任务，不挑图、不带回包字段、不轮询，管理接口停用。实验发送只在已打开的目标微信会话前台校验通过时进行，不自动切会话。',
    default: false,
    experimental: true,
    controllable: true,
    effect: 'runtime',
  },
  {
    key: 'plugins', path: 'features.plugins',
    label: '统一协议插件（1–4 级）',
    desc: '默认关闭。1–3 级在受限 Wasm 环境运行；3 级回复扩展需要聊天授权。4 级 Node 插件必须确认完整系统权限，不是沙箱。关闭会停止受管理的 Worker 并取消未执行调用。',
    default: false, experimental: true, controllable: false, effect: 'protected',
  },
  {
    key: 'agentTools', path: 'agentTools.enabled', label: '聊天只读工具',
    desc: '在兼容模型上按需查询；插件还需单独授权。',
    default: true, experimental: false, controllable: false, effect: 'runtime',
  },
  {
    key: 'pat',
    path: 'features.pat',
    label: '微信拍一拍',
    desc: '别人在微信里拍你时，她用一句很短的话回应，私聊还可以拍回去；私聊说「拍拍我」时直接回拍一下。回话概率、回拍概率和回拍频率在 config.json 的 pat.* 调整（默认都回）。群聊不主动拍：微信只能按最近一条好友消息的头像拍，容易拍错人。关闭后不识别、不回应、不发送拍一拍。',
    default: true,
    controllable: true,
    effect: 'runtime',
  },
  {
    key: 'envContext',
    path: 'features.envContext',
    label: '环境信息注入（系统 / 时区 / 所在地）',
    desc: '把本机的系统、架构、时区、所在地拼成 <env> 块放进 system，问「你用的什么系统 / 你那边几点 / 电脑卡不卡」时不用瞎猜。关掉 = system 里没有 <env> 块，回到旧行为。',
    default: true,
    controllable: true,
    effect: 'runtime',
  },
  {
    key: 'groupAddressGuard',
    path: 'features.groupAddressGuard',
    label: '群里先分清「你」在说谁',
    desc: '别人之间互相骂、@ 了别人、或在说第三人称时，不去插嘴。关掉=回到以前「她一说过话就接」的旧行为。',
    default: true,
    controllable: false,
    effect: 'protected',
  },
  {
    key: 'mediaCleanup',
    path: 'features.mediaCleanup',
    label: '启动时清理媒体缓存',
    desc: '清 data/media-cache 里 7 天前的图片/语音（storage.mediaKeepDays 可调）。关掉=永不清理。',
    default: true,
    controllable: false,
    effect: 'startup',
  },
  {
    key: 'memorySnapshot',
    path: 'features.memorySnapshot',
    label: '自动记忆快照',
    desc: '启动和每 30 分钟备份一次记忆到 data/backups（最多 20 份）。运行期关掉只停止后续定时快照，已经写出的启动快照不会撤回；基础配置关掉则保留手动备份。',
    default: true,
    controllable: true,
    effect: 'runtime',
  },
  {
    key: 'memoryV2',
    path: 'features.memoryV2',
    label: '记忆 v2（三层模型）',
    desc: '三层记忆（短期原文 / 中期摘要事件 / 长期档案）+ 原文检索 + 共享池。启动时校验记忆目录格式，不匹配 v3 直接拒绝启动并提示跑迁移脚本；关闭时回到只有 recent + 事件卡的旧路径。',
    default: true,
    controllable: false,
    effect: 'restart',
  },
  {
    key: 'relations',
    path: 'features.relations',
    label: '群聊关系加载（A 提到 B）',
    desc: '群里有人提到另一个人时，把「两人的关系 + 那个人的卡 + 最近说过的话」加载进提示词。只是给模型看的内部状态，启动器上看不到正文。关掉=不加载关系块（已记录的关系边保留，重新打开还能用）。',
    default: true,
    controllable: true,
    effect: 'runtime',
  },
  {
    key: 'knowledge',
    path: 'knowledge.enabled',
    label: '知识库客服',
    desc: '默认关闭。开启后每次回复前先在知识库（data/knowledge）里检索，把命中的问答或文档片段交给模型，按资料回答客户问题；资料里没有的业务信息不编造。没配向量服务时只用关键词检索。',
    default: false,
    controllable: false,
    effect: 'runtime',
  },
  {
    key: 'wechatAccountGuard',
    path: 'wechat.accountGuard',
    label: '微信双开时钉死账号（认不出就不发）',
    desc: '同时登着大号小号时，只从指定账号的窗口发消息；认不出窗口宁可不发，避免用小号读、从大号发出去。',
    default: true,
    controllable: false,
    effect: 'protected',
  },
  {
    key: 'momentsPublish',
    path: 'moments.publishFeatureEnabled',
    label: '朋友圈发表总开关（实验性）',
    desc: '默认关闭。开启后可以测试发表，也可以单独设置定时发表。',
    default: false,
    experimental: true,
    controllable: true,
    effect: 'runtime',
  },
  {
    key: 'careOnlyMaster',
    path: 'care.onlyMaster',
    label: '主动搭话只找主人',
    desc: '开着就是「只私聊你」；关掉才会主动找别人（配合下面两个开关）。',
    default: true,
    controllable: false,
    effect: 'protected',
  },
  {
    key: 'careGroups',
    path: 'care.allowGroups',
    label: '主动搭话允许进群',
    desc: '默认关：群里突然来一句「早安」很社死。打开也只是「可以发群」，不会主动挑群。',
    default: false,
    controllable: true,
    effect: 'runtime',
  },
  {
    key: 'careOthers',
    path: 'care.allowOthers',
    label: '主动搭话找非主人的私聊',
    desc: '默认关。打开后她会主动私聊别人（不只是你）。',
    default: false,
    controllable: true,
    effect: 'runtime',
  },
  {
    key: 'proactiveCare',
    path: 'care.enabled',
    label: '主动找话题（群聊里绝不主动）',
    desc: '没聊的时候她自己来一句「在干啥」。默认开但只私聊，不会进群；群里突然说早安很容易社死。',
    default: true,
    controllable: true,
    effect: 'runtime',
  },
];

const BY_KEY = new Map(REGISTRY.map((f) => [f.key, f]));
// 插件禁用只属于当前配置对象和当前进程；不写 config.json，不改用户基础值。
const OVERRIDES = new WeakMap();

function overrideStore(config, create = false) {
  if (!config || (typeof config !== 'object' && typeof config !== 'function')) return null;
  let store = OVERRIDES.get(config);
  if (!store && create) {
    store = new Map();
    OVERRIDES.set(config, store);
  }
  return store || null;
}

function ownerKey(owner) {
  return [
    owner?.id || '',
    owner?.authRevision || '',
    owner?.packageHash || owner?.hash || '',
    owner?.epoch || '',
  ].join('\u0000');
}

function activeOverrides(config, key) {
  const store = overrideStore(config);
  const entries = store?.get(key);
  if (!entries) return [];
  const active = entries.filter(entry => {
    try { return entry.check() === true; }
    catch { return false; }
  });
  if (!active.length) store.delete(key);
  else if (active.length !== entries.length) store.set(key, active);
  return active;
}

function disable(config, key, owner, check) {
  const entry = BY_KEY.get(key);
  if (!entry || entry.controllable !== true) return null;
  const store = overrideStore(config, true);
  if (!store || typeof check !== 'function') return null;
  const token = ownerKey(owner);
  if (!owner?.id || !token) return null;
  const entries = store.get(key) || [];
  if (!entries.some(item => item.ownerKey === token)) {
    entries.push({ id: String(owner.id), ownerKey: token, check });
    store.set(key, entries);
  }
  return listEntry(config, entry);
}

function release(config, key, owner) {
  const entry = BY_KEY.get(key);
  if (!entry || entry.controllable !== true) return null;
  const store = overrideStore(config);
  const token = ownerKey(owner);
  if (store && token) {
    const entries = (store.get(key) || []).filter(item => item.ownerKey !== token);
    if (entries.length) store.set(key, entries);
    else store.delete(key);
  }
  return listEntry(config, entry);
}

/** 开关是否打开（读配置；没配就用默认值） */
function toBool(value, fallback = false) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const s = String(value).trim().toLowerCase();
  if (!s) return false;
  const parsed = parseBoolean(s);
  return parsed === undefined ? fallback : parsed;
}

function baseIsOn(config, key) {
  const f = BY_KEY.get(key);
  if (!f) return false;
  return toBool(getByPath(config, f.path), f.default);
}

function isDisabled(config, key) {
  return activeOverrides(config, key).length > 0;
}

function isOn(config, key) {
  return baseIsOn(config, key) && !isDisabled(config, key);
}

function listEntry(config, f) {
  const baseValue = baseIsOn(config, f.key);
  const disabledBy = activeOverrides(config, f.key).map(item => item.id).sort();
  return {
    key: f.key,
    path: f.path,
    label: f.label,
    desc: f.desc,
    value: baseValue && disabledBy.length === 0,
    baseValue,
    disabledBy,
    default: f.default,
    experimental: Boolean(f.experimental),
    controllable: f.controllable === true,
    effect: f.effect || 'protected',
  };
}

/** 给启动器和接口看的：基础值、插件临时覆盖来源与最终生效值。 */
function list(config = {}) {
  return REGISTRY.map(f => listEntry(config, f));
}

/** 默认值对象，塞进 DEFAULT_CONFIG */
function defaults() {
  const out = { features: {} };
  for (const f of REGISTRY) {
    if (!f.path.startsWith('features.')) continue;
    out.features[f.path.slice('features.'.length)] = f.default;
  }
  return out.features;
}

module.exports = {
  REGISTRY, isOn, isDisabled, list, defaults, getByPath, toBool,
  baseIsOn, disable, release, activeOverrides,
};



