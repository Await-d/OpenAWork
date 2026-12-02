import { useEffect, useState } from 'react';
import type { MutableRefObject } from 'react';

import type { NotificationEventsStatus } from '@openAwork/web-client';

import { startSequentialPolling } from '../../../components/conversation-runtime/session/sequential-polling.js';
import {
  getNotificationEventsStatus,
  subscribeNotificationEventsStatus,
} from '../../../stores/notification-events.js';
import { SESSION_RECOVERY_MESSAGE_LIMIT } from '../../../utils/session/session-recovery-flight.js';

import { REMOTE_STREAM_RECOVERY_POLL_MS } from '../conversation/render/chat-page-utils.js';

const INITIAL_TURN_LIMIT = SESSION_RECOVERY_MESSAGE_LIMIT;

/**
 * 空闲期运行态探测的间隔（事件通道正常时）。
 *
 * 只为一件事存在：在没有活跃流、没有任务、没有待审批时，仍然定期问一次
 * `/status`，以便发现**别的端**在本会话里起了一轮。
 *
 * 取 15s 的前提是 `session.state.changed` 这条亚秒级通道活着——那时探测只是个
 * 兵兵，不应按忙时节拍打网关。
 */
const IDLE_RUNTIME_PROBE_MS = 15_000;

/**
 * 空闲期探测的间隔（事件通道**不**正常时）。
 *
 * 一旦 `/notification-events` 不在 `connected`（建连中 / 退避重连 / 已关闭），
 * `session.state.changed` 就到不了，此时探测就是**唯一**能发现「另一端起轮了」的
 * 手段。还按 15s 走就是用户感知到的全部延迟——跨机器访问时 WS 更容易断（代理 /
 * NAT 空闲回收 / 网络抖动），现场表现就是「两边变动延迟很长时间」。
 *
 * 3s 与忙时轮询同节拍：一次 `/status` 只读运行态（不序列化消息体），成本远低于
 * recovery 全量；而连接一旦恢复就自动退回 15s，不会长期空转。
 */
const IDLE_RUNTIME_PROBE_DEGRADED_MS = 3_000;

type LoadSessionRuntimeSnapshot = (
  sessionId: string,
  signal: AbortSignal,
  expectedSessionViewEpoch: number,
) => Promise<unknown>;

type LoadCurrentSessionSnapshot = (
  sessionId: string,
  options: {
    expectedSessionViewEpoch: number;
    incrementalRunEvents?: boolean;
    messageLimit?: number;
    signal?: AbortSignal;
    replaceMessages?: boolean;
  },
) => Promise<unknown>;

type UseSessionRecoveryPollingDeps = {
  readonly attachRetryScheduledSessionId: string | null;
  readonly currentSessionId: string | null;
  readonly currentSessionViewRef: MutableRefObject<{ epoch: number; sessionId: string | null }>;
  readonly isPageActive: boolean;
  readonly isSessionSnapshotReady: boolean;
  readonly loadCurrentSessionSnapshot: LoadCurrentSessionSnapshot;
  readonly loadSessionRuntimeSnapshot: LoadSessionRuntimeSnapshot;
  readonly recoveryActiveStream: object | null;
  readonly remoteSessionBusyState: 'running' | 'paused' | null;
  readonly sessionModesHydrated: boolean;
  readonly shouldPollSessionSubresources: boolean;
  readonly streaming: boolean;
  readonly streamingRef: MutableRefObject<boolean>;
  readonly token: string | null;
};

/**
 * 两档轮询：
 *
 * 1. **空闲补拉**（`shouldPollSessionSubresources`）：只拉运行态快照，用于在没有
 *    活跃流时把服务端状态（任务 / 待办 / 停止能力）同步回来。
 * 2. **远端运行中轮询**（`remoteSessionBusyState`）：每秒一次，流仍在飞时只打轻量
 *    `/status`，流已结束才走全量 recovery —— 否则重连等待期会反复序列化整段会话
 *    （实测单会话约 1.6MB），主线程被打满。
 */
