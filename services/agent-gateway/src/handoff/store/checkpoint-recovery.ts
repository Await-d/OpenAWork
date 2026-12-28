/**
 * Checkpoints v2 — Gateway 重启后自动恢复中断的 handoff。
 *
 * 参考：hermes-agent v0.13.0 "The Tenacity Release"
 *   - Gateway 重启后自动恢复中断的会话
 *   - `/update` 重启后保留 pending 提示
 *   - 不再产生孤儿 shadow repo
 *
 * 本模块在 Gateway 启动时被调用一次，负责：
 *   1. 将所有 `claimed`/`running` 状态的 handoff 回退到 `pending` 等待 watcher 重新 claim；
 *      当连续重启恢复次数（crash_retry_count）达到上限时，不判任务失败（否则会沿依赖链
 *      blocked-by-dependency 级联污染下游），而是转为 `pending + paused` 的「暂停待恢复」，
 *      由用户恢复或后续恢复策略接管；
 *   2. 记录恢复日志，便于审计；
 *   3. 磁盘护栏：checkpoint 文件大小 + 数量上限，防止膨胀。
 *
 * 与 `reclaimAbandonedHandoffs` 的区别：
 *   - reclaimAbandoned 是**运行时**周期性扫描心跳超时的 handoff
 *   - recoverInterruptedHandoffs 是**启动时**一次性恢复所有非终态 handoff
 */

import { getAppMetaValue, setAppMetaValue, sqliteAll, sqliteRun } from '../../infra/db.js';

export const HANDOFF_GRACEFUL_SHUTDOWN_META_KEY = 'handoff.graceful_shutdown_v1';

/**
 * 在网关优雅关闭（SIGTERM / SIGINT / deploy / watch reload）的最早阶段写入标记；
 * 下次启动恢复时据此区分「正常重启」与「进程崩溃」。
 * 写库失败绝不阻断关闭流程。
 */
