'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cover = require('../src/services/coverArtifact');

function wav(seconds = 1, sample = 0x20) {
  const rate = 8000;
  const channels = 1;
  const bits = 8;
  const dataSize = rate * seconds * channels;
  const out = Buffer.alloc(44 + dataSize);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + dataSize, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * channels * bits / 8, 28);
  out.writeUInt16LE(channels * bits / 8, 32);
  out.writeUInt16LE(bits, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(dataSize, 40);
  out.fill(sample, 44);
  return out;
}

function lab(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-cover-artifact-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'cover');
  fs.mkdirSync(path.join(root, 'orders'), { recursive: true });
  fs.mkdirSync(path.join(root, 'work', 'order-a'), { recursive: true });
  return { base, root };
}

test('从旧订单记录的 audioPath 解析原 WAV，并返回相对路径、大小和 SHA-256', (t) => {
  const { root } = lab(t);
  const file = path.join(root, 'work', 'order-a', 'final.wav');
  const bytes = wav();
  fs.writeFileSync(file, bytes);
  fs.writeFileSync(path.join(root, 'orders', 'order-a.json'), JSON.stringify({
    id: 'order-a', status: 'ready', hasAudio: true, audioPath: 'work/order-a/final.wav',
  }));

  const out = cover.resolveCoverArtifact({ cover: { dataRoot: root } }, 'order-a');
  assert.equal(out.coverId, 'order-a');
  assert.equal(out.coverArtifact, 'work/order-a/final.wav');
  assert.equal(out.coverSize, bytes.length);
  assert.equal(out.coverSha256, crypto.createHash('sha256').update(bytes).digest('hex'));
});

test('旧记录没有路径时只在 work/<id> 唯一安全成品名中选择，绝不回退 source.wav', (t) => {
  const { root } = lab(t);
  fs.writeFileSync(path.join(root, 'work', 'order-a', 'song.wav'), wav(1, 0x11));
  fs.writeFileSync(path.join(root, 'orders', 'order-a.json'), JSON.stringify({
    id: 'order-a', status: 'ready', source: 'work/order-a/song.wav', hasAudio: true,
  }));
  assert.throws(() => cover.resolveCoverArtifact({ cover: { dataRoot: root } }, 'order-a'),
    { code: 'cover_artifact_unknown' });

  fs.writeFileSync(path.join(root, 'work', 'order-a', 'cover.wav'), wav(1, 0x22));
  const out = cover.resolveCoverArtifact({ cover: { dataRoot: root } }, 'order-a');
  assert.equal(out.coverArtifact, 'work/order-a/cover.wav');
});

test('缺配置、相对 root、非目录、非绝对配置和不安全 coverId 都拒绝', (t) => {
  const { base, root } = lab(t);
  for (const config of [{}, { cover: { dataRoot: '' } }, { cover: { dataRoot: 'relative' } },
    { cover: { dataRoot: path.join(base, 'missing') } }]) {
    assert.throws(() => cover.resolveCoverArtifact(config, 'order-a'), { code: 'cover_root_invalid' });
  }
  for (const id of ['../x', 'a/b', 'a\\b', '.', 'x:y', '']) {
    assert.throws(() => cover.resolveCoverArtifact({ cover: { dataRoot: root } }, id),
      { code: 'cover_id_invalid' });
  }
});

