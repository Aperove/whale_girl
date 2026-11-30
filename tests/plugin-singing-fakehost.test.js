'use strict';

/**
 * 116. 翻唱插件的最小 fake-host 用例（closure task-77 的【开·建议】）。
 *
 * 市场仓库里 breeze-sing / breezeblue-sing 是 4 级 `node-full` 插件。
 * 这条用例锁住受控原音频适配：
 *
 * 1. 两个清单都能过宿主自己的 validateManifest，provides/calls 全部在注册表里；
 * 2. 入口按 worker 的方式载入（独立 Module + 暂扣 cwd），已声明的 provides 各跑一次，
 *    返回值必须过注册表 output schema；
 * 3. 文本回执走 message.send@1，成品只传 coverId 走 message.sendCover@1；
 * 4. 授权缺失（宿主不批 message.send@1）时插件只能安静降级，不能假装已经发出去；
 * 5. 原音频能力不接受 path/file/url/bytes，只接受宿主解析的 coverId。
 *
 * 另外附带 task-108 遗留核查：市场插件 care-plus / ruiping 的 `exports.__test` 调试导出审计。
 * 该项是硬断言：市场把三个插件的调试导出删掉之后（2026-11-26），再加回来必须立刻变红。
 *
 * 跑法：node tests/plugin-singing-fakehost.test.js
 * 市场仓库不在时整份跳过（与 tests/plugin-followup-compat.test.js 的口径一致），
 * 可用 WHALE_MARKET_DIR 指向别的市场检出。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { validateManifest } = require('../src/services/pluginProtocol');
const {
  registry, fakeCoverCli, loadPlugin, createFakeHost, contextFor, invokeProvider,
} = require('./fixtures/fake-host');

const MARKET = process.env.WHALE_MARKET_DIR || path.join(__dirname, '..', '..', 'whale-girl-plugins');
const PLUGIN_IDS = ['breeze-sing', 'breezeblue-sing'];
const SEND = 'message.send@1';
const SEND_COVER = 'message.sendCover@1';

const groupMessage = text => ({
  platform: 'wechat', chatType: 'group', chatId: 'g1', senderId: 'u1',
  senderName: '甲', chatTitle: '示例群', text,
});
const privateMessage = text => ({
  platform: 'wechat', chatType: 'private', chatId: 'u1', senderId: 'u1', senderName: '甲', text,
});
const preReplyInput = text => ({ message: groupMessage(text), localWechat: false });

/** 队列里一条「已经唱好」的成品：README 说它只能留在本机，不能当微信语音发。 */
const readyOrder = {
  id: 'order-ready-1', song: '起风了', artist: '买辣椒也用券', status: 'ready',
  engine: 'seedvc', hasAudio: true, durationSec: 54, requester: '甲',
  source: 'C:/fake-cover/orders/order-ready-1/source.wav',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  group: { id: 'g1', name: '示例群' },
};

let passed = 0;
const failures = [];

async function scenario(title, body) {
  try {
    await body();
    passed++;
    console.log(`PASS  ${title}`);
  } catch (error) {
    failures.push(title);
    console.log(`FAIL  ${title}`);
    for (const line of String((error && error.stack) || error).split('\n').slice(0, 12)) {
      console.log('      ' + line.trim());
    }
  }
}

function makeLab() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-sing-'));
  const stateDir = path.join(base, 'state');
  const dataDir = path.join(base, 'cover-data');
  const ordersFile = path.join(base, 'orders.json');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(ordersFile, JSON.stringify([readyOrder]));
  return {
    base, stateDir, dataDir, ordersFile,
    settings: { coverCli: fakeCoverCli, dataDir, engine: 'seedvc', maxSeconds: 54, onlyGroup: true, autoRender: true },
    dispose() {
      if (process.env.WHALE_FAKE_COVER_ORDERS === ordersFile) delete process.env.WHALE_FAKE_COVER_ORDERS;
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
    },
  };
}

