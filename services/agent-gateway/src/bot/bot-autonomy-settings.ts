/**
 * Bot 自治配置与自动调度（P4 · 261221-Bot能力加强实施方案）。
 *
 * 记忆整理（memory upkeep）与只读巡检（look around）默认关闭（opt-in），
 * 用户可按 Bot 单独开启并设置间隔；调度复用 `backgroundScheduler`（进程内
 * 后台维护任务），每个周期扫描到期条目并触发对应的一次后台会话。
 */

import { sqliteAll, sqliteGet, sqliteRun } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { backgroundScheduler } from '../runtime/background-scheduler.js';
import { logTeamAudit } from '../team/team-audit-store.js';
import { getBotById } from './bot-store.js';
import { runBotLookAround, runBotMemoryUpkeep } from './bot-autonomy.js';

export const BOT_AUTONOMY_MIN_INTERVAL_MS = 60_000;
export const BOT_AUTONOMY_MAX_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_MEMORY_UPKEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_LOOK_AROUND_INTERVAL_MS = 4 * 60 * 60 * 1000;

export type BotAutonomyRunKind = 'memory_upkeep' | 'look_around';

export interface BotAutonomySettingsRecord {
  botId: string;
  ownerUserId: string;
  memoryUpkeepEnabled: boolean;
  memoryUpkeepIntervalMs: number;
  lookAroundEnabled: boolean;
  lookAroundIntervalMs: number;
  lastMemoryUpkeepAt: string | null;
  lastLookAroundAt: string | null;
  updatedAt: string;
}

export type BotAutonomySettingsErrorCode = 'bot_not_found' | 'bot_autonomy_invalid_interval';

export class BotAutonomySettingsError extends Error {
  readonly code: BotAutonomySettingsErrorCode;

  constructor(code: BotAutonomySettingsErrorCode, message: string) {
    super(message);
    this.name = 'BotAutonomySettingsError';
    this.code = code;
  }
}

interface BotAutonomySettingsRow {
  bot_id: string;
  owner_user_id: string;
  memory_upkeep_enabled: number;
  memory_upkeep_interval_ms: number;
  look_around_enabled: number;
  look_around_interval_ms: number;
  last_memory_upkeep_at: string | null;
  last_look_around_at: string | null;
  updated_at: string;
}

interface DueBotAutonomyRow extends BotAutonomySettingsRow {
  bot_status: string;
}

export interface DueBotAutonomyRun {
  ownerUserId: string;
  botId: string;
  kind: BotAutonomyRunKind;
}

function defaultSettings(ownerUserId: string, botId: string): BotAutonomySettingsRecord {
  return {
    botId,
    ownerUserId,
    memoryUpkeepEnabled: false,
    memoryUpkeepIntervalMs: DEFAULT_MEMORY_UPKEEP_INTERVAL_MS,
    lookAroundEnabled: false,
    lookAroundIntervalMs: DEFAULT_LOOK_AROUND_INTERVAL_MS,
    lastMemoryUpkeepAt: null,
    lastLookAroundAt: null,
    updatedAt: '',
  };
}

function rowToSettings(row: BotAutonomySettingsRow): BotAutonomySettingsRecord {
  return {
    botId: row.bot_id,
    ownerUserId: row.owner_user_id,
    memoryUpkeepEnabled: row.memory_upkeep_enabled === 1,
    memoryUpkeepIntervalMs: row.memory_upkeep_interval_ms,
    lookAroundEnabled: row.look_around_enabled === 1,
    lookAroundIntervalMs: row.look_around_interval_ms,
    lastMemoryUpkeepAt: row.last_memory_upkeep_at,
    lastLookAroundAt: row.last_look_around_at,
    updatedAt: row.updated_at,
  };
}

