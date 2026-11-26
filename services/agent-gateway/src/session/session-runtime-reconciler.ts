import { sqliteAll } from '../infra/db.js';
import {
  reconcileSessionStateStatus,
  reconcileSessionStateStatusBatch,
  type SessionRuntimeReconciliationResult,
} from './session-runtime-state.js';
import { reconcileResumedTaskChildSession } from '../tools/tool-sandbox.js';

interface SessionRuntimeCandidateRow {
  id: string;
  user_id: string;
}

export interface SessionRuntimeBatchReconciliationResult {
  candidateCount: number;
  failedSessionIds: string[];
  pausedCount: number;
  resetCount: number;
}

export async function reconcileSessionRuntime(input: {
  nowMs?: number;
  /** 见 `reconcileSessionStateStatus` 的同名参数：批量读路径传 false 以免写放大。 */
  releaseStaleDeciding?: boolean;
  sessionId: string;
  userId: string;
}): Promise<SessionRuntimeReconciliationResult> {
  const reconciliation = reconcileSessionStateStatus(input);
  if (reconciliation.wasReset) {
    await reconcileResumedTaskChildSession({
      childSessionId: input.sessionId,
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
     LEFT JOIN permission_requests permissions ON permissions.session_id = s.id AND permissions.status = 'pending'
     LEFT JOIN question_requests questions ON questions.session_id = s.id AND questions.status = 'pending'
     WHERE s.state_status != 'idle'
        OR threads.session_id IS NOT NULL
        OR permissions.id IS NOT NULL
        OR questions.id IS NOT NULL`,
  );

  let pausedCount = 0;
  let resetCount = 0;
  const failedSessionIds: string[] = [];

  for (const candidate of candidates) {
    try {
      const reconciliation = await reconcileSessionRuntime({
        sessionId: candidate.id,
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
