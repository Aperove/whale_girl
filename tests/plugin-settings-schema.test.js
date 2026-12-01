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

test('合法声明通过：format:"secret"、step:0.5、列表与表格字段', () => {
  const schema = root({
    token: { type: 'string', format: 'secret' },
    ratio: { type: 'number', minimum: 0, maximum: 1, step: 0.5 },
    tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 },
    numbers: { type: 'array', items: { type: 'number' } },
    // 表格：items 是一层对象，列是标量，列顺序即 items.properties 的顺序。
    rules: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          keyword: { type: 'string', title: '关键词' },
          weight: { type: 'integer', minimum: 0, maximum: 100 },
          enabled: { type: 'boolean' },
        },
        required: ['keyword'],
        additionalProperties: false,
      },
      maxItems: 20,
    },
  });
  assert.equal(validateSettingsSchema(schema), true);
  // 缺省 format 等价于 text，老 schema 不用改。
  assert.equal(validateSettingsSchema(root({ plain: { type: 'string' } })), true);
  // 列表项不再单独支持 format：单元格里的控件形态留给以后，混着来会让市场和面板两边不一致。
  rejectSchema(root({ labels: { type: 'array', items: { type: 'string', format: 'text' } } }));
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

test('array 必须声明 items，只收标量项或一层对象的表格，且不能在非 array 上声明', () => {
  rejectSchema(root({ tags: { type: 'array' } }));
  // 表格要求至少一列；空 properties 等于没有可渲染的列。
  rejectSchema(root({ tags: { type: 'array', items: { type: 'object', properties: {} } } }));
  // 单元格只收标量：嵌套数组 / 对象 / 带 format 的列都拒绝。
  rejectSchema(root({
    tags: { type: 'array', items: { type: 'object', properties: { nested: { type: 'object', properties: {} } } } },
  }));
  rejectSchema(root({
    tags: { type: 'array', items: { type: 'object', properties: { nested: { type: 'array', items: { type: 'string' } } } } },
  }));
  rejectSchema(root({
    tags: { type: 'array', items: { type: 'object', properties: { color: { type: 'string', format: 'color' } } } },
  }));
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

test('表格取值校验：每一行按 items 的对象 schema 逐列判', () => {
  const table = root({
    rules: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          keyword: { type: 'string', maxLength: 10 },
          weight: { type: 'integer', minimum: 0 },
        },
        required: ['keyword'],
        additionalProperties: false,
      },
      minItems: 1,
    },
  });
  assert.equal(validateSchemaValue({ rules: [{ keyword: 'a', weight: 1 }] }, table), true);
  assert.equal(validateSchemaValue({ rules: [{ keyword: 'a' }] }, table), true);
  assert.equal(validateSchemaValue({ rules: [] }, table), false);                              // 少于 minItems
  assert.equal(validateSchemaValue({ rules: [{}] }, table), false);                            // 缺必填列
  assert.equal(validateSchemaValue({ rules: [{ keyword: 'a', weight: 1.5 }] }, table), false); // 列类型
  assert.equal(validateSchemaValue({ rules: [{ keyword: 'a', extra: 1 }] }, table), false);    // 多出的列
  assert.equal(validateSchemaValue({ rules: [{ keyword: 'a'.repeat(11) }] }, table), false);   // 列长度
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

