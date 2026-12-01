'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runAgentLoop } = require('../src/pipeline/agentLoop');

const lookup = execute => ({
  name: 'lookup', description: 'Read one entry', execute,
  parameters: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 8 } },
    required: ['query'], additionalProperties: false },
});
const call = (id, name = 'lookup', args = '{"query":"a"}') => ({ id, type: 'function', function: { name, arguments: args } });
const batch = (...calls) => ({ finishReason: 'tool_calls', message: { role: 'assistant', content: 'not final',
  reasoning_content: 'same-turn-only', tool_calls: calls } });
const answer = (content = 'final') => ({ finishReason: 'stop', message: { role: 'assistant', content } });
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

function model(...replies) {
  const requests = [];
  const requestContext = { id: 'mock-turn' };
  return {
    requests, requestContext,
    supportsAgentTools: () => true,
    createRequestContext: () => requestContext,
    async completeAgent(input) {
      requests.push(input);
      assert.ok(replies.length, 'unexpected extra model step');
      return replies.shift();
    },
  };
}

test('only final text is returned; two calls in a batch run serially and use native result IDs', async () => {
  const first = deferred();
  const entered = deferred();
  const order = [];
  const turns = [{ role: 'user', content: 'read a and b' }];
  const calls = [call('first'), call('second', 'lookup', '{"query":"b"}')];
  const llm = model(batch(...calls), answer('<think>must not leak</think> final answer'));
  const tool = lookup(async ({ query }, { signal }) => {
    assert.equal(signal, llm.requests[0].signal);
    order.push(`start ${query}`);
    if (query === 'a') { entered.resolve(); await first.promise; }
    order.push(`end ${query}`);
    return { query };
  });
  const result = runAgentLoop({ llm, system: 'test system', turns, tools: [tool] });
  await entered.promise;
  assert.deepEqual(order, ['start a']);
  assert.equal(llm.requests.length, 1);
  first.resolve();
  assert.equal(await result, 'final answer');
  assert.deepEqual(order, ['start a', 'end a', 'start b', 'end b']);
  assert.deepEqual(llm.requests.map(r => r.toolChoice), ['auto', 'none']);
  for (const r of llm.requests) {
    assert.equal(r.requestContext, llm.requestContext);
    assert.equal(r.signal, llm.requests[0].signal);
    assert.equal(r.system, 'test system');
    assert.deepEqual(r.tools, [{ name: tool.name, description: tool.description, parameters: tool.parameters }]);
  }
  assert.deepEqual(llm.requests[0].continuation, []);
  assert.deepEqual(llm.requests[1].continuation, [batch(...calls).message,
    { role: 'tool', tool_call_id: 'first', content: '{"query":"a"}' },
    { role: 'tool', tool_call_id: 'second', content: '{"query":"b"}' },
  ]);
  assert.deepEqual(turns, [{ role: 'user', content: 'read a and b' }]);
});

test('allows two separate tool rounds but rejects a call after the budget is used', async () => {
  const executed = [];
  const llm = model(batch(call('1')), batch(call('2')), batch(call('3')));
  const tool = lookup(() => { executed.push(true); return 'result'; });
  await assert.rejects(runAgentLoop({ llm, tools: [tool] }), { code: 'agent_tool_limit' });
  assert.deepEqual(llm.requests.map(r => r.toolChoice), ['auto', 'auto', 'none']);
  assert.equal(executed.length, 2);
  assert.deepEqual(llm.requests[2].continuation.map(m => m.role), ['assistant', 'tool', 'assistant', 'tool']);
});