/** 载入一份市场插件并把假 CLI 的队列接上；调用方负责 lab.dispose()。 */
function open(pluginId, lab, authorized) {
  const dir = path.join(MARKET, 'plugins', pluginId);
  process.env.WHALE_FAKE_COVER_ORDERS = lab.ordersFile;
  const loaded = loadPlugin(dir, { stateDir: lab.stateDir });
  const fake = createFakeHost({ authorized, settings: lab.settings });
  return { dir, loaded, fake, ctx: contextFor(fake) };
}

const payloadKeys = payload => Object.keys(payload).sort();

async function pluginChecks(pluginId) {
  const lab = makeLab();
  try {
    const { dir, loaded, fake, ctx } = open(pluginId, lab, [SEND, SEND_COVER]);
    const { manifest, source } = loaded;

    /* A. 清单：必须过宿主自己的清单校验，声明的能力全部在注册表里。 */
    const raw = fs.readFileSync(path.join(dir, 'plugin.json'));
    const validated = validateManifest(raw, { appVersion: '4.3.0' });
    assert.equal(validated.level, 4, '4 级 node-full');
    assert.equal(validated.runtime, 'node-full');
    assert.deepEqual(validated.calls.sort(), [SEND, SEND_COVER].sort(), '文本与原音频能力分开授权');
    const declared = Object.keys(manifest.provides).sort();
    assert.deepEqual(declared, ['chat.pre_reply@1', 'task.tick@1', 'tool.run@1'], 'provides 与 README 一致');
    for (const name of declared) {
      const spec = registry.providers[name];
      assert.ok(spec, `${name} 必须在注册表里`);
      assert.ok(spec.modes.includes(manifest.provides[name].mode), `${name} 的 mode 合法`);
      assert.ok(registry.levels['4'].providers.includes(name), `4 级允许 ${name}`);
    }

    /* B. 入口导出的 providers 与声明的 provides 一一对应（不多不少）。 */
    const exported = Object.keys(loaded.exports.providers || {}).sort();
    assert.deepEqual(exported, declared, '声明了却跑不了的 provider，或者没声明的僵尸 provider 都会红');
    for (const name of exported) assert.equal(typeof loaded.exports.providers[name], 'function', name);

    /* C. 已声明的 provides 各跑一次，输出必须过注册表 schema（invokeProvider 内部校验）。 */
    const help = await invokeProvider(loaded, 'chat.pre_reply@1', preReplyInput('点歌帮助'), ctx);
    assert.deepEqual(help, { action: 'skip' }, '点歌帮助 由插件自己回，宿主不再默认回复');
    assert.match(fake.calls.at(-1).input.text, /点歌/, '菜单发的是文本');
    assert.equal(fake.calls.at(-1).name, SEND);

    const status = await invokeProvider(loaded, 'tool.run@1', { action: 'status' }, ctx);
    assert.equal(status.ok, true, 'status 走通假 cover CLI');
    assert.equal(status.orders[0].song, '起风了');
    assert.equal(fake.calls.length, 1, 'status 是只读的，不该调宿主');

    const ordered = await invokeProvider(loaded, 'tool.run@1', {
      action: 'order', chatId: 'g1', chatType: 'group',
      senderId: 'u1', senderName: '甲', chatTitle: '示例群', text: '点歌 起风了',
    }, ctx);
    assert.equal(ordered.ok, true, '手动点歌走通');
    assert.match(fake.calls.at(-1).input.text, /《起风了》/, '回执里带歌名');

    const tick = await invokeProvider(loaded, 'task.tick@1',
      { scheduledAt: 0, now: Date.now(), settings: lab.settings }, ctx);
    assert.deepEqual(tick, {}, 'task.tick 的输出是空对象（json schema）');
    const delivered = fake.calls.at(-1);
    assert.equal(delivered.name, SEND_COVER);
    assert.deepEqual(Object.keys(delivered.input).sort(), ['chatId', 'chatType', 'coverId', 'name']);
    assert.equal(delivered.input.coverId, 'order-ready-1');
    assert.ok(fs.existsSync(path.join(lab.stateDir, 'auto-state.json')), '队列状态真写进插件 data 目录');
    assert.equal(fs.existsSync(path.join(lab.stateDir, 'tick.lock')), false, 'tick 结束必须放锁');

    const sing = await invokeProvider(loaded, 'chat.pre_reply@1', preReplyInput('唱 起风了'), ctx);
    assert.deepEqual(sing, { action: 'skip' });
    assert.equal(fake.calls.at(-2).name, SEND_COVER);
    assert.match(fake.calls.at(-1).input.text, /来了～《起风了》/, '排队后只补一条短文本');

    /* D. 闲聊不该被门禁接管；私聊默认只认「唱」，不认「点歌」。 */
    const chat = await invokeProvider(loaded, 'chat.pre_reply@1', preReplyInput('今天天气不错'), ctx);
    assert.deepEqual(chat, { action: 'pass' }, '不相关消息一律 pass，不能抢主人消息');
    const privateOrder = await invokeProvider(loaded, 'chat.pre_reply@1',
      { message: privateMessage('点歌 起风了'), localWechat: false }, ctx);
    assert.deepEqual(privateOrder, { action: 'pass' }, 'onlyGroup 默认 true：私聊不接管点歌');
    const privateSing = await invokeProvider(loaded, 'chat.pre_reply@1',
      { message: privateMessage('唱 起风了'), localWechat: false }, ctx);
    assert.deepEqual(privateSing, { action: 'skip' }, '私聊保留「唱」');

    /* E. 文本和原音频调用的字段集合都钉死。 */
    const accepted = fake.accepted();
    const texts = accepted.filter(call => call.name === SEND);
    const covers = accepted.filter(call => call.name === SEND_COVER);
    assert.ok(texts.length >= 2, `至少 2 条文本回执，实际 ${texts.length}`);
    assert.ok(covers.length >= 2, `至少 2 条原音频投递，实际 ${covers.length}`);
    for (const call of texts) {
      assert.deepEqual(payloadKeys(call.input), ['chatId', 'chatType', 'name', 'text'],
        '文本 payload 只能带会话与文本字段');
      assert.ok(call.input.text.trim().length > 0, '空文本会被宿主 input schema 拒绝');
    }
    for (const call of covers) {
      assert.deepEqual(payloadKeys(call.input), ['chatId', 'chatType', 'coverId', 'name']);
      for (const forbidden of ['path', 'file', 'url', 'bytes', 'data']) {
        assert.equal(Object.hasOwn(call.input, forbidden), false, `原音频调用不能带 ${forbidden}`);
      }
    }
    const wire = JSON.stringify(texts.map(call => call.input));
    for (const forbidden of ['[[cover:', '.wav', '.mp3', 'http://', 'https://']) {
      assert.equal(wire.includes(forbidden), false, `payload 里不得出现 ${forbidden}`);
    }

    /* F. 缺授权降级：宿主不批 message.send@1 时只能安静失败，不能假装发送成功。 */
    const deniedLab = makeLab();
    try {
      const denied = open(pluginId, deniedLab, []);
      const degraded = await invokeProvider(denied.loaded, 'chat.pre_reply@1',
        preReplyInput('唱 起风了'), denied.ctx);
      assert.deepEqual(degraded, { action: 'skip' }, '门禁结论不因发送失败而炸掉');
      assert.equal(denied.fake.accepted().length, 0, '一条都没发出去');
      assert.ok(denied.fake.rejected().length >= 1, '插件尝试发送，被宿主按未授权拒绝');
      assert.equal(denied.fake.rejected()[0].rejected, 'host_capability_not_declared');
      const readOnly = await invokeProvider(denied.loaded, 'tool.run@1', { action: 'status' }, denied.ctx);
      assert.equal(readOnly.ok, true, '只读工具不依赖 message.send，缺授权也不该坏');
      assert.ok(denied.fake.calls.length >= 1, '只读路径没有额外宿主调用');
    } finally {
      deniedLab.dispose();
    }

    /* G. model.complete：两个插件都不声明、不使用，所以「缺它」不构成降级路径。 */
    assert.equal(manifest.calls.includes('model.complete@1'), false);
    assert.ok(Object.hasOwn(registry.calls, 'model.complete@1'), '宿主确实有该能力，只是插件没要');
    assert.equal(source.includes('model.complete'), false, '入口源码里没有这个能力的引用');
    assert.equal(source.includes('host.call('), true, '插件确实只通过 host.call 出去');
  } finally {
    lab.dispose();
  }
}

