'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Bot } = require('../src/pipeline/bot');
const { Store } = require('../src/memory/store');
const { DEFAULT_CONFIG } = require('../src/infra/config');
const { submittedForDispatch } = require('../src/app');

function makeConfig() {
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  cfg.features.plugins = false;
  cfg.persona.master = { names: ['Master'], wxids: ['wxid_test_master'] };
  cfg.admin = { spell: 'test-spell', minutes: 30, allowAll: false };
  return cfg;
}

function makeBot({ mock = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-chat-hooks-'));
  const config = makeConfig();
  config.paths = { root: dir, dataDir: path.join(dir, 'data'), configFile: path.join(dir, 'config.json') };
  fs.mkdirSync(config.paths.dataDir, { recursive: true });
  fs.writeFileSync(config.paths.configFile, JSON.stringify(config));
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const llm = { isMock: mock, model: mock ? 'mock' : 'test-model', reload() {}, describe() { return {}; }, complete: async () => '回复', stream: async function* () { yield '回复'; } };
  const bot = new Bot({ config, store, llm, logger: null, mockChunkDelayMs: 0 });
  return { bot, store, config, cleanup() { store.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }); } };
}

const msg = (text = '今天过得怎么样', extra = {}) => ({
  platform: 'web', chatId: 's1', chatType: 'private', senderId: 'u1', senderName: '小海', text, ...extra,
});

function fakeCapabilities(bot, providers = {}) {
  const calls = [];
  bot.capabilities = {
    hasProviders: name => Boolean(providers[name]),
    providers: name => providers[name] ? [{ id: 'fake', dataAccess: providers[name].dataAccess || [], settings: {} }] : [],
    invoke: async (name, input, options) => {
      calls.push({ name, input, options });
      return providers[name].handler(input, options);
    },
  };
  return calls;
}

test('无插件声明时行为不变，扩展点零调用', async () => {
  const { bot, cleanup } = makeBot();
  try {
    const calls = fakeCapabilities(bot, {});
    bot.rng = () => 0;
    const result = await bot.handle(msg());
    assert.equal(result.action, 'reply');
    assert.equal(calls.length, 0);
  } finally { cleanup(); }
});

test('pre_reply：skip 不回复/不占配额，pass 与 wake 正常回复', async () => {
  const skip = makeBot();
  try {
    fakeCapabilities(skip.bot, { 'chat.pre_reply@1': { handler: () => ({ action: 'skip', reason: 'blocked' }) } });
    const result = await skip.bot.handle(msg('这条会被拦下', { chatId: 's2' }));
    assert.equal(result.action, 'ignore');
    assert.equal(result.reason, 'plugin_skip');
    assert.equal(skip.store.messages('web:u:s2', 20).filter(row => row.role === 'assistant').length, 0);
    assert.equal(skip.bot._replyQuota.pending.size, 0);
  } finally { skip.cleanup(); }

  for (const action of ['pass', 'wake']) {
    const { bot, cleanup } = makeBot();
    try {
      const calls = fakeCapabilities(bot, { 'chat.pre_reply@1': { handler: () => ({ action }) } });
      const result = await bot.handle(msg());
      assert.equal(result.action, 'reply', action);
      assert.equal(calls[0].name, 'chat.pre_reply@1');
    } finally { cleanup(); }
  }
});

test('pre_reply 插件故障 fail-open，仍在生成前完成', async () => {
  const { bot, cleanup } = makeBot();
  try {
    fakeCapabilities(bot, { 'chat.pre_reply@1': { handler: () => { throw new Error('gate down'); } } });
    const result = await bot.handle(msg('门禁坏了也要回复'));
    assert.equal(result.action, 'reply');
  } finally { cleanup(); }
});

