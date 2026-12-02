'use strict';

/**
 * 插件契约闸门：把「契约只增不减」从口头约定变成每次提交都会执行的检查。
 *
 * 为什么要它：这里的发版节奏是 1.4 天一个补丁，靠 review 时人肉记住「别顺手删 provider」
 * 迟早会漏一次，而漏一次的表现是所有已装插件在下次启动时静默失效。上界字段救不了这件事：
 * 作者写的上界只管他自己的版本号，管不了我们删接口。
 *
 * 判据只看契约面本身，不看 app 版本号：
 *   - 纯新增（provider / call / 关键字 / level 能力）→ 随便发补丁，插件零动作；
 *   - 删除或改语义 → 必须升次版本号，并显式重写基线 config/plugin-contract.json，
 *     让这次破坏性变更在 diff 里被看见，而不是夹在某个补丁里发出去。
 */

const fs = require('node:fs');
const path = require('node:path');

const BASELINE = path.join('config', 'plugin-contract.json');

const sorted = (values) => [...new Set(values || [])].sort();
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const has = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);

/** 版本号只取前两段：契约是随次版本号走的，补丁和热修不算。 */
function baseVersion(value) {
  const parts = String(value || '').split('.').map(Number);
  if (parts.length < 2 || !parts.slice(0, 2).every(Number.isInteger)) return null;
  return { major: parts[0], minor: parts[1] };
}

function versionAdvanced(version, baselineVersion) {
  const now = baseVersion(version);
  const base = baseVersion(baselineVersion);
  if (!now || !base) return false;
  return now.major > base.major || (now.major === base.major && now.minor > base.minor);
}

/**
 * 契约面：只保留「插件能观察到」的部分。注册表里的说明性文字、提示语改动不算契约变更，
 * 否则每次改文案都要动基线，闸门会被人为绕过。
 */
function surface(registry) {
  const manifest = registry.manifest || {};
  return {
    format: registry.format,
    manifest: {
      required: sorted(manifest.required),
      allowed: sorted(manifest.allowed),
      idPattern: manifest.idPattern,
      maxIdLength: manifest.maxIdLength,
      maxNameLength: manifest.maxNameLength,
      maxAuthorLength: manifest.maxAuthorLength,
      maxDescriptionLength: manifest.maxDescriptionLength,
      compat: {
        values: sorted(manifest.compat?.values),
        levels: sorted(manifest.compat?.levels),
        runtime: manifest.compat?.runtime,
        hooks: Object.fromEntries(Object.entries(manifest.compat?.hooks || {}).sort(([a], [b]) => a.localeCompare(b))),
      },
    },
    levels: Object.fromEntries(sorted(Object.keys(registry.levels || {})).map((level) => {
      const row = registry.levels[level] || {};
      return [level, {
        runtime: row.runtime,
        entry: row.entry,
        providers: sorted(row.providers),
        calls: sorted(row.calls),
        dataAccess: sorted(row.dataAccess),
        maxEntryBytes: row.maxEntryBytes,
      }];
    })),
    providers: Object.fromEntries(sorted(Object.keys(registry.providers || {})).map((name) => {
      const row = registry.providers[name] || {};
      return [name, {
        modes: sorted(row.modes),
        scopes: sorted(row.scopes),
        dataAccess: sorted(row.dataAccess),
        intervalSeconds: row.intervalSeconds ? { min: row.intervalSeconds.min, max: row.intervalSeconds.max } : null,
        // 信封、路由和计费语义都是插件能观察到的：inputSchema 换版本等于入参形状变了，
        // passSchema / priority 决定插件能不能声明 route，sideEffect 决定它在授权页怎么被说明。
        inputSchema: row.inputSchema ?? null,
        outputSchema: row.outputSchema ?? null,
        passSchema: row.passSchema ?? null,
        sideEffect: row.sideEffect ?? null,
        priority: row.priority ? { minimum: row.priority.minimum, maximum: row.priority.maximum } : null,
      }];
    })),
    calls: Object.fromEntries(sorted(Object.keys(registry.calls || {})).map((name) => [name, {
      enabled: (registry.calls[name] || {}).enabled !== false,
    }])),
    settingsSchema: {
      allowedTypes: sorted(registry.settingsSchema?.allowedTypes),
      supportedKeywords: sorted(registry.settingsSchema?.supportedKeywords),
      formats: sorted(registry.settingsSchema?.formats),
    },
    files: registry.files || {},
  };
}

