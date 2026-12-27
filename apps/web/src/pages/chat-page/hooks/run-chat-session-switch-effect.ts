/**
 * 会话切换 effect 的逻辑体（P2 原样搬家）。
 *
 * 由 `ChatPage` 的 `useEffect` 原位调用：依赖对象在 effect 回调**内部**构造，
 * 既保留原有 effect 执行顺序，又避免「后声明的值被急切求值」的 TDZ 问题。
 * 返回原 effect 的 cleanup（若有）。
 */
import type { ChatView } from '../../../stores/ui/uiState.js';
import { reconcileSnapshotChatMessages } from '../../../components/conversation-runtime/messages/support.js';
import { collectSubagentNotices } from '../../../components/conversation-runtime/messages/subagent-notices.js';
import type {
  AssistantTraceToolCall,
  ChatMessage,
  ChatMessagePart,
  ReasoningEffort,
} from '../../../components/conversation-runtime/messages/support.js';
import { CHAT_LATEST_RESTORE_TOLERANCE_PX } from '../../../components/conversation-runtime/scroll/scroll-constants.js';
import type { RecoveredActiveAssistantStream } from '../../../components/conversation-runtime/stream/stream-recovery.js';
import type { ChatBackendUsageSnapshot } from '../../../components/conversation-runtime/stream/stream-usage.js';
import type { StreamingThinkingBlock } from '../../../components/conversation-runtime/stream/streaming-thinking.js';
import type { StreamFrameHandle } from '../../../components/conversation-runtime/stream/stream-frame-controller.js';
import { useDisplayPreferencesStore } from '../../../stores/settings/display-preferences.js';
import type { SavedChatDefaults } from '../../../utils/chat/chat-session-defaults.js';
import { logger } from '../../../utils/log/logger.js';
import { readRefCurrent, writeRefCurrent } from '../../../utils/ref/ref-current.js';
import { extractWorkingDirectory } from '../../../utils/session/session-metadata.js';
import { buildSessionOriginBadgeLabel } from '../../../utils/session/session-origin.js';
import {
  fetchSessionRecoveryOnce,
  SESSION_RECOVERY_CHILD_TURN_LIMIT,
} from '../../../utils/session/session-recovery-flight.js';
import type { SessionViewCacheReturn } from '../conversation/snapshot/use-session-view-cache.js';
import {
  SESSION_SWITCH_DEFER_THRESHOLD,
  buildRightPanelStateFromSessionSnapshot,
  createSessionMetadataSnapshot,
  prepareSessionRecoveryState,
} from '.././conversation/render/chat-page-utils.js';
import { resolveModelSelectionSourceFromMetadata } from '.././conversation/settings/model-selection-source.js';
import type { ModelSelectionSource } from '.././conversation/settings/model-selection-source.js';
import {
  isSameSessionLocalStream,
  resolveBootstrapSessionState,
  resolveSnapshotSyncUnseenCount,
  shouldPreserveFreshBootstrapStream,
  shouldSaveSessionViewCache,
} from '.././conversation/snapshot/session-reload-transition.js';
import type { SessionViewStreamingSnapshot } from '../conversation/snapshot/use-session-view-cache.js';
import type { DialogueMode } from '../../../utils/chat/dialogue-mode.js';
import {
  createInitialChatRightPanelState,
  getToolCallCards,
} from '.././state/chat-stream-state.js';
import type { ChatRightPanelState } from '.././state/chat-stream-state.js';
import type {
  PendingPermissionRequest,
  SessionPermissionMode,
  SubagentNotice,
  UpstreamStreamSummary,
} from '@openAwork/shared';
import type {
  PendingQuestionRequest,
  Session,
  SessionActiveStream,
  SessionMessageRatingRecord,
  SessionTask,
  SessionTodo,
} from '@openAwork/web-client';
import type {
  Dispatch,
  MutableRefObject,
  RefObject,
  SetStateAction,
  TransitionStartFunction,
} from 'react';

