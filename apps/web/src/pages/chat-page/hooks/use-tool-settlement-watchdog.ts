/**
 * use-tool-settlement-watchdog.ts — 收尾对账的**被动**触发点。
 *
 * `tool-settlement-reconciliation.ts` 的对账链挂在 `onDone` 上，也就是「客户端收到了
 * done」这一前提。可 done 本身是会丢的：WS 在工具执行期间断开、SSE 回退没能接管、
 * 单条事件超限被跳过…… 任何一种都会让 `onDone` 根本不执行，于是那条链连启动的机会
 * 都没有 —— 界面停在「执行中」，而 `useSessionRecoveryPolling` 的空闲探测只读
 * `/status`（不序列化消息体），没有人会把 `message_v2` 重新取一遍。
 *
 * 本 hook 补的正是这一段：**会话状态从 `running` 掉下来的那一刻**（无论是否收到过
 * done）检查本地是否还有未结算的工具卡，若有就按同一套退避链补一次对账。
 *
 * ## 为什么必须这么克制
 *
 * 这是一个「异常才该命中」的兜底，任何误触发都会变成每个回合多打几次 `/recovery`
 * （那是全站最贵的读接口之一）。四道闸门缺一不可：
 * - **只在边沿**：`previous === 'running'` 且 `next === 'idle'`。`paused` 不算 ——
 *   那是「等审批 / 等回答」，会话没结束，工具本来就该挂着。
 * - **会话已切走就不跑**：状态可能由别的会话的刷新写回来。
 * - **只认本地真有残留**：`collectUnsettledRequestIds` 空 ⇒ 一个请求都不发。
 *   历史里那些撞审批未批准的 `paused + pendingPermissionRequestId` 已被
 *   `isUnsettledToolPart` 排除，不会把旧会话的尾巴算进来。
 * - **按会话冷却**：同一会话 60s 内最多一次。
 */

import { useEffect, useRef } from 'react';
import type { MutableRefObject } from 'react';
import type { ChatMessage } from '../../../components/conversation-runtime/messages/message-model.js';
import { logger } from '../../../utils/log/logger.js';
import {
  collectUnsettledRequestIds,
  reconcileToolSettlement,
} from './tool-settlement-reconciliation.js';

/** 同一会话两次被动对账之间的最小间隔。 */
export const TOOL_SETTLEMENT_WATCHDOG_COOLDOWN_MS = 60_000;

export interface ShouldRunSettlementWatchdogInput {
  /** 覆盖冷却窗口（测试用）。 */
  cooldownMs?: number;
  isPageActive: boolean;
  isSessionSnapshotReady: boolean;
  /** 上一次观察到的会话状态（`null` / `undefined` 表示未知，不构成边沿）。 */
  previousStatus: 'idle' | 'running' | 'paused' | null | undefined;
  /** 本次观察到的会话状态。 */
  nextStatus: 'idle' | 'running' | 'paused' | null | undefined;
  sessionId: string | null;
  /** 该会话上一次被动对账的时刻（毫秒）；从未跑过传 `null`。 */
  lastRunAtMs: number | null;
  nowMs: number;
  streaming: boolean;
}

/**
 * 该不该跑一次被动对账。
 *
 * 纯函数（不碰 React、不碰 DOM），因此可以在 hooks 目录的 `React.act` 环境问题
 * 修好之前照常回归 —— 那是既有缺陷，不该拖住这条判据的测试。
 */
export function shouldRunSettlementWatchdog(input: ShouldRunSettlementWatchdogInput): boolean {
  if (input.sessionId === null) {
    return false;
  }
  // 边沿：只有「跑完了」才有对账的意义。`paused` 是等交互，不是结束。
  if (input.previousStatus !== 'running' || input.nextStatus !== 'idle') {
    return false;
  }
  // 本端还有活流时不做：此刻 messages 正在被实时事件改写，拉快照只会互相打架。
  if (input.streaming) {
    return false;
  }
  // 页面在后台 / 快照还没就绪时不做：前者会白烧请求，后者会把「还没加载完」
  // 误读成「本地没有残留」。
  if (!input.isPageActive || !input.isSessionSnapshotReady) {
    return false;
  }
  const cooldownMs = input.cooldownMs ?? TOOL_SETTLEMENT_WATCHDOG_COOLDOWN_MS;
  if (input.lastRunAtMs === null) {
    return true;
  }
  return input.nowMs - input.lastRunAtMs >= cooldownMs;
}

