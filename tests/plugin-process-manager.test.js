'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { PluginProcessManager, pluginEnvironment } = require('../src/services/pluginProcessManager');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-managed-process-'));
  const plugin = { id: 'test', packageHash: 'a'.repeat(64), epoch: 'epoch', authRevision: 'revision',
    calls: ['process.start@1', 'process.status@1', 'process.cancel@1'], pluginData: dir };
  let approved = true;
  const manager = new PluginProcessManager({ current: flow => approved && flow.id === plugin.id
    && flow.authRevision === plugin.authRevision ? plugin : null });
  t.after(() => manager.stop());
  const start = (script, extra = {}) => manager.start({ command: process.execPath, args: ['-e', script],
    requestKey: 'fixture', timeoutMs: 2000, ...extra }, plugin);
  return { manager, plugin, dir, start, revoke: () => { approved = false; manager.reconcile(); } };
}
async function until(fn) {
  for (let i = 0; i < 100; i++) { if (fn()) return; await delay(30); }
  assert.ok(fn(), 'bounded wait expired');
}
test('host owns the child after invocation; idempotency prevents duplicate launches', async t => {
  const f = fixture(t);
  const script = "setTimeout(()=>require('node:fs').writeFileSync('completed','yes'),200)";
  const first = await f.start(script);
  assert.equal(first.status, 'running');
  const duplicate = await f.start(script);
  assert.equal(duplicate.taskId, first.taskId);
  await until(() => f.manager.status(first, f.plugin).status === 'completed');
  assert.equal(fs.readFileSync(path.join(f.dir, 'completed'), 'utf8'), 'yes');
  assert.equal((await f.start(script)).status, 'completed');
  await assert.rejects(f.start('console.log(1)'), { code: 'plugin_process_key_conflict' });
});
test('revocation kills the owned process tree and does not complete later', async t => {
  const f = fixture(t);
  const task = await f.start("setTimeout(()=>require('node:fs').writeFileSync('forbidden','yes'),1500)");
  f.revoke();
  await until(() => f.manager.status(task, f.plugin).status === 'cancelled');
  assert.equal(f.manager.status(task, f.plugin).reason, 'grant_revoked');
  assert.equal(fs.existsSync(path.join(f.dir, 'forbidden')), false);
  await assert.rejects(f.start(''), { code: 'grant_revoked' });
});
test('ownership, concurrent quota, cancellation, timeout and shutdown are enforced', async t => {
  const f = fixture(t);
  const task = await f.start('setTimeout(()=>{},10000)');
  assert.throws(() => f.manager.status(task, { ...f.plugin, id: 'other' }), { code: 'plugin_process_forbidden' });
  const second = await f.start('setTimeout(()=>{},10000)', { requestKey: 'second' });
  await assert.rejects(f.start('', { requestKey: 'third' }), { code: 'plugin_process_limit' });
  assert.equal((await f.manager.cancel(task, f.plugin)).status, 'cancelled');
  const timed = await f.start('setTimeout(()=>{},10000)', { requestKey: 'timed', timeoutMs: 100 });
  await until(() => f.manager.status(timed, f.plugin).status === 'cancelled');
  assert.equal(f.manager.status(timed, f.plugin).reason, 'timeout');
  await f.manager.stop();
  assert.equal(f.manager.status(second, f.plugin).reason, 'host_stopped');
});
test('spawn failure is explicit; command never uses a shell; inherited environment excludes secrets', async t => {
  const f = fixture(t);
  await assert.rejects(f.manager.start({command:path.join(f.dir,'missing.exe'),args:[],requestKey:'missing'}, f.plugin), {code:'plugin_process_spawn_failed'});
  process.env.WHALE_PROCESS_TEST_SECRET = 'do-not-inherit';
  t.after(() => { delete process.env.WHALE_PROCESS_TEST_SECRET; });
  const env = pluginEnvironment();
  assert.equal(env.WHALE_PROCESS_TEST_SECRET, undefined);
  assert.equal(env.USERPROFILE, process.env.USERPROFILE);
  await assert.rejects(f.start('', { command: 'node' }), { code:'invalid_host_capability_input' });
  await assert.rejects(f.start('', { env: { KEY: 42 } }), { code:'invalid_host_capability_input' });
});
