'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { UnifiedCapabilityDispatcher } = require('../src/services/unifiedCapabilityDispatcher');
const { validateManifest } = require('../src/services/pluginProtocol');
const input = { message: { platform: 'web', chatType: 'private', chatId: 'c', senderId: 's', text: 'hello' }, system: '', turns: [] };
function fixture(rows, handlers, builtin) {
  const calls = [];
  const plugins = { installed: () => rows, invoke: async (p, name, value, options) => {
    calls.push(p.id); const out = await handlers[p.id](value); options.validateOutput(out); return out;
  } };
  const dispatcher = new UnifiedCapabilityDispatcher({ plugins });
  dispatcher.define('chat.generate@1', { builtin });
  return { dispatcher, calls };
}
const route = (id, priority = 0) => ({ id, provides: { 'chat.generate@1': { mode: 'route', scope: 'all', priority } } });
test('route priority is deterministic; pass continues; first claim stops later providers', async () => {
  const f = fixture([route('general', 0), route('notes', 200), route('review', 150)], {
    notes: () => ({ action: 'pass' }), review: () => ({ text: 'review' }), general: () => assert.fail('already claimed'),
  }, () => assert.fail('already claimed'));
  assert.deepEqual(await f.dispatcher.invoke('chat.generate@1', input), { text: 'review' });
  assert.deepEqual(f.calls, ['notes', 'review']);
});
test('all routes pass to the per-call builtin once with unchanged authorized input', async () => {
  let count = 0; const f = fixture([route('one'), route('two')], { one: () => ({ action: 'pass' }), two: () => ({ action: 'pass' }) }, () => assert.fail('override required'));
  assert.deepEqual(await f.dispatcher.invoke('chat.generate@1', input, { builtin: value => { count++; assert.deepEqual(value, input); return { text: 'native' }; } }), { text: 'native' });
  assert.equal(count, 1);
});
test('empty text is an explicit handled result; exceptions do not start a second billable generation', async () => {
  const f = fixture([route('one')], { one: () => ({ text: '' }) }, () => assert.fail('not a pass'));
  assert.deepEqual(await f.dispatcher.invoke('chat.generate@1', input), { text: '' });
  const g = fixture([route('one')], { one: () => { throw Object.assign(Error('upstream'), { code: 'upstream' }); } }, () => assert.fail('no blind retry'));
  await assert.rejects(g.dispatcher.invoke('chat.generate@1', input), { code: 'upstream' });
});
test('malformed pass cannot carry an unvalidated text or bypass cancellation', async () => {
  const f = fixture([route('one')], { one: () => ({ action: 'pass', text: 'hidden' }) }, () => assert.fail('invalid pass'));
  await assert.rejects(f.dispatcher.invoke('chat.generate@1', input), { code: 'invalid_capability_output' });
  const controller = new AbortController();
  const g = fixture([route('one')], { one: () => { controller.abort(); return { action: 'pass' }; } }, () => assert.fail('cancelled'));
  await assert.rejects(g.dispatcher.invoke('chat.generate@1', input, { signal: controller.signal }), { code: 'capability_aborted' });
});


test('builtin cannot leak a route-pass marker as the final generation output',async()=>{
 let count=0; const {dispatcher}=fixture([],{},async()=>{count++;return {action:'pass'};});
 await assert.rejects(dispatcher.invoke('chat.generate@1',input),{code:'invalid_capability_output'});
 assert.equal(count,1);
});
