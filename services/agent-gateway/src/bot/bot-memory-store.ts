/**
 * Bot 记忆历史版本存储（P4 · 261221-Bot能力加强实施方案）。
 *
 * 每次自动整理 / 覆盖记忆前把旧内容写入 `bot_memory_revisions`，用于审计与 Undo。
 * 所有查询都按 `owner_user_id` 隔离，非归属 Bot / 版本一律视为不存在。
 */

import { randomUUID } from 'node:crypto';
import { sqliteAll, sqliteGet, sqliteRun } from '../infra/db.js';
import { getBotById, updateBotMemory, type BotRecord } from './bot-store.js';

/** Bot 记忆长度上限（与 routes/bots.ts 的 memoryBodySchema 保持一致）。 */
export const BOT_MEMORY_MAX_CHARS = 100_000;

export interface BotMemoryRevisionRecord {
  id: string;
  botId: string;
  ownerUserId: string;
  memory: string;
  reason: string;
  createdAt: string;
}

interface BotMemoryRevisionRow {
  id: string;
  bot_id: string;
  owner_user_id: string;
  memory: string;
  reason: string;
  created_at: string;
}

/** 记忆历史相关的可识别错误（路由层据此映射 HTTP 状态码）。 */
export class BotMemoryStoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'BotMemoryStoreError';
    this.code = code;
  }
}

function rowToRevision(row: BotMemoryRevisionRow): BotMemoryRevisionRecord {
  return {
    id: row.id,
    botId: row.bot_id,
    ownerUserId: row.owner_user_id,
    memory: row.memory,
    reason: row.reason,
    createdAt: row.created_at,
  };
}

/** 保存一条记忆历史版本；Bot 不存在或非归属时返回 null。 */
export function saveBotMemoryRevision(input: {
  ownerUserId: string;
  botId: string;
  memory: string;
  reason: string;
}): BotMemoryRevisionRecord | null {
  const bot = getBotById(input.ownerUserId, input.botId);
  if (!bot) return null;
  if (input.memory.length > BOT_MEMORY_MAX_CHARS) {
    throw new BotMemoryStoreError(
      'bot_memory_too_long',
      `Bot 记忆长度不能超过 ${BOT_MEMORY_MAX_CHARS} 字符。`,
    );
  }
  const id = randomUUID();
  sqliteRun(
    `INSERT INTO bot_memory_revisions (id, bot_id, owner_user_id, memory, reason)
     VALUES (?, ?, ?, ?, ?)`,
    [id, input.botId, input.ownerUserId, input.memory, input.reason.trim()],
  );
  const saved = getBotMemoryRevision({
    ownerUserId: input.ownerUserId,
    botId: input.botId,
    revisionId: id,
  });
  if (!saved) {
    throw new Error('写入 Bot 记忆历史后读取失败。');
  }
  return saved;
}

/** 列出某个 Bot 的记忆历史版本（最新在前），limit 上限 100。 */
export function listBotMemoryRevisions(input: {
  ownerUserId: string;
  botId: string;
  limit?: number;
}): BotMemoryRevisionRecord[] {
  const limit = Math.min(100, Math.max(1, Math.floor(input.limit ?? 20)));
  return sqliteAll<BotMemoryRevisionRow>(
    `SELECT id, bot_id, owner_user_id, memory, reason, created_at
       FROM bot_memory_revisions
      WHERE owner_user_id = ? AND bot_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?`,
    [input.ownerUserId, input.botId, limit],
  ).map(rowToRevision);
}

/** 读取单条记忆历史版本；非归属或不存在返回 null。 */
export function getBotMemoryRevision(input: {
  ownerUserId: string;
  botId: string;
  revisionId: string;
}): BotMemoryRevisionRecord | null {
  const row = sqliteGet<BotMemoryRevisionRow>(
    `SELECT id, bot_id, owner_user_id, memory, reason, created_at
       FROM bot_memory_revisions
      WHERE id = ? AND bot_id = ? AND owner_user_id = ?
      LIMIT 1`,
    [input.revisionId, input.botId, input.ownerUserId],
  );
  return row ? rowToRevision(row) : null;
}

/**
 * 把记忆恢复到指定历史版本。
 *
 * - Bot 非归属 / 不存在返回 null；
 * - 历史版本不存在或不属于该 Bot 时抛 `bot_memory_revision_not_found`；
 * - 恢复前先保存当前记忆快照（内容不同才保存），保证恢复操作本身也可 Undo；
 * - 记忆写入走 `updateBotMemory`，其内部已记录 `bot_config` 审计。
 */
export function restoreBotMemoryRevision(input: {
  ownerUserId: string;
  botId: string;
  revisionId: string;
}): BotRecord | null {
  const bot = getBotById(input.ownerUserId, input.botId);
  if (!bot) return null;
  const revision = getBotMemoryRevision(input);
  if (!revision) {
    throw new BotMemoryStoreError('bot_memory_revision_not_found', '记忆历史版本不存在。');
  }
  if (bot.memory !== revision.memory) {
    saveBotMemoryRevision({
      ownerUserId: input.ownerUserId,
      botId: input.botId,
      memory: bot.memory,
      reason: `恢复前快照：${revision.reason || '历史版本'}`,
    });
  }
  return updateBotMemory(input.ownerUserId, input.botId, revision.memory);
}
