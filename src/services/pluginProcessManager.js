'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { capturePluginAuthorization, isPluginTaskAuthorized } = require('./pluginTaskAuthorization');

const error = code => Object.assign(new Error(code), { code });
const active = job => ['starting', 'running', 'stopping'].includes(job.status);
// 只继承定位用户工具所需的环境；模型密钥等宿主环境不能顺带流进插件。
function pluginEnvironment(extra = {}) {
  const env = { LANG: 'C.UTF-8' };
  for (const key of ['SystemRoot', 'PATH', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA',
    'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'COMSPEC', 'PATHEXT']) {
    if (typeof process.env[key] === 'string') env[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(extra)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,79}$/.test(key) || typeof value !== 'string'
      || value.length > 8192 || value.includes('\0')) throw error('invalid_host_capability_input');
    env[key] = value;
  }
  return env;
}

class PluginProcessManager {
  constructor(plugins) { this.plugins = plugins; this.jobs = new Map(); this.closed = false; }

  view(job) {
    return { taskId: job.taskId, status: job.status, pid: job.child?.pid || 0,
      startedAt: job.startedAt, finishedAt: job.finishedAt || null, exitCode: job.exitCode ?? null,
      reason: job.reason || '' };
  }

  owned(input, plugin) {
    const job = this.jobs.get(input.taskId);
    if (!job) throw error('plugin_process_unknown');
    const owner = capturePluginAuthorization(plugin);
    if (job.pluginId !== owner.pluginId || job.pluginHash !== owner.pluginHash
      || job.pluginEpoch !== owner.pluginEpoch || job.pluginAuthRevision !== owner.pluginAuthRevision) {
      throw error('plugin_process_forbidden');
    }
    return job;
  }

  async start(input, plugin, { signal } = {}) {
    const authorization = capturePluginAuthorization(plugin);
    if (this.closed || !isPluginTaskAuthorized(this.plugins, authorization, 'process.start@1')) throw error('grant_revoked');
    if (signal?.aborted) throw error('capability_aborted');
    const signature = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const existing = [...this.jobs.values()].find(job => job.pluginId === authorization.pluginId
      && job.pluginAuthRevision === authorization.pluginAuthRevision && job.requestKey === input.requestKey);
    if (existing) {
      if (existing.signature !== signature) throw error('plugin_process_key_conflict');
      return this.view(existing);
    }
    const running = [...this.jobs.values()].filter(active);
    if (running.length >= 8 || running.filter(job => job.pluginId === authorization.pluginId).length >= 2) throw error('plugin_process_limit');
    if (!path.isAbsolute(input.command) || input.command.includes('\0')
      || input.args.some(arg => arg.includes('\0'))) throw error('invalid_host_capability_input');
    const cwd = input.cwd || plugin.pluginData;
    if (!path.isAbsolute(cwd)) throw error('invalid_host_capability_input');
    const env = pluginEnvironment(input.env || {});
    let logFile;
    if (input.logFile) {
      const target = path.resolve(plugin.pluginData, input.logFile);
      const relative = path.relative(plugin.pluginData, target);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)
        || (() => { const root = fs.realpathSync(plugin.pluginData); const parent = fs.realpathSync(path.dirname(target)); const rel = path.relative(root, parent); return rel.startsWith('..') || path.isAbsolute(rel); })()
        || (fs.existsSync(target) && (!fs.lstatSync(target).isFile() || fs.lstatSync(target).isSymbolicLink()))) {
        throw error('invalid_host_capability_input');
      }
      logFile = target;
    }
    const job = { ...authorization, pluginCall: 'process.start@1', taskId: randomUUID(),
      requestKey: input.requestKey, signature, status: 'starting', startedAt: Date.now() };
    this.jobs.set(job.taskId, job);
    // 子进程由宿主创建，脱离一次性 worker 的进程树；终止责任留在此管理器。
    const child = spawn(input.command, input.args, { cwd, env, shell: false,
      windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    job.child = child;
    let written = logFile && fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
    const record = chunk => {
      if (!logFile || written >= 4 * 1024 * 1024) return;
      const part = chunk.subarray(0, 4 * 1024 * 1024 - written);
      try { fs.appendFileSync(logFile, part); written += part.length; } catch { logFile = null; }
    };
    child.stdout.on('data', record); child.stderr.on('data', record);
    job.exited = new Promise(resolve => child.once('close', code => {
      clearTimeout(job.timer); job.finishedAt = Date.now(); job.exitCode = Number.isInteger(code) ? code : null;
      if (job.status !== 'stopping') job.status = code === 0 ? 'completed' : 'failed';
      else job.status = 'cancelled';
      resolve(); this.prune();
    }));
    try {
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', () => { job.reason = 'spawn_failed'; reject(error('plugin_process_spawn_failed')); });
      });
      if (job.status === 'stopping' || this.closed) { this.terminate(job, 'host_stopped'); throw error('plugin_process_cancelled'); }
      job.status = 'running';
      if (!isPluginTaskAuthorized(this.plugins, job)) { this.terminate(job, 'grant_revoked'); throw error('grant_revoked'); }
      job.timer = setTimeout(() => this.terminate(job, 'timeout'), input.timeoutMs || 15 * 60 * 1000);
      job.timer.unref?.();
      return this.view(job);
    } catch (failure) { job.reason ||= 'spawn_failed'; throw failure; }
  }

  terminate(job, reason) {
    if (!active(job) || job.status === 'stopping') return;
    job.status = 'stopping'; job.reason = reason; clearTimeout(job.timer);
    if (!job.child.pid) { job.child.once('spawn', () => this.kill(job)); return; }
    this.kill(job);
  }

  kill(job) {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(job.child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
      try { process.kill(-job.child.pid, 'SIGKILL'); } catch { try { job.child.kill('SIGKILL'); } catch {} }
    }
  }

  status(input, plugin) { return this.view(this.owned(input, plugin)); }
  async cancel(input, plugin) {
    const job = this.owned(input, plugin); this.terminate(job, 'cancelled');
    await job.exited; return this.view(job);
  }
  prune() {
    const finished = [...this.jobs.values()].filter(job => !active(job));
    for (const job of finished.slice(0, Math.max(0, finished.length - 100))) this.jobs.delete(job.taskId);
  }
  reconcile() {
    for (const job of this.jobs.values()) if (active(job) && !isPluginTaskAuthorized(this.plugins, job)) this.terminate(job, 'grant_revoked');
  }
  async stop() {
    this.closed = true;
    for (const job of this.jobs.values()) this.terminate(job, 'host_stopped');
    await Promise.allSettled([...this.jobs.values()].map(job => job.exited));
  }
}
module.exports = { PluginProcessManager, pluginEnvironment };
