/**
 * 会话细粒度事件表的「存量」回收器。
 *
 * 背景：`session_run_events` 与 `session_entry` 各自有一套 per-session retention
 * （每会话保留最近 N 个 `(session_id, client_request_id)` scope），但**触发点只有
 * 写路径**——`session-run-events.ts` 的 `maybePruneSessionRunEvents` 与
 * `session-entry-store.ts` 的 `maybePruneSessionEntries` 都在「该会话刚被写入」
 * 时才会跑。于是一个不再被发消息的会话**永远不收缩**：参照库里 86% 的行集中在
 * 单个会话，它攒到 149 个 scope（上限是 50），而这些都是「历史存量」，不会因为
 * 用户不再打开该会话而消失。
 *
 * 本模块补的就是这条缺失的路径：低频扫描静默会话，逐会话调用两侧现成的 prune。
 *
 * 三条硬约束（违反任意一条都会把「后台清理」变成「服务抖动」）：
 *
 * 1. **绝不碰在飞会话**：候选集用 `NOT EXISTS (SELECT 1 FROM session_runtime_threads)`
 *    排除仍在跑的会话。虽然 prune 只淘汰最旧的 scope、理论上不会碰到在飞那一段，
 *    但「正在跑」意味着该会话的 scope 次序仍在高频变动，没必要去争这个窗口。
 * 2. **单次淘汰量受既有封顶约束**：两侧的 prune 都经 `planScopeEviction`，其
 *    `MAX_EVICTIONS_PER_PRUNE`（200 段）就是给「历史遗留大户」准备的。所以一个
 *    积压多年的会话需要多轮 sweep 才收敛——这是**有意设计**，不是缺陷：一次删几十
 *    万行会把事件循环钉死数秒（`scope-recency-index.ts` 记录过 2.2s 的事故）。
 * 3. **必须有让出点**：每处理完一批 `await yieldToEventLoop()`。批量扫描是同步
 *    SQLite，没有让出点就是一段长阻塞。
 *
 * 开关：`OPENAWORK_DISABLE_RETENTION_JANITOR=1` 整体停用（与其它 retention 的
 * dead-switch 语义一致）；`OPENAWORK_RETENTION_JANITOR_IDLE_DAYS` 调整静默阈值。
 */

import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { sqliteAll } from '../infra/db.js';
import { logGatewayInfo, logGatewayWarn } from '../infra/gateway-logger.js';
import { isSqliteMalformedError } from '../infra/sqlite-error-utils.js';
import { pruneSessionEntriesForJanitor } from './session-entry-store.js';
import { pruneSessionRunEventsForJanitor } from './session-run-events.js';

/** 会话静默多少天后才参与存量回收。 */
const DEFAULT_IDLE_DAYS = 14;
/** 单批查询的会话数（也是让出事件循环的粒度）。 */
const DEFAULT_BATCH_SIZE = 50;
/** 单轮 sweep 最多处理的会话数，避免一次把「几年没用过」的库全量扫一遍。 */
const DEFAULT_MAX_SESSIONS_PER_SWEEP = 500;
/** 启动后延迟：避开迁移与首屏请求高峰。 */
const DEFAULT_START_DELAY_MS = 5 * 60 * 1000;
/** 两轮 sweep 的间隔。清理是低频维护，不需要更密。 */
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface SessionRetentionSweepResult {
  /** 实际检查过的会话数。 */
  scanned: number;
  /** 至少删掉一行的会话数。 */
  prunedSessions: number;
  /** 从 `session_run_events` 删除的行数。 */
  deletedRunEvents: number;
  /** 从 `session_entry` 删除的行数。 */
  deletedSessionEntries: number;
  /**
   * 是否因为达到单轮上限而提前收尾（= 还有剩余待下轮处理）。
   * 不表示失败；积压首次清理时通常前几轮都是 true。
   */
  exhausted: boolean;
}

let janitorDisabledForTesting = false;
let janitorIntervalOverrideForTesting: ReturnType<typeof setInterval> | null = null;

function readEnvInt(name: string, fallback: number, minimum: number): number {
  const raw = globalThis.process?.env[name];
  if (raw === undefined || raw === null || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < minimum) return fallback;
  return Math.floor(parsed);
}

function isJanitorDisabled(): boolean {
  return (
    janitorDisabledForTesting ||
    globalThis.process?.env['OPENAWORK_DISABLE_RETENTION_JANITOR'] === '1'
  );
}

function resolveIdleDays(): number {
  return readEnvInt('OPENAWORK_RETENTION_JANITOR_IDLE_DAYS', DEFAULT_IDLE_DAYS, 1);
}

function resolveBatchSize(): number {
  return readEnvInt('OPENAWORK_RETENTION_JANITOR_BATCH_SIZE', DEFAULT_BATCH_SIZE, 1);
}

function resolveMaxSessionsPerSweep(): number {
  return readEnvInt('OPENAWORK_RETENTION_JANITOR_MAX_SESSIONS', DEFAULT_MAX_SESSIONS_PER_SWEEP, 1);
}

/**
 * 取一批静默候选会话（按 id 升序 keyset 翻页）。
 *
 * 用 keyset 而不是 OFFSET：处理过程中会删除大量行，OFFSET 会随删除漂移、漏掉会话。
 * 排序键用 `id` 而非 `updated_at`——id 唯一且稳定，`updated_at` 在同秒批量写入时会重复。
 *
 * `sessions.updated_at` 与 `datetime('now')` 都是 UTC 的 `YYYY-MM-DD HH:MM:SS` 文本，
 * 字符串比较即可（见 AGENTS.md 的「时间与时区」约定：不在显示层做偏移补偿）。
 */
