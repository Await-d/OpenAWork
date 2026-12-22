/**
 * Bot / 数字同事产品层（BOT-01）。
 *
 * MVP 数据模型全部是独立表（`bots` / `bot_triggers` / `bot_who_can_ask`），不重造
 * 渠道、定时任务或通知中心：
 * - 渠道触发复用 `channels` 入站与 `channels/router.ts` 的 autoReply 链路；
 * - 定时触发复用 `cron_jobs` / `cronScheduler`（trigger.config.cronJobId 指向任务）；
 * - Home 的 Needs you 复用 `notifications` 的 actionable 待办；
 * - 任务列复用 POOL 的 `listTaskPool` 统一 DTO。
 *
 * 权限默认 fail-closed：创建时默认只允许 `owner`；要开放给群成员需显式配置
 * `user` / `role` / `team` / `anyone` 规则，每一次允许/拒绝都写 team_audit_logs。
 */

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sqliteAll, sqliteGet, sqliteRun } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { listNotifications, type NotificationRecord } from '../session/notification-store.js';
import { listTaskPool, type TaskPoolItem } from '../task/task-pool.js';
import { logTeamAudit } from '../team/team-audit-store.js';
import { parseSessionMetadataJson } from '../session/session-workspace-metadata.js';
import { parseBotMentions } from './bot-mention.js';

export const BOT_STATUSES = ['active', 'paused', 'archived'] as const;
export type BotStatus = (typeof BOT_STATUSES)[number];

export const BOT_TRIGGER_TYPES = ['channel', 'schedule', 'github', 'webhook'] as const;
export type BotTriggerType = (typeof BOT_TRIGGER_TYPES)[number];

export const BOT_WHO_CAN_ASK_SUBJECT_TYPES = ['owner', 'anyone', 'user', 'role', 'team'] as const;
export type BotWhoCanAskSubjectType = (typeof BOT_WHO_CAN_ASK_SUBJECT_TYPES)[number];

export const botStatusSchema = z.enum(BOT_STATUSES);
export const botTriggerTypeSchema = z.enum(BOT_TRIGGER_TYPES);
export const botWhoCanAskSubjectTypeSchema = z.enum(BOT_WHO_CAN_ASK_SUBJECT_TYPES);

export interface BotRecord {
  id: string;
  ownerUserId: string;
  name: string;
  avatar: string | null;
  purpose: string;
  persona: string;
  memory: string;
  agentId: string | null;
  providerId: string | null;
  workspaceRoot: string | null;
  status: BotStatus;
  createdAt: string;
  updatedAt: string;
}

