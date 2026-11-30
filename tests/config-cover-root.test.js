'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const register = require('../src/http/routes/config');
const { isHostManagedConfigWrite } = require('../src/http/security');
const { startServer } = require('../server');

function request(body, remoteAddress) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.socket = { remoteAddress };
  req.headers = {};
  req.method = 'POST';
  return req;
}

function response() {
  return {
    destroyed: false,
    writableEnded: false,
    writeHead(status) { this.status = status; },
    end(body) { this.body = JSON.parse(body); this.writableEnded = true; },
  };
}

test('/api/config 和 reset 不论来源都不能修改 cover.dataRoot', async () => {
  const handlers = {};
  register({ get() {}, post(path, handler) { handlers[path] = handler; } });
  for (const remoteAddress of ['192.168.1.23', '127.0.0.1']) {
    for (const [path, body] of [
      ['/api/config', { patch: { cover: { dataRoot: 'C:\\remote' } } }],
      ['/api/config', { patch: { 'cover.dataRoot': 'C:\\remote' } }],
      ['/api/config/reset', { paths: ['cover.dataRoot'] }],
      ['/api/config/reset', { paths: ['cover'] }],
    ]) {
      const res = response();
      await handlers[path]({}, request(body, remoteAddress), res);
      assert.equal(res.status, 403, `${remoteAddress} ${path}`);
      assert.match(res.body.error, /只能由宿主维护/);
    }
  }
});

test('宿主管理边界只覆盖翻唱信任根，普通配置仍可由启动器保存', () => {
  assert.equal(isHostManagedConfigWrite('/api/config', 'POST', {
    patch: { 'cover.dataRoot': 'C:\\remote' },
  }), true);
  assert.equal(isHostManagedConfigWrite('/api/config', 'POST', {
    patch: { cover: { dataRoot: 'C:\\remote' } },
  }), true);
  assert.equal(isHostManagedConfigWrite('/api/config/reset', 'POST', {
    paths: ['cover.dataRoot'],
  }), true);
  assert.equal(isHostManagedConfigWrite('/api/config', 'POST', {
    patch: { 'group.requireAt': true, 'cover.enabled': false },
  }), false);
  assert.equal(isHostManagedConfigWrite('/api/config/reset', 'POST', {
    paths: ['group.requireAt'],
  }), false);
});

test('本机普通配置写入保持可用，cover.dataRoot 仍由 HTTP 拒绝', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-cover-config-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    server: { port: 0, openBrowser: false },
    watchConfig: false,
    log: { level: 'error' },
  }));
  const inst = await startServer({ root, env: { WHALE_LOG_FILE: '' }, port: 0, openBrowser: false });
  t.after(async () => {
    try { await inst.close(); } catch { /* ignore */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const post = body => fetch(inst.url + '/api/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const normal = await post({ patch: { 'group.requireAt': true } });
  assert.equal(normal.status, 200);
  assert.equal((await normal.json()).ok, true);
  const denied = await post({ patch: { cover: { dataRoot: root } } });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).ok, false);
});
