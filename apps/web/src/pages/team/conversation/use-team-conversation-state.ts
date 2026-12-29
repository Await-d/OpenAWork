/**
 * useTeamConversationState · team 端对话 state hook
 *
 * 把 team 端"单 session 对话布局"所需的全部 state 打包成一个 hook，让
 * `<TeamConversationView/>` 通过它获得消息流 / 流式 / 滚动 / Q/P 回复 /
 * provider 列表 / inbound 提交所需的全部 props。
 *
 * **本 hook 是 `useChatConversationState` 的 team 独立版本**（260518 解耦
 * 方案 §6.4）：从 chat 复制为模板，再裁剪 chat-only 字段（dialogueMode /
 * yoloMode / webSearchEnabled / manualAgentId 等），加 team 专属字段（roleLayer / substate /
 * sessionMetadata 已在共享层；handoffsInline / layeredGroups 等后续 v2 加）。
 *
 * 与 chat 端的关键差异：
 * 1. **写入路径默认 enable**：team session 默认开启 composer，按
 *    `resolveTeamSubmitStrategy(roleLayer, substate)` 在 `inbound` 与
 *    `stream` 之间路由。
 * 2. **只传 team 需要的模型参数到 stream**：dialogue mode / yolo / web search
 *    不参与 team stream；provider/model 与 thinking/reasoning effort 会跟随
 *    请求；只传 provider/model（来自 session metadata）+ agentId（来自
 *    role 默认 agent）。
 * 3. **不读 localStorage 的 chat 默认值**：chat 端的
 *    `loadSavedChatSessionDefaults` 来自用户在 ChatPage 设置面板的偏好；
 *    team 端的 provider/model 来自服务端 session metadata，不重叠。
 *
 * **演化历史**：从 `pages/chat-page/conversation/use-chat-conversation-state.ts`
 * 复制而来。两边后续将各自独立演进，互不引用。
 *
 * 关联文档：
 * - `.agentdocs/workflow/260518-team-conversation-decouple-plan.md` §6.4
 * - `docs/chat-conversation-reuse-plan.md` v1.5 D5 决策
 * - `docs/team-architecture-l1-3-streaming-handoff-spec.md` §1.3
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { UpstreamStreamSummary } from '@openAwork/shared';
import type {
  ChatMessagePart,
  ReasoningEffort,
} from '../../../components/conversation-runtime/messages/support.js';
import type { ChatBackendUsageSnapshot } from '../../../components/conversation-runtime/stream/stream-usage.js';
import type { StreamingThinkingBlock } from '../../../components/conversation-runtime/stream/streaming-thinking.js';
import type { ChatSettingsProvider } from '../../../utils/chat/chat-session-defaults.js';
import { usePrefersReducedMotion } from '../../../hooks/ui/usePrefersReducedMotion.js';
import { useScrollManager } from '../../../components/conversation-runtime/scroll/use-scroll-manager.js';
import { useStreamReveal } from '../../../components/conversation-runtime/reveal/use-stream-reveal.js';
import { useCoalescedStreamSetters } from '../../../components/conversation-runtime/stream/use-coalesced-stream-setters.js';
import { useStaleRunningResync } from '../../../components/conversation-runtime/session/use-stale-running-resync.js';
import { usePageActivation } from '../../../components/common/routing/CachedRouteOutlet.js';
import { createSessionsClient } from '@openAwork/web-client';
import { toast } from '../../../components/common/feedback/ToastNotification.js';
import { useTeamComposerDraft } from './use-team-composer-draft.js';
import { useTeamConversationProviders } from './use-team-conversation-state-providers.js';
import {
  resolveTeamConversationProviderModel,
  useTeamConversationSnapshot,
} from './use-team-conversation-state-snapshot.js';
import {
  peekTeamConversationSnapshotCache,
  type TeamConversationSnapshotCacheEntry,
} from './team-conversation-snapshot-cache.js';
import { useTeamConversationStreaming } from './use-team-conversation-state-streaming.js';
import { writeRefCurrent } from '../../../utils/ref/ref-current.js';
import type {
  TeamConversationState,
  UseTeamConversationStateOptions,
} from './team-conversation-state-contract.js';
import {
  computeTeamConversationProvidersRetryDelay,
  computeTeamConversationRecoveryRetryDelay,
  formatTeamConversationProvidersLoadError,
  formatTeamConversationRecoveryLoadError,
} from './team-conversation-load-policy.js';

export type { TeamConversationState, UseTeamConversationStateOptions };
export {
  computeTeamConversationProvidersRetryDelay,
  computeTeamConversationRecoveryRetryDelay,
  formatTeamConversationProvidersLoadError,
  formatTeamConversationRecoveryLoadError,
};

// ─── 主 hook 实现 ─────────────────────────────────────────────────────────

/**
 * v0.1 骨架版实现：
 * - 加载 session recovery 快照
 * - 订阅 pending permissions / questions
 * - 提供 streaming / composer / 模型 / 滚动等 state 容器（实际 streaming
 *   逻辑由消费方驱动；本 hook 只暴露 state setter）
 *
 * 这意味着 chat 端暂时仍由 ChatPage 自己驱动 streaming，team 端在 Phase 2a
 * 是只读模式（composer disabled），不需要触发 streaming——可以直接用本
 * hook 的快照加载部分看到执行流。
 */
