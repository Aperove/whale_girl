'use strict';

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { listAgentPluginTools } = require('../src/services/agentPluginTools');
const { validateManifest, registry } = require('../src/services/pluginProtocol');
const { UnifiedPluginRuntime } = require('../src/services/unifiedPluginRuntime');
const { UnifiedCapabilityDispatcher } = require('../src/services/unifiedCapabilityDispatcher');
const { createFakeHost } = require('./fixtures/fake-host');
const example = require('./fixtures/plugin-agent-tool/plugin.json');
const { buildPlugin, wasm, constant, writeText } = require('./fixtures/plugin-agent-tool/build');

const agent = 'agent.tool@1';
const manual = 'tool.run@1';
const manualProvides = { [manual]: { mode: 'tool', scope: 'manual' } };
const units = example.agentTools.units;
const nodeAgent = (id, extra = {}) => ({
  ...example,
  id,
  level: 4,
  runtime: 'node-full',
  entry: 'plugin.js',
  settingsSchema: {
    type: 'object',
    properties: {
      allowAgentQueries: { type: 'boolean' },
      apiKey: { type: 'string', maxLength: 256 },
    },
    additionalProperties: false,
  },
  ...extra,
});
const hash = data => createHash('sha256').update(data).digest('hex');
const raw = data => Buffer.from(JSON.stringify(data));
const textWasm = text => wasm([...writeText(text), ...constant(0)]);
const spin = () => wasm([0x03, 0x40, 0x0c, 0x00, 0x0b, ...constant(0)]); // loop { br 0 }

function setup(t, ids = [example.id], fakeOptions = {}) {
  const tmp = fs.realpathSync(os.tmpdir());
  const dataDir = fs.mkdtempSync(path.join(tmp, 'whale-agent-plugins-'));
  const fake = createFakeHost(fakeOptions);
  let enabled = true;
  const runtime = new UnifiedPluginRuntime({ dataDir, enabled: () => enabled, hostCall: fake.host.call });
  const bot = { config: { agentTools: { enabled: true, plugins: ids } }, pluginRuntime: runtime };
  t.after(async () => {
    await runtime.stop();
    assert.equal(path.dirname(fs.realpathSync(dataDir)), tmp);
    assert.match(path.basename(dataDir), /^whale-agent-plugins-/);
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (!fakeOptions.authorized?.length) assert.deepEqual(fake.calls, []);
  });
  const install = ({ manifest = example, source = buildPlugin(), grant = {}, manifestBytes = raw(manifest) } = {}) => {
    const root = path.join(dataDir, 'plugins', manifest.id);
    const pluginData = path.join(root, 'data');
    fs.mkdirSync(pluginData, { recursive: true });
    fs.writeFileSync(path.join(root, manifest.entry), source);
    fs.writeFileSync(path.join(root, 'plugin.json'), manifestBytes);
    const grantFile = path.join(root, 'grant.json');
    const reviseGrant = fields => fs.writeFileSync(grantFile, raw({ ...JSON.parse(fs.readFileSync(grantFile)), ...fields }));
    const full = manifest.level === 4;
    fs.writeFileSync(grantFile, raw({
      epoch: randomUUID(), packageHash: createHash('sha256').update(manifestBytes).update(source).digest('hex'),
      manifestHash: hash(manifestBytes), entryHash: hash(source), enabled: true, level: manifest.level,
      fullAccess: full, nodeFullConfirmed: full, chatConfirmed: false,
      approvedProviders: Object.keys(manifest.provides), approvedCalls: [], approvedDataAccess: [],
      settings: { withheld: 'synthetic setting' }, ...grant,
    }));
    return { root, pluginData, reviseGrant };
  };
  return { runtime, bot, install, fake, disable: () => { enabled = false; } };
}

