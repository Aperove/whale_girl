'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const features = require('../src/infra/features');
const care = require('../src/services/care');
const { PluginHost } = require('../src/services/pluginHost');
const { MomentsPublisher } = require('../src/services/momentsPublisher');
const { DEFAULT_CONFIG } = require('../src/infra/config');
const { startServer } = require('../server');
const registry = require('../src/services/pluginProtocolRegistry.json');

const CONTROL_KEY = 'features.control@1';
const CALLS = ['features.read@1', CONTROL_KEY];

function baseConfig(dataDir = path.join(os.tmpdir(), 'whale-feature-control')) {
  return {
    paths: { dataDir },
    env: { timezone: 'Asia/Shanghai' },
    features: {
      stickers: true,
      pat: true,
      envContext: true,
      memorySnapshot: true,
      relations: true,
      careGroups: true,
      careOthers: true,
      momentsPublish: true,
      proactiveCare: true,
    },
    wechat: { whitelistOnly: true, whitelist: ['fixture@chatroom'] },
    care: {
      enabled: true,
      onlyMaster: false,
      allowGroups: true,
      allowOthers: true,
      windows: ['00:00-24:00'],
      everyMinutes: 1,
      whitelist: ['fixture@chatroom'],
    },
    moments: {
      publishFeatureEnabled: true,
      publishEnabled: true,
      publishAccount: 'fixture-account',
    },
  };
}

function plugin(id, authRevision = 'rev-1') {
  return {
    id,
    packageHash: id === 'alpha' ? 'a'.repeat(64) : 'b'.repeat(64),
    epoch: `${id}-0000-0000-0000-000000000000`,
    authRevision,
    calls: CALLS,
  };
}

function fixture(config = baseConfig()) {
  const approved = new Set();
  const runtime = {
    version: '4.3.0',
    config,
    llm: {},
    plugins: {
      isApproved: flow => [...approved].some(item => item.id === flow.id
        && (item.packageHash || item.hash) === (flow.packageHash || flow.hash)
        && item.epoch === flow.epoch && item.authRevision === flow.authRevision),
      enabled: () => true,
      closed: false,
    },
  };
  return {
    runtime,
    host: new PluginHost(runtime),
    approve: flow => approved.add(flow),
    revoke: flow => approved.delete(flow),
  };
}

function contacts() {
  const group = { wxid: 'fixture@chatroom', name: 'Fixture group', isGroup: true };
  return { items: [group], get: wxid => wxid === group.wxid ? group : null };
}