export function useTeamConversationState(
  options: UseTeamConversationStateOptions,
): TeamConversationState {
  const {
    sessionId,
    gatewayUrl,
    token,
    enabled = true,
    defaults,
    enableWriters = false,
    effectiveAgentId,
    snapshotPolling = true,
    snapshotCacheScope,
  } = options;
  const prefersReducedMotion = usePrefersReducedMotion();

  // ─── refs ────────────────────────────────────────────────────────
  const scrollRegionRef = useRef<HTMLDivElement>(null);
  const contentColumnRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pendingScrollFrameRef = useRef<number | null>(null);
  // editorPaneRef is reused as an inert sentinel because session-conversation
  // does not host an editor pane; the scroll manager just needs a stable ref.
  const editorPaneRef = useRef<HTMLDivElement>(null);

  // ─── 消息 + 流式 ────────────────────────────────────────────────
  const [streaming, setStreaming] = useState(false);
  const [stoppingStream, setStoppingStream] = useState(false);
  const [streamBuffer, setStreamBufferState] = useState('');
  const [streamThinkingBuffer, setStreamThinkingBufferState] = useState('');
  const [streamThinkingBlocks, setStreamThinkingBlocksState] = useState<StreamingThinkingBlock[]>(
    [],
  );
  const [streamingSegments, setStreamingSegmentsState] = useState<ChatMessagePart[]>([]);
  const [reportedStreamUsage, setReportedStreamUsage] = useState<ChatBackendUsageSnapshot | null>(
    null,
  );
  const [streamError, setStreamError] = useState<string | null>(null);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [, setActiveStreamStartedAt] = useState<number | null>(null);
  const [, setActiveStreamFirstTokenLatencyMs] = useState<number | null>(null);
  const [, setLatestUpstreamSummary] = useState<UpstreamStreamSummary | null>(null);

  // ─── 流式写入合并 ────────────────────────────────────────────────
  // token 级 setter 统一走「每帧至多一次」的合并提交；同一状态的所有写入方
  // （stream consumer / snapshot reload / reveal 复位）都必须使用这一份 setter，
  // 绕过缓冲直接调用真实 setter 会与帧提交乱序（旧值覆盖新值）。
  const {
    setStreamBuffer,
    setStreamThinkingBuffer,
    setStreamThinkingBlocks,
    setStreamingSegments,
  } = useCoalescedStreamSetters({
    setStreamBuffer: setStreamBufferState,
    setStreamThinkingBuffer: setStreamThinkingBufferState,
    setStreamThinkingBlocks: setStreamThinkingBlocksState,
    setStreamingSegments: setStreamingSegmentsState,
  });

  // ─── composer ─────────────────────────────────────────────────────
  // 草稿按会话缓存：对话视图按 `key={sessionId}` 挂载，纯 `useState('')` 会让
  // 切会话（含「回到接待」）把用户打了一半的需求静默清掉。
  const { input, setInput } = useTeamComposerDraft(sessionId);

  // ─── 模型 + 设置 ──────────────────────────────────────────────────
  // team 端保留 provider / model 与模型思考等级；dialogueMode / yoloMode /
  // webSearchEnabled / manualAgentId 仍不参与 team 数据流。
  // 先 peek 一下未被消费的快照缓存，让 provider/model 在首帧就与会话元数据对齐
  // （实际消费在 useTeamConversationSnapshot 里发生）；避免缓存命中后仍短暂使用
  // 全局默认模型，或在后台刷新失败时用错模型发送消息。
  const initialSnapshotCacheScope = snapshotCacheScope?.trim() ? snapshotCacheScope : null;
  const [initialCachedSnapshotForProviders] = useState<TeamConversationSnapshotCacheEntry | null>(
    () =>
      initialSnapshotCacheScope && sessionId && enabled && token
        ? peekTeamConversationSnapshotCache(initialSnapshotCacheScope, sessionId)
        : null,
  );
  const cachedProviderModel = resolveTeamConversationProviderModel(
    initialCachedSnapshotForProviders?.sessionMetadata ?? null,
  );
  const [providers, setProviders] = useState<ChatSettingsProvider[]>([]);
  const [activeProviderId, setActiveProviderId] = useState<string>(
    cachedProviderModel?.providerId ?? defaults?.activeProviderId ?? '',
  );
  const [activeModelId, setActiveModelId] = useState<string>(
    cachedProviderModel?.modelId ?? defaults?.activeModelId ?? '',
  );
  const [thinkingEnabled, setThinkingEnabled] = useState(defaults?.thinkingEnabled ?? false);
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(
    defaults?.reasoningEffort ?? 'medium',
  );

  // ─── 滚动 ──────────────────────────────────────────────────────
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [hasPendingFollowContent, setHasPendingFollowContent] = useState(false);

  // ─── 多路 SSE 状态 ──────────────────────────────────────────────
  // multiAttachActive 必须在所有引用它的 effect（如轮询 effect）之前声明，
  // 否则 const 暂时性死区会导致 ReferenceError。
  // multiAttachActiveRef 是 ref 版本，供 callback 中同步读取。
  const multiAttachActiveRef = useRef(false);
  const [multiAttachActive, setMultiAttachActive] = useState(false);

  // ─── stream reveal + scroll manager ───────────────────────────────
  const { streamingRef, stoppingStreamRef, currentAssistantStreamMessageIdRef } = useStreamReveal(
    prefersReducedMotion,
    {
      setStreamBuffer,
      setStreamThinkingBuffer,
      setStreamThinkingBlocks,
      setStreamingSegments,
      setRecoveredStreamSnapshot: () => {
        // session-conversation v0.3 does not surface RecoveredActiveAssistantStream
        // outside the hook; this setter is a no-op so useStreamReveal can call it
        // during reset without crashing.
      },
      setStreaming,
      setStoppingStream,
      setActiveStreamStartedAt,
      setActiveStreamFirstTokenLatencyMs,
    },
  );

  const {
    messages,
    setMessages,
    subagentNotices,
    dispatchAnchors,
    childSessions,
    setChildSessions,
    sessionStateStatus,
    setSessionStateStatus,
    isSessionSnapshotReady,
    isSessionLoading,
    snapshotError,
    setSnapshotError,
    sessionTodos,
    pendingPermissions,
    setPendingPermissions,
    pendingQuestions,
    setPendingQuestions,
    runEvents,
    setRunEvents,
    roleLayer,
    substate,
    sessionMetadata,
    serverTotalTurnCount,
    isLoadingEarlier,
    reload,
    loadEarlierMessagesWithAnchor,
    recoveryActiveStream,
  } = useTeamConversationSnapshot({
    sessionId,
    gatewayUrl,
    token,
    enabled,
    snapshotPolling,
    snapshotCacheScope,
    streaming,
    multiAttachActive,
    streamingRef,
    scrollRegionRef,
    setActiveProviderId,
    setActiveModelId,
    setStreaming,
    setStoppingStream,
    setStreamBuffer,
    setStreamThinkingBuffer,
    setStreamThinkingBlocks,
    setStreamingSegments,
    setReportedStreamUsage,
    setStreamError,
    setInput,
    setShowScrollToBottom,
    setHasPendingFollowContent,
  });

  /**
   * 会话级上下文窗口挡位（模型弹层里的「自动压缩上下文」）。
   *
   * 真相源是会话 metadata（`contextWindowOverride`）：本字段只做本地镜像，
   * 用于弹层即时回显；写入成功后由 `handleContextWindowOverrideChange` 直接 set。
   * `undefined` = 本会话未覆盖 → 运行时回退到模型级配置 / 模型 preset。
   *
   * 与 chat 侧同契约：挡位是**会话级**设置，写会话 metadata，
   * 不再改 `user_settings.providers`（那是该用户下所有会话共享的默认值）。
   */
  const [sessionContextWindowOverride, setSessionContextWindowOverride] = useState<
    number | undefined
  >(undefined);
  useEffect(() => {
    const raw = sessionMetadata?.['contextWindowOverride'];
    setSessionContextWindowOverride(
      typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : undefined,
    );
  }, [sessionMetadata]);

  // ─── 派生 ────────────────────────────────────────────────────────
  const remoteSessionBusyState = useMemo<'running' | 'paused' | null>(() => {
    if (sessionStateStatus === 'running') return 'running';
    if (sessionStateStatus === 'paused') return 'paused';
    return null;
  }, [sessionStateStatus]);

  // ─── 状态疑似卡住时的恢复入口（与 chat 端共用同一套协议 hook） ─────────
  // team 会话的轮次常由后台成员 / 其他端驱动，所以「是否还有活跃流」必须读
  // `/recovery` 的 `activeStream` 快照，不能用本端 `streaming` 代替。
  const isPageActive = usePageActivation();

  const handleStaleRunningResync = useCallback(async () => {
    if (!sessionId || !token) {
      return;
    }
    try {
      // 无活跃流时该端点是纯状态修复（stopAnyInFlight + cancelPending + reconcile），
      // 把残留的 running / paused 收敛回 idle；有活跃流时等价于整会话停止。
      await createSessionsClient(gatewayUrl).stopActiveStream(token, sessionId);
    } catch (error) {
      toast(error instanceof Error ? error.message : '重新同步失败', 'error');
      return;
    }
    await reload();
  }, [gatewayUrl, reload, sessionId, token]);

  const staleRunningResync = useStaleRunningResync({
    // 与 chat 端同口径：传游标而不是布尔值。僵尸回合的 in-flight 占位仍在，
    // `/recovery` 会一直返回 activeStream，按「有没有活跃流」判定会让「重新同步」
    // 永不出现——而 team 的轮次本来就常由后台成员 / 其他端驱动，更需要这个出口。
    activeStreamLastSeq: recoveryActiveStream?.lastSeq ?? null,
    isPageActive,
    onResync: handleStaleRunningResync,
    pendingInteractionCount: pendingPermissions.length + pendingQuestions.length,
    sessionId,
    status: remoteSessionBusyState,
  });

  const visibleStreaming = useMemo(() => {
    return streaming || streamingSegments.length > 0 || streamBuffer.length > 0;
  }, [streaming, streamingSegments.length, streamBuffer.length]);

  const hiddenMessageCount = useMemo(() => {
    if (typeof serverTotalTurnCount !== 'number' || serverTotalTurnCount <= 0) {
      return 0;
    }
    const loadedUserTurnCount = messages.filter((message) => message.role === 'user').length;
    return Math.max(0, serverTotalTurnCount - loadedUserTurnCount);
  }, [messages, serverTotalTurnCount]);

  const { handleScroll: scrollManagerHandleScroll, scrollToBottom } = useScrollManager(
    {
      scrollRegionRef,
      bottomRef,
      pendingScrollFrameRef,
      contentColumnRef,
      editorPaneRef,
      textareaRef,
    },
    {
      setShowScrollToBottom,
      setHasPendingFollowContent,
    },
    {
      // team 会话身份 = 当前渲染的 sessionId：切换会话时重置滚动保持，
      // 流式 tick（buffer / streamingSegments 更新）不会改变它。
      sessionKey: sessionId,
      messagesLength: messages.length,
      visibleStreaming,
      visibleStreamBufferLength: streamBuffer.length,
      editorMode: false,
    },
    {
      onNearTop: () => {
        if (hiddenMessageCount > 0) {
          void loadEarlierMessagesWithAnchor();
        }
      },
      nearTopThreshold: 120,
      nearTopDebounceMs: 800,
    },
  );

  /**
   * `messages` 的 ref 镜像。
   *
   * 流层需要「读最新已提交消息」：① `tool_result` 判断该 `toolCallId` 是否已随
   * 某轮提交（避免续跑时插占位段）；② attach 时反推「已提交到第几轮」，抑制重放。
   * 传值闭包读到的是**渲染期快照**，而 attach 发生在 effect / 回调里，必须走 ref。
   */
  const messagesRef = useRef(messages);
  useEffect(() => {
    writeRefCurrent(messagesRef, messages);
  }, [messages]);

  const {
    activeStreamClientRequestId,
    startStream,
    stopStream,
    attachToSessionStream,
    submitInbound,
    replyPermission,
    replyQuestion,
  } = useTeamConversationStreaming({
    sessionId,
    token,
    gatewayUrl,
    enabled,
    enableWriters,
    effectiveAgentId,
    roleLayer,
    providers,
    activeProviderId,
    activeModelId,
    thinkingEnabled,
    reasoningEffort,
    multiAttachActive,
    sessionStateStatus,
    recoveryActiveStreamPresent: recoveryActiveStream !== null,
    childSessions,
    setChildSessions,
    setMessages,
    getMessages: () => messagesRef.current,
    setSessionStateStatus,
    setPendingPermissions,
    setPendingQuestions,
    setMultiAttachActive,
    setStreaming,
    setStoppingStream,
    setStreamBuffer,
    setStreamThinkingBuffer,
    setStreamThinkingBlocks,
    setStreamingSegments,
    setReportedStreamUsage,
    setStreamError,
    setActiveStreamStartedAt,
    setActiveStreamFirstTokenLatencyMs,
    setLatestUpstreamSummary,
    streamingRef,
    stoppingStreamRef,
    currentAssistantStreamMessageIdRef,
    reload,
  });

  const { loadProviders } = useTeamConversationProviders({
    token,
    gatewayUrl,
    enableWriters,
    defaults,
    providers,
    setProviders,
    setProvidersError,
    activeProviderId,
    setActiveProviderId,
    activeModelId,
    setActiveModelId,
    setThinkingEnabled,
    setReasoningEffort,
  });

  return {
    messages,
    subagentNotices,
    dispatchAnchors,
    setMessages,
    streaming,
    activeStreamClientRequestId,
    stoppingStream,
    streamBuffer,
    streamThinkingBuffer,
    streamThinkingBlocks,
    streamingSegments,
    reportedStreamUsage,
    streamError,
    setStreamError,
    snapshotError,
    setSnapshotError,
    providersError,
    setProvidersError,

    input,
    setInput,
    textareaRef,

    providers,
    setProviders,
    activeProviderId,
    setActiveProviderId,
    activeModelId,
    setActiveModelId,
    thinkingEnabled,
    setThinkingEnabled,
    reasoningEffort,
    setReasoningEffort,

    scrollRegionRef,
    contentColumnRef,
    bottomRef,
    showScrollToBottom,
    hasPendingFollowContent,
    isSessionLoading,

    sessionStateStatus,
    isSessionSnapshotReady,
    sessionTodos,
    pendingPermissions,
    setPendingPermissions,
    pendingQuestions,
    setPendingQuestions,
    runEvents,
    setRunEvents,
    roleLayer,
    substate,
    sessionMetadata,
    childSessions,

    remoteSessionBusyState,
    visibleStreaming,
    hiddenMessageCount,

    staleRunningResync: staleRunningResync.stale,
    onStaleRunningResync: staleRunningResync.resync,

    reload,
    loadEarlierMessages: loadEarlierMessagesWithAnchor,
    isLoadingEarlier,
    submitInbound,
    startStream,
    stopStream,
    attachToSessionStream,
    replyPermission,
    replyQuestion,
    sessionId,
    sessionContextWindowOverride,
    setSessionContextWindowOverride,
    loadProviders,
    onScroll: scrollManagerHandleScroll,
    scrollToBottom,
  };
}
