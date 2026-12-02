'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_CONFIG } = require('../src/infra/config');
const { createFeatureCapabilities } = require('../src/services/features');

test('care.context 投影官方目标/时段/频率，persona.read 恢复关怀插件所需的人设字段', async () => {
  const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  config.care.enabled = true;
  config.care.windows = ['08:00-10:00', '22:00-01:00'];
  config.care.everyMinutes = 45;
  config.care.jitterMinutes = 5;
  config.care.maxPerDay = 3;
  config.care.whitelist = ['wxid_master'];
  config.care.onlyMaster = true;
  config.persona.name = '鲸鲸';
  config.persona.ownerName = '主人';
  config.persona.customPrompt = '喜欢散步和听摇滚';
  config.persona.interests = ['音乐'];
  config.persona.master = { wxids: ['wxid_master'] };
  const contacts = {
    get: id => id === 'wxid_master' ? { wxid: id, name: '主人', label: '主人', isGroup: false } : null,
  };
  const handlers = createFeatureCapabilities({ config, contacts });
  const care = await handlers['care.context@1']({});
  assert.deepEqual(care.windows, ['08:00-10:00', '22:00-01:00']);
  assert.equal(care.everyMinutes, 45);
  assert.equal(care.jitterMinutes, 5);
  assert.equal(care.maxPerDay, 3);
  assert.equal(care.permissions.onlyMaster, true);
  assert.deepEqual(care.whitelist, ['wxid_master']);
  assert.equal(care.targets[0].kind, 'master');
  const persona = handlers['persona.read@1']({});
  assert.equal(persona.customPrompt, '喜欢散步和听摇滚');
  assert.deepEqual(persona.interests, ['音乐']);
  assert.deepEqual(persona.master.wxids, ['wxid_master']);
});