/** 注册表层面证明原音频通道只接受 coverId，不接受插件路径。 */
async function structuralNoAudio() {
  assert.ok(registry.calls[SEND_COVER], '宿主要提供独立原音频能力');
  const properties = Object.keys(registry.schemas['message.sendCover.input@1'].properties).sort();
  assert.deepEqual(properties, ['chatId', 'chatType', 'coverId', 'name']);
  for (const absent of ['file', 'audio', 'voice', 'path', 'url', 'data', 'bytes', 'root']) {
    assert.equal(properties.includes(absent), false, `message.sendCover@1 不能有 ${absent} 字段`);
  }
  const fake = createFakeHost({ authorized: [SEND_COVER] });
  const intent = await fake.host.call(SEND_COVER, { chatId: 'g1', coverId: 'order-ready-1' });
  assert.equal(intent.status, 'queued');
  for (const extra of [{ audio: 'BASE64...' }, { file: 'a.wav' }, { path: 'C:/a.wav' }, { root: 'C:/' }]) {
    await assert.rejects(
      fake.host.call(SEND_COVER, { chatId: 'g1', coverId: 'order-ready-1', ...extra }),
      { code: 'invalid_host_capability_input' },
      `message.send@1 不该收得下 ${Object.keys(extra)[0]}`,
    );
  }
}

