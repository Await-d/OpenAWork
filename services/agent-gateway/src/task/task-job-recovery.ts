import { AgentTaskManagerImpl } from '@openAwork/agent-core';
import { withTaskGraphMutex } from './task-graph-mutex.js';
import type { SubagentNoticeState } from '@openAwork/shared';
import { sqliteGet } from '../infra/db.js';
import { parseSessionMetadataJson } from '../session/session-workspace-metadata.js';
import { readTaskChildRequestId } from '../tools/sandbox/child-session.js';
import { resolveTaskGraphProjectRoot } from './task-graph-root.js';
import {
  completeBackground,
  completeConsumedBackgroundJobs,
  listPersistedBackgroundJobs,
  updatePersistedBackgroundJob,
} from './task-job.js';
import { deliverTaskCompletion } from './task-job-delivery.js';
import { tryConsumeWakeBudget } from './task-wake-budget.js';

/**
 * 单通道交付的**重启恢复扫描**（T-26）。
 *
 * 背景：单通道交付在父会话繁忙时选择「留库待消费」而非定时重试——通知已落库，
 * 因此永不丢失，但需要一次启动扫描来补偿「进程在延后窗口内重启」的情况。
 *
 * 语义：
 *   - 逐条重投（幂等：`notificationId` 既作消息 id 又作唤醒请求键）；
 *   - **扫描期间只入库、不唤醒**，唤醒集中到扫描结束后对每个父会话发一次
 *     （对齐 opencode `restart.ts` 的 `wakes` 集合 + `Effect.addFinalizer`：
 *     否则扫到一半某个子会话结算会插进来唤醒父会话，把预算与次序绕开）；
 *   - 父会话已不存在 → 由 `deliverTaskCompletion` 清理记录；
 *   - 子会话记录也查不到（用户 id 无处可取）→ 直接清理，避免死行；
 *   - 单条失败不影响其余记录（启动阶段必须容错）。
 */

const RECOVERY_NOTICE_FALLBACK = '子代理执行已结束（网关重启后补偿投递）。';

export interface TaskJobRecoverySummary {
  attempted: number;
  woken: number;
  deferred: number;
  skipped: number;
  dropped: number;
  failed: number;
}

function mapStatusToNoticeState(status: string): SubagentNoticeState {
  if (status === 'error') {
    return 'failed';
  }
  if (status === 'cancelled') {
    return 'cancelled';
  }
  return 'done';
}

