/**
 * 会话「附着到活跃流 / 恢复」effect 的逻辑体（P3 原样搬家）。
 *
 * 由 `ChatPage` 的 `useEffect` 原位调用：依赖对象在 effect 回调**内部**构造，
 * 保留原有 effect 执行顺序，并避免「后声明的值被急切求值」的 TDZ 问题。
 */
import { evaluateAttachStormGuard } from '../../../components/conversation-runtime/attach/attach-storm-guard.js';
import {
  resolveAttachEffectDisposition,
  shouldAttemptAttachToSession,
  shouldReleaseStaleActiveStreamHint,
  shouldResetAttachAttempt,
} from '../../../components/conversation-runtime/attach/attach-stream-eligibility.js';
import {
  createAttachStreamReconnectWiring,
  type AttachStreamCloseReason,
} from '../../../components/conversation-runtime/attach/attach-stream-reconnect-wiring.js';
import { handleInterruptedAttachStream } from '../../../components/conversation-runtime/attach/attach-stream-reconnect.js';
import type { ScheduleStreamAttachRetryInput } from '../../../components/conversation-runtime/attach/use-stream-attach-retry.js';
import { makeOrderedMessageId } from '../../../components/conversation-runtime/messages/ordered-id.js';
import type { RightPanelTabId } from '../panels/right-panel-tabs.js';
import {
  applyPermissionDecisionToLocalAssistantMessages,
  applyToolResultToLocalAssistantMessages,
  dismissPermissionEventMessage,
  hasActivePendingPermissionRequest,
  parseToolCallInputText,
  reconcileSnapshotChatMessages,
  upsertPermissionEventMessage,
} from '../../../components/conversation-runtime/messages/support.js';
import type {
  AssistantTraceToolCall,
  ChatMessage,
  ChatMessagePart,
} from '../../../components/conversation-runtime/messages/support.js';
import { shouldShowRunEventInTranscript } from '../../../components/conversation-runtime/messages/transcript-visibility.js';
import { readAssistantTracePayload } from '../../../components/conversation-runtime/messages/trace-codec.js';
import { isAutoAcceptEnabled } from '../../../components/conversation-runtime/session/permission-auto-respond.js';
import {
  createRoundAssistantRequestId,
  hasMatchingPersistedToolCallIds,
  resolveAttachCommitRoundIndex,
} from '../../../components/conversation-runtime/stream/round-request-id.js';
import {
  resolveBaseRequestId,
  resolveTrailingRequestBaseId,
  resolveTrailingRequestRoundIndex,
} from '../../../components/conversation-runtime/messages/request-id.js';
import type { RecoveredActiveAssistantStream } from '../../../components/conversation-runtime/stream/stream-recovery.js';
import {
  hasGatewayAdvancedRound,
  resolveNextRoundIndex,
  shouldStartNewRound,
} from '../../../components/conversation-runtime/stream/stream-round-boundary.js';
import { collectCommittedToolCallIds } from '../../../components/conversation-runtime/stream/committed-tool-call-ids.js';
import { mergeChatBackendUsageSnapshot } from '../../../components/conversation-runtime/stream/stream-usage.js';
import type { ChatBackendUsageSnapshot } from '../../../components/conversation-runtime/stream/stream-usage.js';
import {
  appendStreamingTextDelta,
  appendStreamingThinkingDelta,
  applyToolProgressToStreamingSegment,
  markStreamingReasoningSegmentEnded,
  settleRunningToolSegments,
  upsertStreamingToolSegment,
} from '../../../components/conversation-runtime/stream/streaming-segments.js';
import {
  appendStreamingThinkingChunk,
  buildStreamingThinkingChunkDeliveryKey,
  joinStreamingThinkingTexts,
  markStreamingThinkingChunkEnded,
} from '../../../components/conversation-runtime/stream/streaming-thinking.js';
import type { StreamingThinkingBlock } from '../../../components/conversation-runtime/stream/streaming-thinking.js';
import type { UseSessionTerminalsResult } from '../../../components/conversation-runtime/terminals/use-session-terminals.js';
import {
  formatGatewayStreamErrorMessage,
  useGatewayClient,
} from '../../../hooks/gateway/useGatewayClient.js';
import type { ChatSettingsModel } from '../../../utils/chat/chat-session-defaults.js';
import { logger } from '../../../utils/log/logger.js';
import { writeRefCurrent } from '../../../utils/ref/ref-current.js';
import { reconcileToolSettlement } from './tool-settlement-reconciliation.js';
import { hasRenderableRoundContent } from './final-round-confirmation.js';
import { resolveStreamTerminalStatus } from '../state/resolve-stream-terminal-status.js';
import { replyPermissionRequest } from '../../../utils/permission/permission-reply.js';
import {
  requestCurrentSessionRefresh,
  requestSessionListRefresh,
} from '../../../utils/session/session-list-events.js';
import {
  applySessionChildRuntimeEvent,
  applyTaskUpdateRuntimeEvent,
} from '.././conversation/render/apply-session-runtime-event.js';
import { applyStreamUserMessage } from '.././conversation/render/apply-stream-user-message.js';
import {
  applyStreamToolProgress,
  applyStreamToolResult,
} from '.././conversation/render/apply-stream-tool-event.js';
import { buildAssistantTraceToolCalls } from '.././conversation/render/build-assistant-trace-tool-calls.js';
import { buildStreamAssistantTrace } from '.././conversation/render/build-stream-assistant-trace.js';
import {
  isImmediatelyRenderableStructuredContent,
  prepareSessionRecoveryState,
} from '.././conversation/render/chat-page-utils.js';
import type { LiveToolCallState } from '.././conversation/render/chat-page-utils.js';
import { commitStreamingRound } from '.././conversation/render/commit-streaming-round.js';
import { detectTerminalDevServer } from '.././conversation/render/detect-terminal-dev-server.js';
import { finalizeStreamMessage } from '.././conversation/render/finalize-stream-message.js';
import { handlePendingInteractionEvent } from '.././conversation/render/handle-pending-interaction-event.js';
import {
  applyChatRightPanelChunk,
  applyChatRightPanelEvent,
  clearResolvedPendingPermissionToolCalls,
} from '.././state/chat-stream-state.js';
import type { ChatRightPanelState } from '.././state/chat-stream-state.js';
import type {
  PendingPermissionRequest,
  RunEvent,
  UpstreamRouteDescriptor,
  UpstreamStreamSummary,
} from '@openAwork/shared';
import {
  createPendingPermissionRequestSnapshot,
  createClientErrorReporter,
  createSessionsClient,
  dedupePendingPermissionRequests,
  isClientSyntheticStreamErrorCode,
} from '@openAwork/web-client';
import type {
  PendingQuestionRequest,
  Session,
  SessionActiveStream,
  SessionTask,
} from '@openAwork/web-client';
import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react';

/**
 * attach 风暴熔断：固定窗口内的绝对次数上限。
 *
 * 不能用「两次间隔是否够长」来重置计数：重连退避是 400ms + 网络往返 + 快照加载，
 * 单轮很容易超过 2s，一重置就永远熔断不了（上一版就是这么失效的）。窗口过期才清零，
 * 保证最坏情况下循环也在有限次数内停住。
 */
export {
  ATTACH_STORM_MAX_ATTEMPTS,
  ATTACH_STORM_WINDOW_MS,
  DISCONNECT_RETRY_DELAYS_MS,
  SILENT_CLOSE_RETRY_DELAYS_MS,
  STABLE_ATTACH_WINDOW_MS,
  createInitialAttachProgressState,
  resolveDisconnectRetryDelayMs,
  resolveSilentCloseRetryDelayMs,
} from './attach-effect-retry-policy.js';
export type { AttachProgressState } from './attach-effect-retry-policy.js';
import {
  ATTACH_STORM_MAX_ATTEMPTS,
  ATTACH_STORM_WINDOW_MS,
  STABLE_ATTACH_WINDOW_MS,
  createInitialAttachProgressState,
  resolveDisconnectRetryDelayMs,
  resolveSilentCloseRetryDelayMs,
} from './attach-effect-retry-policy.js';
import type { AttachProgressState } from './attach-effect-retry-policy.js';

export type { SessionAttachDeps } from './session-attach-deps.js';
import type { SessionAttachDeps } from './session-attach-deps.js';
import { runAttachReconnect } from './attach-reconnect-handler.js';
import { preserveDurableStreamError } from './use-persisted-stream-error.js';