function validateInterval(value: number, label: string): number {
  if (
    !Number.isFinite(value) ||
    value < BOT_AUTONOMY_MIN_INTERVAL_MS ||
    value > BOT_AUTONOMY_MAX_INTERVAL_MS
  ) {
    throw new BotAutonomySettingsError(
      'bot_autonomy_invalid_interval',
      `${label}间隔必须在 ${BOT_AUTONOMY_MIN_INTERVAL_MS}–${BOT_AUTONOMY_MAX_INTERVAL_MS} 毫秒之间。`,
    );
  }
  return Math.floor(value);
}

export function getBotAutonomySettings(
  ownerUserId: string,
  botId: string,
): BotAutonomySettingsRecord {
  const row = sqliteGet<BotAutonomySettingsRow>(
    'SELECT * FROM bot_autonomy_settings WHERE bot_id = ? AND owner_user_id = ? LIMIT 1',
    [botId, ownerUserId],
  );
  return row ? rowToSettings(row) : defaultSettings(ownerUserId, botId);
}

export interface BotAutonomySettingsPatch {
  memoryUpkeepEnabled?: boolean;
  memoryUpkeepIntervalMs?: number;
  lookAroundEnabled?: boolean;
  lookAroundIntervalMs?: number;
}

export function upsertBotAutonomySettings(
  ownerUserId: string,
  botId: string,
  patch: BotAutonomySettingsPatch,
): BotAutonomySettingsRecord {
  const bot = getBotById(ownerUserId, botId);
  if (!bot) {
    throw new BotAutonomySettingsError('bot_not_found', '目标 Bot 不存在。');
  }
  const current = getBotAutonomySettings(ownerUserId, botId);
  const memoryUpkeepIntervalMs =
    patch.memoryUpkeepIntervalMs !== undefined
      ? validateInterval(patch.memoryUpkeepIntervalMs, '记忆整理')
      : current.memoryUpkeepIntervalMs;
  const lookAroundIntervalMs =
    patch.lookAroundIntervalMs !== undefined
      ? validateInterval(patch.lookAroundIntervalMs, '只读巡检')
      : current.lookAroundIntervalMs;
  const memoryUpkeepEnabled = patch.memoryUpkeepEnabled ?? current.memoryUpkeepEnabled;
  const lookAroundEnabled = patch.lookAroundEnabled ?? current.lookAroundEnabled;
  sqliteRun(
    `INSERT INTO bot_autonomy_settings (
       bot_id, owner_user_id,
       memory_upkeep_enabled, memory_upkeep_interval_ms,
       look_around_enabled, look_around_interval_ms,
       last_memory_upkeep_at, last_look_around_at,
       updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(bot_id) DO UPDATE SET
       owner_user_id = excluded.owner_user_id,
       memory_upkeep_enabled = excluded.memory_upkeep_enabled,
       memory_upkeep_interval_ms = excluded.memory_upkeep_interval_ms,
       look_around_enabled = excluded.look_around_enabled,
       look_around_interval_ms = excluded.look_around_interval_ms,
       updated_at = datetime('now')`,
    [
      botId,
      ownerUserId,
      memoryUpkeepEnabled ? 1 : 0,
      memoryUpkeepIntervalMs,
      lookAroundEnabled ? 1 : 0,
      lookAroundIntervalMs,
      current.lastMemoryUpkeepAt,
      current.lastLookAroundAt,
    ],
  );
  logTeamAudit({
    action: 'bot_config',
    entityType: 'bot',
    entityId: botId,
    userId: ownerUserId,
    actorUserId: ownerUserId,
    summary: `更新 Bot 自治配置：${bot.name}`,
    detail: `memoryUpkeep=${memoryUpkeepEnabled ? 'on' : 'off'}/${memoryUpkeepIntervalMs}ms; lookAround=${lookAroundEnabled ? 'on' : 'off'}/${lookAroundIntervalMs}ms`,
  });
  return getBotAutonomySettings(ownerUserId, botId);
}