export interface BotTriggerRecord {
  id: string;
  botId: string;
  type: BotTriggerType;
  config: Record<string, unknown>;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface BotWhoCanAskRule {
  id: number;
  botId: string;
  subjectType: BotWhoCanAskSubjectType;
  subjectId: string;
}

export interface BotHomeItem {
  kind: 'notification' | 'task' | 'session';
  id: string;
  title: string;
  status: string;
  updatedAt: string;
  sessionId: string | null;
  detail?: string;
}

export interface BotHome {
  needsYou: BotHomeItem[];
  inProgress: BotHomeItem[];
  planned: BotHomeItem[];
  closed: BotHomeItem[];
}

export interface BotAuditLogRecord {
  id: string;
  action: string;
  summary: string;
  detail: string | null;
  sessionId: string | null;
  actorUserId: string | null;
  actorEmail: string | null;
  createdAt: string;
}

interface BotRow {
  id: string;
  owner_user_id: string;
  name: string;
  avatar: string | null;
  purpose: string;
  persona: string;
  memory: string;
  agent_id: string | null;
  provider_id: string | null;
  workspace_root: string | null;
  status: BotStatus;
  created_at: string;
  updated_at: string;
}

interface BotTriggerRow {
  id: string;
  bot_id: string;
  type: BotTriggerType;
  config_json: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

interface BotWhoCanAskRow {
  id: number;
  bot_id: string;
  subject_type: BotWhoCanAskSubjectType;
  subject_id: string;
}

interface BotSessionRow {
  id: string;
  title: string | null;
  state_status: string | null;
  updated_at: string;
}

function parseJsonObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function rowToBot(row: BotRow): BotRecord {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    name: row.name,
    avatar: row.avatar,
    purpose: row.purpose,
    persona: row.persona,
    memory: row.memory,
    agentId: row.agent_id,
    providerId: row.provider_id,
    workspaceRoot: row.workspace_root,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToTrigger(row: BotTriggerRow): BotTriggerRecord {
  return {
    id: row.id,
    botId: row.bot_id,
    type: row.type,
    config: parseJsonObject(row.config_json),
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToRule(row: BotWhoCanAskRow): BotWhoCanAskRule {
  return {
    id: row.id,
    botId: row.bot_id,
    subjectType: row.subject_type,
    subjectId: row.subject_id,
  };
}

export interface BotCreateInput {
  name: string;
  avatar?: string | null;
  purpose?: string;
  persona?: string;
  memory?: string;
  agentId?: string | null;
  providerId?: string | null;
  workspaceRoot?: string | null;
  status?: BotStatus;
  whoCanAsk?: Array<{ subjectType: BotWhoCanAskSubjectType; subjectId?: string }>;
}

export function createBot(ownerUserId: string, input: BotCreateInput): BotRecord {
  const id = randomUUID();
  sqliteRun(
    `INSERT INTO bots
       (id, owner_user_id, name, avatar, purpose, persona, memory, agent_id, provider_id, workspace_root, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      ownerUserId,
      input.name,
      input.avatar ?? null,
      input.purpose ?? '',
      input.persona ?? '',
      input.memory ?? '',
      input.agentId ?? null,
      input.providerId ?? null,
      input.workspaceRoot ?? null,
      input.status ?? 'active',
    ],
  );
  const rules =
    input.whoCanAsk && input.whoCanAsk.length > 0
      ? input.whoCanAsk
      : [{ subjectType: 'owner' as const, subjectId: '' }];
  replaceBotWhoCanAsk(ownerUserId, id, rules);
  logTeamAudit({
    action: 'bot_config',
    actorUserId: ownerUserId,
    entityId: id,
    entityType: 'bot',
    summary: `创建 Bot：${input.name}`,
    userId: ownerUserId,
  });
  return getBotById(ownerUserId, id) as BotRecord;
}

export function getBotById(ownerUserId: string, botId: string): BotRecord | null {
  const row = sqliteGet<BotRow>('SELECT * FROM bots WHERE id = ? AND owner_user_id = ? LIMIT 1', [
    botId,
    ownerUserId,
  ]);
  return row ? rowToBot(row) : null;
}

export function listBots(ownerUserId: string): BotRecord[] {
  return sqliteAll<BotRow>(
    'SELECT * FROM bots WHERE owner_user_id = ? ORDER BY updated_at DESC, rowid DESC',
    [ownerUserId],
  ).map(rowToBot);
}

export interface BotUpdateInput {
  name?: string;
  avatar?: string | null;
  purpose?: string;
  persona?: string;
  memory?: string;
  agentId?: string | null;
  providerId?: string | null;
  workspaceRoot?: string | null;
  status?: BotStatus;
}

export function updateBot(
  ownerUserId: string,
  botId: string,
  patch: BotUpdateInput,
): BotRecord | null {
  const existing = getBotById(ownerUserId, botId);
  if (!existing) return null;
  sqliteRun(
    `UPDATE bots SET
       name = ?, avatar = ?, purpose = ?, persona = ?, memory = ?,
       agent_id = ?, provider_id = ?, workspace_root = ?, status = ?,
       updated_at = datetime('now')
     WHERE id = ? AND owner_user_id = ?`,
    [
      patch.name ?? existing.name,
      patch.avatar !== undefined ? patch.avatar : existing.avatar,
      patch.purpose ?? existing.purpose,
      patch.persona ?? existing.persona,
      patch.memory ?? existing.memory,
      patch.agentId !== undefined ? patch.agentId : existing.agentId,
      patch.providerId !== undefined ? patch.providerId : existing.providerId,
      patch.workspaceRoot !== undefined ? patch.workspaceRoot : existing.workspaceRoot,
      patch.status ?? existing.status,
      botId,
      ownerUserId,
    ],
  );
  logTeamAudit({
    action: 'bot_config',
    actorUserId: ownerUserId,
    entityId: botId,
    entityType: 'bot',
    summary: `更新 Bot：${patch.name ?? existing.name}`,
    userId: ownerUserId,
  });
  const updated = getBotById(ownerUserId, botId);
  if (updated) {
    refreshBotBoundSessions(updated);
  }
  return updated;
}

export function updateBotMemory(
  ownerUserId: string,
  botId: string,
  memory: string,
): BotRecord | null {
  const existing = getBotById(ownerUserId, botId);
  if (!existing) return null;
  if (existing.memory === memory) {
    return existing;
  }
  sqliteRun(
    "UPDATE bots SET memory = ?, updated_at = datetime('now') WHERE id = ? AND owner_user_id = ?",
    [memory, botId, ownerUserId],
  );
  logTeamAudit({
    action: 'bot_config',
    actorUserId: ownerUserId,
    entityId: botId,
    entityType: 'bot',
    summary: `更新 Bot 记忆：${existing.name}`,
    detail: `memory chars=${memory.length}`,
    userId: ownerUserId,
  });
  const updated = getBotById(ownerUserId, botId);
  if (updated) {
    refreshBotBoundSessions(updated);
  }
  return updated;
}

export function deleteBot(ownerUserId: string, botId: string): boolean {
  const existing = getBotById(ownerUserId, botId);
  if (!existing) return false;
  // 先解绑历史会话，避免已删除 Bot 的人设继续注入到旧对话中。
  detachBotFromSessions(ownerUserId, botId);
  sqliteRun('DELETE FROM bots WHERE id = ? AND owner_user_id = ?', [botId, ownerUserId]);
  logTeamAudit({
    action: 'bot_config',
    actorUserId: ownerUserId,
    entityId: botId,
    entityType: 'bot',
    summary: `删除 Bot：${existing.name}`,
    userId: ownerUserId,
  });
  return true;
}

export function listBotTriggers(botId: string): BotTriggerRecord[] {
  return sqliteAll<BotTriggerRow>(
    'SELECT * FROM bot_triggers WHERE bot_id = ? ORDER BY created_at ASC, rowid ASC',
    [botId],
  ).map(rowToTrigger);
}

export function getBotTrigger(botId: string, triggerId: string): BotTriggerRecord | null {
  const row = sqliteGet<BotTriggerRow>(
    'SELECT * FROM bot_triggers WHERE id = ? AND bot_id = ? LIMIT 1',
    [triggerId, botId],
  );
  return row ? rowToTrigger(row) : null;
}

export function createBotTrigger(input: {
  botId: string;
  type: BotTriggerType;
  config: Record<string, unknown>;
  enabled?: boolean;
}): BotTriggerRecord {
  const id = randomUUID();
  sqliteRun(
    `INSERT INTO bot_triggers (id, bot_id, type, config_json, enabled)
     VALUES (?, ?, ?, ?, ?)`,
    [id, input.botId, input.type, JSON.stringify(input.config), input.enabled === false ? 0 : 1],
  );
  return getBotTrigger(input.botId, id) as BotTriggerRecord;
}

export function updateBotTriggerConfig(input: {
  botId: string;
  triggerId: string;
  config: Record<string, unknown>;
  enabled?: boolean;
}): BotTriggerRecord | null {
  const existing = getBotTrigger(input.botId, input.triggerId);
  if (!existing) return null;
  sqliteRun(
    `UPDATE bot_triggers
        SET config_json = ?, enabled = ?, updated_at = datetime('now')
      WHERE id = ? AND bot_id = ?`,
    [
      JSON.stringify(input.config),
      (input.enabled ?? existing.enabled) ? 1 : 0,
      input.triggerId,
      input.botId,
    ],
  );
  return getBotTrigger(input.botId, input.triggerId);
}

export function deleteBotTrigger(botId: string, triggerId: string): boolean {
  const existing = getBotTrigger(botId, triggerId);
  if (!existing) return false;
  sqliteRun('DELETE FROM bot_triggers WHERE id = ? AND bot_id = ?', [triggerId, botId]);
  return true;
}

export function listBotWhoCanAsk(botId: string): BotWhoCanAskRule[] {
  return sqliteAll<BotWhoCanAskRow>(
    'SELECT * FROM bot_who_can_ask WHERE bot_id = ? ORDER BY id ASC',
    [botId],
  ).map(rowToRule);
}

export function replaceBotWhoCanAsk(
  ownerUserId: string,
  botId: string,
  rules: Array<{ subjectType: BotWhoCanAskSubjectType; subjectId?: string }>,
): BotWhoCanAskRule[] {
  const existing = getBotById(ownerUserId, botId);
  if (!existing) return [];
  const normalized = new Map<string, { subjectType: BotWhoCanAskSubjectType; subjectId: string }>();
  for (const rule of rules) {
    const subjectId =
      rule.subjectType === 'owner' || rule.subjectType === 'anyone'
        ? ''
        : (rule.subjectId ?? '').trim();
    if (
      (rule.subjectType === 'user' || rule.subjectType === 'role' || rule.subjectType === 'team') &&
      !subjectId
    ) {
      continue;
    }
    normalized.set(`${rule.subjectType}:${subjectId}`, {
      subjectType: rule.subjectType,
      subjectId,
    });
  }
  sqliteRun('DELETE FROM bot_who_can_ask WHERE bot_id = ?', [botId]);
  for (const rule of normalized.values()) {
    sqliteRun(
      'INSERT OR IGNORE INTO bot_who_can_ask (bot_id, subject_type, subject_id) VALUES (?, ?, ?)',
      [botId, rule.subjectType, rule.subjectId],
    );
  }
  return listBotWhoCanAsk(botId);
}

export function composeBotSystemPrompt(bot: BotRecord): string {
  const sections = [`你是数字同事「${bot.name}」。`];
  if (bot.purpose.trim()) sections.push(`职责：${bot.purpose.trim()}`);
  if (bot.persona.trim()) sections.push(`人设：\n${bot.persona.trim()}`);
  if (bot.memory.trim()) sections.push(`记忆（MEMORY.md）：\n${bot.memory.trim()}`);
  return sections.join('\n\n');
}

export function composeBotCronPrompt(bot: BotRecord, taskPrompt: string): string {
  return `${composeBotSystemPrompt(bot)}\n\n## 本次定时任务\n${taskPrompt}`;
}

const channelTriggerConfigSchema = z.object({
  channelId: z.string().trim().min(1),
  chatId: z.string().trim().min(1).optional(),
  requireMention: z.boolean().optional(),
});

/** 找出当前渠道入站应路由到的 Bot（按 channel 触发配置匹配）。 */
export function findBotForChannelInbound(input: {
  ownerUserId: string;
  channelId: string;
  chatId: string;
  message: string;
}): { bot: BotRecord; trigger: BotTriggerRecord } | null {
  const rows = sqliteAll<BotTriggerRow & { bot_status: BotStatus; owner_user_id: string }>(
    `SELECT t.*, b.status AS bot_status, b.owner_user_id AS owner_user_id
       FROM bot_triggers t
       JOIN bots b ON b.id = t.bot_id
      WHERE t.type = 'channel' AND t.enabled = 1
        AND b.status = 'active' AND b.owner_user_id = ?
      ORDER BY t.created_at DESC, t.rowid DESC`,
    [input.ownerUserId],
  );
  for (const row of rows) {
    const parsedConfig = channelTriggerConfigSchema.safeParse(parseJsonObject(row.config_json));
    if (!parsedConfig.success) continue;
    const config = parsedConfig.data;
    if (config.channelId !== input.channelId) continue;
    if (config.chatId && config.chatId !== input.chatId) continue;
    if (config.requireMention === true) {
      const bot = getBotById(input.ownerUserId, row.bot_id);
      if (!bot) continue;
      // 与 web @mention 共用同一套解析：忽略代码块 / URL / 邮箱，大小写不敏感，支持 @id。
      const mentioned = parseBotMentions(input.message, [{ id: bot.id, name: bot.name }]);
      if (!mentioned.includes(bot.id)) continue;
    }
    const bot = getBotById(input.ownerUserId, row.bot_id);
    if (bot) {
      return { bot, trigger: rowToTrigger(row) };
    }
  }
  return null;
}

export interface BotAskActor {
  platformUserId: string;
  senderName: string;
  userId?: string;
  workspaceId?: string;
}

export function authorizeBotAsk(input: { bot: BotRecord; actor: BotAskActor }): {
  allowed: boolean;
  reason: string;
} {
  const rules = listBotWhoCanAsk(input.bot.id);
  if (rules.length === 0) {
    return { allowed: false, reason: '未配置 who-can-ask 规则（默认拒绝）' };
  }
  for (const rule of rules) {
    if (rule.subjectType === 'anyone') {
      return { allowed: true, reason: 'anyone' };
    }
    if (rule.subjectType === 'owner') {
      if (input.actor.userId === input.bot.ownerUserId) {
        return { allowed: true, reason: 'owner' };
      }
      continue;
    }
    if (rule.subjectType === 'user') {
      if (input.actor.userId === rule.subjectId || input.actor.platformUserId === rule.subjectId) {
        return { allowed: true, reason: `user:${rule.subjectId}` };
      }
      continue;
    }
    if (rule.subjectType === 'team') {
      if (input.actor.workspaceId && input.actor.workspaceId === rule.subjectId) {
        return { allowed: true, reason: `team:${rule.subjectId}` };
      }
      continue;
    }
    if (rule.subjectType === 'role') {
      const member = sqliteGet<{ id: string }>(
        `SELECT id FROM team_members
          WHERE user_id = ? AND role = ?
            AND (id = ? OR email = ? OR email = ?)
          LIMIT 1`,
        [
          input.bot.ownerUserId,
          rule.subjectId,
          input.actor.userId ?? '',
          input.actor.userId ?? '',
          input.actor.platformUserId,
        ],
      );
      if (member) {
        return { allowed: true, reason: `role:${rule.subjectId}` };
      }
    }
  }
  return { allowed: false, reason: '不在 who-can-ask 允许列表' };
}

/**
 * 把 Bot 的当前字段写入会话 metadata（每次绑定都覆盖或清除，避免切换 Bot 时
 * 残留上一个 Bot 的 agentId / providerId / workingDirectory）。
 */
function applyBotFieldsToMetadata(metadata: Record<string, unknown>, bot: BotRecord): void {
  const previousBotId = typeof metadata['botId'] === 'string' ? metadata['botId'].trim() : '';
  // 只有原本就绑定过 Bot 的会话才清理旧 Bot 残留字段；普通会话首次 @bot 时保留
  // 用户自己选的工作目录 / agent / provider（Bot 未显式配置时不覆盖）。
  const hadBotBinding = previousBotId.length > 0;
  const persona = {
    resourceId: `bot:${bot.id}`,
    title: bot.name,
    content: composeBotSystemPrompt(bot),
  };
  metadata['botId'] = bot.id;
  metadata['botName'] = bot.name;
  // botPersona 为 Bot 会话正式字段；channelPersona 保留兼容渠道旧路径。
  metadata['botPersona'] = persona;
  metadata['channelPersona'] = persona;
  if (bot.workspaceRoot) {
    metadata['workingDirectory'] = bot.workspaceRoot;
  } else if (hadBotBinding) {
    delete metadata['workingDirectory'];
  }
  if (bot.agentId) {
    metadata['agentId'] = bot.agentId;
  } else if (hadBotBinding) {
    delete metadata['agentId'];
  }
  if (bot.providerId) {
    metadata['providerId'] = bot.providerId;
  } else if (hadBotBinding) {
    delete metadata['providerId'];
  }
}

/** Bot 配置变更后刷新已绑定会话的人设 / 路由字段（不触碰 updated_at，避免列表抖动）。 */
function refreshBotBoundSessions(bot: BotRecord): void {
  const rows = sqliteAll<{ id: string; metadata_json: string | null }>(
    `SELECT id, metadata_json FROM sessions
      WHERE user_id = ? AND json_valid(metadata_json) = 1
        AND json_extract(metadata_json, '$.botId') = ?`,
    [bot.ownerUserId, bot.id],
  );
  for (const row of rows) {
    const metadata = parseSessionMetadataJson(row.metadata_json ?? '{}');
    applyBotFieldsToMetadata(metadata, bot);
    sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ? AND user_id = ?', [
      JSON.stringify(metadata),
      row.id,
      bot.ownerUserId,
    ]);
  }
}

/** Bot 删除后从历史会话移除 Bot 身份与人设，避免已删除 Bot 继续注入 system prompt。 */
function detachBotFromSessions(ownerUserId: string, botId: string): void {
  const rows = sqliteAll<{ id: string; metadata_json: string | null }>(
    `SELECT id, metadata_json FROM sessions
      WHERE user_id = ? AND json_valid(metadata_json) = 1
        AND json_extract(metadata_json, '$.botId') = ?`,
    [ownerUserId, botId],
  );
  for (const row of rows) {
    const metadata = parseSessionMetadataJson(row.metadata_json ?? '{}');
    delete metadata['botId'];
    delete metadata['botName'];
    delete metadata['botPersona'];
    delete metadata['channelPersona'];
    delete metadata['workingDirectory'];
    delete metadata['agentId'];
    delete metadata['providerId'];
    sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ? AND user_id = ?', [
      JSON.stringify(metadata),
      row.id,
      ownerUserId,
    ]);
  }
}

/** 把 bot 身份 / 工作区 / 人设记忆绑定到渠道会话 metadata（本轮执行前调用）。 */
export function bindBotToSession(input: {
  bot: BotRecord;
  sessionId: string;
  userId: string;
}): void {
  const row = sqliteGet<{ metadata_json: string | null }>(
    'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [input.sessionId, input.userId],
  );
  if (!row) return;
  const metadata = parseSessionMetadataJson(row.metadata_json ?? '{}');
  applyBotFieldsToMetadata(metadata, input.bot);
  sqliteRun(
    "UPDATE sessions SET metadata_json = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?",
    [JSON.stringify(metadata), input.sessionId, input.userId],
  );
}

export function logBotAudit(input: {
  action: 'bot_ask' | 'bot_denied' | 'bot_config';
  botId: string;
  ownerUserId: string;
  summary: string;
  detail?: string;
  sessionId?: string | null;
  actorUserId?: string | null;
  actorEmail?: string | null;
}): void {
  try {
    logTeamAudit({
      action: input.action,
      ...(input.actorEmail ? { actorEmail: input.actorEmail } : {}),
      ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}),
      ...(input.detail ? { detail: input.detail } : {}),
      entityId: input.botId,
      entityType: 'bot',
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      summary: input.summary,
      userId: input.ownerUserId,
    });
  } catch (error) {
    logGatewayWarn('[bot] 审计写入失败（不阻断请求）', {
      botId: input.botId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function toHomeItem(input: {
  kind: BotHomeItem['kind'];
  id: string;
  title: string;
  status: string;
  updatedAt: string;
  sessionId: string | null;
  detail?: string;
}): BotHomeItem {
  return {
    kind: input.kind,
    id: input.id,
    title: input.title,
    status: input.status,
    updatedAt: input.updatedAt,
    sessionId: input.sessionId,
    ...(input.detail ? { detail: input.detail } : {}),
  };
}

/** Bot Home：复用通知中心 actionable + POOL 任务池 + bot 关联会话。 */
export function getBotHome(ownerUserId: string, bot: BotRecord): BotHome {
  const sessions = sqliteAll<BotSessionRow>(
    `SELECT id, title, state_status,
            strftime('%Y-%m-%dT%H:%M:%SZ', updated_at) AS updated_at
       FROM sessions
      WHERE user_id = ?
        AND json_valid(metadata_json) = 1
        AND json_extract(metadata_json, '$.botId') = ?
      ORDER BY updated_at DESC
      LIMIT 100`,
    [ownerUserId, bot.id],
  );
  const sessionIds = new Set(sessions.map((session) => session.id));

  const taskPool = listTaskPool({ userId: ownerUserId, limit: 100 });
  const botTasks = taskPool.items.filter(
    (item) =>
      (item.sessionId !== null && sessionIds.has(item.sessionId)) ||
      (item.parentSessionId !== null && sessionIds.has(item.parentSessionId)),
  );

  let notifications: NotificationRecord[] = [];
  try {
    notifications = listNotifications({
      userId: ownerUserId,
      limit: 50,
      kind: 'actionable',
      view: 'pending',
    }).filter((notification) =>
      notification.sessionId ? sessionIds.has(notification.sessionId) : false,
    );
  } catch (error) {
    logGatewayWarn('[bot] 读取待办通知失败（Home 降级为空）', {
      botId: bot.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const needsYou: BotHomeItem[] = [];
  const inProgress: BotHomeItem[] = [];
  const planned: BotHomeItem[] = [];
  const closed: BotHomeItem[] = [];

  for (const notification of notifications) {
    needsYou.push(
      toHomeItem({
        kind: 'notification',
        id: notification.id,
        title: notification.title,
        status: notification.status,
        updatedAt: notification.createdAt,
        sessionId: notification.sessionId,
        detail: notification.body,
      }),
    );
  }

  const pushSession = (session: BotSessionRow, target: BotHomeItem[]): void => {
    target.push(
      toHomeItem({
        kind: 'session',
        id: session.id,
        title: session.title ?? `会话 ${session.id.slice(0, 8)}`,
        status: session.state_status ?? 'idle',
        updatedAt: session.updated_at,
        sessionId: session.id,
      }),
    );
  };

  for (const session of sessions) {
    if (session.state_status === 'running') {
      pushSession(session, inProgress);
    } else if (session.state_status === 'paused') {
      pushSession(session, needsYou);
    } else {
      pushSession(session, closed);
    }
  }

  for (const task of botTasks) {
    const item = toHomeItem({
      kind: 'task',
      id: `${task.kind}:${task.id}`,
      title: task.title,
      status: task.status,
      updatedAt: task.updatedAt,
      sessionId: task.sessionId,
      ...(task.resultPreview ? { detail: task.resultPreview } : {}),
    });
    switch (task.status) {
      case 'running':
        inProgress.push(item);
        break;
      case 'pending':
        planned.push(item);
        break;
      case 'blocked':
        needsYou.push(item);
        break;
      default:
        closed.push(item);
        break;
    }
  }

  const sortItems = (items: BotHomeItem[]): BotHomeItem[] =>
    [...items].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  return {
    needsYou: sortItems(needsYou),
    inProgress: sortItems(inProgress),
    planned: sortItems(planned),
    closed: sortItems(closed),
  };
}

export function listBotAuditLogs(
  ownerUserId: string,
  botId: string,
  limit = 100,
): BotAuditLogRecord[] {
  return sqliteAll<{
    id: number;
    action: string;
    summary: string;
    detail: string | null;
    session_id: string | null;
    actor_user_id: string | null;
    actor_email: string | null;
    created_at: string;
  }>(
    `SELECT id, action, summary, detail, session_id, actor_user_id, actor_email, created_at
       FROM team_audit_logs
      WHERE user_id = ? AND entity_type = 'bot' AND entity_id = ?
      ORDER BY id DESC
      LIMIT ?`,
    [ownerUserId, botId, Math.min(200, Math.max(1, limit))],
  ).map((row) => ({
    id: String(row.id),
    action: row.action,
    summary: row.summary,
    detail: row.detail,
    sessionId: row.session_id,
    actorUserId: row.actor_user_id,
    actorEmail: row.actor_email,
    createdAt: row.created_at,
  }));
}

export type { TaskPoolItem };
