'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function markdownFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? markdownFiles(file) : file.endsWith('.md') ? [file] : [];
  });
}

test('当前文档的本地链接全部指向现存文件，历史发布记录不改写', () => {
  const files = [path.join(root, 'README.md'), ...markdownFiles(path.join(root, 'docs'))];
  for (const file of files) {
    // 历史条目保留当时的路径和说明，不把旧版本重写成当前状态。
    if (['CHANGELOG.md', 'BUGS.md'].includes(path.basename(file))) continue;
    for (const match of fs.readFileSync(file, 'utf8').matchAll(/\[[^\]\n]*\]\(([^)\s]+)\)/g)) {
      const destination = match[1].split('#')[0];
      if (!destination || /^(?:[a-z]+:|\/\/)/i.test(destination)) continue;
      const target = path.resolve(path.dirname(file), decodeURIComponent(destination));
      assert.ok(fs.existsSync(target), `${path.relative(root, file)} 的链接不存在：${destination}`);
    }
  }
});

test('合并后的当前指南保留设置、隐私、分享与排障入口', () => {
  assert.match(read('docs/人设打包与分享.md'), /人设与提示词设置/);
  assert.match(read('docs/人设打包与分享.md'), /打包与分享/);
  assert.match(read('docs/人设打包与分享.md'), /不包含.*主人账号/);
  assert.match(read('docs/设置说明.md'), /看图、语音识别与搜索的模型配置/);
  assert.match(read('docs/朋友圈实现.md'), /快照、隐私与自动互动策略/);
  assert.match(read('docs/架构总览.md'), /按症状找入口/);
  assert.match(read('docs/架构总览.md'), /invokeHost/);
  for (const file of ['README.md', 'docs/README.zh-CN.md']) {
    assert.match(read(file), /人设打包与分享\.md/);
  }
});

test('启动器内嵌文档和 CI 补丁说明仍然存在', () => {
  const project = read('launcher/WhaleLauncher.csproj');
  for (const match of project.matchAll(/EmbeddedResource Include="\.\.\\docs\\([^"]+)"/g)) {
    assert.ok(fs.existsSync(path.join(root, 'docs', match[1])), `内嵌文档丢失：${match[1]}`);
  }
  const workflow = read('.github/workflows/tests.yml');
  for (const match of workflow.matchAll(/Copy-Item -LiteralPath '(docs\/[^']+)'/g)) {
    assert.ok(fs.existsSync(path.join(root, match[1])), `CI 说明丢失：${match[1]}`);
  }
});