/** 记录一条破坏性差异；before/after 直接进报告，方便 review 时看清删了什么。 */
function change(list, area, name, before, after, why) {
  list.push({ area, name, before, after, why });
}

/** 只允许变宽松的数值上限：调小等于让已经通过校验的清单失效。 */
function shrunk(list, area, name, before, after) {
  if (typeof before !== 'number' || typeof after !== 'number') return;
  if (after < before) change(list, area, name, before, after, '上限调小会让已装插件失效');
}

/** 只允许新增的枚举集合：删掉等于让已经声明过的清单失效。 */
function removedItems(list, area, name, before, after, why) {
  const missing = sorted(before).filter((item) => !sorted(after).includes(item));
  if (missing.length) change(list, area, name, missing, [], why);
}

function diffSurface(before, after) {
  const found = [];
  if (before.format !== after.format) change(found, 'format', 'format', before.format, after.format, '包格式变更');

  // 清单字段：新增必填项会让旧清单直接不合法；删白名单项会让用了它的旧清单不合法。
  removedItems(found, 'manifest', 'allowed', before.manifest.allowed, after.manifest.allowed, '删掉白名单字段');
  removedItems(found, 'manifest', 'required', after.manifest.required, before.manifest.required, '新增必填字段');
  for (const key of ['idPattern']) {
    if (before.manifest[key] !== after.manifest[key]) {
      change(found, 'manifest', key, before.manifest[key], after.manifest[key], '清单标识规则变化');
    }
  }
  for (const key of ['maxIdLength', 'maxNameLength', 'maxAuthorLength', 'maxDescriptionLength']) {
    shrunk(found, 'manifest', key, before.manifest[key], after.manifest[key]);
  }

  // compat 旧信封：删一个 hook 映射就等于让那类旧插件第一次派发就撞 invalid_wasm_compat。
  removedItems(found, 'compat', 'values', before.manifest.compat.values, after.manifest.compat.values, '旧信封值被删');
  removedItems(found, 'compat', 'levels', before.manifest.compat.levels, after.manifest.compat.levels, '旧信封等级被删');
  if (before.manifest.compat.runtime !== after.manifest.compat.runtime) {
    change(found, 'compat', 'runtime', before.manifest.compat.runtime, after.manifest.compat.runtime, '旧信封运行时变化');
  }
  for (const [hook, provider] of Object.entries(before.manifest.compat.hooks)) {
    if (!has(after.manifest.compat.hooks, hook)) change(found, 'compat.hooks', hook, provider, null, '旧 hook 映射被删');
    else if (after.manifest.compat.hooks[hook] !== provider) {
      change(found, 'compat.hooks', hook, provider, after.manifest.compat.hooks[hook], '旧 hook 指向改了');
    }
  }

  // 等级：删等级、换 runtime/entry、砍能力、压小入口上限，都会让已发布的包跑不起来。
  for (const level of Object.keys(before.levels)) {
    if (!has(after.levels, level)) { change(found, 'levels', level, '存在', '已删除', '等级被删'); continue; }
    const was = before.levels[level], now = after.levels[level];
    if (was.runtime !== now.runtime) change(found, 'levels', `${level}.runtime`, was.runtime, now.runtime, '等级运行时变化');
    if (was.entry !== now.entry) change(found, 'levels', `${level}.entry`, was.entry, now.entry, '等级入口文件变化');
    removedItems(found, 'levels', `${level}.providers`, was.providers, now.providers, '等级能力被收回');
    removedItems(found, 'levels', `${level}.calls`, was.calls, now.calls, '等级调用被收回');
    removedItems(found, 'levels', `${level}.dataAccess`, was.dataAccess, now.dataAccess, '等级数据授权被收回');
    shrunk(found, 'levels', `${level}.maxEntryBytes`, was.maxEntryBytes, now.maxEntryBytes);
  }

  // provider：删 provider、收窄 mode/scope、砍数据授权、抬高最小间隔，都是已装插件立刻能感知的破坏。
  for (const name of Object.keys(before.providers)) {
    if (!has(after.providers, name)) { change(found, 'providers', name, '存在', '已删除', 'provider 被删'); continue; }
    const was = before.providers[name], now = after.providers[name];
    removedItems(found, 'providers', `${name}.modes`, was.modes, now.modes, 'provider 模式被收回');
    removedItems(found, 'providers', `${name}.scopes`, was.scopes, now.scopes, 'provider 作用域被收回');
    removedItems(found, 'providers', `${name}.dataAccess`, was.dataAccess, now.dataAccess, 'provider 数据授权被收回');
    if (was.intervalSeconds && !now.intervalSeconds) {
      change(found, 'providers', `${name}.intervalSeconds`, was.intervalSeconds, null, '定时范围被取消');
    } else if (was.intervalSeconds && now.intervalSeconds) {
      if (now.intervalSeconds.min > was.intervalSeconds.min) {
        change(found, 'providers', `${name}.intervalSeconds.min`, was.intervalSeconds.min, now.intervalSeconds.min, '最小间隔被抬高');
      }
      shrunk(found, 'providers', `${name}.intervalSeconds.max`, was.intervalSeconds.max, now.intervalSeconds.max);
    }
    // 信封和语义字段有值就算契约：改名或删掉等于入参形状变了，旧插件第一次派发就会拿到不同结构。
    for (const [field, why] of [['inputSchema', '入参信封变化'], ['outputSchema', '返回信封变化'],
      ['passSchema', '传递信封变化'], ['sideEffect', '副作用分类变化']]) {
      // 旧基线可能没有这些键，按 null 处理；只有「本来就有值」才算被改坏。
      const wasField = was[field] ?? null;
      const nowField = now[field] ?? null;
      if (wasField !== null && wasField !== nowField) {
        change(found, 'providers', `${name}.${field}`, wasField, nowField, why);
      }
    }
    if (was.priority && !now.priority) {
      change(found, 'providers', `${name}.priority`, was.priority, null, '路由优先级被取消');
    } else if (was.priority && now.priority) {
      if (now.priority.minimum > was.priority.minimum) {
        change(found, 'providers', `${name}.priority.minimum`, was.priority.minimum, now.priority.minimum, '优先级下限被抬高');
      }
      shrunk(found, 'providers', `${name}.priority.maximum`, was.priority.maximum, now.priority.maximum);
    }
  }

  // call：删 call 或把 enabled 关掉，等于已授权的插件下次派发就拿不到。
  for (const name of Object.keys(before.calls)) {
    if (!has(after.calls, name)) { change(found, 'calls', name, '存在', '已删除', 'call 被删'); continue; }
    if (before.calls[name].enabled && !after.calls[name].enabled) {
      change(found, 'calls', name, 'enabled', 'disabled', 'call 被停用');
    }
  }

  // 设置 schema：删关键字或 format 会让已保存的 settingsSchema 校验失败。
  removedItems(found, 'settingsSchema', 'allowedTypes', before.settingsSchema.allowedTypes, after.settingsSchema.allowedTypes, '设置类型被删');
  removedItems(found, 'settingsSchema', 'supportedKeywords', before.settingsSchema.supportedKeywords, after.settingsSchema.supportedKeywords, '设置关键字被删');
  removedItems(found, 'settingsSchema', 'formats', before.settingsSchema.formats, after.settingsSchema.formats, '设置控件格式被删');

  // 包内文件名：改了等于所有已装包的读取路径失效。
  for (const key of Object.keys(before.files)) {
    if (before.files[key] !== after.files[key]) {
      change(found, 'files', key, before.files[key], after.files[key], '包内文件名变化');
    }
  }
  return found;
}

