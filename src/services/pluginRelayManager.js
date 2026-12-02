'use strict';

const http = require('node:http');
const { capturePluginAuthorization, isPluginTaskAuthorized } = require('./pluginTaskAuthorization');

const failure = code => Object.assign(new Error(code), { code });
const allowedBind = value => value === '127.0.0.1' || value === '0.0.0.0' || value === '::1';
const loopback = value => value === '127.0.0.1' || value === '::1' || value === 'localhost';

function relayTarget(base, requestUrl) {
  let baseUrl;
  let incoming;
  if (!String(requestUrl).startsWith('/api/') || String(requestUrl).startsWith('//'))
    throw failure('plugin_relay_path_invalid');
  try {
    baseUrl = new URL(base);
    incoming = new URL(requestUrl, 'http://relay.invalid');
  } catch {
    throw failure('plugin_relay_upstream_invalid');
  }
  if (baseUrl.protocol !== 'http:' || baseUrl.username || baseUrl.password
    || !loopback(baseUrl.hostname) || baseUrl.pathname !== '/' || baseUrl.search || baseUrl.hash) {
    throw failure('plugin_relay_upstream_invalid');
  }
  let decodedPath;
  try { decodedPath = decodeURIComponent(incoming.pathname); }
  catch { throw failure('plugin_relay_path_invalid'); }
  if (!decodedPath.startsWith('/api/') || decodedPath.includes('\\') || decodedPath.includes('\0'))
    throw failure('plugin_relay_path_invalid');
  return {
    hostname: baseUrl.hostname,
    port: baseUrl.port || '80',
    path: incoming.pathname + incoming.search,
  };
}

class PluginRelayManager {
  constructor(runtime) {
    this.runtime = runtime;
    this.servers = new Map();
    this.closed = false;
    this.timer = setInterval(() => this.reconcile(), 1000);
    this.timer.unref?.();
  }

  token() {
    return String(this.runtime.gateways?.get?.('wechat')?.options?.inboundToken || '');
  }

  owned(plugin) {
    const authorization = capturePluginAuthorization(plugin);
    if (!isPluginTaskAuthorized(this.runtime.plugins, {
      ...authorization, pluginCall: 'relay.start@1',
    }, 'relay.start@1')) throw failure('grant_revoked');
    return authorization;
  }

  view(entry) {
    return {
      listening: Boolean(entry?.server?.listening), bind: entry?.bind || '', port: entry?.port || 0,
    };
  }

  async start(input, plugin) {
    if (this.closed) throw failure('capability_shutdown');
    const owner = this.owned(plugin);
    const bind = String(input?.bind || '127.0.0.1').trim();
    const port = Number(input?.port);
    if (!allowedBind(bind) || !Number.isInteger(port) || port < 0 || port > 65535) {
      throw failure('invalid_host_capability_input');
    }
    const existing = this.servers.get(owner.pluginId);
    if (existing && existing.bind === bind && existing.port === port) return this.view(existing);
    if (existing) await this.stop(plugin);

    const entry = { ...owner, pluginCall: 'relay.start@1', bind, port, sockets: new Set() };
    const server = http.createServer((req, res) => { void this.handle(entry, req, res); });
    server.on('connection', socket => {
      entry.sockets.add(socket);
      socket.on('close', () => entry.sockets.delete(socket));
    });
    entry.server = server;
    await new Promise((resolve, reject) => {
      const onError = error => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, bind);
    }).catch(() => { throw failure('plugin_relay_bind_failed'); });
    entry.port = server.address().port;
    this.servers.set(owner.pluginId, entry);
    return this.view(entry);
  }

  async handle(entry, req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname === '/healthz' || url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, plugin: entry.pluginId, ...this.view(entry) }));
      return;
    }
    const expected = this.token();
    const provided = String(req.headers['x-bot-token'] || url.searchParams.get('token') || '');
    if (!expected || provided !== expected) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'invalid x-bot-token' }));
      return;
    }
    if (!url.pathname.startsWith('/api/')) {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
      return;
    }
    if (!isPluginTaskAuthorized(this.runtime.plugins, entry, entry.pluginCall)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'grant_revoked' }));
      return;
    }
    const base = String(this.runtime.pluginApiUrl || '');
    if (!base) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'host_not_ready' }));
      return;
    }
    const body = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 1024 * 1024) req.destroy();
      else body.push(chunk);
    });
    req.on('end', () => {
      const payload = Buffer.concat(body);
      const target = relayTarget(base, url.pathname + url.search);
      const upstream = http.request({
        ...target,
        method: req.method,
        timeout: 20000,
        headers: {
          ...(req.headers['content-type'] ? { 'content-type': req.headers['content-type'] } : {}),
          'content-length': payload.length,
          'x-bot-token': expected,
          'x-whale-plugin-relay': entry.pluginId,
        },
      }, response => {
        res.writeHead(response.statusCode || 502,
          response.headers['content-type'] ? { 'content-type': response.headers['content-type'] } : {});
        response.pipe(res);
      });
      upstream.on('timeout', () => upstream.destroy(failure('plugin_relay_timeout')));
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        if (!res.writableEnded) res.end(JSON.stringify({ ok: false, error: 'upstream_unavailable' }));
      });
      upstream.end(payload);
    });
  }

  status(plugin) {
    const owner = this.owned(plugin);
    return this.view(this.servers.get(owner.pluginId));
  }

  async stop(plugin) {
    const owner = capturePluginAuthorization(plugin);
    const entry = this.servers.get(owner.pluginId);
    if (!entry) return { listening: false, bind: '', port: 0 };
    this.servers.delete(owner.pluginId);
    for (const socket of entry.sockets) socket.destroy();
    await new Promise(resolve => entry.server.close(resolve));
    return { listening: false, bind: '', port: entry.port };
  }

  reconcile() {
    for (const entry of [...this.servers.values()]) {
      if (isPluginTaskAuthorized(this.runtime.plugins, entry, entry.pluginCall)) continue;
      this.servers.delete(entry.pluginId);
      for (const socket of entry.sockets) socket.destroy();
      entry.server.close(() => {});
    }
  }

  async stopAll() {
    this.closed = true;
    clearInterval(this.timer);
    const entries = [...this.servers.values()];
    this.servers.clear();
    for (const entry of entries) {
      for (const socket of entry.sockets) socket.destroy();
      entry.server.close(() => {});
    }
  }
}

module.exports = { PluginRelayManager, relayTarget };
