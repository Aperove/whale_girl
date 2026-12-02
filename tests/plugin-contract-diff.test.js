'use strict';

// 契约闸门的判据：新增随便发，删除/改语义必须升次版本号并重写基线。
// 这里只测纯函数，不碰 git 和网络；基线文件本身由 release-check 在真实仓库上跑。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const contract = require('../scripts/contract-diff');

const registry = () => ({
  format: 'whale-plugin/1',
  manifest: {
    required: ['format', 'id', 'minAppVersion'],
    allowed: ['format', 'id', 'minAppVersion', 'maxAppVersion'],
    idPattern: '^[a-z][a-z0-9-]{0,47}$',
    maxIdLength: 48, maxNameLength: 80, maxAuthorLength: 80, maxDescriptionLength: 600,
    compat: { values: ['api3'], levels: [3], runtime: 'wasm-restricted', hooks: { 'chat.prompt@1': 'chat.prompt' } },
  },
  levels: {
    2: { runtime: 'wasm-restricted', entry: 'plugin.wasm', providers: ['tool.run@1'], calls: [], dataAccess: [], maxEntryBytes: 1024 },
  },
  providers: {
    'tool.run@1': { modes: ['tool'], scopes: ['manual'], dataAccess: [], intervalSeconds: { min: 10, max: 3600 },
      inputSchema: 'tool.run.input@1', outputSchema: 'tool.run.output@1', sideEffect: 'local-read',
      priority: { minimum: -1000, maximum: 1000 } },
  },
  calls: { 'message.send@1': { enabled: true } },
  settingsSchema: { allowedTypes: ['object', 'string'], supportedKeywords: ['type', 'properties'], formats: ['text'] },
  files: { manifest: 'plugin.json', entry: 'plugin.wasm', grant: 'grant.json' },
});

const clone = () => JSON.parse(JSON.stringify(registry()));
const diff = (mutate) => {
  const after = clone();
  mutate(after);
  return contract.diffSurface(contract.surface(registry()), contract.surface(after));
};

test('纯新增不算破坏：加 provider、call、关键字、等级能力', () => {
  assert.deepEqual(diff((r) => {
    r.providers['chat.reply@1'] = { modes: ['observe'], scopes: ['all'], dataAccess: [] };
    r.calls['message.sendImage@1'] = { enabled: true };
    r.manifest.allowed.push('agentTools');
    r.manifest.compat.hooks['chat.reply@1'] = 'chat.reply';
    r.settingsSchema.supportedKeywords.push('items');
    r.settingsSchema.formats.push('color');
    r.levels[4] = { runtime: 'node-full', entry: 'plugin.js', providers: [], calls: [], dataAccess: [], maxEntryBytes: 2048 };
  }), []);
});

test('删 provider、收窄 mode / scope 都拦下', () => {
  assert.ok(diff((r) => { delete r.providers['tool.run@1']; }).some((item) => item.name === 'tool.run@1'));
  assert.ok(diff((r) => { r.providers['tool.run@1'].modes = []; }).some((item) => item.name.endsWith('.modes')));
  assert.ok(diff((r) => { r.providers['tool.run@1'].scopes = ['all']; }).some((item) => item.name.endsWith('.scopes')));
});

test('定时范围抬高下限或取消范围算破坏', () => {
  assert.ok(diff((r) => { r.providers['tool.run@1'].intervalSeconds.min = 30; }).some((item) => item.name.endsWith('.min')));
  assert.ok(diff((r) => { delete r.providers['tool.run@1'].intervalSeconds; }).some((item) => item.name.endsWith('.intervalSeconds')));
});

test('清单规则、等级、call、schema、包内文件名的收紧都算破坏', () => {
  assert.ok(diff((r) => { r.manifest.allowed = ['format', 'id', 'minAppVersion']; }).some((item) => item.area === 'manifest'));
  assert.ok(diff((r) => { r.manifest.required.push('maxAppVersion'); }).some((item) => item.area === 'manifest'));
  assert.ok(diff((r) => { r.manifest.maxDescriptionLength = 200; }).some((item) => item.name === 'maxDescriptionLength'));
  assert.ok(diff((r) => { r.levels[2].runtime = 'node-full'; }).some((item) => item.name === '2.runtime'));
  assert.ok(diff((r) => { r.levels[2].maxEntryBytes = 512; }).some((item) => item.name === '2.maxEntryBytes'));
  assert.ok(diff((r) => { r.calls['message.send@1'].enabled = false; }).some((item) => item.area === 'calls'));
  assert.ok(diff((r) => { r.settingsSchema.formats = ['secret']; }).some((item) => item.name === 'formats'));
  assert.ok(diff((r) => { r.files.grant = 'grant-v2.json'; }).some((item) => item.name === 'grant'));
  assert.ok(diff((r) => { delete r.manifest.compat.hooks['chat.prompt@1']; }).some((item) => item.area === 'compat.hooks'));
});

test('信封、副作用和路由优先级的语义收紧也算破坏', () => {
  // 用拼装而不是直接写「provider@1.字段」字面量：那种写法会撞隐私扫描的邮箱规则。
  const named = (provider, field) => `${provider}.${field}`;
  assert.ok(diff((r) => { r.providers['tool.run@1'].inputSchema = 'tool.run.input@2'; })
    .some((item) => item.name === named('tool.run@1', 'inputSchema')));
  assert.ok(diff((r) => { delete r.providers['tool.run@1'].outputSchema; })
    .some((item) => item.name === named('tool.run@1', 'outputSchema')));
  assert.ok(diff((r) => { r.providers['tool.run@1'].sideEffect = 'network-read'; })
    .some((item) => item.name === named('tool.run@1', 'sideEffect')));
  assert.ok(diff((r) => { r.providers['tool.run@1'].priority.minimum = 0; })
    .some((item) => item.name === named('tool.run@1', 'priority.minimum')));
  assert.ok(diff((r) => { r.providers['tool.run@1'].priority.maximum = 10; })
    .some((item) => item.name === named('tool.run@1', 'priority.maximum')));
  // 新增这些字段本身不算破坏：老插件没声明也不受影响。
  assert.deepEqual(diff((r) => {
    r.providers['tool.run@1'].passSchema = 'provider.pass@1';
    r.providers['tool.run@1'].modes.push('route');
  }), []);
});

test('补丁版本里改契约直接失败，升了次版本号才允许重写基线', () => {
  const baseline = { baselineVersion: '4.3.0', registry: contract.surface(registry()) };
  const broken = clone();
  delete broken.providers['tool.run@1'];

  const patch = contract.evaluate({ registry: broken, baseline, version: '4.3.1' });
  assert.equal(patch.ok, false);
  assert.match(patch.detail, /补丁版本不能改契约/);

  const minor = contract.evaluate({ registry: broken, baseline, version: '4.4.0' });
  assert.equal(minor.ok, false);
  assert.match(minor.detail, /--write/);

  const clean = contract.evaluate({ registry: clone(), baseline, version: '4.3.1' });
  assert.equal(clean.ok, true);
});

test('只有前两段版本号决定契约代次', () => {
  assert.equal(contract.versionAdvanced('4.4.0', '4.3.9'), true);
  assert.equal(contract.versionAdvanced('4.3.10', '4.3.9'), false);
  assert.equal(contract.versionAdvanced('4.3.0.1', '4.3.0'), false);
  assert.equal(contract.versionAdvanced('5.0.0', '4.9.0'), true);
});

test('真实注册表与基线一致，闸门在当前树上为绿', () => {
  const root = path.resolve(__dirname, '..');
  const result = contract.check(root);
  assert.equal(result.ok, true, result.detail);
});
