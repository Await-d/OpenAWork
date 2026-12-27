import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { sqliteAll, sqliteGet, sqliteRun } from '../infra/db.js';
import { describeError, logGatewayError } from '../infra/gateway-logger.js';
import { listSessionMessagesV2 } from '../message/message-v2-adapter.js';
import { startRequestWorkflow } from '../runtime/request-workflow.js';
import { runSessionInBackground } from '../routes/stream-runtime.js';
import { stopAnyInFlightStreamRequestForSession } from '../routes/stream-cancellation.js';
import {
  listPendingPermissionSummaries,
  resolveEarliestPendingExpiry,
} from '../permission/permission-pending-store.js';
import { AutoReplyPipeline } from './auto-reply.js';
import { extractChannelReplyText } from './channel-reply-text.js';
import { recordChannelMessage } from './channel-message-cache.js';
import { resolveChannelMemberAcl } from './channel-member-acl.js';
import { runWithChannelActorPolicy } from './channel-actor-scope.js';
import { buildNoTextReplyMessage, buildPermissionPendingMessage } from './channel-localization.js';
import { normalizeChannelReplyLanguage } from './channel-reply-language.js';
import { buildChannelSessionKey, upsertChannelSession } from './channel-session-store.js';
import {
  deleteChannelHealthRecord,
  markChannelSessionHealthy,
  recordChannelHealthIssue,
  recordChannelRunFailure,
} from './channel-error-store.js';
import {
  compactChannelConversation,
  getChannelUsageStats,
  resetChannelConversation,
} from './channel-sessions.js';
import { listChannelConversations } from './channel-conversations.js';
import { createPartialTextQueue } from './partial-text-queue.js';
import { resolveSendableChannel } from './channel-access.js';
import {
  authorizeBotAsk,
  bindBotToSession,
  findBotForChannelInbound,
  logBotAudit,
  type BotRecord,
} from '../bot/bot-store.js';
import { registerChannelInboundRoutes } from './channel-inbound-route.js';
import { CHANNEL_DESCRIPTORS } from './descriptors.js';
import { createDingTalkService } from './dingtalk.js';
import { discordFactory } from './discord.js';
import { createFeishuService } from './feishu.js';
import { channelManager } from './manager.js';
import { registerWeixinLoginRoutes } from './weixin-login-route.js';
import { slackFactory } from './slack.js';
import { telegramFactory } from './telegram.js';
import { weComFactory } from './wecom.js';
import { weixinFactory } from './weixin.js';
import { whatsAppFactory } from './whatsapp.js';
import { qqFactory } from './qq.js';
import { shouldHandleChannelEvent } from './subscription-filter.js';
import type { ChannelDiagnostics, ChannelEvent, ChannelInstance } from './types.js';
import { channelLogInfo, channelLogWarn, summarizeChannelEvent } from './channel-log.js';
import {
  parseDingTalkInboundMessage,
  parseDiscordInboundMessage,
  parseFeishuInboundMessage,
  parseQQInboundMessage,
  parseSlackInboundMessage,
  parseTelegramInboundMessage,
  parseWeComInboundMessage,
  parseWeixinInboundMessage,
  parseWhatsAppInboundMessage,
} from './inbound-parsers.js';
import {
  CHANNELS_SETTINGS_KEY,
  channelCreateSchema,
  channelUpdateSchema,
  createChannelInstance,
  materializeStoredChannels,
} from './channel-config.js';

interface UserSettingRow {
  user_id?: string;
  value: string;
}

const channels = new Map<string, ChannelInstance>();
const channelSendBodySchema = z.object({
  chatId: z.string().min(1),
  content: z.string().min(1),
});
const channelConversationsQuerySchema = z.object({
  limit: z.coerce.number().min(1).max(100).default(20),
  offset: z.coerce.number().min(0).default(0),
});
const channelConversationCreateBodySchema = z.object({
  chatId: z.string().trim().min(1).max(200),
});
const channelRouteParamsSchema = z.object({
  id: z.string().min(1),
});

