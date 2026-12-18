/**
 * 压缩期间的「会话占用」租约。
 *
 * 为什么需要它：压缩（`/compact`）是一条**会话级独占操作**，但它不是流 ——
 * 既不注册运行时线程，也不经过 `handleStreamRequest`，因此 `state_status` 一直是
 * `idle`、`getAnyInFlightStreamRequestForSession` 也查不到任何东西。于是压缩在跑的
 * 那几十秒里：
 *
 * - 前端把会话当成空闲（`remoteSessionBusyState === null`），用户按 Enter 直接起一轮；
 * - 网关的单飞锁同样查不到占用，`/stream` 照常放行；
 * - 结果两边的消息快照互相覆盖 —— 压缩的 `tailStartMessageId` 基于开始时的旧快照，
 *   而新一轮已经在往 `message_v2` 写消息，压缩完成后落下的标记把新消息圈进摘要区间。
 *
 * 修复口径是把压缩登记成**同一张 in-flight 注册表**里的占位（而不是另造一套占用概念）：
 * 这张表已经是 `/stream` 准入、`/sessions/:id/composer-queue/:itemId/claim`、
 * `scheduleComposerQueueAutoRun`、`reconcileSessionStateStatus` 的 `hasLiveSignal`、
 * 会话删除 / 回滚的「忙」判定、以及 `/stream/stop-active` 的 abort 目标共同读取的
 * 唯一真相源。登记一次，上面每一条都自动成立，且**停止按钮能真的中断压缩**
 * （`executeSessionCompaction` 支持 `signal`）。
 *
 * 同时把 `state_status` 推成 `running`：这是前端「按 Enter 降级为排队、队列 flush 停冲」
 * 的既有判据（`use-composer-callbacks` / `use-unified-composer-state`），无需改客户端。
 * `reconcileSessionStateStatus` 不会把这次 running 打回 idle —— 它的 `hasLiveSignal`
 * 正是查这张表。
 *
 * **接入范围**：两条**脱离回合**的压缩入口都取租约——手动 `/compact`
 * （`routes/compact-command.ts`）与渠道 `/compact`（`channels/channel-sessions.ts`）。
 * 渠道那条不能只靠 IM 入站的按会话串行：串行只约束 IM 侧，而 Web / 桌面端可以同时
 * 打开同一条渠道会话。自动压缩（`compaction/automatic-compaction-orchestrator.ts`）
 * 不需要——它跑在 agent 回合内部，回合本身的 in-flight 占位与单飞锁已经覆盖它。
 * 新增任何**脱离回合**的压缩入口都必须同样取租约，否则并发窗口会重新打开。
 */

import {
  clearInFlightStreamRequest,
  getAnyInFlightStreamRequestForSession,
  registerInFlightStreamRequest,
} from '../routes/stream-cancellation.js';
import { setPersistedSessionStateStatus } from '../routes/stream.js';
import { beginCompactionSnapshot } from '../compaction/compaction-write-barrier.js';
import { describeError, logGatewayWarn } from '../infra/gateway-logger.js';
import { scheduleComposerQueueAutoRun } from './composer-queue-auto-run.js';
import { reconcileSessionStateStatus } from './session-runtime-state.js';

export interface CompactionSessionBusyLease {
  /**
   * 传给 `executeSessionCompaction`：用户点「停止」时 `/stream/stop-active` 会 abort
   * 本次占位，压缩在下一个检查点抛出 `AbortError`，事务回滚、不留半成品标记。
   */
  readonly signal: AbortSignal;
  /**
   * 结束占用。**幂等**，且无论压缩成功 / 失败 / 被中断都必须调用。
   *
   * 它会依次：释放占位 → 状态收敛回 `idle`（广播 `session.state.changed`）→
   * 触发一次待发队列续跑。压缩期间用户按 Enter 排进队列的消息就靠最后一步发出去 ——
   * 客户端只在「该会话被打开」时 flush，用户切走后没有第二个驱动源。
   */
  finish(): void;
}