export interface ToolSettlementWatchdogInput {
  currentSessionId: string | null;
  currentSessionViewRef: MutableRefObject<{ epoch: number; sessionId: string | null }>;
  isPageActive: boolean;
  isSessionSnapshotReady: boolean;
  loadCurrentSessionSnapshot: (
    targetSessionId: string,
    options?:
      | {
          expectedSessionViewEpoch?: number | undefined;
          messageLimit?: number | undefined;
          onSnapshot?: ((messages: ChatMessage[]) => void) | undefined;
        }
      | undefined,
  ) => Promise<void>;
  messagesRef: { readonly current: ChatMessage[] | null };
  sessionStateStatus: 'idle' | 'running' | 'paused' | null | undefined;
  streamingRef: MutableRefObject<boolean>;
  /** 单次快照的对话轮数上限（与收尾快照同值）。 */
  turnLimit: number;
}

/**
 * 被动对账：会话从 `running` 落到 `idle` 时，若本地仍有未结算的工具卡就补一次。
 *
 * 与 `onDone` 那条链共用 `reconcileToolSettlement`（同一套判据与退避），因此两条
 * 链同时启动的最坏后果只是多几个幂等的 `/recovery` 请求，不会互相覆盖状态。
 */
export function useToolSettlementWatchdog(input: ToolSettlementWatchdogInput): void {
  const {
    currentSessionId,
    currentSessionViewRef,
    isPageActive,
    isSessionSnapshotReady,
    loadCurrentSessionSnapshot,
    messagesRef,
    sessionStateStatus,
    streamingRef,
    turnLimit,
  } = input;
  const previousStatusRef = useRef<ToolSettlementWatchdogInput['sessionStateStatus']>(undefined);
  const lastRunAtBySessionRef = useRef(new Map<string, number>());

  useEffect(() => {
    const previousStatus = previousStatusRef.current;
    previousStatusRef.current = sessionStateStatus;

    const sessionId = currentSessionId;
    if (
      !shouldRunSettlementWatchdog({
        isPageActive,
        isSessionSnapshotReady,
        nextStatus: sessionStateStatus,
        previousStatus,
        sessionId,
        lastRunAtMs:
          sessionId === null ? null : (lastRunAtBySessionRef.current.get(sessionId) ?? null),
        nowMs: Date.now(),
        streaming: streamingRef.current,
      })
    ) {
      return;
    }
    // `sessionId` 已在判据里排除了 null，这里只是给类型收窄。
    if (sessionId === null) {
      return;
    }

    const requestIds = collectUnsettledRequestIds(messagesRef.current ?? []);
    if (requestIds.length === 0) {
      return;
    }

    lastRunAtBySessionRef.current.set(sessionId, Date.now());
    logger.warn(
      'tool settlement watchdog fired',
      `session=${sessionId} requests=${requestIds.length}（done 可能丢失，补一次对账）`,
    );
    for (const requestId of requestIds) {
      void reconcileToolSettlement({
        clientRequestId: requestId,
        // 与两条既有链同口径：会话已切走 / 新流已起就停手。
        isStillCurrent: () =>
          currentSessionViewRef.current.sessionId === sessionId && !streamingRef.current,
        loadSnapshot: (onSnapshot) =>
          loadCurrentSessionSnapshot(sessionId, {
            expectedSessionViewEpoch: currentSessionViewRef.current.epoch,
            messageLimit: turnLimit,
            onSnapshot,
          }),
      });
    }
  }, [
    currentSessionId,
    currentSessionViewRef,
    isPageActive,
    isSessionSnapshotReady,
    loadCurrentSessionSnapshot,
    messagesRef,
    sessionStateStatus,
    streamingRef,
    turnLimit,
  ]);
}