test('author example runs through the real restricted worker with only validated args', async t => {
  const { runtime, bot, install } = setup(t);
  const source = buildPlugin();
  assert.deepEqual(validateManifest(raw(example), { appVersion: '4.3.0', entryBytes: source }), example);
  const { pluginData } = install({ source });
  const [tool] = listAgentPluginTools(bot);
  assert.equal(runtime.active, 0, 'discovery must not start a worker');
  assert.deepEqual(Object.keys(tool), ['name', 'description', 'parameters', 'execute']);
  assert.equal(tool.name, 'plugin_unit-facts_units');
  assert.equal(tool.description, units.description);
  assert.deepEqual(tool.parameters, units.parameters);
  const originalSchema = structuredClone(tool.parameters);
  tool.parameters.required.length = 0;
  assert.deepEqual(listAgentPluginTools(bot)[0].parameters, originalSchema);
  await assert.rejects(tool.execute({}), { code: 'invalid_agent_tool_input' });
  assert.equal(await tool.execute({ metric: true }), '100 cm = 1 m');
  assert.equal(await tool.execute({ metric: false }), '12 in = 1 ft');
  assert.deepEqual(fs.readdirSync(pluginData), []);
  assert.equal(runtime.states.size, 0);
});

test('no implicit opt-in from legacy/manual tools or node-full; manual dispatcher still works', async t => {
  const { runtime, bot, install } = setup(t, [example.id, 'manual-only', 'node', 'node-claim']);
  install();
  install({ manifest: { ...example, id: 'manual-only', provides: manualProvides, agentTools: undefined }, source: textWasm('manual text') });
  const node = nodeAgent('node', { provides: manualProvides, agentTools: undefined });
  install({ manifest: { ...node, provides: manualProvides, agentTools: undefined }, source: 'throw Error("must not run")' });
  install({
    manifest: nodeAgent('node-claim', { provides: manualProvides, agentTools: undefined }),
    source: 'throw Error("must not run")',
    grant: { settings: { allowAgentQueries: false } },
  });
  assert.deepEqual(listAgentPluginTools(bot).map(tool => tool.name), ['plugin_unit-facts_units']);
  assert.ok(runtime.read('node-claim'), 'Node tool is valid but not opted in');
  const dispatcher = new UnifiedCapabilityDispatcher({ plugins: runtime });
  dispatcher.define(manual, { builtin: async () => null });
  assert.equal(await dispatcher.runTool('manual-only', 'example'), 'manual text');
  await assert.rejects(dispatcher.runTool(example.id, { metric: true }), { code: 'plugin_not_enabled' });
  await assert.rejects(dispatcher.invoke(agent, {}), { code: 'unknown_capability' });
  await assert.rejects(runtime.invoke(runtime.read(example.id), agent, { tool: 'units', args: { metric: true } }),
    { code: 'agent_plugin_not_consented' });
});

test('invalid author declarations are rejected at package validation and installed runtime read', t => {
  const { runtime, install } = setup(t);
  const badParameters = overrides => ({ ...units, parameters: { ...units.parameters, ...overrides } });
  const variants = [
    { agentTools: undefined }, { agentTools: {} }, { provides: manualProvides },
    { provides: { [agent]: { mode: 'tool', scope: 'manual' } } }, { calls: ['status.read@1'] },
    { dataAccess: ['chat.history'] }, { dataAccess: [] }, { compat: 'api3' }, { level: 1 }, { level: 3 },
    { agentTools: { 'bad-key': units } }, { agentTools: { units: { ...units, description: 'x'.repeat(481) } } },
    { agentTools: { units: badParameters({ additionalProperties: true }) } },
    { agentTools: { units: badParameters({ required: ['notDeclared'] }) } },
    { agentTools: { units: badParameters({ properties: { metric: { $ref: '#/something', type: 'boolean' } } }) } },
    { agentTools: { units: badParameters({ properties: { metric: { type: 'string' } } }) } },
    { agentTools: { units: badParameters({ properties: { metric: { type: 'boolean', enum: ['true'] } } }) } },
    { agentTools: { ...example.agentTools, aaa: units, bbb: units, ccc: units, ddd: units } },
  ];
  for (const [index, overrides] of variants.entries()) {
    const manifest = { ...example, ...overrides, id: `invalid-${index}` };
    assert.throws(() => validateManifest(raw(manifest), { appVersion: '4.3.0' }), { code: 'invalid_plugin_manifest' });
    install({ manifest });
    assert.equal(runtime.read(manifest.id), null, `variant ${index}`);
  }
  const manifestBytes = Buffer.from(JSON.stringify(example).replace('"agentTools":', '"agentTools":{},"agentTools":'));
  assert.throws(() => validateManifest(manifestBytes), { code: 'invalid_plugin_manifest' });
  install({ manifestBytes });
  assert.equal(runtime.read(example.id), null);
});