/**
 * 抢占压缩占用。
 *
 * @returns `null` = 该会话已有在途回合（或另一次压缩），调用方应拒绝本次压缩，
 *          而不是排队等待：压缩读的是消息快照，与回合并发必然互相覆盖。
 */
export function acquireCompactionSessionBusy(input: {
  clientRequestId: string;
  sessionId: string;
  userId: string;
}): CompactionSessionBusyLease | null {
  const existing = getAnyInFlightStreamRequestForSession({
    sessionId: input.sessionId,
    userId: input.userId,
  });
  if (existing) {
    return null;
  }

  const abortController = new AbortController();
  // 占位登记要求一个 `execution` promise（`/stream/stop-active` 会 await 它来等收敛）。
  // 压缩本身在调用方手里，所以这里只留一个可结算的壳。
  let settle: (value: { statusCode: number }) => void = () => undefined;
  const execution = new Promise<{ statusCode: number }>((resolve) => {
    settle = resolve;
  });

  registerInFlightStreamRequest({
    abortController,
    clientRequestId: input.clientRequestId,
    execution,
    sessionId: input.sessionId,
    userId: input.userId,
  });

  try {
    setPersistedSessionStateStatus({
      sessionId: input.sessionId,
      status: 'running',
      userId: input.userId,
    });
  } catch (error: unknown) {
    // 状态写失败（DB 异常 / 关闭中）时不能把占位留在表里：调用方拿不到 lease，也就
    // 永远不会 `finish()`，该会话会一直撞 409 直到 TTL 回收。
    clearInFlightStreamRequest({
      clientRequestId: input.clientRequestId,
      execution,
      sessionId: input.sessionId,
    });
    settle({ statusCode: 500 });
    throw error;
  }

  const releaseSnapshot = beginCompactionSnapshot(input);
  let finished = false;
  return {
    signal: abortController.signal,
    finish: () => {
      if (finished) {
        return;
      }
      finished = true;

      // 顺序不可颠倒：**先释放占位，再广播 idle**。
      // 前端收到 `idle` 会立刻 flush 待发队列并 `claim`，而 claim 与 `/stream` 准入读的是
      // 同一张 in-flight 注册表 —— 占位还在就会被判成 `session_running`，排队的消息白等
      // 一轮退避。
      settle({ statusCode: 200 });
      clearInFlightStreamRequest({
        clientRequestId: input.clientRequestId,
        execution,
        sessionId: input.sessionId,
      });

      // 以下两步都可能因 DB 已关闭而抛错，而 `finish()` 恒在 `finally` 里被调用——
      // 让异常冒出去会掩盖压缩本身的失败原因，也会跳过后面的队列续跑。所以各自包住
      // 并记日志：收敛是尽力而为，占位已经释放（会话不会再被误判成占用）。
      try {
        setPersistedSessionStateStatus({
          sessionId: input.sessionId,
          status: 'idle',
          userId: input.userId,
        });
        // 兜底对账：压缩期间若真的冒出了待审批 / 待回答（渠道入站、cron 等旁路），
        // 这一步会把状态纠正成 `paused` 而不是硬留 idle。正常情况下只做一次主键读。
        reconcileSessionStateStatus({
          releaseStaleDeciding: false,
          sessionId: input.sessionId,
          userId: input.userId,
        });
      } catch (error: unknown) {
        logGatewayWarn('压缩占用释放：会话状态收敛失败', {
          sessionId: input.sessionId,
          ...describeError(error),
        });
      }

      releaseSnapshot();
      try {
        scheduleComposerQueueAutoRun({ sessionId: input.sessionId, userId: input.userId });
      } catch (error: unknown) {
        logGatewayWarn('压缩占用释放：待发队列续跑失败', {
          sessionId: input.sessionId,
          ...describeError(error),
        });
      }
    },
  };
}