test('invalid batches fail closed before even the valid first entry can execute', async t => {
  const cases = [
    ['unknown name', batch(call('1'), call('2', 'unregistered')), 'agent_unknown_tool'],
    ['malformed JSON', batch(call('1'), call('2', 'lookup', '{')), 'agent_invalid_call'],
    ['array args', batch(call('1'), call('2', 'lookup', '[]')), 'agent_invalid_call'],
    ['missing required field', batch(call('1'), call('2', 'lookup', '{}')), 'agent_invalid_call'],
    ['wrong type', batch(call('1'), call('2', 'lookup', '{"query":123}')), 'agent_invalid_call'],
    ['undeclared field', batch(call('1'), call('2', 'lookup', '{"query":"a","extra":1}')), 'agent_invalid_call'],
    ['invalid length', batch(call('1'), call('2', 'lookup', '{"query":"123456789"}')), 'agent_invalid_call'],
    ['oversized args', batch(call('1'), call('2', 'lookup', ' '.repeat(8192) + '{"query":"a"}')), 'agent_invalid_call'],
    ['prototype JSON member', batch(call('1'), call('2', 'lookup', '{"query":"a","__proto__":{}}')), 'agent_invalid_call'],
    ['duplicate ID', batch(call('1'), call('1')), 'agent_invalid_call'],
    ['malformed tool ID', batch(call('1'), call(' ')), 'agent_invalid_call'],
    ['batch exceeds budget', batch(call('1'), call('2'), call('3')), 'agent_tool_limit'],
    ['truncated response', { ...batch(call('1')), finishReason: 'length' }, 'agent_invalid_response'],
    ['legacy native response', { ...answer(), message: { ...answer().message, server_tool_calls: [{ type: 'deepseek_web_search' }] } }, 'agent_invalid_response'],
    ['content filter', { ...batch(call('1')), finishReason: 'content_filter' }, 'refusal'],
  ];
  for (const [label, reply, code] of cases) await t.test(label, async () => {
    let executed = false;
    const llm = model(reply);
    await assert.rejects(runAgentLoop({ llm, tools: [lookup(() => { executed = true; })] }), err => {
      assert.equal(err.code, code);
      assert.doesNotMatch(err.message, /not final|same-turn-only|\binvalid\b|unregistered.*function.*unregistered/i);
      return true;
    });
    assert.equal(executed, false);
    assert.equal(llm.requests.length, 1);
  });
});

test('bounded UTF-8 results and generic tool failures are sent only as tool messages', async () => {
  const llm = model(batch(call('1'), call('2', 'lookup', '{"query":"b"}')), answer());
  const marker = 'private failure detail';
  const tool = lookup(({ query }) => {
    if (query === 'a') return { text: '界'.repeat(5000) };
    throw new Error(marker);
  });
  assert.equal(await runAgentLoop({ llm, tools: [tool] }), 'final');
  const [, first, second] = llm.requests[1].continuation;
  assert.match(first.content, /界/);
  assert.match(first.content, /\[tool result truncated\]$/);
  assert.doesNotMatch(first.content, /\uFFFD/);
  assert.ok(Buffer.byteLength(first.content) <= 4096);
  assert.equal(second.content, '{"error":"tool_failed"}');
});

test('cancel before the first step, and stop waiting for a tool that ignores cancellation', async () => {
  const already = new AbortController();
  already.abort();
  const unused = model();
  await assert.rejects(runAgentLoop({ llm: unused, signal: already.signal }), { code: 'aborted' });
  assert.deepEqual(unused.requests, []);

  const controller = new AbortController();
  const entered = deferred();
  const pending = deferred();
  const llm = model(batch(call('1'), call('2')));
  const executed = [];
  const tool = lookup((_, { signal }) => { executed.push(signal); entered.resolve(); return pending.promise; });
  const run = runAgentLoop({ llm, tools: [tool], signal: controller.signal });
  await entered.promise;
  controller.abort(new Error('private cancellation reason'));
  await assert.rejects(run, { code: 'aborted', message: 'agent cancelled' });
  pending.resolve('late result');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(executed.length, 1);
  assert.equal(executed[0].aborted, true);
  assert.equal(llm.requests.length, 1);
});

test('one deadline covers the model and tool stages and settles even when work does not', async () => {
  let sharedSignal;
  const llm = model(batch(call('1')));
  llm.timeoutMs = 100;
  const tool = lookup((_, { signal }) => { sharedSignal = signal; return new Promise(() => {}); });
  await assert.rejects(runAgentLoop({ llm, tools: [tool] }), { code: 'timeout' });
  assert.equal(llm.requests.length, 1);
  assert.equal(sharedSignal, llm.requests[0].signal);
  assert.equal(sharedSignal.aborted, true);
});

test('no-tools answer takes one step; unsupported models and schemas do not start a request', async () => {
  const llm = model(answer());
  assert.equal(await runAgentLoop({ llm }), 'final');
  assert.equal(llm.requests[0].toolChoice, 'none');
  await assert.rejects(runAgentLoop({ llm: { ...llm, supportsAgentTools: () => false } }), { code: 'agent_unsupported' });
  const unsupported = lookup(() => {});
  unsupported.parameters.properties.query.pattern = '^literal$';
  await assert.rejects(runAgentLoop({ llm, tools: [unsupported] }), { code: 'agent_invalid_tool' });
  assert.equal(llm.requests.length, 1);
});