function loadIdleSessions(input: { idleDays: number; afterId: string; limit: number }): string[] {
  const rows = sqliteAll<{ id: string }>(
    `SELECT s.id AS id
       FROM sessions s
      WHERE s.updated_at < datetime('now', ?)
        AND s.id > ?
        AND NOT EXISTS (
          SELECT 1 FROM session_runtime_threads t WHERE t.session_id = s.id
        )
      ORDER BY s.id
      LIMIT ?`,
    [`-${input.idleDays} days`, input.afterId, input.limit],
  );
  return rows.map((row) => row.id);
}

/**
 * 执行一轮存量回收。可安全重复调用（幂等）；返回本轮记账。
 *
 * 失败策略与写路径 prune 一致：单个会话失败只告警并继续，`SQLITE_MALFORMED`
 * （库损坏）则立刻中止整轮，避免在坏库上反复重试放大问题。
 */
export async function runSessionRetentionSweep(): Promise<SessionRetentionSweepResult> {
  const result: SessionRetentionSweepResult = {
    scanned: 0,
    prunedSessions: 0,
    deletedRunEvents: 0,
    deletedSessionEntries: 0,
    exhausted: false,
  };
  if (isJanitorDisabled()) return result;

  const idleDays = resolveIdleDays();
  const batchSize = resolveBatchSize();
  const maxSessions = resolveMaxSessionsPerSweep();
  let cursor = '';

  while (result.scanned < maxSessions) {
    const limit = Math.min(batchSize, maxSessions - result.scanned);
    const sessionIds = loadIdleSessions({ idleDays, afterId: cursor, limit });
    if (sessionIds.length === 0) {
      // 候选集已翻到底：本轮自然收尾，不存在「还有剩余」。
      return result;
    }

    for (const sessionId of sessionIds) {
      result.scanned += 1;
      cursor = sessionId;
      try {
        const deletedRunEvents = pruneSessionRunEventsForJanitor(sessionId);
        const deletedSessionEntries = pruneSessionEntriesForJanitor(sessionId);
        result.deletedRunEvents += deletedRunEvents;
        result.deletedSessionEntries += deletedSessionEntries;
        if (deletedRunEvents > 0 || deletedSessionEntries > 0) {
          result.prunedSessions += 1;
        }
      } catch (error) {
        if (isSqliteMalformedError(error)) {
          logGatewayWarn('[retention-janitor] sweep aborted on malformed database', {
            error: error instanceof Error ? error.message : String(error),
            sessionId,
            ...result,
          });
          return result;
        }
        logGatewayWarn('[retention-janitor] session prune failed', {
          error: error instanceof Error ? error.message : String(error),
          sessionId,
        });
      }
    }

    // 批量之间让出事件循环：sweep 走的是同步 SQLite，没有这个让出点就是一段长阻塞。
    await yieldToEventLoop();
  }

  // 因达到单轮上限退出 = 还有剩余待下轮收敛。
  result.exhausted = true;
  return result;
}

/** fire-and-forget 包装：定时器回调里绝不能留下 unhandled rejection。 */
async function runSweepSafely(trigger: 'startup' | 'interval'): Promise<void> {
  try {
    const result = await runSessionRetentionSweep();
    if (result.scanned === 0) return;
    logGatewayInfo('[retention-janitor] sweep finished', { trigger, ...result });
  } catch (error) {
    logGatewayWarn('[retention-janitor] sweep failed', {
      error: error instanceof Error ? error.message : String(error),
      trigger,
    });
  }
}

/**
 * 注册周期性 sweep（应在 `app.listen` 成功之后调用）。
 *
 * 两个定时器都必须 `unref()`：桌面端 sidecar 与脚本化启动都依赖「没有其它活动时
 * 进程可自然退出」，一个后台维护定时器不该把进程钉住。
 */
export function startSessionRetentionJanitor(): void {
  if (isJanitorDisabled()) return;
  if (janitorIntervalOverrideForTesting !== null) return;

  const startTimer = setTimeout(() => {
    void runSweepSafely('startup');
  }, DEFAULT_START_DELAY_MS);
  startTimer.unref?.();

  const interval = setInterval(() => {
    void runSweepSafely('interval');
  }, DEFAULT_INTERVAL_MS);
  interval.unref?.();
}

/** Test-only: 跳过启动延迟，直接注册 interval（并且只注册一次）。 */
export function __startSessionRetentionJanitorForTesting(intervalMs: number): void {
  if (janitorIntervalOverrideForTesting !== null) return;
  janitorIntervalOverrideForTesting = setInterval(() => {
    void runSweepSafely('interval');
  }, intervalMs);
  janitorIntervalOverrideForTesting.unref?.();
}

/** Test-only: 清理定时器并恢复默认开关。 */
export function __stopSessionRetentionJanitorForTesting(): void {
  if (janitorIntervalOverrideForTesting !== null) {
    clearInterval(janitorIntervalOverrideForTesting);
    janitorIntervalOverrideForTesting = null;
  }
  janitorDisabledForTesting = false;
}

/** Test-only: 直接停用 sweep（不启动定时器）。 */
export function __setRetentionJanitorDisabledForTesting(disabled: boolean): void {
  janitorDisabledForTesting = disabled;
}
