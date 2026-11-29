'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ReminderService } = require('../src/services/reminderService');
const { createFeatureCapabilities } = require('../src/services/features');
const {
  capturePluginAuthorization,
  isPluginTaskAuthorized,
} = require('../src/services/pluginTaskAuthorization');

const HASH = 'a'.repeat(64);
const EPOCH = '11111111-1111-4111-8111-111111111111';
const AUTH = 'b'.repeat(64);

function plugin(calls = ['reminders.create@1', 'message.send@1']) {
  return {
    id: 'demo-plugin',
    packageHash: HASH,
    hash: HASH,
    epoch: EPOCH,
    authRevision: AUTH,
    calls: calls.slice(),
  };
}

function authorization(overrides = {}) {
  return {
    ...capturePluginAuthorization(plugin()),
    pluginCall: 'reminders.create@1',
    ...overrides,
  };
}

function runtimeFixture() {
  const state = {
    enabled: true, closed: false, approved: true,
    epoch: EPOCH, authRevision: AUTH, calls: plugin().calls.slice(),
  };
  const plugins = {
    get closed() { return state.closed; },
    set closed(value) { state.closed = value; },
    enabled: () => state.enabled,
    current: flow => {
      if (!state.approved || flow.id !== plugin().id
        || flow.packageHash !== HASH || flow.epoch !== state.epoch || flow.authRevision !== state.authRevision) return null;
      return { ...plugin(state.calls), packageHash: HASH, epoch: state.epoch, authRevision: state.authRevision };
    },
    isApproved: () => true,
  };
  return { plugins, state };
}

function reminderFixture(t, rules = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-plugin-auth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }));
  const clock = { now: 1_800_000_000_000 };
  const config = { paths: { dataDir: dir }, reminder: { enabled: true, maxPerDay: 0, ...rules } };
  const auth = runtimeFixture();
  const service = new ReminderService(config, { now: () => clock.now });
  service.pluginAllowed = (item, callName) => isPluginTaskAuthorized(auth.plugins, item, callName);
  const handlers = createFeatureCapabilities({ reminders: service });
  return { service, handlers, clock, ...auth, plugin: plugin() };
}

test('capturePluginAuthorization 冻结完整代次和批准 calls', () => {
  assert.deepEqual(capturePluginAuthorization(plugin()), {
    pluginId: 'demo-plugin',
    pluginHash: HASH,
    pluginEpoch: EPOCH,
    pluginAuthRevision: AUTH,
    pluginCalls: ['reminders.create@1', 'message.send@1'],
  });
  assert.throws(() => capturePluginAuthorization({ ...plugin(), authRevision: '' }), { code: 'grant_revoked' });
});

test('isPluginTaskAuthorized 拒绝总闸关闭、closed、旧缺代次和已撤 call', () => {
  const item = authorization();
  const { plugins, state } = runtimeFixture();
  assert.equal(isPluginTaskAuthorized(plugins, item, 'reminders.create@1'), true);
  assert.equal(isPluginTaskAuthorized(plugins, {
    pluginId: 'demo-plugin', pluginHash: HASH, pluginCall: 'message.send@1', pluginCalls: ['message.send@1'],
  }, 'message.send@1'), false, '旧任务缺 epoch/authRevision 必须 fail closed');

  state.enabled = false;
  assert.equal(isPluginTaskAuthorized(plugins, item, 'reminders.create@1'), false);
  state.enabled = true;
  state.closed = true;
  assert.equal(isPluginTaskAuthorized(plugins, item, 'reminders.create@1'), false);
  state.closed = false;
  state.calls = ['message.send@1'];
  assert.equal(isPluginTaskAuthorized(plugins, item, 'reminders.create@1'), false);
});

test('current 存在时只信 current，不回退 isApproved', () => {
  const plugins = {
    enabled: () => true,
    current: () => null,
    isApproved: () => true,
  };
  assert.equal(isPluginTaskAuthorized(plugins, authorization(), 'reminders.create@1'), false);
});