export interface ChatSessionSwitchDeps {
  readonly activateSessionView: (
    nextSessionId: string | null,
    options?: { incrementEpoch?: boolean | undefined } | undefined,
  ) => number;
  readonly activeSessionRef: MutableRefObject<string | null>;
  readonly activeStreamStartedAtRef: RefObject<number | null>;
  readonly attachAttemptedSessionRef: RefObject<string | null>;
  readonly cancelAttachRetry: () => void;
  readonly chatView: ChatView;
  readonly clearSessionMetadataDirty: () => void;
  readonly currentAssistantStreamMessageIdRef: MutableRefObject<string | null>;
  readonly currentLoadedSessionIdRef: MutableRefObject<string | null>;
  /**
   * 强制贴底（返回取消函数）。缓存恢复分支在用「上次停在最新处」时直接调它，
   * 而不是按绝对值恢复位置——见该分支内的说明。
   */
  readonly forceFollowToLatest: (behavior?: ScrollBehavior) => () => void;
  readonly gatewayUrl: string;
  /**
   * 读取本端在某会话的活跃流上已消费到的最大 seq（不属于该会话时返回 null）。
   *
   * 视图缓存里的「流式快照」是**本地合成**的恢复快照，没有 /recovery 的游标可用。
   * 不带游标就会在切回来 attach 时被当成「本端什么都没有」而从 0 重放，把已经渲染
   * 过的正文再拼一遍 —— 所以这里要把真实游标一起存进缓存。
   */
  readonly getActiveStreamLastSeq: (sessionId: string) => number | null;
  readonly isCurrentSessionView: (targetSessionId: string, expectedEpoch: number) => boolean;
  /**
   * 当前是否处于「跟随贴底」状态（滚动管理器的 `isFollowEngaged`）。
   *
   * 快照并入时用它决定两种完全不同的处理：跟随中 → 平滑贴到最新；已离开底部
   * → 保持阅读位置、只在底部入口上标出「N 条新消息」。
   */
  readonly isFollowEngaged: () => boolean;
  readonly lastPersistedSessionMetadataSnapshotRef: RefObject<string | null>;
  readonly latestUpstreamSummary: UpstreamStreamSummary | null;
  readonly messagesRef: MutableRefObject<ChatMessage[]>;
  readonly navigateToHome: () => void;
  readonly navigateToSession: () => void;
  readonly pendingBootstrapSessionRef: MutableRefObject<string | null>;
  readonly pendingSessionNormalizeTimeoutRef: MutableRefObject<number | null>;
  readonly reportedStreamUsageRef: RefObject<ChatBackendUsageSnapshot | null>;
  readonly resetStreamState: () => void;
  readonly restoreScrollTop: (top: number) => void;
  readonly rightPanelStateRef: RefObject<ChatRightPanelState>;
  readonly savedChatDefaultsRef: RefObject<SavedChatDefaults | null>;
  readonly scrollRegionRef: RefObject<HTMLDivElement | null>;
  readonly sessionId: string | undefined;
  readonly sessionMetadataDirtyRef: RefObject<boolean>;
  readonly sessionModelSelectionSourceRef: RefObject<ModelSelectionSource | null>;
  readonly sessionReloadNonce: number;
  readonly sessionRestoredFromCacheRef: RefObject<boolean>;
  readonly sessionStateStatus: 'idle' | 'running' | 'paused' | null | undefined;
  readonly sessionViewCache: SessionViewCacheReturn;
  readonly setActiveModelId: Dispatch<SetStateAction<string>>;
  readonly setActiveProviderId: Dispatch<SetStateAction<string>>;
  readonly setChildSessions: Dispatch<SetStateAction<Session[]>>;
  /** 会话级上下文挡位的本地状态写入（undefined = 本会话未覆盖）。 */
  readonly setContextWindowOverride: Dispatch<SetStateAction<number | undefined>>;
  readonly setCurrentSessionId: Dispatch<SetStateAction<string | null>>;
  readonly setDialogueMode: Dispatch<SetStateAction<DialogueMode>>;
  readonly setIsSessionLoading: Dispatch<SetStateAction<boolean>>;
  /** 会话级「PTC 模式」开关的本地状态写入（false = `run_code` 可用）。 */
  readonly setRunCodeDisabled: Dispatch<SetStateAction<boolean>>;
  /**
   * 缓存已渲染、最新快照尚未到达的窗口（提示条）。
   *
   * 只由本 effect 维护：缓存分支置 true，`/recovery` 应用 / 失败后置 false。
   */
  readonly setIsSnapshotSyncPending: Dispatch<SetStateAction<boolean>>;
  /** 快照并入后未被看到的新消息条数（底部入口文案）。 */
  readonly setPendingSnapshotNewMessageCount: Dispatch<SetStateAction<number>>;
  readonly setIsSessionSnapshotReady: Dispatch<SetStateAction<boolean>>;
  readonly setManualAgentId: Dispatch<SetStateAction<string>>;
  readonly setMessageRatings: Dispatch<SetStateAction<Record<string, SessionMessageRatingRecord>>>;
  readonly setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  /**
   * 标记「`messages` state 里那份内容到底属于哪个会话」。
   *
   * 必须与写入 `messages` 的那次提交放进**同一个 transition**：会话切换把「身份」
   * （`setCurrentSessionId`，紧急 lane）与「内容」（`setMessages`，transition lane）
   * 分到了两条通道，两者之间的窗口里渲染层会把旧会话的转录当成新会话的画出来。
   * 归属标记就是那段窗口的显式表达——它先于内容到达时渲染层就显示骨架，而不是旧内容。
   */
  readonly setMessagesOwnerSessionId: Dispatch<SetStateAction<string | null>>;
  /**
   * 当前 `messages` 内容归属的会话 id 的 ref 镜像（**已提交**值，不会提前于内容）。
   *
   * 仅用于保存视图缓存前的身份校验：`previousSessionId` 来自 `currentLoadedSessionIdRef`
   * （紧急 lane，可能已推进到新会话），而 `messagesRef.current` 来自 `messages`
   * （transition lane，可能还是旧会话的）。两者不同源时宁可丢一次缓存，
   * 也不能把 A 的转录写进 B 的缓存槽——那是不可自愈的永久串会话。
   *
   * 刻意用 ref 而非 state 值：后者进依赖数组会让归属变化触发整个切换流程重跑
   * （重置快照就绪、重拉全量 recovery），而归属变化恰恰是每次切换的正常副产物。
   */
  readonly messagesOwnerSessionIdRef: RefObject<string | null>;
  readonly setPendingPermissions: Dispatch<SetStateAction<PendingPermissionRequest[]>>;
  readonly setPendingQuestions: Dispatch<SetStateAction<PendingQuestionRequest[]>>;
  readonly setPermissionMode: Dispatch<SetStateAction<SessionPermissionMode>>;
  readonly setReasoningEffort: Dispatch<SetStateAction<ReasoningEffort>>;
  readonly setRecoveredStreamSnapshot: Dispatch<
    SetStateAction<RecoveredActiveAssistantStream | null>
  >;
  readonly setRecoveryActiveStream: Dispatch<SetStateAction<SessionActiveStream | null>>;
  readonly setRightPanelState: Dispatch<SetStateAction<ChatRightPanelState>>;
  readonly setSelectedChildSessionId: Dispatch<SetStateAction<string | null>>;
  readonly setServerTotalTurnCount: Dispatch<SetStateAction<number | null>>;
  readonly setSessionModesHydrated: Dispatch<SetStateAction<boolean>>;
  /** 只读来源标识（渠道 / 定时任务）；非来源会话写 null。见 utils/session/session-origin。 */
  readonly setSessionOriginBadge: Dispatch<SetStateAction<string | null>>;
  readonly setSessionStateStatus: Dispatch<
    SetStateAction<'idle' | 'running' | 'paused' | null | undefined>
  >;
  readonly setSessionTasks: Dispatch<SetStateAction<SessionTask[]>>;
  readonly setSessionTodos: Dispatch<SetStateAction<SessionTodo[]>>;
  readonly setShowSkeletonAfterDelay: Dispatch<SetStateAction<boolean>>;
  readonly setSubagentNotices: Dispatch<SetStateAction<SubagentNotice[]>>;
  readonly setThinkingEnabled: Dispatch<SetStateAction<boolean>>;
  readonly setVisibleMessageCount: Dispatch<SetStateAction<number>>;
  readonly setWebSearchEnabled: Dispatch<SetStateAction<boolean>>;
  readonly skeletonDelayTimerRef: RefObject<number | null>;
  readonly startSessionSwitchTransition: TransitionStartFunction;
  readonly streamFrameHandleRef: MutableRefObject<StreamFrameHandle | null>;
  readonly streamBufferRef: RefObject<string>;
  readonly streamThinkingBlocksRef: RefObject<StreamingThinkingBlock[]>;
  readonly streamingRef: MutableRefObject<boolean>;
  readonly streamingSegmentsRef: RefObject<ChatMessagePart[]>;
  readonly syncRecoveredStreamSnapshot: (
    session: Session,
    nextSessionStateStatus: 'idle' | 'running' | 'paused' | null | undefined,
    activeStream: SessionActiveStream | null,
    messages: ChatMessage[],
    runEventCursor?: number | null,
  ) => void;
  /**
   * access token 的 ref 镜像（**不是**直接的 token 值）。
   *
   * 刻意不接收值：调用方（`ChatPage`）若把 token 值传进来就必须进 effect 依赖，
   * 于是 token 轮换会让整个「会话切换」流程重跑一遍——重置快照就绪标记、挂骨架屏、
   * 重拉全量 recovery。对一个**已停止**的会话，这就是「放着不动界面自己刷新了」。
   * token 与「用户在看哪个会话」无关，只能以 ref 形式按需读取。
   */
  readonly tokenRef: RefObject<string | null>;
  readonly webSearchAvailable: boolean;
  readonly DEFAULT_VISIBLE_MESSAGE_COUNT: 20;
  readonly INITIAL_TURN_LIMIT: 10;
}