test('拒绝订单/音频符号链接、越界路径、非 WAV 和超过大小上限', (t) => {
  const { root } = lab(t);
  const outside = path.join(path.dirname(root), 'outside.wav');
  fs.writeFileSync(outside, wav());
  fs.writeFileSync(path.join(root, 'orders', 'order-a.json'), JSON.stringify({
    id: 'order-a', audioPath: '../outside.wav',
  }));
  assert.throws(() => cover.resolveCoverArtifact({ cover: { dataRoot: root } }, 'order-a'),
    { code: 'cover_artifact_unsafe' });

  fs.writeFileSync(path.join(root, 'orders', 'order-a.json'), JSON.stringify({
    id: 'order-a', audioPath: 'work/order-a/final.wav',
  }));
  fs.writeFileSync(path.join(root, 'work', 'order-a', 'final.wav'), Buffer.alloc(44, 0x41));
  assert.throws(() => cover.resolveCoverArtifact({ cover: { dataRoot: root } }, 'order-a'),
    { code: 'cover_artifact_invalid' });

  fs.writeFileSync(path.join(root, 'work', 'order-a', 'final.wav'), wav());
  fs.writeFileSync(path.join(root, 'orders', 'order-a.json'), JSON.stringify({
    id: 'order-a', audioPath: path.join(root, 'work', 'order-a', 'final.wav'),
  }));
  assert.throws(() => cover.resolveCoverArtifact({ cover: { dataRoot: root } }, 'order-a'),
    { code: 'cover_artifact_unsafe' }, '即使绝对路径位于 root 内也拒绝');

  fs.symlinkSync(path.join(root, 'work', 'order-a', 'final.wav'), path.join(root, 'work', 'order-a', 'link.wav'));
  fs.writeFileSync(path.join(root, 'orders', 'order-a.json'), JSON.stringify({
    id: 'order-a', audioPath: 'work/order-a/link.wav',
  }));
  assert.throws(() => cover.resolveCoverArtifact({ cover: { dataRoot: root } }, 'order-a'),
    { code: 'cover_artifact_unsafe' });
});

test('orders 父目录是符号链接时拒绝，不读取链接目标', (t) => {
  const { base, root } = lab(t);
  const realOrders = path.join(base, 'real-orders');
  fs.mkdirSync(realOrders);
  fs.writeFileSync(path.join(realOrders, 'order-a.json'), JSON.stringify({
    id: 'order-a', audioPath: 'work/order-a/cover.wav',
  }));
  fs.writeFileSync(path.join(root, 'work', 'order-a', 'cover.wav'), wav());
  fs.rmSync(path.join(root, 'orders'), { recursive: true, force: true });
  fs.symlinkSync(realOrders, path.join(root, 'orders'), 'junction');
  assert.throws(() => cover.resolveCoverArtifact({ cover: { dataRoot: root } }, 'order-a'),
    { code: 'cover_artifact_unsafe' });
});

test('未知 artifacts/outputs/path 索引格式不会被盲猜成有效音频', (t) => {
  const { root } = lab(t);
  fs.writeFileSync(path.join(root, 'work', 'order-a', 'cover.wav'), wav());
  fs.writeFileSync(path.join(root, 'orders', 'order-a.json'), JSON.stringify({
    id: 'order-a', outputs: [{ kind: 'audio', path: 'work/order-a/cover.wav' }],
  }));
  const out = cover.resolveCoverArtifact({ cover: { dataRoot: root } }, 'order-a');
  assert.equal(out.coverArtifact, 'work/order-a/cover.wav', '只使用唯一旧 work 布局，不读取 outputs.path');
});

test('缺订单、订单 id 不符、未 ready 或 hasAudio=false 都拒绝', (t) => {
  const { root } = lab(t);
  fs.writeFileSync(path.join(root, 'work', 'order-a', 'cover.wav'), wav());
  assert.throws(() => cover.resolveCoverArtifact({ cover: { dataRoot: root } }, 'order-a'),
    { code: 'cover_artifact_unknown' });
  for (const order of [
    { id: 'other', status: 'ready', audioPath: 'work/order-a/cover.wav' },
    { id: 'order-a', status: 'making', audioPath: 'work/order-a/cover.wav' },
    { id: 'order-a', status: 'ready', hasAudio: false, audioPath: 'work/order-a/cover.wav' },
  ]) {
    fs.writeFileSync(path.join(root, 'orders', 'order-a.json'), JSON.stringify(order));
    assert.throws(() => cover.resolveCoverArtifact({ cover: { dataRoot: root } }, 'order-a'));
  }
});