function sha(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function installPlugin(root, id, source, calls) {
  const directory = path.join(root, 'data', 'plugins', id);
  fs.mkdirSync(path.join(directory, 'data'), { recursive: true });
  const manifest = Buffer.from(JSON.stringify({
    format: 'whale-plugin/1', level: 4, id, name: id, author: 'Fixture', version: '1.0.0',
    minAppVersion: '4.3.0', description: 'Feature control fixture', entry: 'plugin.js', runtime: 'node-full',
    provides: { 'tool.run@1': { mode: 'tool', scope: 'manual' } }, calls,
  }));
  const entry = Buffer.from(source);
  fs.writeFileSync(path.join(directory, 'plugin.json'), manifest);
  fs.writeFileSync(path.join(directory, 'plugin.js'), entry);
  fs.writeFileSync(path.join(directory, 'grant.json'), JSON.stringify({
    enabled: true, level: 4, fullAccess: true, nodeFullConfirmed: true, chatConfirmed: false,
    approvedDataAccess: [], epoch: crypto.randomUUID(),
    packageHash: sha(manifest), manifestHash: sha(manifest), entryHash: sha(entry),
    approvedProviders: ['tool.run@1'], approvedCalls: calls, settings: {},
  }));
}

test('features.control@1 is the only 4-level contract and exposes strict runtime/protected metadata', async () => {
  assert.equal(registry.calls[CONTROL_KEY].enabled, true);
  assert.equal(registry.calls[CONTROL_KEY].requiresConsent, true);
  assert.ok(registry.levels['4'].calls.includes(CONTROL_KEY));
  // installed() 只限制枚举，按 ID 授权的插件可以超过该数量；来源不能截断。
  for (const schema of [
    registry.schemas['features.read.output@1'].properties.features.items,
    registry.schemas['features.control.output@1'],
  ]) assert.equal(schema.properties.disabledBy.maxItems, undefined);

  const config = baseConfig();
  const { host, approve } = fixture(config);
  const listed = features.list(config);
  const byKey = new Map(listed.map(item => [item.key, item]));

  for (const key of ['stickers', 'pat', 'envContext', 'memorySnapshot', 'relations',
    'careGroups', 'careOthers', 'momentsPublish', 'proactiveCare']) {
    assert.equal(byKey.get(key).controllable, true, key);
    assert.equal(byKey.get(key).effect, 'runtime', key);
  }
  for (const key of ['groupAddressGuard', 'wechatAccountGuard', 'careOnlyMaster', 'plugins']) {
    assert.equal(byKey.get(key).controllable, false, key);
    assert.equal(byKey.get(key).effect, 'protected', key);
  }
  assert.equal(byKey.get('memoryV2').effect, 'restart');
  assert.equal(byKey.get('mediaCleanup').effect, 'startup');

  const alpha = plugin('alpha');
  approve(alpha);
  const read = await host.call('features.read@1', {}, alpha);
  await assert.rejects(host.call('features.read@1', { extra: true }, alpha),
    { code: 'invalid_host_capability_input' });
  const group = read.features.find(item => item.key === 'careGroups');
  assert.equal(group.baseValue, true);
  assert.equal(group.value, true);
  assert.deepEqual(group.disabledBy, []);
});

test('disable stacks by plugin, release only removes the caller, and care stops using groups', async () => {
  const config = baseConfig();
  const { host, approve, revoke } = fixture(config);
  const alpha = plugin('alpha');
  const beta = plugin('beta');
  approve(alpha);
  approve(beta);

  const before = care.careDecide(config, { contacts: contacts(), now: Date.parse('2026-01-01T10:00:00+08:00') });
  assert.equal(before.due, true);
  assert.equal(before.target.wxid, 'fixture@chatroom');

  await host.call(CONTROL_KEY, { action: 'disable', key: 'careGroups' }, alpha);
  await host.call(CONTROL_KEY, { action: 'disable', key: 'careGroups' }, beta);

  const disabled = care.careDecide(config, { contacts: contacts(), now: Date.parse('2026-01-01T10:00:00+08:00') });
  assert.equal(disabled.due, false);
  assert.equal(disabled.reason, 'whitelist_filtered');
  assert.equal(disabled.allowGroups, false);

  await host.call(CONTROL_KEY, { action: 'release', key: 'careGroups' }, alpha);
  assert.equal(features.isOn(config, 'careGroups'), false, 'beta still owns its disable');
  let state = features.list(config).find(item => item.key === 'careGroups');
  assert.deepEqual(state.disabledBy, ['beta']);

  await host.call(CONTROL_KEY, { action: 'release', key: 'careGroups' }, beta);
  assert.equal(features.isOn(config, 'careGroups'), true);
  state = features.list(config).find(item => item.key === 'careGroups');
  assert.deepEqual(state.disabledBy, []);
  revoke(alpha);
  revoke(beta);
});

test('one plugin cannot release another plugin override, and settings revision invalidates the old owner', async () => {
  const config = baseConfig();
  const { host, approve, revoke } = fixture(config);
  const alpha = plugin('alpha', 'rev-1');
  const stale = plugin('alpha', 'rev-2');
  const beta = plugin('beta');
  approve(alpha);
  approve(beta);

  await host.call(CONTROL_KEY, { action: 'disable', key: 'careOthers' }, alpha);
  await host.call(CONTROL_KEY, { action: 'release', key: 'careOthers' }, beta);
  assert.deepEqual(features.list(config).find(item => item.key === 'careOthers').disabledBy, ['alpha']);

  revoke(alpha);
  approve(stale);
  assert.equal(features.isOn(config, 'careOthers'), true, 'changed grant revision drops the old override');
  assert.deepEqual(features.list(config).find(item => item.key === 'careOthers').disabledBy, []);

  revoke(stale);
  revoke(beta);
});

test('plugins cannot enable user-off features or target protected/restart-only switches', async () => {
  const config = baseConfig();
  config.care.allowGroups = false;
  const { host, approve } = fixture(config);
  const alpha = plugin('alpha');
  approve(alpha);

  await host.call(CONTROL_KEY, { action: 'disable', key: 'careGroups' }, alpha);
  await host.call(CONTROL_KEY, { action: 'release', key: 'careGroups' }, alpha);
  assert.equal(features.isOn(config, 'careGroups'), false);
  await assert.rejects(host.call(CONTROL_KEY, { action: 'enable', key: 'careGroups' }, alpha),
    { code: 'invalid_host_capability_input' });
  for (const key of ['plugins', 'groupAddressGuard', 'wechatAccountGuard', 'careOnlyMaster', 'memoryV2', 'mediaCleanup']) {
    await assert.rejects(host.call(CONTROL_KEY, { action: 'disable', key }, alpha),
      { code: 'invalid_host_capability_input' }, key);
  }
});

test('basic config changes while disabled survive release, and overrides do not survive a new runtime config', async () => {
  const config = baseConfig();
  const { host, approve } = fixture(config);
  const alpha = plugin('alpha');
  approve(alpha);

  await host.call(CONTROL_KEY, { action: 'disable', key: 'careGroups' }, alpha);
  config.care.allowGroups = false;
  assert.equal(features.isOn(config, 'careGroups'), false);
  await host.call(CONTROL_KEY, { action: 'release', key: 'careGroups' }, alpha);
  assert.equal(features.isOn(config, 'careGroups'), false, 'release must not restore the old user value');

  config.care.allowGroups = true;
  assert.equal(features.isOn(config, 'careGroups'), true);
  await host.call(CONTROL_KEY, { action: 'disable', key: 'careGroups' }, alpha);
  assert.equal(features.isOn(config, 'careGroups'), false);

  const restarted = baseConfig();
  assert.equal(features.isOn(restarted, 'careGroups'), true, 'temporary overrides are process/config-local');
  assert.deepEqual(features.list(restarted).find(item => item.key === 'careGroups').disabledBy, []);
});

test('global plugin switch off or runtime close releases all temporary feature overrides', async () => {
  const config = baseConfig();
  const { runtime, host, approve } = fixture(config);
  const alpha = plugin('alpha');
  approve(alpha);

  await host.call(CONTROL_KEY, { action: 'disable', key: 'relations' }, alpha);
  assert.equal(features.isOn(config, 'relations'), false);
  runtime.plugins.enabled = () => false;
  assert.equal(features.isOn(config, 'relations'), true);
  assert.deepEqual(features.list(config).find(item => item.key === 'relations').disabledBy, []);

  runtime.plugins.enabled = () => true;
  await host.call(CONTROL_KEY, { action: 'disable', key: 'relations' }, alpha);
  assert.equal(features.isOn(config, 'relations'), false);
  runtime.plugins.closed = true;
  assert.equal(features.isOn(config, 'relations'), true);
  assert.deepEqual(features.list(config).find(item => item.key === 'relations').disabledBy, []);
});

test('real feature gates honor temporary disables, not only features.read output', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-feature-control-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const config = baseConfig(dataDir);
  const { host, approve } = fixture(config);
  const alpha = plugin('alpha');
  approve(alpha);

  const publisher = new MomentsPublisher({ config });
  await host.call(CONTROL_KEY, { action: 'disable', key: 'momentsPublish' }, alpha);
  assert.equal(publisher.settings().featureEnabled, false);
  assert.equal(publisher.queueTest('fixture-account', false), 'feature_disabled');
  await host.call(CONTROL_KEY, { action: 'release', key: 'momentsPublish' }, alpha);
  assert.equal(publisher.settings().featureEnabled, true);

  await host.call(CONTROL_KEY, { action: 'disable', key: 'proactiveCare' }, alpha);
  const due = care.careDue(config, { now: Date.parse('2026-01-01T10:00:00+08:00') });
  assert.equal(due.due, false);
  assert.equal(due.reason, 'disabled');
});

