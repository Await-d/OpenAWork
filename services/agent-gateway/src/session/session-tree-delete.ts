import { cancelDispatchesForSessions } from '../dispatch/dispatch-store.js';
import { dispatchScheduler } from '../dispatch/dispatch-scheduler.js';
import { clearSubstateTrackingForSession } from '../handoff/store/substate-store.js';
import { sqliteRun, sqliteTransaction } from '../infra/db.js';
import { invalidateSessionOwnerCache } from '../infra/session-owner-cache.js';
import { isSqliteMalformedError } from '../infra/sqlite-error-utils.js';
import { clearExternalAccessTracking } from '../workspace/external-directory-guard.js';
import { resetDoomLoopHistory } from './doom-loop-detector.js';
import { forgetScopeRecency } from './scope-recency-index.js';
import {
  deleteSessionsWithMalformedRecovery,
  purgeOrphanedChannelChatScopeRows,
} from './session-delete-recovery.js';
import { enqueueSessionDeletionCleanup } from './session-deletion-cleanup.js';
import { collectSessionBackupStoragePaths } from './session-file-backup-store.js';
import { deleteSessionMessageSearchDocumentsForSession } from './session-search-store.js';
import { heldSessionCompactionCache } from '../compaction/held-session-compaction-cache.js';
import { disposeParkedRunsBySession } from '../tools/sandbox/code-runtime/parked-run.js';
import { forgetCodeRunPreamble } from '../tools/sandbox/code-runtime/preamble-repeat.js';

export function deleteSessionTree(input: {
  sessions: Array<{ id: string; taskGraphProjectRoot: string | null }>;
  userId: string;
}): void {
  const { sessions, userId } = input;
  // 会话删除 = 它的执行不可能再有合法用途。挂起的 `run_code` 必须在这里被打断，
  // 否则 TTL（10 分钟）到期前它会继续跑完并继续产生副作用 —— 落在一个已经不该
  // 再有动作的会话上，而且事后连会话行都没了，无从追查。
  for (const { id } of sessions) {
    disposeParkedRunsBySession(id, '会话已删除');
    // 与 `forgetScopeRecency` / `resetDoomLoopHistory` 同一条惯例：删会话时把挂在
    // 该 id 上的进程内状态一并释放。preamble 追踪本身有 512 条 LRU 上限、不会无限
    // 增长，但「已删除的会话还留着条目」在排查时是纯粹的噪音。
    forgetCodeRunPreamble(id);
  }
  const backupPaths = new Set<string>();
  for (const { id } of sessions) {
    for (const path of collectSessionBackupStoragePaths({ sessionId: id, userId })) {
      backupPaths.add(path);
    }
  }
  const enqueue = () => enqueueSessionDeletionCleanup({ sessions, backupPaths: [...backupPaths] });
  const sessionIds = sessions.map(({ id }) => id);
  let runningDispatchAttempts: string[] = [];

  try {
    sqliteTransaction(() => {
      // 派工收口必须在删行**之前**、且在同一事务内：
      // `dispatches.origin_session_id` 没有外键，删会话不会级联到派工，
      // 漏掉这一步就会留下「卡片随消息消失、调度器继续把内容送上上游计价」。
      // 见 dispatch-store.ts 的 cancelDispatchesForSessions。
      runningDispatchAttempts = cancelDispatchesForSessions(sessionIds);
      for (const { id } of sessions) {
        // 事件与搜索索引没有会话外键。渠道作用域依赖来源行，必须在级联删除前处理。
        sqliteRun('DELETE FROM event_log WHERE aggregate_id = ?', [id]);
        sqliteRun('DELETE FROM event_sequences WHERE aggregate_id = ?', [id]);
        purgeOrphanedChannelChatScopeRows({ sessionId: id, userId });
        sqliteRun('DELETE FROM sessions WHERE id = ? AND user_id = ?', [id, userId]);
        deleteSessionMessageSearchDocumentsForSession(id);
      }
      enqueue();
    });
  } catch (error) {
    if (!isSqliteMalformedError(error)) throw error;
    deleteSessionsWithMalformedRecovery(
      sessions.map(({ id }) => ({ sessionId: id, userId })),
      enqueue,
    );
  }

  // abort 是副作用，放到事务外：事务已提交，此时打断上游不会与回滚语义打架。
  // 只把行置成 cancelled 不会停掉已发出的 fetch，必须真正 abort 才算「停止计费」。
  for (const attemptId of runningDispatchAttempts) {
    dispatchScheduler.cancel(attemptId);
  }

  for (const { id } of sessions) {
    heldSessionCompactionCache.invalidate(id);
    invalidateSessionOwnerCache(id);
    // 两个 scope 次序桶都要清（run-events / session-entry 独立，见
    // scope-recency-index 的 ScopeRecencyNamespace）。
    forgetScopeRecency(id);
    forgetScopeRecency(id, 'session-entry');
    clearSubstateTrackingForSession(id);
    clearExternalAccessTracking(id);
    resetDoomLoopHistory(id);
  }
}
