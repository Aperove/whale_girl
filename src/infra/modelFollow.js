'use strict';

// 自动复用密钥只适用于已知官方同源接口；中转地址必须由用户手动指定能力。
function officialChat(baseUrl) {
  try {
    const u = new URL(baseUrl);
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
    const path = u.pathname.replace(/\/+$/, '');
    if (u.hostname === 'api.deepseek.com' && ['', '/v1'].includes(path)) return { provider: 'deepseek', origin: u.origin };
    const qwen = ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com'].includes(u.hostname)
      || /^[a-z0-9-]+\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/.test(u.hostname);
    if (qwen && path === '/compatible-mode/v1') return { provider: 'qwen', origin: u.origin };
  } catch { /* 无法确认来源时不自动搬运凭据。 */ }
  return null;
}

function qwenNativeSearchModel(model) {
  const name = String(model || '').trim().toLowerCase();
  return /^qwen(?:3\.(?:7|8)|4(?:[.\-]|$))/.test(name);
}

function followVoice(rt) {
  const official = officialChat(rt.baseUrl);
  if (!official || rt.provider !== official.provider) return { supported: false, provider: 'follow', baseUrl: '', model: '', apiKey: '', hint: '当前聊天接口尚未适配语音识别，请手动选择语音服务并填写对应 Key。' };
  return { supported: true, provider: official.provider === 'qwen' ? 'dashscope' : 'deepseek',
    baseUrl: official.origin + (official.provider === 'qwen' ? '/api/v1/services/aigc/multimodal-generation/generation' : '/v1/tools/asr'),
    model: official.provider === 'qwen' ? 'qwen3-asr-flash' : '', apiKey: rt.apiKey,
    hint: official.provider === 'qwen' ? '跟随聊天配置：千问 qwen3-asr-flash，复用聊天 Key。' : '跟随聊天配置：DeepSeek 语音识别，复用聊天 Key。' };
}

function searchPolicy(mode, hint, extra = {}) {
  return {
    mode,
    hint,
    locked: false,
    uiApiEnabled: false,
    nativeWebSearch: false,
    nativeReadUrl: false,
    ...extra,
  };
}

function followSearch(rt, websearch = {}, settings = {}) {
  const official = officialChat(rt.baseUrl);
  const currentModel = String(rt.model || '').trim().toLowerCase();
  if (official && rt.provider === official.provider) {
    const provider = official.provider;
    if (provider === 'deepseek' && currentModel === 'deepseek-flash') {
      const hint = 'DeepSeek Flash 使用原生联网和读链接；独立搜索 API 已锁定关闭。';
      return {
        ...websearch,
        api: { ...(websearch.api || {}), enabled: false, followChat: false, providers: [] },
        searchPolicy: searchPolicy('deepseek-native', hint, {
          provider,
          locked: true,
          uiApiEnabled: false,
          nativeWebSearch: true,
          nativeReadUrl: true,
        }),
        followHint: hint,
      };
    }
    if (provider === 'deepseek') {
      const hint = 'DeepSeek V4 Pro 没有原生搜索，已锁定为跟随主模型调用 DeepSeek 搜索 API。';
      return {
        ...websearch,
        api: { ...(websearch.api || {}), enabled: true, followChat: true, providers: ['deepseek'] },
        deepseek: { ...(websearch.deepseek || {}), apiKey: rt.apiKey, model: rt.model, baseUrl: official.origin },
        searchPolicy: searchPolicy('deepseek-api', hint, {
          provider,
          locked: true,
          uiApiEnabled: true,
        }),
        followHint: hint,
      };
    }
    if (provider === 'qwen' && qwenNativeSearchModel(rt.model)) {
      const hint = `千问 ${rt.model} 使用官方联网搜索；独立搜索 API 已锁定关闭。`;
      return {
        ...websearch,
        // 千问当前通过 DashScope 服务端搜索生成取得来源，不能把模型正文里的
        // 自由链接当证据。界面上这仍显示为“关闭独立搜索 API”，由能力策略托管。
        api: { ...(websearch.api || {}), enabled: true, followChat: true, providers: ['qwen'] },
        qwen: { ...(websearch.qwen || {}), apiKey: rt.apiKey, model: rt.model, baseUrl: official.origin },
        searchPolicy: searchPolicy('qwen-native', hint, {
          provider,
          locked: true,
          uiApiEnabled: false,
          nativeWebSearch: true,
          // 官方公开接口暂没有与 DeepSeek `deepseek_read_url` 等价的读链接工具；
          // 链接仍由本地读取，避免假装支持不存在的原生能力。
          nativeReadUrl: false,
        }),
        followHint: hint,
      };
    }
  }

  // 其他主模型不搬主模型 Key。只有明确开启跟随，且用户以前存过 DS/千问
  // 官方 Key 时，才把它们当作搜索侧车；否则保留原手动搜索配置。
  if (websearch.api?.followChat === true) {
    const keys = settings.keys || {};
    const deepseekKey = String(keys.deepseek || '').trim();
    if (deepseekKey) {
      const hint = '当前主模型没有原生搜索，已自动使用 DeepSeek 搜索作为侧车。';
      return {
        ...websearch,
        api: { ...(websearch.api || {}), enabled: true, providers: ['deepseek'] },
        deepseek: { apiKey: deepseekKey, model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' },
        searchPolicy: searchPolicy('deepseek-api', hint, { provider: 'deepseek' }),
        followHint: hint,
      };
    }
    const qwenKey = String(keys.qwen || '').trim();
    if (qwenKey) {
      const hint = '当前主模型没有原生搜索，已自动使用千问官方搜索作为侧车。';
      return {
        ...websearch,
        api: { ...(websearch.api || {}), enabled: true, providers: ['qwen'] },
        qwen: { apiKey: qwenKey, model: 'qwen3.8-flash', baseUrl: 'https://dashscope.aliyuncs.com' },
        searchPolicy: searchPolicy('qwen-native', hint, { provider: 'qwen', nativeWebSearch: true }),
        followHint: hint,
      };
    }
  }

  const manualHint = '当前接口没有原生搜索；按搜索 API 配置执行，失败后回退本地 Bing/360。';
  return {
    ...websearch,
    searchPolicy: searchPolicy(websearch.api?.enabled === true ? 'search-api' : 'local', manualHint),
    followHint: manualHint,
  };
}

module.exports = { officialChat, qwenNativeSearchModel, followVoice, followSearch };
