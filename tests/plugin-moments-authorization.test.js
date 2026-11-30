'use strict';

/**
 * 朋友圈插件的账号绑定与授权代次围栏。
 *
 * request/action/publish 都可能把工作交给稍后才运行的桥接；队列项必须冻结
 * 安装包、epoch、授权字节摘要和原始 call。撤权后重装同一个包也不能复活旧任务。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { MomentsService } = require('../src/services/moments');
const { MomentsPublisher } = require('../src/services/momentsPublisher');
const { UnifiedCapabilityDispatcher } = require('../src/services/unifiedCapabilityDispatcher');
const { createFeatureCapabilities } = require('../src/services/features');
const {
  capturePluginAuthorization,
  isPluginTaskAuthorized,
} = require('../src/services/pluginTaskAuthorization');

const HASH = 'a'.repeat(64);
const PLUGIN_ID = 'moments-plugin';
const CALLS = [
  'moments.request@1',
  'moments.action@1',
  'moments.result@1',
  'moments.publish@1',
  'moments.settings@1',
];

function caller(revision = 'auth-1') {
  return {
    id: PLUGIN_ID,
    packageHash: HASH,
    epoch: 'epoch-1',
    authRevision: revision,
    calls: CALLS.slice(),
  };
}

function taskAuthorization(revision = 'auth-1', callName = 'moments.publish@1') {
  return {
    ...capturePluginAuthorization(caller(revision)),
    pluginCall: callName,
    pluginCalls: CALLS.slice(),
  };
}

function fixture(t, { messages = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-plugin-moments-auth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }));

  const logger = { info() {}, warn() {}, debug() {}, error() {} };
  const config = {
    root,
    paths: { dataDir: root },
    moments: {
      publishFeatureEnabled: true,
      publishEnabled: false,
      publishIntervalHours: 6,
      publishMaxPerDay: 1,
      publishWithImage: false,
    },
  };
  const bridge = { accountOk: true, account: 'acc' };
  const gateway = {
    bridge,
    bridgeStatus: () => ({ online: true }),
  };
  const moments = new MomentsService({ dir: path.join(root, 'moments'), logger, config });
  const store = {
    sessions: new Map(messages.length ? [['wechat:g:fixture', { messages }]] : []),
    messages: () => messages,
  };
  const llm = {
    isMock: false,
    complete: async () => JSON.stringify({ text: '今天也认真走了一小步，值得记住。', emotion: 'happy' }),
  };
  const publisher = new MomentsPublisher({ config, store, llm, logger });
  let active = caller('auth-1');
  const plugins = {
    enabled: () => true,
    current(flow) {
      return active && flow && flow.id === active.id && flow.packageHash === active.packageHash
        && flow.epoch === active.epoch && flow.authRevision === active.authRevision ? active : null;
    },
    isApproved(flow) {
      return Boolean(this.current(flow));
    },
  };
  const pluginAllowed = (item, callName) => isPluginTaskAuthorized(plugins, item, callName || item.pluginCall);
  moments.pluginAllowed = pluginAllowed;
  publisher.pluginAllowed = pluginAllowed;

  const runtime = {
    config,
    logger,
    moments,
    momentsPublisher: publisher,
    gateways: new Map([['wechat', gateway]]),
    store,
    plugins,
  };
  const dispatcher = new UnifiedCapabilityDispatcher({ plugins, logger });
  for (const [name, handler] of Object.entries(createFeatureCapabilities(runtime))) dispatcher.defineHost(name, handler);

  return {
    root,
    runtime,
    moments,
    publisher,
    bridge,
    dispatcher,
    activate(revision = 'auth-2') { active = caller(revision); return active; },
    revoke() { active = null; },
  };
}

const sleep = () => new Promise(resolve => setImmediate(resolve));

test('插件 request/action 忽略自选账号，绑定宿主确认账号且无确认账号即失败', async t => {
  const f = fixture(t);
  const plugin = caller();
  const request = await f.dispatcher.invokeHost(
    'moments.request@1',
    { limit: 1, account: 'attacker-account' },
    { plugin },
  );
  assert.equal(request.status, 'queued');
  assert.equal(f.moments.job.expectedAccount, 'acc');
  assert.equal(f.moments.job.pluginId, PLUGIN_ID);
  assert.equal(f.moments.job.pluginCall, 'moments.request@1');
  assert.deepEqual(f.moments.job.pluginCalls, CALLS);
  assert.equal((await f.dispatcher.invokeHost('moments.claim@1', { account: 'attacker-account' })).job, null);

  f.moments.job = null;
  f.bridge.accountOk = false;
  await assert.rejects(
    f.dispatcher.invokeHost('moments.action@1',
      { action: 'like', publisher: 'Peer', keyword: 'spring', account: 'attacker-account' },
      { plugin }),
    error => error.code === 'account_not_verified',
  );
});

test('撤权后队列任务取消，同一个包重新启用也不会复活旧代次', async t => {
  const f = fixture(t);
  const plugin = caller('auth-1');
  const job = await f.dispatcher.invokeHost('moments.request@1', { limit: 1 }, { plugin });
  f.revoke();

  assert.equal((await f.dispatcher.invokeHost('moments.claim@1', { account: 'acc' })).job, null);
  assert.equal((await f.dispatcher.invokeHost('moments.result@1', { id: job.id })).status, 'cancelled');

  const enabledAgain = f.activate('auth-2');
  assert.equal(enabledAgain.packageHash, HASH);
  assert.equal((await f.dispatcher.invokeHost('moments.claim@1', { account: 'acc' })).job, null);
  assert.equal((await f.dispatcher.invokeHost('moments.result@1', { id: job.id })).status, 'cancelled');
});

test('旧插件 queued 撤权且桥接离线不轮询时，宿主新 request 仍能创建', async t => {
  const f = fixture(t);
  const old = await f.dispatcher.invokeHost('moments.request@1', { limit: 1 }, { plugin: caller('auth-1') });
  f.revoke();
  const fresh = await f.dispatcher.invokeHost('moments.request@1', { limit: 1 });
  assert.equal(fresh.status, 'queued');
  assert.notEqual(fresh.id, old.id);
  assert.equal(f.moments.job.pluginId, undefined);
});

test('账号切换后插件任务不能漂到新桥接，旧账号再领取也会按当前确认账号拒绝', async t => {
  const f = fixture(t);
  const plugin = caller('auth-1');
  const job = await f.dispatcher.invokeHost('moments.request@1', { limit: 1 }, { plugin });
  f.bridge.account = 'switched-account';
  assert.equal((await f.dispatcher.invokeHost('moments.claim@1', { account: 'switched-account' })).job, null);
  assert.equal((await f.dispatcher.invokeHost('moments.claim@1', { account: 'acc' })).job, null);
  assert.equal((await f.dispatcher.invokeHost('moments.result@1', { id: job.id })).status, 'cancelled');
});

test('互动在 permission 前撤权会阻断；permission 后开始的动作只报 unconfirmed', async t => {
  const f = fixture(t);
  const first = caller('auth-1');
  const firstJob = await f.dispatcher.invokeHost('moments.action@1', {
    action: 'like', publisher: 'Peer', keyword: 'spring',
  }, { plugin: first });
  assert.equal((await f.dispatcher.invokeHost('moments.claim@1', { account: 'acc' })).job.id, firstJob.id);
  f.revoke();
  assert.deepEqual(await f.dispatcher.invokeHost('moments.claim@1', {
    id: firstJob.id, account: 'acc', begin: true,
  }), { ok: true, allowed: false, status: 'cancelled', error: 'grant_revoked' });

  const second = f.activate('auth-2');
  const secondJob = await f.dispatcher.invokeHost('moments.action@1', {
    action: 'comment', publisher: 'Peer', keyword: 'spring', content: '好看',
  }, { plugin: second });
  assert.equal((await f.dispatcher.invokeHost('moments.claim@1', { account: 'acc' })).job.id, secondJob.id);
  assert.deepEqual(await f.dispatcher.invokeHost('moments.claim@1', {
    id: secondJob.id, account: 'acc', begin: true,
  }), { ok: true, allowed: true, status: 'executing', error: '' });
  const startedAt = f.moments.job.startedAt;
  assert.deepEqual(await f.dispatcher.invokeHost('moments.claim@1', {
    id: secondJob.id, account: 'acc', begin: true,
  }), { ok: true, allowed: true, status: 'executing', error: '' });
  assert.equal(f.moments.job.startedAt, startedAt, '重复复核不能重置执行开始时间');

  f.revoke();
  const completed = await f.dispatcher.invokeHost('moments.complete@1', {
    id: secondJob.id, account: 'acc', performed: true,
  });
  assert.equal(completed.status, 'unconfirmed');
});

test('executing 动作仍占用队列，新 request 返回 409', async t => {
  const f = fixture(t);
  const plugin = caller('auth-1');
  const job = await f.dispatcher.invokeHost('moments.action@1', {
    action: 'like', publisher: 'Peer', keyword: 'spring',
  }, { plugin });
  await f.dispatcher.invokeHost('moments.claim@1', { account: 'acc' });
  await f.dispatcher.invokeHost('moments.claim@1', { id: job.id, account: 'acc', begin: true });
  await assert.rejects(
    f.dispatcher.invokeHost('moments.request@1', { limit: 1 }, { plugin }),
    error => error.statusCode === 409,
  );
});

test('发表授权在异步生成期间撤权即取消；同包重签不能让旧生成结果入队', async t => {
  const messages = [
    { role: 'user', ts: Date.now(), text: '今天学会了一首新曲子' },
    { role: 'user', ts: Date.now(), text: '咖啡有点苦但心情不错' },
    { role: 'user', ts: Date.now(), text: '把书桌终于收拾干净了' },
  ];
  const f = fixture(t, { messages });
  let release;
  let started;
  const waiting = new Promise(resolve => { started = resolve; });
  f.publisher.llm.complete = () => new Promise(resolve => {
    release = resolve;
    started();
  });

  const plugin = caller('auth-1');
  assert.deepEqual(await f.dispatcher.invokeHost('moments.publish@1',
    { action: 'test', withImage: false }, { plugin }),
  { ok: true, status: 'generating', confirmed: false });
  await waiting;
  f.revoke();
  f.activate('auth-2');
  release(JSON.stringify({ text: '今天也认真走了一小步，值得记住。', emotion: 'happy' }));
  await sleep();
  await sleep();

  assert.equal(f.publisher.job, null);
  assert.equal(f.publisher.status().status, 'cancelled');
  assert.equal(f.publisher.status().error, 'grant_revoked');
});

test('未领取的插件发表任务撤权后取消，不能由桥接再领取', t => {
  const f = fixture(t);
  f.publisher.queueDraft(
    { text: '今天也认真走了一小步，值得记住。', emotion: 'happy' },
    'acc',
    f.publisher.settings(),
    { hash: 'queued-revoked', lastSource: Date.now(), manual: true },
    false,
    taskAuthorization('auth-1'),
  );
  f.revoke();
  assert.equal(f.publisher.claim('acc'), null);
  assert.equal(f.publisher.status().status, 'cancelled');
  assert.equal(f.publisher.status().error, 'grant_revoked');
});

test('发表 sending 中撤权保留发送态，无回执超时未确认，迟到 confirmed 仍记真实结果', t => {
  const f = fixture(t);
  f.publisher.queueDraft(
    { text: '今天也认真走了一小步，值得记住。', emotion: 'happy' },
    'acc',
    f.publisher.settings(),
    { hash: 'sending-revoked', lastSource: Date.now(), manual: true },
    false,
    taskAuthorization('auth-1'),
  );
  const job = f.publisher.claim('acc');
  assert.ok(job);
  f.revoke();
  assert.equal(f.publisher.allowed(job.id, 'acc'), false);
  assert.equal(f.publisher.job.status, 'sending', '已领取发表不能因撤权伪称未执行');
  assert.equal(f.publisher.job.error, 'grant_revoked');

  let now = f.publisher.job.claimedAt + 121_000;
  f.publisher.now = () => now;
  assert.equal(f.publisher.status().status, 'unconfirmed');
  assert.equal(f.publisher.job, null);

  assert.equal(f.publisher.complete({
    id: job.id, account: 'acc', publishStatus: 'confirmed', error: '',
  }), true);
  assert.equal(f.publisher.status().status, 'confirmed');
});

test('发表闸门复核写入任务的完整授权，撤权后取消且不归还额度制造重试', t => {
  const f = fixture(t);
  const authorization = taskAuthorization('auth-1');
  f.publisher.queueDraft(
    { text: '今天也认真走了一小步，值得记住。', emotion: 'happy' },
    'acc',
    f.publisher.settings(),
    { hash: 'fixture', lastSource: Date.now(), manual: true },
    false,
    authorization,
  );
  const job = f.publisher.claim('acc');
  assert.ok(job);
  assert.equal(f.publisher.allowed(job.id, 'acc'), true);
  f.revoke();
  assert.equal(f.publisher.allowed(job.id, 'acc'), false);
  assert.equal(f.publisher.complete({
    id: job.id, account: 'acc', publishStatus: 'failed', error: 'job_cancelled',
  }), true);
  assert.equal(f.publisher.status().status, 'cancelled');
  assert.equal(f.publisher.dailyCount(), 0, '手动发表不占自动额度，但旧任务不能重新领取');
  assert.equal(f.publisher.claim('acc'), null);
});
