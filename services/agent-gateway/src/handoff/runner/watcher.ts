/**
 * 260515-team-phase-b · T-04 / T-06
 *
 * Handoff Watcher 守护进程（gateway 内嵌）。
 *
 * 职责：
 *   1. 周期性扫描 `state='pending'` 的 handoff_records
 *   2. 抢占式 claim → 创建子 session → start handoff（写 to_session_id）
 *   3. 通过 `BackgroundTaskScheduler.schedule` 把"实际跑这一层 agent"的任务排队
 *   4. 周期性调用 `reclaimAbandonedHandoffs` 做崩溃恢复（T-06）
 *
 * 设计要点：
 *   - 默认 100ms 轮询（v3.11 plan 默认值）；可由 `OPENAWORK_HANDOFF_WATCHER_INTERVAL_MS` 调整
 *   - 单 gateway 进程单 watcher（singleton）；多 gateway 场景靠 SQLite UPDATE 抢占（claim 是原子）
 *   - 任务执行体通过 `createPhaseCAwareRunner()` 注入，按 toRoleLayer 分发到
 *     pm1-runner / pm2-runner / executor-runner
 *   - graceful shutdown：stop() 等待当前 tick 完成
 *
 * 这一层把 watcher 从 scheduler 拆出来，让 watcher 专心做 DB ↔ scheduler
 * 的桥接，scheduler 专心做"已知任务的生命周期"。
 */

import { randomUUID } from 'node:crypto';
import { resolveSessionPermissionMode } from '@openAwork/agent-core';
import { cleanUserFacingResultSummary, cleanUserFacingTaskTitle } from '@openAwork/shared';
import { sqliteAll, sqliteGet, sqliteRun } from '../../infra/db.js';
import { resolveInheritedRunCodeDisabled } from '../../session/session-runtime-policy.js';
import { buildSqlitePlaceholders, chunkSqliteBindValues } from '../../infra/sqlite-batch.js';
import {
  autoDismissFailedHandoffs,
  claimHandoff,
  computeAutoRetryAvailableAtMs,
  dismissLegacyDependencyCancelledHandoffs,
  failHandoff,
  getHandoff,
  isRecoverableFailedHandoff,
  listPendingHandoffs,
  reclaimAbandonedHandoffs,
  startHandoff,
  type HandoffRecord,
} from '../store/handoff-store.js';
import {
  findStaleHeartbeatCutoffIso,
  HEARTBEAT_STALE_AFTER_MS,
  touchSessionHeartbeat,
} from '../bus/heartbeat.js';
import { humanizePlanningFailureReason } from '../capability/planning-failure.js';
import { getBackgroundTaskScheduler, type BackgroundTaskScheduler } from './scheduler.js';
import { publishHandoffEvent, publishHallucinationEvent } from '../bus/team-events-bus.js';
import { clearPlanningProgressForHandoff } from './planning-progress.js';
import { recordTeamRuntimeIncident } from '../../team/team-runtime-diagnostics-store.js';
import { findOrCreateTeamRoleSession } from '../bus/team-session-create.js';
import {
  buildTeamRosterManifest,
  mergeDelegatedSystemPromptIntoMetadata,
  mergeMemberCapabilitiesIntoMetadata,
  mergeMemberModelIntoMetadata,
  mergeTeamRosterManifestIntoMetadata,
  resolveMemberCapabilities,
  resolveMemberModelForHandoff,
  resolveMemberSystemPrompt,
} from '../bus/resolve-member-model.js';
import { reconcilePm2QualityReview } from './pm2-quality-review-reconciler.js';
import { logGatewayError, logGatewayWarn } from '../../infra/gateway-logger.js';

const DEFAULT_WATCHER_INTERVAL_MS = 100;
/** 每 tick 有界扫描的待执行记录条数（T-21，配合游标滚动推进）。 */
const PENDING_SCAN_BATCH = 50;
const DEFAULT_RECOVERY_INTERVAL_MS = 5_000;
const DEFAULT_HEARTBEAT_STALE_MS = HEARTBEAT_STALE_AFTER_MS;
/**
 * 心跳超时回收的最大重试次数。
 *
 * 默认从 3 放宽到 30，与启动恢复（checkpoint-recovery）的 30 次保持一致：
 * 开发环境热重载 / 短暂重启会打断正在跑的 executor，若仍按 3 次判死，
 * 一次连续热重载就会把正常推进中的任务标成 `heartbeat-timeout-max-retry-exceeded`。
 * 崩溃恢复仍应有限次重试，超过 30 次才收敛为终态。
 */
const DEFAULT_MAX_RETRY = 30;
/**
 * #8 doom-loop wall-clock cutoff：handoff 进入 running/claimed 后超过这个时长
 * 仍未结束的，即使心跳新鲜也强制 failed。
 *
 * 多任务 Rust 项目的 executor 单任务就可能 20–40 分钟，pm2 父 handoff 要等
 * 全部子任务完成后才收口，30 分钟上限会把正常推进中的链路误杀为
 * `doom-loop-wallclock-timeout`。默认放宽到 6 小时，并支持
 * `OPENAWORK_HANDOFF_RUNNING_TOO_LONG_MS` 覆盖（0 表示关闭该守卫）。
 */
const DEFAULT_RUNNING_TOO_LONG_MS = 6 * 60 * 60 * 1000;

function resolveRunningTooLongMs(): number {
  const raw = globalThis.process?.env['OPENAWORK_HANDOFF_RUNNING_TOO_LONG_MS'];
  if (raw === undefined || raw.trim().length === 0) return DEFAULT_RUNNING_TOO_LONG_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_RUNNING_TOO_LONG_MS;
}

function readHandoffTaskTitle(payload: unknown): string {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return '任务';
  const record = payload as Record<string, unknown>;
  for (const key of ['goal', 'taskTitle', 'title', 'rewrittenIntent', 'sourceIntent', 'summary']) {
    const value = record[key];
    if (typeof value === 'string') {
      const title = cleanUserFacingTaskTitle(value);
      if (title) return title;
    }
  }
  return '任务';
}

/**
 * 判断被重新 claim 的 handoff 是否能沿用上次的执行会话。
 *
 * 仅当 `to_session_id` 仍指向同一用户的现存会话时复用；正常失败重试
 * （retryFailedHandoff）会把 `to_session_id` 置空，因此不会命中。
 */
function resolveRecoveredHandoffSession(record: HandoffRecord): string | null {
  if (!record.toSessionId) return null;
  const row = sqliteGet<{ id: string; user_id: string }>(
    `SELECT id, user_id FROM sessions WHERE id = ? LIMIT 1`,
    [record.toSessionId],
  );
  if (!row || row.user_id !== record.userId) return null;
  return row.id;
}

function readCompletedHandoffSummary(handoffId: string): string | null {
  const row = sqliteGet<{ result_json: string | null }>(
    `SELECT result_json FROM handoff_records WHERE id = ? LIMIT 1`,
    [handoffId],
  );
  if (!row?.result_json) return null;
  try {
    const parsed = JSON.parse(row.result_json) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const summary = (parsed as Record<string, unknown>)['summary'];
    return cleanUserFacingResultSummary(summary);
  } catch {
    return null;
  }
}

function formatCompletedMessage(input: {
  handoffId: string;
  toRoleLayer: string;
  payload: unknown;
}): string {
  const title = readHandoffTaskTitle(input.payload);
  const result = readCompletedHandoffSummary(input.handoffId);
  const prefix = input.toRoleLayer === 'reviewer' ? '评审已完成' : '已完成';
  if (result && result !== title && !title.includes(result)) {
    return `✅ ${prefix}：${title}\n${result}`;
  }
  return `✅ ${prefix}：${title}`;
}

interface AssignedMemberSessionSummary {
  id?: string;
  personaKey?: string;
  displayName?: string;
}

interface PendingHandoffDependencyState {
  reason?: string;
  status: 'cancelled' | 'failed' | 'ready' | 'waiting';
}

function readAssignedMemberSessionSummary(payload: unknown): AssignedMemberSessionSummary | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return null;
  }
  const assignedMember = (payload as Record<string, unknown>)['assignedMember'];
  if (
    typeof assignedMember !== 'object' ||
    assignedMember === null ||
    Array.isArray(assignedMember)
  ) {
    return null;
  }
  const record = assignedMember as Record<string, unknown>;
  const id = typeof record['id'] === 'string' && record['id'].trim() ? record['id'].trim() : null;
  const personaKey =
    typeof record['personaKey'] === 'string' && record['personaKey'].trim()
      ? record['personaKey'].trim()
      : null;
  const displayName =
    typeof record['displayName'] === 'string' && record['displayName'].trim()
      ? record['displayName'].trim()
      : null;
  if (!id && !personaKey && !displayName) {
    return null;
  }
  return {
    ...(id ? { id } : {}),
    ...(personaKey ? { personaKey } : {}),
    ...(displayName ? { displayName } : {}),
  };
}

function readDependencyHandoffIds(payload: unknown): string[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return [];
  }
  const raw = (payload as Record<string, unknown>)['dependencyHandoffIds'];
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  );
}