test('chat.prompt 在 system 组装后改写，并按 dataAccess 带 history', async () => {
  const { bot, cleanup } = makeBot();
  try {
    const calls = fakeCapabilities(bot, {
      'chat.prompt@1': {
        dataAccess: ['model.prompt', 'chat.history'],
        handler: input => ({ system: input.system + '\n[HOOK]' }),
      },
    });
    const decision = await bot.decide(msg());
    assert.match(decision.system, /\[HOOK\]$/);
    assert.equal(calls[0].name, 'chat.prompt@1');
    assert.ok(Array.isArray(calls[0].input.history));
  } finally { cleanup(); }
});

test('chat.before_send 改普通/全接管文本，失败保留原文；命令与表情包路径有接入', async () => {
  const { bot, cleanup } = makeBot();
  try {
    fakeCapabilities(bot, { 'chat.before_send@1': { handler: input => ({ text: input.text + '（改）' }) } });
    const decision = await bot.decide(msg());
    const normal = await bot.finishReply(decision, '正文');
    assert.equal(normal.text, '正文（改）');
    const takeover = await bot.finishTakeoverReply(msg(), { reply: '接管' });
    assert.equal(takeover.reply, '接管（改）');
  } finally { cleanup(); }

  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'pipeline', 'bot.js'), 'utf8');
  assert.match(source, /if \(decision\.action === 'command'\)[\s\S]{0,240}applyBeforeSend/);
  assert.match(source, /stickerRequest[\s\S]{0,420}applyBeforeSend/);
});

test('chat.received：基础检查后 observe 一次；魔咒/静音/重复/无 provider 不触发', async () => {
  const { bot, store, cleanup } = makeBot();
  try {
    const calls = fakeCapabilities(bot, { 'chat.received@1': { handler: () => ({}) } });
    const count = () => calls.filter(call => call.name === 'chat.received@1').length;

    await bot.handle(msg('正常消息'));
    assert.equal(count(), 1, '正常消息 observe 一次');
    assert.equal(calls.find(call => call.name === 'chat.received@1').options.chatId, 's1');

    const duplicate = msg('重复消息', { msgId: 'dup-received' });
    await bot.handle(duplicate);
    assert.equal(count(), 2);
    await bot.handle(duplicate);
    assert.equal(count(), 2, '重复消息不再 observe');

    const state = store.getState('web:u:s1');
    state.mutedUntil = Date.now() + 60000;
    await bot.handle(msg('静音消息'));
    assert.equal(count(), 2, '静音消息不 observe');
    state.mutedUntil = 0;

    await bot.handle({
      ...msg('test-spell'), platform: 'wechat', chatId: 'wxid_test_master', chatType: 'private',
      senderId: 'wxid_test_master', senderName: 'Master',
    });
    assert.equal(count(), 2, '魔咒命令不 observe');
  } finally { cleanup(); }

  const { bot: bare, cleanup: cleanupBare } = makeBot();
  try {
    const zero = fakeCapabilities(bare, {});
    await bare.handle(msg('无插件'));
    assert.equal(zero.length, 0, '无 provider 零调用');
  } finally { cleanupBare(); }
});

test('chat.received 观察失败不影响回复', async () => {
  const { bot, cleanup } = makeBot();
  try {
    fakeCapabilities(bot, { 'chat.received@1': { handler: () => { throw new Error('observer down'); } } });
    const result = await bot.handle(msg('观察者坏了也要回复'));
    assert.equal(result.action, 'reply');
  } finally { cleanup(); }
});

test('chat.pre_reply wake：本来不回复的群消息被强制回复（reason plugin_wake）', async () => {
  const { bot, config, cleanup } = makeBot();
  try {
    config.group.requireAt = true;
    fakeCapabilities(bot, { 'chat.pre_reply@1': { handler: () => ({ action: 'wake' }) } });
    const decision = await bot.decide({
      platform: 'web', chatId: 'g-wake', chatType: 'group', senderId: 'u1', senderName: '甲', text: '随便聊聊',
    });
    assert.equal(decision.action, 'reply');
    assert.equal(decision.reason, 'plugin_wake');
  } finally { cleanup(); }
});