export function runSessionAttachEffect(deps: SessionAttachDeps): (() => void) | void {
  const {
    activeGatewayStreamSessionId,
    activeModelOption,
    activeSessionRef,
    activeStreamStartedAt,
    appendAssistantEventMessages,
    attachAttemptedSessionRef,
    attachAttemptWindowRef,
    attachProgressRef,
    attachTerminalReloadRef,
    attachOwnerSessionIdRef,
    attachCommitCursorRef,
    attachRetryExhausted,
    attachRetryScheduledSessionId,
    cancelAttachRetry,
    client,
    currentAssistantStreamMessageIdRef,
    currentSessionId,
    currentSessionViewRef,
    devServerDetectedTerminalIdsRef,
    effectiveAgentId,
    effectiveModelId,
    effectiveProviderId,
    gatewayUrl,
    isCurrentSessionRequest,
    isFollowingRef,
    isPageActive,
    isSessionSnapshotReady,
    lastAttachAttemptTimestampRef,
    loadCurrentSessionSnapshot,
    loadPendingQuestionForSession,
    messagesRef,
    pendingStreamRevealFrameRef,
    prefersReducedMotion,
    recoveredStreamSnapshot,
    recoveryActiveStream,
    resetStreamState,
    resolveAssistantCapabilityKind,
    rightOpenRef,
    scheduleAttachRetry,
    scheduleStreamReveal,
    sessionModesHydrated,
    sessionStateStatus,
    sessionTerminals,
    setActiveStreamFirstTokenLatencyMs,
    setActiveStreamRoundStartedAt,
    setActiveStreamStartedAt,
    openBrowserPreview,
    setChildSessions,
    setHasPendingFollowContent,
    setLatestUpstreamSummary,
    setMessages,
    setPendingPermissions,
    setPendingQuestions,
    setRecoveredStreamSnapshot,
    setReportedStreamUsage,
    setRightPanelState,
    setRightTab,
    setSessionStateStatus,
    setSessionTasks,
    setStoppingStream,
    setStreamBuffer,
    setStreamError,
    setStreamThinkingBlocks,
    setStreamThinkingBuffer,
    setStreaming,
    setStreamingSegments,
    stoppingStreamRef,
    streamRevealNextAllowedAtRef,
    streamRevealTargetCodePointsRef,
    streamRevealTargetRef,
    streamRevealVisibleCodePointCountRef,
    streamRevealVisibleRef,
    streaming,
    streamingRef,
    token,
    visibleLatestUpstreamSummary,
    INITIAL_TURN_LIMIT,
  } = deps;

  const attachEligibility = {
    activeGatewayStreamSessionId,
    currentSessionId,
    isPageActive,
    isSessionSnapshotReady,
    recoveryActiveStreamPresent: recoveryActiveStream !== null,
    sessionModesHydrated,
    sessionStateStatus,
    streaming: streaming || streamingRef.current,
  };
  const shouldAttemptAttach = shouldAttemptAttachToSession(attachEligibility);

  /**
   * 本次 effect 运行的清理：只在「用户真的切走了会话」时掐断 attach 传输。
   *
   * 本 effect 因 token delta 高频重跑（`streaming` / `sessionStateStatus`
   * 每次变更都触发），因此 cleanup **不能** 无条件关闭传输 —— 否则流式进行中
   * 会被自己反复掐断。判据是传输归属的会话（`attachOwnerSessionIdRef`，
   * 跨运行持久的 ref）与本次运行的 `currentSessionId` 是否一致：
   *
   * - 一致 → 只是 delta 引发的重跑，传输保留
   * - 不一致 → 切走了会话，旧 EventSource 必须关闭
   *
   * 此前该 effect 的所有出口都是 `return;`，从不返回 cleanup，导致切到
   * 不需要 attach 的会话时旧 SSE 永久泄漏，并继续触发
   * `requestSessionListRefresh()` 造成「幽灵 /sessions」。
   */
  const cleanupAttachTransport = () => {
    const ownerSessionId = attachOwnerSessionIdRef.current;
    if (ownerSessionId === null) {
      return;
    }
    // 判据必须是「当前视图会话」而不是本次 effect run 的闭包值：切走时先执行的是
    // 旧 run 的 cleanup，此时闭包里的 `currentSessionId` 仍是旧会话，会把「已切走」
    // 误判成「没切走」而漏关旧 SSE——它的 onerror / onDone 迟到回调正是污染新会话
    // 的入口。
    if (ownerSessionId === currentSessionViewRef.current.sessionId) {
      return;
    }
    attachOwnerSessionIdRef.current = null;
    // 收尾必须**限定作用域**：只关仍属于这个旧会话的传输。
    //
    // 不带作用域时这里会一把掐掉全部连接。而本 cleanup 的触发时机包含「发送首条
    // 消息导致的 effect 重跑」——那一刻 `activateSessionView(新会话)` 已经把视图
    // 会话换掉，但新会话的 WebSocket 可能还停在 CONNECTING（payload 要等 onopen
    // 才发）。于是刚建好的新会话首条消息被当场作废：消息没发出去、界面一直转圈、
    // 网关连一条用户消息都没有（刷新后对话是空的）——正是「新建会话首条消息发不
    // 出去、刷新后重发才好」的来源。
    client.closeTransports({ onlySessionId: ownerSessionId });
  };

  /**
   * 释放「本地活跃流提示」与权威状态之间的矛盾态。
   *
   * `activeGatewayStreamSessionId` 是客户端快照（跨刷新存于 sessionStorage），
   * 而会话已被权威判为 `idle`、网关也没有 activeStream——这个提示就是陈旧的。
   * 不释放的话它会一直把 `shouldAttemptAttachToSession` 的第三个条件点亮，
   * 于是每次 effect 重跑都「attach → 网关回无活跃流 → settleAsEnded → 全量重拉」，
   * 对已停止的会话表现为「放着不动界面自己刷新」。
   *
   * 硬失败的 attach 已经在 `settleAsEnded()` 里清过；这里补的是**走了 skip 分支**
   * （因新准入条件而不再 attach）的那一类——否则陈旧键会一直留在 sessionStorage 里。
   * 只清属于本会话的快照：client 是组件级单例，别的会话的现场不能碰。
   */
  const releaseStaleActiveStreamHint = () => {
    if (
      !shouldReleaseStaleActiveStreamHint({
        activeGatewayStreamSessionId,
        currentSessionId,
        recoveryActiveStreamPresent: attachEligibility.recoveryActiveStreamPresent,
        sessionStateStatus,
        // 本端正在流式时快照就是精确停止的唯一句柄，绝不能当成「陈旧提示」清掉
        // （判据与理由见 `shouldReleaseStaleActiveStreamHint` 的注释）。
        streaming: attachEligibility.streaming,
      })
    ) {
      return;
    }
    if (client.getActiveStreamSessionId() !== currentSessionId) {
      return;
    }
    client.clearActiveStreamSnapshot();
  };

  switch (
    resolveAttachEffectDisposition({
      eligibility: attachEligibility,
      retryScheduledSessionId: attachRetryScheduledSessionId,
      retryExhausted: attachRetryExhausted,
    })
  ) {
    case 'terminal': {
      cancelAttachRetry();
      // 终态只清「瞬时传输错误」：持久化的轮次失败提示要留给用户（他要靠它继续对话）。
      setStreamError(preserveDurableStreamError);
      // 终态收尾只需一次。该 effect 会因 `streaming` / `sessionStateStatus` 频繁
      // 重跑，若每次都 `loadCurrentSessionSnapshot`（全量 getRecovery + normalize +
      // setMessages），在 attach 抖动期间就是一轮接一轮的数百毫秒长任务——这是
      // 「页面卡死」里最容易观察到的重复开销之一。
      if (currentSessionId && attachTerminalReloadRef.current !== currentSessionId) {
        attachTerminalReloadRef.current = currentSessionId;
        // 刻意不用 `replaceMessages`：收尾时上游可能**还没把这一轮的消息持久化完**，
        // 整体替换会把刚渲染出来的用户消息与助手回复一起覆盖成一份更短的历史，
        // 界面直接变空，且此后不会再触发加载——只能刷新或切会话才恢复。
        // 走 loader 的 reconcile 路径：服务端更完整时合并，缺少时保留本地。
        void loadCurrentSessionSnapshot(currentSessionId, {
          expectedSessionViewEpoch: currentSessionViewRef.current.epoch,
          messageLimit: INITIAL_TURN_LIMIT,
        }).catch(() => undefined);
      }
      return cleanupAttachTransport;
    }

    case 'cancel_retry': {
      cancelAttachRetry();
      attachAttemptedSessionRef.current = null;
      return cleanupAttachTransport;
    }

    case 'skip': {
      // 只在会话切换时重置 attach 标记，避免同一会话内重复触发 attach
      // 额外保护：如果上次 attach 尝试在 10 秒内，不要重置（防止 attach 刚完成就被重置导致重复触发）
      const timeSinceLastAttach = Date.now() - lastAttachAttemptTimestampRef.current;
      if (
        shouldResetAttachAttempt(attachEligibility) &&
        attachAttemptedSessionRef.current !== currentSessionId &&
        timeSinceLastAttach > 10000
      ) {
        attachAttemptedSessionRef.current = null;
      }
      releaseStaleActiveStreamHint();
      return cleanupAttachTransport;
    }

    case 'proceed':
      break;
  }

  // proceed 分支由 shouldAttemptAttachToSession 保证，此处仅为类型收窄。
  if (!currentSessionId) {
    return cleanupAttachTransport;
  }

  // 换了会话必须重置熔断窗口：否则 A 触发熔断后切到 B，B 会在窗口剩余的几十秒内
  // 被直接判定为风暴并「永久无法 attach」，表现为切过去的会话卡住不出内容。
  // 判据用窗口自带的归属会话，不能借用 `attachAttemptedSessionRef`——重试路径会
  // 把它清空，那样每轮重试都会重置窗口，熔断又永远不触发。
  if (attachAttemptWindowRef.current.sessionId !== currentSessionId) {
    attachAttemptWindowRef.current = {
      count: 0,
      sessionId: currentSessionId,
      startedAt: 0,
    };
  }

  if (attachAttemptedSessionRef.current === currentSessionId) {
    return cleanupAttachTransport;
  }

  // 如果本地流式刚开始（2秒内），阻止 attach 触发，避免覆盖本地刚添加的用户消息。
  // 这个保护确保用户发送第一条消息后，本地状态有足够时间稳定，不会被 attach 流程覆盖。
  if (activeStreamStartedAt !== null && Date.now() - activeStreamStartedAt < 2000) {
    return cleanupAttachTransport;
  }

  // ── 重连风暴熔断（固定窗口 + 绝对次数）─────────────────────────────
  // 「attach 成功 → 断开 → 重置 → 再 attach」一旦自激，就会无限关闭/重建传输、
  // 重放事件、甚至全量重载快照，几秒内占满主线程、页面卡死。窗口内超过上限即停止
  // 自动重连并明确报错，把「无限循环」降级为「有界重试 + 可操作页面」。
  const attachNow = Date.now();
  const attemptWindow = attachAttemptWindowRef.current;
  const stormGuard = evaluateAttachStormGuard({
    attemptsInWindow: attemptWindow.count,
    maxAttempts: ATTACH_STORM_MAX_ATTEMPTS,
    now: attachNow,
    windowMs: ATTACH_STORM_WINDOW_MS,
    windowStartedAt: attemptWindow.startedAt,
  });
  attemptWindow.count = stormGuard.attemptsInWindow;
  attemptWindow.startedAt = stormGuard.windowStartedAt;
  // **只记录，不再中止重连。**
  //
  // 曾经的「熔断」在这里 return 并弹「连接反复中断，已暂停自动重连」，但它的两个
  // 终止条件都会自己被绕过：循环本身会把 `sessionStateStatus` 置成 `running`（于是
  // running 豁免让它永不触发），而每次 attach 成功都会 `cancelAttachRetry()` 重置重试
  // 计数（于是 8 次上限也永达不到）。结果是它既挡不住真正的死循环，又会在工具执行
  // 期间误伤正常等待。
  //
  // 现在把「不产生高频循环」这件事完全交给退避（silent 1s→10s、disconnect 800ms→30s，
  // 两者的频率上限都 ≤1 次/10s），主线程不会被占用；而重连永远保持可用，工具跑完
  // 一定能接上。真正结束时网关会返回「无活跃流」，走 `settleAsEnded()` 正常收敛。
  // 仅在「刚好跨过阈值」时打一次，避免高频循环把控制台刷爆。
  if (!stormGuard.allowed && attemptWindow.count === ATTACH_STORM_MAX_ATTEMPTS + 1) {
    console.warn('[ATTACH] high attach rate, continuing with backoff', {
      attemptsInWindow: attemptWindow.count,
      sessionId: currentSessionId,
      windowMs: ATTACH_STORM_WINDOW_MS,
    });
  }

  attachAttemptedSessionRef.current = currentSessionId;
  attachTerminalReloadRef.current = null;
  lastAttachAttemptTimestampRef.current = Date.now();

  const sid = currentSessionId;
  // 传输归属登记：cleanup 依赖它区分「delta 重跑」与「切走会话」。
  attachOwnerSessionIdRef.current = sid;
  const attachSessionViewEpoch = currentSessionViewRef.current.epoch;
  const initialText = recoveredStreamSnapshot?.text ?? '';
  /**
   * 本次 attach 是否从「已开始的一轮」接续（重连 / 重新附着）。
   *
   * 判据是 recovery 快照里已经带了正文：那说明这一轮在断开前就已在生成，
   * 本次 attach 是**继续它**，而不是开新轮。只有这种情形才该沿用上次提交的
   * 轮次号（见 `resolveCommitRoundIndex`）——正常推进到下一轮时快照为空，
   * 沿用会把两个不同轮次压成同一个号。
   */
  const attachResumedMidRound = initialText.trim().length > 0;
  /**
   * 本次 attach 期间收到过「网关已在重放已落库内容」的证据（有 delta 被抑制）。
   *
   * 它与 `sawFreshAttachContent` 一起回答一个只靠 `accumulated` 答不出的问题：
   * 收尾时手里这段正文，是**本次新生成的**，还是**网关早就落库、只是重放了一遍**？
   * 仅看 `accumulated` 非空就提交，会把后者再提交一次 —— 每接一次多一条副本，
   * 而副本的轮次号又从历史反推（越推越大），于是重复逐次累积（现场：一次交互后
   * 整段历史重复，刷新才恢复）。
   */
  let sawReplayedAttachContent = false;
  const replayedToolCallIds = new Set<string>();
  /** 本次 attach 期间收到过**未被抑制**的新内容（正文或思考）。 */
  let sawFreshAttachContent = false;
  const initialThinkingBlocks = recoveredStreamSnapshot?.thinkingBlocks ?? [];
  const initialThinking = joinStreamingThinkingTexts(initialThinkingBlocks);
  const initialUsage = recoveredStreamSnapshot?.usage ?? null;
  const requestStartedAt = recoveredStreamSnapshot?.startedAt ?? Date.now();
  const requestProviderId = effectiveProviderId || undefined;
  const requestModelLabel = (activeModelOption?.label ?? effectiveModelId) || undefined;
  const requestAgentId = effectiveAgentId || undefined;
  // attach 连接建立后从 gatewayClient 读取本次活跃流的 rid；提交闭包在事件
  // 到达时才执行，因此先声明、attach resolve 后赋值。
  let attachStreamClientRequestId: string | null = null;
  // 与主链路一致：客户端合成的传输错误在网关侧没有记录，靠 best-effort 上报
  // 补一条 `status='error'` 消息，否则刷新页面后 attach 期间的错误会消失。
  const clientErrorReporter = createClientErrorReporter(gatewayUrl);
  const reportClientSideStreamError = (
    code: string,
    resolvedMessage: string,
    technicalDetail: string | undefined,
  ): void => {
    if (!token || !isClientSyntheticStreamErrorCode(code)) return;
    const clientRequestId = attachStreamClientRequestId;
    if (!clientRequestId) return;
    void clientErrorReporter
      .reportClientStreamError(token, {
        clientRequestId,
        code,
        message: resolvedMessage,
        sessionId: sid,
        ...(technicalDetail ? { technicalDetail } : {}),
      })
      .then((result) => {
        if (!result.ok) {
          logger.warn(
            'attach stream error report failed',
            `${code}: ${result.errorMessage ?? '未知原因'}`,
          );
        }
      });
  };
  const recoveredModifiedFilesSummary = recoveredStreamSnapshot?.modifiedFilesSummary;
  const requestTextCodePoints = Array.from(initialText);
  let attachStateInitialized = false;
  let accumulated = initialText;
  let accumulatedThinking = initialThinking;
  let accumulatedThinkingBlocks = initialThinkingBlocks;
  let accumulatedUsage = initialUsage;
  // Mirror the live-stream path: keep a wire-faithful ordered segment list
  // so attach-rendered messages preserve the same reasoning/text/tool
  // interleaving as the gateway recorded. Initial value is empty because
  // the recovery snapshot's reasoning/text/toolCalls are reconstructed via
  // ensureAttachStateInitialized below.
  let accumulatedSegments: ChatMessagePart[] = [];
  // 轮次边界状态：恢复快照里的 usage.round 属于「已完成的轮次」，因此当前正在
  // 累积的是它的下一轮。
  //
  // **usage.round 缺失时必须用本地历史兜底**：暂停（等审批 / 等回答）会清掉网关
  // runtime thread，`/recovery` 的 usage 随之缺失。此时若让 lastCompletedRoundIndex
  // 停在 null，重放补发的「已提交轮」`text_delta` 就完全无法按轮切分 —— 它们会被
  // 重新攒进 accumulated，收尾时再提交成一条，同一段回复于是出现两次。
  const persistedTrailingRoundIndex = resolveTrailingRequestRoundIndex(messagesRef.current);
  let lastCompletedRoundIndex: number | null = initialUsage?.round ?? persistedTrailingRoundIndex;
  let currentRoundIndex = (lastCompletedRoundIndex ?? 0) + 1;
  /**
   * 重放抑制：attach 从 `seq 0` 重放时，网关会把**已提交轮**的增量再推一遍。
   *
   * `text_delta` 事件不带轮次字段（见 `packages/shared/src/index.ts` 的
   * `RunStreamTextDeltaChunk`），而 `usage` 只在轮**结束**时下发 —— 客户端在轮结束
   * 前拿不到任何「这段属于第几轮」的标签。于是暂停续跑的场景里，重放内容会被
   * 当成新输出重新累积，收尾时提交成第二条消息。
   *
   * 判据：usage 缺失（说明刚经历暂停）且本地已有已提交轮。此时先丢弃增量，直到
   * 收到 `usage.round >= 已提交轮次` —— 那证明重放已经追上落库进度，之后的内容
   * 才是真正的新轮次。
   *
   * 抑制期间用户不会看到空白：已提交轮由恢复快照 / 本地历史正常渲染。
   */
  let suppressReplayedRoundContent =
    initialUsage?.round === undefined && persistedTrailingRoundIndex !== null;
  /**
   * 提交轮次消息时用来构造/反推身份的 base 请求 id。
   *
   * `attachStreamClientRequestId` 来自 `getActiveStreamClientRequestId()`，只在**该
   * 请求已登记进网关活跃流表**时才有值。暂停（等审批 / 等回答）会清掉 runtime
   * thread，用户隔一会儿提交后 attach 往往先于活跃流登记到达 —— 此时它是 null。
   *
   * 旧实现在这里直接 `return fallbackRound`，而 `fallbackRound` 来自
   * `lastCompletedRoundIndex`，后者同样取自本次 `/recovery` 的 `usage.round`；暂停
   * 之后那份 usage 经常是 null ⇒ fallback 落到 1。于是本地把续跑轮提交成
   * `<req>:assistant:1`，网关却从库里反推出 `<req>:assistant:3`（`deriveResumeRound`）。
   * 两侧 `clientRequestId` 字面不等，而快照对账的三道判据
   * （`canAdoptSnapshotRound` / `compareSnapshotMessages` /
   * `deduplicateOverlappingMessages` 的 `hasConflictingRequest`）都把「字面不等」
   * 当成「不同轮次」，于是同一段回复被渲染成两条气泡。
   *
   * 兜底依据：**续跑复用同一个 base 请求 id**（网关 `resumeAnsweredQuestionRequest`
   * / `resumeApprovedPermissionRequest` 用的都是挂起时捕获的那一个），因此从本地
   * 历史尾部还原 base 再交给 `resolveNextAssistantRoundIndex` 反推，与网关
   * `deriveResumeRound` 同语义。尾部扫描的**护栏**（遇到 user 就放弃，避免把旧请求
   * 的轮次号套到新请求上）在 `resolveTrailingRequestBaseId` 里，见该函数注释。
   *
   * ## 为什么不用「尾部 user 消息的 clientRequestId」
   *
   * 那个 id 看着更直接，但它只在「用户刚发出新消息、本端正在跑的就是那一条」时
   * 才是当前请求。审批 / 提问续跑恰恰相反：用户可能先在等待期间发了新消息，随后
   * 才点批准 —— 此时尾部是那条新消息，而 attach 的流属于**旧**请求。用尾部的 id
   * 会把新请求的轮次号套到旧请求的提交上，比「推不出、退回 fallback」更糟。两者
   * 无法从本地状态区分，因此这里选择**不猜**。
   *
   * ## 彻底解法（评估后不实施）
   *
   * 由服务端在 `questions/reply` / `permissions/reply` 的响应里回传它即将使用的
   * `resumeRound`（网关 `deriveResumeRound` 本来就算过一次），客户端直接采用即可
   * 消除全部推断。但那要改前后端契约并同步 web / team / mobile 三个消费方，而它
   * 能多覆盖的只有「本地一条历史都没有却已弹出交互面板」这个近乎不存在的窗口
   * （交互面板自身的 pending 数据同样来自 recovery），成本明显高于收益，暂不实施。
   */
  const resolveAttachBaseRequestId = (): string | null =>
    attachStreamClientRequestId ?? resolveTrailingRequestBaseId(messagesRef.current) ?? null;
  /**
   * 提交本轮时实际使用的轮次号。
   *
   * 不能只信 `currentRoundIndex`：AskUserQuestion / 审批暂停会把 runtime thread
   * 清掉，`/recovery` 的 `runEvents` 随之为空，恢复快照可能是**若干轮之前**的旧值
   * （`initialUsage.round` 偏小）。按它推出来的轮次会与历史里已存在的某一轮**同键**，
   * 本地提交的那条随即在 `deduplicateOverlappingMessages` 里被当成同一回合并顶掉
   * 旧槽位 —— 用户看到的就是「历史消息相对顺序变化」。
   *
   * 因此提交时再从已落库消息里反推一次（与网关 `deriveResumeRound` 同一语义），
   * 取两者较大值：既不重复历史轮次，也不回退已推进的本地轮次。
   */
  /**
   * 本次 attach 是否已经提交过轮次。
   *
   * `attachResumedMidRound` 是 effect 内的常量，整个 attach 生命周期都不变；而一次
   * attach 期间完全可能因工具调用推进多轮。没有这道栅栏时，第二轮的提交会看到上一轮
   * 刚写进 `attachCommitCursorRef` 的同 base 记录并把它复用 —— 两轮被压成同一个
   * `clientRequestId`，后一轮直接覆盖前一轮（**丢内容**，比重复更糟）。
   *
   * 所以「沿用上次提交的号」只对**本次 attach 的第一次提交**开放：那正是「重连后
   * 重新走一遍收尾」的场景，也是重复的唯一来源。
   */
  let committedInThisAttach = false;
  /**
   * 取历史里 `base:assistant:<round>` 那条消息的正文。
   *
   * 用途见 `resolveAttachCommitRoundIndex` 的「四个条件」最后一条：复用轮次号前
   * 必须确认本次正文包含上次提交的那份，否则会把「同一请求的下一轮」写成上一轮的
   * 号并**覆盖**它。历史里找不到时返回 `null`（不复用）。
   */
  const findCommittedRoundText = (base: string, round: number): string | null => {
    const target = createRoundAssistantRequestId(base, round);
    for (const message of messagesRef.current ?? []) {
      if (message.clientRequestId !== target) continue;
      return readAssistantTracePayload(message)?.text ?? '';
    }
    return null;
  };
  /**
   * 提交轮次号。判定逻辑全部在 `resolveAttachCommitRoundIndex`（纯函数、有单测），
   * 这里只负责取现场：轮次下界、历史、上次提交身份与正文、是否从已开始的一轮接续。
   */
  const resolveCommitRoundIndex = (baseRequestId: string | null): number => {
    const previousCommit = attachCommitCursorRef.current;
    const previousCommittedText =
      baseRequestId !== null && previousCommit !== null && previousCommit.base === baseRequestId
        ? findCommittedRoundText(baseRequestId, previousCommit.round)
        : null;
    return resolveAttachCommitRoundIndex({
      baseRequestId,
      committedInThisAttach,
      fallbackRound: Math.max((lastCompletedRoundIndex ?? 0) + 1, currentRoundIndex),
      messages: messagesRef.current,
      pendingText: accumulated,
      previousCommittedText,
      previousCommit,
      resumedMidRound: attachResumedMidRound,
    });
  };
  /**
   * 这段增量是否属于「已提交轮的补发」。
   *
   * ## 优先用网关下发的 `round`
   *
   * attach 重放时网关会从重放行的 `client_request_id`（`<req>:assistant:<n>`）
   * 解析出轮次号并注入 `text_delta` / `thinking_delta`（见网关
   * `stream-routes-plugin.ts` 的 `withReplayRound`）。这是**精确**判据：重放已提交轮
   * 时 `round <= 已提交轮次` 恒成立，不存在内容相似度的误判。
   *
   * ## 没有 `round` 时退回启发式
   *
   * 实时流（非重放）的增量没有派生后缀，网关不注入 `round` ⇒ `undefined`。
   * 此时必须退回 `suppressReplayedRoundContent`（基于「usage 缺失 + 本地已有
   * 已提交轮」的保守估计）。
   *
   * **绝不能把 `undefined` 当成第 0 轮**：那会把实时输出整段当成重放内容丢弃。
   */
  const isReplayedCommittedRound = (round: number | undefined): boolean => {
    if (round !== undefined) {
      if (persistedTrailingRoundIndex === null || round > persistedTrailingRoundIndex) {
        /**
         * 网关明确说「这是新轮」⇒ 立刻解除启发式抑制。
         *
         * 这一步**不能省**：`suppressReplayedRoundContent` 原本只有一个解除点
         * （收到 `usage.round >= 已提交轮次`）。而 `usage` 并非每轮都下发 ——
         * 纯文本回复、上游不回传用量时它根本不出现，开关就会**永久为 true**，
         * 此后所有实时 delta（`round === undefined`）都被当成重放内容丢弃，
         * 用户看到的是「attach 之后内容永远不动」。
         *
         * 有了这一条，「新轮已开始」这个事实由**带轮次的 delta** 直接证明，
         * 不再依赖 `usage` 是否到达。
         */
        suppressReplayedRoundContent = false;
        return false;
      }
      return true;
    }
    return suppressReplayedRoundContent;
  };
  const reasoningSegmentMeta = new Map<string, { blockKey: string }>();
  let pendingThinkingFlushFrame: number | null = null;
  let pendingSegmentsFlushFrame: number | null = null;
  const flushThinkingState = () => {
    pendingThinkingFlushFrame = null;
    // Late RAF after attach was torn down (session switch / cancel /
    // round-close) must not overwrite the cleared buffer with stale text.
    if (!streamingRef.current || !isCurrentSessionRequest(sid, attachSessionViewEpoch)) {
      return;
    }
    setStreamThinkingBlocks(accumulatedThinkingBlocks);
    setStreamThinkingBuffer(accumulatedThinking);
  };
  const scheduleThinkingFlush = () => {
    if (pendingThinkingFlushFrame !== null) return;
    pendingThinkingFlushFrame = window.requestAnimationFrame(flushThinkingState);
  };
  const cancelThinkingFlush = () => {
    if (pendingThinkingFlushFrame !== null) {
      window.cancelAnimationFrame(pendingThinkingFlushFrame);
      pendingThinkingFlushFrame = null;
    }
  };
  const flushSegmentsState = () => {
    pendingSegmentsFlushFrame = null;
    if (!streamingRef.current || !isCurrentSessionRequest(sid, attachSessionViewEpoch)) {
      return;
    }
    setStreamingSegments(accumulatedSegments);
  };
  const scheduleSegmentsFlush = () => {
    if (pendingSegmentsFlushFrame !== null) return;
    pendingSegmentsFlushFrame = window.requestAnimationFrame(flushSegmentsState);
  };
  const cancelSegmentsFlush = () => {
    if (pendingSegmentsFlushFrame !== null) {
      window.cancelAnimationFrame(pendingSegmentsFlushFrame);
      pendingSegmentsFlushFrame = null;
    }
  };
  let firstTokenObservedAt: number | null = null;
  const deliveredAttachThinkingChunkKeys = new Set<string>();
  let pausedForPermission = false;
  let pausedForQuestion = false;
  let latestUpstreamRoute: UpstreamRouteDescriptor | null =
    recoveredStreamSnapshot?.upstreamRoute ?? null;
  let latestRoundUpstreamSummary: UpstreamStreamSummary | null = null;
  let currentRoundStartedAt = requestStartedAt;
  let firstTokenLatencyAttached = false;
  const resolveRoundModelLabel = (summary?: UpstreamStreamSummary | null): string | undefined =>
    summary?.modelId ?? latestUpstreamRoute?.modelId ?? requestModelLabel;
  const resolveRoundProviderId = (summary?: UpstreamStreamSummary | null): string | undefined =>
    summary?.providerId ?? latestUpstreamRoute?.providerId ?? requestProviderId;
  const liveToolCalls = new Map<string, LiveToolCallState>();
  /**
   * 已随某轮提交进 messages 的 `toolCallId`（**同步真相**）。
   *
   * 与 `run-send-message.ts` 的同名 Set 同义：attach / 重连期间重放的历史事件里，
   * 已提交轮次的 `tool_result` 不得在当前 segments 插占位段，否则会多出一条只有
   * 工具卡、服务端并不存在的幽灵消息。
   */
  const committedToolCallIds = new Set<string>();
  let attachStreamTerminalized = false;
  let toolPanelRevealed = false;
  /**
   * 收尾对账的唯一入口（attach 侧）。
   *
   * attach 是**审批续跑唯一的事件通道**（续跑走 `publishSessionRunEvent`，没有 WS/SSE），
   * 所以这里也是「续跑那批工具卡能不能结算」的最后一道机会。旧实现在收尾时只做一次
   * `setTimeout(800)` 快照，错过之后就再没有对账路径（`/recovery` 的周期轮询只在会话
   * running 时跑），卡片永久停在运行中、只能整页刷新 —— 见
   * `tool-settlement-reconciliation.ts` 的成因说明。
   *
   * 三档行为：
   * - 拿得到请求 id → `reconcileToolSettlement`（首档 800ms，与旧行为同值，正常不多发请求）；
   * - 拿不到 → 仍保留那次一次性快照：它同时负责用量 / 子会话 / 右栏刷新，不能因为
   *   「无法对账」就把这次刷新一起省掉；
   * - 归属已换（切走会话 / 视图 epoch 变化）→ 由 `isCurrentSessionRequest` 在每档前挡掉。
   */
  const scheduleAttachSettlementReconcile = () => {
    const requestId = attachStreamClientRequestId;
    if (!requestId) {
      window.setTimeout(() => {
        void loadCurrentSessionSnapshot(sid, {
          expectedSessionViewEpoch: attachSessionViewEpoch,
          messageLimit: INITIAL_TURN_LIMIT,
        }).catch(() => undefined);
      }, 800);
      return;
    }
    void reconcileToolSettlement({
      clientRequestId: requestId,
      isStillCurrent: () =>
        isCurrentSessionRequest(sid, attachSessionViewEpoch) && !streamingRef.current,
      loadSnapshot: (onSnapshot) =>
        loadCurrentSessionSnapshot(sid, {
          expectedSessionViewEpoch: attachSessionViewEpoch,
          messageLimit: INITIAL_TURN_LIMIT,
          onSnapshot,
        }),
    });
  };
  const buildAttachToolCalls = (): AssistantTraceToolCall[] =>
    buildAssistantTraceToolCalls({ resolveAssistantCapabilityKind, toolCalls: liveToolCalls });
  const buildAttachTraceMessage = (
    messageId: string,
    textContent: string,
    finalStatus?: 'completed' | 'error' | 'cancelled' | 'paused',
  ) =>
    buildStreamAssistantTrace({
      accumulatedThinkingBlocks,
      finalStatus,
      messageId,
      modifiedFilesSummary: recoveredModifiedFilesSummary,
      resolveAssistantCapabilityKind,
      textContent,
      toolCalls: liveToolCalls,
    });

  /**
   * 手里的这段正文是否**已经在历史里落库**（同一 base 请求 + 正文完全相同）。
   *
   * 这是「纯重放不提交」的**内容级**判据。它与 `sawReplayedAttachContent` /
   * `sawFreshAttachContent` 回答同一个问题（这段是新的还是网关早就有的），但两者
   * 的证据强度不同：
   *
   * - 过程级（`sawFreshAttachContent`）只能证明「有没有一条 delta 没被抑制」。而抑制
   *   本身是启发式（`suppressReplayedRoundContent`）—— 它误伤时会把**真正的新输出**
   *   全部丢掉，于是过程级判据得出「本次没有新内容」，进而跳过提交 ⇒ **丢内容**。
   * - 内容级直接看历史：库里已经有逐字相同的这一段 ⇒ 提交它只会产生副本；库里没有
   *   ⇒ 不管过程级怎么判，都必须提交。
   *
   * 三条收窄缺一不可：
   * - **同一 base 请求**：不同请求恰好正文相同（模型重复同一句话）时不得判成已落库；
   * - **正文完全相同**（trim 后）：前缀 / 部分重叠都可能说明本轮还在生成，不算已落库；
   * - **base 必须已知**：推不出请求身份时返回 false（保守提交）。
   */
  const isAccumulatedAlreadyPersisted = (): boolean => {
    const history = messagesRef.current ?? [];
    const text = accumulated.trim();
    if (text.length === 0) {
      return hasMatchingPersistedToolCallIds(
        collectCommittedToolCallIds(history),
        new Set([...liveToolCalls.keys(), ...replayedToolCallIds]),
      );
    }
    const base = attachStreamClientRequestId;
    if (!base) return false;
    for (const message of history) {
      if (message.role !== 'assistant') continue;
      if (resolveBaseRequestId(message.clientRequestId) !== base) continue;
      if ((readAssistantTracePayload(message)?.text ?? '').trim() === text) return true;
    }
    return false;
  };

  /**
   * 本次 attach 手里的内容是否**全部来自网关重放 / recovery 快照**，因而无需再提交。
   *
   * 四条同时成立才判定为纯重放，任一条不成立就保守提交（宁可重复，不可丢内容）：
   * - `sawReplayedAttachContent`：确实看到过被抑制的重放增量；
   * - `!sawFreshAttachContent`：本次没有收到未被抑制的新内容；
   * - 无待处理交互：等审批 / 等回答时那一轮必须落成消息，否则气泡一消失正文就丢了；
   * - `isAccumulatedAlreadyPersisted()`：**并且**库里确实已有逐字相同的这一段。
   *
   * 最后一条是安全网：前三条是启发式，单独使用会在「抑制误伤」时静默丢内容；
   * 加上内容级证据后，只有「确认已落库」才跳过。
   */
  const isReplayedOnlyAttachContent = (): boolean =>
    sawReplayedAttachContent &&
    !sawFreshAttachContent &&
    !pausedForPermission &&
    !pausedForQuestion &&
    isAccumulatedAlreadyPersisted();

  // Mirror the main stream handler's round-boundary commit logic so attach
  // (session-recovery) keeps the same per-round assistant-message structure
  // the gateway persists.
  /**
   * 把当前累积轮落成一条历史消息。
   *
   * @returns 提交时使用的轮次号；本轮没有可提交内容时返回 `null`。
   */
  const closeCurrentAttachRoundIntoMessage = (timestamp: number): number | null => {
    // Cancel pending RAF before resetting thinking buffers below.
    cancelThinkingFlush();
    cancelSegmentsFlush();
    /**
     * **纯重放不提交（轮边界出口）。**
     *
     * `onDelta` / `onThinkingDelta` 会把「已提交轮的重放增量」丢掉，但 `accumulated`
     * 的初值是 `recoveredStreamSnapshot.text` —— 收尾时它仍然非空，于是每次 attach
     * 都把网关早就落库的那段再提交一遍。判据见 `isReplayedOnlyAttachContent`。
     */
    if (isReplayedOnlyAttachContent()) {
      return null;
    }
    // base 只算一次：轮次号与提交身份必须来自同一个请求，否则会出现
    // 「轮次号按 A 请求反推、身份按 B 请求写入」的撕裂。
    const commitBaseRequestId = resolveAttachBaseRequestId();
    const commitRoundIndex = resolveCommitRoundIndex(commitBaseRequestId);
    const committed = commitStreamingRound({
      accumulated,
      accumulatedSegments,
      accumulatedThinking,
      accumulatedThinkingBlocks,
      buildTraceMessage: (messageId, textContent) =>
        buildAttachTraceMessage(messageId, textContent, 'completed'),
      clientRequestId: commitBaseRequestId
        ? createRoundAssistantRequestId(commitBaseRequestId, commitRoundIndex)
        : undefined,
      currentAssistantStreamMessageIdRef,
      currentRoundStartedAt,
      firstTokenLatencyAttached,
      firstTokenObservedAt,
      liveToolCalls,
      requestAgentId,
      requestModelLabel: resolveRoundModelLabel(),
      requestProviderId: resolveRoundProviderId(),
      requestStartedAt,
      setMessages,
      setStreamBuffer,
      setStreamThinkingBlocks,
      setStreamThinkingBuffer,
      setStreamingSegments,
      streamRevealNextAllowedAtRef,
      streamRevealTargetCodePointsRef,
      streamRevealTargetRef,
      streamRevealVisibleCodePointCountRef,
      streamRevealVisibleRef,
      timestamp,
    });
    if (!committed) return null;
    committedInThisAttach = true;
    // 记住本次提交身份：重连后的 attach 会沿用它，让收尾命中同身份替换
    // 而不是追加一条（见 `resolveCommitRoundIndex` 的注释）。
    if (commitBaseRequestId) {
      writeRefCurrent(attachCommitCursorRef, {
        base: commitBaseRequestId,
        round: commitRoundIndex,
      });
    }
    // 该轮的工具 id 从此属于「已提交」（必须在 `liveToolCalls.clear()` 之前取）。
    for (const toolCallId of liveToolCalls.keys()) {
      committedToolCallIds.add(toolCallId);
    }
    accumulated = committed.accumulated;
    accumulatedThinking = committed.accumulatedThinking;
    accumulatedThinkingBlocks = committed.accumulatedThinkingBlocks;
    accumulatedSegments = committed.accumulatedSegments;
    reasoningSegmentMeta.clear();
    liveToolCalls.clear();
    firstTokenLatencyAttached = committed.firstTokenLatencyAttached;
    currentRoundStartedAt = committed.currentRoundStartedAt;
    return commitRoundIndex;
  };

  /**
   * 把本轮仍停在 `running` / `streaming` 的工具收口为终态（与主链路同口径）。
   *
   * 网关推进到下一轮 / 本轮正常收尾时，上一轮的工具不可能还在跑；仍停在运行中
   * 只可能是 `tool_result` 丢失。收口后另发一次快照对账补回真实输出。
   */
  const settleLingeringRunningTools = (): boolean => {
    let settled = false;
    for (const [toolCallId, toolCall] of liveToolCalls) {
      if (toolCall.status !== 'streaming') continue;
      if (toolCall.pendingPermissionRequestId !== undefined) continue;
      liveToolCalls.set(toolCallId, {
        ...toolCall,
        status: toolCall.isError === true ? 'error' : 'completed',
        completedAt: toolCall.completedAt ?? Date.now(),
      });
      settled = true;
    }
    const nextSegments = settleRunningToolSegments(accumulatedSegments);
    if (nextSegments !== accumulatedSegments) {
      accumulatedSegments = nextSegments;
      settled = true;
    }
    return settled;
  };

  /**
   * 补回丢失的结果：只读拉一次 recovery 快照并合流消息。
   *
   * 不走 `loadCurrentSessionSnapshot`：它会同步全局恢复态并成为 attach effect 的
   * 依赖，流式期间触发会重跑 attach、冲掉当前实时分段。
   */
  const backfillMissedToolResults = () => {
    if (!token) return;
    void createSessionsClient(gatewayUrl)
      .getRecovery(token, sid, { messageLimit: INITIAL_TURN_LIMIT })
      .then((recovery) => {
        if (!isCurrentSessionRequest(sid, attachSessionViewEpoch)) return;
        const prepared = prepareSessionRecoveryState(recovery);
        setMessages((previous) =>
          reconcileSnapshotChatMessages(previous, prepared.normalizedMessages),
        );
      })
      .catch(() => undefined);
  };

  /** attach 链路上与主链路等价的网关驱动轮次边界（见 `closeRoundIfGatewayAdvanced`）。 */
  const closeRoundIfGatewayAdvanced = (options?: { gatewayOnly?: boolean }) => {
    const gatewayAdvanced = hasGatewayAdvancedRound({
      currentRoundIndex,
      lastCompletedRound: lastCompletedRoundIndex,
    });
    const boundary = options?.gatewayOnly
      ? gatewayAdvanced
      : shouldStartNewRound({
          currentRoundIndex,
          lastCompletedRound: lastCompletedRoundIndex,
          toolCalls: liveToolCalls.values(),
        });
    if (!boundary) {
      return;
    }
    const settledLingeringTools = gatewayAdvanced ? settleLingeringRunningTools() : false;
    const boundaryAt = Date.now();
    // 必须用**实际提交**的轮次号推进，而不是推进 `currentRoundIndex`：
    // `closeCurrentAttachRoundIntoMessage` 内部走 `resolveCommitRoundIndex()`
    // 从已落库消息反推（恢复快照的 `usage.round` 可能是若干轮之前的旧值），
    // 提交号可能大于 `currentRoundIndex`。按后者推进会让下一轮取到历史里
    // **已存在**的号，那条消息随即在去重时被当成同一回合顶掉。
    const committedRoundIndex = closeCurrentAttachRoundIntoMessage(boundaryAt);
    if (settledLingeringTools) {
      backfillMissedToolResults();
    }
    setActiveStreamRoundStartedAt(boundaryAt);
    currentRoundIndex = resolveNextRoundIndex({
      currentRoundIndex: committedRoundIndex ?? currentRoundIndex,
      lastCompletedRound: lastCompletedRoundIndex,
    });
  };

  const getActiveSessionId = () => activeSessionRef.current;

  /**
   * 记录「这条流刚刚有活动」，用于把等待类计数清零。
   *
   * 只要收到任何真实输出（run event / 文本 / 思考 / 工具调用），就证明连接是通的：
   * 「静默关闭」与「游标停滞」的计数必须清零，否则一次长时间工具执行会把退避永久
   * 顶在封顶值上，之后每次等待都要等满封顶才接上输出。
   *
   * 必须挂在**所有**产出型回调上（不只 `onEvent`）：纯文本与纯思考回复走的是
   * `onDelta` / `onThinkingDelta`，它们不产生 run event——只清 `onEvent` 会让退避
   * 比预期更快爬到封顶。
   */
  const noteAttachActivity = () => {
    attachProgressRef.current.silentCloses = 0;
    attachProgressRef.current.stalledReconnects = 0;
  };

  const handleAttachReconnect = (reason?: AttachStreamCloseReason, technicalDetail?: string) =>
    runAttachReconnect(
      {
        sid,
        attachSessionViewEpoch,
        attachStateInitialized,
        accumulated,
        accumulatedSegments,
        accumulatedThinkingBlocks,
        accumulatedUsage,
        requestStartedAt,
        recoveredModifiedFilesSummary,
        buildAttachToolCalls,
        getActiveSessionId,
        attachAttemptWindowRef,
        attachAttemptedSessionRef,
        attachProgressRef,
        cancelAttachRetry,
        client,
        currentAssistantStreamMessageIdRef,
        gatewayUrl,
        isCurrentSessionRequest,
        loadCurrentSessionSnapshot,
        pendingStreamRevealFrameRef,
        requestSessionListRefresh,
        scheduleAttachRetry,
        setActiveStreamFirstTokenLatencyMs,
        setRecoveredStreamSnapshot,
        setSessionStateStatus,
        setStoppingStream,
        setStreamBuffer,
        setStreamError,
        setStreaming,
        setStreamingSegments,
        setStreamThinkingBlocks,
        setStreamThinkingBuffer,
        stoppingStreamRef,
        streamRevealNextAllowedAtRef,
        streamRevealTargetCodePointsRef,
        streamRevealTargetRef,
        streamRevealVisibleCodePointCountRef,
        streamRevealVisibleRef,
        streamingRef,
        token,
        visibleLatestUpstreamSummary,
        setActiveStreamStartedAt,
      },
      reason,
      technicalDetail,
    );

  const attachReconnectWiring = createAttachStreamReconnectWiring({
    attachSessionViewEpoch,
    handleAttachReconnect,
    isCurrentSessionRequest,
    requestSessionListRefresh,
    sessionId: sid,
  });

  const ensureAttachStateInitialized = () => {
    if (attachStateInitialized) {
      return;
    }
    attachStateInitialized = true;
    /**
     * **必须预填「已提交」集合**：attach 会重放 `session_run_events` 里的历史事件，
     * 已落库轮次的 `tool_result` 会被**再发一次**。若从空集开始，这些重放的结果
     * 在当前 segments（已被 recovery 快照重置）里匹配不到，就会插一个占位段并
     * 提交成一条服务端并不存在的消息 —— 位置落在终轮总结之后，刷新即消失。
     *
     * 放在这里（而不是 effect 顶层）是因为本 effect 会被 token delta 高频重跑，
     * 顶层预填会把 messages 的 parts 反复遍历一遍。
     */
    // `RefObject<ChatMessage[]>` 的 `current` 允许为 null（组件初始化 / 未加载完成），
    // 必须兜住：否则 attach 第一个事件就会在这里抛 TypeError。
    for (const toolCallId of collectCommittedToolCallIds(messagesRef.current ?? [])) {
      committedToolCallIds.add(toolCallId);
    }
    currentAssistantStreamMessageIdRef.current =
      recoveredStreamSnapshot?.messageId ?? makeOrderedMessageId();
    for (const [index, recoveredToolCall] of (recoveredStreamSnapshot?.toolCalls ?? []).entries()) {
      const recoveredToolCallId =
        recoveredToolCall.toolCallId ??
        `${currentAssistantStreamMessageIdRef.current ?? 'recovered-stream'}:tool:${index}`;

      let recoveredInputText = '';
      try {
        recoveredInputText = JSON.stringify(recoveredToolCall.input);
      } catch (error) {
        logger.warn('failed to serialize recovered tool input', error);
      }

      liveToolCalls.set(recoveredToolCallId, {
        createdAt: requestStartedAt,
        ...(recoveredToolCall.durationMs !== undefined
          ? { completedAt: requestStartedAt + recoveredToolCall.durationMs }
          : {}),
        inputText: recoveredInputText,
        output: recoveredToolCall.output,
        isError: recoveredToolCall.isError,
        pendingPermissionRequestId: recoveredToolCall.pendingPermissionRequestId,
        resumedAfterApproval: recoveredToolCall.resumedAfterApproval,
        toolCallId: recoveredToolCallId,
        status:
          recoveredToolCall.status === 'paused'
            ? 'paused'
            : recoveredToolCall.status === 'completed'
              ? 'completed'
              : recoveredToolCall.status === 'failed'
                ? 'error'
                : 'streaming',
        toolName: recoveredToolCall.toolName,
      });
    }
    // Recovery already replays runEvents into wire-ordered parts. Reuse
    // those parts directly so tools remain between the text/reasoning
    // segments that surrounded them before a refresh or session switch.
    //
    const seededSegments = (recoveredStreamSnapshot?.parts ?? []).map((part) => {
      if (part.type === 'reasoning') {
        const recoveredBlock = initialThinkingBlocks.find(
          (block) => block.text === part.text && block.startedAt === part.startedAt,
        );
        reasoningSegmentMeta.set(part.id, {
          blockKey: recoveredBlock?.key ?? `recovered:${part.id}`,
        });
      }
      if (part.type === 'tool') {
        return {
          ...part,
          kind: resolveAssistantCapabilityKind(part.toolName) as
            'agent' | 'mcp' | 'skill' | 'tool' | undefined,
        };
      }
      return part;
    });
    accumulatedSegments = seededSegments;
    stoppingStreamRef.current = false;
    streamingRef.current = true;
    setStreaming(true);
    setStoppingStream(false);
    setSessionStateStatus('running');
    setReportedStreamUsage(initialUsage);
    setActiveStreamStartedAt(requestStartedAt);
    // 恢复快照代表的就是当前这一轮的已完成片段，因此本轮起点沿用它。
    setActiveStreamRoundStartedAt(requestStartedAt);
    setActiveStreamFirstTokenLatencyMs(null);
    setStreamBuffer(initialText);
    setStreamThinkingBuffer(initialThinking);
    setStreamThinkingBlocks(initialThinkingBlocks);
    setStreamingSegments(seededSegments);
    setRecoveredStreamSnapshot(null);
    streamRevealTargetRef.current = initialText;
    streamRevealVisibleRef.current = initialText;
    streamRevealTargetCodePointsRef.current = requestTextCodePoints;
    streamRevealVisibleCodePointCountRef.current = requestTextCodePoints.length;
    streamRevealNextAllowedAtRef.current = 0;
  };

  void client
    .attachToActiveStream(
      sid,
      {
        onEvent: (event) => {
          if (!isCurrentSessionRequest(sid, attachSessionViewEpoch)) {
            return;
          }
          noteAttachActivity();
          ensureAttachStateInitialized();

          if (event.type === 'user_message') {
            // 与 `run-send-message.ts` 同一口径：attach 期间网关也可能插入 steering
            // 消息（回合仍在跑，只是本端重连上来了）。不处理就既不渲染气泡、
            // 也不摘本地队列条目。
            applyStreamUserMessage({ event, sessionId: sid, setMessages });
            return;
          }

          if (event.type === 'upstream_route') {
            latestUpstreamRoute = {
              modelId: event.modelId,
              ...(event.providerId ? { providerId: event.providerId } : {}),
            };
          }

          if ((event.type === 'done' || event.type === 'error') && event.upstreamSummary) {
            latestRoundUpstreamSummary = event.upstreamSummary;
            const nextRouteModelId = event.upstreamSummary.modelId ?? latestUpstreamRoute?.modelId;
            const nextRouteProviderId =
              event.upstreamSummary.providerId ?? latestUpstreamRoute?.providerId;
            if (nextRouteModelId) {
              latestUpstreamRoute = {
                modelId: nextRouteModelId,
                ...(nextRouteProviderId ? { providerId: nextRouteProviderId } : {}),
              };
            }
            setLatestUpstreamSummary(event.upstreamSummary);
          }

          if (event.type === 'tool_call_delta') {
            // Mirror the main stream handler: capture first-token latency on
            // the first tool_call_delta when no text has arrived yet, so
            // attach replays of reasoning-heavy rounds also show "首 token X"
            // instead of "首 token --".
            if (firstTokenObservedAt === null) {
              firstTokenObservedAt = event.occurredAt ?? Date.now();
              setActiveStreamFirstTokenLatencyMs(firstTokenObservedAt - requestStartedAt);
            }
            if (committedToolCallIds.has(event.toolCallId)) {
              sawReplayedAttachContent = true;
              replayedToolCallIds.add(event.toolCallId);
              return;
            }
            // 与主链路一致：新一轮可能以裸工具调用开头，只用网关轮次信号切轮。
            closeRoundIfGatewayAdvanced({ gatewayOnly: true });
            const previous = liveToolCalls.get(event.toolCallId);
            const nextInputText = `${previous?.inputText ?? ''}${event.inputDelta}`;
            liveToolCalls.set(event.toolCallId, {
              createdAt: previous?.createdAt ?? event.occurredAt ?? Date.now(),
              inputText: nextInputText,
              output: previous?.output,
              isError: previous?.isError,
              resumedAfterApproval: previous?.resumedAfterApproval,
              toolCallId: event.toolCallId,
              status: 'streaming',
              toolName: event.toolName,
            });
            // Mirror into the attach segment list so re-rendered messages
            // preserve the gateway's wire ordering. First delta opens a new
            // tool segment at the current end; later deltas update its input.
            accumulatedSegments = upsertStreamingToolSegment(accumulatedSegments, {
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              input: parseToolCallInputText(nextInputText),
              status: 'running',
              kind: resolveAssistantCapabilityKind(event.toolName) as
                'agent' | 'mcp' | 'skill' | 'tool' | undefined,
            });
            scheduleSegmentsFlush();
          }

          if (event.type === 'tool_progress') {
            applyStreamToolProgress({ event, liveToolCalls });
            // 断线重连 / 附着到活跃流时同样要把实时进度镜像到渲染分段，
            // 否则重连后只会看到“运行中”而没有输出。
            accumulatedSegments = applyToolProgressToStreamingSegment(accumulatedSegments, event);
            scheduleSegmentsFlush();
          }

          if (event.type === 'tool_result') {
            const hasPendingPermission = hasActivePendingPermissionRequest(event);
            const { accumulatedSegments: nextSegments, rawPendingPermissionRequestId } =
              applyStreamToolResult({
                accumulatedSegments,
                committedToolCallIds,
                event,
                hasPendingPermission,
                liveToolCalls,
              });
            accumulatedSegments = nextSegments;
            scheduleSegmentsFlush();
            setMessages((previousMessages) => {
              const nextMessages = applyToolResultToLocalAssistantMessages(previousMessages, event);
              return typeof rawPendingPermissionRequestId === 'string' &&
                rawPendingPermissionRequestId.length > 0 &&
                !hasPendingPermission
                ? dismissPermissionEventMessage(nextMessages, rawPendingPermissionRequestId)
                : nextMessages;
            });
            if (
              typeof rawPendingPermissionRequestId === 'string' &&
              rawPendingPermissionRequestId.length > 0 &&
              !hasPendingPermission
            ) {
              setPendingPermissions((previousPermissions) =>
                previousPermissions.filter(
                  (permission) => permission.requestId !== rawPendingPermissionRequestId,
                ),
              );
            }
          }

          if (event.type === 'usage') {
            // 与主链路一致：记录网关回报的已完成轮次，边界在下一轮内容到达时应用。
            lastCompletedRoundIndex = Math.max(lastCompletedRoundIndex ?? 0, event.round);
            // 重放已追上落库进度：解除抑制，之后的内容才是真正的新轮次。
            // 判据用 `>=`（而不是 `>`）：重放到「已提交轮」这一拍时，该轮内容已经
            // 全部补发完毕，后续增量必然属于下一轮。
            if (
              suppressReplayedRoundContent &&
              persistedTrailingRoundIndex !== null &&
              event.round >= persistedTrailingRoundIndex
            ) {
              suppressReplayedRoundContent = false;
            }
            // `accumulatedUsage` 是恢复快照的重建材料（语义偏历史），刻意不带到达时刻；
            // 下面这份是本端 UI 状态，必须带——否则 attach 期间的上下文仪表会一直
            // 冻结在上一轮（`resolveContextInflightTokens` 拿不到时刻就返回 0）。
            accumulatedUsage = mergeChatBackendUsageSnapshot(accumulatedUsage, event);
            // 时刻在 updater 外部取：updater 由 React 在渲染阶段执行，可能被推迟，
            // 拿它当「到达时刻」会把 `receivedAt` 推后，跨过下一个轮边界后连后一轮
            // 的增量也会被判成「已上报」。
            const receivedAt = Date.now();
            setReportedStreamUsage((previous) =>
              mergeChatBackendUsageSnapshot(previous, event, receivedAt),
            );
          }

          if (
            event.type === 'terminal_started' ||
            event.type === 'terminal_output' ||
            event.type === 'terminal_exited'
          ) {
            sessionTerminals.applyRunEvent(event);

            // Auto-detect dev-server URLs from terminal output (attach path)
            if (
              (event.type === 'terminal_output' || event.type === 'terminal_started') &&
              !devServerDetectedTerminalIdsRef.current.has(
                (event as { terminalId: string }).terminalId,
              )
            ) {
              const terminalEvent =
                event.type === 'terminal_output'
                  ? {
                      type: 'terminal_output' as const,
                      outputTail: (event as { outputTail: string }).outputTail,
                      terminalId: (event as { terminalId: string }).terminalId,
                    }
                  : {
                      type: 'terminal_started' as const,
                      command: (event as { command: string }).command,
                      terminalId: (event as { terminalId: string }).terminalId,
                    };
              const detected = detectTerminalDevServer({
                detectedTerminalIds: devServerDetectedTerminalIdsRef.current,
                event: terminalEvent,
              });
              if (detected.shouldMarkTerminalHandled) {
                devServerDetectedTerminalIdsRef.current.add(terminalEvent.terminalId);
              }
              if (detected.detectedUrl) {
                openBrowserPreview(detected.detectedUrl, 'currentTab');
              }
            }
          }

          if (event.type === 'session_child') {
            setChildSessions((previous) => applySessionChildRuntimeEvent(previous, event));
          }

          if (event.type === 'task_update') {
            setSessionTasks((previous) => applyTaskUpdateRuntimeEvent(previous, event));
          }

          if (
            event.type === 'permission_asked' ||
            event.type === 'permission_replied' ||
            event.type === 'question_asked' ||
            event.type === 'question_replied'
          ) {
            const handledPendingInteraction = handlePendingInteractionEvent({
              event,
              gatewayUrl,
              isAutoAcceptEnabled,
              onPermissionAsked: (permissionEvent) => {
                setSessionStateStatus('paused');
                setMessages((previous) => upsertPermissionEventMessage(previous, permissionEvent));
                setPendingPermissions((previous) => {
                  return dedupePendingPermissionRequests([
                    createPendingPermissionRequestSnapshot(permissionEvent, sid),
                    ...previous,
                  ]);
                });
              },
              onPermissionAskedAutoReplyFallback: (permissionEvent) => {
                setSessionStateStatus('paused');
                setMessages((previous) => upsertPermissionEventMessage(previous, permissionEvent));
              },
              onPermissionReplied: (permissionEvent) => {
                if (permissionEvent.decision !== 'reject') {
                  setSessionStateStatus('running');
                }
                setMessages((previous) =>
                  dismissPermissionEventMessage(
                    applyPermissionDecisionToLocalAssistantMessages(
                      previous,
                      permissionEvent.requestId,
                      permissionEvent.decision,
                      permissionEvent.feedback,
                    ),
                    permissionEvent.requestId,
                  ),
                );
                setPendingPermissions((previous) =>
                  previous.filter(
                    (permission) => permission.requestId !== permissionEvent.requestId,
                  ),
                );
                setRightPanelState((previous) =>
                  clearResolvedPendingPermissionToolCalls(
                    previous,
                    permissionEvent.requestId,
                    permissionEvent.decision,
                  ),
                );
              },
              onQuestionAsked: (questionEvent) => {
                // 不能调 `resetStreamState()`：它会清空正在输出的内容、并把
                // `recoveryActiveStream` / 助手消息 id 一并抹掉——回答后重启的输出
                // 因此接不回来（表现为「提问一出现就断流」），同一轮还会被拆成两条消息。
                //
                // 但**必须把这一轮落成历史消息**：暂停后网关不再续写这一轮（续跑是
                // 下一轮），而 `recoverActiveAssistantStream` 在 `paused &&
                // !hasActiveStream` 时返回 null——气泡一旦消失，正文与工具卡就整段
                // 没了，只能等下一拍快照带回来（用户看到的就是「提交回答后正文消失，
                // 几秒后才恢复」）。
                const committedQuestionRound = closeCurrentAttachRoundIntoMessage(Date.now());
                if (committedQuestionRound !== null) {
                  currentRoundIndex = resolveNextRoundIndex({
                    currentRoundIndex: committedQuestionRound,
                    lastCompletedRound: lastCompletedRoundIndex,
                  });
                }
                setSessionStateStatus('paused');
                void loadPendingQuestionForSession(sid, questionEvent.requestId);
              },
              onQuestionReplied: (questionEvent) => {
                setSessionStateStatus(questionEvent.status === 'answered' ? 'running' : 'idle');
                setPendingQuestions((previous) =>
                  previous.filter((q) => q.requestId !== questionEvent.requestId),
                );
              },
              pausedForPermission,
              pausedForQuestion,
              refreshCurrentSession: () => requestCurrentSessionRefresh(sid),
              requestSessionListRefresh,
              replyPermissionRequest,
              sessionId: sid,
              token,
            });
            pausedForPermission = handledPendingInteraction.pausedForPermission;
            pausedForQuestion = handledPendingInteraction.pausedForQuestion;
          }

          setRightPanelState((prev) => {
            if (
              event.type === 'tool_call_delta' ||
              event.type === 'tool_search' ||
              event.type === 'done' ||
              event.type === 'error'
            ) {
              return applyChatRightPanelChunk(prev, event);
            }
            return applyChatRightPanelEvent(prev, event);
          });

          if (!isFollowingRef.current) {
            setHasPendingFollowContent((previous) => previous || true);
          }

          if (
            shouldShowRunEventInTranscript(event) &&
            event.type !== 'audit_ref' &&
            event.type !== 'permission_replied' &&
            event.type !== 'question_replied'
          ) {
            appendAssistantEventMessages([event]);
          }
        },
        onDelta: (delta, deltaMeta) => {
          if (!isCurrentSessionRequest(sid, attachSessionViewEpoch) || stoppingStreamRef.current) {
            return;
          }
          noteAttachActivity();
          // 重放已提交轮的内容：不累积（判据见 `isReplayedCommittedRound`）。
          // 放在 ensureAttachStateInitialized 之前，避免为一段不会渲染的内容建流式状态。
          const replayedDelta = isReplayedCommittedRound(deltaMeta?.round);
          if (replayedDelta) {
            sawReplayedAttachContent = true;
            return;
          }
          sawFreshAttachContent = true;
          ensureAttachStateInitialized();
          if (firstTokenObservedAt === null) {
            firstTokenObservedAt = Date.now();
            setActiveStreamFirstTokenLatencyMs(firstTokenObservedAt - requestStartedAt);
          }
          // Mirror the main stream handler: the next round's content closes the
          // round the gateway already finished.
          closeRoundIfGatewayAdvanced();
          accumulated += delta;
          // Mirror into the ordered attach segment list so live re-attach
          // renders preserve wire-arrival order. Coalesces consecutive text
          // deltas with the trailing text segment when no other segment was
          // recorded between them.
          const messageId = currentAssistantStreamMessageIdRef.current ?? makeOrderedMessageId();
          accumulatedSegments = appendStreamingTextDelta(accumulatedSegments, delta, messageId);
          scheduleSegmentsFlush();
          streamRevealTargetRef.current = accumulated;
          streamRevealTargetCodePointsRef.current.push(...Array.from(delta));
          const shouldRevealStructuredContentImmediately =
            isImmediatelyRenderableStructuredContent(accumulated);
          if (prefersReducedMotion || shouldRevealStructuredContentImmediately) {
            streamRevealVisibleRef.current = accumulated;
            streamRevealVisibleCodePointCountRef.current =
              streamRevealTargetCodePointsRef.current.length;
            streamRevealNextAllowedAtRef.current = 0;
            setStreamBuffer(accumulated);
          } else {
            scheduleStreamReveal({ prefersReducedMotion });
          }
          if (!isFollowingRef.current) {
            setHasPendingFollowContent((previous) => previous || true);
          }
        },
        onThinkingDelta: (chunk) => {
          if (!isCurrentSessionRequest(sid, attachSessionViewEpoch) || stoppingStreamRef.current) {
            return;
          }
          noteAttachActivity();
          // 重放已提交轮的思考内容：与 `onDelta` 同口径丢弃（判据见 `isReplayedCommittedRound`）。
          if (isReplayedCommittedRound(chunk.round)) {
            sawReplayedAttachContent = true;
            return;
          }
          sawFreshAttachContent = true;
          ensureAttachStateInitialized();
          // Mirror the main stream handler: reasoning chunks are real model
          // output, so capturing first-token latency here keeps the assistant
          // footer showing "首 token X" on attach replays of reasoning-heavy
          // rounds instead of "首 token --".
          if (firstTokenObservedAt === null) {
            firstTokenObservedAt = Date.now();
            setActiveStreamFirstTokenLatencyMs(firstTokenObservedAt - requestStartedAt);
          }
          const thinkingChunkKey = buildStreamingThinkingChunkDeliveryKey(chunk);
          if (deliveredAttachThinkingChunkKeys.has(thinkingChunkKey)) return;
          deliveredAttachThinkingChunkKeys.add(thinkingChunkKey);
          closeRoundIfGatewayAdvanced();
          accumulatedThinkingBlocks = appendStreamingThinkingChunk(
            accumulatedThinkingBlocks,
            chunk,
            {
              forceNewBlock:
                accumulatedSegments[accumulatedSegments.length - 1]?.type !== 'reasoning',
            },
          );
          accumulatedThinking = joinStreamingThinkingTexts(accumulatedThinkingBlocks);
          const messageId = currentAssistantStreamMessageIdRef.current ?? makeOrderedMessageId();
          accumulatedSegments = appendStreamingThinkingDelta(
            accumulatedSegments,
            reasoningSegmentMeta,
            chunk,
            messageId,
          );
          scheduleSegmentsFlush();
          // RAF-batched: see comment in main stream handler.
          scheduleThinkingFlush();
        },
        onThinkingEnd: (chunk) => {
          if (!isCurrentSessionRequest(sid, attachSessionViewEpoch) || stoppingStreamRef.current) {
            return;
          }
          ensureAttachStateInitialized();
          accumulatedThinkingBlocks = markStreamingThinkingChunkEnded(
            accumulatedThinkingBlocks,
            chunk,
          );
          accumulatedSegments = markStreamingReasoningSegmentEnded(
            accumulatedSegments,
            reasoningSegmentMeta,
            chunk,
          );
          scheduleSegmentsFlush();
          scheduleThinkingFlush();
        },
        onToolCall: (chunk) => {
          if (!isCurrentSessionRequest(sid, attachSessionViewEpoch)) {
            return;
          }
          noteAttachActivity();
          ensureAttachStateInitialized();
          if (!toolPanelRevealed) {
            toolPanelRevealed = true;
            if (!rightOpenRef.current) setRightTab('tools');
          }
        },
        onDone: (stopReason, streamAgentId, cancellation, upstreamSummary) => {
          if (attachStreamTerminalized) {
            return;
          }
          attachStreamTerminalized = true;
          if (!isCurrentSessionRequest(sid, attachSessionViewEpoch)) {
            requestSessionListRefresh();
            return;
          }
          // `onQuestionAsked` 已把这一轮落成历史消息（并推进了轮次号），这里再走一遍
          // 提交只会用**新铸的消息 id** 再落一条同内容的副本。Bail out。
          // （注意：不能改成 `resetStreamState()` —— 它会抹掉 `recoveredStreamSnapshot`
          // 与助手消息 id，回答后重启的输出就接不回来了。）
          if (pausedForQuestion) {
            streamingRef.current = false;
            setStreaming(false);
            requestSessionListRefresh();
            // 这一轮已由 `onQuestionAsked` 落库，但**同一回合里排在提问之前的工具**
            // 可能还没结算（提问是轮次边界，工具结果不必都回来了）。只刷列表不拉
            // 快照，那些卡就永久停在运行中 —— 而这条早退是唯一不给对账机会的出口。
            scheduleAttachSettlementReconcile();
            return;
          }
          const resolvedUpstreamSummary = upstreamSummary ?? latestRoundUpstreamSummary;
          if (resolvedUpstreamSummary) {
            latestRoundUpstreamSummary = resolvedUpstreamSummary;
            setLatestUpstreamSummary(resolvedUpstreamSummary);
          }
          ensureAttachStateInitialized();
          const finishedAt = Date.now();
          const resolvedStopReason = stopReason ?? 'end_turn';
          const wasCancelled = String(resolvedStopReason) === 'cancelled';
          const isPausedForPermission = resolvedStopReason === 'tool_permission';
          const finalAccumulatedText = wasCancelled ? streamRevealVisibleRef.current : accumulated;
          const traceFinalStatus = wasCancelled
            ? 'cancelled'
            : resolvedStopReason === 'error'
              ? 'error'
              : isPausedForPermission
                ? 'paused'
                : 'completed';
          const resolvedMessageModel = resolveRoundModelLabel(resolvedUpstreamSummary);
          const resolvedMessageProviderId = resolveRoundProviderId(resolvedUpstreamSummary);
          // 与 chat 主链路（`run-send-message.ts` 的 onDone）同口径：判空只能看**本轮**。
          // 请求级 `toolCallIds` 只要本次请求跑过任何工具就恒为真，最后一轮内容已提交、
          // 缓冲已清空时它仍为真，于是 `finalizeStreamMessage`（本身无判空）会用空内容
          // append 一条零高度空壳消息，占住「最新消息」位置。
          const hasRenderableAssistantReply = hasRenderableRoundContent({
            accumulatedSegments: accumulatedSegments.length,
            accumulatedText: finalAccumulatedText,
            accumulatedThinking,
            liveToolCallCount: liveToolCalls.size,
          });
          const messageStatus: 'completed' | 'error' | 'cancelled' = wasCancelled
            ? 'cancelled'
            : resolvedStopReason === 'error'
              ? 'error'
              : 'completed';
          if (
            messageStatus === 'completed' &&
            !isPausedForPermission &&
            settleLingeringRunningTools()
          ) {
            backfillMissedToolResults();
          }
          /**
           * **纯重放不提交（收尾出口）。**
           *
           * `closeCurrentAttachRoundIntoMessage`（轮边界出口）已有同一条守卫，但
           * `onDone` **不走那里** —— 它直接 `finalizeStreamMessage`。于是「本次
           * attach 只是重放了网关早已落库的内容」这个事实在收尾出口完全没被利用：
           * `accumulated` 的初值是 recovery 快照正文，收尾时它仍然非空，
           * `finalizeStreamMessage` 就再落一条副本。多次 attach（切会话回来、
           * 断线重连、审批续跑）会逐次累积 —— 现场就是「一次交互后整段历史重复，
           * 刷新才恢复」（刷新不再有本地副本，网关的 orderedParts 是完整的）。
           *
           * 两条额外排除（与轮边界出口同口径，都是「宁可重复，不可丢内容」）：
           * - `wasCancelled`：「已停止」是必须留痕的终态，不适用「内容已落库」；
           * - `isPausedForPermission`：`stopReason === 'tool_permission'` 时这一轮
           *   必须落成消息，否则气泡一消失、正文与工具卡整段丢失。注意它**不能**
           *   只靠闭包变量 `pausedForPermission` —— attach 接上时流可能已经处于暂停，
           *   `onDone` 直接带 `tool_permission` 而没先发过 permission 事件。
           */
          const skipFinalizeForReplayedOnly =
            !wasCancelled && !isPausedForPermission && isReplayedOnlyAttachContent();
          if ((hasRenderableAssistantReply || !wasCancelled) && !skipFinalizeForReplayedOnly) {
            const attachMsgId =
              currentAssistantStreamMessageIdRef.current ?? makeOrderedMessageId();
            const finalized = finalizeStreamMessage({
              accumulatedSegments,
              accumulatedThinking,
              agentId: streamAgentId || requestAgentId,
              buildTraceMessage: (messageId, textContent) =>
                buildAttachTraceMessage(messageId, textContent, traceFinalStatus),
              clientRequestId: attachStreamClientRequestId ?? undefined,
              contentText: finalAccumulatedText,
              createdAt: finishedAt,
              currentRoundStartedAt,
              firstTokenLatencyAttached,
              firstTokenObservedAt,
              messageId: attachMsgId,
              model: resolvedMessageModel,
              providerId: resolvedMessageProviderId,
              requestStartedAt,
              setMessages,
              status: messageStatus,
              stopReason: resolvedStopReason,
              toolCallIds: new Set(liveToolCalls.keys()),
              traceFinalStatus,
            });
            firstTokenLatencyAttached = finalized.firstTokenLatencyAttached;
          } else if (wasCancelled) {
            const attachMsgId =
              currentAssistantStreamMessageIdRef.current ?? makeOrderedMessageId();
            const finalized = finalizeStreamMessage({
              accumulatedSegments,
              accumulatedThinking,
              agentId: streamAgentId || requestAgentId,
              buildTraceMessage: (messageId, textContent) =>
                buildAttachTraceMessage(messageId, textContent, traceFinalStatus),
              clientRequestId: attachStreamClientRequestId ?? undefined,
              contentText: '已停止',
              createdAt: finishedAt,
              currentRoundStartedAt,
              firstTokenLatencyAttached,
              firstTokenObservedAt,
              messageId: attachMsgId,
              model: resolvedMessageModel,
              providerId: resolvedMessageProviderId,
              requestStartedAt,
              setMessages,
              status: 'cancelled',
              stopReason: resolvedStopReason,
              toolCallIds: new Set(liveToolCalls.keys()),
              traceFinalStatus,
            });
            firstTokenLatencyAttached = finalized.firstTokenLatencyAttached;
          }
          // attach 也可能收到暂停前旧流迟到的 done：若回复操作已把状态乐观置为
          // running，不能让这个终态事件把后台续跑重新降级为 paused/idle。
          setSessionStateStatus((currentStatus) => {
            return resolveStreamTerminalStatus({
              currentStatus,
              pausedForPermission,
              pausedForQuestion,
            });
          });
          resetStreamState();
          // 收尾对账（首档 800ms，与旧的一次性快照同值）。本轮仍有未结算的工具卡时
          // 会继续按退避重试，而不是只赌这一次 —— 审批续跑那批工具结果只走这条通道。
          scheduleAttachSettlementReconcile();
          requestSessionListRefresh();
        },
        onError: (code, message, technicalDetail) => {
          if (attachReconnectWiring.handleAttachDisconnectError(code) === 'handled') {
            return;
          }
          ensureAttachStateInitialized();
          if (pausedForPermission || pausedForQuestion) {
            requestSessionListRefresh();
            return;
          }
          const finishedAt = Date.now();
          const resolvedMessage = formatGatewayStreamErrorMessage(code, message, technicalDetail);
          const errorContent = `[错误: ${code}] ${resolvedMessage}`;
          logger.error('attach stream error', `${code}: ${resolvedMessage}`);
          reportClientSideStreamError(code, resolvedMessage, technicalDetail);
          const attachErrorMsgId =
            currentAssistantStreamMessageIdRef.current ?? makeOrderedMessageId();
          const resolvedMessageModel = resolveRoundModelLabel(latestRoundUpstreamSummary);
          const resolvedMessageProviderId = resolveRoundProviderId(latestRoundUpstreamSummary);
          const finalized = finalizeStreamMessage({
            accumulatedSegments: [],
            accumulatedThinking,
            agentId: requestAgentId,
            buildTraceMessage: (messageId, textContent) =>
              buildAttachTraceMessage(messageId, textContent, 'error'),
            clientRequestId: attachStreamClientRequestId ?? undefined,
            contentText: errorContent,
            createdAt: finishedAt,
            currentRoundStartedAt,
            firstTokenLatencyAttached,
            firstTokenObservedAt,
            messageId: attachErrorMsgId,
            model: resolvedMessageModel,
            providerId: resolvedMessageProviderId,
            requestStartedAt,
            setMessages,
            status: 'error',
            stopReason: 'error',
            toolCallIds: new Set(liveToolCalls.keys()),
          });
          firstTokenLatencyAttached = finalized.firstTokenLatencyAttached;
          setSessionStateStatus('idle');
          resetStreamState();
          setStreamError(resolvedMessage);
          // 错误后的快照恢复可以更快，因为不需要等待服务器持久化。
          window.setTimeout(() => {
            void loadCurrentSessionSnapshot(sid, {
              expectedSessionViewEpoch: attachSessionViewEpoch,
              messageLimit: INITIAL_TURN_LIMIT,
            }).catch(() => undefined);
          }, 500);
          requestSessionListRefresh();
        },
        onReconnectRequired: (reason, technicalDetail) => {
          attachReconnectWiring.handleReconnectRequired(reason, technicalDetail);
        },
      },
      // 本地恢复快照覆盖到的 seq：attach 据此补齐「接入前产生的内容」。
      //
      // 本端没有该流的 sessionStorage 快照（另一端起轮 / 新标签页刚打开）时，游标只能
      // 来自这里；两者都没有才会退回 0 整轮重放。绝不能退回「网关最新 seq」—— 那正是
      // 「另一端从回复中段开始显示」的成因。
      recoveredStreamSnapshot?.lastSeq ?? null,
    )
    .then((attachResult) => {
      if (!isCurrentSessionRequest(sid, attachSessionViewEpoch)) {
        return;
      }
      switch (attachResult.status) {
        case 'attached': {
          attachStreamClientRequestId = client.getActiveStreamClientRequestId();
          // 记录连接建立时刻：只有它稳定存活满 `STABLE_ATTACH_WINDOW_MS`，下一次
          // 中断才被当作偶发、把重连退避重置回起步值。`cancelAttachRetry()` 依旧
          // 要调（取消待触发的重试），但它内部会清空退避基数，所以真正的退避由
          // `attachProgressRef.disconnects` 独立承担。
          attachProgressRef.current.attachedAt = Date.now();
          cancelAttachRetry();
          // 接上不等于上一轮失败已解决：同样只清瞬时传输噪声。
          setStreamError(preserveDurableStreamError);
          return;
        }

        case 'no_active_stream': {
          // 网关此刻没有活跃流，但会话状态仍为 running：典型场景是权限批准后的
          // 续跑正在执行被批准的工具 / 模型轮尚未注册运行线程，或运行线程刚被
          // 清理。此时若按「正常终态」直接放弃，续跑输出永远接不上、界面表现为
          // 「批准后卡住」——改为有界重试，等活跃流出现后再 attach。会话真正
          // 结束（idle + 无恢复流）时 disposition 会转入 terminal 并取消重试，
          // 因此重试天然有界，不会形成空转循环。
          if (sessionStateStatus === 'running') {
            // 「网关说没有活跃流」与「attach 打开后 0 事件 EOF」是同一类等待：这一轮
            // attach 没有产出任何事件。两者共用 `silentCloses` 计数器并递增退避到 10s
            // 封顶——固定 1s 会在长工具执行期间形成每秒一次的建连 / 断开，界面持续抖动。
            const silentProgress = attachProgressRef.current;
            if (silentProgress.sessionId !== sid) {
              attachProgressRef.current = {
                ...createInitialAttachProgressState(),
                sessionId: sid,
              };
            }
            attachProgressRef.current.silentCloses += 1;
            scheduleAttachRetry({
              sessionId: sid,
              delayMs: resolveSilentCloseRetryDelayMs(attachProgressRef.current.silentCloses),
              // 网关尚未暴露活跃流是续跑接管期间的正常等待，不是传输故障；
              // 不应把等待状态显示成持续的黄色重连提示。
              silent: true,
              beforeRetry: () => {
                if (getActiveSessionId() !== sid) {
                  return 'abort';
                }

                attachAttemptedSessionRef.current = null;
                return 'proceed';
              },
            });
          } else {
            cancelAttachRetry();
          }
          setStreamError(preserveDurableStreamError);
          // 等待运行线程可 attach 时不要反复重载转录：已有消息与恢复快照继续呈现，
          // 避免快照对账在每次重试间造成列表高度/滚动位置跳动。运行态由既有轮询更新，
          // 新增流事件则由 attach 在成功后补齐。
          return;
        }

        case 'stale': {
          // 归属已变化（会话已切换或更新的请求已接管），本次 attach 作废、不重试。
          cancelAttachRetry();
          return;
        }

        case 'transport_failed': {
          scheduleAttachRetry({
            sessionId: sid,
            delayMs: 1500,
            beforeRetry: () => {
              if (getActiveSessionId() !== sid) {
                return 'abort';
              }

              attachAttemptedSessionRef.current = null;
              return 'proceed';
            },
          });

          void loadCurrentSessionSnapshot(sid, {
            expectedSessionViewEpoch: attachSessionViewEpoch,
            messageLimit: INITIAL_TURN_LIMIT,
          }).catch(() => undefined);
          return;
        }
      }
    });

  return cleanupAttachTransport;
}
