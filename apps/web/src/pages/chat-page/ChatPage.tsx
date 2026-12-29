import { SubagentProgressProvider } from '../../components/chat/subagent-progress.js';
import type { InputImageContent, SubagentNotice } from '@openAwork/shared';
import type { AttachmentItem } from '@openAwork/shared-ui';
import type {
  PendingPermissionRequest,
  Session,
  SessionRunQueueState,
  SessionTask,
} from '@openAwork/web-client';
import {
  createDispatchesClient,
  createQuestionsClient,
  createSessionsClient,
  createSshClient,
} from '@openAwork/web-client';
import type { CSSProperties } from 'react';
import React, {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useTransition,
} from 'react';
import { useLocation, useNavigate, useParams } from 'react-router';
import { useFileEditorContext } from '../../App.js';
import { usePageActivation } from '../../components/common/routing/CachedRouteOutlet.js';

import { ChatImageGenerationResultStrip } from '../../components/chat/image/ChatImageGenerationResultStrip.js';
import { sharedUiThemeVars } from '../../components/chat/session/ChatPageSections.js';
import type { MentionFileSearchFn } from '../../components/chat/composer/use-mention-file-search.js';
import {
  ComposerWorkspaceMenu,
  type ComposerSshConnectionSummary,
} from '../../components/chat/composer/ComposerWorkspaceMenu.js';
import type { WorkspaceBindingChipState } from '../../components/chat/session/ChatTopBar.js';
import { LatestAssistantMessageContext } from '../../components/chat/message/collapsible-assistant-content.js';
import { QuickTerminalPanel } from '../../components/chat/terminal/QuickTerminalPanel.js';

import { useChatSearch } from '../../components/chat/search/chat-search-overlay.js';

import { CompanionStage } from '../../components/chat/companion/companion-stage.js';
import { useAppendImageGenerationSummary } from './hooks/use-append-image-generation-summary.js';
import { useChatComposerShortcuts } from './hooks/use-chat-composer-shortcuts.js';
import { useChatPageWindowEvents } from './hooks/use-chat-page-window-events.js';
import { useTitlebarTabStreamingSync } from './hooks/use-titlebar-tab-streaming-sync.js';
import { useChatComposerActions } from './hooks/use-chat-composer-actions.js';
import { useChatImageResultSelection } from './hooks/use-chat-image-result-selection.js';
import { useChatPageCoreState } from './hooks/use-chat-page-core-state.js';
import { useSessionMetadataPersist } from './hooks/use-session-metadata-persist.js';
import { useSessionRecoveryPolling } from './hooks/use-session-recovery-polling.js';
import { useToolSettlementWatchdog } from './hooks/use-tool-settlement-watchdog.js';
import { useChatScrollSettleEffects } from './hooks/use-chat-scroll-settle-effects.js';
import { useChatSessionRuntimeView } from './hooks/use-chat-session-runtime-view.js';
import { useHistoryScrollAnchor } from './hooks/use-history-scroll-anchor.js';
import { useRollbackDerivedCleanup } from './hooks/use-rollback-derived-cleanup.js';
import { useMcpServerRetry } from './hooks/use-mcp-server-retry.js';
import { useProviderFastMode } from '../../hooks/chat/useProviderFastMode.js';
import { useRenderMessageActions } from './hooks/use-render-message-actions.js';
import { useEnsureMessageVisible } from './hooks/use-ensure-message-visible.js';
import { useSessionTurnIndex } from './hooks/use-session-turn-index.js';
import { toast } from '../../components/common/feedback/ToastNotification.js';
import WorkspacePickerModal from '../../components/common/modal/WorkspacePickerModal.js';
import SshWorkspacePickerModal from '../../components/common/modal/SshWorkspacePickerModal.js';
import type { SshWorkspaceSelection } from '../../components/common/modal/SshWorkspacePickerModal.js';
import { useWorkspacePickerSources } from '../../components/common/modal/use-workspace-picker-sources.js';
import { useCommandRegistry } from '../../hooks/command/useCommandRegistry.js';
import { useComposerWorkspaceCatalog } from '../../hooks/chat/useComposerWorkspaceCatalog.js';
import { useFileEditor } from '../../hooks/editor/useFileEditor.js';
import { useGatewayClient } from '../../hooks/gateway/useGatewayClient.js';
import { usePrefersReducedMotion } from '../../hooks/ui/usePrefersReducedMotion.js';
import { useAuthStore } from '../../stores/auth/auth.js';
import {
  resolveEffectiveTerminalPanelPosition,
  useLocalSavedWorkspacePaths,
  useUIStateStore,
} from '../../stores/ui/uiState.js';
import { loadSavedChatSessionDefaults } from '../../utils/chat/chat-session-defaults.js';
import {
  COMPOSER_REFERENCE_EVENT_NAME,
  isComposerReferenceEvent,
} from '../../utils/chat/composer-reference-events.js';
import { logger } from '../../utils/log/logger.js';
import { writeRefCurrent } from '../../utils/ref/ref-current.js';

import {
  requestCurrentSessionRefresh,
  requestSessionListRefresh,
} from '../../utils/session/session-list-events.js';
import { subscribeSessionDialogueModeSwitch } from '../../utils/session/dialogue-mode-events.js';
import { subscribeSessionStreamResumeAttach } from '../../utils/session/session-stream-resume-events.js';

import { UNBOUND_WORKSPACE_LABEL } from '../../utils/session/session-grouping.js';
import {
  SESSION_RECOVERY_CHILD_TURN_LIMIT,
  SESSION_RECOVERY_MESSAGE_LIMIT,
  fetchSessionRecoveryOnce,
} from '../../utils/session/session-recovery-flight.js';
import { getPathBasename } from '../../utils/workspace-path.js';
import { useLinkPreviewRequest } from '../../utils/preview/use-link-preview-request.js';
import { isTauriRuntime, pickDesktopFolder } from '../../utils/gateway/desktop-gateway.js';

import { ChatEditorPane } from './panels/chat-editor-pane.js';
import {
  collapseFusionWorkspaceToPanel,
  promoteFusionWorkspaceTab,
} from './panels/fusion-workspace-promotion.js';
import { WorkspaceFileTreePanel } from '../../components/layout/sidebar/WorkspaceFileTreePanel.js';
import {
  buildQueuedComposerScopeKey,
  buildRightPanelStateFromSessionSnapshot,
  prepareSessionRecoveryState,
} from './conversation/render/chat-page-utils.js';
import { ChatRightPanel } from './panels/chat-right-panel.js';
import { useBackgroundTaskPanel } from './panels/use-background-task-panel.js';

import { applyContextWindowOverride } from '../../components/conversation-runtime/messages/context-usage.js';
import { collectSubagentNotices } from '../../components/conversation-runtime/messages/subagent-notices.js';
import { subscribeStartDispatch } from '../../utils/session/dispatch-events.js';
import type { ChatRenderDispatchGroup } from '../../components/chat/message/chat-message-group-list.js';

import { type SessionTodoItem } from '../../components/conversation-runtime/session/session-runtime.js';

import {
  buildSubAgentRunItems,
  isActiveStatus,
  SubAgentRunList,
} from './panels/sub-agent-run-list.js';
import { BatchStopSubAgentsControl } from './panels/batch-stop-sub-agents-control.js';
import { BackgroundTaskQuickChip } from './panels/background-task-quick-chip.js';

import {
  buildUserHistoryJumpItems,
  buildUserHistoryJumpItemsFromTurns,
  UserHistoryJumpList,
} from './history/user-history-jump-list.js';
import {
  isAssistantReplyMessage,
  MENTION_SEARCH_LIMIT,
  reconcileSnapshotChatMessages,
  type WorkspaceFileMentionItem,
} from '../../components/conversation-runtime/messages/support.js';
import {
  buildTaskToolRuntimeLookup,
  buildTerminalTaskSyncMarker,
  resolveTaskToolRuntimeSnapshot,
} from './conversation/render/task-tool-runtime.js';
import {
  mergePendingQuestion,
  selectPendingQuestionForRequest,
} from './conversation/render/select-pending-question.js';
import { useChatTodoController } from '../../components/conversation-runtime/views/todo-bar.js';

import { useAssistantMessageProcessing } from './conversation/snapshot/use-assistant-message-processing.js';
import { useChatDataLoaders } from './conversation/data/use-chat-data-loaders.js';

import { useChatImageGeneration } from './hooks/use-chat-image-generation.js';
import { useWebSearchAvailable } from './hooks/use-web-search-available.js';
import {
  type HistoryEditPrompt,
  type RetryPrompt,
  useChatMessageActions,
} from './hooks/use-chat-message-actions.js';
import { useChatBranchSession } from './hooks/use-chat-branch-session.js';
import { useChatRenderData } from './conversation/render/use-chat-render-data.js';

import { useChatRetryAndEdit } from './hooks/use-chat-retry-and-edit.js';
import { useChatStopActiveMessage } from './hooks/use-chat-stop-active-message.js';
import { useChatStopChildSessions } from './hooks/use-chat-stop-child-sessions.js';
import { useChildSessionSelection } from './hooks/use-child-session-selection.js';
import { runEnsureSession } from './hooks/run-ensure-session.js';
import { runSendMessage } from './hooks/run-send-message.js';
import { useChatPageDerivations } from './hooks/use-chat-page-derivations.js';
import { runSessionAttachEffect } from './hooks/run-session-attach-effect.js';
import { runChatSessionSwitchEffect } from './hooks/run-chat-session-switch-effect.js';
import { useChatUiActions } from './hooks/use-chat-ui-actions.js';
import { useChatFileOpen } from './hooks/use-chat-file-open.js';
import { useCreatedWorkspaceSelection } from './hooks/use-created-workspace-selection.js';
import {
  resolveBrowserPreviewScopeKey,
  resolveChatUiWorkspaceScope,
  useChatUiState,
} from './hooks/use-chat-ui-state.js';
import { useProviderModelInfo } from './conversation/settings/use-provider-model-info.js';
import { useScrollManager } from '../../components/conversation-runtime/scroll/use-scroll-manager.js';
import {} from '../../components/conversation-runtime/scroll/scroll-anchor.js';
import { useSessionContentArtifacts } from './conversation/snapshot/use-session-content-artifacts.js';
import { useSessionTerminals } from '../../components/conversation-runtime/terminals/use-session-terminals.js';

import { useSessionSettingsCallbacks } from './conversation/settings/use-session-settings-callbacks.js';
import {
  shouldAdoptSessionModelSelectionDefaults,
  type ModelSelectionSource,
} from './conversation/settings/model-selection-source.js';
import { useSessionSidebarRunState } from './conversation/snapshot/use-session-sidebar-run-state.js';
import { useSessionSnapshotLoader } from './conversation/snapshot/use-session-snapshot-loader.js';
import { useSessionHistoryLoader } from './conversation/snapshot/use-session-history-loader.js';
import { useStaleRunningResync } from '../../components/conversation-runtime/session/use-stale-running-resync.js';

import { useStreamAttachRetry } from '../../components/conversation-runtime/attach/use-stream-attach-retry.js';
import { normalizeChatThinkingState } from '../../utils/chat/resolve-chat-thinking-request.js';
import { createInitialChatRightPanelState, getToolCallCards } from './state/chat-stream-state.js';
import {
  DIALOGUE_MODE_OPTIONS,
  type DialogueMode,
  getDefaultAgentForDialogueMode,
} from '../../utils/chat/dialogue-mode.js';
import { useDialogueModeSwitch } from './mode/use-dialogue-mode-switch.js';
import { useDisplayPreferencesStore } from '../../stores/settings/display-preferences.js';

import { CommandPalette, useCommandPalette } from '../../components/chat/misc/command-palette.js';
import { PromptTemplatePanel } from '../../components/chat/misc/prompt-template-panel.js';
import { useMessageMultiSelect } from '../../components/chat/message/message-multi-select.js';
import { useBookmarkStore } from '../../stores/chat/bookmarks.js';
import { useChatPageShortcuts } from './hooks/use-chat-page-shortcuts.js';
import { useChatConversationViewProps } from './conversation/use-chat-conversation-view-props.js';
import { usePendingMemoryProposals } from './hooks/use-pending-memory-proposals.js';
import { MemoryProposalCardStack } from '../../components/chat/misc/memory-proposal-card.js';
import { ClassicChatRegion } from './layout/ClassicChatRegion.js';
import { FusionChatRegion } from './layout/FusionChatRegion.js';
import { TerminalPanel } from './panels/TerminalPanel.js';
import { SessionPanelFrame } from './panels/SessionPanelFrame.js';
import { FusionDockedSidePanel } from './panels/FusionDockedSidePanel.js';
import type { FusionContextRuntimeSummary } from './panels/FusionContextTab.js';
import { FusionChatMainShell } from './layout/FusionChatMainShell.js';
import {
  resolveFusionSidePanelPresentation,
  useFusionChatLayout,
} from './layout/use-fusion-chat-layout.js';
import { useFusionDockedPanelViewport } from './layout/use-fusion-docked-panel-viewport.js';
import { useMobileViewport } from './layout/use-mobile-viewport.js';
import { resolveClassicConversationLayoutState } from './layout/conversation-layout-state.js';
import { resolveTerminalsSyncEnabled } from './layout/terminal-sync-visibility.js';
import { FusionMobileBottomPanel } from './panels/FusionMobileBottomPanel.js';
import { MobileSessionSwitcherSheet } from './panels/MobileSessionSwitcherSheet.js';
import { useFusionWorkspaceBrowserSurface } from './panels/use-fusion-workspace-browser-surface.js';
import { useOpenFusionBrowserPreview } from './hooks/use-fusion-browser-preview.js';
import { useMobileReviewPanelCollapse } from './hooks/use-mobile-review-panel-collapse.js';

const DEFAULT_VISIBLE_MESSAGE_COUNT = 20;

type SplitStyle = {
  readonly flex: number;
  readonly minHeight: CSSProperties['minHeight'];
  readonly minWidth: CSSProperties['minWidth'];
  readonly display: CSSProperties['display'];
  readonly overflow: CSSProperties['overflow'];
  readonly '--split-pos': string;
};
const INITIAL_TURN_LIMIT = SESSION_RECOVERY_MESSAGE_LIMIT;

/**
 * 刷新模型目录的统一包装：置 busy → try → catch 交给 `onError` → finally 清 busy。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句，本组件这处
 * try 会让整个组件脱靶（实测）。语义逐字照搬。
 */
async function runProviderCatalogRefreshOnce(ctx: {
  onStart: () => void;
  onError: (error: unknown) => void;
  onFinally: () => void;
  run: () => Promise<void>;
}): Promise<void> {
  ctx.onStart();
  try {
    await ctx.run();
  } catch (error) {
    ctx.onError(error);
  } finally {
    ctx.onFinally();
  }
}

// 会话级挡位的叠加逻辑已下沉到 `conversation-runtime/messages/context-usage.ts`
// 的 `applyContextWindowOverride`（chat / team 共用同一份，避免口径分叉）。

/**
 * 从对话里发起一次派工。
 *
 * 必须留在模块级：函数内含 `try/catch`，写进组件会让整个 ChatPage 退出
 * React Compiler 优化（`try` 内的条件分支属编译器能力缺口）。
 *
 * `originSessionId` 是本函数存在的意义：建单成功后网关会往该会话注入一条锚点
 * 消息，计划卡因此出现在**当前对话**里，而不是只能去总览页看。
 */
async function runStartDispatchOnce(ctx: {
  gatewayUrl: string;
  token: string | null;
  sessionId: string | null;
  request: string;
  onSettled: (message: string, tone: 'success' | 'error') => void;
}): Promise<void> {
  if (!ctx.token || !ctx.sessionId) {
    ctx.onSettled('先在某个会话里发起派工。', 'error');
    return;
  }
  const request = ctx.request.trim();
  if (request.length === 0) {
    ctx.onSettled('先在输入框里写下要派工的需求。', 'error');
    return;
  }
  try {
    const detail = await createDispatchesClient(ctx.gatewayUrl).createDraft(ctx.token, {
      request,
      excerpt: '',
      originSessionId: ctx.sessionId,
    });
    ctx.onSettled(`已拆成 ${detail.draftItems.length} 件事，确认后开始并行执行。`, 'success');
  } catch (error) {
    ctx.onSettled(error instanceof Error ? error.message : '派工创建失败。', 'error');
  }
}

