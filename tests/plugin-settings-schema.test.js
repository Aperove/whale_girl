'use strict';

/**
 * settingsSchema 白名单的向后兼容扩展：format / step / array 只决定控件与结构，
 * 取值校验语义不变；同时钉住注册表顺序，启动器侧逐字比对依赖这份顺序。
 */
const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  validateManifest, validateSettingsSchema, validateSettings, validateSchemaValue,
} = require('../src/services/pluginProtocol');
const registry = require('../src/services/pluginProtocolRegistry.json');

const root = properties => ({ type: 'object', properties, additionalProperties: false });
const rejectSchema = schema => assert.throws(() => validateSettingsSchema(schema), /settings_schema_invalid/);

test('注册表放行 array / format / step / items 等关键字且顺序固定', () => {
  assert.equal(registry.settingsSchema.supportedKeywords.length, 16);
  assert.deepEqual(registry.settingsSchema.supportedKeywords, ['type', 'properties', 'required',
    'additionalProperties', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength', 'title', 'description',
    'format', 'step', 'items', 'minItems', 'maxItems']);
  assert.equal(registry.settingsSchema.allowedTypes.length, 6);
  assert.deepEqual(registry.settingsSchema.allowedTypes,
    ['object', 'string', 'integer', 'number', 'boolean', 'array']);
  assert.deepEqual(registry.settingsSchema.formats,
    ['text', 'multiline', 'secret', 'color', 'file', 'directory', 'time', 'ranges', 'notice']);
  // format 只认这份注册表白名单，逐个放行；收窄白名单会立刻在这里红。
  for (const format of registry.settingsSchema.formats) {
    assert.equal(validateSettingsSchema(root({ value: { type: 'string', format } })), true, format);
  }
});

test('合法声明通过：format:"secret"、step:0.5、带 items/minItems/maxItems 的 array', () => {
  const schema = root({
    token: { type: 'string', format: 'secret' },
    ratio: { type: 'number', minimum: 0, maximum: 1, step: 0.5 },
    tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 },
    numbers: { type: 'array', items: { type: 'number' } },
  });
  assert.equal(validateSettingsSchema(schema), true);
  // 缺省 format 等价于 text，老 schema 不用改。
  assert.equal(validateSettingsSchema(root({ plain: { type: 'string' } })), true);
  // items 也走同一套递归校验，string 项可以带白名单里的 format。
  assert.equal(validateSettingsSchema(root({ labels: { type: 'array', items: { type: 'string', format: 'text' } } })), true);
});

test('format 只能用在 string 上，且必须是 formats 白名单里的字符串', () => {
  rejectSchema(root({ level: { type: 'integer', format: 'secret' } }));
  rejectSchema(root({ enabled: { type: 'boolean', format: 'text' } }));
  rejectSchema(root({ name: { type: 'string', format: 'nope' } }));
  rejectSchema(root({ name: { type: 'string', format: 1 } }));
  rejectSchema({ type: 'object', properties: { name: { type: 'string' } }, format: 'text' });
});

test('step 只能用在 integer / number 上，且必须是 > 0 的有限数字', () => {
  rejectSchema(root({ name: { type: 'string', step: 1 } }));
  rejectSchema(root({ level: { type: 'integer', step: 0 } }));
  rejectSchema(root({ level: { type: 'integer', step: -1 } }));
  rejectSchema(root({ level: { type: 'integer', step: '0.5' } }));
  rejectSchema(root({ level: { type: 'integer', step: Number.POSITIVE_INFINITY } }));
  // step 只给滑块当刻度，不要求取值是它的整数倍。
  assert.equal(validateSchemaValue({ ratio: 0.3 }, root({ ratio: { type: 'number', step: 0.5 } })), true);
});

test('array 必须声明 items，items 只允许标量类型，且不能在非 array 上声明', () => {
  rejectSchema(root({ tags: { type: 'array' } }));
  rejectSchema(root({ tags: { type: 'array', items: { type: 'object', properties: {} } } }));
  rejectSchema(root({ tags: { type: 'array', items: { type: 'array', items: { type: 'string' } } } }));
  rejectSchema(root({ tags: { type: 'array', items: { type: 'string', format: 'nope' } } }));
  rejectSchema(root({ tags: { type: 'array', items: 'string' } }));
  rejectSchema(root({ name: { type: 'string', items: { type: 'string' } } }));
});

test('minItems / maxItems 只能用在 array 上，必须是非负整数且 minItems <= maxItems', () => {
  rejectSchema(root({ tags: { type: 'array', items: { type: 'string' }, minItems: 3, maxItems: 1 } }));
  rejectSchema(root({ tags: { type: 'array', items: { type: 'string' }, minItems: -1 } }));
  rejectSchema(root({ tags: { type: 'array', items: { type: 'string' }, maxItems: 1.5 } }));
  rejectSchema(root({ name: { type: 'string', minItems: 1 } }));
  rejectSchema(root({ level: { type: 'integer', maxItems: 2 } }));
  assert.equal(validateSettingsSchema(root({
    tags: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 2 },
  })), true);
});

test('数组取值校验按 items 逐项判，并按 minItems / maxItems 查长度', () => {
  const tags = bounds => root({ tags: { type: 'array', items: { type: 'string' }, ...bounds } });
  const bounded = tags({ minItems: 1, maxItems: 2 });
  assert.equal(validateSchemaValue({ tags: ['a', 'b'] }, bounded), true);
  assert.equal(validateSchemaValue({ tags: ['a', 'b', 'c'] }, bounded), false);
  assert.equal(validateSchemaValue({ tags: [] }, bounded), false);
  assert.equal(validateSchemaValue({ tags: ['a', 1] }, bounded), false);
  // 每项类型按 items 判：integer 不接受小数，number 接受。
  const scores = root({ scores: { type: 'array', items: { type: 'integer' } } });
  assert.equal(validateSchemaValue({ scores: [1, 2] }, scores), true);
  assert.equal(validateSchemaValue({ scores: [1.5] }, scores), false);
  // validateSettings 只是带上 settings 体积上限的同一套取值校验。
  assert.deepEqual(validateSettings({ tags: ['a'] }, bounded), { tags: ['a'] });
  assert.throws(() => validateSettings({ tags: ['a', 'b', 'c'] }, bounded), /invalid_plugin_settings/);
});

test('安装校验走同一套规则：新关键字 schema 能装，错误 schema 报 settings_schema_invalid', () => {
  const level = registry.levels['4'];
  const manifest = settingsSchema => Buffer.from(JSON.stringify({
    format: registry.format, level: 4, id: 'settings-array', name: '数组设置', author: '测试',
    version: '1.0.0', minAppVersion: '4.3.0', description: '设置校验',
    entry: level.entry, runtime: level.runtime,
    provides: { 'tool.run@1': { mode: 'tool', scope: 'manual' } },
    calls: [], settingsSchema,
  }));
  const app = { appVersion: '4.3.0' };
  const schema = root({
    token: { type: 'string', format: 'secret' },
    ratio: { type: 'number', step: 0.5 },
    tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 },
  });
  assert.equal(validateManifest(manifest(schema), app).level, 4);
  assert.throws(() => validateManifest(manifest(root({ tags: { type: 'array' } })), app),
    /settings_schema_invalid/);
  assert.throws(() => validateManifest(manifest(root({ ratio: { type: 'number', step: 0 } })), app),
    /settings_schema_invalid/);
});