export function markHandoffGracefulShutdown(): void {
  try {
    setAppMetaValue(HANDOFF_GRACEFUL_SHUTDOWN_META_KEY, new Date().toISOString());
  } catch (err) {
    console.warn(
      `[checkpoint-v2] 写入优雅关闭标记失败（不影响关闭）：${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

function consumeGracefulShutdownMarker(): boolean {
  try {
    if (getAppMetaValue(HANDOFF_GRACEFUL_SHUTDOWN_META_KEY) === undefined) {
      return false;
    }
    sqliteRun('DELETE FROM app_meta WHERE key = ?', [HANDOFF_GRACEFUL_SHUTDOWN_META_KEY]);
    return true;
  } catch {
    return false;
  }
}

export interface InterruptedHandoffRow {
  id: string;
  state: string;
  retry_count: number;
  crash_retry_count: number;
  to_session_id: string | null;
  to_role_layer: string;
  result_json: string | null;
}

/**
 * PM2 handoff 已经完成 d→e/f/g 派发后长期保持 running（等子任务完成再评审）。
 * 重启恢复不能再把它回退成 pending 重新跑 pm2-runner —— 那会重新全量派发一套
 * 重复的子任务并覆盖 result_json 里的 dispatchedHandoffIds。保留 running，
 * 交给 watcher 的 `reconcilePendingPm2QualityReviews` 继续等子任务 / 触发评审。
 */
function hasDispatchedChildHandoffs(resultJson: string | null | undefined): boolean {
  if (!resultJson) {
    return false;
  }
  try {
    const parsed = JSON.parse(resultJson) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return false;
    }
    const ids = (parsed as Record<string, unknown>)['dispatchedHandoffIds'];
    return Array.isArray(ids) && ids.some((id) => typeof id === 'string' && id.length > 0);
  } catch {
    return false;
  }
}

export interface RecoveryResult {
  /** 被回退到 pending 的 handoff 数量 */
  recoveredCount: number;
  /** 因达到 maxRetry 被标记为 failed 的 handoff 数量（保留字段以兼容旧调用方） */
  failedCount: number;
  /** 被恢复的 handoff ID 列表（用于事件推送） */
  recoveredIds: string[];
  /** 被标记为 failed 的 handoff ID 列表（保留字段以兼容旧调用方） */
  failedIds: string[];
  /** 达到重启恢复上限后转入「暂停待恢复」的数量（不失败、不级联下游） */
  pausedCount: number;
  /** 进入暂停待恢复状态的 handoff ID 列表 */
  pausedIds: string[];
}

const DEFAULT_MAX_RETRY = 30;

/**
 * Gateway 重启恢复的重试上限。
 *
 * 默认放宽到 30：开发环境的热重载 / 进程短暂重启不属于 executor 执行失败，
 * 不应在 3 次后把整个 handoff 判死并触发 PM2 重派；每次恢复都会沿用原会话
 * 继续推进。部署方可按需通过 `OPENAWORK_GATEWAY_RESTART_MAX_RETRY` 收紧。
 */
function resolveDefaultMaxRetry(): number {
  const raw = process.env['OPENAWORK_GATEWAY_RESTART_MAX_RETRY'];
  if (!raw) return DEFAULT_MAX_RETRY;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_MAX_RETRY;
  return parsed;
}

/**
 * Gateway 启动时调用：恢复所有中断的 handoff。
 *
 * 把所有 `claimed`/`running` 状态的 handoff 回退到 `pending`（retry_count+1），
 * 或在连续重启恢复次数达到上限时转入 `pending + paused`（暂停待恢复，等待用户恢复）。
 * 这确保 Gateway 崩溃/重启后，没有 handoff 卡在中间态，也不会把基础设施重启误判成
 * 任务失败而级联取消整批下游任务。
 */
export function recoverInterruptedHandoffs(maxRetry = resolveDefaultMaxRetry()): RecoveryResult {
  // 上一次退出是优雅关闭（SIGTERM/SIGINT）时，中断属于正常重启而非崩溃：
  // 不累计 crash_retry_count（并清零历史连续崩溃计数），避免开发热重载 / 正常重启
  // 把同一个 handoff 的 crash_retry_count 累加到上限后转入暂停。
  const gracefulRestart = consumeGracefulShutdownMarker();
  // 查找所有非终态的 handoff（claimed/running）
  const interrupted = sqliteAll<InterruptedHandoffRow>(
    `SELECT id, state, retry_count, crash_retry_count, to_session_id, to_role_layer, result_json
     FROM handoff_records
     WHERE state IN ('claimed', 'running')`,
    [],
  );

  const recoveredIds: string[] = [];
  const failedIds: string[] = [];
  const pausedIds: string[] = [];
  const preservedRunningPm2Ids: string[] = [];

  for (const row of interrupted) {
    if (
      row.state === 'running' &&
      row.to_role_layer === 'pm2' &&
      row.to_session_id !== null &&
      hasDispatchedChildHandoffs(row.result_json)
    ) {
      // 已经派发过子任务、只是在等 e/f/g 完成的 PM2 父 handoff：保留 running，
      // 避免重启后重复全量派发。子任务完成事件 / tickOnce 的
      // reconcilePendingPm2QualityReviews 会继续驱动质量评审。
      preservedRunningPm2Ids.push(row.id);
      continue;
    }
    if (!gracefulRestart && row.crash_retry_count >= maxRetry) {
      // 重启恢复次数达到上限：不再判 failed（否则一个上游失败会沿依赖链
      // blocked-by-dependency 级联污染整批下游）。改为 pending + paused，
      // 让任务停在「暂停待恢复」，等待用户点恢复或下一轮恢复策略接管；
      // 依赖它的任务看到 pending 只会等待，不会被误判为失败或取消。
      sqliteRun(
        `UPDATE handoff_records
           SET state = 'pending',
               claim_token = NULL,
               claimed_at = NULL,
               started_at = NULL,
               completed_at = NULL,
               failure_reason = NULL,
               paused = 1,
               paused_at = datetime('now'),
               paused_by_user_id = NULL,
               pause_reason = 'gateway-restart-recovery-max-retry-exceeded',
               retry_count = retry_count + 1,
               crash_retry_count = crash_retry_count + 1,
               updated_at = datetime('now')
         WHERE id = ? AND state IN ('claimed', 'running')`,
        [row.id],
      );
      pausedIds.push(row.id);
    } else {
      // 回退到 pending，等待 watcher 重新 claim。
      // 保留 `retry_count` 递增（生成新的执行 attempt id，避免消息/工具结果 replay）；
      // 只有非优雅重启才累计 `crash_retry_count`（优雅重启顺手清零连续崩溃计数）。
      sqliteRun(
        `UPDATE handoff_records
           SET state = 'pending',
               claim_token = NULL,
               claimed_at = NULL,
               started_at = NULL,
               retry_count = retry_count + 1,
               crash_retry_count = ?,
               updated_at = datetime('now')
         WHERE id = ? AND state IN ('claimed', 'running')`,
        [gracefulRestart ? 0 : row.crash_retry_count + 1, row.id],
      );
      recoveredIds.push(row.id);
    }
  }

  const result: RecoveryResult = {
    recoveredCount: recoveredIds.length,
    failedCount: failedIds.length,
    recoveredIds,
    failedIds,
    pausedCount: pausedIds.length,
    pausedIds,
  };

  if (
    result.recoveredCount > 0 ||
    result.failedCount > 0 ||
    result.pausedCount > 0 ||
    preservedRunningPm2Ids.length > 0
  ) {
    console.info(
      `[checkpoint-v2] Gateway 重启恢复${gracefulRestart ? '（优雅关闭）' : ''}：${result.recoveredCount} 个 handoff 回退到 pending，` +
        `${result.pausedCount} 个因超过最大重启恢复次数转入暂停待恢复，` +
        `${result.failedCount} 个因超过最大重试被标记为 failed，` +
        `${preservedRunningPm2Ids.length} 个已派发的 PM2 父 handoff 保留 running 继续等待子任务`,
    );
  }

  return result;
}

/**
 * 持久化 checkpoint 元数据到磁盘，用于跨重启状态追踪。
 *
 * 每次 Gateway 启动时写入一条 checkpoint 记录，
 * 包含启动时间、恢复的 handoff 列表等。
 *
 * 磁盘护栏：保留最近 100 条 checkpoint 记录，超出的自动清理。
 */
const MAX_CHECKPOINT_FILES = 100;

export interface CheckpointMetadata {
  timestamp: number;
  recoveredIds: string[];
  failedIds: string[];
  pausedIds?: string[];
  pausedCount?: number;
  totalInterrupted: number;
}

export function createStartupCheckpoint(result: RecoveryResult): CheckpointMetadata {
  const metadata: CheckpointMetadata = {
    timestamp: Date.now(),
    recoveredIds: result.recoveredIds,
    failedIds: result.failedIds,
    pausedIds: result.pausedIds,
    pausedCount: result.pausedCount,
    totalInterrupted: result.recoveredCount + result.failedCount + result.pausedCount,
  };

  // 持久化到 DB（handoff_checkpoints 表）
  sqliteRun(
    `INSERT INTO handoff_checkpoints (id, created_at, metadata_json)
     VALUES (?, datetime('now'), ?)`,
    [`checkpoint-${metadata.timestamp}`, JSON.stringify(metadata)],
  );

  // 磁盘护栏：清理超过上限的旧 checkpoint
  sqliteRun(
    `DELETE FROM handoff_checkpoints
     WHERE id NOT IN (
       SELECT id FROM handoff_checkpoints
       ORDER BY created_at DESC
       LIMIT ?
     )`,
    [MAX_CHECKPOINT_FILES],
  );

  return metadata;
}

/**
 * 查询最近的 checkpoint 记录（用于前端展示或调试）。
 */
export function getRecentCheckpoints(limit = 10): CheckpointMetadata[] {
  const rows = sqliteAll<{ metadata_json: string }>(
    `SELECT metadata_json FROM handoff_checkpoints
     ORDER BY created_at DESC
     LIMIT ?`,
    [limit],
  );

  const results: CheckpointMetadata[] = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.metadata_json) as CheckpointMetadata;
      results.push(parsed);
    } catch {
      // 跳过损坏的记录
    }
  }
  return results;
}