export async function recoverPendingTaskDeliveries(): Promise<TaskJobRecoverySummary> {
  const summary: TaskJobRecoverySummary = {
    attempted: 0,
    woken: 0,
    deferred: 0,
    skipped: 0,
    dropped: 0,
    failed: 0,
  };
  // 待唤醒的父会话：收集全部待清理的通知 id（唤醒成功后逐条清理）。
  const pendingWakes = new Map<string, { notificationIds: string[]; userId: string }>();

  for (const job of listPersistedBackgroundJobs()) {
    const parent = sqliteGet<{ user_id: string }>(
      'SELECT user_id FROM sessions WHERE id = ? LIMIT 1',
      [job.recovery.parentSessionId],
    );
    if (parent) {
      completeConsumedBackgroundJobs({
        sessionId: job.recovery.parentSessionId,
        userId: parent.user_id,
      });
    }
    if (
      !listPersistedBackgroundJobs().some(
        (pending) => pending.notificationId === job.notificationId,
      )
    ) {
      summary.skipped += 1;
      continue;
    }
    // 用户 id 从子会话取：`task_jobs.id` 对 `sessions` 有 FK CASCADE，
    // 子会话行一定存在（父会话可能已被删除，那种情况由交付层负责清理）。
    const child = sqliteGet<{ user_id: string }>(
      'SELECT user_id FROM sessions WHERE id = ? LIMIT 1',
      [job.recovery.childSessionId],
    );
    if (!child) {
      completeBackground(job.notificationId);
      summary.dropped += 1;
      continue;
    }

    summary.attempted += 1;
    try {
      if (job.status === 'running') {
        const interruptedError = '子代理执行被网关重启中断。';
        if (parent?.user_id === child.user_id) {
          // 与派发 / 结算互斥：整份图覆写会覆盖并发的 task 新增。
          await withTaskGraphMutex(job.recovery.parentSessionId, async () => {
            const manager = new AgentTaskManagerImpl();
            const graph = await manager.loadOrCreate(
              resolveTaskGraphProjectRoot(job.recovery.parentSessionId),
              job.recovery.parentSessionId,
            );
            const current = sqliteGet<{ metadata_json: string }>(
              'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
              [job.recovery.childSessionId, child.user_id],
            );
            if (
              !current ||
              readTaskChildRequestId(parseSessionMetadataJson(current.metadata_json)) !==
                job.recovery.childClientRequestId
            ) {
              return;
            }
            const task = Object.values(graph.tasks).find(
              (entry) => entry.sessionId === job.recovery.childSessionId,
            );
            if (task?.status === 'running') {
              manager.failTask(graph, task.id, interruptedError);
              await manager.save(graph);
            }
          });
        }
        updatePersistedBackgroundJob({
          notificationId: job.notificationId,
          status: 'error',
          error: interruptedError,
        });
        job.status = 'error';
        job.error = interruptedError;
      }
      const result = await deliverTaskCompletion({
        agent: job.recovery.agent,
        childSessionId: job.recovery.childSessionId,
        // 扫描期只入库：唤醒由本次扫描末尾集中发起。
        deferWake: true,
        description: job.recovery.description,
        notificationId: job.notificationId,
        parentSessionId: job.recovery.parentSessionId,
        ...(job.status === 'cancelled' ? { resume: false } : {}),
        sourceToolCallId: job.recovery.sourceToolCallId,
        state: mapStatusToNoticeState(job.status),
        text:
          job.error?.trim() ||
          job.output?.trim() ||
          (job.recovery.childClientRequestId && job.status === 'completed'
            ? '子代理执行已结束。'
            : RECOVERY_NOTICE_FALLBACK),
        userId: child.user_id,
      });

      if (result.wake === 'deferred' && result.deferReason === 'recovery-sweep') {
        const existing = pendingWakes.get(job.recovery.parentSessionId);
        if (existing) {
          existing.notificationIds.push(job.notificationId);
        } else {
          pendingWakes.set(job.recovery.parentSessionId, {
            notificationIds: [job.notificationId],
            userId: child.user_id,
          });
        }
      } else if (result.wake === 'deferred') {
        summary.deferred += 1;
      } else {
        summary.skipped += 1;
      }
    } catch {
      // 单条失败不阻断启动恢复；该记录保留，下次启动或用户下一轮仍可消费。
      summary.failed += 1;
    }
  }

  // 集中唤醒：全部记录处理完之后，每个父会话只唤醒一次。
  for (const [sessionId, pending] of pendingWakes) {
    if (!tryConsumeWakeBudget({ sessionId, userId: pending.userId })) {
      summary.deferred += 1;
      continue;
    }
    // 幂等键取最后一条通知：它已经写进历史，重放不会产生第二条。
    const clientRequestId = pending.notificationIds[pending.notificationIds.length - 1];
    if (clientRequestId === undefined) {
      summary.failed += 1;
      continue;
    }
    try {
      const { continueSessionFromHistory } = await import('../routes/stream-runtime.js');
      const result = await continueSessionFromHistory({
        clientRequestId,
        sessionId,
        userId: pending.userId,
      });
      if (result.statusCode === 200) {
        // 唤醒成功 = 这批通知已交付：逐条释放持久化记录（不能用
        // `completeConsumedBackgroundJobs`，它要求通知之后已有 user/assistant
        // 消息；恢复场景刚投递完通知，之后没有用户发言）。
        for (const notificationId of pending.notificationIds) {
          completeBackground(notificationId);
        }
        summary.woken += 1;
      } else {
        summary.deferred += 1;
      }
    } catch {
      summary.failed += 1;
    }
  }

  return summary;
}