test('explicit consent, feature enablement, provider approval and unchanged grant are all required', async t => {
  const { bot, install, disable } = setup(t, []);
  const { reviseGrant } = install();
  assert.deepEqual(listAgentPluginTools(bot), []);
  bot.config.agentTools.plugins = example.id;
  assert.deepEqual(listAgentPluginTools(bot), []);
  bot.config.agentTools.plugins = ['other'];
  assert.deepEqual(listAgentPluginTools(bot), []);
  bot.config.agentTools.plugins = [example.id];
  const [tool] = listAgentPluginTools(bot);
  bot.config.agentTools.enabled = false;
  assert.deepEqual(listAgentPluginTools(bot), []);
  await assert.rejects(tool.execute({ metric: true }), { code: 'agent_plugin_not_consented' });
  bot.config.agentTools.enabled = true;
  bot.config.agentTools.plugins = [];
  await assert.rejects(tool.execute({ metric: true }), { code: 'agent_plugin_not_consented' });
  bot.config.agentTools.plugins = [example.id];
  reviseGrant({ approvedProviders: [] });
  assert.deepEqual(listAgentPluginTools(bot), []);
  await assert.rejects(tool.execute({ metric: true }), { code: 'grant_revoked' });
  reviseGrant({ approvedProviders: [agent], settings: { revised: true } });
  assert.equal(listAgentPluginTools(bot).length, 1);
  await assert.rejects(tool.execute({ metric: true }), { code: 'grant_revoked' });
  const [current] = listAgentPluginTools(bot);
  install(); // Reinstall even the same bytes with a new approval epoch.
  await assert.rejects(current.execute({ metric: true }), { code: 'grant_revoked' });
  const [reinstalled] = listAgentPluginTools(bot);
  disable();
  assert.deepEqual(listAgentPluginTools(bot), []);
  await assert.rejects(reinstalled.execute({ metric: true }), { code: 'grant_revoked' });
});

test('bounded names/catalog, strict arguments and strictly shaped worker output', async t => {
  const ids = ['a'.repeat(48), 'b', 'c', 'd', 'e'];
  const { bot, install } = setup(t, ids);
  const parameters = { type: 'object', additionalProperties: false,
    properties: Object.fromEntries([...'abcdefgh'].map(key => [key, { type: 'string', maxLength: 512 }])) };
  const agentTools = { abcdefgh: units, bytes: { ...units, parameters }, extra: units, wrong: units };
  for (const id of ids) install({ manifest: { ...example, id, agentTools }, source: textWasm('{"text":"ok","state":{}}') });
  const listed = listAgentPluginTools(bot);
  assert.equal(listed.length, registry.agentTools.maxListed);
  assert.equal(new Set(listed.map(tool => tool.name)).size, listed.length);
  assert.equal(listed[0].name, `plugin_${ids[0]}_abcdefgh`);
  assert.equal(listed[0].name.length, 64);
  for (const args of [null, [], { metric: 'true' }, { metric: true, history: [] }, { metric: true, extra: undefined }]) {
    await assert.rejects(listed[0].execute(args), { code: 'invalid_agent_tool_input' });
  }
  const large = Object.fromEntries([...'abcdefgh'].map(key => [key, '\u{1f642}'.repeat(512)]));
  await assert.rejects(listed[1].execute(large), { code: 'agent_tool_input_limit' });
  await assert.rejects(listed[0].execute({ metric: true }), { code: 'invalid_agent_tool_output' });
});