function evaluatePendingHandoffDependencies(record: HandoffRecord): PendingHandoffDependencyState {
  const dependencyHandoffIds = readDependencyHandoffIds(record.payload);
  if (dependencyHandoffIds.length === 0) {
    return { status: 'ready' };
  }

  const byId = new Map<string, { id: string; state: string; failure_reason: string | null }>();
  for (const batchIds of chunkSqliteBindValues(dependencyHandoffIds, 1)) {
    const rows = sqliteAll<{ id: string; state: string; failure_reason: string | null }>(
      `SELECT id, state, failure_reason
         FROM handoff_records
        WHERE user_id = ?
          AND id IN (${buildSqlitePlaceholders(batchIds.length)})`,
      [record.userId, ...batchIds],
    );
    for (const row of rows) {
      if (!byId.has(row.id)) {
        byId.set(row.id, row);
      }
    }
  }

  for (const dependencyHandoffId of dependencyHandoffIds) {
    const row = byId.get(dependencyHandoffId);
    if (!row) {
      return {
        status: 'failed',
        reason: `dependency-missing:${dependencyHandoffId}`,
      };
    }
    if (row.state === 'completed') {
      continue;
    }
    if (row.state === 'cancelled') {
      return {
        status: 'cancelled',
        reason: `dependency-cancelled:${dependencyHandoffId}${
          row.failure_reason ? `:${row.failure_reason}` : ''
        }`,
      };
    }
    if (row.state === 'failed') {
      return {
        status: 'failed',
        reason: `dependency-failed:${dependencyHandoffId}${
          row.failure_reason ? `:${row.failure_reason}` : ''
        }`,
      };
    }
    return { status: 'waiting' };
  }

  return { status: 'ready' };
}

function failPendingHandoffDueToDependency(record: HandoffRecord, reason: string): boolean {
  sqliteRun(
    `UPDATE handoff_records
        SET state = 'failed',
            failure_reason = ?,
            completed_at = datetime('now'),
            updated_at = datetime('now')
      WHERE id = ? AND state = 'pending' AND paused = 0`,
    [reason, record.id],
  );
  const updated = sqliteGet<{ state: string }>(
    `SELECT state FROM handoff_records WHERE id = ? LIMIT 1`,
    [record.id],
  );
  return updated?.state === 'failed';
}

/**
 * 上游 handoff 被主动取消时，后继 pending 也应随链接取消（而不是记为 failed）：
 * 「依赖被取消」不是执行失败，记 failed 会让旧链路失败持续污染 health / 可重试队列。
 */
function cancelPendingHandoffDueToDependency(record: HandoffRecord, reason: string): boolean {
  sqliteRun(
    `UPDATE handoff_records
        SET state = 'cancelled',
            failure_reason = ?,
            completed_at = datetime('now'),
            updated_at = datetime('now')
      WHERE id = ? AND state = 'pending' AND paused = 0`,
    [reason, record.id],
  );
  const updated = sqliteGet<{ state: string }>(
    `SELECT state FROM handoff_records WHERE id = ? LIMIT 1`,
    [record.id],
  );
  return updated?.state === 'cancelled';
}

/**
 * 单条 handoff 的"真正执行体"类型。
 *
 * 由 `createPhaseCAwareRunner()` 实现，按 toRoleLayer 分发到：
 *   - pm1 → runArtifactChain（spec/plan/tasks 产物链）
 *   - pm2 → pm2-runner（constitution check + dispatch + quality review）
 *   - executor/reviewer → runExecutionLayer（完整 stream 协议）
 */
export type HandoffTaskRunner = (input: {
  handoff: HandoffRecord;
  toSessionId: string;
  signal: AbortSignal;
}) => Promise<void>;

/** 默认 stub：标记完成，不做任何事。仅在未注入 taskRunner 时使用（测试场景）。 */
const defaultStubRunner: HandoffTaskRunner = async (_input) => {
  void _input;
};

export interface HandoffWatcherOptions {
  /** 主轮询间隔，默认 100ms */
  watcherIntervalMs?: number;
  /** 崩溃恢复扫描间隔，默认 5s */
  recoveryIntervalMs?: number;
  /** 心跳超时阈值，默认 60s（D51） */
  heartbeatStaleAfterMs?: number;
  /** 最大重试次数，默认 3（达到后改 fail 而不是无限重试） */
  maxRetry?: number;
  /**
   * #8 Doom-loop 墙钟超时：handoff 进入 running/claimed 后超过此时长仍未结束
   * 的，即使心跳还在更新也强制 failed（针对"工具死循环 / 推理失控"等持续
   * 假装活着的场景）。默认 30 分钟。0 或负数关闭此守卫。
   */
  runningTooLongMs?: number;
  /** 自定义任务执行体（测试 / T-09/T-10 注入） */
  taskRunner?: HandoffTaskRunner;
  /** 注入 scheduler（测试用） */
  scheduler?: BackgroundTaskScheduler;
}

export class HandoffWatcher {
  private timer: NodeJS.Timeout | null = null;
  private recoveryTimer: NodeJS.Timeout | null = null;
  private running = false;
  private tickInFlight = false;
  /**
   * T-21 待执行队列扫描游标：上一 tick 已扫描到的位置 `(createdAt, id)`。
   * 每 tick 只读取一批就绪判断所需的最早记录，然后向后推进；扫到队尾后回绕到队首。
   * 没有它时，固定读取队首 50 条会让第 51 条之后真正就绪的任务被前一批
   * 依赖等待 / 满额阻塞的记录永久遮挡。
   */
  private pendingScanCursor: { createdAt: string; id: string } | null = null;
  private readonly options: Required<Omit<HandoffWatcherOptions, 'taskRunner' | 'scheduler'>> & {
    taskRunner: HandoffTaskRunner;
    scheduler: BackgroundTaskScheduler;
  };

  constructor(options: HandoffWatcherOptions = {}) {
    this.options = {
      watcherIntervalMs: options.watcherIntervalMs ?? DEFAULT_WATCHER_INTERVAL_MS,
      recoveryIntervalMs: options.recoveryIntervalMs ?? DEFAULT_RECOVERY_INTERVAL_MS,
      heartbeatStaleAfterMs: options.heartbeatStaleAfterMs ?? DEFAULT_HEARTBEAT_STALE_MS,
      maxRetry: options.maxRetry ?? DEFAULT_MAX_RETRY,
      runningTooLongMs: options.runningTooLongMs ?? resolveRunningTooLongMs(),
      taskRunner: options.taskRunner ?? defaultStubRunner,
      scheduler: options.scheduler ?? getBackgroundTaskScheduler(),
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      // Isolate the background loop: a rejecting tick (e.g. transient SQLite
      // error) must not become an unhandled rejection that crashes the
      // gateway. Direct callers (tests / manual triggers) still observe the
      // rejection normally.
      this.tickOnce().catch((err: unknown) => {
        logGatewayError(
          '[watcher] tickOnce failed',
          err instanceof Error ? err.message : String(err),
        );
      });
    }, this.options.watcherIntervalMs);
    // unref 让 watcher 不阻挡进程退出（生产 gateway 进程退出时不需要 watcher 强制 keep-alive）
    this.timer.unref?.();

