'use strict';

/**
 * 发送能力。
 *
 * 插件要发消息只能排队到宿主的发送通道（桥接来领）：kind='plugin' 会带上
 * 插件 id + 安装包摘要，撤销授权后队列里未发出的任务会被取消、已领取的标未确认。
 * 返回 queued 只代表「已排队」，不是微信已送达；插件不得把它当送达证据。
 *
 * 语音发送只在这里用 delivery:'voice' 表达，队列项交给宿主发送通道处理，
 * 不另开一项能力（否则「发语音」会绕过发送队列的授权与额度语义）。
 *
 * 发言范围（禁言 / 白名单）不在能力里另判一套：排进队列不等于能发，桥接真正发送前
 * 用 src/core/wechatSendPolicy 的同一个规则核对；这里只保留插件身份（必须有插件上下文）。
 *
 * message.submit@1 保持注册表里的 enabled:false：它是已发布协议里的保留能力，
 * 故意不实现，插件调用时由分发层直接报 host_capability_disabled。
 */

const { error, text } = require('./helpers');
const { capturePluginAuthorization } = require('../pluginTaskAuthorization');
const { resolveCoverArtifact } = require('../coverArtifact');
const stickers = require('../../adapters/stickers');
const remoteImage = require('../remoteImage');
const crypto = require('node:crypto');
const path = require('node:path');

const MAX_TEXT = 16000;

function create(runtime) {
  return {
    'message.status@1': (input, plugin) => {
      const owner = capturePluginAuthorization(plugin);
      // 只查同一安装和授权代次的任务；不存在与不属于调用者统一返回 unknown。
      const item = (runtime.reminders.items || []).find(row => row.id === input.id && row.kind === 'plugin'
        && row.pluginId === owner.pluginId && row.pluginHash === owner.pluginHash
        && row.pluginEpoch === owner.pluginEpoch && row.pluginAuthRevision === owner.pluginAuthRevision);
      const sticker = !item && runtime.stickerService && runtime.stickerService.jobs
        ? runtime.stickerService.jobs.get(input.id) : null;
      const ownedSticker = sticker && sticker.pluginId === owner.pluginId && sticker.pluginHash === owner.pluginHash
        && sticker.pluginEpoch === owner.pluginEpoch && sticker.pluginAuthRevision === owner.pluginAuthRevision
        ? sticker : null;
      const state = item?.status || ownedSticker?.status;
      const status = ['pending', 'retry', 'retrying'].includes(state) ? 'queued'
        : state === 'queued' || state === 'reserved' ? 'queued'
          : state === 'confirmed' ? 'done'
            : state === 'cancelled' ? 'canceled'
              : ['sending', 'done', 'failed', 'canceled', 'unconfirmed'].includes(state) ? state : 'unknown';
      const finishedAt = item?.finishedAt || ownedSticker?.at || 0;
      return { id: input.id, status, confirmed: status === 'done',
        ...(Number.isFinite(finishedAt) && finishedAt > 0 ? { finishedAt: Math.max(0, finishedAt) } : {}) };
    },
    'message.send@1': (input, plugin) => {
      // kind='plugin' 的队列项必须绑定具体插件：没有插件上下文就没有撤销依据。
      if (!plugin) throw error('plugin_required');
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw error('invalid_host_capability_input');
      const chatId = text(input.chatId, 120).trim();
      const content = String(input.text ?? '').replace(/\u0000/g, '').trim().slice(0, MAX_TEXT);
      if (!chatId || !content) throw error('invalid_host_capability_input');
      const authorization = capturePluginAuthorization(plugin);
      const item = runtime.reminders.enqueueNow({
        wxid: chatId,
        name: text(input.name, 80),
        chatType: input.chatType === 'group' ? 'group' : 'private',
        text: content,
        kind: 'plugin',
        ...authorization,
        pluginCall: 'message.send@1',
        delivery: input.delivery === 'voice' ? 'voice' : 'text',
      });
      return { id: String(item.id ?? '').slice(0, 80), status: 'queued', confirmed: false };
    },

    'message.sendCover@1': (input, plugin) => {
      if (!plugin) throw error('plugin_required');
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw error('invalid_host_capability_input');
      const chatId = text(input.chatId, 120).trim();
      const coverId = text(input.coverId, 80).trim();
      if (!chatId || !coverId) throw error('invalid_host_capability_input');
      let artifact;
      try {
        artifact = resolveCoverArtifact(runtime.config, coverId);
      } catch (failure) {
        if (failure && failure.code) throw failure;
        throw error('cover_artifact_invalid');
      }
      const authorization = capturePluginAuthorization(plugin);
      const idempotencyKey = crypto.createHash('sha256')
        .update([authorization.pluginId, authorization.pluginHash, chatId, artifact.coverId, artifact.coverSha256].join('\0'))
        .digest('hex');
      const item = runtime.reminders.enqueueNow({
        wxid: chatId,
        name: text(input.name, 80),
        chatType: input.chatType === 'group' ? 'group' : 'private',
        text: '翻唱语音',
        kind: 'plugin',
        ...authorization,
        pluginCall: 'message.sendCover@1',
        delivery: 'cover',
        coverId: artifact.coverId,
        coverArtifact: artifact.coverArtifact,
        coverSha256: artifact.coverSha256,
        coverSize: artifact.coverSize,
        idempotencyKey,
      });
      return { id: String(item.id ?? '').slice(0, 80), status: 'queued', confirmed: false };
    },

    'message.sendImage@1': async (input, plugin) => {
      if (!plugin) throw error('plugin_required');
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw error('invalid_host_capability_input');
      const chatId = text(input.chatId, 120).trim();
      if (!chatId) throw error('invalid_host_capability_input');
      const localFile = text(input.file, 400).trim();
      if (localFile) {
        const authorization = capturePluginAuthorization(plugin);
        const item = runtime.stickerService.enqueueFile(localFile, chatId, text(input.name, 80),
          { ...authorization, pluginCall: 'message.sendImage@1' });
        return { id: String(item.id ?? '').slice(0, 80), status: 'queued', confirmed: false };
      }
      let image;
      try {
        image = await remoteImage.fetchImage(input.url, { fetchImpl: runtime.fetchImpl || globalThis.fetch });
      } catch (failure) {
        if (failure?.code) throw failure;
        throw error('image_download_failed');
      }
      const root = stickers.stickerDir(runtime.config, runtime.config.root);
      stickers.safeDirectory(path.join(root, '梗Wiki'));
      const cachedFile = remoteImage.saveImage(root, image);
      const authorization = {
        ...capturePluginAuthorization(plugin),
        pluginCall: 'message.sendImage@1',
      };
      const item = runtime.stickerService.enqueueImage(cachedFile, text(input.name, 80) || chatId, authorization);
      return { id: String(item.id ?? '').slice(0, 80), status: 'queued', confirmed: false };
    },
  };
}

module.exports = { create, MAX_TEXT };
