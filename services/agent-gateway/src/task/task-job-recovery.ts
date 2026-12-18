import { AgentTaskManagerImpl } from '@openAwork/agent-core';
import { withTaskGraphMutex } from './task-graph-mutex.js';
import type { SubagentNoticeState } from '@openAwork/shared';
import { sqliteGet } from '../infra/db.js';
import { describeError, logGatewayWarn } from '../infra/gateway-logger.js';
import { findToolPartByCallID, getMessage } from '../message/message-store-v2.js';
import { matchesRequestScope } from '../runtime/request-lineage.js';
import { readStoredToolResultContent } from '../tools/tool-result-contract.js';
import { isTaskToolName } from './task-tools.js';
import { stopInFlightStreamRequest } from '../routes/stream-cancellation.js';
import { parseSessionMetadataJson } from '../session/session-workspace-metadata.js';
import {
  clearTaskResumeAttempts,
  getTaskChildFirstResponseTimeoutMs,
  MAX_TASK_RESUME_ATTEMPTS,
  readChildSessionTerminalReason,
  readChildSessionTimeoutSource,
  readTaskChildRequestId,
  readTaskParentToolReference,
  readTaskRequestedSkills,
  readTaskResumeAttempts,
  syncParentTaskToolResult,
  writeTaskResumeAttempts,
} from '../tools/sandbox/child-session.js';
import { resolveTaskGraphProjectRoot } from './task-graph-root.js';
import {
  completeBackground,
  completeConsumedBackgroundJobs,
  listPersistedBackgroundJobs,
  updatePersistedBackgroundJob,
  type PersistedBackgroundJob,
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
  /** 被判定为「进程重启打断、可续跑」并已重新拉起的子代理数。 */
  resumed: number;
}

type ResumeOutcome = 'resumed' | 'paused' | 'none';

function mapStatusToNoticeState(status: string): SubagentNoticeState {
  if (status === 'error') {
    return 'failed';
  }
  if (status === 'cancelled') {
    return 'cancelled';
  }
  return 'done';
}

/**
 * 重启时**续跑**被中断的子代理，而不是把它判死。
 *
 * 为什么需要：进程退出会让正在跑的子代理停在 `running`，而 `task_jobs` 里那条
 * `running` 记录是唯一能证明「它是被打断、不是自己失败」的凭据。旧实现直接
 * `failTask('子代理执行被网关重启中断。')`——一次部署就让所有在跑的子代理白干。
 *
 * 语义（对齐 opencode `SessionRestart` 的 subagent 分支）：
 *   - 只续跑 `running` 的子会话；`paused`（待审批 / 待回答）交给审批续跑路径，
 *     `idle` 保持既有分支的行为（那里是「回合已结束但未结算」，不在本次改动内）；
 *   - 只续跑**仍是最新派发**的子会话（`taskChildRequestId` 命中）；旧派发照旧只投通知；
 *   - 续跑次数持久化在子会话 metadata，**先自增再续跑**，耗尽即回落终态——否则
 *     「每次启动都崩」的确定性 crash-loop 会无限重启（opencode 的 `maxAttempts` 同理）。
 *
 * 续跑用**新的** `clientRequestId`：旧轮已经写过 run events / 消息，复用会命中 replay
 * 而不真正执行。但**结算仍用 job 上记录的旧 requestId**——它同时是
 * `finalizeChildTaskRun` 的守卫与通知身份（`notificationId`），换掉会让通知变成
 * 另一条、旧记录永远清不掉。
 */