test('chat.before_send：改写结果进入 finalize，按最终文本拆分/落库', async () => {
  const { bot, store, cleanup } = makeBot();
  try {
    // 这里只验证改写/拆泡顺序，固定随机源以排除宿主概率追加表情的干扰。
    bot.rng = () => 0.999;
    fakeCapabilities(bot, { 'chat.before_send@1': { handler: () => ({ text: '一\n\n二' }) } });
    const decision = await bot.decide(msg('拆分用例'));
    const result = await bot.finishReply(decision, '原文');
    assert.equal(result.reply ?? result.text, '一\n\n二');
    assert.deepEqual(result.bubbles, ['一', '二'], 'finalize 用的是 before_send 返回的文本');
    assert.equal(store.messages(decision.key, 20).filter(row => row.role === 'assistant').at(-1)?.text, '一\n\n二');
  } finally { cleanup(); }
});

test('插件动作标记默认隔离：chat.reply 注入 [[pat]] 不占额度，正文保留', async () => {
  const { bot, cleanup } = makeBot();
  try {
    fakeCapabilities(bot, { 'chat.reply@1': { handler: () => ({ text: '[[pat]]插件正文' }) } });
    const decision = await bot.decide(msg('普通消息'));
    const result = await bot.finishReply(decision, '宿主正文');
    assert.equal(result.text, '插件正文');
    assert.ok(!result.pat, '插件不能用 [[pat]] 触发宿主动作');
    assert.equal(bot._patPending?.size || 0, 0, '插件动作标记不能留下 pending');
  } finally { cleanup(); }
});

test('插件动作标记默认隔离：chat.generate 纯 [[pat]] 不回复、不占额度', async () => {
  const { bot, cleanup } = makeBot({ mock: false });
  try {
    fakeCapabilities(bot, { 'chat.generate@1': { handler: () => ({ text: '[[pat]]' }) } });
    const result = await bot.handle(msg('让插件生成'));
    assert.equal(result.action, 'ignore');
    assert.equal(result.reason, 'plugin_empty');
    assert.equal(bot._patPending?.size || 0, 0);
  } finally { cleanup(); }
});

test('插件动作标记默认隔离：chat.generate 注入标记时保留正文且不占额度', async () => {
  const { bot, cleanup } = makeBot({ mock: false });
  try {
    fakeCapabilities(bot, { 'chat.generate@1': { handler: () => ({ text: '[[pat]]插件生成正文' }) } });
    const result = await bot.handle(msg('让插件写点别的'));
    assert.equal(result.action, 'reply');
    assert.equal(result.reply, '插件生成正文');
    assert.ok(!result.pat);
    assert.equal(bot._patPending?.size || 0, 0);
  } finally { cleanup(); }
});

test('chat.generate builtin 回退仍识别宿主模型的 [[pat]]', async () => {
  const { bot, cleanup } = makeBot({ mock: false });
  try {
    bot.llm.complete = async () => '[[pat]]宿主生成正文';
    bot.capabilities = {
      hasProviders: name => name === 'chat.generate@1',
      providers: () => [],
      invoke: async (name, input, options) => {
        assert.equal(name, 'chat.generate@1');
        return options.builtin(input, options);
      },
    };
    const result = await bot.handle(msg('让宿主生成'));
    assert.equal(result.action, 'reply');
    assert.equal(result.reply, '宿主生成正文');
    assert.equal(result.pat, true);
    assert.match(result.patId, /^pat-/);
    assert.equal(bot._patPending.size, 1);
  } finally { cleanup(); }
});