    this.recoveryTimer = setInterval(() => {
      this.recoveryTick().catch((err: unknown) => {
        logGatewayError(
          '[watcher] recoveryTick failed',
          err instanceof Error ? err.message : String(err),
        );
      });
    }, this.options.recoveryIntervalMs);
    this.recoveryTimer.unref?.();
  }

  /**
   * 停止 watcher。等待当前 tick 完成（最多 1s）。
   */
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    // 等待最多 1s 让 in-flight tick 收尾
    const deadline = Date.now() + 1000;
    while (this.tickInFlight && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  /**
   * 读取本 tick 的待执行批（T-21）。
   *
   * 从游标处向后取一批；若游标已到队尾（该位置之后没有 pending），回绕到队首重新开始，
   * 使被前一批阻塞的任务在后续 tick 仍有机会被看到。一批不足 `PENDING_SCAN_BATCH`
   * 说明已扫到队尾，游标复位，下一 tick 从队首开始。
   */
  private readPendingBatch(): HandoffRecord[] {
    let pending = listPendingHandoffs(PENDING_SCAN_BATCH, this.pendingScanCursor ?? undefined);
    if (pending.length === 0 && this.pendingScanCursor) {
      this.pendingScanCursor = null;
      pending = listPendingHandoffs(PENDING_SCAN_BATCH);
    }
    const last = pending.at(-1);
    this.pendingScanCursor =
      last && pending.length === PENDING_SCAN_BATCH
        ? { createdAt: last.createdAt, id: last.id }
        : null;
    return pending;
  }

  /**
   * 主轮询 tick：拉取 pending → claim → 创建子 session → 排队执行体。
   * 暴露为 public 方便测试 / 手动触发。
   */
  async tickOnce(): Promise<{ claimed: number; skipped: number }> {
    if (this.tickInFlight) {
      return { claimed: 0, skipped: 0 };
    }
    this.tickInFlight = true;
    try {
      const pending = this.readPendingBatch();
      let claimed = 0;
      let skipped = 0;
      for (const record of pending) {
        // Per-record resilience: each iteration claims a handoff then runs
        // member-model / persona / capability resolution + child-session
        // creation, any of which can throw (corrupt payload, JSON parse,
        // SQLite error). Without a per-record guard, ONE poison handoff would
        // abort the entire dispatch sweep — starving every other pending
        // handoff in the queue and orphaning this just-claimed record until
        // the recovery tick reclaims it. Isolate per record: skip the bad one
        // (the recovery tick re-pends any handoff left mid-claim) and let the
        // rest of the sweep proceed.
        try {
          const dependencyState = evaluatePendingHandoffDependencies(record);
          if (dependencyState.status === 'waiting') {
            skipped += 1;
            continue;
          }
          if (dependencyState.status === 'cancelled') {
            if (
              cancelPendingHandoffDueToDependency(
                record,
                `blocked-by-dependency:${dependencyState.reason ?? 'unknown'}`,
              )
            ) {
              const cancelledRecord = getHandoff({ userId: record.userId, handoffId: record.id });
              if (cancelledRecord) {
                publishHandoffEvent({
                  type: 'handoff.cancelled',
                  record: cancelledRecord,
                  payload: { reason: cancelledRecord.failureReason ?? 'blocked-by-dependency' },
                });
              }
            }
            skipped += 1;
            continue;
          }
          if (dependencyState.status === 'failed') {
            if (
              failPendingHandoffDueToDependency(
                record,
                `blocked-by-dependency:${dependencyState.reason ?? 'unknown'}`,
              )
            ) {
              const failedRecord = sqliteGet<{
                id: string;
                user_id: string;
                from_session_id: string;
                from_role_layer: string;
                to_role_layer: string;
                to_session_id: string | null;
                payload_json: string;
                result_json: string | null;
                state: string;
                claim_token: string | null;
                claimed_at: string | null;
                started_at: string | null;
                completed_at: string | null;
                failure_reason: string | null;
                retry_count: number;
                idempotency_key: string | null;
                client_request_id: string | null;
                paused: number;
                paused_at: string | null;
                paused_by_user_id: string | null;
                pause_reason: string | null;
                created_at: string;
                updated_at: string;
              }>(`SELECT * FROM handoff_records WHERE id = ? LIMIT 1`, [record.id]);
              if (failedRecord) {
                const eventRecord: HandoffRecord = {
                  id: failedRecord.id,
                  userId: failedRecord.user_id,
                  fromSessionId: failedRecord.from_session_id,
                  fromRoleLayer: failedRecord.from_role_layer as HandoffRecord['fromRoleLayer'],
                  toRoleLayer: failedRecord.to_role_layer as HandoffRecord['toRoleLayer'],
                  toSessionId: failedRecord.to_session_id,
                  payload: JSON.parse(failedRecord.payload_json),
                  resultJson: failedRecord.result_json
                    ? JSON.parse(failedRecord.result_json)
                    : null,
                  state: 'failed',
                  claimToken: failedRecord.claim_token,
                  claimedAt: failedRecord.claimed_at,
                  startedAt: failedRecord.started_at,
                  completedAt: failedRecord.completed_at,
                  failureReason: failedRecord.failure_reason,
                  retryCount: failedRecord.retry_count,
                  idempotencyKey: failedRecord.idempotency_key,
                  clientRequestId: failedRecord.client_request_id ?? null,
                  paused: failedRecord.paused === 1,
                  pausedAt: failedRecord.paused_at,
                  pausedByUserId: failedRecord.paused_by_user_id,
                  pauseReason: failedRecord.pause_reason,
                  createdAt: failedRecord.created_at,
                  updatedAt: failedRecord.updated_at,
                };
                recordTeamRuntimeIncident({
                  category: 'handoff_failure',
                  code: 'handoff-dependency-blocked',
                  context: {
                    dependencyReason: dependencyState.reason ?? 'unknown',
                    handoffId: eventRecord.id,
                    toRoleLayer: eventRecord.toRoleLayer,
                  },
                  message: eventRecord.failureReason ?? 'blocked-by-dependency',
                  severity: 'warning',
                  timestamp: Date.now(),
                  userId: eventRecord.userId,
                });
                publishHandoffEvent({
                  type: 'handoff.failed',
                  record: eventRecord,
                  payload: { reason: eventRecord.failureReason ?? 'blocked-by-dependency' },
                });
              }
            }
            skipped += 1;
            continue;
          }

          const claimToken = randomUUID();
          const claimedRecord = claimHandoff({
            handoffId: record.id,
            claimToken,
          });
          if (!claimedRecord) {
            skipped += 1;
            continue;
          }
          publishHandoffEvent({ type: 'handoff.claimed', record: claimedRecord });

          // 创建子 session
          // Phase 2：把该层成员在模板里绑定的模型（若有）注入子 session metadata，
          // 让 resolveStreamModelRoute 按 metadata.modelId/providerId 路由到指定模型。
          const memberModel = resolveMemberModelForHandoff({
            fromSessionId: record.fromSessionId,
            toRoleLayer: record.toRoleLayer,
            payload: record.payload,
          });
          // 自定义角色：把其人物提示词作为 delegatedSystemPrompt 注入，运行时用它当系统人设。
          const memberPersona = resolveMemberSystemPrompt({
            fromSessionId: record.fromSessionId,
            payload: record.payload,
          });

          // 从父 session 的 metadata 中继承 teamWorkspaceId，确保子 session 也能
          // 被 /team/runtime 的 listTeamRuntimeSessionRows 查询到（该查询通过
          // metadata.teamWorkspaceId 过滤）。没有这一步，PM1/PM2/executor/reviewer
          // 的 session 不会出现在前端的会话列表中。
          let childMetadataJson: string | undefined = undefined;
          try {
            const parentRow = sqliteGet<{ metadata_json: string }>(
              'SELECT metadata_json FROM sessions WHERE id = ? LIMIT 1',
              [record.fromSessionId],
            );
            if (parentRow?.metadata_json) {
              const parentMeta = JSON.parse(parentRow.metadata_json) as Record<string, unknown>;
              const inherited: Record<string, unknown> = {};
              if (typeof parentMeta['teamWorkspaceId'] === 'string') {
                inherited['teamWorkspaceId'] = parentMeta['teamWorkspaceId'];
              }
              if (typeof parentMeta['workingDirectory'] === 'string') {
                inherited['workingDirectory'] = parentMeta['workingDirectory'];
              }
              // 继承权限档位：team 成员在后台运行，无法与用户交互审批。
              // permissionMode 是规范键，仅在父会话确实表达过档位时才继承（已写规范键，
              // 或历史布尔 yoloMode === true）——auto-edit 父会话的子会话不得降级为 ask；
              // 父会话未表达时保持缺席（读取侧按 ask 兜底，不凭空写入）。
              // 旧布尔 yoloMode 同步保留，兼容仍直接读取它的历史消费方。
              if (parentMeta['permissionMode'] !== undefined || parentMeta['yoloMode'] === true) {
                inherited['permissionMode'] = resolveSessionPermissionMode(parentMeta);
              }
              if (parentMeta['yoloMode'] === true) {
                inherited['yoloMode'] = true;
              }
              // 继承会话级「PTC 模式」关闭态：与 `dialogueMode` / `run_code` 的可见性判定
              // （`session-tool-visibility.ts`）和 PTC 指导段（`isRunCodePromptEnabled`）同口径，
              // 都读会话自身 metadata。不继承时团队会话关掉 PTC，handoff 派生的成员会话
              // 照旧有 `run_code`、照旧被注入 PTC 指导段。
              // 只继承「关闭」（该键存禁用、缺席 = 可用），父会话未关闭时保持键缺席。
              const inheritedRunCodeDisabled = resolveInheritedRunCodeDisabled(parentMeta);
              if (inheritedRunCodeDisabled !== undefined) {
                inherited['runCodeDisabled'] = inheritedRunCodeDisabled;
              }
              if (Object.keys(inherited).length > 0) {
                childMetadataJson = JSON.stringify(inherited);
              }
            }
          } catch (err) {
            logGatewayWarn(
              `[watcher] 读取父 session metadata 失败：${err instanceof Error ? err.message : String(err)}`,
            );
          }

          childMetadataJson = mergeMemberModelIntoMetadata(childMetadataJson, memberModel);
          childMetadataJson = mergeDelegatedSystemPromptIntoMetadata(
            childMetadataJson,
            memberPersona?.systemPrompt,
          );
          // 模板初始能力绑定（skills / mcp）注入子 session metadata。
          const memberCaps = resolveMemberCapabilities({
            fromSessionId: record.fromSessionId,
            toRoleLayer: record.toRoleLayer,
            payload: record.payload,
          });
          childMetadataJson = mergeMemberCapabilitiesIntoMetadata(childMetadataJson, memberCaps);
          // 动态注入「团队编制清单」：把当前实时花名册（含自定义角色）按层渲染，
          // 让子 session 的成员感知上下游有谁、各自擅长什么 —— 上下关联处的动态提示词。
          const assignedMember = readAssignedMemberSessionSummary(record.payload);
          const rosterManifest = buildTeamRosterManifest({
            fromSessionId: record.fromSessionId,
            currentLayer: record.toRoleLayer,
            ...(assignedMember?.personaKey ? { currentPersonaKey: assignedMember.personaKey } : {}),
          });
          childMetadataJson = mergeTeamRosterManifestIntoMetadata(
            childMetadataJson,
            rosterManifest,
          );
          // 崩溃/重启恢复后同一个 handoff 重新 claim：沿用上次已绑定的子会话，
          // 保留该会话此前产出的阶段产物（例如 PM1 已完成的 spec/plan），避免新建
          // 会话从头重跑。正常失败重试（retryFailedHandoff）会先清空 to_session_id，
          // 仍走新建会话路径。
          const recoveredSessionId = resolveRecoveredHandoffSession(record);
          const { sessionId: toSessionId } =
            recoveredSessionId !== null
              ? { sessionId: recoveredSessionId }
              : findOrCreateTeamRoleSession({
                  userId: record.userId,
                  roleLayer: record.toRoleLayer,
                  teamParentSessionId: record.fromSessionId,
                  handoffState: 'running',
                  personaKey: assignedMember?.personaKey,
                  displayName: assignedMember?.displayName ?? assignedMember?.id,
                  ...(childMetadataJson ? { metadataJson: childMetadataJson } : {}),
                });

          const startOk = startHandoff({
            handoffId: record.id,
            claimToken,
            toSessionId,
          });
          if (!startOk) {
            // 极少数情况：start 失败（比如刚被 cancel）；直接跳过
            skipped += 1;
            continue;
          }
          const startedRecord = { ...claimedRecord, toSessionId, state: 'running' as const };
          publishHandoffEvent({ type: 'handoff.started', record: startedRecord });
          claimed += 1;

          // 排队执行体（scheduler 会异步跑）
          this.scheduleHandoffTask({
            handoff: startedRecord,
            toSessionId,
            claimToken,
          });
        } catch (err) {
          // One handoff failing to dispatch must not abort the sweep. The
          // recovery tick re-pends any handoff left in `claimed`/`running`
          // past its heartbeat, so a record that threw after being claimed is
          // retried later rather than silently lost.
          skipped += 1;
          logGatewayError(
            `[watcher] 派发 handoff ${record.id} 失败，跳过该条继续本轮扫描：${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      await this.reconcilePendingPm2QualityReviews();
      return { claimed, skipped };
    } finally {
      this.tickInFlight = false;
    }
  }

  /**
   * 崩溃恢复 tick：把超过心跳超时的 claimed/running 退回 pending。
   * 也可手动触发用于测试。
   *
   * 对每条被 reclaim 的 handoff 发 'handoff.reclaimed' 事件，
   * 对达到 maxRetry 改 failed 的发 'handoff.failed' 事件，
   * 让前端实时感知崩溃恢复结果。
   */
  async recoveryTick(): Promise<{ recovered: number; failed: number }> {
    try {
      const legacyDismissed = dismissLegacyDependencyCancelledHandoffs();
      if (legacyDismissed > 0) {
        logGatewayWarn(
          `[watcher] recovery 自动收敛历史 dependency-cancelled 失败 ${legacyDismissed} 条为 cancelled`,
        );
      }
    } catch (e) {
      logGatewayWarn(
        `[watcher] recovery 收敛历史 dependency-cancelled 失败失败：${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
    const cutoff = findStaleHeartbeatCutoffIso(this.options.heartbeatStaleAfterMs);
    // #8 doom-loop 墙钟阈值：started_at 早于此截止值的 running/claimed handoff
    // 即使心跳还在也强制 failed。复用 findStaleHeartbeatCutoffIso 的格式
    // ('YYYY-MM-DD HH:MM:SS' UTC) 与 SQLite datetime('now') 写入格式一致，
    // 让字符串比较产生正确时间序。runningTooLongMs<=0 时关闭此守卫。
    const runningStartedBeforeIso =
      this.options.runningTooLongMs > 0
        ? findStaleHeartbeatCutoffIso(this.options.runningTooLongMs)
        : undefined;
    const { reclaimedIds, failedIds } = reclaimAbandonedHandoffs({
      staleHeartbeatBeforeIso: cutoff,
      maxRetry: this.options.maxRetry,
      runningStartedBeforeIso,
    });

    // 对每条处理过的 handoff 拉取最新记录并发事件
    if (reclaimedIds.length > 0 || failedIds.length > 0) {
      const { getHandoffById } = await import('../store/handoff-store.js');
      const { setSubstate } = await import('../store/substate-store.js');
      // Per-id resilience: the reclaim/fail STATE is already committed
      // atomically by reclaimAbandonedHandoffs above; these loops only emit
      // events / incidents. A throw on one id (e.g. getHandoffById SQLite
      // error) must not skip emission for the remaining ids, so isolate each.
      for (const id of reclaimedIds) {
        try {
          const record = getHandoffById(id);
          if (record) {
            publishHandoffEvent({ type: 'handoff.reclaimed', record });
          }
        } catch (err) {
          logGatewayError(
            `[watcher] recovery 发布 reclaimed 事件失败（${id}），跳过继续：${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      for (const id of failedIds) {
        try {
          const record = getHandoffById(id);
          if (record) {
            recordTeamRuntimeIncident({
              category: 'handoff_failure',
              code: 'handoff-recovery-failed',
              context: {
                handoffId: record.id,
                retryCount: record.retryCount,
                toRoleLayer: record.toRoleLayer,
              },
              message: record.failureReason ?? 'heartbeat-timeout',
              severity: 'error',
              timestamp: Date.now(),
              userId: record.userId,
            });
            // 同步把 to_session 的 substate 推到 'failed'，让前端进度条立刻反映终态
            if (record.toSessionId) {
              try {
                setSubstate({
                  sessionId: record.toSessionId,
                  substate: 'failed',
                  userId: record.userId,
                  roleLayer: record.toRoleLayer,
                });
              } catch (e) {
                logGatewayWarn(
                  `[watcher] recovery setSubstate('failed') 失败：${e instanceof Error ? e.message : String(e)}`,
                );
              }
            }
            publishHandoffEvent({
              type: 'handoff.failed',
              record,
              payload: { reason: record.failureReason ?? 'heartbeat-timeout' },
            });
          }
        } catch (err) {
          logGatewayError(
            `[watcher] recovery 处理 failed handoff ${id} 失败，跳过继续：${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    }
    // ─── Stale session state_status recovery ────────────────────────────────
    // 进程崩溃（OOM/SIGKILL）后 session 可能永久卡在 state_status='running'：
    // 正常路径的 catch/finally 来不及执行，runtime_thread 行的 heartbeat 停止
    // 更新但行本身还在。前端 2.5s polling 会持续空转，用户看到"正在运行"但
    // 永远没有新内容。这里检测：state_status='running' 且 runtime_thread 心跳
    // 已过期（或行不存在），则重置为 idle。只处理 team session（有 role_layer）
    // 避免误伤 chat 端正常的长时间 stream。
    try {
      const { SESSION_RUNTIME_THREAD_STALE_AFTER_MS } =
        await import('../../session/session-runtime-thread-store.js');
      const { setPersistedSessionStateStatus } = await import('../../routes/stream.js');
      const staleThreadCutoffMs = Date.now() - SESSION_RUNTIME_THREAD_STALE_AFTER_MS;
      const stuckSessions = sqliteAll<{ id: string; user_id: string }>(
        `SELECT s.id, s.user_id
           FROM sessions s
          WHERE s.state_status = 'running'
            AND s.role_layer IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM session_runtime_threads t
               WHERE t.session_id = s.id
                 AND t.heartbeat_at_ms > ?
            )`,
        [staleThreadCutoffMs],
      );
      for (const stuck of stuckSessions) {
        try {
          setPersistedSessionStateStatus({
            sessionId: stuck.id,
            status: 'idle',
            userId: stuck.user_id,
          });
        } catch (e) {
          logGatewayWarn(
            `[watcher] stale session reset failed (${stuck.id}): ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
    } catch (err) {
      // Best-effort: 不阻塞 recoveryTick 主流程
      logGatewayWarn(
        `[watcher] stale session sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // ─── Reception awaiting_downstream 死锁兜底 ──────────────────────────────
    // reception 派发后置 substate='awaiting_downstream'，正常由下游进度/完成事件
    // 驱动 UI。但若整条下游链全部终止（completed/failed/cancelled）却没有任何
    // 进度回流，reception 会永久停在 awaiting_downstream → 用户界面死锁。这里兜底：
    // 检测「reception 处于 awaiting_downstream 且其下游子树已无任何存活 handoff」，
    // 重置 substate 并写一条 assistant 反馈，避免无限等待。
    try {
      await this.reconcileStuckReceptionSessions();
    } catch (err) {
      logGatewayWarn(
        `[watcher] reception awaiting_downstream sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return { recovered: reclaimedIds.length, failed: failedIds.length };
  }

  // ─── Internal ────────────────────────────────────────────────────────────

  private async reconcilePendingPm2QualityReviews(): Promise<void> {
    const candidates = sqliteAll<{ id: string; user_id: string; to_session_id: string | null }>(
      `SELECT id, user_id, to_session_id
         FROM handoff_records
        WHERE state = 'running' AND to_role_layer = 'pm2'`,
    ).map((row) => ({
      handoffId: row.id,
      userId: row.user_id,
      toSessionId: row.to_session_id,
    }));
    for (const candidate of candidates) {
      // §0.148: a pm2 handoff stays `running` while its e/f/g children work,
      // but the pm2 runner's own `run` has already returned — so nothing else
      // refreshes the pm2 session heartbeat. Only the streaming path writes
      // heartbeats; pm2 uses non-streaming LLM calls. Without this touch the
      // crash-recovery reclaim (which treats a stale / NULL last_heartbeat as
      // abandoned) re-pends a perfectly healthy pm2 that is merely awaiting its
      // children — duplicating the whole d→e/f/g dispatch. A genuine
      // watcher/process crash stops these ticks, so the heartbeat then goes
      // stale and recovery correctly reclaims on restart.
      if (candidate.toSessionId) {
        try {
          touchSessionHeartbeat(candidate.toSessionId);
        } catch {
          /* best-effort liveness ping */
        }
      }
      // Per-candidate resilience: reconcilePm2QualityReview can reject (its
      // own catch handler does SQLite + audit work that may throw). This loop
      // runs at the tail of tickOnce, so one poison pm2 review used to abort
      // the whole sweep — starving every other pending quality review AND
      // rejecting the entire tick. Isolate per candidate so the rest of the
      // pending pm2 reviews still reconcile this tick.
      try {
        await reconcilePm2QualityReview({
          pm2HandoffId: candidate.handoffId,
          userId: candidate.userId,
        });
      } catch (err) {
        logGatewayError(
          `[watcher] pm2 质量评审 ${candidate.handoffId} 协调失败，跳过该条继续本轮：${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  /**
   * Reception awaiting_downstream 死锁兜底扫描。
   *
   * 找出所有 substate='awaiting_downstream' 的 reception session，检查其下游子树
   * （沿 team_parent_session_id 递归）是否还有任何**存活**（非终止）的 handoff：
   *   - 还有存活 handoff → 下游仍在跑，跳过（正常）。
   *   - 无任何存活 handoff（全 completed/failed/cancelled，或压根没派生出 handoff）
   *     → 下游链已彻底结束却没驱动 reception 复位 → 死锁。重置 substate 为 idle，
   *     并写一条 assistant 消息告知用户最终结果（若有失败/取消则提示可重试）。
   *
   * 每条 reception 独立 try/catch，单条出错不影响其余。
   */
  private async reconcileStuckReceptionSessions(): Promise<void> {
    // 年龄护栏：只处理已在 awaiting_downstream 停留超过 15 秒的 reception。
    // pm1→pm2 等自动链切换之间存在「上游已 completed、下游尚未创建」的
    // 微秒级窗口；15 秒已远超链切换延迟，但不会让用户在下游全部终止后等太久。
    // 原为 60s（heartbeatStaleAfterMs），但实际体验中太长导致用户看到卡顿。
    const RECEPTION_STUCK_CUTOFF_MS = 15_000;
    const cutoffIso = findStaleHeartbeatCutoffIso(RECEPTION_STUCK_CUTOFF_MS);
    const stuck = sqliteAll<{ id: string; user_id: string }>(
      `SELECT id, user_id
         FROM sessions
        WHERE role_layer = 'reception'
          AND substate = 'awaiting_downstream'
          AND (substate_updated_at IS NULL OR substate_updated_at < ?)`,
      [cutoffIso],
    );
    if (stuck.length === 0) return;

    const { setSubstate } = await import('../store/substate-store.js');

    for (const reception of stuck) {
      try {
        // 子树里（不含 reception 自身）所有存活 handoff 计数。reception 自己不会有
        // to/from 之外的 handoff；这里用 session 树覆盖 pm1/pm2/executor/reviewer。
        const liveRow = sqliteGet<{ c: number }>(
          `WITH RECURSIVE session_tree(id) AS (
             SELECT id FROM sessions WHERE id = ? AND user_id = ?
             UNION ALL
             SELECT child.id FROM sessions child
               JOIN session_tree tree ON child.team_parent_session_id = tree.id
              WHERE child.user_id = ?
           )
           SELECT COUNT(*) AS c
             FROM handoff_records h
            WHERE h.user_id = ?
              AND h.state NOT IN ('completed', 'failed', 'cancelled')
              AND (
                h.from_session_id IN (SELECT id FROM session_tree)
                OR h.to_session_id IN (SELECT id FROM session_tree)
              )`,
          [reception.id, reception.user_id, reception.user_id, reception.user_id],
        );
        const liveCount = liveRow?.c ?? 0;
        if (liveCount > 0) {
          // 下游仍在跑，正常等待。
          continue;
        }

        // 子树是否产生过 handoff（用于区分「从未派发」与「派发后全终止」）。
        const terminalRow = sqliteGet<{ total: number; failedOrCancelled: number }>(
          `WITH RECURSIVE session_tree(id) AS (
             SELECT id FROM sessions WHERE id = ? AND user_id = ?
             UNION ALL
             SELECT child.id FROM sessions child
               JOIN session_tree tree ON child.team_parent_session_id = tree.id
              WHERE child.user_id = ?
           )
           SELECT
             COUNT(*) AS total,
             SUM(CASE WHEN h.state IN ('failed', 'cancelled') THEN 1 ELSE 0 END) AS failedOrCancelled
           FROM handoff_records h
          WHERE h.user_id = ?
            AND (
              h.from_session_id IN (SELECT id FROM session_tree)
              OR h.to_session_id IN (SELECT id FROM session_tree)
            )`,
          [reception.id, reception.user_id, reception.user_id, reception.user_id],
        );
        const total = terminalRow?.total ?? 0;
        const failedOrCancelled = terminalRow?.failedOrCancelled ?? 0;

        // 重置 reception substate，解除前端死锁。
        setSubstate({
          sessionId: reception.id,
          substate: 'idle',
          userId: reception.user_id,
          roleLayer: 'reception',
        });
        sqliteRun(
          `UPDATE sessions
              SET state_status = 'idle',
                  updated_at = datetime('now')
            WHERE id = ? AND user_id = ?`,
          [reception.id, reception.user_id],
        );

        // 写一条用户可见反馈（只在「派发过但全部终止」且含失败/取消时提示重试，
        // 避免对正常完成的任务也刷无谓提示）。
        if (total > 0 && failedOrCancelled > 0) {
          try {
            const { appendSessionMessageV2 } = await import('../../message/message-v2-adapter.js');
            appendSessionMessageV2({
              sessionId: reception.id,
              userId: reception.user_id,
              role: 'assistant',
              agentId: 'interaction-agent',
              content: [
                {
                  type: 'text',
                  text: '团队的下游任务已全部结束，但其中有失败或被取消的环节，任务未能正常完成。你可以查看详情后重试或调整需求。',
                },
              ],
              clientRequestId: null,
            });
          } catch (ackErr) {
            logGatewayWarn(
              `[watcher] reception 死锁兜底反馈写入失败（${reception.id}）：${ackErr instanceof Error ? ackErr.message : String(ackErr)}`,
            );
          }
          recordTeamRuntimeIncident({
            category: 'handoff_failure',
            code: 'reception-awaiting-downstream-deadlock',
            context: { receptionSessionId: reception.id, totalHandoffs: total, failedOrCancelled },
            message: 'reception 停在 awaiting_downstream 但下游链已全部终止',
            severity: 'warning',
            timestamp: Date.now(),
            userId: reception.user_id,
          });
        }
      } catch (err) {
        logGatewayWarn(
          `[watcher] reception ${reception.id} awaiting_downstream 兜底失败，跳过：${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  private scheduleHandoffTask(input: {
    handoff: HandoffRecord;
    toSessionId: string;
    claimToken: string;
  }): void {
    this.options.scheduler.schedule({
      id: `handoff:${input.handoff.id}`,
      meta: {
        handoffId: input.handoff.id,
        toSessionId: input.toSessionId,
        toRoleLayer: input.handoff.toRoleLayer,
        userId: input.handoff.userId,
      },
      run: async (signal) => {
        // §0.148: keep the to_session heartbeat fresh for the entire in-process
        // run. Only the streaming executor/reviewer path (stream-model-round)
        // writes heartbeats; pm1 (artifact chain) and pm2 use non-streaming LLM
        // calls, so their freshly-created child sessions stay last_heartbeat=NULL
        // — which the crash-recovery reclaim query treats as IMMEDIATELY stale.
        // With the 5s recovery tick that re-pends a healthy, still-running pm1
        // within seconds (duplicate child session + duplicate LLM spend). Stamp
        // once up front, then pump at staleMs/3 so a live run never trips the
        // stale cutoff, while a real crash stops the pump (interval dies with the
        // process) and recovery still fires after the full stale window.
        touchSessionHeartbeat(input.toSessionId);
        const heartbeatPumpMs = Math.max(1_000, Math.floor(this.options.heartbeatStaleAfterMs / 3));
        const heartbeatPump = setInterval(() => {
          try {
            touchSessionHeartbeat(input.toSessionId);
          } catch {
            /* best-effort liveness ping */
          }
        }, heartbeatPumpMs);
        // Don't let the liveness pump keep the process alive on its own; it is
        // always cleared in `finally` when the run settles, but unref-ing keeps
        // it consistent with the watcher's other timers.
        heartbeatPump.unref?.();
        heartbeatPump.unref?.();
        try {
          await this.options.taskRunner({
            handoff: input.handoff,
            toSessionId: input.toSessionId,
            signal,
          });
          if (signal.aborted) {
            return;
          }
          // T-09/T-10 注入的 runner 自己负责 completeHandoff；这里只做兜底：
          // 若 runner 是默认 stub（什么都没做），状态仍是 running，需要补
          // 调一次 complete 让前端能看到终态。runner 自己 complete 过则
          // completeHandoff 第二次会因状态不再是 running 而返回 false，无副作用。
          const { completeHandoff } = await import('../store/handoff-store.js');
          const didComplete =
            input.handoff.toRoleLayer === 'pm2'
              ? false
              : completeHandoff({
                  handoffId: input.handoff.id,
                  claimToken: input.claimToken,
                });
          if (didComplete) {
            // 任务完成事实回填到 .agentdocs/tasks.md（网关统一写入，避免 executor
            // 在 ownedPaths 守卫下无法修改共享任务清单导致勾选永远停在 `[ ]`）。
            if (
              input.handoff.toRoleLayer === 'executor' ||
              input.handoff.toRoleLayer === 'reviewer'
            ) {
              try {
                const { markCompletedTaskInWorkspaceTasks } =
                  await import('./workspace-task-completion.js');
                markCompletedTaskInWorkspaceTasks({
                  userId: input.handoff.userId,
                  fromSessionId: input.handoff.fromSessionId,
                  payload: input.handoff.payload,
                });
              } catch (taskSyncErr) {
                logGatewayWarn(
                  `[watcher] 回填任务完成状态失败（${input.handoff.id}）：${
                    taskSyncErr instanceof Error ? taskSyncErr.message : String(taskSyncErr)
                  }`,
                );
              }
            }

            // 幻觉检测门禁 — handoff 完成后验证 agent 输出是否真实
            //（参考 hermes-agent v0.13.0）
            try {
              const { listSessionMessagesV2 } = await import('../../message/message-v2-adapter.js');
              const messages = listSessionMessagesV2({
                sessionId: input.toSessionId,
                userId: input.handoff.userId,
              });
              // 检查最后一条 assistant 消息是否为空或包含错误标志
              const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
              if (lastAssistant) {
                const issues: Array<{ type: string; detail: string }> = [];
                const content = lastAssistant.content;
                const hasText = content.some((c) => c.type === 'text' && c.text.trim().length > 0);
                if (!hasText) {
                  issues.push({
                    type: 'empty_output',
                    detail: 'handoff 标记完成但最后一条 assistant 消息无文本内容',
                  });
                }
                // 检查是否包含错误标志但状态是 completed
                const hasErrorFlag = content.some(
                  (c) => c.type === 'text' && /^(error|failed|❌|⚠️.*fail)/i.test(c.text.trim()),
                );
                if (hasErrorFlag) {
                  issues.push({
                    type: 'output_mismatch',
                    detail: 'handoff 标记完成但输出包含错误标志',
                  });
                }
                if (issues.length > 0) {
                  publishHallucinationEvent({
                    userId: input.handoff.userId,
                    sessionId: input.toSessionId,
                    nodeId: input.handoff.id,
                    issues,
                  });
                }
              }
            } catch (hallucinationErr) {
              // 幻觉检测失败不影响 handoff 完成流程
              logGatewayWarn(
                `[watcher] 幻觉检测失败：${hallucinationErr instanceof Error ? hallucinationErr.message : String(hallucinationErr)}`,
              );
            }

            publishHandoffEvent({
              type: 'handoff.completed',
              record: {
                ...input.handoff,
                toSessionId: input.toSessionId,
                state: 'completed' as const,
              },
            });

            // 在 toSession 写入完成消息，确保各层级 session 有完整的对话记录。
            // executor/reviewer 走 stream 管线已有 assistant 消息，但缺少明确的
            // "任务完成"状态消息；pm1 的完成消息同样缺失。这里补上让前端 recovery
            // 能拉取到完整的生命周期记录。
            try {
              const { appendSessionMessageV2 } =
                await import('../../message/message-v2-adapter.js');
              appendSessionMessageV2({
                sessionId: input.toSessionId,
                userId: input.handoff.userId,
                role: 'assistant',
                agentId: input.handoff.toRoleLayer,
                content: [
                  {
                    type: 'text',
                    text: formatCompletedMessage({
                      handoffId: input.handoff.id,
                      toRoleLayer: input.handoff.toRoleLayer,
                      payload: input.handoff.payload,
                    }),
                  },
                ],
                clientRequestId: `handoff:${input.handoff.id}:completed`,
              });
            } catch (msgErr) {
              logGatewayWarn(
                `[watcher] 写 handoff 完成消息失败：${msgErr instanceof Error ? msgErr.message : String(msgErr)}`,
              );
            }
          }

          // ─── 五层架构自动链式派发 ─────────────────────────────────────
          // 当一层完成后，自动创建下一层的 handoff：
          //   pm1 完成 → 创建 pm1→pm2（d 层接管 dispatch）
          //   pm2 的 dispatch 由 pm2-runner 自己创建（d→e/f/g）
          //   executor/reviewer 完成 → 不再链式（终端层）
          if (didComplete && input.handoff.toRoleLayer === 'pm1') {
            try {
              const { createHandoff } = await import('../store/handoff-store.js');
              const { sqliteGet } = await import('../../infra/db.js');

              // Fix #3: 验证 toSessionId 确实存在且属于同一用户，避免 FK 约束失败
              const sessionExists = sqliteGet<{ id: string }>(
                `SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1`,
                [input.toSessionId, input.handoff.userId],
              );
              if (!sessionExists) {
                console.warn(
                  `[watcher] auto-chain pm1→pm2 skipped: toSessionId ${input.toSessionId} not found for user`,
                );
                return;
              }

              // 读取 c 层 handoff 的 result_json（含 spec/plan/tasks artifact ids）
              const completedRow = sqliteGet<{ result_json: string | null }>(
                `SELECT result_json FROM handoff_records WHERE id = ? LIMIT 1`,
                [input.handoff.id],
              );
              let resultJson: Record<string, unknown> | null = null;
              if (completedRow?.result_json) {
                try {
                  resultJson = JSON.parse(completedRow.result_json) as Record<string, unknown>;
                } catch {
                  /* ignore */
                }
              }
              // 从原始 handoff payload 读 teamWorkspaceId
              const originalPayload = input.handoff.payload as Record<string, unknown> | null;
              const teamWorkspaceId =
                typeof originalPayload?.['teamWorkspaceId'] === 'string'
                  ? originalPayload['teamWorkspaceId']
                  : null;

              const nextHandoff = createHandoff({
                userId: input.handoff.userId,
                fromSessionId: input.toSessionId,
                fromRoleLayer: 'pm1',
                toRoleLayer: 'pm2',
                // 父 handoff 此刻已是终态（completeHandoff 先于本链执行），活跃父继承
                // 路径不再成立（resolveSessionTurnClientRequestId 只继承 pending/claimed/
                // running 的父 handoff）。回合键必须显式携带，否则 pm2 及其下游记录落
                // NULL、回退用户回合无法删除；不得为此外放宽 resolver 去继承终态父。
                clientRequestId: input.handoff.clientRequestId,
                // 幂等键：以 pm1 handoff id 派生。auto-chain 可能因双 tick / 进程重启
                // 后的重放被触发多次；没有幂等键时每次都会新建一条 pm1→pm2，导致 pm2
                // 重复接管 + 重复 d→e/f/g 派发 + 重复 LLM 花费。createHandoff 命中已存在
                // 的 idempotencyKey 会直接返回原记录（不再 INSERT），天然去重。
                idempotencyKey: `auto-chain:pm1-pm2:${input.handoff.id}`,
                payload: {
                  resultJson,
                  teamWorkspaceId,
                  sourceIntent: originalPayload?.['sourceIntent'] ?? null,
                  rewrittenIntent: originalPayload?.['rewrittenIntent'] ?? null,
                  // 传递全局升级轮次：PM1 的 escalationRound 来自 return-to-c 路径
                  // 的 globalEscalationRound，需要透传到 PM2 的 payload，
                  // 否则每次新建 PM2 handoff 的 retry_count=0 会导致断路器失效。
                  ...(typeof originalPayload?.['escalationRound'] === 'number'
                    ? { globalEscalationRound: originalPayload['escalationRound'] }
                    : {}),
                  ...(typeof originalPayload?.['qualityReviewRound'] === 'number'
                    ? { qualityReviewRound: originalPayload['qualityReviewRound'] }
                    : {}),
                },
              });
              publishHandoffEvent({ type: 'handoff.created', record: nextHandoff });

              // 向 pm1 session 写入转交消息，让 pm1 的对话历史记录任务已转交 PM2。
              try {
                const { appendSessionMessageV2 } =
                  await import('../../message/message-v2-adapter.js');
                appendSessionMessageV2({
                  sessionId: input.toSessionId,
                  userId: input.handoff.userId,
                  role: 'assistant',
                  agentId: 'cassandra',
                  content: [
                    {
                      type: 'text',
                      text: '📋 方案和任务清单已整理完成，接下来会自动安排执行。',
                    },
                  ],
                  clientRequestId: `handoff:${input.handoff.id}:auto-chain-pm2`,
                });

                // 如果 PM1 是质量反馈退回的重新规划，也向 reception session 写消息
                // 让用户在接待层对话流中看到"已修正并重新提交"的反馈。
                const isQualityFeedback = originalPayload?.['isQualityFeedback'] === true;
                if (isQualityFeedback) {
                  const receptionSessionId = sqliteGet<{ from_session_id: string }>(
                    `SELECT from_session_id FROM handoff_records
                     WHERE to_role_layer = 'pm1' AND to_session_id = ?
                     ORDER BY created_at DESC LIMIT 1`,
                    [input.toSessionId],
                  )?.from_session_id;
                  if (receptionSessionId) {
                    appendSessionMessageV2({
                      sessionId: receptionSessionId,
                      userId: input.handoff.userId,
                      role: 'assistant',
                      agentId: 'interaction-agent',
                      content: [
                        {
                          type: 'text',
                          text: '✅ 已根据反馈更新方案，接下来会重新整理任务并继续执行。',
                        },
                      ],
                      clientRequestId: `handoff:${input.handoff.id}:replan-submitted`,
                    });
                  }
                }
              } catch (msgErr) {
                logGatewayWarn(
                  `[watcher] 写 pm1→pm2 转交消息失败：${msgErr instanceof Error ? msgErr.message : String(msgErr)}`,
                );
              }
            } catch (err) {
              recordTeamRuntimeIncident({
                category: 'handoff_failure',
                code: 'handoff-auto-chain-pm1-pm2-failed',
                context: {
                  fromSessionId: input.toSessionId,
                  handoffId: input.handoff.id,
                },
                message: err instanceof Error ? err.message : String(err),
                severity: 'warning',
                timestamp: Date.now(),
                userId: input.handoff.userId,
              });
              console.warn(
                `[watcher] auto-chain pm1→pm2 failed: ${err instanceof Error ? err.message : String(err)}`,
              );
              // #10 reception→pm1 自动链断裂的用户侧反馈：当 pm1 层完成但
              // pm1→pm2 链式派发失败时，pm1 的产物（spec/plan/tasks）已落库，
              // 但 pm2 不会接管 → 用户在 reception 里看到 pm1 完成却无后续动作。
              // 写一条 assistant 消息到 reception session（input.handoff.fromSessionId
              // 即 reception session id）让用户明确知道链路断了，可以手动重试或调整。
              try {
                const { appendSessionMessageV2 } =
                  await import('../../message/message-v2-adapter.js');
                appendSessionMessageV2({
                  sessionId: input.handoff.fromSessionId,
                  userId: input.handoff.userId,
                  role: 'assistant',
                  agentId: 'prometheus',
                  content: [
                    {
                      type: 'text',
                      text: '团队已完成方案整理，但启动执行时出现异常，请稍后重试或调整需求。',
                    },
                  ],
                  clientRequestId: null,
                });
              } catch (ackErr) {
                logGatewayWarn(
                  `[watcher] auto-chain failure ack write failed: ${ackErr instanceof Error ? ackErr.message : String(ackErr)}`,
                );
              }
            }
          }

          // ─── d.4 质量评审触发：executor/reviewer 全部完成后 ─────────────
          // 当一个 executor/reviewer handoff 完成时，检查同一 pm2 session
          // 下的所有子 handoff 是否都已完成。如果是，触发完整的双重 review
          // （spec review + quality review）并根据结果做失败分流。
          if (
            input.handoff.toRoleLayer === 'executor' ||
            input.handoff.toRoleLayer === 'reviewer'
          ) {
            // 向 pm2 session 写入子任务完成进度消息，让 pm2 的对话历史记录
            // 每个 executor/reviewer 的完成情况。
            try {
              const { appendSessionMessageV2 } =
                await import('../../message/message-v2-adapter.js');
              appendSessionMessageV2({
                sessionId: input.handoff.fromSessionId,
                userId: input.handoff.userId,
                role: 'assistant',
                agentId: 'zeus',
                content: [
                  {
                    type: 'text',
                    text: formatCompletedMessage({
                      handoffId: input.handoff.id,
                      toRoleLayer: input.handoff.toRoleLayer,
                      payload: input.handoff.payload,
                    }),
                  },
                ],
                clientRequestId: `handoff:${input.handoff.id}:executor-completed`,
              });
            } catch (msgErr) {
              logGatewayWarn(
                `[watcher] 写 executor/reviewer 完成进度到 pm2 失败：${msgErr instanceof Error ? msgErr.message : String(msgErr)}`,
              );
            }

            try {
              // 找到 pm2 session（即当前 handoff 的 from_session_id）
              const pm2SessionId = input.handoff.fromSessionId;

              // 找到 pm2 handoff（to_session_id = pm2SessionId）
              const pm2HandoffRow = sqliteGet<{ id: string }>(
                `SELECT id, payload_json, user_id FROM handoff_records
                 WHERE to_session_id = ? AND to_role_layer = 'pm2'
                 ORDER BY created_at DESC LIMIT 1`,
                [pm2SessionId],
              );
              if (!pm2HandoffRow) {
                // 找不到 pm2 handoff，跳过 review
                return;
              }
              await reconcilePm2QualityReview({
                pm2HandoffId: pm2HandoffRow.id,
                userId: input.handoff.userId,
              });
            } catch (err) {
              recordTeamRuntimeIncident({
                category: 'handoff_failure',
                code: 'handoff-quality-review-failed',
                context: {
                  handoffId: input.handoff.id,
                  toSessionId: input.handoff.fromSessionId,
                },
                message: err instanceof Error ? err.message : String(err),
                severity: 'warning',
                timestamp: Date.now(),
                userId: input.handoff.userId,
              });
              console.warn(
                `[watcher] d.4 quality review failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        } catch (err) {
          if (signal.aborted) return;
          const reason = err instanceof Error ? err.message : String(err);
          const didFail = failHandoff({
            handoffId: input.handoff.id,
            claimToken: input.claimToken,
            reason,
          });
          let degradedToPm2 = false;

          // PM1 部分失败降级：如果 PM1 的 artifact-chain 在 spec/plan 生成后、
          // tasks 生成前失败（LLM 网络错误、校验失败等），spec/plan 产物已经
          // 落库但 handoff 被标 failed → auto-chain 不会触发 → PM2 永远不执行。
          // 降级策略：检查 PM1 session 是否已有 spec/plan/tasks 产物，如果有
          // 至少 spec+plan，就仍然创建 pm1→pm2 handoff 让 PM2 尝试接管。
          if (
            didFail &&
            input.handoff.toRoleLayer === 'pm1' &&
            !reason.startsWith('planning-generation-failed:')
          ) {
            try {
              const { sqliteGet } = await import('../../infra/db.js');
              const artifactRow = sqliteGet<{ c: number }>(
                `SELECT COUNT(*) AS c FROM artifacts
                  WHERE session_id = ? AND phase IN ('spec', 'plan', 'tasks')`,
                [input.toSessionId],
              );
              const artifactCount = artifactRow?.c ?? 0;
              // 降级条件放宽：只要有 spec 或 plan 产物就降级。
              // 即使没有 tasks 产物，PM2 runner 也有从 plan 内容创建默认任务的降级逻辑。
              const hasAnyArtifact = artifactCount >= 1;
              if (hasAnyArtifact) {
                const { createHandoff } = await import('../store/handoff-store.js');
                const completedRow = sqliteGet<{ result_json: string | null }>(
                  `SELECT result_json FROM handoff_records WHERE id = ? LIMIT 1`,
                  [input.handoff.id],
                );
                let resultJson: Record<string, unknown> | null = null;
                if (completedRow?.result_json) {
                  try {
                    resultJson = JSON.parse(completedRow.result_json) as Record<string, unknown>;
                  } catch {
                    /* ignore */
                  }
                }
                // 如果 result_json 为空，或只有阶段续跑用的 partialArtifacts（PM1 在写
                // 最终 result_json 之前就失败了），从 artifacts 表补齐缺失的产物 ID。
                const missingSpec = !resultJson || typeof resultJson['specArtifactId'] !== 'string';
                const missingPlan = !resultJson || typeof resultJson['planArtifactId'] !== 'string';
                const missingTasks =
                  !resultJson || typeof resultJson['tasksArtifactId'] !== 'string';
                if (missingSpec || missingPlan || missingTasks) {
                  if (missingSpec) {
                    const specRow = sqliteGet<{ id: string }>(
                      `SELECT id FROM artifacts WHERE session_id = ? AND phase = 'spec' ORDER BY updated_at DESC LIMIT 1`,
                      [input.toSessionId],
                    );
                    resultJson = { ...(resultJson ?? {}) };
                    if (specRow?.id) resultJson['specArtifactId'] = specRow.id;
                  }
                  if (missingPlan) {
                    const planRow = sqliteGet<{ id: string }>(
                      `SELECT id FROM artifacts WHERE session_id = ? AND phase = 'plan' ORDER BY updated_at DESC LIMIT 1`,
                      [input.toSessionId],
                    );
                    resultJson = { ...(resultJson ?? {}) };
                    if (planRow?.id) resultJson['planArtifactId'] = planRow.id;
                  }
                  if (missingTasks) {
                    const tasksRow = sqliteGet<{ id: string }>(
                      `SELECT id FROM artifacts WHERE session_id = ? AND phase = 'tasks' ORDER BY updated_at DESC LIMIT 1`,
                      [input.toSessionId],
                    );
                    resultJson = { ...(resultJson ?? {}) };
                    if (tasksRow?.id) resultJson['tasksArtifactId'] = tasksRow.id;
                  }
                  resultJson = {
                    ...(resultJson ?? {}),
                    degraded: true,
                    degradationReason: reason,
                  };
                }
                const originalPayload = input.handoff.payload as Record<string, unknown> | null;
                const teamWorkspaceId =
                  typeof originalPayload?.['teamWorkspaceId'] === 'string'
                    ? originalPayload['teamWorkspaceId']
                    : null;
                const escalationRound =
                  typeof originalPayload?.['escalationRound'] === 'number' &&
                  Number.isFinite(originalPayload['escalationRound'])
                    ? Math.max(1, Math.floor(originalPayload['escalationRound']))
                    : Math.max(1, input.handoff.retryCount + 1);
                const nextHandoff = createHandoff({
                  userId: input.handoff.userId,
                  fromSessionId: input.toSessionId,
                  fromRoleLayer: 'pm1',
                  toRoleLayer: 'pm2',
                  // 降级链在 failHandoff 之后执行，父 handoff 已是终态（failed），
                  // 活跃父继承不成立；与正常 auto-chain 一致显式携带父回合键，
                  // 否则降级派发出的 pm2 记录无法被回合回退删除。
                  clientRequestId: input.handoff.clientRequestId,
                  idempotencyKey: `auto-chain-degraded:pm1-pm2:${input.handoff.id}`,
                  notBeforeMs: computeAutoRetryAvailableAtMs(escalationRound),
                  payload: {
                    resultJson,
                    teamWorkspaceId,
                    sourceIntent: originalPayload?.['sourceIntent'] ?? null,
                    rewrittenIntent: originalPayload?.['rewrittenIntent'] ?? null,
                    escalationRound,
                    // 传递全局升级轮次到 PM2 payload，确保 return-to-c 路径的断路器生效
                    globalEscalationRound: escalationRound,
                    ...(typeof originalPayload?.['qualityReviewRound'] === 'number'
                      ? { qualityReviewRound: originalPayload['qualityReviewRound'] }
                      : {}),
                    degraded: true,
                    degradationReason: reason,
                  },
                });
                publishHandoffEvent({ type: 'handoff.created', record: nextHandoff });
                degradedToPm2 = true;
                console.warn(
                  `[watcher] PM1 失败但已有 ${artifactCount} 个产物，降级创建 pm1→pm2 handoff ${nextHandoff.id}（原因：${reason}）`,
                );
                // 写一条消息让用户知道 PM1 部分失败但 PM2 会尝试接管
                try {
                  const { appendSessionMessageV2 } =
                    await import('../../message/message-v2-adapter.js');
                  appendSessionMessageV2({
                    sessionId: input.toSessionId,
                    userId: input.handoff.userId,
                    role: 'assistant',
                    agentId: 'pm1',
                    content: [
                      {
                        type: 'text',
                        text: `⚠️ PM1 规划过程中遇到错误（${reason}），但已有 spec/plan 产物。已降级将任务转交给 PM2 管控层尝试继续。`,
                      },
                    ],
                    clientRequestId: `handoff:${input.handoff.id}:degraded-chain`,
                  });

                  // 向 reception session 写消息让用户知道 PM1 部分失败但 PM2 会接管
                  const receptionSessionIdForDegraded = sqliteGet<{ from_session_id: string }>(
                    `SELECT from_session_id FROM handoff_records
                     WHERE to_role_layer = 'pm1' AND to_session_id = ?
                     ORDER BY created_at DESC LIMIT 1`,
                    [input.toSessionId],
                  )?.from_session_id;
                  if (receptionSessionIdForDegraded) {
                    appendSessionMessageV2({
                      sessionId: receptionSessionIdForDegraded,
                      userId: input.handoff.userId,
                      role: 'assistant',
                      agentId: 'interaction-agent',
                      content: [
                        {
                          type: 'text',
                          text: `⚠️ PM1 规划过程中遇到错误（${reason}），但已有部分产物。已降级将任务转交给 PM2 管控层尝试继续执行。`,
                        },
                      ],
                      clientRequestId: `handoff:${input.handoff.id}:degraded-chain-reception`,
                    });
                  }
                } catch {
                  /* best-effort */
                }
              }
            } catch (degradedErr) {
              logGatewayWarn(
                `[watcher] PM1 降级 auto-chain 失败：${degradedErr instanceof Error ? degradedErr.message : String(degradedErr)}`,
              );
            }
          }

          if (didFail) {
            if (
              input.handoff.toRoleLayer === 'pm1' &&
              reason.startsWith('planning-generation-failed:')
            ) {
              const { setSubstate } = await import('../store/substate-store.js');
              const { appendSessionMessageV2 } =
                await import('../../message/message-v2-adapter.js');
              setSubstate({
                sessionId: input.handoff.fromSessionId,
                substate: 'idle',
                userId: input.handoff.userId,
                roleLayer: 'reception',
              });
              const retryable = isRecoverableFailedHandoff({
                failureReason: reason,
                payload: input.handoff.payload,
                toRoleLayer: input.handoff.toRoleLayer,
              });
              appendSessionMessageV2({
                sessionId: input.handoff.fromSessionId,
                userId: input.handoff.userId,
                role: 'assistant',
                agentId: 'interaction-agent',
                content: [
                  {
                    type: 'text',
                    text: retryable
                      ? [
                          '⚠️ PM1 规划遇到可重试的瞬时失败，本轮未生成完整方案。',
                          '',
                          `**原因**：${humanizePlanningFailureReason(reason)}`,
                          '**下一步**：可点击「一键重试」重新规划，或直接重新发送该需求。',
                          '（系统不会自动重试——补救重试由用户/客户端触发。）',
                          '',
                          `_技术详情：${reason}_`,
                        ].join('\n')
                      : [
                          '⚠️ PM1 规划未能完成，已停止自动重试。',
                          '',
                          `**原因**：${humanizePlanningFailureReason(reason)}`,
                          '**下一步**：请重新发送该需求；若仍失败，请检查团队工作目录内容与所选模型。',
                          '',
                          `_技术详情：${reason}_`,
                        ].join('\n'),
                  },
                ],
                clientRequestId: `handoff:${input.handoff.id}:planning-stopped`,
              });
            }
            recordTeamRuntimeIncident({
              category: 'handoff_failure',
              code: 'handoff-runner-failed',
              context: {
                handoffId: input.handoff.id,
                toRoleLayer: input.handoff.toRoleLayer,
                toSessionId: input.toSessionId,
              },
              message: reason,
              severity: 'error',
              timestamp: Date.now(),
              userId: input.handoff.userId,
            });
            // 同步把 to_session 的 substate 推到 'failed'，让前端进度条立刻反映终态
            // （避免界面停留在 drafting_plan / dispatching 等中间态）
            try {
              const { setSubstate } = await import('../store/substate-store.js');
              setSubstate({
                sessionId: input.toSessionId,
                substate: 'failed',
                userId: input.handoff.userId,
                roleLayer: input.handoff.toRoleLayer,
              });
            } catch (e) {
              logGatewayWarn(
                `[watcher] setSubstate('failed') 失败：${e instanceof Error ? e.message : String(e)}`,
              );
            }

            // PM1 已失败但降级转交 PM2 继续推进：这条失败已被处置，
            // 不再作为 failed 长期留在 health / 补救重试队列中。
            if (degradedToPm2) {
              autoDismissFailedHandoffs({
                userId: input.handoff.userId,
                handoffIds: [input.handoff.id],
              });
            }

            // executor/reviewer 失败后主动触发 PM2 quality review 检查：
            // 子任务虽然失败了（不是 completed），但已进入终态，PM2 应该能感知到
            // 并决定重试、改派或回退。不等 reconcilePendingPm2QualityReviews 被动扫描。
            if (
              input.handoff.toRoleLayer === 'executor' ||
              input.handoff.toRoleLayer === 'reviewer'
            ) {
              try {
                const pm2SessionId = input.handoff.fromSessionId;
                const pm2HandoffRow = sqliteGet<{ id: string }>(
                  `SELECT id FROM handoff_records
                    WHERE to_session_id = ? AND to_role_layer = 'pm2'
                      AND state = 'running'
                    ORDER BY created_at DESC LIMIT 1`,
                  [pm2SessionId],
                );
                if (pm2HandoffRow) {
                  await reconcilePm2QualityReview({
                    pm2HandoffId: pm2HandoffRow.id,
                    userId: input.handoff.userId,
                    force: true,
                  });
                }
              } catch (reviewErr) {
                logGatewayWarn(
                  `[watcher] executor/reviewer 失败后触发 quality review 失败：${reviewErr instanceof Error ? reviewErr.message : String(reviewErr)}`,
                );
              }
            }

            // 上面的 quality review / 降级清理可能已把本条失败收敛为 cancelled
            // （settleFailedChildren / autoDismissFailedHandoffs），这里必须以
            // 最新状态发事件，避免迟到的 handoff.failed 把 cancelled 覆盖回失败。
            const currentRecord = getHandoff({
              userId: input.handoff.userId,
              handoffId: input.handoff.id,
            });
            if (currentRecord?.state === 'cancelled') {
              publishHandoffEvent({
                type: 'handoff.cancelled',
                record: currentRecord,
                payload: { reason: currentRecord.failureReason ?? reason },
              });
            } else {
              publishHandoffEvent({
                type: 'handoff.failed',
                record: {
                  ...input.handoff,
                  toSessionId: input.toSessionId,
                  state: 'failed' as const,
                  failureReason: reason,
                },
                payload: { reason },
              });
            }

            // 在 toSession 写入失败消息，让前端 recovery 能拉取到失败原因，
            // 而不是只能看到 substate=failed 却不知道为什么。
            try {
              const { appendSessionMessageV2 } =
                await import('../../message/message-v2-adapter.js');
              const isPm2 = input.handoff.toRoleLayer === 'pm2';
              const retryHint = isPm2
                ? '\n\n💡 请前往「任务 / 评审」tab 查看详情，可选择「重派 e/f/g」重新执行或「退回 PM1」重新规划。'
                : '';
              appendSessionMessageV2({
                sessionId: input.toSessionId,
                userId: input.handoff.userId,
                role: 'assistant',
                agentId: input.handoff.toRoleLayer,
                content: [
                  {
                    type: 'text',
                    text: `❌ ${input.handoff.toRoleLayer} 层任务执行失败：${reason}${retryHint}`,
                  },
                ],
                clientRequestId: `handoff:${input.handoff.id}:failed`,
              });
            } catch (msgErr) {
              logGatewayWarn(
                `[watcher] 写 handoff 失败消息失败：${msgErr instanceof Error ? msgErr.message : String(msgErr)}`,
              );
            }
          }
          throw err;
        } finally {
          try {
            clearPlanningProgressForHandoff({
              userId: input.handoff.userId,
              handoffId: input.handoff.id,
            });
          } catch (progressErr) {
            logGatewayWarn(
              `[watcher] 清理规划进度失败（${input.handoff.id}）：${
                progressErr instanceof Error ? progressErr.message : String(progressErr)
              }`,
            );
          }
          clearInterval(heartbeatPump);
        }
      },
    });
  }
}

// ─── 进程级单例 ────────────────────────────────────────────────────────────

let singleton: HandoffWatcher | null = null;

export function getHandoffWatcher(): HandoffWatcher {
  if (!singleton) {
    singleton = new HandoffWatcher();
  }
  return singleton;
}

export function startHandoffWatcher(options?: HandoffWatcherOptions): HandoffWatcher {
  if (singleton) {
    return singleton;
  }
  singleton = new HandoffWatcher(options);
  singleton.start();
  return singleton;
}

export async function stopHandoffWatcher(): Promise<void> {
  if (singleton) {
    await singleton.stop();
    singleton = null;
  }
}

export function __resetHandoffWatcherForTesting(): void {
  singleton = null;
}
