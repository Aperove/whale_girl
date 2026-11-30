'use strict';

const { publicConfig, applyConfigPatch, resetConfig, clearSecrets } = require('../../infra/configPatch');
const { statusPayload } = require('../../services/status');
const { errorMessage } = require('../../infra/errors');
const { json, readBody } = require('../util');
const { isHostManagedConfigWrite } = require('../security');

function touchesCoverRoot(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && (Object.prototype.hasOwnProperty.call(value, 'cover.dataRoot')
      || Object.prototype.hasOwnProperty.call(value, 'cover')));
}

function register(router) {
  router.get('/api/config', (runtime, req, res) => {
    const pub = publicConfig(runtime.config);
    return json(res, 200, {
      ok: true,
      config: pub.config,
      secrets: pub.secrets,
      secretMasks: pub.secretMasks,
      configFile: runtime.config.paths.configFile,
      settingsFile: runtime.config.paths.settingsFile,
    });
  });

  router.post('/api/config', async (runtime, req, res) => {
    const body = await readBody(req);
    try {
      if (isHostManagedConfigWrite('/api/config', 'POST', body)) {
        return json(res, 403, {
          ok: false,
          error: 'cover.dataRoot 只能由宿主维护 config.json，普通设置接口不能修改',
        });
      }
      const out = applyConfigPatch(runtime, body && body.patch);
      const pub = publicConfig(runtime.config);
      return json(res, 200, {
        ok: true,
        changed: out.changed,
        clearedSettings: out.cleared,
        config: pub.config,
        secrets: pub.secrets,
        status: statusPayload(runtime),
      });
    } catch (err) {
      return json(res, 400, { ok: false, error: errorMessage(err, '读取配置失败') });
    }
  });

  // 清除密钥：普通 patch 的空值表示「不改」，所以单独开一个入口。
  // body = { paths: ['websearch.deepseek.apiKey', ...] }，只接受 SECRET_PATHS。
  router.post('/api/config/clear-secrets', async (runtime, req, res) => {
    const body = await readBody(req);
    try {
      const out = clearSecrets(runtime, body && body.paths);
      return json(res, 200, { ok: true, cleared: out.cleared, config: publicConfig(runtime.config).config, secrets: publicConfig(runtime.config).secrets });
    } catch (err) {
      const code = err && err.statusCode ? err.statusCode : 400;
      return json(res, code, { ok: false, error: errorMessage(err, '清除密钥失败') });
    }
  });

  // 「恢复默认」：body = { paths: ['group.requireAt', ...] }
  // 默认值由内核按 DEFAULT_CONFIG 给，启动器只管说「恢复哪几项」。
  router.post('/api/config/reset', async (runtime, req, res) => {
    const body = await readBody(req);
    try {
      if (isHostManagedConfigWrite('/api/config/reset', 'POST', body)) {
        return json(res, 403, {
          ok: false,
          error: 'cover.dataRoot 只能由宿主维护 config.json，普通设置接口不能重置',
        });
      }
      const out = resetConfig(runtime, body && body.paths);
      const pub = publicConfig(runtime.config);
      return json(res, 200, {
        ok: true,
        changed: out.changed,
        clearedSettings: out.cleared,
        unknown: out.unknown,
        config: pub.config,
        secrets: pub.secrets,
        status: statusPayload(runtime),
      });
    } catch (err) {
      const code = err && err.statusCode ? err.statusCode : 400;
      return json(res, code, { ok: false, error: errorMessage(err, '恢复默认失败') });
    }
  });
}

module.exports = register;
module.exports.touchesCoverRoot = touchesCoverRoot;
