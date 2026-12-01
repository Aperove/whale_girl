'use strict';

const { performance } = require('node:perf_hooks');
const { isDeepStrictEqual } = require('node:util');
const { FRIENDLY, LlmError, stripThinking } = require('../llm/client');

const MAX_CALLS = 2;
const MAX_MS = 45000;
const MAX_ARGUMENT_BYTES = 8192;
const MAX_RESULT_BYTES = 4096;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,128}$/;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const agentError = (code, detail, userMessage = FRIENDLY.default) => new LlmError(userMessage, { code, detail });

const schemaTypes = {
  object: [isObject, ['properties', 'required', 'additionalProperties']],
  array: [Array.isArray, ['items', 'minItems', 'maxItems']],
  string: [value => typeof value === 'string', ['minLength', 'maxLength']],
  number: [Number.isFinite, ['minimum', 'maximum']],
  integer: [Number.isSafeInteger, ['minimum', 'maximum']],
  boolean: [value => typeof value === 'boolean', []],
  null: [value => value === null, []],
};

// 只接受能在宿主侧验证的 schema 子集，不能把未知约束悄悄交给模型。
function compileSchema(schema, depth = 0) {
  const invalid = () => agentError('agent_invalid_tool', 'unsupported or malformed agent parameter schema');
  if (depth > 12 || !isObject(schema) || !Object.hasOwn(schemaTypes, schema.type)) throw invalid();
  const [matchesType, keywords] = schemaTypes[schema.type];
  if (Object.keys(schema).some(key => !keywords.includes(key) && !['type', 'title', 'description', 'default', 'enum', 'const'].includes(key))) throw invalid();
  const { type, required = [], additionalProperties = false } = schema;
  const properties = new Map();
  if (type === 'object') {
    if (schema.properties !== undefined && !isObject(schema.properties)) throw invalid();
    for (const [key, child] of Object.entries(schema.properties || {})) properties.set(key, compileSchema(child, depth + 1));
    if (typeof additionalProperties !== 'boolean' || !Array.isArray(required) || required.some(key => !properties.has(key))) throw invalid();
  }
  const itemMatches = schema.items === undefined ? null : compileSchema(schema.items, depth + 1);
  const { minLength, maxLength, minItems, maxItems, minimum, maximum } = schema;
  if ([minLength, maxLength, minItems, maxItems].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0))
    || [minimum, maximum].some(n => n !== undefined && !Number.isFinite(n))
    || (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.length))) throw invalid();

  return value => {
    if (!matchesType(value)
      || (schema.enum && !schema.enum.some(item => isDeepStrictEqual(item, value)))
      || (Object.hasOwn(schema, 'const') && !isDeepStrictEqual(schema.const, value))) return false;
    if (type === 'object') {
      return required.every(key => Object.hasOwn(value, key)) && Object.entries(value).every(([key, item]) =>
        properties.has(key) ? properties.get(key)(item) : additionalProperties);
    }
    if (type === 'array') return !(value.length < minItems || value.length > maxItems) && (!itemMatches || value.every(itemMatches));
    if (type === 'string') {
      const length = [...value].length;
      return !(length < minLength || length > maxLength);
    }
    if (type === 'integer' || type === 'number') return !(value < minimum || value > maximum);
    return true;
  };
}

function registerTools(tools) {
  if (!Array.isArray(tools)) throw agentError('agent_invalid_tool', 'expected an agent tool list');
  const registry = new Map();
  for (const tool of tools) {
    const { name, description, parameters, execute } = tool || {};
    if (typeof name !== 'string' || !TOOL_NAME.test(name) || registry.has(name)
      || typeof description !== 'string' || parameters?.type !== 'object' || typeof execute !== 'function') {
      throw agentError('agent_invalid_tool', 'malformed or duplicate agent tool registration');
    }
    registry.set(name, { definition: { name, description, parameters }, execute: execute.bind(tool), matches: compileSchema(parameters) });
  }
  return registry;
}

function prepareCalls(calls, registry, seen) {
  const ids = new Set();
  return calls.map(call => {
    const { id, type, function: fn } = call || {};
    if (type !== 'function' || typeof id !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(id) || seen.has(id) || ids.has(id)
      || !isObject(fn) || typeof fn.name !== 'string' || typeof fn.arguments !== 'string'
      || Buffer.byteLength(fn.arguments) > MAX_ARGUMENT_BYTES) {
      throw agentError('agent_invalid_call', 'malformed agent function call');
    }
    ids.add(id);
    const tool = registry.get(fn.name);
    if (!tool) throw agentError('agent_unknown_tool', 'agent requested an unregistered function');
    let args;
    try {
      args = JSON.parse(fn.arguments, (key, value) => {
        if (['__proto__', 'constructor', 'prototype'].includes(key) || (typeof value === 'number' && !Number.isFinite(value))) {
          throw new TypeError('invalid JSON member');
        }
        return value;
      });
    } catch { throw agentError('agent_invalid_call', 'malformed agent function argument JSON'); }
    if (!tool.matches(args)) throw agentError('agent_invalid_call', 'agent function arguments outside declared schema');
    return { args, tool, wire: { id, type, function: { name: fn.name, arguments: fn.arguments } } };
  });
}