test('a real 4-level plugin host.call disable affects care execution and release restores it', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-feature-plugin-'));
  const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  config.features.plugins = true;
  config.wechat.whitelistOnly = true;
  config.wechat.whitelist = ['fixture@chatroom'];
  config.care.enabled = true;
  config.care.onlyMaster = false;
  config.care.allowGroups = true;
  config.care.windows = ['00:00-24:00'];
  config.care.everyMinutes = 1;
  config.care.whitelist = ['fixture@chatroom'];
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));

  const calls = [CONTROL_KEY, 'care.decide@1'];
  installPlugin(root, 'feature-control', `exports.providers = { 'tool.run@1': async (input, { host }) => {
    await host.call('features.control@1', { action: 'disable', key: 'careGroups' });
    const disabled = await host.call('care.decide@1', {});
    await host.call('features.control@1', { action: 'release', key: 'careGroups' });
    const restored = await host.call('care.decide@1', {});
    return { disabled: disabled.due, disabledReason: disabled.reason,
      restored: restored.due, target: restored.target && restored.target.kind };
  } };`, calls);

  const server = await startServer({ root, port: 0, host: '127.0.0.1',
    env: { WHALE_LOG_FILE: '', WHALE_LOG_LEVEL: 'silent' } });
  t.after(async () => {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const response = await fetch(server.url + '/api/plugins/run', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'feature-control', capability: 'tool.run@1', input: {} }),
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.deepEqual(body.result, {
    disabled: false,
    disabledReason: 'whitelist_filtered',
    restored: true,
    target: 'group',
  });
});


