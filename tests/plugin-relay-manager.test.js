'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { PluginRelayManager, relayTarget } = require('../src/services/pluginRelayManager');

const plugin = {
  id: 'xmding', packageHash: 'hash', epoch: 'epoch', authRevision: 'auth',
  calls: ['relay.start@1', 'relay.status@1', 'relay.stop@1'],
};

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('受管转发只接受固定环回 origin 和 /api 路径', () => {
  assert.deepEqual(relayTarget('http://127.0.0.1:8787', '/api/status?x=1'),
    { hostname: '127.0.0.1', port: '8787', path: '/api/status?x=1' });
  for (const base of ['http://10.0.0.1:8787', 'https://127.0.0.1:8787', 'http://user@127.0.0.1:8787',
    'http://127.0.0.1:8787/admin']) {
    assert.throws(() => relayTarget(base, '/api/status'), /plugin_relay_upstream_invalid/);
  }
  for (const requestUrl of ['/status', '//evil.example/api/status', '/api/%5cevil']) {
    assert.throws(() => relayTarget('http://127.0.0.1:8787', requestUrl), /plugin_relay_path_invalid/);
  }
});

test('受管转发绑定端口、校验 bridge token、只转发 /api 并在撤权后关闭', async t => {
  let approved = true;
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url, token: req.headers['x-bot-token'] }));
  });
  const upstreamPort = await listen(upstream);
  const plugins = { isApproved: () => approved };
  const runtime = {
    pluginApiUrl: `http://127.0.0.1:${upstreamPort}`,
    gateways: { get: () => ({ options: { inboundToken: 'bridge-token' } }) },
    plugins,
  };
  const manager = new PluginRelayManager(runtime);
  t.after(async () => {
    await manager.stopAll();
    await new Promise(resolve => upstream.close(resolve));
  });

  const started = await manager.start({ bind: '127.0.0.1', port: 0 }, plugin);
  assert.equal(started.listening, true);
  assert.ok(started.port > 0);
  const base = `http://127.0.0.1:${started.port}`;
  assert.deepEqual(await (await fetch(base + '/healthz')).json(), {
    ok: true, plugin: 'xmding', listening: true, bind: '127.0.0.1', port: started.port,
  });
  assert.equal((await fetch(base + '/api/status')).status, 401);
  assert.equal((await fetch(base + '/not-api', { headers: { 'x-bot-token': 'bridge-token' } })).status, 404);
  const proxied = await (await fetch(base + '/api/status?x=1', {
    headers: { 'x-bot-token': 'bridge-token' },
  })).json();
  assert.deepEqual(proxied, { ok: true, path: '/api/status?x=1', token: 'bridge-token' });
  assert.deepEqual(await manager.status(plugin), started);

  approved = false;
  manager.reconcile();
  await new Promise(resolve => setTimeout(resolve, 20));
  await assert.rejects(fetch(base + '/healthz'), /fetch failed/);
});
