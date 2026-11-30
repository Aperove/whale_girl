'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchData } = require('../scripts/fetch-website-data');
const { buildSite } = require('../scripts/build-website');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function mockFetch(t, { v5Status = 200, v5 } = {}) {
  const previous = global.fetch;
  t.after(() => { global.fetch = previous; });
  global.fetch = async url => {
    const route = new URL(url).pathname;
    let status = 200;
    let data;
    if (route.endsWith('/index-v5.json')) { status = v5Status; data = v5; }
    else if (route.endsWith('/index-personas.json')) data = [];
    else if (route.endsWith('/commits/main')) data = { sha: 'a'.repeat(40) };
    else if (route.endsWith('/releases/latest')) data = { tag_name: 'v4.2.2', name: 'v4.2.2', published_at: '2026-11-30T00:00:00Z', assets: [] };
    else if (route.endsWith('/releases')) data = [];
    else data = { stargazers_count: 1 };
    return { ok: status === 200, status, json: async () => data };
  };
}

const entry = () => ({
  manifest: {
    format: 'whale-plugin/1', id: 'example-tool', name: '示例工具', author: 'example',
    version: '1.0.0', minAppVersion: '4.3.0', level: 2, description: '目录格式回归',
    provides: { 'tool.run@1': { mode: 'tool', scope: 'manual' } }, calls: [],
  },
  package: {
    download: 'https://raw.githubusercontent.com/Banan1cee/whale-girl-plugins/main/packages/example-tool-1.0.0.zip',
    sha256: 'b'.repeat(64),
  },
});

test('官网读取真实 v5 嵌套目录并通过现有页面与下载安全校验', async t => {
  mockFetch(t, { v5: [entry()] });
  const data = await fetchData();
  assert.equal(data.plugins[0].Id, 'example-tool');
  assert.equal(data.plugins[0].Level, 2);
  assert.deepEqual(data.plugins[0].DataAccess, []);
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-catalog-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  buildSite({ root: path.resolve(__dirname, '..'), output, data });
  const html = fs.readFileSync(path.join(output, 'plugins/example-tool/index.html'), 'utf8');
  assert.match(html, /示例工具/);
  assert.ok(html.includes(`/` + 'a'.repeat(40) + '/packages/example-tool-1.0.0.zip'));
  const bad = entry();
  bad.package.download = 'https://example.com/untrusted.zip';
  mockFetch(t, { v5: [bad] });
  assert.throws(() => buildSite({ root: path.resolve(__dirname, '..'), output, data: { ...data, plugins: [{ ...data.plugins[0], Download: bad.package.download }] } }), /下载地址无效/);
});

test('仅 v5 目录不存在时允许人设独立发布', async t => {
  mockFetch(t, { v5Status: 404 });
  assert.deepEqual((await fetchData()).plugins, []);
});

test('v5 请求失败或格式损坏不能伪装成空目录发布', async t => {
  mockFetch(t, { v5Status: 503 });
  await assert.rejects(fetchData(), error => error.status === 503);
  mockFetch(t, { v5: [{ manifest: { format: 'wrong' }, package: {} }] });
  await assert.rejects(fetchData(), /manifest\/package/);
});