test('17 individually authorized plugins retain every disable source beyond installed enumeration', async t => {
  const { UnifiedPluginRuntime } = require('../src/services/unifiedPluginRuntime');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-feature-many-'));
  const config = baseConfig(path.join(root, 'data'));
  const plugins = new UnifiedPluginRuntime({ dataDir: config.paths.dataDir });
  t.after(() => { plugins.closed = true; });
  const host = new PluginHost({ config, plugins });
  const owners = [];
  for (let i = 0; i < 17; i++) {
    const id = 'control-' + String(i).padStart(2, '0');
    installPlugin(root, id, 'exports.providers = {};', CALLS);
    const owner = plugins.read(id);
    assert.ok(owner, id);
    owners.push(owner);
  }
  assert.equal(plugins.installed().length, registry.limits.maxInstalledPlugins);
  assert.ok(plugins.isApproved(owners[16]));
  for (const owner of owners) {
    const result = await host.call(CONTROL_KEY, { action: 'disable', key: 'careGroups' }, owner);
    assert.equal(result.disabledBy.length, owners.indexOf(owner) + 1);
  }
  const ids = owners.map(owner => owner.id).sort();
  const read = await host.call('features.read@1', {}, owners[16]);
  assert.deepEqual(read.features.find(item => item.key === 'careGroups').disabledBy, ids);
  const options = { contacts: contacts(), now: Date.parse('2026-01-01T10:00:00+08:00') };
  assert.equal(care.careDecide(config, options).due, false);
  const released = await host.call(CONTROL_KEY, { action: 'release', key: 'careGroups' }, owners[0]);
  assert.deepEqual(released.disabledBy, ids.slice(1));
  assert.equal(care.careDecide(config, options).due, false);
  for (const owner of owners.slice(1)) {
    await host.call(CONTROL_KEY, { action: 'release', key: 'careGroups' }, owner);
  }
  assert.equal(care.careDecide(config, options).due, true);
  assert.equal(config.care.allowGroups, true);
});