export function useSessionRecoveryPolling(deps: UseSessionRecoveryPollingDeps) {
  const {
    attachRetryScheduledSessionId,
    currentSessionId,
    currentSessionViewRef,
    isPageActive,
    isSessionSnapshotReady,
    loadCurrentSessionSnapshot,
    loadSessionRuntimeSnapshot,
    recoveryActiveStream,
    remoteSessionBusyState,
    sessionModesHydrated,
    shouldPollSessionSubresources,
    streaming,
    streamingRef,
    token,
  } = deps;

  /**
   * 事件通道的存活状态 —— 决定空闲探测用哪个节拍。
   *
   * 必须订阅而不是只读一次：连接会在退避重连与 `connected` 之间反复，每次切换
   * 都要重排定时器（下面对应 effect 把 `idleProbeMs` 放进了依赖）。
   */
  const [eventsStatus, setEventsStatus] = useState<NotificationEventsStatus>(
    getNotificationEventsStatus,
  );

  useEffect(() => {
    // 订阅不会回放当前值，挂载时先同步一次，避免拿到初始的 `closed` 而多跑一拍 3s。
    setEventsStatus(getNotificationEventsStatus());
    return subscribeNotificationEventsStatus(setEventsStatus);
  }, []);

  useEffect(() => {
    if (!currentSessionId || !token || !shouldPollSessionSubresources) {
      return;
    }

    const targetSessionId = currentSessionId;
    const expectedSessionViewEpoch = currentSessionViewRef.current.epoch;

    const polling = startSequentialPolling({
      initialDelayMs: streaming ? 0 : 3000,
      intervalMs: 3000,
      run: async (signal) => {
        await loadSessionRuntimeSnapshot(targetSessionId, signal, expectedSessionViewEpoch);
      },
    });

    return () => {
      polling.cancel();
    };
  }, [
    currentSessionId,
    currentSessionViewRef,
    loadSessionRuntimeSnapshot,
    shouldPollSessionSubresources,
    streaming,
    token,
  ]);

  useEffect(() => {
    if (
      !currentSessionId ||
      !token ||
      !remoteSessionBusyState ||
      !isPageActive ||
      !isSessionSnapshotReady ||
      !sessionModesHydrated
    ) {
      return;
    }

    const targetSessionId = currentSessionId;
    const expectedSessionViewEpoch = currentSessionViewRef.current.epoch;
    const polling = startSequentialPolling({
      initialDelayMs: REMOTE_STREAM_RECOVERY_POLL_MS,
      intervalMs: REMOTE_STREAM_RECOVERY_POLL_MS,
      run: async (signal) => {
        // During active streaming, messages arrive via SSE in real-time.
        // Use lightweight /status endpoint instead of full /recovery to
        // avoid redundant full-message queries and serialization.
        //
        // 判定必须用「本轮运行是否结束」，而不是只看 `streamingRef`：
        // attach 断开进入重连时 `handleInterruptedAttachStream` 会把 streaming
        // 置 false（内容转存到 recoveredStreamSnapshot 继续渲染），但**流并没有
        // 结束**。此时若按「非流式」走全量 `/recovery`，就会在重连等待期内反复
        // 序列化整段会话。
        const isStreamInFlight =
          streamingRef.current ||
          recoveryActiveStream !== null ||
          (attachRetryScheduledSessionId !== null &&
            attachRetryScheduledSessionId === targetSessionId);
        if (isStreamInFlight) {
          await loadSessionRuntimeSnapshot(targetSessionId, signal, expectedSessionViewEpoch);
        } else {
          await loadCurrentSessionSnapshot(targetSessionId, {
            expectedSessionViewEpoch,
            // 远端运行中的这条 1s 轮询是全程唯一会「反复」拉取活跃 scope 的调用方：
            // run event 走增量续读，单拍成本从 O(本轮已产生事件数) 降到 O(新增事件数)，
            // 下游累加 reduce 拿到的仍是完整序列（拼接由 loader 内的前缀缓冲完成）。
            incrementalRunEvents: true,
            messageLimit: INITIAL_TURN_LIMIT,
            signal,
          });
        }
      },
    });

    return () => {
      polling.cancel();
    };
  }, [
    attachRetryScheduledSessionId,
    currentSessionId,
    currentSessionViewRef,
    isPageActive,
    isSessionSnapshotReady,
    loadCurrentSessionSnapshot,
    loadSessionRuntimeSnapshot,
    recoveryActiveStream,
    remoteSessionBusyState,
    sessionModesHydrated,
    streamingRef,
    token,
  ]);

  /**
   * 空闲期的运行态低频探测 —— 「多端实时」的兜底通道。
   *
   * 为什么需要：`session.state.changed`（网关 `setPersistedSessionStateStatus` 的唯一
   * 出口）经 `/notification-events` WS 下发，而那条总线**不持久化、不重放**。WS 断线
   * 重连的窗口里（退避可到数十秒）如果另一端起了一轮，本页就永远收不到那条 running
   * 事件；而上面两条轮询在「idle + 无任务 + 无待审批」时都不会跑
   * （`shouldPollSessionRuntime` 返回 false），attach 准入于是永远不成立 —— 表现仍是
   * 「这一端没有实时数据，刷新才有」。
   *
   * 15s 是权衡点：一次 `/status` 只读运行态（不含消息体），成本远低于 recovery 全量；
   * 而事件通道正常时这条探测根本不会产生可见差异（`recoveryActiveStream` 早已非 null，
   * attach 已在事件到达的那一拍发起）。取 15s 而不是 3s：空闲页面不该按忙时节拍打网关。
   *
   * **但一旦事件通道不可用（`reconnecting` / `closed` / `connecting`），必须加密到 3s**：
   * 那时探测就是唯一能发现「另一端起轮了」的手段，还按 15s 走就是用户感知到的全部
   * 延迟。跨机器访问时 WS 更容易断（代理 / NAT 空闲回收 / 网络抖动），这是「两边变动
   * 延迟很长时间」的直接成因。连接恢复后会自动退回 15s。
   *
   * 只在「忙时轮询没在跑」时启用（`!shouldPollSessionSubresources`），避免两套节拍
   * 同时打 `/status`。
   */
  const idleProbeMs =
    eventsStatus === 'connected' ? IDLE_RUNTIME_PROBE_MS : IDLE_RUNTIME_PROBE_DEGRADED_MS;

  useEffect(() => {
    if (
      !currentSessionId ||
      !token ||
      !isPageActive ||
      !isSessionSnapshotReady ||
      !sessionModesHydrated ||
      shouldPollSessionSubresources ||
      remoteSessionBusyState !== null ||
      streaming
    ) {
      return;
    }

    const targetSessionId = currentSessionId;
    const expectedSessionViewEpoch = currentSessionViewRef.current.epoch;
    const polling = startSequentialPolling({
      initialDelayMs: idleProbeMs,
      intervalMs: idleProbeMs,
      run: async (signal) => {
        await loadSessionRuntimeSnapshot(targetSessionId, signal, expectedSessionViewEpoch);
      },
    });

    return () => {
      polling.cancel();
    };
  }, [
    currentSessionId,
    currentSessionViewRef,
    idleProbeMs,
    isPageActive,
    isSessionSnapshotReady,
    loadSessionRuntimeSnapshot,
    remoteSessionBusyState,
    sessionModesHydrated,
    shouldPollSessionSubresources,
    streaming,
    token,
  ]);
}