/** task-108 遗留：市场插件入口是否还挂着仅供本地测试的调试导出。 */
function debugExportLeaks() {
  const leaks = [];
  const root = path.join(MARKET, 'plugins');
  if (!fs.existsSync(root)) return leaks;
  for (const id of fs.readdirSync(root).sort()) {
    const file = path.join(root, id, 'plugin.js');
    if (!fs.existsSync(file)) continue;
    fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, index) => {
      if (/^\s*(?:module\.)?exports\.__test\s*=/.test(line)) {
        leaks.push({ id, file: `plugins/${id}/plugin.js`, line: index + 1, text: line.trim() });
      }
    });
  }
  return leaks;
}

async function main() {
  const missing = PLUGIN_IDS.filter(id => !fs.existsSync(path.join(MARKET, 'plugins', id, 'plugin.js')));
  if (missing.length) {
    console.log(`SKIP  市场仓库不完整（${MARKET}）：缺 ${missing.join(', ')}`);
    console.log('      这不是通过；设置 WHALE_MARKET_DIR 指向市场检出后再跑。');
    process.exitCode = 0;
    return;
  }

  for (const id of PLUGIN_IDS) {
    await scenario(`${id}：provides 全部可跑、文本与原音频调用合 schema`, () => pluginChecks(id));
  }
  await scenario('原音频投递只接受 coverId，不接受插件路径', structuralNoAudio);

  const leaks = debugExportLeaks();
  if (!leaks.length) {
    passed++;
    console.log('PASS  care-plus / ruiping 的 plugin.js 不再暴露 __test 调试导出');
  } else {
    const detail = leaks.map(leak => `${leak.file}:${leak.line}  ${leak.text}`).join('\n        ');
    failures.push('生产入口仍然暴露 __test 调试导出');
    console.log('FAIL  生产入口不应暴露 __test 调试导出');
    console.log('        实际导出：\n        ' + detail);
    console.log('      这条已是硬断言（2026-11-26 起）：市场把三个插件的调试导出删掉了，');
    console.log('      再加回来会立刻变红。市场仓库缺失时本文件整体 SKIP，不算通过。');
  }

  console.log('');
  if (failures.length) {
    console.log(`FAILED ${failures.length} / ${passed + failures.length}`);
    for (const title of failures) console.log('  - ' + title);
    process.exitCode = 1;
  } else {
    console.log(`OK ${passed} checks passed, 0 failed`);
    process.exitCode = 0;
  }
}

main().catch(error => {
  console.error((error && error.stack) || error);
  process.exitCode = 1;
});