test('restricted worker rejects host imports and caps output before IPC', async t => {
  const { bot, install } = setup(t, ['forbidden', 'oversized']);
  install({ manifest: { ...example, id: 'forbidden' },
    source: wasm([...constant(0)], { outputModule: 'wasi_snapshot_preview1', outputName: 'fd_write' }) });
  install({ manifest: { ...example, id: 'oversized' },
    source: textWasm(JSON.stringify({ text: 'a'.repeat(registry.agentTools.maxOutputBytes) })) });
  const tools = listAgentPluginTools(bot);
  assert.equal(tools.length, 2);
  for (const tool of tools) await assert.rejects(tool.execute({ metric: true }), { code: 'plugin_error' });
});

test('running and queued jobs respect abort, timeout and live consent revocation', { timeout: 10000 }, async t => {
  const { bot, runtime, install } = setup(t);
  install({ source: spin(), manifest: { ...example, executionTimeoutMs: 2000 } });
  let started;
  const running = new Promise(resolve => { started = resolve; });
  const send = runtime.send.bind(runtime);
  t.mock.method(runtime, 'send', (job, message) => {
    send(job, message);
    if (message.type === 'invoke') started();
  });
  const [tool] = listAgentPluginTools(bot);
  const cancel = new AbortController();
  const call = tool.execute({ metric: true }, { signal: cancel.signal });
  await Promise.race([running, call]);
  const queued = tool.execute({ metric: true });
  assert.equal(runtime.waiting.size, 1);
  bot.config.agentTools.plugins = [];
  cancel.abort();
  await Promise.all([
    assert.rejects(call, { code: 'capability_aborted' }),
    assert.rejects(queued, { code: 'agent_plugin_not_consented' }),
  ]);
  await assert.rejects(tool.execute({ metric: true }, { signal: cancel.signal }), { code: 'capability_aborted' });

  bot.config.agentTools.plugins = [example.id];
  install({ source: spin(), manifest: { ...example, executionTimeoutMs: 300 } });
  await assert.rejects(listAgentPluginTools(bot)[0].execute({ metric: true }), { code: 'capability_timeout' });
});

test('a completed result is discarded if consent changes after worker dispatch', async t => {
  const { runtime, bot, install } = setup(t);
  install();
  const receive = runtime.receive.bind(runtime);
  t.mock.method(runtime, 'receive', (job, message) => {
    if (message.type === 'complete' && message.ok) bot.config.agentTools.plugins = [];
    receive(job, message);
  });
  await assert.rejects(listAgentPluginTools(bot)[0].execute({ metric: true }), { code: 'agent_plugin_not_consented' });
});

test('Node agent receives only args and its settings, with explicit per-plugin and network consent', async t => {
  const { runtime, bot, install } = setup(t, []);
  const manifest = nodeAgent('network-facts');
  const source = `exports.providers = {'agent.tool@1': (input, ctx) => {
    if (Object.keys(input).sort().join(',') !== 'args,tool') throw Error('unexpected input');
    if (ctx.settings.apiKey !== 'synthetic-secret') throw Error('settings missing');
    return {text: input.args.metric ? 'one metre' : 'one foot'};
  }};`;
  const { reviseGrant } = install({ manifest, source });
  assert.deepEqual(validateManifest(raw(manifest), { appVersion: '4.3.0' }), manifest);
  bot.config.agentTools.webSearch = true;
  assert.deepEqual(listAgentPluginTools(bot), [], 'Node tools default off');
  reviseGrant({ settings: { allowAgentQueries: true, apiKey: 'synthetic-secret' } });
  const [tool] = listAgentPluginTools(bot);
  assert.ok(tool);
  assert.doesNotMatch(JSON.stringify(tool), /synthetic-secret|allowAgentQueries/);
  assert.equal(await tool.execute({ metric: true }), 'one metre');
  bot.config.agentTools.webSearch = false;
  assert.deepEqual(listAgentPluginTools(bot), []);
  await assert.rejects(tool.execute({ metric: true }), { code: 'agent_plugin_not_consented' });
  bot.config.agentTools.webSearch = true;
  bot.config.websearch = { enabled: false };
  assert.deepEqual(listAgentPluginTools(bot), []);
  bot.config.websearch.enabled = true;
  reviseGrant({ settings: { allowAgentQueries: false } });
  assert.deepEqual(listAgentPluginTools(bot), []);
  await assert.rejects(runtime.invoke(runtime.read(manifest.id), agent, { tool: 'units', args: { metric: true } },
    { agentConsent: () => true }), { code: 'agent_plugin_not_consented' });
});

