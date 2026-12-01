'use strict';

const fs = require('node:fs');

// Small, dependency-free Wasm emitter for this sample and its fake-host tests.
function leb(n, signed = false) {
  const bytes = [];
  for (;;) {
    const byte = n & 127;
    n = signed ? n >> 7 : n >>> 7;
    if (signed ? (n === 0 && !(byte & 64)) || (n === -1 && (byte & 64)) : n === 0) return [...bytes, byte];
    bytes.push(byte | 128);
  }
}

const sized = bytes => [...leb(bytes.length), ...bytes];
const text = value => sized(Buffer.from(value));
const section = (type, bytes) => [type, ...sized(bytes)];
const constant = value => [0x41, ...leb(value, true)];
const call = index => [0x10, ...leb(index)];

// Import indexes: 0 = input_size, 1 = input_byte, 2 = output_byte. Export run() -> i32.
function wasm(instructions, { outputModule = 'whale_plugin', outputName = 'output_byte' } = {}) {
  const i32 = 0x7f;
  const imported = (module, name, type) => [...text(module), ...text(name), 0, type];
  return Buffer.from([0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [3, 0x60, 0, 1, i32, 0x60, 1, i32, 1, i32, 0x60, 1, i32, 0]),
    ...section(2, [3, ...imported('whale_plugin', 'input_size', 0), ...imported('whale_plugin', 'input_byte', 1),
      ...imported(outputModule, outputName, 2)]),
    ...section(3, [1, 0]), ...section(7, [1, ...text('run'), 0, 3]),
    ...section(10, [1, ...sized([0, ...instructions, 0x0b])])]);
}

function writeText(value) {
  return Array.from(Buffer.from(value)).flatMap(byte => [...constant(byte), ...call(2)]);
}

function matchesInput(value) {
  const bytes = Buffer.from(value);
  // i32.eq and i32.and combine the length check with each byte comparison.
  return [...call(0), ...constant(bytes.length), 0x46,
    ...Array.from(bytes).flatMap((byte, i) => [...constant(i), ...call(1), ...constant(byte), 0x46, 0x71])];
}

function buildPlugin() {
  // Exactly one required boolean means just two wire inputs. A general plugin should parse JSON.
  const branch = (metric, result) => [
    ...matchesInput(JSON.stringify({ capability: 'agent.tool@1', input: { tool: 'units', args: { metric } }, settings: {}, state: {} })),
    0x04, 0x40, ...writeText(JSON.stringify({ text: result })), ...constant(0), 0x0f, 0x0b,
  ];
  return wasm([...branch(true, '100 cm = 1 m'), ...branch(false, '12 in = 1 ft'), ...constant(1)]);
}

if (require.main === module) {
  if (!process.argv[2]) throw Error('Usage: node build.js <output-plugin.wasm>');
  fs.writeFileSync(process.argv[2], buildPlugin(), { flag: 'wx' });
}

module.exports = { buildPlugin, wasm, constant, writeText };
