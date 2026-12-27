import { sqliteAll } from '../infra/db.js';
import {
  reconcileSessionStateStatus,
  reconcileSessionStateStatusBatch,
  type SessionRuntimeReconciliationResult,
} from './session-runtime-state.js';
import { reconcileResumedTaskChildSession } from '../tools/tool-sandbox.js';
import { listPersistedBackgroundJobs } from '../task/task-job.js';

interface SessionRuntimeCandidateRow {
  id: string;
  user_id: string;
}

export interface SessionRuntimeBatchReconciliationResult {
  candidateCount: number;
  failedSessionIds: string[];
  pausedCount: number;
  resetCount: number;
  /**
   * 因为「有持久化的 running 子代理作业」而**跳过**对账的会话数。
   *
   * 这些会话不是遗留残留，而是等着被重启恢复扫描续跑的子代理——启动对账若先把
   * 它们判成 `idle` 并结算成 `failed`，续跑就永远没有机会（见
   * `task/task-job-recovery.ts` 的 `resumeInterruptedChild`）。
   */
  resumableCount: number;
}

export async function reconcileSessionRuntime(input: {
  nowMs?: number;
  /** 见 `reconcileSessionStateStatus` 的同名参数：批量读路径传 false 以免写放大。 */
  releaseStaleDeciding?: boolean;
  /** 见 `reconcileSessionStateStatus` 的同名参数：启动对账 / 停止路径传 true。 */
  skipDispatchGrace?: boolean;
  sessionId: string;
  userId: string;
}): Promise<SessionRuntimeReconciliationResult> {
  const reconciliation = reconcileSessionStateStatus(input);
  if (reconciliation.wasReset) {
    await reconcileResumedTaskChildSession({
      childSessionId: input.sessionId,
      // 这里的 500 不是真实 HTTP 响应：它只是「异常残留」的占位码。
      // 显式声明来源，避免摘要被读成「续跑失败」。
      failureKind: 'stale-runtime-reset',
      pendingInteraction: false,
      statusCode: 500,
      userId: input.userId,
    });
  }

  return reconciliation;
}

export async function reconcileAllSessionRuntimes(): Promise<SessionRuntimeBatchReconciliationResult> {
  const candidates = sqliteAll<SessionRuntimeCandidateRow>(
    `SELECT DISTINCT s.id, s.user_id
     FROM sessions s
     LEFT JOIN session_runtime_threads threads ON threads.session_id = s.id
     LEFT JOIN permission_requests permissions ON permissions.session_id = s.id AND permissions.status IN ('pending', 'deciding')
     LEFT JOIN question_requests questions ON questions.session_id = s.id AND questions.status = 'pending'
     WHERE s.state_status != 'idle'
        OR threads.session_id IS NOT NULL
        OR permissions.id IS NOT NULL
        OR questions.id IS NOT NULL`,
  );

  let pausedCount = 0;
  let resetCount = 0;
  let resumableCount = 0;
  const failedSessionIds: string[] = [];

  // 有持久化 running 作业的子会话交给重启恢复扫描续跑，这里不得先判死。
  // 对齐 opencode `resumeSuspendedSessions`：它同样先把 `pendingBackground` 里的
  // 子会话收进 `children` 集合、从 suspended 里排除，再统一恢复
  //（restart.ts 的 `children` / `suspended` 两段）。
  const resumableChildSessionIds = new Set(
    listPersistedBackgroundJobs()
      .filter((job) => job.status === 'running')
      .map((job) => job.recovery.childSessionId),
  );

  for (const candidate of candidates) {
    if (resumableChildSessionIds.has(candidate.id)) {
      resumableCount += 1;
      continue;
    }
    try {
      const reconciliation = await reconcileSessionRuntime({
        sessionId: candidate.id,
        // 启动对账：此刻任何 running 都可能是上次进程遗留，必须立即收敛，
        // 否则崩溃残留会一直占着子代理名额把任务树锁死。
        skipDispatchGrace: true,
        userId: candidate.user_id,
      });
      if (reconciliation.wasReset) {
        resetCount += 1;
        continue;
      }
      if (reconciliation.status === 'paused' && reconciliation.previousStatus !== 'paused') {
        pausedCount += 1;
      }
    } catch {
      failedSessionIds.push(candidate.id);
    }
  }

  return {
    candidateCount: candidates.length,
    failedSessionIds,
    pausedCount,
    resetCount,
    resumableCount,
  };
}

/**
 * 批量对账的输入行：只需要 `id` 与已读出的 `state_status`，正是调用方手里那一行。
 */
export interface SessionRuntimeReconcileRow {
  readonly id: string;
  readonly state_status: string;
}

export interface SessionRuntimeReconcileBatchOutcome {
  /** 本次确实被改写的会话（调用方据此决定要不要重查这几行以拿到新的 `updated_at`）。 */
  readonly changedSessionIds: ReadonlySet<string>;
  readonly resetSessionIds: readonly string[];
}

/**
 * 批量版的 `reconcileSessionRuntime`。
 *
 * 只把**判定**批量化；需要副作用的那一小撮仍然逐条走：`resetSessionIds` 对应的
 * `reconcileResumedTaskChildSession` 是「异常残留被重置为 idle」的补救路径，正常运行时
 * 集合为空，所以逐个 `await` 不构成瓶颈。
 *
 * **不做僵尸 `deciding` 回收**：调用方必须先用
 * `releaseStaleDecidingSessionRecordsForUser` 一次性覆盖该用户全部会话（`/sessions`
 * 列表在调用前已做）。逐会话回收会把一次列表请求重新变回 N×2 个写事务。
 */
export async function reconcileSessionRuntimesInBatch(input: {
  nowMs?: number;
  rows: readonly SessionRuntimeReconcileRow[];
  userId: string;
}): Promise<SessionRuntimeReconcileBatchOutcome> {
  const reconciliation = reconcileSessionStateStatusBatch({
    ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
    sessions: input.rows.map((row) => ({ sessionId: row.id, stateStatus: row.state_status })),
    userId: input.userId,
  });

  for (const childSessionId of reconciliation.resetSessionIds) {
    await reconcileResumedTaskChildSession({
      childSessionId,
      failureKind: 'stale-runtime-reset',
      pendingInteraction: false,
      statusCode: 500,
      userId: input.userId,
    });
  }

  return {
    changedSessionIds: new Set(reconciliation.changedSessionIds),
    resetSessionIds: reconciliation.resetSessionIds,
  };
}