function readJson(filename) {
  return JSON.parse(fs.readFileSync(filename, 'utf8'));
}

function readRegistry(root) {
  return readJson(path.join(root, 'src', 'services', 'pluginProtocolRegistry.json'));
}

function readBaseline(root) {
  return readJson(path.join(root, BASELINE));
}

/**
 * 判定：契约没变 → 通过；有破坏性变更 → 必须升次版本号，而且还得重写基线。
 * 重写基线是刻意留的一道人工闸：让「我知道这版会弄坏旧插件」在提交里留下证据。
 */
function evaluate({ registry, baseline, version }) {
  const breaking = diffSurface(baseline.registry, surface(registry));
  if (!breaking.length) return { ok: true, breaking, detail: `契约面与基线 ${baseline.baselineVersion} 一致` };
  if (!versionAdvanced(version, baseline.baselineVersion)) {
    return {
      ok: false,
      breaking,
      detail: `${breaking.length} 处破坏性变更，但版本仍是 ${version}（基线 ${baseline.baselineVersion}）：`
        + '破坏性契约变更必须升次版本号，补丁版本不能改契约。'
        + `第一处：${breaking[0].area}.${breaking[0].name}（${breaking[0].why}）`,
    };
  }
  return {
    ok: false,
    breaking,
    detail: `版本已升到 ${version}，但基线仍是 ${baseline.baselineVersion}：确认要保留这些破坏性变更后，`
      + '运行 node scripts/contract-diff.js --write 记录新基线，并在 PR 里写清弃用窗口。'
      + `第一处：${breaking[0].area}.${breaking[0].name}（${breaking[0].why}）`,
  };
}