async function resumeInterruptedChild(input: {
  job: PersistedBackgroundJob;
  userId: string;
}): Promise<ResumeOutcome> {
  const { recovery } = input.job;
  const child = sqliteGet<{ metadata_json: string; state_status: string }>(
    'SELECT metadata_json, state_status FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [recovery.childSessionId, input.userId],
  );
  if (!child) {
    return 'none';
  }

  const metadata = parseSessionMetadataJson(child.metadata_json);
  // 先判「是否仍是最新派发」再判 paused：旧派发的记录要走既有分支（照旧投一条
  // 历史通知），不能被 paused 早退吞掉——那是本改动之前就有的可见行为。
  if (readTaskChildRequestId(metadata) !== recovery.childClientRequestId) {
    return 'none';
  }
  if (child.state_status === 'paused') {
    return 'paused';
  }
  if (child.state_status !== 'running') {
    return 'none';
  }
  if (readTaskResumeAttempts(metadata) >= MAX_TASK_RESUME_ATTEMPTS) {
    return 'none';
  }

  // 读任务图也必须进互斥：恢复扫描在 `listen` 之后跑，此刻可能正有派发 / 结算在
  // 「load → 改 → save」，裸读会拿到半写状态并据此决定要不要拉起子代理。
  const task = await withTaskGraphMutex(recovery.parentSessionId, async () => {
    const taskManager = new AgentTaskManagerImpl();
    const graph = await taskManager.loadOrCreate(
      resolveTaskGraphProjectRoot(recovery.parentSessionId),
      recovery.parentSessionId,
    );
    return (
      Object.values(graph.tasks).find((entry) => entry.sessionId === recovery.childSessionId) ??
      null
    );
  });
  if (!task || task.status !== 'running') {
    return 'none';
  }

  const attempts = readTaskResumeAttempts(metadata) + 1;
  writeTaskResumeAttempts({
    attempts,
    childSessionId: recovery.childSessionId,
    userId: input.userId,
  });

  const clientRequestId = `task-resume:${recovery.childSessionId}:${attempts}`;
  // 不 await：续跑是一整个子代理回合（可能几分钟），阻塞启动扫描会让网关迟迟不可用。
  void (async () => {
    // 续跑同样要有首活看门狗：派发路径由 `runChildTaskSessionInBackground` 的定时器兜底，
    // 续跑直接走 `continueSessionFromHistory`，不套一个就会在「模型路由解析卡住 / 单飞锁
    // 抢不到」时一直挂着——子会话停在 running 占活跃名额，父会话永远等不到通知。
    // 语义与派发一致：只守「首活」，超时即停并**按失败结算**，不在这里重试
    //（重试预算已经在本次续跑里消耗过一次，再叠加会变成 N×M 次重启）。
    const firstResponseTimeoutMs = getTaskChildFirstResponseTimeoutMs();
    let firstActivityReceived = false;
    let firstResponseTimedOut = false;
    let firstResponseTimer: ReturnType<typeof setTimeout> | undefined;
    const markFirstActivity = () => {
      if (firstActivityReceived) {
        return;
      }
      firstActivityReceived = true;
      if (firstResponseTimer !== undefined) {
        clearTimeout(firstResponseTimer);
      }
    };
    firstResponseTimer = setTimeout(() => {
      firstResponseTimedOut = true;
      // 还没受理就谈不上「停止本轮」——但 in-flight 登记已在解析路由之前建立，
      // 这里停得掉；停不掉时 await 仍会在本轮返回后按超时结算。
      void stopInFlightStreamRequest({
        clientRequestId,
        sessionId: recovery.childSessionId,
        userId: input.userId,
      });
    }, firstResponseTimeoutMs);

    try {
      const { continueSessionFromHistory } = await import('../routes/stream-runtime.js');
      const result = await continueSessionFromHistory({
        clientRequestId,
        onStarted: markFirstActivity,
        sessionId: recovery.childSessionId,
        userId: input.userId,
        writeChunk: markFirstActivity,
      });
      if (firstResponseTimer !== undefined) {
        clearTimeout(firstResponseTimer);
      }
      const timedOut = firstResponseTimedOut && !firstActivityReceived;
      const timeoutSummary = `子代理续跑在 ${firstResponseTimeoutMs}ms 内未启动，已停止。`;
      const { reconcileResumedTaskChildSession } = await import('../tools/tool-sandbox.js');
      await reconcileResumedTaskChildSession({
        childSessionId: recovery.childSessionId,
        clientRequestId: recovery.childClientRequestId,
        failureKind: 'resume-request',
        pendingInteraction: result.stopReason === 'tool_permission',
        statusCode: timedOut ? 504 : result.statusCode,
        ...(timedOut
          ? { summaryOverride: timeoutSummary }
          : result.errorSummary
            ? { summaryOverride: result.errorSummary }
            : {}),
        userId: input.userId,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logGatewayWarn(
        `[task] 子代理重启续跑失败（childSessionId=${recovery.childSessionId}）：${message}`,
      );
      // 回落终态：不能让子会话永远停在 running 占着活跃名额。
      const timedOut = firstResponseTimedOut && !firstActivityReceived;
      try {
        const { reconcileResumedTaskChildSession } = await import('../tools/tool-sandbox.js');
        await reconcileResumedTaskChildSession({
          childSessionId: recovery.childSessionId,
          clientRequestId: recovery.childClientRequestId,
          failureKind: 'resume-request',
          pendingInteraction: false,
          statusCode: timedOut ? 504 : 500,
          summaryOverride: timedOut
            ? `子代理续跑在 ${firstResponseTimeoutMs}ms 内未启动，已停止。`
            : `子代理续跑失败：${message}`,
          userId: input.userId,
        });
      } catch (settleError) {
        logGatewayWarn(
          `[task] 子代理续跑失败后结算仍失败（childSessionId=${recovery.childSessionId}）：${
            settleError instanceof Error ? settleError.message : String(settleError)
          }`,
        );
      }
    } finally {
      if (firstResponseTimer !== undefined) {
        clearTimeout(firstResponseTimer);
      }
      // 终态已产生（成功 / 失败都会走到这里）：预算清零，下一次重启重新计数。
      clearTaskResumeAttempts({ childSessionId: recovery.childSessionId, userId: input.userId });
    }
  })();

  return 'resumed';
}

/**
 * 压缩中退出时，工具回写与通知都可能还在内存队列。先恢复原委派，再走原通知通道。
 * 已有通知只需补唤醒；若恰好在二者之间退出，还要保留已经落库的终态工具结果。
 */
function restoreParentTaskResult(job: PersistedBackgroundJob, userId: string): void {
  const {
    parentSessionId,
    childSessionId,
    childClientRequestId,
    parentClientRequestId,
    sourceToolCallId,
    taskId,
  } = job.recovery;
  if (!childClientRequestId || !parentClientRequestId || !sourceToolCallId || !taskId) return;

  const readCurrentChild = () => {
    const child = sqliteGet<{ metadata_json: string }>(
      `SELECT s.metadata_json FROM sessions s JOIN task_jobs j ON j.id = s.id
       WHERE s.id = ? AND s.user_id = ? AND j.notification_id = ? AND j.status = ?
         AND NOT EXISTS (SELECT 1 FROM message_v2 WHERE id = j.notification_id)`,
      [childSessionId, userId, job.notificationId, job.status],
    );
    if (!child) return;
    const metadata = parseSessionMetadataJson(child.metadata_json);
    if (
      metadata.parentSessionId !== parentSessionId ||
      readTaskChildRequestId(metadata) !== childClientRequestId
    )
      return;
    const reference = readTaskParentToolReference(metadata);
    if (
      reference &&
      (reference.clientRequestId !== parentClientRequestId ||
        reference.toolCallId !== sourceToolCallId)
    )
      return;
    return metadata;
  };
  const metadata = readCurrentChild();
  if (!metadata) return;

  syncParentTaskToolResult({
    assignedAgent: job.recovery.agent,
    category: typeof metadata.taskCategory === 'string' ? metadata.taskCategory : undefined,
    errorMessage: job.error,
    parentSessionId,
    parentToolReference: { clientRequestId: parentClientRequestId, toolCallId: sourceToolCallId },
    reason: readChildSessionTerminalReason(metadata),
    requestedSkills: readTaskRequestedSkills(metadata),
    result: job.output,
    sessionId: childSessionId,
    status: mapStatusToNoticeState(job.status),
    taskId,
    timeoutSource: readChildSessionTimeoutSource(metadata),
    userId,
    shouldWrite: () => {
      if (!readCurrentChild()) return false;
      const part = findToolPartByCallID({ sessionId: parentSessionId, callID: sourceToolCallId });
      if (!part || !isTaskToolName(part.tool)) return false;
      const message = getMessage({ sessionId: parentSessionId, messageId: part.messageID });
      if (!matchesRequestScope(parentClientRequestId, message?.clientRequestId)) return false;
      if (part.state.status === 'pending' || part.state.status === 'running') return true;
      // 后台派发的占位结果在 V2 已是 completed，要看委派输出内的状态。
      const output = readStoredToolResultContent(part.state.metadata)?.output;
      return (
        !!output &&
        typeof output === 'object' &&
        'status' in output &&
        (output.status === 'pending' || output.status === 'running') &&
        'sessionId' in output &&
        output.sessionId === childSessionId &&
        'taskId' in output &&
        output.taskId === taskId
      );
    },
  });
}

export async function recoverPendingTaskDeliveries(): Promise<TaskJobRecoverySummary> {
  const summary: TaskJobRecoverySummary = {
    attempted: 0,
    woken: 0,
    deferred: 0,
    skipped: 0,
    dropped: 0,
    failed: 0,
    resumed: 0,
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
        // 先尝试续跑：进程崩溃 / 重启打断的子代理不该判死，让它从历史继续跑完
        //（对齐 opencode `resumeSuspendedSessions` 的 subagent 分支）。
        const resumeOutcome = await resumeInterruptedChild({ job, userId: child.user_id });
        if (resumeOutcome === 'resumed') {
          summary.resumed += 1;
          // 续跑结束时自己会结算并投递通知，这里不能重复投。
          continue;
        }
        if (resumeOutcome === 'paused') {
          // 待审批 / 待回答的子代理：保持 paused，等父代理自动裁决或用户答复。
          // 批准续跑路径（`resumeApprovedPermissionRequest`）会自己结算，这里不判死。
          summary.skipped += 1;
          continue;
        }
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
      } else if (parent?.user_id === child.user_id) {
        try {
          restoreParentTaskResult(job, child.user_id);
        } catch (error) {
          // 工具卡损坏也不能吞掉父代理要消费的完整通知。
          logGatewayWarn('重启后补写父委派工具结果失败', {
            notificationId: job.notificationId,
            ...describeError(error),
          });
        }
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