test('插件 reminders.create 保留普通提醒开关、限额、列表与 pending 语义', t => {
  const f = reminderFixture(t, { maxPerDay: 1 });
  const dueAt = f.clock.now + 60_000;
  const out = f.handlers['reminders.create@1']({ chatId: 'wxid_a', text: '开会', at: dueAt }, f.plugin);
  const item = f.service.items.find(row => row.id === out.id);
  assert.equal(item.kind, undefined, '不能改成 kind=plugin 逃过提醒额度');
  assert.equal(f.service.list().length, 1);
  assert.equal(f.service.pendingFor('wxid_a').length, 1);

  f.clock.now = dueAt;
  assert.equal(f.service.due().length, 1);
  assert.equal(f.service.rules().sentToday, 1);
  assert.throws(() => f.handlers['reminders.create@1']({
    chatId: 'wxid_a', text: '第二条', at: f.clock.now + 60_000,
  }, f.plugin), { statusCode: 429 });
});

test('插件提醒撤权后 due 不发送，permission 对领取后的任务也必须回 false', t => {
  const f = reminderFixture(t);
  const dueAt = f.clock.now + 1_000;
  const created = f.handlers['reminders.create@1']({ chatId: 'wxid_a', text: '敏感操作', at: dueAt }, f.plugin);
  f.clock.now = dueAt;
  assert.equal(f.service.due().length, 1);
  f.state.approved = false;
  assert.deepEqual(f.handlers['reminders.permission@1']({ id: created.id }), { ok: false });

  const second = reminderFixture(t, { maxPerDay: 0 });
  const at = second.clock.now + 1_000;
  const queued = second.handlers['reminders.create@1']({ chatId: 'wxid_b', text: '撤权', at }, second.plugin);
  second.state.approved = false;
  second.clock.now = at;
  assert.deepEqual(second.service.due(), []);
  assert.equal(second.service.items.find(row => row.id === queued.id).status, 'cancelled');
});

test('旧 message kind=plugin 缺 epoch/authRevision 时领取即作废', t => {
  const f = reminderFixture(t);
  f.service.items = [{
    id: 'legacy-plugin-message', wxid: 'wxid_a', name: 'wxid_a', chatType: 'private', atName: '',
    text: '旧任务', dueAt: f.clock.now, status: 'pending', attempts: 0, error: '', kind: 'plugin',
    pluginId: 'demo-plugin', pluginHash: HASH, createdAt: f.clock.now - 1, claimedAt: 0,
    retryAt: 0, finishedAt: 0,
  }];
  assert.deepEqual(f.service.due(f.clock.now), []);
  assert.equal(f.service.items[0].status, 'cancelled');
});

test('同包新代次不会执行旧 epoch 的 message 队列', t => {
  const f = reminderFixture(t);
  const out = f.handlers['message.send@1']({ chatId: 'wxid_a', text: '旧代次消息' }, f.plugin);
  const item = f.service.items.find(row => row.id === out.id);
  assert.equal(item.pluginEpoch, EPOCH);
  assert.equal(item.pluginAuthRevision, AUTH);

  f.state.epoch = '22222222-2222-4222-8222-222222222222';
  f.state.authRevision = 'c'.repeat(64);
  assert.deepEqual(f.service.due(f.clock.now), []);
  assert.notEqual(item.status, 'sending');
  assert.notEqual(item.status, 'done');
});

test('app 不回退 id/hash 授权，dryRun.local=false 不报告 sent', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'app.js'), 'utf8');
  assert.match(source, /outbound\.dryRun !== true \|\| outbound\.local === true/);
  assert.match(source, /runtime\.moments\.pluginAllowed = pluginAllowed/);
  assert.match(source, /runtime\.momentsPublisher\.pluginAllowed = pluginAllowed/);
  assert.doesNotMatch(source, /isApprovedIdHash\(item\.pluginId/);
});