test('chat.generate builtin 回退纯 [[pat]] 仍只拍一次，不误调第二次模型', async () => {
  const { bot, cleanup } = makeBot({ mock: false });
  try {
    let modelCalls = 0;
    bot.llm.complete = async ({ purpose } = {}) => {
      if (purpose === 'chat') modelCalls += 1;
      return '[[pat]]';
    };
    bot.capabilities = {
      hasProviders: name => name === 'chat.generate@1',
      providers: () => [],
      invoke: async (name, input, options) => {
        assert.equal(name, 'chat.generate@1');
        return options.builtin(input, options);
      },
    };
    const result = await bot.handle(msg('让宿主只拍一下'));
    assert.equal(result.action, 'pat');
    assert.equal(result.pat, true);
    assert.match(result.patId, /^pat-/);
    assert.equal(bot._patPending.size, 1);
    assert.equal(modelCalls, 1, 'builtin 已经生成过，canned 即使为空也不能再调一次模型');
  } finally { cleanup(); }
});

test('插件动作标记默认隔离：chat.handle 纯 [[pat]] 不占额度，正文标记被清理', async () => {
  const { bot, cleanup } = makeBot();
  try {
    const pure = bot.finishTakeoverReply(msg('消息一'), { reply: '[[pat]]' });
    assert.deepEqual(pure, { action: 'ignore', reason: 'empty_reply' });
    assert.equal(bot._patPending?.size || 0, 0, '全接管纯 [[pat]] 不能留下 pending');

    const withText = bot.finishTakeoverReply(msg('消息二'), { reply: '[[pat]]接管正文' });
    assert.equal(withText.action, 'reply');
    assert.equal(withText.reply, '接管正文');
    assert.ok(!withText.pat);
    assert.equal(bot._patPending?.size || 0, 0);
  } finally { cleanup(); }
});

test('插件动作标记默认隔离：before_send 注入 [[pat]] 不占额度，正文保留', async () => {
  const { bot, cleanup } = makeBot();
  try {
    fakeCapabilities(bot, {
      'chat.before_send@1': { handler: () => ({ text: '[[pat]]发送前正文' }) },
    });
    const decision = await bot.decide(msg('普通消息'));
    const result = await bot.finishReply(decision, '宿主正文');
    assert.equal(result.text, '发送前正文');
    assert.ok(!result.pat);
    assert.equal(bot._patPending?.size || 0, 0);
  } finally { cleanup(); }
});

test('宿主模型原有 [[pat]] 在 chat.reply 改动和 before_send 故障时保留', async () => {
  const changed = makeBot();
  try {
    const calls = fakeCapabilities(changed.bot, {
      'chat.reply@1': { handler: input => ({ text: input.text + '（改）' }) },
    });
    const decision = await changed.bot.decide(msg('宿主模型拍一拍'));
    const result = await changed.bot.finishReply(decision, '[[pat]]正文');
    assert.equal(calls[0].input.text, '正文', '插件不应看到宿主动作控制标记');
    assert.equal(result.text, '正文（改）');
    assert.equal(result.pat, true, '宿主模型自己的动作不能被插件链吞掉');
    assert.match(result.patId, /^pat-/);
    assert.equal(changed.bot._patPending.size, 1);
  } finally { changed.cleanup(); }

  const failing = makeBot();
  try {
    fakeCapabilities(failing.bot, {
      'chat.before_send@1': { handler: () => { throw new Error('rewrite down'); } },
    });
    const decision = await failing.bot.decide(msg('回退保留宿主拍'));
    const result = await failing.bot.finishReply(decision, '[[pat]]原文');
    assert.equal(result.text, '原文');
    assert.equal(result.pat, true);
    assert.match(result.patId, /^pat-/);
    assert.equal(failing.bot._patPending.size, 1);
  } finally { failing.cleanup(); }
});

test('chat.reply 异常走失败话术时不触发宿主原文动作，也不留下 pending', async () => {
  const { bot, cleanup } = makeBot();
  try {
    bot.capabilities = {
      hasProviders: name => name === 'chat.reply@1',
      providers: () => [{ id: 'broken', dataAccess: [], settings: {} }],
      invoke: async () => { throw new Error('reply hook down'); },
    };
    const decision = await bot.decide(msg('普通消息'));
    const result = await bot.finishReply(decision, '[[pat]]宿主原文');
    assert.equal(result.error, true);
    assert.ok(!result.pat);
    assert.equal(decision.pat, undefined);
    assert.equal(bot._patPending?.size || 0, 0);
  } finally { cleanup(); }
});