export default function ChatPage() {
  const routeParams = useParams<{ sessionId: string }>();
  const sessionId = routeParams.sessionId;
  const location = useLocation();
  const navigate = useNavigate();
  const pageActivation = usePageActivation();
  const isPageActive = pageActivation;
  const token = useAuthStore((s) => s.accessToken);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const {
    activateSessionView,
    activeModelId,
    activePendingQuestion,
    activeProviderId,
    activeSessionRef,
    activeStreamFirstTokenLatencyMs,
    activeStreamRoundStartedAt,
    activeStreamStartedAt,
    activeStreamStartedAtRef,
    armHistoryAnchor,
    armHistoryAnchorImplRef,
    attachAttemptWindowRef,
    attachProgressRef,
    attachTerminalReloadRef,
    companionBuddyTriggerText,
    companionComposerActivity,
    companionInputFlags,
    currentAssistantStreamMessageIdRef,
    currentLoadedSessionIdRef,
    currentSessionId,
    currentSessionViewRef,
    currentUserDisplayName,
    currentUserEmail,
    dialogueMode,
    firstVisibleMessageIdRef,
    handleInlineQuestionCustomInput,
    handleToggleMessageRating,
    hasAppliedSavedImageDefaultsRef,
    hasPendingFollowContent,
    hasSessionToken,
    hiddenMessageCountRef,
    historyAnchorRestoreCancelRef,
    idleSeconds,
    inlinePermissionPendingDecision,
    inlineQuestionAnswers,
    inlineQuestionCustomInputs,
    inlineQuestionReplyError,
    inlineQuestionReplyStatus,
    input,
    isCurrentSessionRequest,
    isCurrentSessionView,
    isMessagesOwnerResolved,
    isSessionLoading,
    isSnapshotSyncPending,
    lastAnchorMessageIdRef,
    lastAttachAttemptTimestampRef,
    lastParentTaskSyncMarkerRef,
    latestUpstreamSummary,
    loadEarlierMessagesRef,
    manualAgentId,
    messageRatings,
    messages,
    messagesRef,
    messagesOwnerSessionIdRef,
    modelPrices,
    pendingBootstrapSessionRef,
    pendingHistoryAnchor,
    pendingMessageScroll,
    pendingPermissions,
    pendingQuestions,
    pendingSessionNormalizeTimeoutRef,
    pendingSnapshotNewMessageCount,
    pendingStreamRevealFrameRef,
    permissionMode,
    previousRouteSessionIdRef,
    providers,
    providersRefreshing,
    reasoningEffort,
    recoveredStreamSnapshot,
    recoveryActiveStream,
    replyInlineQuestion,
    reportedStreamUsage,
    reportedStreamUsageRef,
    requestMessageScroll,
    resetStreamState,
    resolveInlinePermissionActions,
    reviewRefreshRevision,
    rightPanelState,
    rightPanelStateRef,
    savedChatDefaultsRef,
    scheduleStreamReveal,
    serverTotalTurnCount,
    sessionReloadNonce,
    sessionStateStatus,
    sessionSwitchTokenRef,
    sessionViewCache,
    setActiveModelId,
    setActiveProviderId,
    setActiveStreamFirstTokenLatencyMs,
    setActiveStreamRoundStartedAt,
    setActiveStreamStartedAt,
    setCompanionComposerActivity,
    setCurrentSessionId,
    runCodeDisabled,
    setDialogueMode,
    setRunCodeDisabled,
    setHasPendingFollowContent,
    setInput,
    setIsSessionLoading,
    setIsSnapshotSyncPending,
    setLatestUpstreamSummary,
    setManualAgentId,
    setMessageRatings,
    setMessages,
    setMessagesOwnerSessionId,
    setPendingHistoryAnchor,
    setPendingMessageScroll,
    setPendingPermissions,
    setPendingQuestions,
    setPendingSnapshotNewMessageCount,
    setPermissionMode,
    setProviders,
    setProvidersRefreshing,
    setReasoningEffort,
    setRecoveredStreamSnapshot,
    setRecoveryActiveStream,
    setReportedStreamUsage,
    setReviewRefreshRevision,
    setRightPanelState,
    setServerTotalTurnCount,
    setSessionReloadNonce,
    setSessionStateStatus,
    setStoppingStream,
    setStreamBuffer,
    setStreamError,
    setStreaming,
    setStreamingSegments,
    setStreamThinkingBlocks,
    setStreamThinkingBuffer,
    setThinkingEnabled,
    setVisibleMessageCount,
    setWebSearchEnabled,
    stoppingStream,
    stoppingStreamRef,
    streamBuffer,
    streamBufferRef,
    streamFrameHandleRef,
    streamError,
    streaming,
    streamingRef,
    streamingSegments,
    streamingSegmentsRef,
    streamRevealNextAllowedAtRef,
    streamRevealTargetCodePointsRef,
    streamRevealTargetRef,
    streamRevealVisibleCodePointCountRef,
    streamRevealVisibleRef,
    streamThinkingBlocks,
    streamThinkingBlocksRef,
    streamThinkingBuffer,
    thinkingEnabled,
    toggleInlineQuestionOption,
    visibleMessageCount,
    webSearchEnabled,
    workspace,
    yoloMode,
  } = useChatPageCoreState({ gatewayUrl, routeSessionId: sessionId, token });

  // When a `question_asked` event arrives mid-stream, the stream chunk only
  // carries `requestId`/`toolName`/`title` — not the full `questions` array
  // with selectable options that InlineQuestionPanel needs to render (and its
  // submit button). Fetch the full pending question detail and merge it into
  // `pendingQuestions` so the inline answer panel (incl. its 提交/确认 button)
  // appears without waiting for a page reload / recovery snapshot.
  const loadPendingQuestionForSession = useCallback(
    async (targetSessionId: string, requestId: string) => {
      if (!token || !targetSessionId) {
        return;
      }
      try {
        const pending = await createQuestionsClient(gatewayUrl).listPending(token, targetSessionId);
        const match = selectPendingQuestionForRequest(pending, requestId);
        if (!match) {
          return;
        }
        setPendingQuestions((previous) => mergePendingQuestion(previous, match));
      } catch {
        // Non-fatal: the global Layout question prompt and recovery snapshot
        // remain as fallbacks. Surfacing a toast here would be noisy mid-stream.
      }
    },
    [gatewayUrl, token, setPendingQuestions],
  );

  /**
   * 手机端「会话」切换面板是否展开。
   *
   * 刻意**不**进 `useUIStateStore`：它是纯瞬态的浮层。持久化下来会让用户下次进页面
   * 就被一块盖住对话的面板挡住（与 `reviewPanelOpened` 不同 —— 那个是用户对面板
   * 开合的长期偏好）。切会话 / 切 tab / 打开侧面板都会主动收起它。
   */
  const [sessionSwitcherOpen, setSessionSwitcherOpen] = useState(false);
  const [childSessions, setChildSessions] = useState<Session[]>([]);
  const [selectedChildSessionId, setSelectedChildSessionId] = useState<string | null>(null);
  /**
   * 子代理完成通知（网关注入的 `role: 'synthetic'` 消息）。
   *
   * 与 `messages` 同源解析但走独立通道：`normalizeChatMessages` 会把 synthetic
   * 排除在 transcript 之外（它不是用户输入），因此通知由渲染层按时间位置
   * 插入消息群组之间（`ChatRenderGroup` 的 `subagent-notice` 变体）。
   */
  const [subagentNotices, setSubagentNotices] = useState<SubagentNotice[]>([]);
  /**
   * 派工锚点卡群组。
   *
   * 与 `subagentNotices` 并列：两者都是从前端**原始消息行**派生、无法从
   * `ChatMessage[]` 重建的叠加层（synthetic 行在归一化时被丢弃）。
   */
  const [dispatchAnchors, setDispatchAnchors] = useState<ChatRenderDispatchGroup[]>([]);
  const [sessionTodos, setSessionTodos] = useState<SessionTodoItem[]>([]);
  // 待办控制器：在 ChatPage 创建一份，让 ChatTopBar 内嵌 todo slot 与
  // SessionConversationView 内的浮层共享展开状态、避免双份 state。
  const todoController = useChatTodoController(sessionTodos);
  const todoDetailsId = useId();
  const [sessionTasks, setSessionTasks] = useState<SessionTask[]>([]);
  const {
    stoppingSubAgentIds,
    stoppingAllSubAgents,
    handleStopChildSession,
    handleStopAllChildSessions,
  } = useChatStopChildSessions({
    currentSessionId,
    gatewayUrl,
    token,
    requestSessionListRefresh,
  });
  const devServerDetectedTerminalIdsRef = useRef<Set<string>>(new Set());
  /**
   * `pendingPermissions` 的 ref 镜像：供 `/status`、`/recovery` 快照在请求发起时
   * 记录当时的待审批 id 集合，响应回来只移除「发起时就存在、响应里已消失」的条目，
   * 避免旧快照清掉请求期间新到达的权限（浮窗一闪而过）。
   */
  const pendingPermissionsRef = useRef<PendingPermissionRequest[]>([]);
  useEffect(() => {
    pendingPermissionsRef.current = pendingPermissions;
  }, [pendingPermissions]);
  const [isSessionSnapshotReady, setIsSessionSnapshotReady] = useState(false);
  const sessionMetadataDirtyRef = useRef(false);
  const draftThinkingOverrideRef = useRef(false);
  const sessionRestoredFromCacheRef = useRef(false);
  const [showSkeletonAfterDelay, setShowSkeletonAfterDelay] = useState(false);
  const skeletonDelayTimerRef = useRef<number | null>(null);
  const [historyEditPrompt, setHistoryEditPrompt] = useState<HistoryEditPrompt | null>(null);
  const [retryPrompt, setRetryPrompt] = useState<RetryPrompt | null>(null);
  const [, startSessionSwitchTransition] = useTransition();
  const [sessionModesHydrated, setSessionModesHydrated] = useState(false);
  /**
   * 会话级上下文窗口挡位（模型弹层里的「自动压缩上下文」）。
   *
   * `undefined` = 本会话未覆盖，运行时回退到模型级配置（设置页里的
   * `contextWindowOverride`）/ 模型 preset。持久化走会话 metadata（
   * `contextWindowOverride`），与模型级配置分属两个作用域——在某个会话里
   * 调挡位不再影响其它用同一模型的会话。
   */
  const [sessionContextWindowOverride, setSessionContextWindowOverride] = useState<
    number | undefined
  >(undefined);
  const [sessionMetadataDirty, setSessionMetadataDirty] = useState(false);
  /**
   * 只读来源标识（「渠道：飞书」/「定时任务」）；非来源会话为 null。
   *
   * 来源会话（`metadata.source` 为 channel / cron）没有「澄清 / 编程 / 程序员」对话
   * 模式——其模式与工具面由来源侧配置决定，故顶栏必须用只读 chip 取代三模式切换器，
   * 且 `buildSessionMetadata` 不得写入 `dialogueMode`（见 utils/session/session-origin）。
   */
  const [sessionOriginBadge, setSessionOriginBadge] = useState<string | null>(null);
  /**
   * 对话模式控件是否已可交互：已有会话路由但 metadata 尚未水合时为 false。
   *
   * 与 `sessionBindingPending`（use-provider-model-info）同一窗口判定。这一窗口内
   * `dialogueMode` 还只是「用户默认值」这个假值，渲染出的切换器对来源会话既显示错误
   * 模式又是可写的；无会话的草稿态下本地模式就是真值，故不设限。
   * 刻意声明在 `useChatPageShortcuts` 之前：声明前访问会让 React Compiler 放弃优化整个
   * ChatPage。
   */
  const dialogueModeReady = !sessionId || sessionModesHydrated;
  const [workspaceFileItems, setWorkspaceFileItems] = useState<WorkspaceFileMentionItem[]>([]);
  const sessionModelSelectionSourceRef = useRef<ModelSelectionSource | null>(null);

  // ─── Enhanced chat operations state ───────────────────────────────────────
  const [showTemplatePanel, setShowTemplatePanel] = useState(false);
  const bookmarkStore = useBookmarkStore();
  const multiSelect = useMessageMultiSelect();

  const lastPersistedSessionMetadataSnapshotRef = useRef<string | null>(null);
  const composerCommandDescriptors = useCommandRegistry('composer');
  const prefersReducedMotion = usePrefersReducedMotion();
  const navigateToHome = useUIStateStore((s) => s.navigateToHome);
  const navigateToSession = useUIStateStore((s) => s.navigateToSession);
  const layoutMode = useUIStateStore((s) => s.workbenchLayoutMode);
  const reviewPanelOpened = useUIStateStore((s) => s.reviewPanelOpened);
  const setReviewPanelOpened = useUIStateStore((s) => s.setReviewPanelOpened);
  const fusionDockSplitPos = useUIStateStore((s) => s.fusionDockSplitPos);
  const terminalPanelOpened = useUIStateStore((s) => s.terminalPanelOpened);
  const setTerminalPanelOpened = useUIStateStore((s) => s.setTerminalPanelOpened);
  const toggleTerminalPanelOpened = useUIStateStore((s) => s.toggleTerminalPanelOpened);
  const terminalPanelMaximized = useUIStateStore((s) => s.terminalPanelMaximized);
  const terminalPanelPosition = useUIStateStore((s) => s.terminalPanelPosition);
  // 最大化只在面板可见时折叠工作台行：面板收起后如果仍然折叠，聊天区会凭空消失；
  // 重新展开时 store 的瞬态标记还在，面板会自动回到最大化。
  const terminalMaximizedForLayout = terminalPanelMaximized && terminalPanelOpened;
  const sidePanelActiveTab = useUIStateStore((s) => s.sidePanelActiveTab);
  const setSidePanelActiveTab = useUIStateStore((s) => s.setSidePanelActiveTab);
  const resetBrowserPreviewView = useUIStateStore((s) => s.resetBrowserPreviewView);
  const chatView = useUIStateStore((s) => s.chatView);
  const workspaceTreeVersion = useUIStateStore((s) => s.workspaceTreeVersion);
  const selectedWorkspacePath = useUIStateStore((s) => s.selectedWorkspacePath);
  const setSelectedWorkspacePath = useUIStateStore((s) => s.setSelectedWorkspacePath);
  const addSavedWorkspace = useUIStateStore((s) => s.addSavedWorkspace);
  const savedWorkspacePaths = useLocalSavedWorkspacePaths();
  const setFileTreeRootPath = useUIStateStore((s) => s.setFileTreeRootPath);
  const selectedSshConnectionId = useUIStateStore((s) => s.selectedSshConnectionId);
  const setSelectedSshConnectionId = useUIStateStore((s) => s.setSelectedSshConnectionId);
  const setActiveSessionWorkspace = useUIStateStore((s) => s.setActiveSessionWorkspace);
  // 工作区文件读取身份（瞬态 slice）：会话切换时写入，卸载时清空。
  const setReadIdentity = useUIStateStore((s) => s.setReadIdentity);
  const clearReadIdentity = useUIStateStore((s) => s.clearReadIdentity);
  const setLastChatPath = useUIStateStore((s) => s.setLastChatPath);
  const resetToWelcomeSignal = useUIStateStore((s) => s.resetToWelcomeSignal);
  const consumeResetToWelcomeSignal = useUIStateStore((s) => s.consumeResetToWelcomeSignal);
  const isFusionLayout = layoutMode === 'fusion';
  const canDockFusionSidePanel = useFusionDockedPanelViewport();
  const isMobileViewport = useMobileViewport();
  // 移动端面板是「临时查看」语义：不继承桌面持久化下来的停靠偏好，否则一进
  // 会话就被 65vh 面板 + 全屏遮罩盖住对话区（跨断点 / 跨端时尤其明显）。
  useMobileReviewPanelCollapse({ isMobileViewport, setReviewPanelOpened });
  // 窄视口必须降级为底部渲染（与 TerminalPanel 共用同一个判据），否则外壳会按
  // 持久化的侧停靠切进横向分栏，而面板自己已经退回底部抽屉。
  // 收起时不切横向分栏：收起态是横跨整宽的 rail，落到行布局里会变成一条不可用的竖条；
  // 与 terminalMaximizedForLayout 同一条「面板可见才让外壳改布局」的原则。
  const terminalPositionForLayout = terminalPanelOpened
    ? resolveEffectiveTerminalPanelPosition(terminalPanelPosition, isMobileViewport)
    : 'bottom';

  // sidebar / viewport / overlay 自愈 + 整个 UI 状态域 — 抽到 useChatUiState。
  // 参见 docs/architecture/chat-page-split-plan.md 域 D。
  const { openRef, setAvailable: setFileEditorAvailable } = useFileEditorContext();
  const effectiveWorkingDirectory = currentSessionId
    ? workspace.workingDirectory
    : selectedWorkspacePath;
  // 文件浏览根：已绑定时与 effectiveWorkingDirectory 相同；未绑定的普通会话
  // 回退到默认工作区（`~/Documents/OpenAWork`，由 useWorkspace 异步解析），让
  // 文件树 / @ 引用在无工作区会话里也能浏览 Agent 创建的文件。绑定 chip 与
  // 编辑器作用域仍使用 effectiveWorkingDirectory（未绑定语义不变）。
  const fileBrowseRoot = effectiveWorkingDirectory ?? workspace.fallbackWorkspacePath;
  // `@ssh:` 只绑定连接、没有远端工作目录时 workingDirectory 为 null，但网关会按
  // 会话绑定解析远端基准目录（$HOME）。这里用 '/' 占位让检索请求照常发出——
  // 带 sessionId 的 SSH 分支会忽略客户端 path，只认服务端解析出的 baseDir。
  const mentionSearchRoot =
    fileBrowseRoot ?? (currentSessionId && workspace.sshConnectionId ? '/' : null);
  // 编译器把「hook 返回对象上的方法调用」推断为整个对象依赖(workspace),与源码里更
  // 具体的 workspace.searchFileIndex 不匹配,会放弃优化整个 ChatPage。先取成局部量即可
  // 精确对应(useWorkspace 内该方法为 useCallback,引用身份与原先完全一致)。
  const { searchFileIndex } = workspace;
  const searchMentionFiles = useMemo<MentionFileSearchFn>(
    () => (query, signal, options) =>
      mentionSearchRoot
        ? searchFileIndex(mentionSearchRoot, {
            query,
            limit: MENTION_SEARCH_LIMIT,
            signal,
            ...(options?.refresh ? { refresh: true } : {}),
            // SSH 会话必须带上身份，网关才能解析远端工作区，否则 Windows 网关
            // 会直接拒绝 POSIX 路径。已有会话传当前会话 id（网关沿父会话链找
            // 连接）；草稿态尚无会话，只能传草稿选中的 SSH 连接 id。
            ...(currentSessionId
              ? { sessionId: currentSessionId }
              : { sshConnectionId: selectedSshConnectionId }),
          })
        : Promise.resolve({ files: [], directories: [] }),
    [currentSessionId, mentionSearchRoot, selectedSshConnectionId, searchFileIndex],
  );
  const uiWorkspaceScope = resolveChatUiWorkspaceScope(effectiveWorkingDirectory, currentSessionId);
  // 浏览器预览按会话隔离：不同会话（哪怕同一工作区）各有自己的预览 URL / 标签历史。
  const browserScopeKey = resolveBrowserPreviewScopeKey(currentSessionId);

  // SSH 工作区文件读取身份：读取消费方（文件编辑器 / 预览）不带会话上下文，
  // 只能从这里读瞬态身份，所以会话 / 草稿远程选择一变就同步写入。
  // - 已有会话：传 sessionId，网关沿父会话链解析 SSH 绑定；
  // - 草稿态：传草稿选中的 sshConnectionId；
  // - 已有会话**仍**保留 sshConnectionId 作为回退：会话的 SSH 绑定可能解析为
  //   unbound（历史会话 / 绑定未落库），此时网关会回落到本地路径校验，把远端
  //   POSIX 路径判成跨主机不可访问而拒绝。消费方据此改用连接身份重试远端读取，
  //   见 utils/file/preview-read-identity.ts。
  // - remote 只是提示位，不参与请求参数。
  //
  // `workspaceRoot` 必须写「实际浏览根」而不是 `effectiveWorkingDirectory`：未绑定
  // 工作区的会话浏览的是默认工作区回退根，此时 `effectiveWorkingDirectory` 为 null。
  // 读取消费方拿不到边界根时，网关的 `isLocalWorkspaceRoot` 判不了本地，一个绑过
  // SSH 连接（但没设远端目录）的会话就会把网关本机路径当远端路径去开 SFTP ——
  // 2026-11-28 排障包里 69 条 `/workspace/file`、`/workspace/tree` 501 即此。
  useEffect(() => {
    setReadIdentity({
      sessionId: currentSessionId ?? null,
      sshConnectionId: currentSessionId
        ? (workspace.sshConnectionId ?? selectedSshConnectionId ?? null)
        : (selectedSshConnectionId ?? null),
      workspaceRoot: fileBrowseRoot ?? null,
      remote: Boolean(workspace.sshConnectionId) || Boolean(selectedSshConnectionId),
    });
  }, [
    currentSessionId,
    fileBrowseRoot,
    selectedSshConnectionId,
    workspace.sshConnectionId,
    setReadIdentity,
  ]);

  // 卸载（离开 ChatPage）时清空身份：它是会话级瞬态状态，不能留给下一个页面。
  useEffect(
    () => () => {
      clearReadIdentity();
    },
    [clearReadIdentity],
  );
  const ui = useChatUiState({
    effectiveWorkingDirectory,
    uiWorkspaceScope,
    browserPreviewScopeKey: browserScopeKey,
  });
  const {
    // 右侧面板
    rightTab,
    setRightTab,
    rightOpen,
    setRightOpen,
    rightOpenRef,
    // 工具过滤 / MCP
    toolFilter,
    setToolFilter,
    mcpServers,
    setMcpServers,
    // 编辑器模式 / 分屏 / 保存
    editorMode,
    setEditorMode,
    editorFullScreen,
    setEditorFullScreen,
    splitPos,
    setSplitPos,
    splitDragging,
    splitContainerRef,
    editorPaneRef,
    saving,
    setSaving,
    // editor pane tab / 浏览器预览(workspace-keyed)
    editorPaneTab,
    setEditorPaneTab,
    browserPreviewUrl,
    setBrowserPreviewUrl,
    // 快捷终端
    quickTerminalOpen,
    setQuickTerminalOpenForWorkspace,
    // 弹窗 / 信号
    companionPanelSignal,
    bumpCompanionPanelSignal,
    // 滚动
    isNarrowViewport,
    bottomRef,
    contentColumnRef,
    scrollRegionRef,
    textareaRef,
    pendingScrollFrameRef,
    showScrollToBottom,
    setShowScrollToBottom,
  } = ui;

  /**
   * 文件内容宿主此刻是否真的在屏幕上：分屏 / 全屏编辑器（`editorMode` 且停在代码 tab），
   * 或侧面板停在代码 / 文件 tab 且面板已打开（桌面看 `rightOpen`，移动端看底部面板）。
   *
   * `EditorBrowserWorkspace` 是 keep-alive 常驻挂载的（隐藏只靠 CSS `width: 0` +
   * `aria-hidden`），**挂载 ≠ 可见**。`useFileEditor` 的「恢复上次打开的文件」会逐个发
   * `GET /workspace/file`，必须用这个判据门控：否则进会话就把上次打开的文件全预读一遍，
   * 哪怕用户根本没打开面板（线上观察到的 `AGENTS.md` 预读即此）。
   */
  const fileContentVisible =
    (editorMode && editorPaneTab === 'code') ||
    ((isMobileViewport ? reviewPanelOpened : rightOpen) &&
      (sidePanelActiveTab === 'code' || sidePanelActiveTab === 'files'));
  // useFileEditor 按 workspace 隔离打开的文件:跨 workspace 切换时自动加载对应 workspace
  // 上次留下的文件,而不是共享一个全局文件列表。恢复预读只在宿主可见时发生（见上）。
  const fileEditor = useFileEditor(effectiveWorkingDirectory, uiWorkspaceScope, {
    restoreEnabled: fileContentVisible,
  });
  const attachAttemptedSessionRef = useRef<string | null>(null);
  // 当前已建立 attach 传输的会话 id（无在途 attach 时为 null）。
  // 与 attachAttemptedSessionRef 分开：后者在重试调度 / 终态复位时会被置空，
  // 无法表达「传输仍属于哪个会话」，而 runSessionAttachEffect 的 cleanup 需要
  // 据此区分「token delta 重跑」（保留传输）与「切走会话」（掐断传输）。
  const attachOwnerSessionIdRef = useRef<string | null>(null);
  /**
   * attach 收尾提交时使用的身份（`base` + 轮次号）。
   *
   * 重连后会重新 attach 并再收尾一次，而身份里的轮次号是从**已落库历史**反推的
   * ——历史每多一条，反推出的号就更大，于是同一段回复会被追加成两条 / 三条。
   * 记录上次身份后，从「已开始的一轮」接续的 attach 会沿用它，让收尾命中
   * `replaceOrAppendStreamedAssistantMessage` 的同身份替换分支。
   * 详见 `session-attach-deps.ts` 里同名字段的注释。
   */
  const attachCommitCursorRef = useRef<{ base: string; round: number } | null>(null);

  // 同步当前会话的生成状态到顶部标签（切走 / 卸载时的收尾见 hook 内的注释）。
  useTitlebarTabStreamingSync(currentSessionId, streaming);

  // useSessionSettingsCallbacks 刻意声明在此处（而非原先靠后位置）：
  // 其 clearSessionMetadataDirty 在下方 reset-to-welcome effect 与
  // session-switch effect 里都要用，声明晚于使用会被编译器判为
  // 「声明前访问」而放弃优化整个 ChatPage。全部入参在本行之前均已声明。
  const {
    buildSessionMetadata,
    markSessionMetadataDirty,
    clearSessionMetadataDirty: clearPersistedMetadataDirty,
    handleDialogueModeChange,
    handleRunCodeDisabledChange,
    handleToggleYolo,
    handlePermissionModeChange,
    handleToggleWebSearch: rawHandleToggleWebSearch,
    handleContextWindowOverrideChange,
    handleManualAgentChange,
    handleClearManualAgentId,
  } = useSessionSettingsCallbacks(
    {
      dialogueMode,
      runCodeDisabled,
      isSourceManagedSession: sessionOriginBadge !== null,
      permissionMode,
      webSearchEnabled,
      thinkingEnabled,
      reasoningEffort,
      activeProviderId,
      activeModelId,
      contextWindowOverride: sessionContextWindowOverride,
      // 传 ref 而不是渲染期读出的值：渲染期读 ref 会让 React Compiler 判定为
      // "Cannot access refs during render" 并放弃优化整个 ChatPage。该值只在
      // `buildSessionMetadata` 被调用时（事件 / effect 内）读取，`useCallback`
      // 体内读 ref 不受该规则约束。
      modelSelectionSourceRef: sessionModelSelectionSourceRef,
      manualAgentId,
      effectiveWorkingDirectory,
      sessionMetadataDirty,
      sessionMetadataDirtyRef,
    },
    {
      setDialogueMode,
      setRunCodeDisabled,
      setPermissionMode,
      setWebSearchEnabled,
      setThinkingEnabled,
      setReasoningEffort,
      setContextWindowOverride: setSessionContextWindowOverride,
      setManualAgentId,
      setSessionMetadataDirty,
    },
    gatewayUrl,
    token,
  );

  const clearSessionMetadataDirty = useCallback(() => {
    writeRefCurrent(draftThinkingOverrideRef, false);
    clearPersistedMetadataDirty();
  }, [clearPersistedMetadataDirty]);

  // 点击导航栏 Chat 图标时（已在 /chat 路由），清除当前会话回到欢迎页面。
  useEffect(() => {
    if (!resetToWelcomeSignal || resetToWelcomeSignal.route !== 'chat') return;
    setCurrentSessionId(null);
    setSelectedChildSessionId(null);
    setIsSessionLoading(false);
    setMessages([]);
    // 欢迎页 = 没有会话。归属必须跟着清，否则新建会话前那一帧仍算「内容属于 A」。
    setMessagesOwnerSessionId(null);
    setVisibleMessageCount(DEFAULT_VISIBLE_MESSAGE_COUNT);
    setServerTotalTurnCount(null);
    setRightPanelState(createInitialChatRightPanelState());
    setSessionTodos([]);
    setChildSessions([]);
    setSessionTasks([]);
    setPendingPermissions([]);
    setPendingQuestions([]);
    setSessionStateStatus(null);
    setIsSessionSnapshotReady(true);
    setSessionModesHydrated(false);
    // 回到欢迎页 = 无会话：来源标识随之清空，否则新建普通会话会残留上一个渠道会话的 chip。
    setSessionOriginBadge(null);
    clearSessionMetadataDirty();
    // 这些共享 ref 由 useChatSessionRefs() 创建后返回，直接写 .current 会被
    // React Compiler 判为「修改函数返回值」并放弃优化整个 ChatPage——写入统一走
    // 收敛函数（见 utils/ref/ref-current.ts）。
    writeRefCurrent(lastPersistedSessionMetadataSnapshotRef, null);
    resetStreamState();
    setStreamError(null);
    setDialogueMode(useDisplayPreferencesStore.getState().defaultDialogueMode);
    setRunCodeDisabled(false);
    writeRefCurrent(currentLoadedSessionIdRef, null);
    // 回欢迎页 = 没有会话：bootstrap 旗标与视图守卫必须一并作废。
    // 旗标留着的话，之后从首页打开那个会话会走 bootstrap 分支**保留空 / 别人的**
    // `messages` 并直接 return（连 `/recovery` 都不拉），表现为「打开会话一片空白」；
    // 视图守卫留着的话，旧会话在途的回调仍会被判成「当前视图」而把内容写进来。
    writeRefCurrent(pendingBootstrapSessionRef, null);
    activateSessionView(null);
    consumeResetToWelcomeSignal();
    // 依赖省略是刻意取舍（reset 全量状态，不需要逐 setter 列入）。不要在此处
    // 加回 lint 抑制指令——编译器按文本匹配识别它，会放弃优化整个 ChatPage。
  }, [resetToWelcomeSignal, consumeResetToWelcomeSignal]);

  const {
    attachRetryExhausted,
    attachRetryNonce,
    attachRetryProgress,
    attachRetryReconnectingSessionId,
    attachRetryScheduledSessionId,
    cancelAttachRetry,
    scheduleAttachRetry,
  } = useStreamAttachRetry();
  useEffect(() => {
    return subscribeSessionStreamResumeAttach((sessionId) => {
      if (sessionId !== currentSessionId || !isPageActive) {
        return;
      }

      attachAttemptedSessionRef.current = null;
      setSessionStateStatus('running');
      requestCurrentSessionRefresh(sessionId);
      scheduleAttachRetry({
        sessionId,
        delayMs: 100,
        silent: true,
        beforeRetry: () => {
          if (activeSessionRef.current !== sessionId) {
            return 'abort';
          }
          attachAttemptedSessionRef.current = null;
          return 'proceed';
        },
      });
    });
  }, [currentSessionId, isPageActive, scheduleAttachRetry]);
  const artifactsWorkspaceHref = currentSessionId
    ? `/artifacts?sessionId=${encodeURIComponent(currentSessionId)}`
    : null;
  const {
    referenceArtifacts: sessionImageEditReferenceArtifacts,
    contentArtifactCount,
    status: contentArtifactCountStatus,
  } = useSessionContentArtifacts({
    currentSessionId,
    gatewayUrl,
    reloadKey: sessionReloadNonce,
    messageCount: messages.length,
    token,
  });
  /**
   * 终端列表是**轮询接口**（`GET /sessions/:id/terminals?limit=50`，活跃 10s / 空闲 20s）。
   * 消费它的面板（底部终端抽屉、右栏终端 / 后台任务、fusion 停靠侧栏的 background）
   * 绝大多数会话都不会打开，因此只在它们**确实可见**时才拉取与轮询；隐藏期间只靠
   * chat 流的 `terminal_*` 事件驱动本地状态，顶栏 chip 的运行中计数照样实时。
   * 判定口径收在 `resolveTerminalsSyncEnabled`（唯一裁决处）。
   */
  /**
   * 融合会话面板的呈现方式（唯一裁决处）。
   *
   * 在这里算一次，同时喂给「终端同步门控」与外壳渲染。两处各算一遍虽然结果相同，
   * 但一旦将来某处漏改条件，就会出现「面板可见但后台任务 tab 永远空转」这类
   * 不对称缺陷 —— 而且这类缺陷不会报错，只会表现为「数据不刷新」。
   */
  const fusionSidePanelPresentation = resolveFusionSidePanelPresentation({
    canDockSidePanel: canDockFusionSidePanel,
    currentSessionId,
    editorFullScreen,
    editorMode,
    enabled: isFusionLayout,
    isMobileViewport,
    isNarrowViewport,
    reviewPanelOpened,
  });
  const terminalsSyncEnabled = resolveTerminalsSyncEnabled({
    terminalPanelOpened,
    isFusionLayout,
    sidePanelPresentation: fusionSidePanelPresentation,
    editorMode,
    editorFullScreen,
    sidePanelActiveTab,
    rightOpen,
    rightTab,
  });
  const sessionTerminals = useSessionTerminals({
    currentSessionId,
    gatewayUrl,
    token,
    syncEnabled: terminalsSyncEnabled,
  });
  /**
   * 「后台任务」面板模型：把当前会话的子代理任务与终端行归一为统一列表
   * （子代理 + 后台命令），由右栏 `background` tab 消费。数据源与实时性口径
   * 完全复用 `sessionTasks` / `sessionTerminals`，v1 不新增网关请求。
   */
  const backgroundTaskPanel = useBackgroundTaskPanel({
    tasks: sessionTasks,
    terminals: sessionTerminals.terminals,
  });
  const fusionChatLayout = useFusionChatLayout({
    canDockSidePanel: canDockFusionSidePanel,
    currentSessionId,
    editorFullScreen,
    editorMode,
    enabled: isFusionLayout,
    isMobileViewport,
    isNarrowViewport,
    reviewPanelOpened,
    setEditorFullScreen,
    setEditorMode,
    setReviewPanelOpened,
    setTerminalPanelOpened,
    terminalPanelOpened,
    terminalRunningCount: sessionTerminals.runningCount,
  });
  const classicConversationLayoutState = useMemo(() => resolveClassicConversationLayoutState(), []);
  const conversationLayoutState = isFusionLayout
    ? fusionChatLayout.conversationLayoutState
    : classicConversationLayoutState;
  const classicConversationHidden = !isFusionLayout && editorMode && editorFullScreen;
  const classicPageRootStyle = useMemo(
    () => ({
      height: '100%',
      flex: 1,
      minHeight: 0,
      minWidth: 0,
      display: 'flex',
      flexDirection: 'row' as const,
      overflow: 'hidden',
      // 右面板在窄视口退化成 `position: absolute`（见 ChatRightPanel 的
      // presentation），它需要这一层作为定位上下文。桌面形态不受影响：
      // 只在存在 absolute 子元素时才有意义，而 docked 分支不产生任何定位。
      position: 'relative' as const,
    }),
    [],
  );
  const classicWorkbenchSplitStyle = useMemo(
    () =>
      ({
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        overflow: 'hidden',
        '--split-pos': `${splitPos}%`,
      }) satisfies SplitStyle,
    [splitPos],
  );
  const pageRootClassName = isFusionLayout
    ? fusionChatLayout.pageRootClassName
    : 'page-root page-root-row';
  const pageRootStyle = isFusionLayout ? fusionChatLayout.pageRootStyle : classicPageRootStyle;
  const composerWorkspaceCatalog = useComposerWorkspaceCatalog({
    enabled: Boolean(token),
    gatewayUrl,
    sessionId: currentSessionId,
    token,
  });
  const TAB_CYCLE_ALLOWED_AGENT_IDS = new Set(['hephaestus', 'sisyphus', 'prometheus']);
  const agentOptions = useMemo(
    () =>
      composerWorkspaceCatalog.agents
        .filter((agent) => TAB_CYCLE_ALLOWED_AGENT_IDS.has(agent.id))
        .map((agent) => ({
          id: agent.id,
          label: agent.label,
        })),
    [composerWorkspaceCatalog.agents],
  );
  const modeDefaultAgentId = useMemo(
    () => getDefaultAgentForDialogueMode(dialogueMode),
    [dialogueMode],
  );
  const effectiveAgentId = useMemo(
    () => manualAgentId.trim() || modeDefaultAgentId,
    [manualAgentId, modeDefaultAgentId],
  );
  const defaultAgentLabel = useMemo(() => {
    if (!modeDefaultAgentId) {
      return dialogueMode === 'clarify' ? '不指定（方案模式）' : '不指定';
    }

    return (
      agentOptions.find((agent) => agent.id === modeDefaultAgentId)?.label ?? modeDefaultAgentId
    );
  }, [agentOptions, dialogueMode, modeDefaultAgentId]);
  const queuedComposerScope = useMemo(() => {
    if (!currentSessionId) {
      return null;
    }

    return buildQueuedComposerScopeKey(currentUserEmail, currentSessionId);
  }, [currentSessionId, currentUserEmail]);
  const {
    applySavedImageDefaults,
    generateImageForSession,
    hasConfiguredImageModel,
    imageGenerationBusy,
    imageGenerationPreview,
    imageGenerationDefaults,
    imageGenerationMode,
    imageModelLabel,
    imagePluginEnabled,
    setImageGenerationMode,
    toggleImageGenerationMode,
    updateImageGenerationDefaults,
  } = useChatImageGeneration({
    gatewayUrl,
    providers,
    token,
  });

  // 「最新生成结果 + 参考图选中态」整簇：state、候选集派生、失效清理、会话回收与
  // 「继续编辑」回调都在 hook 内。父组件只透传 setter（图片生成分支 / composer 选择器）。
  const {
    latestGeneratedImageResult,
    setLatestGeneratedImageResult,
    selectedImageEditReferenceArtifactId,
    setSelectedImageEditReferenceArtifactId,
    availableImageEditReferenceArtifacts,
    selectedImageEditReferenceArtifact,
    continueEditingLatestGeneratedImage,
  } = useChatImageResultSelection({
    sessionReferenceArtifacts: sessionImageEditReferenceArtifacts,
    currentSessionId,
    setImageGenerationMode,
  });

  const { webSearchAvailable } = useWebSearchAvailable({ gatewayUrl, token });

  // 当全局 Web 搜索不可用时，强制关闭会话级开关
  useEffect(() => {
    if (!webSearchAvailable && webSearchEnabled) {
      setWebSearchEnabled(false);
    }
  }, [webSearchAvailable, webSearchEnabled]);

  // 包装 toggle：全局不可用时禁止开启
  const handleToggleWebSearch = useCallback(() => {
    if (!webSearchAvailable) return;
    rawHandleToggleWebSearch();
  }, [webSearchAvailable, rawHandleToggleWebSearch]);

  /**
   * 对话模式切换（自动门控 / 用户点「确认转换」）后的本地同步。
   * 服务端已在同一请求内落库 `dialogueMode`，这里只对齐本地状态并提示用户；
   * 不做 markSessionMetadataDirty（无需回写，避免与落库竞态）。
   */
  useEffect(() => {
    return subscribeSessionDialogueModeSwitch(({ dialogueMode: nextMode, sessionId, source }) => {
      if (sessionId !== currentSessionId) {
        return;
      }
      setDialogueMode(nextMode);
      if (nextMode === 'coding') {
        toast(
          source === 'user'
            ? '已切换到编程模式，可以直接开始实现。'
            : '已自动切换到编程模式，可以直接开始实现。',
          'success',
          3200,
        );
      }
    });
  }, [currentSessionId]);

  /**
   * 「确认转换」按钮（澄清模式顶栏 CTA）：用户显式确认方案完成 → 服务端切换模式
   * 并结算澄清确认门控。模式状态仍由上面的订阅统一落地。
   */
  const { confirmSwitchToCoding, pending: clarifySwitchPending } = useDialogueModeSwitch({
    enabled: dialogueMode === 'clarify',
    gatewayUrl,
    sessionId: currentSessionId,
    token,
  });

  useEffect(() => {
    if (
      manualAgentId &&
      agentOptions.length > 0 &&
      !agentOptions.some((agent) => agent.id === manualAgentId)
    ) {
      setManualAgentId('');
    }
  }, [agentOptions, manualAgentId]);

  useEffect(() => {
    const previousSessionId = previousRouteSessionIdRef.current;
    const nextSessionId = sessionId ?? null;
    if (previousSessionId && previousSessionId !== nextSessionId) {
      setManualAgentId('');
    }
    writeRefCurrent(previousRouteSessionIdRef, nextSessionId);
  }, [sessionId]);

  // 任务同步 marker 与会话生命周期耦合(切会话即清空,避免上一会话的
  // task marker 误导新会话的 polling 比较),但 marker 本身属任务同步域,
  // 留在父组件管理。useChatSessionLifecycle 负责其它 ref 的镜像。
  useEffect(() => {
    // `lastParentTaskSyncMarkerRef` 来自 hook 返回值（属「函数返回值」），直接赋值
    // 会被 React Compiler 判为 "Mutating a variable that React considers immutable"
    // 并让整个 ChatPage 静默退出优化。写入收进模块函数，时机与语义不变。
    writeRefCurrent(lastParentTaskSyncMarkerRef, null);
  }, [currentSessionId, sessionId]);

  useEffect(() => {
    setLastChatPath(location.pathname);
  }, [location.pathname, setLastChatPath]);

  /**
   * `/dispatch` 快捷项 → 用输入框当前内容建单，并锚定到当前会话。
   *
   * 请求文本通过 ref 读，而不是放进 effect 依赖：输入框每敲一个字都会变，
   * 进了依赖就是每键重绑一次监听，收益为零。
   */
  const dispatchRequestRef = useRef('');
  useEffect(() => {
    writeRefCurrent(dispatchRequestRef, input);
  }, [input]);
  useEffect(
    () =>
      subscribeStartDispatch(() => {
        void runStartDispatchOnce({
          gatewayUrl,
          token,
          sessionId: currentSessionId,
          request: dispatchRequestRef.current,
          onSettled: (message, tone) => toast(message, tone, 3200),
        });
      }),
    [currentSessionId, gatewayUrl, token],
  );

  // 预览宿主（EditorBrowserWorkspace / BuiltInBrowser）是 keep-alive 的，切会话只切
  // hidden 不卸载。视图状态若也不回收，旧会话的页面就会永久停在面板上且无法关闭。
  // 用 ref 守卫只回收「真实切换」的那一次：首屏挂载（刷新后恢复上次预览）不动。
  const previewResetSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    const previousSessionId = previewResetSessionIdRef.current;
    previewResetSessionIdRef.current = currentSessionId;
    void currentSessionId;
    setReportedStreamUsage(null);
    setMessageRatings({});
    // 生成结果 / 参考图选中的会话级回收在 useChatImageResultSelection 内部
    // （同一个「真实切换才回收」判据），此处不再重复写入。
    // browserPreviewUrl 按会话作用域持久化(browserPreviewUrlBySession)：不同会话
    // 各自持有自己的预览地址，切会话时只收起当前可见的预览视图，不互相覆盖页面。
    if (previousSessionId !== null && previousSessionId !== currentSessionId) {
      resetBrowserPreviewView();
    }
    devServerDetectedTerminalIdsRef.current = new Set();
  }, [currentSessionId, resetBrowserPreviewView]);

  // ─── 会话结束 / 页面回到前台时的快照与差异刷新 ─────────────────────────
  //
  // 会话停止后不再有周期 recovery 轮询（只剩 15s 的 /status 轻量探测，不拉消息
  // 与文件变更投影），而审查面板的刷新 revision 过去只在「本端流式从 true 变
  // false」时自增。两条路径因此会停在旧数据上，只有整页刷新才恢复：
  // 1. keep-alive 路由下离开 ChatPage 再切回（sessionId 未变，切换 effect 不重跑）；
  // 2. 会话在别端 / attach 链路里结束（本端 streaming 从未由 true 转 false）。
  // 这里统一补口：页面重新激活 / 浏览器标签回到前台时补拉一次当前会话快照并
  // 递增审查 revision；会话状态从 running/paused 落到 idle 时同样递增 revision；
  // 切换会话也递增（classic 布局的快照时间线按 revision 刷新）。
  const previousPageActiveForRefreshRef = useRef(isPageActive);
  useEffect(() => {
    const wasActive = previousPageActiveForRefreshRef.current;
    previousPageActiveForRefreshRef.current = isPageActive;
    if (!isPageActive || wasActive) return;
    if (!currentSessionId || !hasSessionToken || streamingRef.current) return;
    setReviewRefreshRevision((revision) => revision + 1);
    requestCurrentSessionRefresh(currentSessionId);
  }, [currentSessionId, hasSessionToken, isPageActive, setReviewRefreshRevision, streamingRef]);

  useEffect(() => {
    if (!isPageActive || !currentSessionId || !hasSessionToken) return undefined;
    if (typeof document === 'undefined') return undefined;
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (streamingRef.current) return;
      setReviewRefreshRevision((revision) => revision + 1);
      requestCurrentSessionRefresh(currentSessionId);
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [currentSessionId, hasSessionToken, isPageActive, setReviewRefreshRevision, streamingRef]);

  const previousSessionStateStatusForReviewRef = useRef(sessionStateStatus);
  useEffect(() => {
    const previousStatus = previousSessionStateStatusForReviewRef.current;
    previousSessionStateStatusForReviewRef.current = sessionStateStatus;
    if (previousStatus !== 'running' && previousStatus !== 'paused') return;
    if (sessionStateStatus !== 'idle') return;
    setReviewRefreshRevision((revision) => revision + 1);
  }, [sessionStateStatus, setReviewRefreshRevision]);

  const previousSessionIdForReviewRef = useRef<string | null>(currentSessionId);
  useEffect(() => {
    const previousSessionId = previousSessionIdForReviewRef.current;
    previousSessionIdForReviewRef.current = currentSessionId;
    if (previousSessionId === currentSessionId || !currentSessionId) return;
    setReviewRefreshRevision((revision) => revision + 1);
  }, [currentSessionId, setReviewRefreshRevision]);

  useEffect(() => {
    setFileTreeRootPath(effectiveWorkingDirectory ?? null);
  }, [effectiveWorkingDirectory, setFileTreeRootPath]);

  // workspace 变化时 fileEditor 内部自动加载该 workspace 持久化的文件,无需在这里
  // 主动关闭 / 重载。useFileEditor 按 workspace 桶隔离 openFilePaths,跨 workspace
  // 切回旧 workspace 时上次留下的文件会自动恢复。

  const { planTasks, agentEvents, planHistory, dagNodes, dagEdges, compactions } = rightPanelState;
  const toolCallCards = useMemo(() => getToolCallCards(rightPanelState), [rightPanelState]);
  const fusionContextRuntimeSummary = useMemo<FusionContextRuntimeSummary>(
    () => ({
      activePlanTaskCount: planTasks.filter(
        (task) => task.status === 'pending' || task.status === 'in_progress',
      ).length,
      childSessionCount: childSessions.length,
      dagEdgeCount: dagEdges.length,
      dagNodeCount: dagNodes.length,
      failedToolCallCount: toolCallCards.filter((toolCall) => toolCall.isError).length,
      mcpServerCount: mcpServers.length,
      pendingPermissionCount: pendingPermissions.length,
      toolCallCount: toolCallCards.length,
      totalPlanTaskCount: planTasks.length,
    }),
    [
      childSessions.length,
      dagEdges.length,
      dagNodes.length,
      mcpServers.length,
      pendingPermissions.length,
      planTasks,
      toolCallCards,
    ],
  );
  const handleTerminalPanelToggle = useCallback(() => {
    toggleTerminalPanelOpened();
  }, [toggleTerminalPanelOpened]);
  const lastToolName = useMemo(() => {
    if (toolCallCards.length === 0) {
      return null;
    }
    return toolCallCards[toolCallCards.length - 1]?.toolName ?? null;
  }, [toolCallCards]);
  const client = useGatewayClient(token);
  /**
   * 会话切换时立刻断开旧会话的传输。
   *
   * attach 的 cleanup 判据读的是 `currentSessionViewRef`，而该 ref 要等**下一个**
   * effect 才更新；React 又是先跑旧 cleanup、再跑新 effect。于是切走这一拍两个
   * 判据都还是旧值，旧 SSE 会继续存活到下一次 effect 重跑，期间的迟到回调
   * （onerror / onDone / onReconnectRequired）正是「切会话后突然提示断流」的来源。
   *
   * 这里用 `currentSessionId` 的变化作为权威信号，在提交后立刻关闭。只关浏览器侧
   * 连接、不停止服务端 run，回切时按 `afterSeq` 续接。刻意跳过「首页 → 会话」
   * （previous 为 null）这一拍：新建会话的首条消息可能已经先建好了流。
   */
  const previousSessionIdRef = useRef(currentSessionId);
  useEffect(() => {
    const previousSessionId = previousSessionIdRef.current;
    previousSessionIdRef.current = currentSessionId;
    if (previousSessionId === null || previousSessionId === currentSessionId) {
      return;
    }
    // 关键守卫：只关**属于上一个会话**的传输。
    //
    // 「从会话 A 切到新会话 B 并立刻发第一条消息」这条路径上，`setCurrentSessionId(B)`
    // 与 `client.stream(B)` 落在同一个 microtask 里，而 React 的 passive effect 是
    // macrotask——于是 `stream()` 先建立、收尾动作后执行，会把刚开的流当场掐断
    // （`activeRequestRef` / `streaming` 都不回滚），表现为「新建 / 分支会话丢消息 +
    // 一直转圈」。作用域化收尾在 client 内部按 `activeRequestRef`（同步真相）判归属，
    // 传输已属于别的会话时不动手；这里不再叠一层读 React state 的守卫（那层会比
    // `stream()` 的同步写入晚一帧，正是它挡不住这条竞态）。
    client.closeTransports({ onlySessionId: previousSessionId });
  }, [client, currentSessionId]);
  const taskToolRuntimeLookup = useMemo(
    () => buildTaskToolRuntimeLookup(childSessions, sessionTasks),
    [childSessions, sessionTasks],
  );
  const subAgentRunItems = useMemo(
    () => buildSubAgentRunItems(childSessions, sessionTasks, currentSessionId),
    [childSessions, sessionTasks, currentSessionId],
  );
  /**
   * 「上次查看了哪个子会话」按会话记在 `uiState` 里：刷新 / 换端 / 切走再切回时，
   * 右侧「子代理」面板仍停在上次那个子会话，而不是被自动选择改回运行中的那个。
   */
  const rememberedChildSessionId = useUIStateStore((s) =>
    currentSessionId === null ? null : (s.activeChildSessionIdBySession[currentSessionId] ?? null),
  );
  const persistActiveChildSessionId = useUIStateStore((s) => s.setActiveChildSessionId);
  /**
   * 只在用户**显式**选中子会话时落库（点击卡片 / 通知行 / 列表 / 切换器 / Alt+↑↓）。
   *
   * 不用 effect 监听 `selectedChildSessionId` 变化：自动回填也会改它，而切会话时父会话
   * 与选中态的更新不在同一提交里——监听变化会把上一个会话的子会话 id 写进新会话的桶。
   * 显式选择发生在当前会话上下文内，归属天然正确。
   */
  const rememberActiveChildSession = useCallback(
    (childSessionId: string) => {
      if (currentSessionId === null) {
        return;
      }
      persistActiveChildSessionId(currentSessionId, childSessionId);
    },
    [currentSessionId, persistActiveChildSessionId],
  );
  /**
   * 子代理选择编排：显式选择（点击卡片 / 通知行 / 列表 / 键盘导航）优先，
   * 运行列表变化只做兜底回填，绝不覆盖用户刚点开的目标。
   * 自动选择 / Alt+↑↓ 导航 / 面板打开策略的细节见 hook 内注释。
   */
  const { openChildSessionInspector } = useChildSessionSelection({
    currentSessionId,
    isPageActive,
    isFusionLayout,
    isMobileViewport,
    rightTab,
    rememberedChildSessionId,
    selectedChildSessionId,
    setReviewPanelOpened,
    setRightOpen,
    setRightTab,
    setSelectedChildSessionId,
    setSidePanelActiveTab,
    subAgentRunItems,
    onExplicitChildSessionSelected: rememberActiveChildSession,
  });
  /**
   * 轮次台账：服务端全量 user 消息（真实轮次号 + 摘要 + messageId）。
   *
   * 固定提问条与右侧历史跳转列表**共用这一份**数据。不用 `messages` 派生是因为它
   * 只覆盖已加载范围：更早的轮次列不出来，序号也只是窗口内序号。
   */
  const userMessageCount = useMemo(
    () => messages.reduce((count, message) => (message.role === 'user' ? count + 1 : count), 0),
    [messages],
  );
  const sessionTurnIndex = useSessionTurnIndex({
    sessionId: currentSessionId,
    gatewayUrl,
    token,
    userMessageCount,
  });
  const userHistoryJumpItems = useMemo(
    () =>
      sessionTurnIndex.turns.length > 0
        ? buildUserHistoryJumpItemsFromTurns(sessionTurnIndex.turns)
        : // 台账尚未返回 / 拉取失败：退回本地派生，至少让已加载的轮次可跳
          buildUserHistoryJumpItems(messages),
    [messages, sessionTurnIndex.turns],
  );
  /**
   * Latest non-streaming assistant **reply** id. `CollapsibleAssistantContent`
   * skips its auto-fold for this exact message so the most recent reply
   * stays fully visible — long replies usually carry the answer to the
   * just-asked question and folding them hides the punchline. Older long
   * replies still collapse to keep the scrollback compact.
   *
   * Streaming messages are skipped because their fold wrapper is already
   * disabled (the streaming branch in AssistantRichContentBody bypasses
   * CollapsibleAssistantContent entirely).
   *
   * Assistant 事件卡（权限 / 工具结果 / 压缩 / 审计）同样必须跳过：它们不是回复正文，
   * 一旦夺走「最新」名额，真正的回复就会被折叠成历史样式，高度骤降后浏览器把
   * `scrollTop` 钳上去 → 视口停在历史位置、自动跟随被挂起（「结束后跳到历史」）。
   * 判定单一来源：`isAssistantReplyMessage`。
   */
  const latestAssistantMessageId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (!m) continue;
      if (m.status === 'streaming') continue;
      if (!isAssistantReplyMessage(m)) continue;
      return m.id;
    }
    return null;
  }, [messages]);
  /**
   * 「后台任务」面板的「查看终端」入口：后台命令行与终端管理分属两个 tab，
   * 这里把跳转与选中态一起提升到 ChatPage —— 切到 `terminals` tab，并把目标
   * 终端 id 透传给右栏（终端列表据此展开 / 高亮该行）。
   */
  const [backgroundTaskPreviewTerminalId, setBackgroundTaskPreviewTerminalId] = useState<
    string | null
  >(null);
  const handlePreviewBackgroundTerminal = useCallback(
    (terminalId: string) => {
      setRightOpen(true);
      setRightTab('terminals');
      setBackgroundTaskPreviewTerminalId(terminalId);
    },
    [setRightOpen, setRightTab],
  );
  /**
   * Fusion 布局的「查看终端」：Fusion 没有右栏「终端管理」tab，终端在**底部终端面板**，
   * 因此改为展开底部面板并把目标终端 id 记入同一份选中态（供后续聚焦高亮消费）。
   */
  const handlePreviewBackgroundTerminalFusion = useCallback(
    (terminalId: string) => {
      setTerminalPanelOpened(true);
      setBackgroundTaskPreviewTerminalId(terminalId);
    },
    [setTerminalPanelOpened],
  );
  // 离开「终端管理」后清除选中高亮：下次手动切回时不应残留上一次的预览态。
  useEffect(() => {
    if (rightTab !== 'terminals') {
      setBackgroundTaskPreviewTerminalId(null);
    }
  }, [rightTab]);

  /**
   * 常驻胶囊的「打开后台面板」：按布局路由到已交付的完整面板——
   * fusion 切停靠侧栏的 `background` tab，classic 展开右栏并切到「后台任务」tab。
   */
  const handleOpenBackgroundTaskPanel = useCallback(() => {
    if (isFusionLayout) {
      setSidePanelActiveTab('background');
      return;
    }
    setRightOpen(true);
    setRightTab('background');
  }, [isFusionLayout, setRightOpen, setRightTab, setSidePanelActiveTab]);

  /**
   * 打开「文件变更」面板：fusion 布局走停靠侧栏的审查 tab（可接受/拒绝），
   * classic 布局没有审查面板，退回到右栏「快照」tab（可预览 / 恢复）。
   * 顺带自增 review revision，确保打开时拉取的是最新投影。
   *
   * 同时关闭重试 / 编辑弹窗：它们都是全屏遮罩（zIndex 高于右栏），不关掉会挡住面板。
   */
  const openFileChangesPanel = useCallback(() => {
    setRetryPrompt(null);
    setHistoryEditPrompt(null);
    setReviewRefreshRevision((revision) => revision + 1);
    if (isFusionLayout) {
      setSidePanelActiveTab('review');
      setReviewPanelOpened(true);
      return;
    }
    setRightOpen(true);
    setRightTab('snapshots');
    // setRightOpen / setRightTab 来自 useChatUiState(自定义 hook,编译器视为反应式值),
    // 原依赖漏列会让编译器放弃优化整个 ChatPage;setter 身份稳定,补上不改变行为。
  }, [isFusionLayout, setReviewPanelOpened, setRightOpen, setRightTab, setSidePanelActiveTab]);

  // 路由 sessionId 的 ref 镜像。用于让「与当前会话无关」的 effect（保存的
  // provider/model 默认值加载）读取最新 sessionId 而不必把它列入依赖 ——
  // 否则每次切会话都会重发一次与会话无关的 /settings/providers。
  // 镜像写在 effect 里（渲染期写 ref 会让 React Compiler 放弃优化整个 ChatPage）；
  // 唯一读取点是下方「保存的默认值加载」effect（声明在本 effect 之后，passive effect
  // 按注册顺序执行），其 `.then` 回调更是异步读取，因此读到的必定是本次提交的最新值。
  const routeSessionIdRef = useRef(sessionId);
  useEffect(() => {
    routeSessionIdRef.current = sessionId;
  }, [sessionId]);

  const loadSavedChatDefaults = useCallback(async () => {
    if (!token) {
      return null;
    }
    const {
      defaults,
      imageDefaults,
      providers: loadedProviders,
    } = await loadSavedChatSessionDefaults(gatewayUrl, token);
    writeRefCurrent(savedChatDefaultsRef, defaults);

    return {
      defaults,
      imageDefaults,
      providers: loadedProviders,
    };
  }, [gatewayUrl, token]);

  /**
   * 输入框模型弹层里的「刷新模型列表」。
   *
   * `providers` 是本页进页面时抓取的快照；用户在设置页增删模型 / 启停 Provider 后，
   * 不重载整页这里永远是旧目录，只能靠刷新页面才能看到新模型。该回调按需重拉一次
   * `/settings/providers` 并原地替换目录（同时刷新会话默认值 ref，供无绑定会话回退
   * 使用），**不改动当前会话已选中的模型**——刷新目录不等于替用户改选型。
   */
  const refreshProviderCatalog = useCallback(async () => {
    if (!token || providersRefreshing) {
      return;
    }
    // try/catch/finally 下沉到模块级 `runProviderCatalogRefreshOnce`（见其注释）。
    await runProviderCatalogRefreshOnce({
      onStart: () => {
        setProvidersRefreshing(true);
      },
      onError: (error) => {
        toast(error instanceof Error ? error.message : '刷新模型列表失败，请稍后重试', 'error');
      },
      onFinally: () => {
        setProvidersRefreshing(false);
      },
      run: async () => {
        const loaded = await loadSavedChatDefaults();
        if (!loaded) {
          return;
        }
        setProviders(loaded.providers);
      },
    });
  }, [loadSavedChatDefaults, providersRefreshing, token]);

  useEffect(() => {
    if (!token) return;
    void loadSavedChatDefaults()
      .then((loaded) => {
        if (!loaded) {
          return;
        }

        const { defaults, imageDefaults, providers: loadedProviders } = loaded;

        // 会话路由下**不**用全局默认值填补 provider/model：切换会话会先把二者清空，
        // 再由异步 recovery 应用该会话持久化的绑定。若此处抢先补默认值，一旦会话绑定
        // 「慢一拍」，输入框就会先显示全局默认模型并把它当作会话选型（dirty）回写，
        // 覆盖会话原本指定的模型 / 思考等级。默认值只服务于无会话的欢迎页输入框；
        // 会话确实没有绑定（metadata 无 providerId/modelId）时，由
        // `shouldAdoptSessionModelSelectionDefaults` 在水合完成后统一接管。
        if (!activeSessionRef.current && !routeSessionIdRef.current) {
          if (sessionModelSelectionSourceRef.current !== 'manual') {
            setActiveProviderId(defaults.providerId);
            setActiveModelId(defaults.modelId);
          }
          if (!draftThinkingOverrideRef.current) {
            setThinkingEnabled(defaults.thinkingEnabled);
            setReasoningEffort(defaults.reasoningEffort);
          }
        }

        setProviders(loadedProviders);
        // Only seed chat-page image defaults from saved settings on first load.
        // Re-applying on every sessionId change would silently revert any
        // size/quality/format/background the user just adjusted in the composer.
        if (!hasAppliedSavedImageDefaultsRef.current) {
          applySavedImageDefaults(imageDefaults);
          writeRefCurrent(hasAppliedSavedImageDefaultsRef, true);
        }
      })
      .catch(() => null);
    // 刻意不含 sessionId：保存的 provider/model 默认值与会话无关，切换会话时
    // 通过 routeSessionIdRef 读取最新值即可，无需重发 /settings/providers。
    // 依赖省略是刻意取舍。不要在此处加回 lint 抑制指令——编译器按文本匹配
    // 识别它，会放弃优化整个 ChatPage。
  }, [applySavedImageDefaults, loadSavedChatDefaults, token]);

  useEffect(() => {
    const savedDefaults = savedChatDefaultsRef.current;
    if (!savedDefaults || !sessionModesHydrated) {
      return;
    }

    if (
      !shouldAdoptSessionModelSelectionDefaults({
        sessionId,
        source: sessionModelSelectionSourceRef.current,
        defaultProviderId: savedDefaults.providerId,
        defaultModelId: savedDefaults.modelId,
      })
    ) {
      return;
    }

    sessionModelSelectionSourceRef.current = 'defaults';
    setActiveProviderId((prev) => prev.trim() || savedDefaults.providerId);
    setActiveModelId((prev) => prev.trim() || savedDefaults.modelId);
    markSessionMetadataDirty();
  }, [markSessionMetadataDirty, sessionId, sessionModesHydrated]);

  // agent 回合的执行槽位排队状态（`/status` 的 `runQueue`）。
  // 由 `useSessionSnapshotLoader` 的 3s 轻量轮询写入，只驱动 composer 上方的
  // `SessionRunQueueBar`。不往 `chat-stream-state` 加：那是一条 40+ 字段的解构链，
  // 为一个纯提示项改四层属于过度侵入。
  const [sessionRunQueue, setSessionRunQueue] = useState<SessionRunQueueState | null>(null);

  const { loadSessionRuntimeSnapshot, syncRecoveredStreamSnapshot, loadCurrentSessionSnapshot } =
    useSessionSnapshotLoader(
      gatewayUrl,
      token,
      isCurrentSessionView,
      { currentSessionViewRef, streamingRef, pendingPermissionsRef },
      {
        setMessages,
        setMessageRatings,
        setRightPanelState,
        setSessionTodos,
        setChildSessions,
        setSessionTasks,
        setPendingPermissions,
        setPendingQuestions,
        setSessionStateStatus,
        setSessionRunQueue,
        setRecoveryActiveStream,
        setLatestUpstreamSummary,
        setRecoveredStreamSnapshot,
        setIsSessionSnapshotReady,
        setSubagentNotices,
        setDispatchAnchors,
      },
    );

  const { loadEarlierHistory, hasMoreHistory } = useSessionHistoryLoader({
    gatewayUrl,
    token,
    currentSessionId,
    reloadKey: sessionReloadNonce,
    currentSessionViewRef,
    messagesRef,
    isCurrentSessionView,
    setMessages,
    setSubagentNotices,
    setDispatchAnchors,
    setServerTotalTurnCount,
  });
  const ensureMessageVisible = useEnsureMessageVisible({
    currentSessionId,
    loadEarlierHistory,
    messages,
    requestMessageScroll,
    setVisibleMessageCount,
    visibleMessageCount,
  });

  const {
    activeStreamMessageId,
    activeStreamRoundStart,
    canStopCurrentSessionStream,
    composerSessionBusyState,
    remoteSessionBusyState,
    sessionReconnecting,
    shouldPollSessionSubresources,
    stopCapability,
    visibleLatestUpstreamSummary,
    visibleReportedStreamUsage,
    visibleStreamBuffer,
    visibleStreamRenderable,
    visibleStreamStartedAt,
    visibleStreamThinkingBlocks,
    visibleStreamThinkingBuffer,
    visibleStreaming,
    visibleStreamingSegments,
  } = useChatSessionRuntimeView({
    activeStreamRoundStartedAt,
    activeStreamStartedAt,
    attachRetryReconnectingSessionId,
    client,
    currentAssistantStreamMessageIdRef,
    currentSessionId,
    inlinePermissionPendingDecision,
    inlineQuestionReplyStatus,
    isPageActive,
    isSessionLoading,
    isSessionSnapshotReady,
    latestUpstreamSummary,
    pendingPermissions,
    pendingQuestions,
    recoveredStreamSnapshot,
    recoveryActiveStream,
    reportedStreamUsage,
    sessionModesHydrated,
    sessionStateStatus,
    sessionTasks,
    streamBuffer,
    streamThinkingBlocks,
    streamThinkingBuffer,
    streaming,
    streamingSegments,
    token,
  });
  const activeGatewayStreamClientRequestId = client.getActiveStreamClientRequestId();
  const activeGatewayStreamSessionId = client.getActiveStreamSessionId();

  useEffect(() => {
    if (!currentSessionId || !token) {
      return;
    }

    // recovery 在途期间必须**既不发请求、也不消费 null 基线**。
    //
    // 切会话时 `lastParentTaskSyncMarkerRef` 被重置为 null，而 `sessionTasks`
    // 也被同步清空 —— 若此处照旧把「清空态」记成基线，基线就变成空串；待
    // recovery 落地、真实任务集到达时 marker 与空串不等，会被误判为「任务集
    // 发生变化」而多打一次 recovery（每次切会话必现的重复请求）。
    //
    // 因此加载中直接返回且不写入 marker：等 `sessionTasks` 随 recovery 落地后
    // 再由下方 `:null` 分支用真实任务集建立基线。
    if (isSessionLoading) {
      return;
    }

    const nextMarker = buildTerminalTaskSyncMarker(sessionTasks);
    if (lastParentTaskSyncMarkerRef.current === null) {
      writeRefCurrent(lastParentTaskSyncMarkerRef, nextMarker);
      return;
    }

    if (
      nextMarker.length === 0 ||
      nextMarker === lastParentTaskSyncMarkerRef.current ||
      streaming
    ) {
      return;
    }

    let cancelled = false;
    const targetSessionId = currentSessionId;
    const expectedSessionViewEpoch = currentSessionViewRef.current.epoch;
    const snapshotController = new AbortController();

    // 走会话 recovery 的在途单飞层：切会话同一 commit 内 ChatPage 的任务同步
    // 与 `run-chat-session-switch-effect`、`useLayoutShared` 读的是同一份快照，
    // 直连 getRecovery 会把同一次切换的快照请求打两遍。
    void fetchSessionRecoveryOnce({
      gatewayUrl,
      token,
      sessionId: targetSessionId,
      messageLimit: INITIAL_TURN_LIMIT,
      // 子会话只要元数据：任务同步只读它们的标题 / 状态 / 条数。
      childTurnLimit: SESSION_RECOVERY_CHILD_TURN_LIMIT,
      signal: snapshotController.signal,
    })
      .then((session) => {
        if (cancelled || !isCurrentSessionView(targetSessionId, expectedSessionViewEpoch)) {
          return;
        }

        const prepared = prepareSessionRecoveryState(session);
        writeRefCurrent(lastParentTaskSyncMarkerRef, nextMarker);
        // Recovery commit involves a full message-list re-render incl.
        // markdown / reasoning / tool cards — keep it non-urgent so React
        // can split work across frames instead of blocking the main thread.
        startSessionSwitchTransition(() => {
          // 如果当前正在流式发送，不更新消息列表——流式状态是权威的，
          // 避免用服务器的旧快照覆盖本地刚添加的用户消息和流式内容。
          // 额外保护：即使 streaming 为 false，但距离流式开始不到 3 秒，也跳过更新。
          const timeSinceStreamStart =
            activeStreamStartedAt !== null ? Date.now() - activeStreamStartedAt : Infinity;
          if (!streamingRef.current && timeSinceStreamStart > 3000) {
            setMessages((previous) => {
              const reconciled = reconcileSnapshotChatMessages(
                previous,
                prepared.normalizedMessages,
              );
              // 额外保护：如果协调后的消息为空，但本地有消息，保留本地消息
              // 这防止在对话完成后消息被意外清空
              if (reconciled.length === 0 && previous.length > 0) {
                return previous;
              }
              return reconciled;
            });
          }
          setMessageRatings(prepared.messageRatings);
          setRightPanelState(
            buildRightPanelStateFromSessionSnapshot(prepared.session, prepared.normalizedMessages),
          );
          setSessionTodos(prepared.sessionTodos);
          setChildSessions(session.children);
          setSessionTasks(session.tasks);
          setPendingPermissions(prepared.pendingPermissions);
          setPendingQuestions(prepared.pendingQuestions);
          // 父任务状态变化（例如子代理结算）会走到这里；通知必须同源刷新，
          // 否则后台子代理完成时用户要等到下一次流式结束才看得到通知行。
          setSubagentNotices(collectSubagentNotices(session.session?.messages ?? []));
          setSessionStateStatus(prepared.sessionStateStatus);
          syncRecoveredStreamSnapshot(
            prepared.session,
            prepared.sessionStateStatus,
            session.activeStream,
            prepared.normalizedMessages,
            // 游标决定 attach 从哪补起：漏传会让本端「以为没有内容」而整轮重放。
            session.runEventCursor ?? null,
          );
        });
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      // 只掐断自己这一份等待；共享请求由在途层按订阅者计数决定何时真正中止。
      snapshotController.abort();
    };
  }, [
    currentSessionId,
    gatewayUrl,
    isCurrentSessionView,
    isSessionLoading,
    sessionTasks,
    streaming,
    syncRecoveredStreamSnapshot,
    token,
  ]);

  useSessionSidebarRunState({
    activeStreamSessionId: activeGatewayStreamSessionId,
    currentSessionId,
    sessionStateStatus,
    streaming,
  });

  // 打开会话即视为「已看过上一轮的失败」：清掉列表里的失败标识（幂等，失败静默）。

  // useScrollManager 刻意声明在此处（而非原先靠后位置）：其 forceFollowToLatest /
  // restoreScrollTop 在下方 session-switch effect 的配置里就要用，声明晚于使用
  // 会被编译器判为「声明前访问」而放弃优化整个 ChatPage。
  // 全部入参（ui 的 refs / setter、currentSessionId、messages、visibleStreaming /
  // visibleStreamBuffer、editorMode）在本行之前均已声明。
  const {
    isFollowingRef,
    handleScroll,
    scrollToBottom,
    forceFollowToLatest,
    isFollowEngaged,
    restoreScrollTop,
  } = useScrollManager(
    {
      scrollRegionRef,
      bottomRef,
      pendingScrollFrameRef,
      contentColumnRef,
      editorPaneRef,
      textareaRef,
    },
    { setShowScrollToBottom, setHasPendingFollowContent },
    {
      sessionKey: currentSessionId,
      messagesLength: messages.length,
      visibleStreaming,
      visibleStreamBufferLength: visibleStreamBuffer.length,
      editorMode,
    },
    {
      // 上滑到顶部附近时动态加载更早的历史消息（本地窗口 / 服务端快照）。
      // 门控走 ref：`hiddenMessageCount` 在下方 `useChatRenderData` 才派生。
      onNearTop: () => {
        if (hiddenMessageCountRef.current > 0) {
          loadEarlierMessagesRef.current?.();
        }
      },
      nearTopThreshold: 120,
      nearTopDebounceMs: 800,
    },
  );

  useEffect(() => {
    return runChatSessionSwitchEffect({
      activateSessionView,
      activeSessionRef,
      activeStreamStartedAtRef,
      attachAttemptedSessionRef,
      cancelAttachRetry,
      chatView,
      clearSessionMetadataDirty,
      currentAssistantStreamMessageIdRef,
      currentLoadedSessionIdRef,
      // 缓存恢复分支在「上次离开时就在最新处」时用它贴底（而不是按绝对值
      // 恢复位置）——见 run-chat-session-switch-effect 的缓存恢复注释。
      forceFollowToLatest,
      gatewayUrl,
      // 只认**本会话**的活跃流游标：client 是组件级单例，别的会话的快照不能拿来当
      // 本会话的内容覆盖范围。
      getActiveStreamLastSeq: (targetSessionId) =>
        client.getActiveStreamSessionId() === targetSessionId
          ? client.getActiveStreamLastSeq()
          : null,
      isCurrentSessionView,
      isFollowEngaged,
      lastPersistedSessionMetadataSnapshotRef,
      latestUpstreamSummary,
      messagesRef,
      messagesOwnerSessionIdRef,
      navigateToHome,
      navigateToSession,
      pendingBootstrapSessionRef,
      pendingSessionNormalizeTimeoutRef,
      reportedStreamUsageRef,
      resetStreamState,
      restoreScrollTop,
      rightPanelStateRef,
      savedChatDefaultsRef,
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
      setIsSessionSnapshotReady,
      setManualAgentId,
      setMessageRatings,
      setMessages,
      setMessagesOwnerSessionId,
      setPendingPermissions,
      setPendingQuestions,
      setPendingSnapshotNewMessageCount,
      setPermissionMode,
      setReasoningEffort,
      setContextWindowOverride: setSessionContextWindowOverride,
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
      tokenRef: sessionSwitchTokenRef,
      webSearchAvailable,
      DEFAULT_VISIBLE_MESSAGE_COUNT,
      INITIAL_TURN_LIMIT,
    });
  }, [
    activateSessionView,
    chatView,
    clearSessionMetadataDirty,
    cancelAttachRetry,
    gatewayUrl,
    isCurrentSessionView,
    navigateToHome,
    navigateToSession,
    resetStreamState,
    sessionId,
    sessionReloadNonce,
    sessionViewCache,
    syncRecoveredStreamSnapshot,
    // 刻意不含 `token` 值：token 轮换与会话身份无关，放进来会让「已停止的会话」
    // 每 ~13 分钟整体重载一次（骨架屏 + 状态归零 + 全量 recovery）。effect 内
    // 通过 `sessionSwitchTokenRef` 读取最新 token，语义不变。
    // 只保留「有没有令牌」这个布尔量，保证鉴权就绪时仍会跑一次。
    hasSessionToken,
  ]);

  useChatDataLoaders({
    currentSessionId,
    // 传文件浏览根（而非 effectiveWorkingDirectory）：未绑定会话同样加载
    // 默认工作区的文件树，让 @ 引用在无工作区会话里可用。
    effectiveWorkingDirectory: fileBrowseRoot,
    workspace,
    workspaceTreeVersion,
    setWorkspaceFileItems,
    token,
    gatewayUrl,
    rightOpen,
    rightTab,
    setMcpServers,
  });

  useSessionRecoveryPolling({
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
  });

  // 收尾对账的**被动**触发点：`onDone` 那条链的前提是「客户端收到了 done」，而 done
  // 本身会丢（WS 断开 / SSE 回退没接管 / 单条事件超限被跳过）。会话从 running 落到
  // idle 的那一刻是唯一还能观察到的信号 —— 此时若本地仍有未结算的工具卡，就按同一套
  // 退避链补一次（见 hook 头部四道闸门：只在边沿、归属未换、本地真有残留、按会话冷却）。
  useToolSettlementWatchdog({
    currentSessionId,
    currentSessionViewRef,
    isPageActive,
    isSessionSnapshotReady,
    loadCurrentSessionSnapshot,
    messagesRef,
    sessionStateStatus,
    streamingRef,
    turnLimit: INITIAL_TURN_LIMIT,
  });

  // 「状态疑似卡住但无活跃流」检测与恢复入口（"批准后卡住"的客户端兜底）：
  // 网关侧 resume 早期失败若未把会话状态收敛回 idle，会话会永远停在 running 却
  // 没有活跃流——attach 重试全部落空、发送键被无限禁用。超过阈值后状态条展示
  // 「重新同步」：stop-active 权威收敛（无活跃流时是纯状态修复，语义安全）+
  // 刷新本地快照。
  //
  // 覆盖两种形态：① running 且无活跃流（应为 idle）；② paused 且会话级待办为 0
  // （交互已在别端 / 自动裁决消化，但 state_status 仍是 paused——这种形态下会话
  // 既不会自己收敛，也不会被 attach 逻辑修正）。**paused + 有待办**是正常等待态，
  // 由 useStaleRunningResync 的 pendingInteractionCount 排除，不会亮按钮。
  //
  // 已知取舍：stop-active 的既有语义是「整会话停止」——会连带作废该会话全部
  // 待审批 / 待回答。形态 ① 下那些待办本就卡在不可操作的界面上；形态 ② 下会话级
  // 待办已为 0，无可作废对象。网关修复（stream-runtime.ts 的
  // convergeSessionStateAfterFailedResume、session-runtime-state.ts 的
  // reconcileSessionStateStatus）上线后这两种形态都不再产生，此处仅纵深防御。
  // 另注：/status 的待办列表只取 `status = 'pending'`，而后端 paused 判定把
  // `deciding` 也算未处理——差异只存在于毫秒级裁决窗口与「僵尸 deciding」，
  // 后者恰好需要这个兜底来清理。
  const handleStaleRunningResync = useCallback(async () => {
    if (!currentSessionId || !token) {
      return;
    }
    try {
      await createSessionsClient(gatewayUrl).stopActiveStream(token, currentSessionId);
    } catch (error) {
      toast(error instanceof Error ? error.message : '重新同步失败', 'error');
      return;
    }
    requestCurrentSessionRefresh(currentSessionId);
  }, [currentSessionId, gatewayUrl, token]);

  const staleRunningResync = useStaleRunningResync({
    // 传**游标**而不是「有没有活跃流」：僵尸回合的 in-flight 占位仍在，`/recovery`
    // 会一直返回 activeStream，按布尔值判定会让「重新同步」永不出现（用户失去唯一
    // 的权威收敛入口）。游标只有真的产出新事件才前进，停滞才是「没有进展」的证据。
    activeStreamLastSeq: recoveryActiveStream?.lastSeq ?? null,
    isPageActive,
    onResync: handleStaleRunningResync,
    // 会话级待办数：paused + 有待办是「等待审批 / 等待回答」的正常态，不能亮恢复入口；
    // paused + 待办为 0 只可能是状态残留（交互已在别端 / 自动裁决消化），需要兜底。
    pendingInteractionCount: pendingPermissions.length + pendingQuestions.length,
    sessionId: currentSessionId,
    status: remoteSessionBusyState,
  });

  // 下面三个写入器把「改父组件 ref」收回到组件内：hook 内直接写 ref 会被
  // React Compiler 判为 mutating hook arguments，从而放弃编译整个 ChatPage。
  const markSessionCacheRestoreConsumed = useCallback((): void => {
    sessionRestoredFromCacheRef.current = false;
  }, [sessionRestoredFromCacheRef]);

  const setLastAnchorMessageId = useCallback(
    (id: string | null): void => {
      // `lastAnchorMessageIdRef` 来自 hook 返回值，直接写会被 React Compiler
      // 判为不可变值的变更并放弃优化整个 ChatPage。
      writeRefCurrent(lastAnchorMessageIdRef, id);
    },
    [lastAnchorMessageIdRef],
  );

  const setModelSelectionSource = useCallback(
    (
      source: Parameters<
        Parameters<typeof useSessionMetadataPersist>[0]['setModelSelectionSource']
      >[0],
    ): void => {
      sessionModelSelectionSourceRef.current = source;
    },
    [sessionModelSelectionSourceRef],
  );
  useSessionMetadataPersist({
    activeModelId,
    activeProviderId,
    activeSessionRef,
    buildSessionMetadata,
    clearSessionMetadataDirty,
    currentSessionId,
    gatewayUrl,
    lastPersistedSessionMetadataSnapshotRef,
    providers,
    requestSessionListRefresh,
    sessionMetadataDirty,
    sessionModesHydrated,
    sessionModelSelectionSourceRef,
    setModelSelectionSource,
    token,
  });

  useChatScrollSettleEffects({
    forceFollowToLatest,
    isFollowEngaged,
    isPageActive,
    isSessionSnapshotReady,
    markSessionCacheRestoreConsumed,
    messagesLength: messages.length,
    sessionRestoredFromCacheRef,
  });

  // 「N 条新消息」入口的收口：用户回到列表底部（跟随恢复）后清零。
  // 只在 `showScrollToBottom` 转 false 时清：它由滚动管理器按「是否离开底部」裁决，
  // 比在点击回调里清更可靠——用户也可能是自己滚回去的。
  useEffect(() => {
    if (showScrollToBottom) return;
    setPendingSnapshotNewMessageCount((previous) => (previous === 0 ? previous : 0));
  }, [showScrollToBottom, setPendingSnapshotNewMessageCount]);

  const {
    handleCopyMessage,
    handleCopyMessageGroup,
    handleEditRetryMessage,
    handleRetryMessage,
    buildMessageActions,
  } = useChatMessageActions({
    messages,
    messageRatings,
    onToggleMessageRating: handleToggleMessageRating,
    setHistoryEditPrompt,
    setRetryPrompt,
  });

  const {
    appendTextToComposer,
    focusComposerWithText,
    handleEditPreviousUserMessage,
    handleRetryLastFailedTurn,
    handleStartNewSession,
  } = useChatComposerShortcuts({
    currentSessionId,
    handleEditRetryMessage,
    handleRetryMessage,
    messages,
    navigate,
    selectedSshConnectionId,
    selectedWorkspacePath,
    setDialogueMode,
    setRunCodeDisabled,
    setInput,
    textareaRef,
  });

  useEffect(() => {
    // `openawork:composer-reference` 是 window 级广播：keep-alive 缓存路由下非活动
    // 页面保持挂载，不按激活态门控时多实例会同时把引用追加进各自输入框（即非当前
    // 会话）。未激活即不注册监听，失活清理、激活重挂。
    if (!isPageActive) return;

    const handleComposerReference = (event: Event) => {
      if (!isComposerReferenceEvent(event)) {
        return;
      }

      appendTextToComposer(event.detail.text);
    };

    window.addEventListener(COMPOSER_REFERENCE_EVENT_NAME, handleComposerReference);
    return () => {
      window.removeEventListener(COMPOSER_REFERENCE_EVENT_NAME, handleComposerReference);
    };
  }, [appendTextToComposer, isPageActive]);

  const { createBranchSessionFromMessage } = useChatBranchSession({
    token,
    gatewayUrl,
    currentSessionId,
    activeSessionRef,
    pendingBootstrapSessionRef,
    setCurrentSessionId,
    setMessages,
    clearSessionMetadataDirty,
    buildSessionMetadata,
    lastPersistedSessionMetadataSnapshotRef,
    setSessionModesHydrated,
    resetStreamState,
    setStreamError,
    focusComposerWithText,
    requestSessionListRefresh,
    navigateToSession: (nextSessionId) => {
      void navigate(`/chat/${nextSessionId}`);
    },
    sendMessage,
  });

  async function ensureSession() {
    return runEnsureSession({
      activateSessionView,
      activeModelId,
      activeProviderId,
      activeSessionRef,
      applySavedImageDefaults,
      buildSessionMetadata,
      clearSessionMetadataDirty,
      currentSessionId,
      currentSessionViewRef,
      draftThinkingOverrideRef,
      gatewayUrl,
      hasAppliedSavedImageDefaultsRef,
      lastPersistedSessionMetadataSnapshotRef,
      loadSavedChatDefaults,
      navigate,
      pendingBootstrapSessionRef,
      providers,
      reasoningEffort,
      savedChatDefaultsRef,
      sessionModelSelectionSourceRef,
      setActiveModelId,
      setActiveProviderId,
      setCurrentSessionId,
      setProviders,
      setReasoningEffort,
      setSessionModesHydrated,
      setThinkingEnabled,
      thinkingEnabled,
      token,
    });
  }

  const appendImageGenerationSummaryMessage = useAppendImageGenerationSummary({ setMessages });

  // 提交单飞闩：从点击到 `startStandardChatStream` 置位 streaming 之间存在异步窗口
  // （新建会话、上传附件都可能有秒级延迟），期间 streaming / streamingRef 都还是
  // false，第二次点击会绕过 runSendMessage 的忙判定再起一个流，两个流撞在一起被
  // 网关单飞锁拒成 SESSION_ALREADY_RUNNING——用户看到的就是「第一次没反应，再点
  // 一次报错」。闩在入口同步置位、结算即释放；释放后若流已在跑，由 streamingRef 兜底。
  const sendingRef = useRef(false);

  // useProviderModelInfo 刻意声明在此处（而非原先靠后位置）：其 activeModelOption /
  // effectiveProviderId / effectiveModelId 在下方 sendMessage 的配置里就要用，
  // 声明晚于使用会被编译器判为「声明前访问」而放弃优化整个 ChatPage。
  // 全部入参（providers / activeProviderId / activeModelId / savedChatDefaultsRef /
  // setter）在本行之前均已声明。
  const {
    activeProvider,
    providerCatalog,
    activeModelOption,
    activeModelCanConfigureThinking,
    activeModelTooltip,
    effectiveProviderId,
    effectiveModelId,
  } = useProviderModelInfo({
    providers,
    activeProviderId,
    activeModelId,
    // 传 ref 而不是渲染期读出的值：`savedChatDefaultsRef.current` 只能在异步加载
    // 回调（loadSavedChatDefaults）里改写，而渲染期读 ref 会被 React Compiler 判定为
    // "Cannot access refs during render" 并放弃优化整个 ChatPage。hook 内部以参数对象
    // 成员访问取 `.current?.providerId / modelId`，等价于原来的渲染期读取。
    chatDefaultsRef: savedChatDefaultsRef,
    // 已有会话路由但会话 metadata 尚未水合：这一窗口内不得用全局默认值填补空选型，
    // 否则会话自己的模型绑定到达时已经被默认模型抢先占位（见
    // use-provider-model-info 的 `sessionBindingPending` 说明）。
    sessionBindingPending: Boolean(sessionId) && !sessionModesHydrated,
    setActiveProviderId,
    setActiveModelId,
  });

  /**
   * 叠上**会话级**上下文挡位后的模型选项，仅供「上下文占用条」与「模型弹层」消费。
   *
   * 会话未覆盖时返回 `activeModelOption` 原引用（见模块级函数注释），其它字段不变。
   */
  const effectiveActiveModelOption = applyContextWindowOverride(
    activeModelOption,
    sessionContextWindowOverride,
  );
  // 模型只限制当前生效值，不把临时降档或不可配置写回用户的会话选择。
  const effectiveThinking = normalizeChatThinkingState({
    providerType: activeProvider?.type,
    modelId: activeModelOption?.id ?? effectiveModelId,
    declaredSupportsThinking: activeModelOption?.supportsThinking === true,
    thinkingEnabled,
    reasoningEffort,
    reasoningOptions: activeModelOption?.reasoningOptions,
  });

  // 长生命周期 send / attach 回调通过 ref 使用最新布局与工作区，避免捕获旧路由。
  const openBrowserPreviewRef = useRef<
    ((url?: string, mode?: 'newTab' | 'currentTab') => void) | null
  >(null);

  async function sendMessage(
    overrideText?: string,
    options?: {
      existingInputParts?: InputImageContent[];
      forcedSessionId?: string;
      queuedAttachmentItems?: AttachmentItem[];
      queuedFiles?: File[];
      queuedMessageId?: string;
    },
  ): Promise<boolean> {
    if (sendingRef.current) {
      // 队列来源的发送是后台行为，静默返回即可（flush 会自行回填并退避重试）；
      // 用户手动再点则必须给出反馈，否则又一次「看起来没反应」。
      if (!options?.queuedMessageId) {
        toast('上一条消息正在发送中，请稍候', 'warning');
      }
      return false;
    }
    sendingRef.current = true;
    return runSendMessage(
      {
        activeModelOption,
        activeProvider,
        activeSessionRef,
        appendAssistantEventMessages,
        appendCommandCard,
        appendImageGenerationSummaryMessage,
        bumpCompanionPanelSignal,
        client,
        composerCommandDescriptors,
        currentAssistantStreamMessageIdRef,
        currentSessionId,
        devServerDetectedTerminalIdsRef,
        dialogueMode,
        effectiveAgentId,
        effectiveModelId,
        effectiveProviderId,
        ensureSession,
        gatewayUrl,
        generateImageForSession,
        hasConfiguredImageModel,
        imageGenerationBusy,
        imageGenerationMode,
        imageModelLabel,
        isFollowingRef,
        loadCurrentSessionSnapshot,
        loadPendingQuestionForSession,
        prefersReducedMotion,
        queuedComposerScope,
        reasoningEffort,
        remoteSessionBusyState: composerSessionBusyState,
        resetStreamState,
        resolveAssistantCapabilityKind,
        rightOpenRef,
        scheduleStreamReveal,
        scrollToBottom,
        selectedImageEditReferenceArtifact,
        sessionModelSelectionSourceRef,
        sessionModesHydrated,
        sessionTerminals,
        setActiveStreamFirstTokenLatencyMs,
        setActiveStreamRoundStartedAt,
        setActiveStreamStartedAt,
        openBrowserPreview: (url, mode) => openBrowserPreviewRef.current?.(url, mode),
        setChildSessions,
        setHasPendingFollowContent,
        setInput,
        setLatestGeneratedImageResult,
        setLatestUpstreamSummary,
        setMessages,
        setPendingPermissions,
        setPendingQuestions,
        setReportedStreamUsage,
        setRightOpen,
        setRightPanelState,
        setRightTab,
        setSessionReloadNonce,
        setSessionStateStatus,
        setSessionTasks,
        setShowScrollToBottom,
        setStoppingStream,
        setStreamBuffer,
        setStreamError,
        setStreamThinkingBlocks,
        setStreamThinkingBuffer,
        setStreaming,
        setStreamingSegments,
        streamFrameHandleRef,
        streamBufferRef,
        streamThinkingBlocksRef,
        streamingSegmentsRef,
        stoppingStreamRef,
        streamRevealNextAllowedAtRef,
        streamRevealTargetCodePointsRef,
        streamRevealTargetRef,
        streamRevealVisibleCodePointCountRef,
        streamRevealVisibleRef,
        streaming,
        streamingRef,
        thinkingEnabled,
        token,
        webSearchEnabled,
        yoloMode,
        INITIAL_TURN_LIMIT,
      },
      overrideText,
      options,
    ).finally(() => {
      sendingRef.current = false;
    });
  }

  const {
    resolveAssistantCapabilityKind,
    appendAssistantDerivedMessages,
    appendAssistantEventMessages,
  } = useAssistantMessageProcessing({
    composerWorkspaceCatalog,
    setMessages,
  });

  const { stopActiveMessage } = useChatStopActiveMessage({
    client,
    currentSessionId,
    currentSessionViewRef,
    gatewayUrl,
    initialTurnLimit: INITIAL_TURN_LIMIT,
    loadCurrentSessionSnapshot,
    logger,
    pendingStreamRevealFrameRef,
    requestSessionListRefresh,
    setStoppingStream,
    setStreamError,
    stopCapability,
    stoppingStream,
    stoppingStreamRef,
    streamRevealNextAllowedAtRef,
    streamRevealTargetCodePointsRef,
    streamRevealTargetRef,
    streamRevealVisibleCodePointCountRef,
    streamRevealVisibleRef,
    streaming,
    token,
  });

  const handleRetryMcpServer = useMcpServerRetry({ gatewayUrl, setMcpServers, token });

  // ─── 统一工作区面板（Fusion 桌面）────────────────────────────────────────
  // 编辑器 / 浏览器预览在 Fusion 桌面的唯一入口是会话面板的「代码 / 预览」一级
  // tab（共享一个常驻工作区 pane，全屏提升到主内容区）；主内容区的 ChatEditorPane
  // 只服务于移动端与面板的「放大」提升。经典布局保持原分屏行为。
  const dockOwnsWorkspacePanels = isFusionLayout && !isMobileViewport;

  // 浏览器宿主面由「谁可见」派生（见 hook 注释）：提升 / 分屏态归主内容区，
  // 否则归停靠面板。面板 pane 常驻挂载，因此互斥不能依赖挂载 / 卸载副作用；
  // 页面失活（CachedRouteOutlet 缓存）时必须归还 'editor'，否则切到 Team 后
  // 残留的 'dock' 会让团队页浏览器实例永远拿不到宿主面。
  useFusionWorkspaceBrowserSurface({
    enabled: dockOwnsWorkspacePanels && pageActivation,
    editorMode,
  });

  const openWorkspacePanelTab = (tab: 'code' | 'preview') => {
    setSidePanelActiveTab(tab);
    setReviewPanelOpened(true);
  };

  const promoteWorkspaceTab = (tab: 'code' | 'browser') => {
    startSessionSwitchTransition(() => {
      promoteFusionWorkspaceTab(
        { setEditorFullScreen, setEditorMode, setEditorPaneTab, setReviewPanelOpened },
        tab,
      );
    });
  };

  const collapseWorkspaceToPanel = () => {
    startSessionSwitchTransition(() => {
      collapseFusionWorkspaceToPanel({
        setEditorFullScreen,
        setEditorMode,
        setEditorPaneTab,
        setReviewPanelOpened,
      });
    });
  };

  // 移动端：底部 tab 面板的「浏览器」tab 承接预览（`mobile-panel` 分支）。
  //
  // tab id 必须是 `browser` 而不是 `preview`：移动端底部面板的 tab 集是
  // files / browser / review / context，桌面那个 `preview` 会被
  // `resolveMobilePanelTab` 收敛成 `review` —— 写 `preview` 等于点了没反应。
  const openMobileBrowserPanel = () => {
    setSidePanelActiveTab('browser');
    setReviewPanelOpened(true);
  };

  // 命令面板 / `/browser` 事件 / agent 浏览器工具调用共用：桌面 Fusion 落到面板的
  // 「预览」一级 tab（空态带地址输入，绝不伪造默认地址）；移动端落到下方底部面板
  // 的「浏览器」tab；经典布局保持原分屏行为。
  const openBrowserPreview = useOpenFusionBrowserPreview({
    browserScopeKey,
    browserPreviewUrl,
    collapseWorkspaceToPanel,
    dockOwnsWorkspacePanels,
    editorMode,
    isMobileViewport,
    openMobileBrowserPanel,
    openPreviewPanel: () => openWorkspacePanelTab('preview'),
    setBrowserPreviewUrl,
    setEditorMode,
    setEditorPaneTab,
  });

  // `/browser` 事件只在 messages 变化时重新订阅，而路由决策依赖 editorMode /
  // 布局；这里暴露最新编排，避免事件落进旧闭包（提升态下点了没反应）。
  useEffect(() => {
    openBrowserPreviewRef.current = openBrowserPreview;
  });

  // 聊天消息 / 工具输出 / 文件预览里的 markdown 链接点击 → 落到会话面板「预览」一级
  // tab（Fusion 桌面）或主内容区浏览器 tab（经典 / 移动端），与 `/open <url>` 的编排
  // 保持一致。事件只在当前页激活时认领；CachedRouteOutlet 会同时挂载多个页面。
  const openLinkPreview = (url: string) => openBrowserPreview(url, 'currentTab');
  useLinkPreviewRequest(pageActivation, openLinkPreview);

  const { appendCommandCard, handleCompactCurrentSession, handleSaveFile, handleSplitMouseDown } =
    useChatUiActions({
      token,
      gatewayUrl,
      currentSessionId,
      activeSessionRef,
      composerCommandDescriptors,
      appendAssistantDerivedMessages,
      appendAssistantEventMessages,
      resolveAssistantCapabilityKind,
      setRightPanelState,
      setRightOpen,
      setRightTab,
      saveFile: fileEditor.saveFile,
      setSaving,
      splitDragging,
      splitContainerRef,
      setSplitPos,
    });
  useChatFileOpen({
    dockOwnsWorkspacePanels,
    openFile: fileEditor.openFile,
    openFileRef: openRef,
    setFileEditorAvailable,
    setSidePanelActiveTab,
    setReviewPanelOpened,
    setEditorMode,
    setEditorPaneTab,
  });

  // ─── 重试与历史编辑域 — 抽到 useChatRetryAndEdit。
  // 参见 docs/architecture/chat-page-split-plan.md 域 E。
  const handleRollbackApplied = useRollbackDerivedCleanup({
    childSessions,
    sessionTasks,
    setChildSessions,
    setSelectedChildSessionId,
    setSessionTasks,
    setSubagentNotices,
    subagentNotices,
    setDispatchAnchors,
    dispatchAnchors,
  });

  const { handleRetryInCurrentSession, handleEditResendInCurrentSession, handleRetryInNewSession } =
    useChatRetryAndEdit({
      gatewayUrl,
      token,
      currentSessionId,
      messages,
      setMessages,
      resetStreamState,
      setStreamError,
      getActiveSessionId: () => activeSessionRef.current,
      retryPrompt,
      setRetryPrompt,
      historyEditPrompt,
      sendMessage,
      createBranchSessionFromMessage,
      onOpenFileChangesPanel: openFileChangesPanel,
      onRollbackApplied: handleRollbackApplied,
    });

  useEffect(() => {
    return runSessionAttachEffect({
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
      openBrowserPreview: (url, mode) => openBrowserPreviewRef.current?.(url, mode),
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
    });
  }, [
    activeGatewayStreamSessionId,
    activeModelId,
    activeProviderId,
    attachRetryExhausted,
    attachRetryNonce,
    attachRetryScheduledSessionId,
    client,
    cancelAttachRetry,
    currentSessionId,
    isCurrentSessionRequest,
    isPageActive,
    isSessionSnapshotReady,
    loadCurrentSessionSnapshot,
    prefersReducedMotion,
    appendAssistantEventMessages,
    recoveryActiveStream,
    recoveredStreamSnapshot,
    resetStreamState,
    resolveAssistantCapabilityKind,
    scheduleStreamReveal,
    scheduleAttachRetry,
    sessionStateStatus,
    sessionModesHydrated,
    setStreamError,
    streaming,
  ]);

  const composerVariant =
    messages.length === 0 &&
    !visibleStreaming &&
    visibleStreamBuffer.length === 0 &&
    !remoteSessionBusyState
      ? 'home'
      : 'session';
  // 工作区绑定锁：会话一旦产生消息（或正在流式 / 远端运行 / 历史仍在加载）即锁定绑定。
  // 只有「尚未开始对话」的新会话允许快速调整绑定，避免对话开始后误改上下文目录。
  const workspaceBindingLocked =
    messages.length > 0 ||
    streaming ||
    remoteSessionBusyState !== null ||
    (currentSessionId !== null && (isSessionLoading || !isSessionSnapshotReady));
  const canAdjustWorkspaceBinding = !workspaceBindingLocked;

  /**
   * 工作区绑定的统一落地点：草稿态只改本地选中值；已有会话（且绑定未锁定）时同步 PATCH 到网关。
   * 绑定锁兜底：即使入口在锁定后仍被触发，也不会修改已开始对话的会话。
   *
   * 这里只处理**本地**目录：入口是输入框工作区菜单与本地文件树，列表数据来自
   * `useLocalSavedWorkspacePaths()`（已过滤掉远端目录），所以 `sshConnectionId` 恒为 null。
   * 远端工作区必须走 `applySshWorkspaceSelection`，否则会被当成裸路径绑到本机。
   */
  // 同 clearWorkspaceSelection：方法调用会被推断为整个 workspace 依赖 → 取成局部量，
  // 与依赖数组里的 setWorkspace 精确对应（useWorkspace 内该值为 useCallback，身份不变）。
  const { setWorkspace } = workspace;
  const applyWorkspaceSelection = useCallback(
    async (path: string): Promise<void> => {
      const normalizedPath = path.trim();
      if (!normalizedPath) {
        return;
      }

      // `currentSessionId && canAdjustWorkspaceBinding` 是值块：留在 try 内会让编译器脱靶，
      // 故先算好布尔量。
      const shouldRebindWorkspace = Boolean(currentSessionId && canAdjustWorkspaceBinding);
      try {
        if (shouldRebindWorkspace) {
          await setWorkspace(normalizedPath);
        }
        addSavedWorkspace({ workspacePath: normalizedPath, sshConnectionId: null });
        setSelectedWorkspacePath(normalizedPath);
        setFileTreeRootPath(normalizedPath);
        // 绑定本地目录即清理草稿态 SSH 连接：否则菜单会继续标注「远端」，
        // 且新建会话会把残留的 sshConnectionId 写进元数据。
        setSelectedSshConnectionId(null);
      } catch (error: unknown) {
        toast(error instanceof Error ? error.message : '绑定工作区失败', 'error');
      }
    },
    [
      addSavedWorkspace,
      canAdjustWorkspaceBinding,
      currentSessionId,
      setFileTreeRootPath,
      setSelectedSshConnectionId,
      setSelectedWorkspacePath,
      setWorkspace,
    ],
  );

  /**
   * SSH 远端工作区的统一落地点：草稿态只记本地选中值（远端路径 + 连接 id）；
   * 已有会话（未锁定）时同步完成「会话↔连接绑定 + 会话元数据更新」，并立即
   * 刷新工作区显示。远端目录不写入本地文件树根，避免向本地 /workspace/* 发起
   * 对远端路径的无效请求。错误向上抛出，由选择弹窗就地展示。
   */
  const applySshWorkspaceSelection = useCallback(
    async (selection: SshWorkspaceSelection): Promise<void> => {
      const normalizedPath = selection.path.trim();
      if (!normalizedPath) {
        return;
      }

      if (currentSessionId && canAdjustWorkspaceBinding) {
        if (!token) {
          throw new Error('未登录，无法绑定远端工作区。');
        }
        await createSshClient(gatewayUrl).bind(token, selection.connectionId, currentSessionId);
        await createSessionsClient(gatewayUrl).updateMetadata(token, currentSessionId, {
          workingDirectory: normalizedPath,
          sshConnectionId: selection.connectionId,
        });
        setActiveSessionWorkspace(currentSessionId, normalizedPath, selection.connectionId);
      }

      setSelectedWorkspacePath(normalizedPath);
      setSelectedSshConnectionId(selection.connectionId);
      setFileTreeRootPath(null);
    },
    [
      canAdjustWorkspaceBinding,
      currentSessionId,
      gatewayUrl,
      setActiveSessionWorkspace,
      setFileTreeRootPath,
      setSelectedSshConnectionId,
      setSelectedWorkspacePath,
      token,
    ],
  );

  /**
   * 「新建工作空间」入口的落地收口（本地 / SSH）：只登记工作区 + 设为全局选中，
   * **不改写当前会话的工作区绑定**——理由与被守住的不变量见
   * `use-created-workspace-selection.ts` 的模块注释（复用「选择工作区」的收口会把
   * 创建前活跃的会话搬进刚建好的空目录）。
   */
  const { applyCreatedWorkspaceSelection, applyCreatedSshWorkspaceSelection } =
    useCreatedWorkspaceSelection();

  /**
   * 工作区选择弹窗：本地 + SSH 双来源。与侧栏头部 ＋ 共用同一份接线
   * （来源状态、SSH 连接 CRUD、两个弹窗的 props 组装），避免两处各写一套。
   *
   * 数据源注入 `useWorkspace` 的实现：它带着会话/ SSH 读取身份，与迁移前的
   * 内联行为逐字节一致。
   */
  const {
    openLocal,
    openSsh: openSshWorkspacePicker,
    localPickerProps,
    sshPickerProps,
    sshConnections,
  } = useWorkspacePickerSources({
    gatewayUrl,
    token,
    initialPath: effectiveWorkingDirectory ?? undefined,
    initialSshConnectionId: selectedSshConnectionId,
    onSelectLocal: applyWorkspaceSelection,
    onSelectSsh: applySshWorkspaceSelection,
    onCreateLocal: applyCreatedWorkspaceSelection,
    onCreateSsh: applyCreatedSshWorkspaceSelection,
    localSource: {
      fetchTree: workspace.fetchTree,
      createDirectory: workspace.createDirectory,
      validatePath: workspace.validatePath,
      loading: workspace.loading,
    },
    sshSource: {
      fetchTree: workspace.fetchSshTree,
      createDirectory: workspace.createSshDirectory,
    },
  });

  /**
   * 「调整绑定工作区」所有入口的统一收口：可调整时打开选择器；已锁定则提示并忽略，
   * 让文件树 / 侧栏里的切换入口在对话开始后自然失效。
   */
  const requestWorkspaceBindingChange = useCallback(() => {
    if (workspaceBindingLocked) {
      toast('会话已开始对话，工作区绑定已锁定', 'warning');
      return;
    }

    openLocal();
  }, [openLocal, workspaceBindingLocked]);
  const activeHostConnectionId = currentSessionId
    ? workspace.sshConnectionId
    : selectedSshConnectionId;
  const workspaceHostLabel = useMemo(() => {
    if (!activeHostConnectionId) {
      return '本机';
    }
    const matched = sshConnections.find((connection) => connection.id === activeHostConnectionId);
    if (!matched) {
      return 'SSH';
    }
    const name = matched.name?.trim();
    return `SSH · ${name && name.length > 0 ? name : `${matched.username}@${matched.host}:${matched.port}`}`;
  }, [activeHostConnectionId, sshConnections]);
  const workspaceBindingChip = useMemo<WorkspaceBindingChipState>(
    () => ({
      label: effectiveWorkingDirectory
        ? getPathBasename(effectiveWorkingDirectory, effectiveWorkingDirectory)
        : UNBOUND_WORKSPACE_LABEL,
      fullPath: effectiveWorkingDirectory,
      hostLabel: workspaceHostLabel,
      ...(canAdjustWorkspaceBinding ? { onSelect: requestWorkspaceBindingChange } : {}),
    }),
    [
      canAdjustWorkspaceBinding,
      effectiveWorkingDirectory,
      requestWorkspaceBindingChange,
      workspaceHostLabel,
    ],
  );

  /** 「不绑定工作区」：解除当前绑定；已有会话时同步清空网关侧 metadata。 */
  // 同上:方法调用 → 取成局部量,依赖精确对应。
  const { clearWorkspace } = workspace;
  const clearWorkspaceSelection = useCallback(async (): Promise<void> => {
    // 同上：`&&` 值块先算好布尔量，避免留 try 内。
    const shouldClearWorkspace = Boolean(currentSessionId && canAdjustWorkspaceBinding);
    try {
      if (shouldClearWorkspace) {
        await clearWorkspace();
      }
      setSelectedWorkspacePath(null);
      setSelectedSshConnectionId(null);
      setFileTreeRootPath(null);
    } catch (error: unknown) {
      toast(error instanceof Error ? error.message : '解除工作区绑定失败', 'error');
    }
  }, [
    canAdjustWorkspaceBinding,
    currentSessionId,
    setFileTreeRootPath,
    setSelectedSshConnectionId,
    setSelectedWorkspacePath,
    clearWorkspace,
  ]);

  /** 「打开本地文件夹」：桌面端调用原生选择器，浏览器端退化为完整浏览弹窗。 */
  const openLocalWorkspaceFolder = useCallback((): void => {
    if (!isTauriRuntime()) {
      openLocal();
      return;
    }

    void pickDesktopFolder()
      .then(async (pickedPath) => {
        if (pickedPath) {
          await applyWorkspaceSelection(pickedPath);
        }
      })
      .catch((error: unknown) => {
        toast(error instanceof Error ? error.message : '打开系统文件夹选择器失败', 'error');
      });
  }, [applyWorkspaceSelection, openLocal]);

  /** 「新建工作空间」：打开浏览弹窗并直接展开新建文件夹表单。 */
  const createWorkspaceFromComposer = useCallback((): void => {
    openLocal('create');
  }, [openLocal]);

  /**
   * 「连接 SSH 远端目录」：直接以 SSH 来源打开工作区选择弹窗，复用
   * SshWorkspacePickerModal 的连接选择 → 远端目录浏览 → 绑定流程。
   */
  const openSshWorkspaceFromComposer = useCallback((): void => {
    openSshWorkspacePicker();
  }, [openSshWorkspacePicker]);

  /** 草稿态绑定的 SSH 连接摘要：供 composer 工作区菜单标注「远端执行」。 */
  const composerSshConnection = useMemo<ComposerSshConnectionSummary | null>(() => {
    if (!selectedSshConnectionId) {
      return null;
    }

    const matched = sshConnections.find((connection) => connection.id === selectedSshConnectionId);
    if (!matched) {
      // 连接列表尚未加载（懒加载）时先给出通用标签，避免菜单显示成未绑定。
      return { id: selectedSshConnectionId, label: 'SSH 远端连接' };
    }

    const name = matched.name?.trim();
    return {
      id: matched.id,
      label: name && name.length > 0 ? name : `${matched.username}@${matched.host}:${matched.port}`,
    };
  }, [selectedSshConnectionId, sshConnections]);

  /** 输入框外壳上方的「选择工作空间」下拉；仅在绑定未锁定时渲染（新建会话未发首条消息）。 */
  const composerWorkspaceSlot = canAdjustWorkspaceBinding ? (
    <ComposerWorkspaceMenu
      currentPath={effectiveWorkingDirectory}
      savedWorkspacePaths={savedWorkspacePaths}
      busy={workspace.loading}
      onSelectWorkspace={applyWorkspaceSelection}
      onClearWorkspace={clearWorkspaceSelection}
      onCreateWorkspace={createWorkspaceFromComposer}
      onOpenLocalFolder={openLocalWorkspaceFolder}
      onOpenSshWorkspace={openSshWorkspaceFromComposer}
      currentSshConnection={composerSshConnection}
    />
  ) : null;
  const activeSubAgentCount = subAgentRunItems.filter((item) => isActiveStatus(item.status)).length;
  /** 活跃后台任务数（含排队）——与常驻胶囊的显隐口径一致。 */
  const activeBackgroundTaskCount = backgroundTaskPanel.summary.activeTotal;
  /**
   * 左侧浮动栏的「后台命令」分组数据：只取 shell 行（调用方契约，行组件不做过滤）。
   * 引用保持稳定，避免 rail 内部按数组身份做的 memo 失效。
   */
  const backgroundTaskShellRows = useMemo(
    () => backgroundTaskPanel.rows.filter((row) => row.kind === 'shell'),
    [backgroundTaskPanel.rows],
  );
  /**
   * 输入框上方的 footer slot：工作空间选择 + 有活跃子代理时的批量停止入口
   * + 「后台任务」常驻胶囊（仅在有活跃任务时自渲染）。
   */
  const composerFooterSlot =
    composerWorkspaceSlot || activeSubAgentCount > 0 || activeBackgroundTaskCount > 0 ? (
      <>
        {composerWorkspaceSlot}
        {activeSubAgentCount > 0 ? (
          <BatchStopSubAgentsControl
            activeCount={activeSubAgentCount}
            stopping={stoppingAllSubAgents}
            onConfirm={handleStopAllChildSessions}
          />
        ) : null}
        <BackgroundTaskQuickChip
          model={backgroundTaskPanel}
          onKillTerminal={sessionTerminals.killTerminal}
          onOpenPanel={handleOpenBackgroundTaskPanel}
          onOpenSession={openChildSessionInspector}
          onPreviewTerminal={
            isFusionLayout ? handlePreviewBackgroundTerminalFusion : handlePreviewBackgroundTerminal
          }
          onStopAllSubagents={handleStopAllChildSessions}
          onStopSubagent={handleStopChildSession}
          pendingKillIds={sessionTerminals.pendingKillIds}
          stoppingSubAgentIds={stoppingSubAgentIds}
        />
      </>
    ) : null;
  const handleFastModeToggle = useProviderFastMode({
    activeProviderType: activeProvider?.type,
    effectiveProviderId,
    gatewayUrl,
    setProviders,
    token,
  });

  /**
   * 消息 hover actions 构建器。必须保持引用稳定（依赖只在书签 / 多选 / 会话
   * 变化时更新）：它进入 useChatRenderData 的 memo 依赖，流式帧里若每帧换新，
   * 历史 entry / 分组缓存会整帧失效，整个消息列表随之重渲染。
   */
  // 同 workspace 的情形:multiSelect 是 useMessageMultiSelect() 返回的对象,对其方法
  // 调用会被推断为整个对象依赖 → 先取成局部量,依赖精确对应。
  const {
    isSelected: isMessageSelected,
    toggleMessage: toggleMessageSelection,
    multiSelect: messageMultiSelectState,
  } = multiSelect;
  const messageMultiSelectEnabled = messageMultiSelectState.enabled;
  const buildRenderMessageActions = useRenderMessageActions({
    bookmarkStore,
    buildMessageActions,
    currentSessionId,
    isMessageSelected,
    messageMultiSelectEnabled,
    toggleMessageSelection,
  });

  const latestCompletedCompaction = useMemo(() => {
    let latest: (typeof rightPanelState.compactions)[number] | undefined;
    for (const compaction of rightPanelState.compactions) {
      if (
        compaction.phase === 'completed' &&
        (!latest || compaction.occurredAt > latest.occurredAt)
      ) {
        latest = compaction;
      }
    }
    return latest;
  }, [rightPanelState.compactions]);

  const {
    assistantUsageDetails,
    effectiveReportedStreamUsage,
    streamingUsageDetails,
    contextUsageSnapshot,
    effectiveContextMessageCount,
    sanitizedHistoricalMessages,
    hiddenMessageCount: renderHiddenMessageCount,
    firstVisibleMessageId,
    groupedMessageEntries,
  } = useChatRenderData({
    messages,
    // 磁盘型附件（上传的非图片附件）按会话取流：漏传会让文件卡片下载失败、
    // 并让音视频引用静默降级为文件卡片。
    sessionId: currentSessionId,
    subagentNotices,
    dispatchAnchors,
    pendingPermissions,
    modelPrices,
    activeProviderId: effectiveProviderId,
    activeModelId: effectiveModelId,
    activeModelOption: effectiveActiveModelOption ?? undefined,
    // 传「是否渲染实时气泡」而非「是否流式」：`useChatRenderData` 里这个标志同时
    // 决定气泡是否存在、历史 streaming 光标归谁、以及是否优先用实时用量估算。
    // 空快照（上一轮已落库）三者都应回到历史侧的语义。
    visibleStreaming: visibleStreamRenderable && isMessagesOwnerResolved,
    visibleStreamBuffer,
    visibleStreamThinkingBuffer,
    visibleStreamThinkingBlocks,
    visibleStreamStartedAt,
    activeStreamRoundStartedAt: activeStreamRoundStart,
    visibleReportedStreamUsage,
    compactionTokensAfter: latestCompletedCompaction?.historyTokenEstimate?.after,
    compactionOccurredAt: latestCompletedCompaction?.occurredAt,
    activeStreamClientRequestId: activeGatewayStreamClientRequestId,
    activeStreamFirstTokenLatencyMs,
    activeStreamMessageId,
    toolCallCards,
    streamingOrderedParts: visibleStreamingSegments,
    resolveAssistantCapabilityKind,
    resolveInlinePermissionActions,
    buildMessageActions: buildRenderMessageActions,
    handleCopyMessageGroup,
    openChildSessionInspector,
    selectedChildSessionId,
    taskToolRuntimeLookup,
    visibleMessageCount,
    serverTotalTurnCount,
    stopCapability,
    stoppingStream,
    onStopActiveMessage: stopActiveMessage,
  });
  const hiddenMessageCount =
    hasMoreHistory === false
      ? Math.max(0, sanitizedHistoricalMessages.length - visibleMessageCount)
      : hasMoreHistory === true
        ? Math.max(1, renderHiddenMessageCount)
        : renderHiddenMessageCount;

  // ─── 头部插入历史消息的滚动锚点 ────────────────────────────────────
  // `messages` 是完整（或快照窗口）列表，加载旧消息 = 扩大 `slice(-visibleMessageCount)`
  // 窗口 / 替换 messages，旧消息插入渲染列表**头部**。视口若不加锚定，会被内容
  // 增长推离阅读位置。这里在插入前捕获「视口内最靠上的可见消息」，插入后恢复。

  // 两个镜像的写入同样下沉到 effect（渲染期写 ref 会让 React Compiler 放弃优化整个
  // ChatPage）。读取点只有事件回调——`onNearTop`（上滑加载更早）与
  // `captureHistoryScrollAnchor` / `armHistoryAnchorImpl`（按钮点击），均发生在本次
  // 提交的 effect 之后，读到的仍是本次提交的值。
  useEffect(() => {
    writeRefCurrent(firstVisibleMessageIdRef, firstVisibleMessageId);
    writeRefCurrent(hiddenMessageCountRef, hiddenMessageCount);
  });

  const { handleLoadEarlierMessages } = useHistoryScrollAnchor({
    armHistoryAnchor,
    armHistoryAnchorImplRef,
    currentSessionId,
    firstVisibleMessageId,
    firstVisibleMessageIdRef,
    historyAnchorRestoreCancelRef,
    hiddenMessageCount,
    lastAnchorMessageIdRef,
    setLastAnchorMessageId,
    loadEarlierHistory,
    pendingHistoryAnchor,
    sanitizedHistoricalMessagesLength: sanitizedHistoricalMessages.length,
    scrollRegionRef,
    setPendingHistoryAnchor,
    setPendingMessageScroll,
    setVisibleMessageCount,
    visibleMessageCount,
  });
  useEffect(() => {
    writeRefCurrent(loadEarlierMessagesRef, handleLoadEarlierMessages);
  }, [handleLoadEarlierMessages, loadEarlierMessagesRef]);

  const chatSearch = useChatSearch({ messages, scrollRegionRef, ensureMessageVisible });

  // ─── 输入框下方统计栏数据 ──────────────────────────────────────────────
  const {
    composerStatsData,
    fusionContextOverview,
    handleOpenFusionEditorFile,
    handleShowFusionEditor,
    renderWorkspaceFileTree,
    commandPaletteItems,
  } = useChatPageDerivations({
    artifactsWorkspaceHref,
    assistantUsageDetails,
    bookmarkStore,
    browserPreviewUrl,
    canAdjustWorkspaceBinding,
    chatSearch,
    childSessions,
    collapseWorkspaceToPanel,
    compactions,
    contentArtifactCount,
    contentArtifactCountStatus,
    contextUsageSnapshot,
    currentSessionId,
    dialogueMode,
    dockOwnsWorkspacePanels,
    editorFullScreen,
    editorPaneTab,
    effectiveContextMessageCount,
    effectiveReportedStreamUsage,
    effectiveWorkingDirectory,
    fileBrowseRoot,
    fileEditor,
    fusionChatLayout,
    handleCompactCurrentSession,
    handleCopyMessage,
    handleToggleYolo,
    hiddenMessageCount,
    isFusionLayout,
    messages,
    multiSelect,
    onStartNewSession: handleStartNewSession,
    openBrowserPreview,
    openWorkspacePanelTab,
    pendingPermissions,
    pendingQuestions,
    permissionMode,
    promoteWorkspaceTab,
    requestWorkspaceBindingChange,
    reviewPanelOpened,
    rightOpen,
    rightPanelState,
    serverTotalTurnCount,
    sessionStateStatus,
    sessionTasks,
    sessionTodos,
    setEditorMode,
    setEditorPaneTab,
    setRightOpen,
    setRightTab,
    setShowTemplatePanel,
    startSessionSwitchTransition,
    streamingUsageDetails,
    visibleStreaming,
    workspace,
    workspaceFileItems,
    yoloMode,
  });

  const commandPalette = useCommandPalette({
    items: commandPaletteItems,
    enabled: isPageActive,
  });

  // ─── Keyboard shortcuts ─────────────────────────────────────────────────
  useChatPageShortcuts({
    enabled: isPageActive,
    messages,
    dialogueMode,
    // 来源会话（渠道 / 定时任务）没有对话模式，metadata 未水合时也还没有真值：
    // 两种情况下快捷键都停用，否则会改出一个假模式并白置一次 metadata 脏。
    dialogueModeEnabled: dialogueModeReady && sessionOriginBadge === null,
    onDialogueModeChange: handleDialogueModeChange,
    onCopyMessage: handleCopyMessage,
    multiSelectEnabled: multiSelect.multiSelect.enabled,
    enableMultiSelect: multiSelect.enableMultiSelect,
    disableMultiSelect: multiSelect.disableMultiSelect,
    selectAll: multiSelect.selectAll,
    scrollRegionRef,
    isFusionLayout,
    toggleReviewPanel: fusionChatLayout.toggleReviewPanel,
    setRightOpen,
    onCommandPalette: commandPalette.toggle,
    onSearch: () => chatSearch.open(),
    onOpenTemplates: () => setShowTemplatePanel(true),
    onToggleTerminalPanel: toggleTerminalPanelOpened,
    onNewSession: handleStartNewSession,
  });

  // 只在真正的会话切换加载时显示骨架屏，而不是在发送新消息时显示
  // 如果距离上次流式开始不到 5 秒，说明是正常的对话流程，不显示骨架屏
  const timeSinceStreamStart =
    activeStreamStartedAt !== null ? Date.now() - activeStreamStartedAt : Infinity;
  const showSessionSwitchSkeleton =
    currentSessionId !== null &&
    // 内容归属尚未确认（切换的 transition 还没提交）也按「正在切换」处理：
    // 这段窗口里消息区拿不到任何内容，不挂骨架就会看起来像「切了但没反应」。
    //
    // `isSessionLoading` 必须**叠加** `!isSessionSnapshotReady` 才算数：它表达的
    // 是「本轮切换还在加载」，而 `isSessionSnapshotReady` 是「快照已应用」的权威
    // 事实（每个结束本轮切换的分支都会维护它）。只认 loading 的话，任何一个分支
    // 漏清这个标志就会把骨架永久盖在已经渲染好的正文上——而三条快照轮询又都要求
    // `!isSessionLoading`，界面没有任何自愈路径，只能刷新页面。叠加之后，
    // 「loading 残留但内容已就绪」不再触发骨架，`run-chat-session-switch-effect`
    // 里各分支的 `settleSessionSwitchLoading()` 成为第一道防线而非唯一防线。
    (!isMessagesOwnerResolved || (isSessionLoading && !isSessionSnapshotReady)) &&
    !streaming &&
    showSkeletonAfterDelay &&
    timeSinceStreamStart > 5000;
  // 未水合 / 来源会话都为 null：前者 `dialogueMode` 还只是用户默认值这个假值，顶栏的
  // 会话信息里也不该把它当模式展示（与模式切换器的水合门控同一判据）。
  const dialogueModeLabel =
    sessionOriginBadge || !dialogueModeReady
      ? null
      : (DIALOGUE_MODE_OPTIONS.find((option) => option.value === dialogueMode)?.label ??
        dialogueMode);

  // 窗口级自定义事件订阅（open-templates / export-chat / open-browser /
  // composer:insert）下沉到 useChatPageWindowEvents：回调经 `messagesRef` 读最新
  // 消息、经 `openBrowserPreviewRef` 读最新预览编排，订阅因此**不依赖** messages，
  // 避免流式期间每个 token delta 都拆除重装监听器（拆装间隙会丢事件）。
  // keep-alive 缓存路由下非活动页面保持挂载，故必须按 isPageActive 门控，
  // 否则多实例共存时 export-chat 会被各导出一次、composer:insert 会插错会话。
  useChatPageWindowEvents({
    isPageActive,
    messagesRef,
    openBrowserPreviewRef,
    setInput,
    setShowTemplatePanel,
    textareaRef,
  });

  // ─── 会话内联记忆提议（转录尾部确认卡）─────────────────────────────────────
  // 记忆写入是「提议优先」的：自动抽取与 memory_manage 都不直接落记忆，只写一条
  // pending 提议。这里把确认入口就地搬到转录尾部，免得用户为了点一次「记住」还要
  // 跳去设置页。
  const memoryProposals = usePendingMemoryProposals({
    active: isPageActive,
    gatewayUrl,
    sessionId: currentSessionId,
    token,
  });
  // 刷新窗口：**只**在「本会话回到空闲、且快照已落定」时拉一次，不做轮询。
  // 自动抽取发生在网关回合收尾；attach / 快照落定则是「页面刚接上、列表可能已变」的
  // 另一个时刻。`memoryProposalSettledSessionRef` 记「这一轮空闲窗口已经拉过」，
  // 会话转忙时清空，于是下一次空闲会再拉一次，而同一窗口内的重渲染不会重复请求。
  const memoryProposalSettledSessionRef = useRef<string | null>(null);
  const { refresh: refreshMemoryProposals } = memoryProposals;
  useEffect(() => {
    if (!isPageActive || !currentSessionId || !isSessionSnapshotReady) {
      return;
    }
    if (remoteSessionBusyState !== null) {
      writeRefCurrent(memoryProposalSettledSessionRef, null);
      return;
    }
    if (memoryProposalSettledSessionRef.current === currentSessionId) {
      return;
    }
    writeRefCurrent(memoryProposalSettledSessionRef, currentSessionId);
    void refreshMemoryProposals();
  }, [
    currentSessionId,
    isPageActive,
    isSessionSnapshotReady,
    refreshMemoryProposals,
    remoteSessionBusyState,
  ]);

  // P1 组装层瘦身：fusion / classic 两分支共享的 <ChatConversationView> props 只组装一次。
  // 分支差异（compact 与 topBar）由 layout/{Fusion,Classic}ChatRegion 负责。
  const composerActions = useChatComposerActions({
    sendMessage,
    stopActiveMessage,
    setActiveProviderId,
    setActiveModelId,
    setThinkingEnabled,
    setReasoningEffort,
    sessionModelSelectionSourceRef,
    markSessionMetadataDirty,
    markThinkingOverride: () => writeRefCurrent(draftThinkingOverrideRef, true),
  });
  const conversationViewModel = useChatConversationViewProps({
    ...composerActions,
    sessionId: currentSessionId,
    workspaceFileItems,
    searchMentionFiles,
    centerContent: conversationLayoutState.centerContent,
    contentMaxWidth: conversationLayoutState.contentMaxWidth,
    currentUserEmail,
    currentUserDisplayName,
    gatewayUrl,
    token,
    beforeMessages: (
      <>
        <SubAgentRunList
          items={subAgentRunItems}
          onKillShell={sessionTerminals.killTerminal}
          onPreviewShell={
            isFusionLayout ? handlePreviewBackgroundTerminalFusion : handlePreviewBackgroundTerminal
          }
          onSelectSession={openChildSessionInspector}
          onStopSession={handleStopChildSession}
          pendingKillShellIds={sessionTerminals.pendingKillIds}
          selectedSessionId={selectedChildSessionId}
          sessionId={currentSessionId}
          shellItems={backgroundTaskShellRows}
          stoppingSessionIds={stoppingSubAgentIds}
        />
        <UserHistoryJumpList
          items={userHistoryJumpItems}
          scrollRegionRef={scrollRegionRef}
          ensureMessageVisible={ensureMessageVisible}
        />
      </>
    ),
    afterMessages: (
      <>
        {latestGeneratedImageResult && artifactsWorkspaceHref && (
          <ChatImageGenerationResultStrip
            artifactId={latestGeneratedImageResult.artifactId}
            artifactTitle={latestGeneratedImageResult.artifactTitle}
            modelLabel={latestGeneratedImageResult.modelLabel}
            onContinueEditing={continueEditingLatestGeneratedImage}
            onOpenArtifactsWorkspace={() => navigate(artifactsWorkspaceHref)}
          />
        )}
      </>
    ),
    // 流式期间不渲染：正文正在写，再叠一张要决策的卡会挤走刚流出的内容；
    // 流完后刷新窗口会重新拉取（见上面的 refresh effect）。
    pendingMemoryProposals: visibleStreaming ? null : (
      <MemoryProposalCardStack
        decidingProposalId={memoryProposals.decidingProposalId}
        error={memoryProposals.error}
        errorProposalId={memoryProposals.errorProposalId}
        proposals={memoryProposals.proposals}
        onApprove={(proposalId) => void memoryProposals.decide(proposalId, 'approve')}
        onDismiss={memoryProposals.dismiss}
        onReject={(proposalId) => void memoryProposals.decide(proposalId, 'reject')}
      />
    ),
    composerRightSlot: (
      <CompanionStage
        agentId={effectiveAgentId}
        attachedCount={companionComposerActivity.attachedCount}
        buddyTriggerText={companionBuddyTriggerText}
        currentUserEmail={currentUserEmail}
        editorMode={editorMode}
        hasStreamError={streamError !== null}
        idleSeconds={idleSeconds}
        inputHasMention={companionInputFlags.inputHasMention}
        inputIsLong={companionInputFlags.inputIsLong}
        inputMentionsBuddy={companionInputFlags.inputMentionsBuddy}
        inputStartsWithSlash={companionInputFlags.inputStartsWithSlash}
        lastToolName={lastToolName}
        panelOpenSignal={companionPanelSignal}
        pendingPermissionCount={pendingPermissions.length}
        prefersReducedMotion={prefersReducedMotion}
        queuedCount={companionComposerActivity.queuedCount}
        rightOpen={rightOpen}
        sessionBusyState={remoteSessionBusyState}
        sessionId={currentSessionId}
        showVoice={companionComposerActivity.showVoice}
        streamErrorMessage={streamError}
        streaming={streaming}
        todoCount={sessionTodos.length}
        toolCallCount={toolCallCards.length}
      />
    ),
    messages,
    groupedMessageEntries,
    onOpenSubagentChild: openChildSessionInspector,
    visibleMessageCount: visibleMessageCount ?? sanitizedHistoricalMessages.length,
    hiddenMessageCount,
    visibleStreaming,
    showSessionSwitchSkeleton,
    remoteSessionBusyState,
    reconnecting: sessionReconnecting,
    staleRunningResync: staleRunningResync.stale,
    onStaleRunningResync: staleRunningResync.resync,
    pendingPermissions,
    resolveInlinePermissionActions,
    providerCatalog,
    activeProviderId: effectiveProviderId,
    activeModelId: effectiveModelId,
    activeModelLabel: activeModelOption?.label,
    onLoadEarlier: () => handleLoadEarlierMessages(),
    welcomeScreen: {
      hasWorkspace: !!effectiveWorkingDirectory,
      dialogueMode,
      onNewSession: handleStartNewSession,
      onOpenWorkspace: requestWorkspaceBindingChange,
      onSelectMode: handleDialogueModeChange,
    },
    streaming,
    stoppingStream,
    streamError,
    latestUpstreamSummary: visibleLatestUpstreamSummary,
    latestCompaction: compactions[0] ?? null,
    onDismissStreamError: () => setStreamError(null),
    onRetryStreamError: handleRetryLastFailedTurn,
    // 错误条上的「继续对话」：发一条新的用户轮次让 agent 接着往下做。
    // 与「重试」的区别是**不重放失败的那一轮**——失败轮次通常已经产出了部分
    // 内容，用户想要的多半是「继续」而不是「从头再跑」。发送本身会经
    // `runSendMessage` 的 `setStreamError(null)` 把错误条收掉；被单飞闩挡下时
    // 返回 false 并给出 toast，错误条保持可见（这正确：没有新轮次就不该消失）。
    onContinueStreamError: () => {
      void sendMessage('继续');
    },
    streamRetryProgress: attachRetryProgress,
    sessionRunQueue,
    checkpointCount: compactions.length,
    pendingQuestionsCount: pendingQuestions.length,
    stopCapability,
    onOpenRecovery: () => {
      setRightOpen(true);
      setRightTab('overview');
    },
    scrollRegionRef,
    // 一次性「滚动到目标历史消息」请求（虚拟视口据此先把目标组挂载出来）。
    pendingMessageScroll,
    ensureMessageVisible,
    turnIndexTurns: sessionTurnIndex.turns,
    turnIndexHasOlder: sessionTurnIndex.hasOlder,
    onLoadOlderTurns: sessionTurnIndex.loadOlder,
    contentColumnRef,
    bottomRef,
    onScroll: handleScroll,
    showScrollToBottom,
    hasPendingFollowContent,
    snapshotSyncPending: isSnapshotSyncPending,
    pendingSnapshotNewMessageCount,
    onScrollToBottom: (behavior, target) => scrollToBottom(behavior, target),
    editorMode,
    sessionTodos,
    rightOpen,
    activePendingQuestion,
    inlineQuestionAnswers,
    inlineQuestionCustomInputs,
    inlineQuestionReplyStatus,
    inlineQuestionReplyError,
    onToggleInlineQuestionOption: toggleInlineQuestionOption,
    onChangeInlineQuestionCustomInput: handleInlineQuestionCustomInput,
    onReplyInlineQuestion: replyInlineQuestion,
    historyEditPrompt,
    onCloseHistoryEdit: () => setHistoryEditPrompt(null),
    onResendHistoryEdit: (text, editedInputParts) => {
      if (!historyEditPrompt) return;
      void handleEditResendInCurrentSession(text, historyEditPrompt.messageId, editedInputParts);
      setHistoryEditPrompt(null);
    },
    onContinueHistoryEdit: (text, editedInputParts) => {
      if (editedInputParts && editedInputParts.length > 0) {
        void sendMessage(text, {
          existingInputParts: editedInputParts,
        });
      } else {
        focusComposerWithText(text);
      }
      setHistoryEditPrompt(null);
    },
    onCreateBranchFromHistoryEdit: (text, editedInputParts) => {
      if (!historyEditPrompt) return;
      void createBranchSessionFromMessage(text, historyEditPrompt.messageId, editedInputParts);
      setHistoryEditPrompt(null);
    },
    retryPrompt,
    onCloseRetry: () => setRetryPrompt(null),
    onRetryCurrent: () => {
      void handleRetryInCurrentSession();
    },
    onRetryBranch: () => {
      void handleRetryInNewSession();
    },
    onOpenFileChangesPanel: openFileChangesPanel,
    chatSearch,
    composerVariant,
    providers,
    fastEnabled: activeProvider?.openaiFastMode === true,
    activeProvider,
    // 会话级挡位优先：模型弹层里的「自动压缩上下文」必须显示本会话真正生效的值。
    activeModelOption: effectiveActiveModelOption,
    activeModelCanConfigureThinking,
    activeModelTooltip,
    canStopCurrentSessionStream,
    dialogueMode,
    manualAgentId,
    permissionMode,
    onPermissionModeChange: handlePermissionModeChange,
    webSearchEnabled,
    webSearchAvailable,
    thinkingEnabled: effectiveThinking.thinkingEnabled,
    reasoningEffort: effectiveThinking.reasoningEffort,
    imageReferenceArtifacts: availableImageEditReferenceArtifacts,
    selectedImageEditReferenceArtifactId,
    latestGeneratedImageResult,
    artifactsWorkspaceHref,
    imageGenerationMode,
    hasConfiguredImageModel,
    imageGenerationBusy,
    imageGenerationPreview,
    imageGenerationDefaults,
    imageModelLabel,
    imagePluginEnabled,
    toggleImageGenerationMode,
    updateImageGenerationDefaults,
    composerWorkspaceCatalog,
    composerCommandDescriptors,
    agentOptions,
    effectiveAgentId,
    defaultAgentLabel,
    input,
    setInput,
    textareaRef,

    onRefreshProviders: refreshProviderCatalog,
    providersRefreshing,
    onFastModeToggle: handleFastModeToggle,
    onContextWindowOverrideChange: handleContextWindowOverrideChange,
    onToggleWebSearch: handleToggleWebSearch,

    onManualAgentChange: handleManualAgentChange,
    onClearManualAgentId: handleClearManualAgentId,
    onEditPreviousUserMessage: handleEditPreviousUserMessage,
    onContinueEditingImage: continueEditingLatestGeneratedImage,
    onNavigateToArtifacts: artifactsWorkspaceHref
      ? () => navigate(artifactsWorkspaceHref)
      : undefined,
    onSelectImageReferenceArtifactId: setSelectedImageEditReferenceArtifactId,
    onCompanionActivityChange: setCompanionComposerActivity,
    markSessionMetadataDirty,
    statsData: composerStatsData,
    composerFooterSlot,
    chrome: {
      onChangeDialogueMode: handleDialogueModeChange,
      runCodeDisabled,
      onRunCodeDisabledChange: handleRunCodeDisabledChange,
      onConfirmClarifySwitch: () => void confirmSwitchToCoding(),
      clarifySwitchPending,
      onToggleRightOpen: () => setRightOpen((o) => !o),
      sessionTerminals,
      terminalPanelOpened,
      onToggleTerminalPanel: handleTerminalPanelToggle,
      openCommandPalette: commandPalette.open,
      bookmarkStore,
      multiSelect,
      todoController,
      todoDetailsId,
      workspaceBinding: workspaceBindingChip,
      reviewPanelOpened,
      onToggleReviewPanel: fusionChatLayout.toggleReviewPanel,
      activeModelOptionLabel: activeModelOption?.label,
      effectiveModelId,
      dialogueModeLabel,
      dialogueModeReady,
      sourceBadgeLabel: sessionOriginBadge,
      sessionTasks,
      editorFullScreen,
      onToggleEditorMode: () =>
        startSessionSwitchTransition(() => {
          const next = !editorMode;
          setEditorMode(next);
          if (!next) setEditorFullScreen(false);
        }),
      onToggleEditorFullScreen: () =>
        startSessionSwitchTransition(() => {
          if (editorFullScreen) {
            setEditorFullScreen(false);
            return;
          }
          setEditorMode(true);
          setEditorFullScreen(true);
        }),
      quickTerminalOpen,
      onToggleQuickTerminal: () =>
        setQuickTerminalOpenForWorkspace(effectiveWorkingDirectory, !quickTerminalOpen),
      browserPreviewUrl,
      onOpenBrowser: () => startSessionSwitchTransition(() => openBrowserPreview()),
      editorPaneTab,
      onActivateCodeTab: () => {
        startSessionSwitchTransition(() => {
          if (editorMode && editorPaneTab === 'code' && !editorFullScreen) {
            setEditorMode(false);
            return;
          }
          setEditorMode(true);
          setEditorPaneTab('code');
        });
      },
      onActivateBrowserTab: () => {
        startSessionSwitchTransition(() => {
          if (
            !dockOwnsWorkspacePanels &&
            editorMode &&
            editorPaneTab === 'browser' &&
            !editorFullScreen
          ) {
            setEditorMode(false);
            return;
          }
          openBrowserPreview();
        });
      },
    },
  });

  return (
    <div
      className={pageRootClassName}
      style={{
        position: 'relative',
        ...pageRootStyle,
      }}
    >
      <SubagentProgressProvider
        parentSessionId={currentSessionId}
        sessions={subAgentRunItems}
        notices={subagentNotices}
        shells={backgroundTaskPanel.rows
          .filter((row) => row.kind === 'shell')
          .map((row) => ({ terminalId: row.terminalId ?? row.key, startedAtMs: row.startedAtMs }))}
      >
        {/* ─── Command Palette ─── */}
        <CommandPalette
          items={commandPaletteItems}
          isOpen={commandPalette.isOpen}
          onClose={commandPalette.close}
        />

        {/* ─── Prompt Template Panel ─── */}
        <PromptTemplatePanel
          isOpen={showTemplatePanel}
          onClose={() => setShowTemplatePanel(false)}
          onInsert={(content) => {
            setInput((prev) => (prev.trim() ? `${prev.trimEnd()}\n${content}` : content));
            requestAnimationFrame(() => textareaRef.current?.focus());
          }}
        />

        {isFusionLayout ? (
          <FusionChatMainShell
            dockSplitPos={fusionDockSplitPos}
            editorFullScreen={editorFullScreen}
            editorMode={editorMode}
            editorPane={
              <ChatEditorPane
                editorMode={editorMode}
                splitPos={splitPos}
                splitDragging={splitDragging}
                editorPaneRef={editorPaneRef}
                handleSplitMouseDown={handleSplitMouseDown}
                fileEditor={fileEditor}
                saving={saving}
                handleSaveFile={handleSaveFile}
                browserPreviewUrl={browserPreviewUrl}
                onBrowserPreviewUrlChange={setBrowserPreviewUrl}
                workspacePath={uiWorkspaceScope}
                browserScopeKey={browserScopeKey}
                activeTab={editorPaneTab}
                onTabChange={setEditorPaneTab}
                fullScreen={editorFullScreen}
                onToggleFullScreen={() => {
                  if (editorFullScreen) {
                    // 桌面：退出放大 = 内容收回到统一面板；移动端保持原来的「退出全屏」。
                    if (isMobileViewport) {
                      startSessionSwitchTransition(() => setEditorFullScreen(false));
                      return;
                    }
                    collapseWorkspaceToPanel();
                    return;
                  }
                  promoteWorkspaceTab(editorPaneTab);
                }}
                fileTree={renderWorkspaceFileTree(editorMode)}
              />
            }
            hasSession={currentSessionId !== null}
            mobilePanel={
              isMobileViewport && currentSessionId !== null ? (
                <>
                  <FusionMobileBottomPanel
                    activeEditorFilePath={fileEditor.activeFilePath}
                    activeTab={sidePanelActiveTab}
                    currentSessionId={currentSessionId}
                    editorMode={editorMode}
                    editorFileState={fileEditor}
                    editorOpenFilePaths={fileEditor.openFiles.map((file) => file.path)}
                    effectiveWorkingDirectory={effectiveWorkingDirectory}
                    fileBrowseRoot={fileBrowseRoot}
                    fetchTree={workspace.fetchTree}
                    gatewayUrl={gatewayUrl}
                    handleSaveFile={handleSaveFile}
                    isOpen={reviewPanelOpened}
                    onClose={() => {
                      setReviewPanelOpened(false);
                    }}
                    onOpen={() => {
                      // 两块浮层共用底部区域：打开侧面板前必须先收起会话面板，
                      // 否则遮罩与面板互相压住，用户既看不清也点不准。
                      setSessionSwitcherOpen(false);
                      setReviewPanelOpened(true);
                    }}
                    onOpenSessionSwitcher={() => {
                      // 反方向同理：会话面板打开时侧面板让位。
                      setReviewPanelOpened(false);
                      setSessionSwitcherOpen(true);
                    }}
                    sessionSwitcherOpen={sessionSwitcherOpen}
                    onOpenFileInEditor={handleOpenFusionEditorFile}
                    onOpenWorkspace={requestWorkspaceBindingChange}
                    onShowEditor={handleShowFusionEditor}
                    onTabChange={(tab) => {
                      // 点任何一个面板 tab 都表示「我要看那个面板」，会话面板让位。
                      setSessionSwitcherOpen(false);
                      setSidePanelActiveTab(tab);
                    }}
                    overview={fusionContextOverview}
                    reviewRevision={reviewRefreshRevision}
                    runtimeSummary={fusionContextRuntimeSummary}
                    saving={saving}
                    token={token}
                    workspaceFileItems={workspaceFileItems}
                  />

                  {/* 常驻挂载、`open` 只控制 DOM：组件内部的 `useSessions` 一旦
                      跟着开合反复重建，每次点开「会话」都要重新拉一次 `/sessions`，
                      首帧必然闪「正在加载」。这里多一个 hook 实例的代价远小于那个闪烁。 */}
                  <MobileSessionSwitcherSheet
                    open={sessionSwitcherOpen}
                    currentSessionId={currentSessionId}
                    onClose={() => setSessionSwitcherOpen(false)}
                    onSelectSession={(nextSessionId) => {
                      // 只在真的换了会话时导航：点当前会话只是「收起面板」，
                      // 不该重新走一次路由（那会触发一次多余的 attach）。
                      if (nextSessionId !== currentSessionId) {
                        void navigate(`/chat/${nextSessionId}`);
                      }
                    }}
                  />
                </>
              ) : null
            }
            sidePanelPresentation={fusionChatLayout.sidePanelPresentation}
            sidePanel={
              <FusionDockedSidePanel
                presentation={fusionChatLayout.showOverlaySidePanel ? 'overlay' : 'docked'}
                activeTab={sidePanelActiveTab}
                backgroundTaskPanel={{
                  model: backgroundTaskPanel,
                  loading: sessionTerminals.loading,
                  error: sessionTerminals.error,
                  lastSyncedAtMs: sessionTerminals.lastSyncedAtMs,
                  stoppingSubAgentIds,
                  pendingKillIds: sessionTerminals.pendingKillIds,
                  onReloadTerminals: sessionTerminals.reload,
                  onOpenSession: openChildSessionInspector,
                  onStopSubagent: handleStopChildSession,
                  onStopAllSubagents: handleStopAllChildSessions,
                  onPreviewTerminal: handlePreviewBackgroundTerminalFusion,
                  onKillTerminal: sessionTerminals.killTerminal,
                }}
                currentSessionId={currentSessionId}
                currentUserDisplayName={currentUserDisplayName}
                currentUserEmail={currentUserEmail}
                effectiveWorkingDirectory={effectiveWorkingDirectory}
                fileEditor={fileEditor}
                fileTree={renderWorkspaceFileTree(true)}
                gatewayUrl={gatewayUrl}
                handleSaveFile={handleSaveFile}
                onOpenFullSession={(nextSessionId) => {
                  void navigate(`/chat/${nextSessionId}`);
                }}
                onPromoteToFullScreen={promoteWorkspaceTab}
                onSelectChildSession={openChildSessionInspector}
                onTabChange={setSidePanelActiveTab}
                overview={fusionContextOverview}
                providerCatalog={providerCatalog}
                reviewRevision={reviewRefreshRevision}
                runtimeSummary={fusionContextRuntimeSummary}
                saving={saving}
                selectedChildSessionId={selectedChildSessionId}
                subAgentCount={subAgentRunItems.length}
                subAgentItems={subAgentRunItems}
                taskToolRuntimeLookup={taskToolRuntimeLookup}
                token={token}
                workspacePath={uiWorkspaceScope}
                workspacePromoted={editorMode}
              />
            }
            splitContainerRef={splitContainerRef}
            splitDragging={splitDragging}
            splitPos={splitPos}
            terminalMaximized={terminalMaximizedForLayout}
            terminalPosition={terminalPositionForLayout}
            terminal={
              <TerminalPanel
                workspacePath={effectiveWorkingDirectory}
                gatewayUrl={gatewayUrl}
                token={token}
                sessionId={currentSessionId}
                terminals={sessionTerminals.terminals}
                loading={sessionTerminals.loading}
                onReload={sessionTerminals.reload}
                onRenameTerminal={sessionTerminals.renameTerminal}
                onDismissTerminal={sessionTerminals.dismissTerminal}
                onKillTerminal={sessionTerminals.killTerminal}
                shellProfiles={sessionTerminals.shellProfiles}
              />
            }
          >
            <SessionPanelFrame>
              <WorkspacePickerModal {...localPickerProps} />
              <SshWorkspacePickerModal {...sshPickerProps} />
              <LatestAssistantMessageContext value={latestAssistantMessageId}>
                <FusionChatRegion model={conversationViewModel} />
              </LatestAssistantMessageContext>
            </SessionPanelFrame>
          </FusionChatMainShell>
        ) : (
          <>
            <WorkspacePickerModal {...localPickerProps} />
            <SshWorkspacePickerModal {...sshPickerProps} />
            <LatestAssistantMessageContext value={latestAssistantMessageId}>
              <div
                ref={splitContainerRef}
                data-testid="classic-chat-workbench"
                style={classicWorkbenchSplitStyle}
              >
                <div
                  data-testid="classic-chat-main-column"
                  style={{
                    flex: editorMode ? '0 0 auto' : 1,
                    width: classicConversationHidden
                      ? 0
                      : editorMode
                        ? 'calc(var(--split-pos) - 2.5px)'
                        : undefined,
                    opacity: classicConversationHidden ? 0 : 1,
                    pointerEvents: classicConversationHidden ? 'none' : undefined,
                    transition: splitDragging.current
                      ? 'none'
                      : 'width 240ms ease, opacity 180ms ease',
                    minWidth: 0,
                    minHeight: 0,
                    display: 'flex',
                    flexDirection: 'column',
                    position: 'relative',
                    overflow: 'hidden',
                  }}
                >
                  <ClassicChatRegion model={conversationViewModel} />
                  {currentSessionId && !isFusionLayout ? (
                    // classic overlay 不显式接线最大化：QuickTerminalPanel 缺省回落 store 的
                    // 瞬态开关，rail 的最大化/还原在两种 presentation 下语义一致（无死控件）。
                    <QuickTerminalPanel
                      open={quickTerminalOpen}
                      onRequestClose={() =>
                        setQuickTerminalOpenForWorkspace(effectiveWorkingDirectory, false)
                      }
                      workspacePath={effectiveWorkingDirectory}
                      gatewayUrl={gatewayUrl}
                      token={token}
                      sessionId={currentSessionId}
                      terminals={sessionTerminals.terminals}
                      loading={sessionTerminals.loading}
                      onReload={sessionTerminals.reload}
                      onRenameTerminal={sessionTerminals.renameTerminal}
                      onDismissTerminal={sessionTerminals.dismissTerminal}
                    />
                  ) : null}
                </div>
                <ChatEditorPane
                  editorMode={editorMode}
                  splitPos={splitPos}
                  splitDragging={splitDragging}
                  editorPaneRef={editorPaneRef}
                  handleSplitMouseDown={handleSplitMouseDown}
                  fileEditor={fileEditor}
                  saving={saving}
                  handleSaveFile={handleSaveFile}
                  browserPreviewUrl={browserPreviewUrl}
                  onBrowserPreviewUrlChange={setBrowserPreviewUrl}
                  workspacePath={uiWorkspaceScope}
                  browserScopeKey={browserScopeKey}
                  activeTab={editorPaneTab}
                  onTabChange={setEditorPaneTab}
                  fullScreen={editorFullScreen}
                  onToggleFullScreen={() =>
                    startSessionSwitchTransition(() => {
                      if (editorFullScreen) {
                        setEditorFullScreen(false);
                        return;
                      }
                      setEditorMode(true);
                      setEditorFullScreen(true);
                    })
                  }
                  fileTree={
                    <WorkspaceFileTreePanel
                      workspacePath={fileBrowseRoot}
                      sessionId={currentSessionId}
                      onOpenFile={(path) => void fileEditor.openFile(path)}
                      fetchTree={workspace.fetchTree}
                      active={editorMode}
                      variant="embedded"
                      onSwitchWorkspace={
                        canAdjustWorkspaceBinding ? requestWorkspaceBindingChange : undefined
                      }
                      style={{
                        flex: 1,
                        minHeight: 0,
                        background: 'var(--bg-surface)',
                        overflow: 'hidden',
                      }}
                    />
                  }
                />
              </div>
            </LatestAssistantMessageContext>
          </>
        )}

        {/* Classic: ChatRightPanel 作为唯一右侧面板。
          Fusion: ChatRightPanel 不渲染，改由 FusionSessionSidePanel 提供
          「审查 / 代码 / 预览 / Context」标签式侧面板。 */}
        {!isFusionLayout ? (
          <ChatRightPanel
            // 经典布局此前完全没有视口门控：`width: clamp(300px,30vw,380px)` +
            // `flexShrink: 0` 在 375px 上（叠加 56px 侧栏）会把对话区压到几十像素。
            //
            // **平板档（768–1179）刻意保持 docked，不用 overlay**：overlay 是
            // `position: absolute` + `width: min(520px, 88%)` 覆盖在右侧，768px 上
            // 会盖掉 520px —— 可见对话区从 412px 掉到 192px，composer 的模型控件与
            // 发送按钮被面板**物理遮挡**（比 docked 的挤压更糟：挤压至少还能横向滚动，
            // 遮挡是点不到）。docked 的挤压是该档的既有行为，不在本次修复范围。
            presentation={isMobileViewport ? 'fullscreen' : 'docked'}
            onRequestClose={() => setRightOpen(false)}
            rightOpen={rightOpen && !(editorMode && editorFullScreen)}
            rightTab={rightTab}
            setRightTab={setRightTab}
            selectedChildSessionId={selectedChildSessionId}
            currentUserEmail={currentUserEmail}
            currentUserDisplayName={currentUserDisplayName}
            gatewayUrl={gatewayUrl}
            token={token}
            navigate={(path: string) => void navigate(path)}
            openChildSessionInspector={openChildSessionInspector}
            taskToolRuntimeLookup={taskToolRuntimeLookup}
            toolCallCards={toolCallCards}
            toolFilter={toolFilter}
            setToolFilter={setToolFilter}
            compactions={compactions}
            upstreamSummaries={rightPanelState.upstreamSummaries}
            pendingPermissions={pendingPermissions}
            resolveInlinePermissionActions={resolveInlinePermissionActions}
            planTasks={planTasks}
            planHistory={planHistory}
            sessionTodos={sessionTodos}
            sessionTasks={sessionTasks}
            childSessions={childSessions}
            pendingQuestions={pendingQuestions}
            dagNodes={dagNodes}
            dagEdges={dagEdges}
            agentEvents={agentEvents}
            mcpServers={mcpServers}
            onRetryMcpServer={handleRetryMcpServer}
            sharedUiThemeVars={sharedUiThemeVars}
            resolveTaskToolRuntimeSnapshot={resolveTaskToolRuntimeSnapshot}
            onCompactSession={() => void handleCompactCurrentSession()}
            onOpenRecoveryStrategy={() => {
              setRightOpen(true);
              setRightTab('history');
            }}
            providerCatalog={providerCatalog}
            attachmentItems={[]}
            artifactsWorkspaceHref={artifactsWorkspaceHref}
            contextUsageSnapshot={contextUsageSnapshot}
            contentArtifactCount={contentArtifactCount}
            contentArtifactCountStatus={contentArtifactCountStatus}
            currentSessionId={currentSessionId}
            reviewRevision={reviewRefreshRevision}
            dialogueMode={dialogueModeLabel === null ? undefined : dialogueMode}
            effectiveWorkingDirectory={effectiveWorkingDirectory}
            effectiveContextMessageCount={effectiveContextMessageCount}
            messages={messages}
            sessionStateStatus={sessionStateStatus}
            workspaceFileItems={workspaceFileItems}
            permissionMode={permissionMode}
            yoloMode={yoloMode}
            sessionTerminals={sessionTerminals.terminals}
            sessionTerminalsRunningCount={sessionTerminals.runningCount}
            sessionTerminalsLoading={sessionTerminals.loading}
            sessionTerminalsError={sessionTerminals.error}
            sessionTerminalsPendingKillIds={sessionTerminals.pendingKillIds}
            sessionTerminalsLastSyncedAtMs={sessionTerminals.lastSyncedAtMs}
            onKillTerminal={sessionTerminals.killTerminal}
            onReloadTerminals={sessionTerminals.reload}
            backgroundTaskModel={backgroundTaskPanel}
            stoppingSubAgentIds={stoppingSubAgentIds}
            onStopSubagent={handleStopChildSession}
            onStopAllSubagents={handleStopAllChildSessions}
            onPreviewTerminal={handlePreviewBackgroundTerminal}
            backgroundTaskPreviewTerminalId={backgroundTaskPreviewTerminalId}
            ensureMessageVisible={ensureMessageVisible}
          />
        ) : null}
      </SubagentProgressProvider>
    </div>
  );
}
