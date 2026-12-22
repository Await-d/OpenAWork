/**
 * Bot 会话创建 helper（261221-Bot能力加强实施方案 · P0 / P1 / P3 共用）。
 *
 * 把「Bot 身份」统一写进 session metadata：`botId` / `botName` / `botPersona`
 * 以及绑定 `agentId` / `providerId` / `workingDirectory`。不依赖路由层，供
 * bots 路由、Bot 间请求唤醒、触发器分发等复用。
 */

import { randomUUID } from 'node:crypto';
import { sqliteRun } from '../infra/db.js';
import { composeBotSystemPrompt, logBotAudit, type BotRecord } from './bot-store.js';

export interface BotPersonaResource {
  resourceId: string;
  title: string;
  content: string;
}

export interface CreateBotChatSessionInput {
  ownerUserId: string;
  bot: BotRecord;
  title?: string;
  /** 审计 detail 中的来源标记（例如 web-home / bot-request / github / webhook）。 */
  source: string;
  /** 是否写 bot_ask 审计（默认 true）。 */
  audit?: boolean;
  /** 附加到 metadata 的额外字段（例如 botGroupId 等）。 */
  extraMetadata?: Record<string, unknown>;
}

export function buildBotPersona(bot: BotRecord): BotPersonaResource {
  return {
    resourceId: `bot:${bot.id}`,
    title: bot.name,
    content: composeBotSystemPrompt(bot),
  };
}

export function createBotChatSession(input: CreateBotChatSessionInput): string {
  const sessionId = randomUUID();
  const metadata: Record<string, unknown> = {
    botId: input.bot.id,
    botName: input.bot.name,
    botPersona: buildBotPersona(input.bot),
    ...(input.bot.workspaceRoot ? { workingDirectory: input.bot.workspaceRoot } : {}),
    ...(input.bot.agentId ? { agentId: input.bot.agentId } : {}),
    ...(input.bot.providerId ? { providerId: input.bot.providerId } : {}),
    ...(input.extraMetadata ?? {}),
  };
  sqliteRun(
    'INSERT INTO sessions (id, user_id, title, messages_json, state_status, metadata_json) VALUES (?, ?, ?, ?, ?, ?)',
    [
      sessionId,
      input.ownerUserId,
      input.title ?? `与 ${input.bot.name} 的对话`,
      '[]',
      'idle',
      JSON.stringify(metadata),
    ],
  );
  if (input.audit !== false) {
    logBotAudit({
      action: 'bot_ask',
      botId: input.bot.id,
      ownerUserId: input.ownerUserId,
      sessionId,
      summary: `为 Bot「${input.bot.name}」创建会话`,
      detail: `source=${input.source}`,
      actorUserId: input.ownerUserId,
    });
  }
  return sessionId;
}