const TOOL_FAILED = '{"error":"tool_failed"}';
const RESULT_TOO_LARGE = '{"error":"tool_result_too_large"}';
const TRUNCATED = '\n[tool result truncated]';

function limitResult(content) {
  if (Buffer.byteLength(content) <= MAX_RESULT_BYTES) return content;
  const prefix = Buffer.from(content.slice(0, MAX_RESULT_BYTES)).subarray(0, MAX_RESULT_BYTES - TRUNCATED.length);
  // 不在 UTF-8 字符中间截断；结果是模型可读文本，不要求截断后的 JSON 仍可解析。
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(prefix, { stream: true }) + TRUNCATED;
}

function encodeResult(result) {
  if (typeof result === 'string' && result) return limitResult(result);
  let minimumBytes = 0;
  try {
    const content = JSON.stringify(result, (key, value) => {
      minimumBytes += key.length + (typeof value === 'string' ? value.length : 0) + 1;
      if (minimumBytes > MAX_RESULT_BYTES * 8) throw RESULT_TOO_LARGE;
      return value;
    });
    if (content === undefined) return TOOL_FAILED;
    return limitResult(content);
  } catch (err) {
    return err === RESULT_TOO_LARGE ? RESULT_TOO_LARGE : TOOL_FAILED;
  }
}

/** tools 是调用方已授权的只读能力。未授权的功能不能注册进来。 */
async function runAgentLoop({ llm, system, turns, tools = [], signal, requestContext } = {}) {
  const controller = new AbortController();
  const abort = () => controller.abort(agentError('aborted', 'agent cancelled', FRIENDLY.network));
  const timeout = () => controller.abort(agentError('timeout', 'agent deadline exceeded', FRIENDLY.timeout));
  const duration = Number.isFinite(llm?.timeoutMs) && llm.timeoutMs > 0 ? Math.min(MAX_MS, llm.timeoutMs) : MAX_MS;
  const deadline = performance.now() + duration;
  const timer = setTimeout(timeout, duration);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });

  const checkActive = () => {
    if (performance.now() >= deadline) timeout();
    controller.signal.throwIfAborted();
  };
  // 工具可能忽略 signal；不能让它拖住本轮，或在晚到后触发下一步。
  const runStep = async operation => {
    checkActive();
    let onAbort;
    const cancelled = new Promise((_, reject) => {
      onAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    const task = Promise.resolve().then(() => { checkActive(); return operation(); });
    try {
      const value = await Promise.race([task, cancelled]);
      checkActive();
      return value;
    } finally {
      controller.signal.removeEventListener('abort', onAbort);
    }
  };

  try {
    checkActive();
    if (llm?.supportsAgentTools?.() !== true || typeof llm.completeAgent !== 'function') {
      throw agentError('agent_unsupported', 'unsupported agent transport');
    }
    const registry = registerTools(tools);
    const definitions = Array.from(registry.values(), tool => tool.definition);
    const usageContext = requestContext ?? llm.createRequestContext?.();
    const continuation = [];
    const seen = new Set();
    while (true) {
      const remaining = definitions.length ? MAX_CALLS - seen.size : 0;
      const { finishReason, message } = (await runStep(() => llm.completeAgent({
        system, turns, continuation: continuation.slice(), tools: definitions, toolChoice: remaining ? 'auto' : 'none',
        signal: controller.signal, requestContext: usageContext,
      }))) || {};
      if (finishReason === 'content_filter' || message?.refusal) {
        throw agentError('refusal', 'agent content_filter');
      }
      if (message?.role !== 'assistant' || (message.tool_calls != null && !Array.isArray(message.tool_calls))
        || (message.server_tool_calls != null && (!Array.isArray(message.server_tool_calls) || message.server_tool_calls.length))
        || message.function_call != null) {
        throw agentError('agent_invalid_response', 'malformed agent assistant message');
      }
      const calls = message.tool_calls || [];
      if (finishReason === 'stop' && !calls.length) {
        const answer = typeof message.content === 'string' ? stripThinking(message.content) : '';
        if (!answer) throw agentError('empty', 'agent final answer was empty', FRIENDLY.empty);
        checkActive();
        return answer;
      }
      if (finishReason !== 'tool_calls' || !calls.length || (message.content != null && typeof message.content !== 'string')
        || (message.reasoning_content != null && typeof message.reasoning_content !== 'string')) {
        throw agentError('agent_invalid_response', 'agent response did not contain a complete answer or tool batch');
      }
      // 不接半批调用：同一 assistant 消息里的每个 ID 都必须有对应结果。
      if (calls.length > remaining) throw agentError('agent_tool_limit', 'agent tool budget exceeded');
      const prepared = prepareCalls(calls, registry, seen);
      continuation.push({ role: 'assistant', content: message.content ?? null, tool_calls: prepared.map(call => call.wire),
        ...(message.reasoning_content != null ? { reasoning_content: message.reasoning_content } : {}),
      });
      for (const { args, tool, wire } of prepared) {
        seen.add(wire.id);
        let content;
        try {
          content = encodeResult(await runStep(() => tool.execute(args, { signal: controller.signal })));
        } catch {
          checkActive();
          content = TOOL_FAILED;
        }
        continuation.push({ role: 'tool', tool_call_id: wire.id, content });
      }
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

module.exports = { runAgentLoop };