test('Node agent may use independently approved host calls and data access stays out of tool input', async t => {
  const { runtime, bot, install, fake } = setup(t, [], { authorized: ['status.read@1'] });
  const manifest = {
    ...example,
    id: 'network-with-host-call',
    level: 4,
    runtime: 'node-full',
    entry: 'plugin.js',
    provides: {
      [agent]: { mode: 'tool', scope: 'agent' },
      'chat.prompt@1': { mode: 'enhance', scope: 'all' },
    },
    calls: ['status.read@1'],
    dataAccess: ['model.prompt'],
    settingsSchema: {
      type: 'object',
      properties: {
        allowAgentQueries: { type: 'boolean' },
        apiKey: { type: 'string', maxLength: 256 },
      },
      additionalProperties: false,
    },
  };
  const source = `exports.providers = {
    'agent.tool@1': async (input, ctx) => {
      if (Object.keys(input).sort().join(',') !== 'args,tool') throw Error('agent received chat data');
      const status = await ctx.host.call('status.read@1', {});
      return { text: status.status };
    },
    'chat.prompt@1': input => ({ system: input.system })
  };`;
  assert.deepEqual(validateManifest(raw(manifest), { appVersion: '4.3.0' }), manifest);
  install({
    manifest,
    source,
    grant: {
      approvedCalls: ['status.read@1'],
      approvedDataAccess: ['model.prompt'],
      settings: { allowAgentQueries: true },
    },
  });
  bot.config.agentTools.webSearch = true;
  const [tool] = listAgentPluginTools(bot);
  assert.ok(tool);
  assert.equal(await tool.execute({ metric: true }), 'queued');
  assert.deepEqual(fake.accepted().map(call => call.name), ['status.read@1']);
  assert.equal(runtime.states.size, 0);
});

for (const change of ['network', 'settings', 'grant']) test('Node in-flight result is discarded after ' + change + ' revocation', async t => {
  const { runtime, bot, install } = setup(t, []);
  const manifest = nodeAgent('slow-network');
  const { reviseGrant } = install({ manifest,
    source: "exports.providers = {'agent.tool@1': async () => { await new Promise(r => setTimeout(r, 500)); return {text:'late result'}; }};",
    grant: { settings: { allowAgentQueries: true } } });
  bot.config.agentTools.webSearch = true;
  const [tool] = listAgentPluginTools(bot);
  const pending = assert.rejects(tool.execute({ metric: true }), err => ['grant_revoked', 'agent_plugin_not_consented'].includes(err.code));
  await new Promise(resolve => setTimeout(resolve, 100));
  if (change === 'network') bot.config.agentTools.webSearch = false;
  if (change === 'settings') reviseGrant({ settings: { allowAgentQueries: false } });
  if (change === 'grant') reviseGrant({ enabled: false });
  await pending;
  assert.equal(runtime.states.size, 0);
});

test('Node query budget accommodates the eight-second API timeout without changing Wasm limits', async t => {
  const { runtime, bot, install } = setup(t, []);
  const manifest = nodeAgent('network-budget');
  install({ manifest, source: "exports.providers = {'agent.tool@1': async () => { await new Promise(r => setTimeout(r, 3100)); return {text:'within Node budget'}; }};",
    grant: { settings: { allowAgentQueries: true } } });
  bot.config.agentTools.webSearch = true;
  assert.equal(registry.agentTools.maxTimeoutMs, 3000);
  assert.equal(registry.agentTools.nodeMaxTimeoutMs, 10000);
  assert.equal(await listAgentPluginTools(bot)[0].execute({ metric: true }), 'within Node budget');
});