test('插件输出中的表情包和静默标记同样不触发宿主动作', async () => {
  const { bot, cleanup } = makeBot();
  try {
    fakeCapabilities(bot, {
      'chat.reply@1': { handler: () => ({ text: '[[sticker:开心]]正文((silence:10))' }) },
    });
    const decision = await bot.decide(msg('普通消息', { chatType: 'group', atMe: true }));
    const result = await bot.finishReply(decision, '宿主正文');
    assert.equal(result.text, '正文');
    assert.ok(!decision.stickerCategory, '插件不能用表情包标记排队外部图片');
    assert.ok(!bot.store.getState(decision.key)?.silentUntil, '插件不能用静默标记改变会话状态');
  } finally { cleanup(); }
});

test('chat.dispatched：ignore sent:false 且失败不影响主流程；网关覆盖 reply/ignore', async () => {
  const { bot, cleanup } = makeBot();
  try {
    const calls = fakeCapabilities(bot, { 'chat.dispatched@1': { handler: () => ({}) } });
    await bot.observeDispatched({ key: 'web:u:s1', msg: msg() }, { action: 'ignore', sent: false, reason: 'duplicate' });
    assert.equal(calls[0].input.action, 'ignore');
    assert.equal(calls[0].input.sent, false);
    fakeCapabilities(bot, { 'chat.dispatched@1': { handler: () => { throw new Error('down'); } } });
    await assert.doesNotReject(() => bot.observeDispatched({ key: 'web:u:s1', msg: msg() }, { action: 'ignore', sent: false }));
  } finally { cleanup(); }

  const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'app.js'), 'utf8');
  assert.equal(submittedForDispatch({
    action: 'reply', ok: true, outbound: { ok: true, dryRun: true, local: false },
  }), false, '非本地 dryRun 不能报告已提交');
  assert.equal(submittedForDispatch({
    action: 'reply', ok: true, outbound: { ok: true, dryRun: true, local: true },
  }), true, '本地桥接 handoff 是已提交，不是已送达');
  assert.equal(submittedForDispatch({
    action: 'reply', ok: true, outbound: { ok: true, dryRun: false, local: false },
  }), true, 'HTTP outbound 成功是已提交');
  assert.equal(submittedForDispatch({
    action: 'reply', ok: true, outbound: { ok: false, dryRun: false, local: false },
  }), false, '发送失败不能报告 sent');
  assert.match(app, /submittedForDispatch\(result\)/);
  assert.match(app, /action: reply \? 'reply' : 'ignore'/);
  assert.match(app, /result\.__pluginDispatched/);
});

test('app.start/app.stop 各插件一次；stop 前 await 且去重', async () => {
  const { bot, cleanup } = makeBot();
  try {
    const calls = fakeCapabilities(bot, {
      'app.start@1': { handler: () => ({}) },
      'app.stop@1': { handler: () => ({}) },
    });
    await bot.observeAppLifecycle('app.start@1');
    await bot.observeAppLifecycle('app.stop@1');
    assert.deepEqual(calls.map(call => call.name), ['app.start@1', 'app.stop@1']);
    assert.equal(calls[0].options.pluginId, 'fake');
  } finally { cleanup(); }

  // 真实装配、运行中启用和停机去重由 plugin-lifecycle.test.js 的行为回归覆盖。
});

test('取消路径保持 capability_aborted，不被新扩展点改写', async () => {
  const { bot, cleanup } = makeBot();
  try {
    const controller = new AbortController();
    controller.abort();
    const decision = await bot.decide(msg('取消'), { signal: controller.signal });
    assert.equal(decision.action, 'ignore');
    assert.equal(decision.reason, 'cancelled');
  } finally { cleanup(); }
});