channelManager.registerFactory('telegram', telegramFactory);
channelManager.registerParser('telegram', parseTelegramInboundMessage);
channelManager.registerFactory('discord', discordFactory);
channelManager.registerParser('discord', parseDiscordInboundMessage);
channelManager.registerFactory('slack', slackFactory);
channelManager.registerParser('slack', parseSlackInboundMessage);
channelManager.registerFactory('wecom', weComFactory);
channelManager.registerParser('wecom', parseWeComInboundMessage);
channelManager.registerFactory('weixin', weixinFactory);
channelManager.registerParser('weixin', parseWeixinInboundMessage);
channelManager.registerFactory('whatsapp', whatsAppFactory);
channelManager.registerParser('whatsapp', parseWhatsAppInboundMessage);
channelManager.registerFactory('qq', qqFactory);
channelManager.registerParser('qq', parseQQInboundMessage);
channelManager.registerFactory('feishu', (instance, notify) =>
  createFeishuService(instance, notify),
);
channelManager.registerParser('feishu', parseFeishuInboundMessage);
channelManager.registerFactory('dingtalk', (instance, notify) =>
  createDingTalkService(instance, notify),
);
channelManager.registerParser('dingtalk', parseDingTalkInboundMessage);

const autoReply = new AutoReplyPipeline({
  resolveChannel: (pluginId: string) => channels.get(pluginId),
  commandActions: {
    compactConversation: compactChannelConversation,
    getUsageStats: getChannelUsageStats,
    resetConversation: resetChannelConversation,
  },
  onAgentRun: async ({
    inputParts,
    message,
    pluginId,
    chatId,
    messageId,
    onPartialText,
    senderId,
    senderName,
    signal,
  }) => {
    const channel = channels.get(pluginId);
    if (!channel?.ownerUserId) {
      // 连会话归属都拿不到时无处落 message_v2（没有 sessionId/userId），
      // 但仍要留下频道级痕迹 —— 否则这条消息彻底消失且无任何线索。
      recordChannelHealthIssue({
        channelId: pluginId,
        message: 'Channel owner is missing for auto reply session',
        ...(channel ? { channelType: channel.type } : {}),
        source: 'channel_run',
      });
      throw new Error('Channel owner is missing for auto reply session');
    }
    // 闭包（下方 run 回调）内的类型收窄不会保留，这里提取成局部常量。
    const channelOwnerUserId = channel.ownerUserId;
    const memberAcl = resolveChannelMemberAcl(channel, {
      platformUserId: senderId,
      senderName,
    });

    // Bot 路由（BOT-02）：命中的渠道触发器按 who-can-ask 规则鉴权；拒绝也写审计，
    // 未命中任何 Bot 时保持既有渠道会话行为完全不变。
    const botMatch = findBotForChannelInbound({
      ownerUserId: channelOwnerUserId,
      channelId: pluginId,
      chatId,
      message,
    });
    let routedBot: BotRecord | null = null;
    if (botMatch) {
      const auth = authorizeBotAsk({ bot: botMatch.bot, actor: memberAcl.actor });
      if (!auth.allowed) {
        logBotAudit({
          action: 'bot_denied',
          botId: botMatch.bot.id,
          ownerUserId: channelOwnerUserId,
          summary: `拒绝 ${senderName} 触发 Bot ${botMatch.bot.name}`,
          detail: `channel=${pluginId} chat=${chatId} platformUserId=${senderId} reason=${auth.reason}`,
          actorUserId: memberAcl.actor.userId ?? null,
          actorEmail: senderId,
        });
        throw new Error(`Bot「${botMatch.bot.name}」未授权当前用户触发（${auth.reason}）。`);
      }
      routedBot = botMatch.bot;
    }

    let sessionId: string;
    try {
      sessionId = upsertChannelSession({
        chatId,
        actor: memberAcl.actor,
        channel: memberAcl.effectiveChannel,
        currentMessageId: messageId,
        sessionKey: buildChannelSessionKey(pluginId, chatId),
        userId: channel.ownerUserId,
      });
      if (routedBot) {
        bindBotToSession({
          bot: routedBot,
          sessionId,
          userId: channelOwnerUserId,
        });
        logBotAudit({
          action: 'bot_ask',
          botId: routedBot.id,
          ownerUserId: channelOwnerUserId,
          sessionId,
          summary: `${senderName} 触发 Bot ${routedBot.name}`,
          detail: `channel=${pluginId} chat=${chatId} platformUserId=${senderId}`,
          actorUserId: memberAcl.actor.userId ?? null,
          actorEmail: senderId,
        });
      }
    } catch (error) {
      recordChannelHealthIssue({
        channelId: pluginId,
        channelType: channel.type,
        message: `创建/复用渠道会话失败：${error instanceof Error ? error.message : String(error)}`,
        ownerUserId: channel.ownerUserId,
        source: 'channel_run',
        ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
      });
      throw error;
    }
    const clientRequestId = randomUUID();
    let partialText = '';
    // 部分更新是装饰性的流式中间态，失败绝不能回退一次已成功完成的运行。
    // 串行队列内部已吞掉单次失败，flush() 恒 resolve。详见 partial-text-queue.ts。
    const partialUpdates = createPartialTextQueue({
      onPartialText,
      onError: (err) => {
        console.warn('[channels] 部分流式更新发送失败（忽略，不影响最终回复）', {
          pluginId,
          error: err instanceof Error ? err.message : String(err),
        });
      },
    });

    // 渠道插话：更新的入站消息到达时 auto-reply 会 abort 本轮的 signal。这里把它接到
    // 网关「停止本会话在途轮次」的入口上 —— 必须走注册表（那边持有真正的
    // AbortController，并会 `await` 本轮 settle），否则这一轮的运行锁不释放，紧接着
    // 启动的新一轮会撞 `SESSION_ALREADY_RUNNING`。作用域被会话 + 归属用户限定。
    const onInterrupt = (): void => {
      void stopAnyInFlightStreamRequestForSession({
        sessionId,
        userId: channelOwnerUserId,
        reason: 'user_aborted',
      }).catch((error: unknown) => {
        logGatewayError('[channels] 打断在途轮次失败', {
          pluginId,
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    };
    signal?.addEventListener('abort', onInterrupt, { once: true });
    if (signal?.aborted) {
      // 监听注册与内核轮次登记之间有窗口（更新的消息恰在这几毫秒里到达）。此刻
      // `onInterrupt` 查不到在途 entry，也就无法取消；直接不发起这一轮 ——
      // auto-reply 会因自身 signal 已 abort 丢弃返回值，紧接着处理最新那条。
      signal.removeEventListener('abort', onInterrupt);
      channelLogInfo('channel run skipped: interrupted before start', { pluginId, sessionId });
      return '';
    }

    let result: Awaited<ReturnType<typeof runSessionInBackground>>;
    try {
      result = await runWithChannelActorPolicy(
        {
          permissions: memberAcl.actor.permissions,
          toolAllowlist: memberAcl.actor.toolAllowlist,
        },
        () =>
          runSessionInBackground({
            sessionId,
            userId: channelOwnerUserId,
            requestData: {
              clientRequestId,
              displayMessage: message,
              ...(routedBot?.agentId ? { agentId: routedBot.agentId } : {}),
              ...(routedBot?.providerId ? { providerId: routedBot.providerId } : {}),
              ...(inputParts && inputParts.length > 0 ? { inputParts } : {}),
              message,
            },
            writeChunk: (chunk) => {
              if (chunk.type !== 'text_delta') {
                return;
              }

              partialText += chunk.delta;
              partialUpdates.push(partialText);
            },
          }),
      );
    } catch (error) {
      // 内核以**抛异常**（而非返回 `stopReason: 'error'`）结束：基础设施 / 未预期故障。
      // 这条路径此前只被 auto-reply 打一行 warn + 回一条 IM —— 排障页完全看不到，
      // 重启后连「这条消息为什么没回」都无从回答。与返回值分支同策略：先落库再抛。
      // 用户主动停止不算故障，不落错误留痕。
      const isCancellation = error instanceof Error && error.name === 'AbortError';
      if (!isCancellation) {
        const described = describeError(error);
        const failureMessage = described.errorMessage.trim() || '模型服务内部错误，请稍后重试';
        recordChannelRunFailure({
          channelId: pluginId,
          clientRequestId,
          code: 'CHANNEL_RUN_FAILED',
          errorCode: 'STREAM_ERROR',
          message: failureMessage,
          detail: `错误类型：${described.errorName}\n错误信息：${failureMessage}`,
          sessionId,
          userId: channel.ownerUserId,
          userMessageText: message,
          ...(described.errorStack ? { stack: described.errorStack } : {}),
        });
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', onInterrupt);
    }

    await partialUpdates.flush();

    if (result.statusCode >= 400 || result.stopReason === 'error') {
      const errorSummary = result.errorSummary?.trim() || '';
      // `errorDetail` 是内核给的技术详情（上游错误码 / HTTP 状态 / 原始错误）；
      // `errorSummary` 可能只是面向用户的单行摘要，两者都要留，缺一不可。
      const errorDetail = result.errorDetail?.trim() || '';
      // 错误码对齐内核 `STREAM_ERROR_MESSAGES` / `createStreamErrorChunk` 的词表，
      // 让落库后的 `[错误: CODE]` 前缀能被同一个解析器还原成错误卡片。
      const code = result.statusCode === 409 ? 'SESSION_ALREADY_RUNNING' : 'CHANNEL_RUN_FAILED';
      const errorMessage =
        errorSummary || `Channel session ${sessionId} failed (${result.statusCode})`;
      // 内核连摘要都没给（early-return / 基础设施失败）时，至少留下状态码与终态，
      // 否则审计行会退化成一条「没有原因」的记录。
      const resolvedDetail =
        errorDetail ||
        errorSummary ||
        `HTTP 状态：${result.statusCode}${
          result.stopReason ? `；stopReason：${result.stopReason}` : ''
        }`;
      // 先落库再抛：抛错只是把失败转成 IM 回复，落库才是给排查留的证据。
      // 内核已在用户消息落库之后失败的，消息由内核写；在此之前 early-return 的
      // （会话占用 409、模型绑定不可用），user + error 消息由这里补齐。
      recordChannelRunFailure({
        channelId: pluginId,
        clientRequestId,
        code,
        message: errorMessage,
        sessionId,
        userId: channel.ownerUserId,
        detail: resolvedDetail,
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        userMessageText: message,
      });
      throw new Error(errorMessage);
    }

    // 一轮跑通即视为恢复：否则 `sessions.last_error` 会永久钉住，让
    // `findReusableChannelSession` 把刚成功的会话误判为不可复用。
    markChannelSessionHealthy({ sessionId, userId: channel.ownerUserId });

    // `tool_permission` 不是失败：状态码 200、会话已标记健康，但这一轮**停在等审批**。
    // 渠道里此前对这种情况完全静默（只回「未生成文本」），用户既不知道发生了什么，
    // 也不知道该到 Web / 桌面端批准。审批仍然只认带鉴权的端（群里回「同意」无效），
    // 因此这里能做的、也必须做的是：把「在等谁做什么」讲清楚。
    if (result.stopReason === 'tool_permission') {
      const pendingPermissions = listPendingPermissionSummaries(sessionId);
      const pendingNotice = buildPermissionPendingMessage(
        normalizeChannelReplyLanguage(channel.replyLanguage),
        {
          toolNames: pendingPermissions.map((entry) => entry.toolName),
          // 「还有多久失效」是用户决定「现在批还是回头再说」的关键信息。
          expiresAt: resolveEarliestPendingExpiry(pendingPermissions),
        },
      );
      // 不支持流式的渠道从不发送中间态：模型在暂停前说的话只存在于 `partialText`，
      // 直接把它替换成提示等于丢掉这段内容（流式渠道 finish 会整体替换，故两者一致）。
      const leadingText = partialText.trim();
      return leadingText.length > 0 ? `${leadingText}\n\n${pendingNotice}` : pendingNotice;
    }

    const latestAssistantMessage = listSessionMessagesV2({
      sessionId,
      userId: channel.ownerUserId,
    })
      .filter((entry) => entry.role === 'assistant' && entry.clientRequestId === clientRequestId)
      .at(-1);
    // 只取 `text` 片段：`extractMessageText` 会把 reasoning / 工具入参与输出一起拉平，
    // 直接回给 IM 等于把思维链贴进聊天窗口。见 channel-reply-text.ts。
    const assistantText = extractChannelReplyText(latestAssistantMessage) || partialText.trim();

    if (assistantText.length > 0) {
      return assistantText;
    }

    return buildNoTextReplyMessage(normalizeChannelReplyLanguage(channel.replyLanguage));
  },
});

function notifyChannel(event: ChannelEvent): void {
  const channel = channels.get(event.pluginId);
  channelLogInfo('notify channel event', summarizeChannelEvent(event));
  if (event.type === 'message') {
    recordChannelMessage(event.pluginId, event.message);
  }

  if (!shouldHandleChannelEvent(channel, event)) {
    channelLogInfo('channel event filtered by subscription/settings', summarizeChannelEvent(event));
    return;
  }

  void autoReply.handle(event);
}

const parseStoredJson = (value: string | undefined): unknown => {
  if (!value) {
    return null;
  }

  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
};

const readStoredChannels = (userId: string): ChannelInstance[] => {
  const row = sqliteGet<UserSettingRow>(
    `SELECT value FROM user_settings WHERE user_id = ? AND key = ?`,
    [userId, CHANNELS_SETTINGS_KEY],
  );
  return materializeStoredChannels(parseStoredJson(row?.value), userId);
};

const writeStoredChannels = (userId: string, nextChannels: ChannelInstance[]): void => {
  sqliteRun(
    `INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    [userId, CHANNELS_SETTINGS_KEY, JSON.stringify(nextChannels)],
  );
};

const syncChannelCache = (userId: string, nextChannels: ChannelInstance[]): void => {
  const nextIds = new Set(nextChannels.map((channel) => channel.id));
  for (const [id, channel] of channels.entries()) {
    if (channel.ownerUserId === userId && !nextIds.has(id)) {
      channels.delete(id);
    }
  }

  for (const channel of nextChannels) {
    channels.set(channel.id, channel);
  }
};

const resolveUserChannels = (userId: string): ChannelInstance[] => {
  const storedChannels = readStoredChannels(userId);
  syncChannelCache(userId, storedChannels);
  return storedChannels;
};

export function resolveAnyChannel(channelId: string): ChannelInstance | null {
  const cached = channels.get(channelId);
  if (cached) {
    return cached;
  }

  const rows = sqliteAll<UserSettingRow>(`SELECT user_id, value FROM user_settings WHERE key = ?`, [
    CHANNELS_SETTINGS_KEY,
  ]);
  for (const row of rows) {
    if (!row.user_id) {
      continue;
    }
    const storedChannels = materializeStoredChannels(parseStoredJson(row.value), row.user_id);
    syncChannelCache(row.user_id, storedChannels);
    const found = storedChannels.find((channel) => channel.id === channelId);
    if (found) {
      return found;
    }
  }

  return null;
}

const toConnectionStatus = (channelId: string): 'connected' | 'disconnected' | 'error' => {
  const status = channelManager.getStatus(channelId);
  if (status === 'running') {
    return 'connected';
  }

  if (status === 'error') {
    return 'error';
  }

  return 'disconnected';
};

const serializeChannel = (
  instance: ChannelInstance,
  options?: {
    errorMessage?: string;
    statusOverride?: 'connected' | 'disconnected' | 'error';
  },
): ChannelInstance & {
  diagnostics: ChannelDiagnostics;
  errorMessage?: string;
  status: 'connected' | 'disconnected' | 'error';
} => ({
  ...instance,
  diagnostics: channelManager.getDiagnostics(instance.id),
  status: options?.statusOverride ?? toConnectionStatus(instance.id),
  ...(options?.errorMessage ? { errorMessage: options.errorMessage } : {}),
});

/** 渠道自启动最长等待外部连接的时间；超时只放弃本次自启动，不阻塞网关 listen。 */
const CHANNEL_AUTOSTART_TIMEOUT_MS = 15_000;

export async function autoStartConfiguredChannels(
  onError?: (channel: ChannelInstance, error: unknown) => void,
): Promise<void> {
  const rows = sqliteAll<UserSettingRow>(`SELECT user_id, value FROM user_settings WHERE key = ?`, [
    CHANNELS_SETTINGS_KEY,
  ]);

  for (const row of rows) {
    const userId = row.user_id;
    if (!userId) {
      continue;
    }

    const storedChannels = materializeStoredChannels(parseStoredJson(row.value), userId);
    syncChannelCache(userId, storedChannels);

    for (const channel of storedChannels) {
      if (!channel.enabled || !channel.features?.autoStart) {
        continue;
      }

      // 外部渠道服务偶发不返回；无超时会把整个 boot 卡在 listen 之前。
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          channelManager.startPlugin(channel, notifyChannel),
          new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(
              () =>
                reject(
                  new Error(`渠道 ${channel.id} 启动超时（${CHANNEL_AUTOSTART_TIMEOUT_MS}ms）`),
                ),
              CHANNEL_AUTOSTART_TIMEOUT_MS,
            );
          }),
        ]);
      } catch (error) {
        onError?.(channel, error);
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
      }
    }
  }
}

export async function channelRoutes(app: FastifyInstance): Promise<void> {
  await registerWeixinLoginRoutes(app);
  await registerChannelInboundRoutes(app, {
    resolveChannel: resolveAnyChannel,
    parseMessage: (type, raw, channel) => channelManager.parseMessage(type, raw, { channel }),
    notifyChannel,
    enrichInboundMessage: async ({ channel, message }) => {
      const service = channelManager.getService(channel.id);
      if (!service?.enrichInboundMessage) {
        return message;
      }
      try {
        return await service.enrichInboundMessage(message);
      } catch (error) {
        channelLogWarn('inbound media enrich failed', {
          channelId: channel.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return message;
      }
    },
    recordInboundDiagnostic: (input) => channelManager.recordInboundDiagnostic(input),
  });

  app.get(
    '/channels/descriptors',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'channel.list-descriptors');
      step.succeed(undefined, { count: CHANNEL_DESCRIPTORS.length });
      return reply.send({ descriptors: CHANNEL_DESCRIPTORS });
    },
  );

  app.get(
    '/channels',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'channel.list');
      const user = request.user as JwtPayload;
      const list = resolveUserChannels(user.sub).map((channel) => serializeChannel(channel));
      step.succeed(undefined, { count: list.length });
      return reply.send({ channels: list });
    },
  );

  app.post(
    '/channels',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'channel.create');
      const user = request.user as JwtPayload;
      const body = channelCreateSchema.safeParse(request.body);
      if (!body.success) {
        step.fail('invalid input');
        return reply.status(400).send({ error: body.error.issues });
      }

      const stored = resolveUserChannels(user.sub);
      const instance = createChannelInstance({ ...body.data, id: undefined }, user.sub);
      const nextChannels = [...stored, instance];
      writeStoredChannels(user.sub, nextChannels);
      syncChannelCache(user.sub, nextChannels);

      let startErrorMessage: string | undefined;
      if (instance.enabled && instance.features?.autoStart) {
        try {
          await channelManager.startPlugin(instance, notifyChannel);
        } catch (error) {
          startErrorMessage = error instanceof Error ? error.message : String(error);
        }
      }

      step.succeed(undefined, { channelId: instance.id });
      return reply.status(201).send({
        channel: serializeChannel(instance, {
          errorMessage: startErrorMessage,
          statusOverride: startErrorMessage ? 'error' : undefined,
        }),
      });
    },
  );

  app.put(
    '/channels/:id',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      const { step } = startRequestWorkflow(request, 'channel.update', undefined, {
        channelId: id,
      });
      const user = request.user as JwtPayload;
      const body = channelUpdateSchema.safeParse(request.body);
      if (!body.success) {
        step.fail('invalid input');
        return reply.status(400).send({ error: body.error.issues });
      }

      const stored = resolveUserChannels(user.sub);
      const existing = stored.find((channel) => channel.id === id);
      if (!existing) {
        step.fail('channel not found');
        return reply.status(404).send({ error: 'Channel not found' });
      }

      const nextInstance = createChannelInstance({ ...body.data, id }, user.sub, existing);
      const nextChannels = stored.map((channel) => (channel.id === id ? nextInstance : channel));
      writeStoredChannels(user.sub, nextChannels);
      syncChannelCache(user.sub, nextChannels);

      const isRunning = channelManager.getStatus(id) === 'running';
      const shouldAutoStart = nextInstance.enabled && nextInstance.features?.autoStart === true;
      let updateErrorMessage: string | undefined;
      if (!nextInstance.enabled) {
        try {
          await channelManager.stopPlugin(id);
        } catch (error) {
          updateErrorMessage = error instanceof Error ? error.message : String(error);
        }
      } else if (isRunning) {
        try {
          await channelManager.restartPlugin(nextInstance, notifyChannel);
        } catch (error) {
          updateErrorMessage = error instanceof Error ? error.message : String(error);
        }
      } else if (shouldAutoStart) {
        try {
          await channelManager.startPlugin(nextInstance, notifyChannel);
        } catch (error) {
          updateErrorMessage = error instanceof Error ? error.message : String(error);
        }
      } else {
        try {
          await channelManager.stopPlugin(id);
        } catch (error) {
          updateErrorMessage = error instanceof Error ? error.message : String(error);
        }
      }

      step.succeed(undefined, { channelId: id });
      return reply.send({
        channel: serializeChannel(nextInstance, {
          errorMessage: updateErrorMessage,
          statusOverride: updateErrorMessage ? 'error' : undefined,
        }),
      });
    },
  );

  app.post(
    '/channels/:id/start',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      const { step } = startRequestWorkflow(request, 'channel.start', undefined, { channelId: id });
      const user = request.user as JwtPayload;
      const instance = resolveUserChannels(user.sub).find((channel) => channel.id === id);
      if (!instance) {
        step.fail('channel not found');
        return reply.status(404).send({ error: 'Channel not found' });
      }
      await channelManager.startPlugin(instance, notifyChannel);
      step.succeed(undefined, { channelId: id });
      return reply.send({ status: toConnectionStatus(instance.id) });
    },
  );

  app.get(
    '/channels/:id/diagnostics',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsedParams = channelRouteParamsSchema.safeParse(request.params);
      if (!parsedParams.success) {
        return reply.status(400).send({ error: 'Invalid channel id' });
      }

      const { id } = parsedParams.data;
      const { step } = startRequestWorkflow(request, 'channel.diagnostics', undefined, {
        channelId: id,
      });
      const user = request.user as JwtPayload;
      const instance = resolveUserChannels(user.sub).find((channel) => channel.id === id);
      if (!instance) {
        step.fail('channel not found');
        return reply.status(404).send({ error: 'Channel not found' });
      }

      const diagnostics = channelManager.getDiagnostics(id);
      step.succeed(undefined, { channelId: id, status: diagnostics.status });
      return reply.send({ diagnostics });
    },
  );

  app.post(
    '/channels/:id/stop',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      const { step } = startRequestWorkflow(request, 'channel.stop', undefined, { channelId: id });
      const user = request.user as JwtPayload;
      const instance = resolveUserChannels(user.sub).find((channel) => channel.id === id);
      if (!instance) {
        step.fail('channel not found');
        return reply.status(404).send({ error: 'Channel not found' });
      }

      await channelManager.stopPlugin(id);
      step.succeed(undefined, { channelId: id });
      return reply.send({ status: 'disconnected' });
    },
  );

  app.get(
    '/channels/:id/groups',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      const { step } = startRequestWorkflow(request, 'channel.list-groups', undefined, {
        channelId: id,
      });
      const user = request.user as JwtPayload;
      const instance = resolveUserChannels(user.sub).find((channel) => channel.id === id);
      if (!instance) {
        step.fail('channel not found');
        return reply.status(404).send({ error: 'Channel not found' });
      }

      const service = channelManager.getService(id);
      const isRunning = channelManager.getStatus(id) === 'running' && Boolean(service?.isRunning());
      if (!isRunning || !service) {
        step.fail('channel service not running');
        return reply.status(409).send({ error: 'Channel service not running' });
      }

      const groups = await service.listGroups();
      step.succeed(undefined, { channelId: id, count: groups.length });
      return reply.send({ groups });
    },
  );

  app.get(
    '/channels/:id/conversations',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsedParams = channelRouteParamsSchema.safeParse(request.params);
      if (!parsedParams.success) {
        return reply.status(400).send({ error: 'Invalid channel id' });
      }

      const { id } = parsedParams.data;
      const { step } = startRequestWorkflow(request, 'channel.list-conversations', undefined, {
        channelId: id,
      });
      const parsedQuery = channelConversationsQuerySchema.safeParse(request.query);
      if (!parsedQuery.success) {
        step.fail('invalid input');
        return reply.status(400).send({ error: 'Invalid input', issues: parsedQuery.error.issues });
      }

      const user = request.user as JwtPayload;
      const instance = resolveUserChannels(user.sub).find((channel) => channel.id === id);
      if (!instance) {
        step.fail('channel not found');
        return reply.status(404).send({ error: 'Channel not found' });
      }

      const conversations = listChannelConversations({
        channel: instance,
        limit: parsedQuery.data.limit,
        offset: parsedQuery.data.offset,
        userId: user.sub,
      });
      step.succeed(undefined, { channelId: id, count: conversations.length });
      return reply.send({ conversations });
    },
  );

  app.post(
    '/channels/:id/conversations',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsedParams = channelRouteParamsSchema.safeParse(request.params);
      if (!parsedParams.success) {
        return reply.status(400).send({ error: 'Invalid channel id' });
      }

      const { id } = parsedParams.data;
      const { step } = startRequestWorkflow(request, 'channel.create-conversation', undefined, {
        channelId: id,
      });
      const parsedBody = channelConversationCreateBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        step.fail('invalid input');
        return reply.status(400).send({ error: 'Invalid input', issues: parsedBody.error.issues });
      }

      const user = request.user as JwtPayload;
      const instance = resolveUserChannels(user.sub).find((channel) => channel.id === id);
      if (!instance) {
        step.fail('channel not found');
        return reply.status(404).send({ error: 'Channel not found' });
      }

      const { chatId } = parsedBody.data;
      const sessionId = upsertChannelSession({
        chatId,
        channel: instance,
        sessionKey: buildChannelSessionKey(instance.id, chatId),
        userId: user.sub,
      });
      step.succeed(undefined, { channelId: id, sessionId });
      return reply.send({ sessionId });
    },
  );

  app.delete(
    '/channels/:id',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      const { step } = startRequestWorkflow(request, 'channel.delete', undefined, {
        channelId: id,
      });
      const user = request.user as JwtPayload;
      const stored = resolveUserChannels(user.sub);
      const existing = stored.find((channel) => channel.id === id);
      if (!existing) {
        step.fail('channel not found');
        return reply.status(404).send({ error: 'Channel not found' });
      }

      await channelManager.stopPlugin(id);
      const nextChannels = stored.filter((channel) => channel.id !== id);
      writeStoredChannels(user.sub, nextChannels);
      syncChannelCache(user.sub, nextChannels);
      // 频道没了，它的健康留痕也失去归属。`owner_user_id` 的外键只在频道归属
      // 恰好是该用户时才级联清理，这里显式删除，避免按 id 重建的同名频道继承
      // 上一世的历史错误。
      deleteChannelHealthRecord(id);
      step.succeed(undefined, { channelId: id });
      return reply.status(204).send();
    },
  );

  app.post(
    '/channels/:id/send',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      const { step } = startRequestWorkflow(request, 'channel.send', undefined, { channelId: id });
      const user = request.user as JwtPayload;
      const parsedBody = channelSendBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        step.fail('invalid input');
        return reply.status(400).send({ error: 'Invalid input', issues: parsedBody.error.issues });
      }

      const stored = resolveUserChannels(user.sub);
      const service = channelManager.getService(id);
      const isRunning = channelManager.getStatus(id) === 'running' && Boolean(service?.isRunning());
      const resolved = resolveSendableChannel(stored, id, isRunning);
      if (!resolved.ok) {
        step.fail(resolved.error);
        return reply.status(resolved.statusCode).send({ error: resolved.error });
      }

      if (!service) {
        step.fail('channel service not running');
        return reply.status(409).send({ error: 'Channel service not running' });
      }

      channelLogInfo('manual channel send requested', {
        channelId: id,
        chatId: parsedBody.data.chatId,
        contentLength: parsedBody.data.content.length,
      });
      const result = await service.sendMessage(parsedBody.data.chatId, parsedBody.data.content);
      channelLogInfo('manual channel send completed', {
        channelId: id,
        chatId: parsedBody.data.chatId,
        messageId: result.messageId,
      });
      step.succeed(undefined, { channelId: id });
      return reply.send(result);
    },
  );
}
