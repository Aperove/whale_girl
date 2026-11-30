'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const registry = require('../src/services/pluginProtocolRegistry.json');

test('启动器授权提示覆盖每一个插件可见能力', () => {
  const launcher = fs.readFileSync(
    path.join(__dirname, '..', 'launcher', 'Views', 'PluginMarketPage.xaml.cs'), 'utf8');
  const visible = registry.levels['4'].calls.filter(name => registry.calls[name]?.enabled !== false);
  const missing = visible.filter(name => !launcher.includes(`"${name}" =>`));
  assert.deepEqual(missing, [], '启动器缺少这些能力的授权提示：' + missing.join(', '));
});