/** 记录某类自动任务最近一次触发时间（供下次到期判断）。 */
export function markBotAutonomyRun(
  ownerUserId: string,
  botId: string,
  kind: BotAutonomyRunKind,
  at: string = new Date().toISOString(),
): void {
  sqliteRun(`INSERT OR IGNORE INTO bot_autonomy_settings (bot_id, owner_user_id) VALUES (?, ?)`, [
    botId,
    ownerUserId,
  ]);
  if (kind === 'memory_upkeep') {
    sqliteRun(
      `UPDATE bot_autonomy_settings
          SET last_memory_upkeep_at = ?, updated_at = datetime('now')
        WHERE bot_id = ? AND owner_user_id = ?`,
      [at, botId, ownerUserId],
    );
    return;
  }
  sqliteRun(
    `UPDATE bot_autonomy_settings
        SET last_look_around_at = ?, updated_at = datetime('now')
      WHERE bot_id = ? AND owner_user_id = ?`,
    [at, botId, ownerUserId],
  );
}

/** 解析 SQLite `datetime('now')` / ISO 时间戳为毫秒（按 UTC 解释）。 */
function parseStoredUtcMs(value: string | null): number | null {
  if (!value) return null;
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function isDue(lastAt: string | null, intervalMs: number, nowMs: number): boolean {
  const lastMs = parseStoredUtcMs(lastAt);
  if (lastMs === null) return true;
  return nowMs - lastMs >= intervalMs;
}

/**
 * 列出当前到期的自动任务（仅 active Bot；未开启或未到期的不返回）。
 * 纯读、无副作用，便于单测与调度循环复用。
 */
export function listDueBotAutonomyRuns(nowMs: number): DueBotAutonomyRun[] {
  const rows = sqliteAll<DueBotAutonomyRow>(
    `SELECT s.*, b.status AS bot_status
       FROM bot_autonomy_settings s
       JOIN bots b ON b.id = s.bot_id AND b.owner_user_id = s.owner_user_id
      WHERE b.status = 'active'
        AND (s.memory_upkeep_enabled = 1 OR s.look_around_enabled = 1)`,
  );
  const due: DueBotAutonomyRun[] = [];
  for (const row of rows) {
    if (
      row.memory_upkeep_enabled === 1 &&
      isDue(row.last_memory_upkeep_at, row.memory_upkeep_interval_ms, nowMs)
    ) {
      due.push({ ownerUserId: row.owner_user_id, botId: row.bot_id, kind: 'memory_upkeep' });
    }
    if (
      row.look_around_enabled === 1 &&
      isDue(row.last_look_around_at, row.look_around_interval_ms, nowMs)
    ) {
      due.push({ ownerUserId: row.owner_user_id, botId: row.bot_id, kind: 'look_around' });
    }
  }
  return due;
}

/**
 * 注册 Bot 自治后台调度（每 60s 扫描一次到期条目）。
 * 失败只告警不抛出：单个 Bot 的失败不影响其它 Bot 与后续周期。
 */
export function startBotAutonomyScheduler(): void {
  backgroundScheduler.register({
    name: 'bot-autonomy',
    intervalMs: 60_000,
    initialDelayMs: 30_000,
    run: async () => {
      const due = listDueBotAutonomyRuns(Date.now());
      for (const item of due) {
        try {
          const result =
            item.kind === 'memory_upkeep'
              ? await runBotMemoryUpkeep({
                  ownerUserId: item.ownerUserId,
                  botId: item.botId,
                  reason: '自动整理',
                })
              : await runBotLookAround({
                  ownerUserId: item.ownerUserId,
                  botId: item.botId,
                });
          if (result.ok) {
            markBotAutonomyRun(item.ownerUserId, item.botId, item.kind);
          }
        } catch (error) {
          logGatewayWarn('[bot-autonomy] 自动任务触发失败（忽略，下个周期重试）', {
            botId: item.botId,
            kind: item.kind,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    },
  });
}
