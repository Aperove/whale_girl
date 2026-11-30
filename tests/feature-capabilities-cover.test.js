'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { UnifiedCapabilityDispatcher } = require('../src/services/unifiedCapabilityDispatcher');
const { createFeatureCapabilities } = require('../src/services/features');
const { ReminderService } = require('../src/services/reminderService');

function wav() {
  const out = Buffer.alloc(44 + 8000, 0x20);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + 8000, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(8000, 24);
  out.writeUInt32LE(8000, 28);
  out.writeUInt16LE(1, 32);
  out.writeUInt16LE(8, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(8000, 40);
  return out;
}

function fixture(root) {
  const sent = [];
  const runtime = {
    config: { cover: { dataRoot: root } },
    reminders: {
      enqueueNow(args) {
        sent.push(args);
        return { id: 'cover-job-1', status: 'pending' };
      },
    },
  };
  const dispatcher = new UnifiedCapabilityDispatcher({ plugins: { isApproved: () => true } });
  for (const [name, handler] of Object.entries(createFeatureCapabilities(runtime))) dispatcher.defineHost(name, handler);
  return { dispatcher, sent };
}

const plugin = {
  id: 'breeze-sing', packageHash: 'h'.repeat(64), epoch: 'epoch-1', authRevision: 'auth-1',
  calls: ['message.sendCover@1'],
};

test('message.sendCover@1 只把 coverId 解析成受控队列描述，不接受插件路径', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-cover-cap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'orders'), { recursive: true });
  fs.mkdirSync(path.join(root, 'work', 'order-a'), { recursive: true });
  fs.writeFileSync(path.join(root, 'work', 'order-a', 'cover.wav'), wav());
  fs.writeFileSync(path.join(root, 'orders', 'order-a.json'), JSON.stringify({
    id: 'order-a', audioPath: 'work/order-a/cover.wav',
  }));
  const { dispatcher, sent } = fixture(root);
  const out = await dispatcher.invokeHost('message.sendCover@1', {
    chatId: 'g1', chatType: 'group', name: '测试群', coverId: 'order-a',
  }, { plugin });
  assert.deepEqual(out, { id: 'cover-job-1', status: 'queued', confirmed: false });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].delivery, 'cover');
  assert.equal(sent[0].coverId, 'order-a');
  assert.equal(sent[0].coverArtifact, 'work/order-a/cover.wav');
  assert.equal(sent[0].pluginCall, 'message.sendCover@1');
  assert.equal(sent[0].text, '翻唱语音');
});

test('插件不能通过 message.sendCover@1 传路径、URL 或缺少插件上下文', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-cover-cap-'));
  const { dispatcher, sent } = fixture(root);
  try {
  await assert.rejects(dispatcher.invokeHost('message.sendCover@1', {
    chatId: 'g1', coverId: 'order-a', path: 'C:\\outside.wav',
  }, { plugin }), { code: 'invalid_host_capability_input' });
  await assert.rejects(dispatcher.invokeHost('message.sendCover@1', {
    chatId: 'g1', coverId: 'order-a',
  }), { code: 'plugin_required' });
  assert.equal(sent.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cover 队列按插件/会话/文件去重，并占用现有提醒每日额度', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-cover-quota-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const service = new ReminderService({
    paths: { dataDir: root },
    reminder: { enabled: true, maxPerDay: 1, quietAfterMinutes: 0 },
  }, { now: () => 1_800_000_000_000 });
  service.pluginAllowed = () => true;
  const base = {
    wxid: 'g1', name: '测试群', chatType: 'group', text: '翻唱语音', kind: 'plugin',
    pluginId: 'breeze-sing', pluginHash: 'a'.repeat(64), pluginEpoch: 'epoch',
    pluginAuthRevision: 'auth', pluginCall: 'message.sendCover@1',
    pluginCalls: ['message.sendCover@1'], delivery: 'cover',
    coverId: 'order-a', coverArtifact: 'work/order-a/cover.wav',
    coverSha256: 'b'.repeat(64), coverSize: 1000,
  };
  const first = service.enqueueNow({ ...base, idempotencyKey: 'same' });
  const repeated = service.enqueueNow({ ...base, idempotencyKey: 'same' });
  assert.equal(repeated.id, first.id);
  assert.equal(repeated.deduplicated, true);
  assert.equal(service.items.length, 1);
  const due = service.due();
  assert.equal(due.length, 1);
  service.ack(due[0].id, { ok: true });
  const second = service.enqueueNow({ ...base, coverId: 'order-b', idempotencyKey: 'other' });
  assert.ok(second.id);
  const blocked = service.due();
  assert.equal(blocked.length, 0);
  assert.equal(service.items.find(item => item.id === second.id).status, 'expired');
});
