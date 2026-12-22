/**
 * Bot 工具 handler（P1/P4 · 261221-Bot能力加强实施方案）。
 *
 * `bot_ask` / `bot_reply` / `bot_inbox` / `bot_memory_replace` 只在 Bot 会话中可用：
 * 从当前会话 metadata 解析 `botId`，非 Bot 会话返回明确错误，避免普通会话误用。
 */

import type { ToolCallResult } from '@openAwork/agent-core';
import { applyMemoryUpkeepResult, BotAutonomyError } from '../../../bot/bot-autonomy.js';
import { getBotById } from '../../../bot/bot-store.js';
import {
  BotRequestError,
  answerBotRequest,
  createBotRequest,
  listBotRequests,
  resolveBotReference,
} from '../../../bot/bot-request-store.js';
import {
  botAskInputSchema,
  botInboxInputSchema,
  botMemoryReplaceInputSchema,
  botReplyInputSchema,
} from '../../bot-tools.js';
import type { SandboxHandlerContext } from '../context.js';
import { getSessionMetadata, getSessionOwnerUserId } from '../session-context.js';
import { formatToolInputValidationOutput } from '../whitelist.js';

interface BotSessionIdentity {
  userId: string;
  botId: string;
  /** 唤醒当前会话的 Bot 请求 id（用于把本会话发起的子请求串成真实调用链）。 */
  parentRequestId: string | null;
}

function resolveBotSession(
  sessionId: string,
): { ok: true; identity: BotSessionIdentity } | { ok: false; output: string } {
  const userId = getSessionOwnerUserId(sessionId);
  if (!userId) {
    return { ok: false, output: `Session owner not found for session ${sessionId}` };
  }
  const metadata = getSessionMetadata(sessionId);
  const rawBotId = metadata['botId'];
  const botId = typeof rawBotId === 'string' ? rawBotId.trim() : '';
  if (!botId) {
    return {
      ok: false,
      output: '当前会话不是 Bot 会话（缺少 metadata.botId），无法使用 Bot 专用工具。',
    };
  }
  const bot = getBotById(userId, botId);
  if (!bot) {
    return { ok: false, output: '当前会话绑定的 Bot 不存在或不属于当前账号。' };
  }
  if (bot.status !== 'active') {
    return {
      ok: false,
      output: `当前会话绑定的 Bot「${bot.name}」当前不可用（${bot.status}），已停用/归档的 Bot 不能使用 Bot 专用工具。`,
    };
  }
  const rawParent = metadata['botRequestId'];
  const parentRequestId =
    typeof rawParent === 'string' && rawParent.trim().length > 0 ? rawParent.trim() : null;
  return { ok: true, identity: { userId, botId: bot.id, parentRequestId } };
}

function botRequestErrorResult(
  request: SandboxHandlerContext['request'],
  error: unknown,
): ToolCallResult {
  const output =
    error instanceof BotRequestError
      ? `${error.code}: ${error.message}`
      : error instanceof Error
        ? error.message
        : String(error);
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output,
    isError: true,
    durationMs: 0,
  };
}

export async function handleBotAskTool(ctx: SandboxHandlerContext): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput } = ctx;
  const session = resolveBotSession(sessionId);
  if (!session.ok) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: session.output,
      isError: true,
      durationMs: 0,
    };
  }
  const parsed = botAskInputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: formatToolInputValidationOutput(request.toolName, parsed.error.issues),
      isError: true,
      durationMs: 0,
    };
  }
  try {
    const target = resolveBotReference({
      ownerUserId: session.identity.userId,
      reference: parsed.data.toBot,
    });
    // 被某个请求唤醒的会话：强制以唤醒请求作为父请求，模型无法通过省略或伪造 parentRequestId 绕过链深限制。
    const parentRequestId = session.identity.parentRequestId ?? parsed.data.parentRequestId;
    const result = createBotRequest({
      ownerUserId: session.identity.userId,
      fromBotId: session.identity.botId,
      toBotId: target.id,
      kind: parsed.data.kind,
      subject: parsed.data.subject,
      body: parsed.data.body,
      fromSessionId: sessionId,
      ...(parentRequestId ? { parentRequestId } : {}),
    });
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: JSON.stringify({ ok: true, duplicate: result.duplicate, request: result.request }),
      isError: false,
      durationMs: 0,
    };
  } catch (error) {
    return botRequestErrorResult(request, error);
  }
}

export async function handleBotReplyTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput } = ctx;
  const session = resolveBotSession(sessionId);
  if (!session.ok) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: session.output,
      isError: true,
      durationMs: 0,
    };
  }
  const parsed = botReplyInputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: formatToolInputValidationOutput(request.toolName, parsed.error.issues),
      isError: true,
      durationMs: 0,
    };
  }
  try {
    const result = answerBotRequest({
      ownerUserId: session.identity.userId,
      botId: session.identity.botId,
      requestId: parsed.data.requestId,
      body: parsed.data.body,
    });
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: JSON.stringify({
        ok: true,
        request: result.request,
        alreadyAnswered: result.alreadyAnswered,
      }),
      isError: false,
      durationMs: 0,
    };
  } catch (error) {
    return botRequestErrorResult(request, error);
  }
}

export async function handleBotInboxTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput } = ctx;
  const session = resolveBotSession(sessionId);
  if (!session.ok) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: session.output,
      isError: true,
      durationMs: 0,
    };
  }
  const parsed = botInboxInputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: formatToolInputValidationOutput(request.toolName, parsed.error.issues),
      isError: true,
      durationMs: 0,
    };
  }
  try {
    const requests = listBotRequests({
      ownerUserId: session.identity.userId,
      botId: session.identity.botId,
      direction: 'inbox',
      ...(parsed.data.status ? { status: parsed.data.status } : {}),
      ...(parsed.data.limit !== undefined ? { limit: parsed.data.limit } : {}),
    });
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: JSON.stringify({ ok: true, requests }),
      isError: false,
      durationMs: 0,
    };
  } catch (error) {
    return botRequestErrorResult(request, error);
  }
}

export async function handleBotMemoryReplaceTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request, sessionId, rawInput } = ctx;
  const session = resolveBotSession(sessionId);
  if (!session.ok) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: session.output,
      isError: true,
      durationMs: 0,
    };
  }
  const parsed = botMemoryReplaceInputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: formatToolInputValidationOutput(request.toolName, parsed.error.issues),
      isError: true,
      durationMs: 0,
    };
  }
  try {
    const updated = applyMemoryUpkeepResult({
      ownerUserId: session.identity.userId,
      botId: session.identity.botId,
      memory: parsed.data.memory,
      reason: parsed.data.reason?.trim() || '模型写回记忆',
    });
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: JSON.stringify({ ok: true, memory: updated.memory }),
      isError: false,
      durationMs: 0,
    };
  } catch (error) {
    const output =
      error instanceof BotAutonomyError
        ? `${error.code}: ${error.message}`
        : error instanceof Error
          ? error.message
          : String(error);
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output,
      isError: true,
      durationMs: 0,
    };
  }
}