function check(root) {
  // 没有注册表的目录（合成发行夹具、最小分发包）谈不上契约面，直接跳过，
  // 免得一个空目录被当成「契约变更」。真实仓库里注册表丢了由对应单测兜住。
  if (!fs.existsSync(path.join(root, 'src', 'services', 'pluginProtocolRegistry.json'))) {
    return { ok: true, skipped: true, breaking: [], detail: '没有插件注册表，跳过契约闸门' };
  }
  const registry = readRegistry(root);
  let baseline;
  try { baseline = readBaseline(root); }
  catch {
    return { ok: false, skipped: false, breaking: [], detail: `缺少契约基线 ${BASELINE}：运行 node scripts/contract-diff.js --write 生成` };
  }
  const version = readJson(path.join(root, 'package.json')).version;
  return evaluate({ registry, baseline, version });
}

function write(root) {
  const registry = readRegistry(root);
  const version = readJson(path.join(root, 'package.json')).version;
  let baseline;
  try { baseline = readBaseline(root); } catch { baseline = null; }
  // 第一次生成基线时没有可比对象；之后重写必须满足「已经升过次版本号」。
  if (baseline) {
    const result = evaluate({ registry, baseline, version });
    if (!result.ok && !versionAdvanced(version, baseline.baselineVersion)) return result;
  }
  const next = { baselineVersion: version, registry: surface(registry) };
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, BASELINE), JSON.stringify(next, null, 2) + '\n');
  return { ok: true, breaking: [], detail: `基线已更新为 ${version}` };
}

function main(argv) {
  let root = path.join(__dirname, '..');
  const rest = argv.filter((arg) => arg !== '--write');
  if (rest.length) root = path.resolve(rest[0]);
  const result = argv.includes('--write') ? write(root) : check(root);
  if (result.ok) {
    console.log(`插件契约：${result.detail}`);
    return 0;
  }
  console.error(`插件契约不一致：${result.detail}`);
  for (const item of result.breaking.slice(0, 12)) {
    console.error(`  - ${item.area}.${item.name}：${item.why}（${JSON.stringify(item.before)} → ${JSON.stringify(item.after)}）`);
  }
  return 1;
}

module.exports = { BASELINE, surface, diffSurface, evaluate, versionAdvanced, check, write };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