export function runChatSessionSwitchEffect(deps: ChatSessionSwitchDeps): (() => void) | void {
  const {
    activateSessionView,
    activeSessionRef,
    activeStreamStartedAtRef,
    attachAttemptedSessionRef,
    getActiveStreamLastSeq,
    cancelAttachRetry,
    chatView,
    clearSessionMetadataDirty,
    currentAssistantStreamMessageIdRef,
    currentLoadedSessionIdRef,
    forceFollowToLatest,
    gatewayUrl,
    isCurrentSessionView,
    isFollowEngaged,
    lastPersistedSessionMetadataSnapshotRef,
    latestUpstreamSummary,
    messagesRef,
    navigateToHome,
    navigateToSession,
    pendingBootstrapSessionRef,
    pendingSessionNormalizeTimeoutRef,
    reportedStreamUsageRef,
    resetStreamState,
    restoreScrollTop,
    rightPanelStateRef,
    scrollRegionRef,
    sessionId,
    sessionMetadataDirtyRef,
    sessionModelSelectionSourceRef,
    sessionReloadNonce,
    sessionRestoredFromCacheRef,
    sessionStateStatus,
    sessionViewCache,
    setActiveModelId,
    setActiveProviderId,
    setChildSessions,
    setCurrentSessionId,
    setDialogueMode,
    setRunCodeDisabled,
    setIsSessionLoading,
    setIsSnapshotSyncPending,
    setPendingSnapshotNewMessageCount,
    setIsSessionSnapshotReady,
    setManualAgentId,
    setMessageRatings,
    setMessages,
    setMessagesOwnerSessionId,
    messagesOwnerSessionIdRef,
    setPendingPermissions,
    setPendingQuestions,
    setPermissionMode,
    setReasoningEffort,
    setContextWindowOverride,
    setRecoveredStreamSnapshot,
    setRecoveryActiveStream,
    setRightPanelState,
    setSelectedChildSessionId,
    setServerTotalTurnCount,
    setSessionModesHydrated,
    setSessionOriginBadge,
    setSessionStateStatus,
    setSessionTasks,
    setSessionTodos,
    setShowSkeletonAfterDelay,
    setSubagentNotices,
    setThinkingEnabled,
    setVisibleMessageCount,
    setWebSearchEnabled,
    skeletonDelayTimerRef,
    startSessionSwitchTransition,
    streamFrameHandleRef,
    streamBufferRef,
    streamThinkingBlocksRef,
    streamingRef,
    streamingSegmentsRef,
    syncRecoveredStreamSnapshot,
    tokenRef,
    webSearchAvailable,
    DEFAULT_VISIBLE_MESSAGE_COUNT,
    INITIAL_TURN_LIMIT,
  } = deps;

  // 读 ref 走收敛函数：本函数是 effect 体，但解构出来的 ref 属「hook 参数」，
  // 直接 `.current` 会让调用方整个 hook 退出 React Compiler 优化（见 ref-current.js）。
  // 读取时机等价于原来的「闭包捕获 token 值」，只是不再把 token 写进依赖数组。
  const token = readRefCurrent(tokenRef);

  const requestedSessionId = sessionId ?? null;

  /**
   * bootstrap 旗标只在「建好会话 → 导航提交」这一小段有效，判据收在
   * `resolveBootstrapSessionState`（含为何不能只比 id 的完整说明）。
   *
   * 过期不清理不是「少一次优化」：之后重新打开那个会话会走 bootstrap 分支**保留当前
   * 的 `messages`**（此刻装的是别的会话的转录）并把归属写成自己，离开时还会把这份
   * 内容存进它的缓存槽 —— 表现就是「打开 B 却看到 A 的正文」，而且只有刷新（缓存随
   * 组件销毁）才恢复。
   */
  const bootstrapSessionState = resolveBootstrapSessionState({
    pendingBootstrapSessionId: readRefCurrent(pendingBootstrapSessionRef),
    activeSessionId: activeSessionRef.current,
    requestedSessionId,
  });
  if (bootstrapSessionState.clearFlag) {
    writeRefCurrent(pendingBootstrapSessionRef, null);
  }
  const shouldPreserveBootstrapState = bootstrapSessionState.shouldPreserve;

  /**
   * 新会话的「第一条消息」：`ensureSession` 刚建好会话、`startStandardChatStream`
   * 已乐观追加用户消息并置 `streaming`，但 `currentLoadedSessionIdRef` 还没跟上
   * （它由 lifecycle effect 在提交后镜像）。
   *
   * 这段窗口必须与 bootstrap 同等对待：**不递增 epoch**（否则同一会话内已建立的
   * 流式回调守卫全部作废，delta 被丢弃，表现为「流式断流」），并且整段跳过下面的
   * `setMessages([])` / `setSessionStateStatus(null)` / `resetStreamState()`——
   * 它们会把正在进行的首轮对话直接打断。
   */
  const isFreshBootstrapStream =
    shouldPreserveBootstrapState ||
    shouldPreserveFreshBootstrapStream({
      activeSessionId: activeSessionRef.current,
      isStreaming: streamingRef.current,
      loadedSessionId: currentLoadedSessionIdRef.current,
      requestedSessionId,
    });

  /**
   * 「同一会话的显式软重载」（`reload()` 递增 `sessionReloadNonce`）：只刷新、不复位。
   *
   * **不要**把它扩成「只要 `requested === loaded` 就走软重载」：那条路径不应用会话
   * metadata（模型 / 思考档位 / agent），也不重建右栏，实测会让「在同一会话里切换
   * 模型」这类场景丢掉刚选中的档位。缓存覆盖的问题由 `restore` 的**一次性语义**
   * 解决（读出来即作废），不需要改变重载路径。
   */
  const shouldSoftReloadCurrentSession =
    sessionReloadNonce > 0 &&
    requestedSessionId !== null &&
    requestedSessionId === currentLoadedSessionIdRef.current;
  void sessionReloadNonce;

  // 「保留本地流」只在**确实还是同一个会话**时成立（判据与理由见
  // `session-reload-transition.ts` 的 `isSameSessionLocalStream`）。
  const sameSessionLocalStream = isSameSessionLocalStream({
    activeSessionId: activeSessionRef.current,
    isStreaming: streamingRef.current,
    loadedSessionId: currentLoadedSessionIdRef.current,
    requestedSessionId,
  });

  const sessionViewEpoch =
    isFreshBootstrapStream || sameSessionLocalStream || shouldSoftReloadCurrentSession
      ? activateSessionView(requestedSessionId, { incrementEpoch: false })
      : activateSessionView(requestedSessionId);

  /**
   * 收敛「本次切换的加载态」。
   *
   * **每一个结束本轮切换的分支都必须调用它。** `isSessionLoading` 与
   * `showSkeletonAfterDelay` 此前只在部分分支被清理过，漏掉一个就会把「正在加载」
   * 永久留在界面上：`ChatPage` 的 `showSessionSwitchSkeleton` 以
   * `isSessionLoading` 为判据之一，而三条快照轮询全部要求 `!isSessionLoading`，
   * 于是卡住后**没有任何自愈路径**，只能刷新页面（刷新重建组件才清零这些内存态）。
   *
   * 骨架延迟定时器也在这里清：它的回调只是 `setShowSkeletonAfterDelay(true)`，
   * 早退分支不设 `false` 的话，300ms 后骨架会盖在已经渲染好的内容上。
   */
  const settleSessionSwitchLoading = () => {
    if (skeletonDelayTimerRef.current !== null) {
      window.clearTimeout(skeletonDelayTimerRef.current);
      skeletonDelayTimerRef.current = null;
    }
    setIsSessionLoading(false);
    setShowSkeletonAfterDelay(false);
  };

  if (!requestedSessionId || !token) {
    cancelAttachRetry();
    attachAttemptedSessionRef.current = null;
    setRecoveryActiveStream(null);
    if (currentLoadedSessionIdRef.current !== null) {
      if (chatView !== 'home') {
        navigateToHome();
      }
      setCurrentSessionId(null);
      setSelectedChildSessionId(null);
      setIsSessionLoading(false);
      setIsSnapshotSyncPending(false);
      setPendingSnapshotNewMessageCount(0);
      setMessages([]);
      // 没有会话 = 没有内容归属。必须与 `setMessages([])` 同批（这里两者都是
      // 紧急更新，同一批次提交），否则欢迎页会短暂地“属于”上一个会话。
      setMessagesOwnerSessionId(null);
      setVisibleMessageCount(DEFAULT_VISIBLE_MESSAGE_COUNT);
      setServerTotalTurnCount(null);
      setRightPanelState(createInitialChatRightPanelState());
      setSessionTodos([]);
      setChildSessions([]);
      setSessionTasks([]);
      setPendingPermissions([]);
      setPendingQuestions([]);
      setSubagentNotices([]);
      setSessionStateStatus(null);
      setIsSessionSnapshotReady(true);
      setSessionModesHydrated(false);
      setSessionOriginBadge(null);
      clearSessionMetadataDirty();
      const defaults = deps.savedChatDefaultsRef.current;
      sessionModelSelectionSourceRef.current = null;
      setActiveProviderId(defaults?.providerId ?? '');
      setActiveModelId(defaults?.modelId ?? '');
      setThinkingEnabled(defaults?.thinkingEnabled ?? false);
      setReasoningEffort(defaults?.reasoningEffort ?? 'medium');
      lastPersistedSessionMetadataSnapshotRef.current = null;
      resetStreamState();
      setDialogueMode(useDisplayPreferencesStore.getState().defaultDialogueMode);
      setRunCodeDisabled(false);
      currentLoadedSessionIdRef.current = null;
    }
    return;
  }

  if (sameSessionLocalStream) {
    // 同会话的本地流仍在跑：本轮不重载，但**必须**收口上一轮可能留下的加载态。
    // 上一轮若已 abort 掉在途 recovery（cleanup 里 cancelled=true），它永远不会
    // 再调用 setIsSessionLoading(false)；漏掉这一句就会把「正在加载」永久挂在
    // 界面上（骨架屏判据之一），而三条轮询都要求 !isSessionLoading，没有自愈路径。
    settleSessionSwitchLoading();
    if (chatView !== 'session') {
      navigateToSession();
    }
    return;
  }

  let cancelled = false;
  const runtimeSnapshotController = new AbortController();

  // Save current session view to cache before switching away. When a stream is
  // mid-flight on the previous session, also snapshot the live streaming buffers
  // and right-panel state so that switching back can immediately repaint the
  // in-progress assistant message instead of waiting for an attach event.
  const previousSessionId = currentLoadedSessionIdRef.current;
  /**
   * 保存视图缓存前的身份校验（判据与理由见 `session-reload-transition.ts`
   * 的 `shouldSaveSessionViewCache`）。
   *
   * 归属不匹配时宁可丢一次缓存，也不能让缓存槽永久串内容。
   */
  const canSavePreviousSessionView = shouldSaveSessionViewCache({
    previousSessionId,
    requestedSessionId,
    messagesOwnerSessionId: readRefCurrent(messagesOwnerSessionIdRef),
  });
  if (canSavePreviousSessionView && previousSessionId !== null) {
    const streamFrames = streamFrameHandleRef.current;
    if (streamFrames?.sessionId === previousSessionId) streamFrames.flushToRefs();
    let streamingSnapshot: SessionViewStreamingSnapshot | undefined;
    if (streamingRef.current) {
      const cachedToolCalls: AssistantTraceToolCall[] = getToolCallCards(
        rightPanelStateRef.current,
      ).map((toolCall) => ({
        toolCallId: toolCall.toolCallId,
        toolName: toolCall.toolName,
        input: toolCall.input,
        ...(toolCall.output !== undefined ? { output: toolCall.output } : {}),
        isError: toolCall.isError,
        ...(toolCall.pendingPermissionRequestId
          ? {
              pendingPermissionRequestId: toolCall.pendingPermissionRequestId,
            }
          : {}),
        ...(toolCall.resumedAfterApproval ? { resumedAfterApproval: true } : {}),
        status: toolCall.status,
      }));
      streamingSnapshot = {
        recoveredStream: {
          // 游标必须一起缓存：切回来时这份快照就是「本端已拥有的内容」，attach 靠它
          // 只补增量。缺了它会从 0 重放，正文重复一遍。
          lastSeq: getActiveStreamLastSeq(previousSessionId),
          messageId: currentAssistantStreamMessageIdRef.current,
          parts: streamingSegmentsRef.current,
          startedAt: activeStreamStartedAtRef.current,
          text: streamBufferRef.current,
          thinkingBlocks: streamThinkingBlocksRef.current,
          toolCalls: cachedToolCalls,
          usage: reportedStreamUsageRef.current,
          ...(latestUpstreamSummary ? { upstreamSummary: latestUpstreamSummary } : {}),
        },
        rightPanelState: rightPanelStateRef.current,
      };
    }
    sessionViewCache.save(
      previousSessionId,
      messagesRef.current,
      scrollRegionRef.current,
      streamingSnapshot,
    );
  }

  if (chatView !== 'session') {
    navigateToSession();
  }
  cancelAttachRetry();
  attachAttemptedSessionRef.current = null;
  setRecoveryActiveStream(null);
  setCurrentSessionId(requestedSessionId);

  if (isFreshBootstrapStream) {
    setSelectedChildSessionId(null);
    pendingBootstrapSessionRef.current = null;
    setIsSessionLoading(false);
    // bootstrap 分支**保留** `messages`（那里已经是新会话的内容：`startStandardChatStream`
    // 乐观追加的用户消息 + 流式累积），所以归属必须立刻跟到新会话，而且是紧急更新——
    // 它是「内容已经就位」的事实声明，拖进 transition 会让首轮对话白闪一帧骨架。
    setMessagesOwnerSessionId(requestedSessionId);
    // 新会话没有「旧缓存视图」这回事，禁止残留上一个会话的同步态 / 新消息计数。
    setIsSnapshotSyncPending(false);
    setPendingSnapshotNewMessageCount(0);
    setIsSessionSnapshotReady(true);
    clearSessionMetadataDirty();
    setSessionModesHydrated(true);
    // 新建会话（bootstrap）必然不是来源会话：清掉上一个会话可能残留的来源标识，
    // 否则新建的普通会话会顶着上一个渠道会话的只读 chip，且模式切换器不渲染。
    setSessionOriginBadge(null);
    return () => {
      cancelled = true;
    };
  }

  if (shouldSoftReloadCurrentSession) {
    fetchSessionRecoveryOnce({
      gatewayUrl,
      token,
      sessionId: requestedSessionId,
      messageLimit: INITIAL_TURN_LIMIT,
      // chat 页的子会话列表只读元数据；转录正文占整个响应体 ~94%，必须置 0。
      childTurnLimit: SESSION_RECOVERY_CHILD_TURN_LIMIT,
      signal: runtimeSnapshotController.signal,
    })
      .then((recovery) => {
        if (cancelled || !isCurrentSessionView(requestedSessionId, sessionViewEpoch)) {
          return;
        }

        const prepared = prepareSessionRecoveryState(recovery);
        startSessionSwitchTransition(() => {
          if (!streamingRef.current) {
            setMessages((previous) =>
              reconcileSnapshotChatMessages(previous, prepared.normalizedMessages),
            );
          }
          setMessageRatings(prepared.messageRatings);
          setRightPanelState(
            buildRightPanelStateFromSessionSnapshot(prepared.session, prepared.normalizedMessages),
          );
          setSessionTodos(prepared.sessionTodos);
          setChildSessions(recovery.children);
          setSessionTasks(recovery.tasks);
          setPendingPermissions(prepared.pendingPermissions);
          setPendingQuestions(prepared.pendingQuestions);
          setSubagentNotices(collectSubagentNotices(recovery.session?.messages ?? []));
          setSessionStateStatus(prepared.sessionStateStatus);
          setRecoveryActiveStream(recovery.activeStream);
          syncRecoveredStreamSnapshot(
            prepared.session,
            prepared.sessionStateStatus,
            recovery.activeStream,
            prepared.normalizedMessages,
            // 游标决定 attach 从哪补起：漏传会让本端「以为没有内容」而整轮重放。
            recovery.runEventCursor ?? null,
          );
          setIsSessionSnapshotReady(true);
          // 软重载同样结束本轮切换：必须与内容同一批收口加载态。
          // 它此前只置 snapshotReady，于是「先走 no-cache 正式分支（loading=true）
          // → 重跑命中本分支」会把 loading 永久留在 true，骨架屏盖住已上屏的内容。
          settleSessionSwitchLoading();
        });
      })
      .catch((error: unknown) => {
        // 失败也要收口：否则 loading / 骨架同样永久挂着。此前这里 `() => undefined`
        // 把错误整体吞掉，是「切了没反应」最难定位的一类。
        if (cancelled || !isCurrentSessionView(requestedSessionId, sessionViewEpoch)) {
          return;
        }
        logger.error('[SESSION_SWITCH] 软重载会话快照失败', {
          sessionId: requestedSessionId,
          error,
        });
        settleSessionSwitchLoading();
      });

    return () => {
      cancelled = true;
      runtimeSnapshotController.abort();
      if (pendingSessionNormalizeTimeoutRef.current !== null) {
        window.clearTimeout(pendingSessionNormalizeTimeoutRef.current);
        pendingSessionNormalizeTimeoutRef.current = null;
      }
    };
  }

  // Check cache for the target session to avoid skeleton flash
  const cachedView = sessionViewCache.restore(requestedSessionId);
  // 缓存是**一次性快照**：读出来就作废。留着它只会让下一次进入又先画一遍旧内容，
  // 而这份旧内容随后还要与 `/recovery` 合流（`reconcileSnapshotChatMessages` 是
  // 并集语义，已删除 / 回滚的轮次会被重新并回来）。
  if (cachedView) {
    sessionViewCache.invalidate(requestedSessionId);
  }

  setSelectedChildSessionId(null);
  if (cachedView) {
    // Apply cached messages immediately — skip skeleton.
    // Wrap state mutations in `startTransition` so React 19 can yield
    // during the commit. With long histories the cached snapshot
    // applies in one synchronous setState chain; without a transition
    // that's a single ~200–350ms task surfacing as
    // `[Violation] 'message' handler took XYZms`.
    sessionRestoredFromCacheRef.current = true;
    const cachedMessages = cachedView.messages;
    const wasAtLatest = cachedView.distanceFromBottom <= CHAT_LATEST_RESTORE_TOLERANCE_PX;
    // 缓存已上屏但内容可能已过时：置同步态，让 UI 明说「正在获取最新内容」而非
    // 让用户把旧数据当成最新。`/recovery` 应用 / 失败后由下方统一撤下。
    setIsSnapshotSyncPending(true);
    startSessionSwitchTransition(() => {
      setMessages(cachedMessages);
      // 与 `setMessages` 同一批次：归属与内容必须原子落地，否则渲染层会在两者
      // 之间看到「内容已是 B、归属还是 A」（或反之）而闪一帧空列表。
      setMessagesOwnerSessionId(requestedSessionId);
      // 缓存视图不携带通知：先清掉上一个会话的通知，避免串会话；随后
      // recovery 响应会把本会话的通知补上（窗口内子集）。
      setSubagentNotices([]);
      // 上一个会话残留的「N 条新消息」不得带到本会话。
      setPendingSnapshotNewMessageCount(0);
      setVisibleMessageCount(DEFAULT_VISIBLE_MESSAGE_COUNT);
      setIsSessionLoading(false);
    });
    // Restore scroll position after React renders the cached messages.
    // A single rAF ensures at least one paint cycle has completed; the
    // manager's restore primitive performs its own rAF internally to land
    // the position, deriving follow state from that restore. 缓存恢复不是
    // 用户手势：恢复在历史中部会挂起跟随，恢复在真正底部继续跟随；
    // 全程不武装任何忽略窗口。
    requestAnimationFrame(() => {
      if (cancelled) return;
      // 上次离开时视口就在最新处（含「拿不到滚动区」）⇒ 强制贴底，而不是按
      // 绝对值恢复位置。缓存里的 `scrollTop` 是**旧布局**下的绝对量，而列表
      // 是「尾部窗口 + 虚拟化估算高度」：恢复时 `visibleMessageCount` 被重置为
      // 默认值、未挂载的组只有估算高度，两次进入的总高度并不相等，绝对值会
      // 落在中部。而一旦恢复落点不在真正底部，位置裁决就会挂起跟随，此后内容
      // 增长也不再自动贴底——表现为「切回会话后停在旧记录处，必须手动滚到底」。
      // 贴底走 `forceFollowToLatest`：同步首帧落地 + 有界帧复检，且保持跟随启用。
      if (wasAtLatest) {
        forceFollowToLatest('auto');
        return;
      }
      // 用户上次确实停在历史中部：恢复其阅读位置（挂起跟随，不打扰阅读）。
      restoreScrollTop(cachedView.scrollTop);
    });
  } else {
    sessionRestoredFromCacheRef.current = false;
    // 无缓存 ⇒ 走骨架屏，加载态已由 `isSessionLoading` 表达，不再叠同步提示条。
    setIsSnapshotSyncPending(false);
    setPendingSnapshotNewMessageCount(0);
    startSessionSwitchTransition(() => {
      setIsSessionLoading(true);
      // 如果是同一个会话且对话已完成，不清空消息列表
      // 避免在对话完成后重新加载导致消息短暂消失
      if (
        requestedSessionId !== currentLoadedSessionIdRef.current ||
        sessionStateStatus !== 'idle'
      ) {
        setMessages([]);
        // 会话已切换：通知同样清空，避免旧会话的完成通知串到新会话。
        setSubagentNotices([]);
      } else {
        console.log('[SESSION_LOAD] 跳过清空消息，同一会话且已完成', {
          requestedSessionId,
          currentLoadedSessionId: currentLoadedSessionIdRef.current,
          sessionStateStatus,
        });
      }
      // 无条件声明归属：即便上面跳过了清空（同一会话软重载），归属也是目标会话。
      // 放在 transition 里是为了与 `setMessages` 原子提交——这是“切到 B 却显示 A”
      // 那条缺陷的正面修补：窗口期内 `messages` 对外返回空，而不是旧会话内容。
      setMessagesOwnerSessionId(requestedSessionId);
      setVisibleMessageCount(DEFAULT_VISIBLE_MESSAGE_COUNT);
    });
    // 延迟显示骨架屏，避免快速加载时的闪烁
    // 只有在加载时间超过 300ms 时才显示骨架屏
    setShowSkeletonAfterDelay(false);
    if (skeletonDelayTimerRef.current !== null) {
      window.clearTimeout(skeletonDelayTimerRef.current);
    }
    skeletonDelayTimerRef.current = window.setTimeout(() => {
      setShowSkeletonAfterDelay(true);
      skeletonDelayTimerRef.current = null;
    }, 300);
  }
  setRightPanelState(createInitialChatRightPanelState());
  setServerTotalTurnCount(null);
  setChildSessions([]);
  setSessionTasks([]);
  setPendingPermissions([]);
  setPendingQuestions([]);
  setSessionStateStatus(null);
  setRecoveryActiveStream(null);
  setIsSessionSnapshotReady(false);
  setSessionModesHydrated(false);
  // 来源标识先清空，等 recovery 带回本会话的 metadata 再按 source 重新判定。
  setSessionOriginBadge(null);
  // 必须同时重置 ref 和 state —— 如果只 setSessionMetadataDirty(false)，
  // sessionMetadataDirtyRef.current 会保留上一个会话的 dirty 标记，
  // 导致 recovery 回调中 if (!sessionMetadataDirtyRef.current) 判断为 false，
  // 会话 metadata 中的 providerId/modelId 不被应用，输入框显示的是旧模型。
  clearSessionMetadataDirty();
  sessionModelSelectionSourceRef.current = null;
  lastPersistedSessionMetadataSnapshotRef.current = null;
  resetStreamState();
  setDialogueMode(useDisplayPreferencesStore.getState().defaultDialogueMode);
  setRunCodeDisabled(false);
  setManualAgentId('');
  setPermissionMode('ask');
  setWebSearchEnabled(webSearchAvailable);
  setThinkingEnabled(false);
  setReasoningEffort('medium');
  // 会话级上下文挡位必须随会话一起清掉：不清就会把上一个会话的挡位带到新会话，
  // 而那时新会话的模型可能完全不同。具体值由 recovery 回调重新水合。
  setContextWindowOverride(undefined);
  setActiveProviderId('');
  setActiveModelId('');

  // If we cached an in-flight streaming snapshot for this session, replay it
  // immediately so the user sees the in-progress assistant message right away.
  // The subsequent getRecovery + attach pipeline will then take over without
  // a visible "blank" gap.
  if (cachedView?.streamingSnapshot) {
    setRightPanelState(cachedView.streamingSnapshot.rightPanelState);
    setRecoveredStreamSnapshot(cachedView.streamingSnapshot.recoveredStream);
    setSessionStateStatus('running');
  }

  fetchSessionRecoveryOnce({
    gatewayUrl,
    token,
    sessionId: requestedSessionId,
    messageLimit: INITIAL_TURN_LIMIT,
    // chat 页的子会话列表只读元数据；转录正文占整个响应体 ~94%，必须置 0。
    childTurnLimit: SESSION_RECOVERY_CHILD_TURN_LIMIT,
    signal: runtimeSnapshotController.signal,
  })
    .then((recovery) => {
      if (cancelled || !isCurrentSessionView(requestedSessionId, sessionViewEpoch)) {
        return;
      }
      const prepared = prepareSessionRecoveryState(recovery);
      const metadata = prepared.metadata;
      const applySessionPayload = () => {
        if (cancelled || !isCurrentSessionView(requestedSessionId, sessionViewEpoch)) {
          return;
        }

        // 并入前的两个判定必须在 transition **之外**读：
        // - `isFollowEngaged` 读滚动管理器当前状态，提交后视口已随新内容变化；
        // - `messagesRef.current` 是缓存视图的条数，提交后就是并入结果了。
        const followingBeforeApply = isFollowEngaged();
        /**
         * 合流用的 previous 必须是**本会话**的内容。
         *
         * `messagesRef` 是 `rawMessages` 的**提交后**镜像，而切换把「身份」
         * （`setCurrentSessionId`，紧急 lane）与「内容」（`setMessages`，transition lane）
         * 分到了两条通道：本次切换的 transition 尚未提交时，它装的还是上一个会话的
         * 转录。`reconcileSnapshotChatMessages` 是**并集**语义（快照里没有的本地消息
         * 一律保留），拿旧会话内容当 previous 就是把 A 的正文并进 B；这份混合结果
         * 随后还会被写进 B 的缓存槽，形成只有刷新才能解除的永久串会话。
         *
         * 归属不匹配时退回缓存视图：它本来就是本会话的内容，既不串会话也不丢合流收益。
         * 大会话会让 transition 的重渲染拖到几百毫秒，正是这个窗口被放大的场景。
         */
        const previousMessagesBeforeApply =
          readRefCurrent(messagesOwnerSessionIdRef) === requestedSessionId
            ? messagesRef.current
            : (cachedView?.messages ?? []);
        // 与下面 setMessages 的写入严格同源：只有非流式才会替换 / 合流消息。
        // （流式期间 stream 是权威，快照不覆盖消息，也不需要提示「新消息」。）
        const nextMessagesForApply = streamingRef.current
          ? null
          : cachedView
            ? reconcileSnapshotChatMessages(
                previousMessagesBeforeApply,
                prepared.normalizedMessages,
              )
            : prepared.normalizedMessages;
        // 缓存视图 + 用户正在读历史：新增内容不会进入视口，用底部入口显式标出条数，
        // 而不是让内容静默长在下面（用户以为「没更新」）。
        setPendingSnapshotNewMessageCount(
          resolveSnapshotSyncUnseenCount({
            restoredFromCache: cachedView !== null,
            previousCount: previousMessagesBeforeApply.length,
            nextCount: nextMessagesForApply?.length ?? previousMessagesBeforeApply.length,
            following: followingBeforeApply,
          }),
        );
        // 快照已到（无论是否合并出差异）：同步态必须收口，否则提示条会一直挂着。
        setIsSnapshotSyncPending(false);

        startSessionSwitchTransition(() => {
          if (nextMessagesForApply !== null) {
            setMessages(nextMessagesForApply);
          }
          setMessageRatings(prepared.messageRatings);
          // When the previous in-flight streaming snapshot was just replayed from
          // the view cache, prefer keeping the cached right-panel state — the
          // server-side runEvents typically lag behind the live stream, so
          // rebuilding from them here would visually "lose" the in-progress tool
          // cards until attach catches up. The attach pipeline will continue
          // updating the right-panel state as new events arrive.
          const sessionStillStreamingFromRecovery =
            recovery.activeStream !== null ||
            prepared.sessionStateStatus === 'running' ||
            prepared.sessionStateStatus === 'paused';
          const shouldKeepCachedRightPanel = Boolean(
            cachedView?.streamingSnapshot && sessionStillStreamingFromRecovery,
          );
          if (!shouldKeepCachedRightPanel) {
            setRightPanelState(
              buildRightPanelStateFromSessionSnapshot(
                prepared.session,
                prepared.normalizedMessages,
              ),
            );
          }
          setSessionTodos(prepared.sessionTodos);
          setChildSessions(recovery.children);
          setSessionTasks(recovery.tasks);
          setPendingPermissions(prepared.pendingPermissions);
          setPendingQuestions(prepared.pendingQuestions);
          // 通知与消息同源解析（synthetic 不进 transcript）：每次应用 recovery
          // 都必须刷新，否则「打开/切换会话」路径会丢掉全部子代理完成通知。
          setSubagentNotices(collectSubagentNotices(recovery.session?.messages ?? []));
          setSessionStateStatus(prepared.sessionStateStatus);
          setRecoveryActiveStream(recovery.activeStream);
          syncRecoveredStreamSnapshot(
            prepared.session,
            prepared.sessionStateStatus,
            recovery.activeStream,
            prepared.normalizedMessages,
            // 游标决定 attach 从哪补起：漏传会让本端「以为没有内容」而整轮重放。
            recovery.runEventCursor ?? null,
          );
          setIsSessionSnapshotReady(true);
          setServerTotalTurnCount(recovery.totalTurnCount ?? null);
          // 会话切换时的初始恢复 —— 无条件应用 metadata。
          // 之前用 if (!sessionMetadataDirtyRef.current) 守卫，但由于会话切换
          // useEffect 中已通过 clearSessionMetadataDirty() 重置了 ref，
          // 如果 ref 为 true 则说明用户在 recovery 异步窗口内手动改了模型，
          // 此时应当尊重用户选择。但对于 dialogueMode/yoloMode 等非模型设置，
          // 仍然应该在 ref 为 false 时才恢复（它们有自己的 dirty 语义）。
          if (!sessionMetadataDirtyRef.current) {
            setDialogueMode(
              metadata.dialogueMode ?? useDisplayPreferencesStore.getState().defaultDialogueMode,
            );
            setManualAgentId(metadata.agentId ?? '');
            setPermissionMode(metadata.permissionMode);
            setWebSearchEnabled(metadata.webSearchEnabled && webSearchAvailable);
            setThinkingEnabled(metadata.thinkingEnabled);
            setReasoningEffort(metadata.reasoningEffort);
            setContextWindowOverride(metadata.contextWindowOverride);
            // 键缺席 = 历史行为（可用），因此按 `=== true` 判定而不是取反。
            setRunCodeDisabled(metadata.runCodeDisabled === true);
          }
          // 模型选择必须无条件从 metadata 恢复 —— 这是会话绑定的核心数据。
          // 即使 sessionMetadataDirtyRef 在异步窗口中被设为 true（极端竞态），
          // 也应优先采用服务端 metadata 中的值，因为它代表了会话最后一次持久化的状态。
          setActiveProviderId(metadata.providerId ?? '');
          setActiveModelId(metadata.modelId ?? '');
          sessionModelSelectionSourceRef.current = resolveModelSelectionSourceFromMetadata({
            modelSelectionSource: metadata.modelSelectionSource,
            providerId: metadata.providerId,
            modelId: metadata.modelId,
          });
          lastPersistedSessionMetadataSnapshotRef.current = createSessionMetadataSnapshot({
            dialogueMode: metadata.dialogueMode,
            agentId: metadata.agentId,
            contextWindowOverride: metadata.contextWindowOverride,
            permissionMode: metadata.permissionMode,
            yoloMode: metadata.yoloMode,
            webSearchEnabled: metadata.webSearchEnabled,
            thinkingEnabled: metadata.thinkingEnabled,
            reasoningEffort: metadata.reasoningEffort,
            providerId: metadata.providerId,
            modelId: metadata.modelId,
            modelSelectionSource: metadata.modelSelectionSource,
            workingDirectory: extractWorkingDirectory(prepared.session.metadata_json),
          });
          if (!sessionMetadataDirtyRef.current) {
            clearSessionMetadataDirty();
          }
          setSessionModesHydrated(true);
          // 无条件按服务端 metadata 判定来源：渠道 / 定时任务会话在这里亮出只读 chip，
          // 顶栏因此不会渲染可写的三模式切换器（见 utils/session/session-origin）。
          setSessionOriginBadge(buildSessionOriginBadgeLabel(metadata.origin));
          setIsSessionLoading(false);
          // 清除骨架屏延迟定时器
          if (skeletonDelayTimerRef.current !== null) {
            window.clearTimeout(skeletonDelayTimerRef.current);
            skeletonDelayTimerRef.current = null;
          }
          setShowSkeletonAfterDelay(false);
        });

        // 跟随中的用户：内容已并入，平滑贴到最新——不是瞬移。rAF 在 transition
        // 提交后的下一帧执行，此时新内容已进入布局；若用户在这期间手动滚走
        // （`isFollowEngaged` 转 false），必须尊重，不再把他拽回底部。
        if (followingBeforeApply && nextMessagesForApply !== null) {
          requestAnimationFrame(() => {
            if (cancelled || !isCurrentSessionView(requestedSessionId, sessionViewEpoch)) {
              return;
            }
            if (!isFollowEngaged()) return;
            forceFollowToLatest('smooth');
          });
        }
      };

      if (prepared.normalizedMessages.length > SESSION_SWITCH_DEFER_THRESHOLD) {
        if (pendingSessionNormalizeTimeoutRef.current !== null) {
          window.clearTimeout(pendingSessionNormalizeTimeoutRef.current);
        }
        pendingSessionNormalizeTimeoutRef.current = window.setTimeout(() => {
          pendingSessionNormalizeTimeoutRef.current = null;
          applySessionPayload();
        }, 0);
        return;
      }

      applySessionPayload();
    })
    .catch(() => {
      if (cancelled || !isCurrentSessionView(requestedSessionId, sessionViewEpoch)) {
        return null;
      }
      setSessionTodos([]);
      setRightPanelState(createInitialChatRightPanelState());
      setSessionStateStatus(null);
      setRecoveryActiveStream(null);
      // 恢复失败也必须收口同步态：否则「正在获取最新内容」会永久挂着。
      setIsSnapshotSyncPending(false);
      setIsSessionSnapshotReady(false);
      clearSessionMetadataDirty();
      setSessionModesHydrated(true);
      setIsSessionLoading(false);
      return null;
    });

  return () => {
    cancelled = true;
    runtimeSnapshotController.abort();
    if (pendingSessionNormalizeTimeoutRef.current !== null) {
      window.clearTimeout(pendingSessionNormalizeTimeoutRef.current);
      pendingSessionNormalizeTimeoutRef.current = null;
    }
    // 骨架延迟定时器同样属于「本轮切换」：下一轮会按自己的分支重新决定是否排程，
    // 留着它只会在组件卸载 / 重跑后写一次过期的 setState。
    if (skeletonDelayTimerRef.current !== null) {
      window.clearTimeout(skeletonDelayTimerRef.current);
      skeletonDelayTimerRef.current = null;
    }
  };
}
