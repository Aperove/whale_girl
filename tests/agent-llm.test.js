'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { DeepSeekClient } = require('../src/llm/client');
const { runAgentLoop } = require('../src/pipeline/agentLoop');

function clientFor(model = 'deepseek-v4-pro', provider = 'deepseek') {
  const client = new DeepSeekClient({ logger: null, config: { provider, llm: { apiKey: 'mock-model-key', model }, deepseek: {
    apiKey: 'mock-model-key', baseUrl: 'https://api.deepseek.com', model,
  }, paths: {}, env: {} } });
  client._caps = {};
  client._post = () => assert.fail('tests must not open a real connection');
  return client;
}

function mockTransport(client, ...replies) {
  const requests = [];
  client._open = async (payload, options) => {
    assert.ok(replies.length, 'unexpected extra HTTP request');
    requests.push({ payload: JSON.parse(JSON.stringify(payload)), options });
    return { res: { statusCode: 200, ...replies.shift() } };
  };
  client._readAll = async (res, { signal }) => {
    assert.equal(signal, requests.at(-1).options.signal);
    return res.raw ?? JSON.stringify(res.json);
  };
  return requests;
}

const tool = {
  name: 'lookup', description: 'Read one entry', parameters: { type: 'object', additionalProperties: false },
  execute: () => ({ text: 'tool response' }),
};
const turns = [{ role: 'user', content: 'read this' }];

test('models and endpoints are explicitly allowlisted; official Pro does not require legacy web-search support', async () => {
  for (const model of ['deepseek-v4-pro', 'deepseek-flash']) {
    const client = clientFor(model);
    assert.equal(client.supportsAgentTools(), true);
    assert.equal(client.supportsWebSearch(), model === 'deepseek-flash');
    client.baseUrl = 'https://api.deepseek.com/v1/chat/completions';
    assert.equal(client.supportsAgentTools(), true);
  }
  for (const patch of [
    { model: 'deepseek-reasoner' }, { model: 'deepseek-v4-pro-custom' }, { model: 'deepseek-v4.1-flash' },
    { provider: 'custom' }, { provider: 'opencode' }, { mock: true }, { apiKey: '' },
    { baseUrl: 'https://proxy.example/chat/completions' }, { baseUrl: 'https://api.deepseek.com.example/v1' },
    { baseUrl: 'https://api.deepseek.com/beta' }, { baseUrl: 'https://api.deepseek.com:444' },
    { baseUrl: 'http://api.deepseek.com' },
  ]) {
    const client = Object.assign(clientFor(), patch);
    assert.equal(client.supportsAgentTools(), false, `unexpected support: ${JSON.stringify(patch)}`);
    await assert.rejects(client.completeAgent({ turns }), { code: 'agent_unsupported' });
  }
});

test('OpenCode Go only permits Pro on the exact preset endpoint and uses its existing request headers', async () => {
  const baseUrl = 'https://opencode.ai/inference/go/openai/v1';
  const endpoint = baseUrl + '/chat/completions';
  const client = clientFor('deepseek-v4-pro', 'opencode');
  assert.equal(client.baseUrl, baseUrl);
  assert.equal(client.supportsAgentTools(), true);
  assert.equal(client.supportsWebSearch(), false);
  assert.equal(client.supportsNativeProtocol(), false);
  client.baseUrl = endpoint;
  assert.equal(client.supportsAgentTools(), true);
  const requests = [];
  const toolCall = { id: 'go-call', type: 'function', function: { name: 'lookup', arguments: '{}' } };
  client._post = async (url, { body, headers }) => {
    assert.equal(url.href, endpoint);
    assert.equal(headers['x-opencode-session'], client.sessionId);
    assert.match(headers['User-Agent'], /^whale-girl\//);
    requests.push(JSON.parse(body));
    const choice = requests.length === 1
      ? { finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [toolCall], reasoning_content: 'go reasoning' } }
      : { finish_reason: 'stop', message: { role: 'assistant', content: 'go final' } };
    return { res: Object.assign(Readable.from([Buffer.from(JSON.stringify({ choices: [choice] }))]), { statusCode: 200 }) };
  };
  assert.equal(await runAgentLoop({ llm: client, turns, tools: [tool] }), 'go final');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].safety_check, undefined);
  assert.equal(requests[1].messages.at(-2).reasoning_content, 'go reasoning');
  assert.equal(requests[1].messages.at(-1).tool_call_id, toolCall.id);

  for (const patch of [
    { model: 'deepseek-v4.1-flash' }, { model: 'deepseek-v4-pro-preview' },
    { provider: 'custom' }, { provider: 'deepseek' }, { mock: true }, { apiKey: '' },
    { baseUrl: 'https://opencode.ai/zen/go/v1' }, { baseUrl: 'https://opencode.ai/inference/openai/v1' },
    { baseUrl: baseUrl.replace('https://', 'http://') },
    { baseUrl: baseUrl.replace('opencode.ai', 'opencode.ai.example') },
    { baseUrl: `${endpoint}?stream=1` }, { baseUrl: `${endpoint}#other` },
  ]) {
    const denied = Object.assign(clientFor('deepseek-v4-pro', 'opencode'), patch);
    assert.equal(denied.supportsAgentTools(), false, `unexpected Go support: ${JSON.stringify(patch)}`);
    await assert.rejects(denied.completeAgent({ turns }), { code: 'agent_unsupported' });
  }
});

test('official Pro continues native calls with exact same-turn reasoning, disables more tools, and attributes every usage', async () => {
  const client = clientFor();
  client.thinking = true;
  const history = [
    { role: 'user', content: 'older question' },
    { role: 'assistant', content: 'older answer', reasoning_content: 'old-private-reasoning',
      server_tool_calls: [{ type: 'deepseek_read_url' }], tool_calls: [{ id: 'old' }] },
    { role: 'tool', content: 'old-private-result', tool_call_id: 'old' },
    ...turns,
  ];
  const original = JSON.parse(JSON.stringify(history));
  const calls = ['1', '2'].map(id => ({ id, type: 'function', function: { name: 'lookup', arguments: '{ }' } }));
  const assistant = { role: 'assistant', content: null, tool_calls: calls, reasoning_content: '  current reasoning\n\n' };
  const requests = mockTransport(client,
    { json: { choices: [{ finish_reason: 'tool_calls', message: assistant }],
      usage: { prompt_tokens: 70, completion_tokens: 10, completion_tokens_details: { reasoning_tokens: 8 } } } },
    { json: { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'only final', reasoning_content: 'final reasoning' } }],
      usage: { prompt_tokens: 90, completion_tokens: 15 } } },
    { json: { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'fresh reply' } }] } },
  );
  const context = client.createRequestContext();
  assert.equal(await runAgentLoop({ llm: client, system: 'persona', turns: history, tools: [tool], requestContext: context }), 'only final');
  assert.equal(await runAgentLoop({ llm: client, turns, tools: [tool] }), 'fresh reply');
  assert.deepEqual(history, original);
  const [first, final, fresh] = requests.map(request => request.payload);
  for (const payload of [first, final, fresh]) {
    assert.equal(payload.model, 'deepseek-v4-pro');
    assert.equal(payload.stream, false);
    assert.deepEqual(payload.thinking, { type: 'enabled' });
    assert.deepEqual(payload.safety_check, { level: 'high' });
    assert.deepEqual(payload.tools, [{ type: 'function', function: {
      name: tool.name, description: tool.description, parameters: tool.parameters,
    } }]);
  }
  assert.match(first.messages[0].content, /^persona/);
  assert.deepEqual(first.messages[2], { role: 'assistant', content: 'older answer', reasoning_content: '' });
  assert.doesNotMatch(JSON.stringify(first), /old-private|server_tool_calls|deepseek_read_url/);
  assert.deepEqual(requests.map(r => r.payload.tool_choice), ['auto', 'none', 'auto']);
  assert.equal(requests[0].options.signal, requests[1].options.signal);
  assert.deepEqual(final.messages.slice(first.messages.length), [assistant, ...calls.map(({ id }) => ({
    role: 'tool', tool_call_id: id, content: '{"text":"tool response"}',
  }))]);
  assert.equal(fresh.messages.some(m => m.role === 'assistant' || m.role === 'tool'), false);
  assert.deepEqual(client.usageEvents.map(({ seq, purpose, requestId, promptTokens, reasoningTokens }) =>
    ({ seq, purpose, requestId, promptTokens, reasoningTokens })), [
    { seq: 1, purpose: 'chat', requestId: context.id, promptTokens: 70, reasoningTokens: 8 },
    { seq: 2, purpose: 'chat', requestId: context.id, promptTokens: 90, reasoningTokens: 0 },
  ]);
});

test('Flash agent requests cannot mix with its existing native web and URL path', async () => {
  const client = clientFor('deepseek-flash');
  client.thinking = false;
  const requests = mockTransport(client, { json: { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] } });
  await client.completeAgent({ turns, tools: [tool], webSearch: true, readUrl: true });
  assert.deepEqual(requests[0].payload.tools.map(entry => entry.type), ['function']);
  assert.deepEqual(requests[0].payload.thinking, { type: 'disabled' });
  assert.deepEqual(client.buildPayload({ turns, webSearch: true, readUrl: true }).tools,
    [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }]);
});

test('adapter makes one attempt and keeps provider error, refusal, and response bodies private', async t => {
  for (const [label, response, code, detail] of [
    ['HTTP error', { statusCode: 429, raw: 'private body' }, 'http_429'],
    ['context limit', { statusCode: 400, json: { error: { code: 'context_length_exceeded', message: 'private body' } } },
      'http_400', 'agent HTTP 400: context_length'],
    ['HTTP content review', { statusCode: 400, json: { error: { message: 'Content Exists Risk: private body' } } },
      'refusal', 'agent content_filter'],
    ['invalid JSON', { raw: 'private body' }, 'bad_json'],
    ['error body', { json: { error: { message: 'private body' } } }, 'api_error'],
    ['refused', { json: { choices: [{ finish_reason: 'tool_calls', message: { refusal: 'private body' } }],
      usage: { prompt_tokens: 8 } } }, 'refusal'],
  ]) await t.test(label, async () => {
    const client = clientFor();
    const requests = mockTransport(client, response);
    await assert.rejects(client.completeAgent({ turns }), err => {
      assert.equal(err.code, code);
      assert.doesNotMatch(err.message, /private body/);
      if (detail) assert.equal(err.detail, detail);
      return true;
    });
    assert.equal(requests.length, 1);
    if (label === 'refused') assert.equal(client.usageEvents[0].promptTokens, 8);
  });
});
