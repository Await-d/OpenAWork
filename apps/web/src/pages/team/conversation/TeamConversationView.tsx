/**
 * TeamConversationView · team 端单 session 对话视图入口
 *
 * 这是 team 端的对话装配「上层」组件：
 *   ① 调 `useTeamConversationState` 拿到流式 / 滚动 / Q/P / inbound 等所需 state
 *   ② 加上 team 专属适配：roleLayer/substate 提交路由、TeamSessionHeader 注入、
 *      TeamSubstateProgressBar 默认 topBar、starter chip → 填 composer 等
 *   ③ 把适配后的 props 喂给 `<TeamConversationLayout/>`（哑视图层，
 *      原型来自 ChatConversationView 的副本）
 *
 * 与 chat 端 `<ChatConversationView/>` 是平级关系，**互不引用、互不影响**。
 *
 * **演化历史**：从 `pages/team/runtime/shell/session-view/TeamSessionView.tsx`
 * 改造而来，迁入到 `pages/team/conversation/`，并：
 * - 把 `useChatConversationState` 换成 `useTeamConversationState`
 * - 把 `resolveSubmitStrategy` 抽到 `submit/team-submit-router.ts`
 * - 把 chat-only 的 dialogueMode/yoloMode/webSearchEnabled/manualAgentId
 *   留在 layout 适配层，team 自己管理 provider/model/thinking
 *
 * 关联文档：
 * - `.agentdocs/workflow/260518-team-conversation-decouple-plan.md` §6.4
 * - `docs/chat-conversation-reuse-plan.md` v1.5 D5 决策
 * - `docs/team-architecture-l1-3-streaming-handoff-spec.md` §1.3
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useChatSearch } from '../../../components/chat/search/chat-search-overlay.js';
import { applyContextWindowOverride } from '../../../components/conversation-runtime/messages/context-usage.js';
import { SnapshotRestoreConfirmDialog } from '../../../components/chat/snapshot/SnapshotRestoreConfirmDialog.js';
import { useSnapshotAwareAction } from '../../../components/chat/snapshot/useSnapshotAwareAction.js';
import { LatestAssistantMessageContext } from '../../../components/chat/message/collapsible-assistant-content.js';
import type { UnifiedComposerSubmitPayload } from '../../../components/chat/composer/UnifiedComposer.js';
import type { MentionFileSearchFn } from '../../../components/chat/composer/use-mention-file-search.js';
import { prepareStandardChatSendInput } from '../../chat-page/conversation/composer/prepare-standard-chat-send-input.js';
import type { InputImageContent } from '@openAwork/shared';
import { useAuthStore } from '../../../stores/auth/auth.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { useCurrentUserDisplayName } from '../../../stores/user-profile/current-user-profile.js';
import { useComposerWorkspaceCatalog } from '../../../hooks/chat/useComposerWorkspaceCatalog.js';
import { useMessageMultiSelect } from '../../../components/chat/message/message-multi-select.js';
import { PromptTemplatePanel } from '../../../components/chat/misc/prompt-template-panel.js';
import { TeamConversationLayout } from './TeamConversationLayout.js';
import { TeamSessionEmptyState } from './extras/TeamSessionEmptyState.js';
import { TeamSessionHeader } from './extras/TeamSessionHeader.js';
import { TeamUserJumpRail } from './extras/TeamUserJumpRail.js';
import { TeamRoleTypingIndicator } from './extras/TeamRoleTypingIndicator.js';
import { TeamInitModal } from './extras/TeamInitModal.js';
import { TeamChangesPanelModal } from './extras/TeamChangesPanelModal.js';
import { TeamRunEventsPreview } from './extras/TeamRunEventsPreview.js';
import type { LayerMessages } from './extras/team-layer-messages.js';
import type { MultiLayerViewMode, ViewMode } from './extras/TeamViewModeToggle.js';
import { TeamConversationLayerSidePanel } from './TeamConversationLayerSidePanel.js';
import { useTeamConversationState } from './use-team-conversation-state.js';
import { useTeamRenderGroups } from './use-team-render-groups.js';
import { useTeamCurrentState } from './extras/use-team-current-state.js';
import { buildTeamHandoffEventGroups } from './team-handoff-event-groups.js';
import { useTeamRuntimeReferenceViewData } from '../runtime/data/team-runtime-reference-data.js';
import {
  useClarificationStore,
  useHandoffStore,
  useLayerStore,
} from '../../../stores/team/team-events.js';
import {
  filterActiveAuditEntries,
  useRollbackVoidWindows,
} from '../../../stores/team/rollback-tombstones.js';
import {
  createTeamMentionFileSearch,
  readTeamMentionSshConnectionId,
  readTeamMentionWorkspaceDirectory,
} from './team-mention-file-search.js';
import {
  TEAM_CONVERSATION_COMPOSER_EXTRAS,
  useTeamConversationViewComposerDispatch,
  useTeamConversationViewEntryActions,
  useTeamConversationViewRetryActions,
} from './team-conversation-view-composer-actions.js';
import {
  buildTeamActiveModelTooltip,
  buildTeamProviderCatalog,
  countTeamUserMessages,
  disabledComposerAction,
  disabledComposerAsyncAction,
  disabledComposerSubmitAction,
  findTeamActiveModelOption,
  findTeamActiveProvider,
  findTeamLatestFinalizedAssistantId,
  resolveTeamActiveModelCanConfigureThinking,
  resolveTeamComposerPlaceholder,
  resolveTeamConversationMainPanelStyle,
  shouldOpenTeamConversationDetails,
  TEAM_CONVERSATION_DUAL_LAYOUT_STYLE,
  TEAM_CONVERSATION_SOLO_LAYOUT_STYLE,
  TEAM_CONVERSATION_SOLO_MAIN_PANEL_STYLE,
} from './team-conversation-view-helpers.js';
import {
  useTeamConversationViewComposerBridge,
  useTeamConversationViewInteractions,
} from './team-conversation-view-host-interactions.js';
import { useTeamConversationViewInlineInteractions } from './team-conversation-view-inline-interactions.js';
import { buildTeamConversationMultiLayerMessages } from './team-conversation-view-multi-layer.js';
import { TeamConversationViewTopBar } from './team-conversation-view-top-bar.js';

export interface TeamConversationViewProps {
  /** 要渲染的 team session id。 */
  sessionId: string;
  /**
   * 顶部 slot。默认渲染 `<TeamSubstateProgressBar/>`（基于 hook 暴露的
   * roleLayer/substate/stateStatus）。外层可传 ReactNode 覆盖默认行为。
   */
  topBar?: ReactNode;
  /** 消息列表前 slot（如 team 任务流缩略）。 */
  beforeMessages?: ReactNode;
  /** 消息列表后 slot（如 push 消息条）。 */
  afterMessages?: ReactNode;
  /**
   * 是否启用 composer 输入。
   * - **默认 false**（兼容只读模式 / 从 LayerConversationDrawer 等位置嵌入时）
   * - **true**：composer 启用。提交时按 (roleLayer, substate) 自动选择
   *   `stream` 或 `inbound` 写入路径（D5 决策）。
   */
  composerEnabled?: boolean;
  /** 当 composer disabled 时显示的提示文字。 */
  composerDisabledHint?: string;
  /**
   * 自定义 composer 启用态的 textarea placeholder。
   * 不传时按 roleLayer/substate 回落到 team 风格的引导文案。
   */
  composerPlaceholder?: string;
  /**
   * 紧凑模式：减少 padding、内容撑满宽度。
   * 用于 LayerConversationDrawer 等空间受限的嵌入场景。
   */
  compact?: boolean;
  /** 外部希望普通多层历史面板优先展示的团队层级。 */
  focusedLayer?: string | null;
  /**
   * 嵌入只读模式：禁用浮动交互元素（JumpRail、SessionHeader、RunEventsPreview、
   * InitModal）、消息 hover actions，仅保留对话内容的滚动浏览。
   * 用于 LayerFlowView 等需要纯净对话展示的嵌入场景。
   */
  readOnly?: boolean;
  /**
   * 单角色模式：只展示当前 session 自身的消息，不拉取/展示子 session
   * 的消息，也不显示群聊汇总面板。用于「历史层级」等场景中用户选中
   * 某个具体角色实例后只看该角色的对话，而非混合所有子角色。
   */
  soloMode?: boolean;
  /**
   * classic 工作台模式：隐藏旧版 topBar（RunStateBanner / SubstateProgress /
   * ViewModeToggle / dual 多层侧栏等弃用布局），只保留对话流 + 外层注入的
   * ops chrome / inline cards。
   */
  classicWorkbench?: boolean;
  /**
   * 打开某个角色实例的完整会话。
   *
   * 由外壳注入 —— 只有外壳知道「打开」意味着什么（打开底部层级对话抽屉 /
   * 切 middle tab / 改 URL），以及该不该在当前布局下给出这个入口。
   * 视图层不猜：拿不到就不渲染入口。
   */
  onOpenSession?: (sessionId: string) => void;
  /** 外壳已解析的当前团队接待会话；不从其他用户会话猜测。 */
  conversationReceptionSessionId?: string | null;
}

export function TeamConversationView({
  sessionId,
  topBar,
  beforeMessages,
  afterMessages,
  composerEnabled = false,
  composerDisabledHint = '该会话正在执行中，请通过 b 与团队对话',
  composerPlaceholder,
  compact = false,
  focusedLayer = null,
  readOnly = false,
  soloMode = false,
  classicWorkbench = false,
  onOpenSession,
  conversationReceptionSessionId,
}: TeamConversationViewProps) {
  const token = useAuthStore((s) => s.accessToken);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const currentUserEmail = useAuthStore((s) => s.email) ?? '';
  const currentUserDisplayName = useCurrentUserDisplayName();
  const { diagnostics } = useTeamRuntimeReferenceViewData();
  const layerNodes = useLayerStore((s) => s.nodes);
  const handoffs = useHandoffStore((s) => s.handoffs);
  const rollbackVoidWindows = useRollbackVoidWindows();
  // team 会话的「提问」计数唯一来源：澄清 store（可回答 pending，已被新一轮取代的不计）。
  const clarificationPendingCount = useClarificationStore((s) => s.pendingCount);

  const [viewMode, setViewMode] = useState<ViewMode>('single');
  const [multiLayerMode, setMultiLayerMode] = useState<MultiLayerViewMode>('cards');
  const [selectedLayer, setSelectedLayer] = useState<string | null>(focusedLayer);
  const [isNarrowLayout, setIsNarrowLayout] = useState(() =>
    typeof window === 'undefined' ? false : window.innerWidth < 900,
  );

  const state = useTeamConversationState({
    sessionId,
    currentUserEmail,
    gatewayUrl,
    token,
    enableWriters: composerEnabled,
  });

  // chat search overlay（共享 atom，与 chat 同一份实现）。
  const chatSearch = useChatSearch({
    messages: state.messages,
    scrollRegionRef: state.scrollRegionRef,
  });

  // Composer 工作区目录（agents / tools / skills / MCP 能力清单），只随 composer 启用拉取。
  // 注意：它不承载 @ 文件检索——@ 菜单的文件来源是下面的 searchMentionFiles。
  const composerWorkspaceCatalog = useComposerWorkspaceCatalog({
    enabled: composerEnabled,
    gatewayUrl,
    sessionId,
    token,
  });

  // team 会话的 @ 文件检索：检索根取 session metadata 的 workingDirectory，
  // 缺失时回退为空结果（@ 菜单展示空状态，不报错）。
  const mentionWorkspaceDirectory = readTeamMentionWorkspaceDirectory(state.sessionMetadata);
  const mentionSshConnectionId = readTeamMentionSshConnectionId(state.sessionMetadata);
  // 去 useMemo：工厂调用本身廉价，编译器按 (mentionWorkspaceDirectory, gatewayUrl,
  // token, sessionId, mentionSshConnectionId) 自动 memo。旧手写 deps 漏了
  // mentionSshConnectionId，而函数体读了它 —— 这是编译器报
  // "Existing memoization could not be preserved" 的直接原因，必须修掉。
  const searchMentionFiles: MentionFileSearchFn = createTeamMentionFileSearch({
    workspaceDirectory: mentionWorkspaceDirectory,
    gatewayUrl,
    // 与 useWorkspace.searchFileIndex 同口径：未登录时按空串交给客户端。
    token: token ?? '',
    // team 会话一定已有 id，SSH 绑定交给网关沿父会话链解析。
    sessionId,
    // 兜底：会话绑定解析为 unbound 时（子会话继承远端目录但继承不到 SSH
    // 绑定），用连接身份直读远端索引，否则 `@` 菜单会列出网关本机文件。
    ...(mentionSshConnectionId ? { sshConnectionId: mentionSshConnectionId } : {}),
    ...(mentionWorkspaceDirectory ? { workspaceRoot: mentionWorkspaceDirectory } : {}),
  });

  // 工作区文件读取身份（瞬态 slice）：team 侧同样按 session 写入 / 卸载清空，
  // 读取消费方才能把 sessionId 带到 `/workspace/file` 上。sshConnectionId 一并
  // 写入作为回退：会话 SSH 绑定为 unbound 时消费方会用连接身份改读远端，
  // 见 utils/file/preview-read-identity.ts。
  const setReadIdentity = useUIStateStore((s) => s.setReadIdentity);
  const clearReadIdentity = useUIStateStore((s) => s.clearReadIdentity);
  useEffect(() => {
    setReadIdentity({
      sessionId,
      sshConnectionId: mentionSshConnectionId,
      // 边界根与 `@` 菜单同源：读取消费方缺这个参数时网关判不了本地根，
      // 绑过 SSH 连接的会话会把网关本机路径当远端路径去开 SFTP。
      workspaceRoot: mentionWorkspaceDirectory,
      remote: Boolean(mentionSshConnectionId),
    });
  }, [sessionId, mentionSshConnectionId, mentionWorkspaceDirectory, setReadIdentity]);

  useEffect(
    () => () => {
      clearReadIdentity();
    },
    [clearReadIdentity],
  );

  // Multi-select state（共享 atom）。
  const multiSelect = useMessageMultiSelect();

  // Prompt template panel state.
  const [showTemplatePanel, setShowTemplatePanel] = useState(false);
  const messagesRef = useRef(state.messages);

  useEffect(() => {
    messagesRef.current = state.messages;
  }, [state.messages]);

  // 会话切换时重置 UI 状态，防止上一个会话的视图模式 / 模板面板 / 多选 / 搜索
  // 等交互态残留到新会话。虽然 key={sessionId} 已确保组件重新挂载，此 effect
  // 作为防御性措施保留——以防 key 被移除或在嵌入式场景（无 key）下复用组件。
  const previousSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (previousSessionIdRef.current === sessionId) {
      return;
    }
    previousSessionIdRef.current = sessionId;
    setViewMode('single');
    setMultiLayerMode('cards');
    setSelectedLayer(focusedLayer);
    setShowTemplatePanel(false);
    multiSelect.disableMultiSelect();
    chatSearch.close();
  }, [sessionId, focusedLayer, multiSelect, chatSearch]);

  const {
    activePendingPermissionCount,
    handleFocusPendingInteraction,
    handleScrollToNextUser,
    handleScrollToPrevUser,
    handleViewModeChange,
  } = useTeamConversationViewInteractions({
    chatSearch,
    clarificationPendingCount,
    composerEnabled,
    isNarrowLayout,
    multiSelect,
    setShowTemplatePanel,
    setViewMode,
    state,
  });

  const { handleSelectStarter } = useTeamConversationViewComposerBridge({
    composerEnabled,
    messagesRef,
    setShowTemplatePanel,
    state,
  });

  // 当前步骤 / 卡点聚合：顶部状态位在「失败 / 等待澄清 / 长时间无进展」时换成
  // `TeamCurrentStateCard`，把卡在哪一层、完整原因与下一步一次讲清楚。
  const currentState = useTeamCurrentState({
    sessionId,
    roleLayer: state.roleLayer,
    sessionStateStatus: state.sessionStateStatus,
    pendingPermissionCount: activePendingPermissionCount,
    pendingQuestionCount: state.pendingQuestions.length,
  });

  // 默认 placeholder：根据 roleLayer + substate 给出更贴合团队语义的占位文案。
  // 与 D26（b 直答 vs 走 c 路由）对齐——告诉用户"输入需求会被派发给团队"。
  // 去 useMemo：纯分支派生（无循环、无 IO），内联后由编译器按入参自动 memo。
  const effectivePlaceholder = resolveTeamComposerPlaceholder({
    composerPlaceholder,
    roleLayer: state.roleLayer,
    streaming: state.streaming,
    substate: state.substate,
  });

  const { dispatchTeamText } = useTeamConversationViewComposerDispatch({ state });

  // 去 useCallback 包装：编译器对函数表达式自动 memo，依赖与原 deps 等价。
  // 说明：函数体内有 try/catch，若本函数落地后仍脱靶，见文末「预期残留风险」。
  const handleComposerSubmit = async (payload: UnifiedComposerSubmitPayload): Promise<boolean> => {
    if (!composerEnabled) return false;
    const text = payload.text.trim();
    // 纯附件（无文本）也允许发送：用一个占位描述让后端/LLM 知道用户发了图片。
    // 早期实现 `if (!text) return` 会静默丢弃纯图片提交，用户无任何反馈。
    const hasFiles = payload.files.length > 0;
    if (!text && !hasFiles) return false;

    // 流式进行中直接挡掉，并保留输入框内容 + 给出明确提示，避免"清空输入框→
    // startStream 静默 return→消息凭空消失"的旧行为（端到端健壮性 🔴#2）。
    if (state.streaming) {
      state.setStreamError('正在生成回复，请等待当前回复完成或点击停止后再发送。');
      return false;
    }

    // 先把 composer 附件（图片）上传并转成 inputParts，与 chat 的发送文件能力对齐。
    // #7 附件上传失败不再静默降级为"只发文本"——那样用户以为图片发出去了，实际
    // 团队根本没收到。改为：报错 + 保留输入框内容（不清空）让用户重试，由用户
    // 决定是否去掉附件再发。
    let inputParts: InputImageContent[] | undefined;
    // 占位文案提前算：把逻辑表达式移出 try —— 编译器对 try/catch 内的
    // conditional / logical 语块报 "Support value blocks ... within a try/catch"
    // 并放弃优化整个组件。值本身与原内联写法逐字等价。
    const attachmentPlaceholderText = text || '[用户发送了附件]';
    if (payload.files.length > 0 && gatewayUrl) {
      try {
        const prepared = await prepareStandardChatSendInput({
          files: payload.files,
          gatewayUrl,
          sessionId,
          text: attachmentPlaceholderText,
          token,
        });
        inputParts = prepared.requestInputParts;
      } catch (err) {
        const message = err instanceof Error ? err.message : '附件上传失败';
        console.warn('[TeamConversationView] attachment upload failed:', message);
        state.setStreamError(`附件上传失败，消息未发送（请重试或移除附件后重发）：${message}`);
        return false;
      }
    }

    // 只有在派发被接受后才清空输入框；若被拒绝（如竞态下流式刚开始）则保留
    // 文本，让用户可以重试，不会丢失已输入内容。
    // 纯附件时用占位文本让 startStream 不因 empty text 而 bail out。
    const effectiveText = text || (hasFiles ? '[用户发送了附件]' : '');
    const accepted = await dispatchTeamText(effectiveText, inputParts);
    if (accepted) {
      state.setInput('');
    }
    return accepted;
  };

  const [changesPanelOpen, setChangesPanelOpen] = useState(false);

  const {
    findRetrySource,
    handleComposerModelSelect,
    handleRefreshProviders,
    providersRefreshing,
    handleContextWindowOverrideChange,
    handleContinueHistoryEdit,
    handleResendHistoryEdit,
    handleRetryCurrent,
    handleStopStream,
    historyEditPrompt,
    retryPrompt,
    setHistoryEditPrompt,
    setRetryPrompt,
  } = useTeamConversationViewRetryActions({
    composerEnabled,
    dispatchTeamText,
    gatewayUrl,
    onOpenChangesPanel: () => setChangesPanelOpen(true),
    sessionId,
    state,
    token,
  });

  /**
   * 文件变更必选交互：重试 / 编辑重发前检测受影响范围的变更，
   * 有变更则先让用户选择（保留 / 恢复 / 打开变更快照 / 取消）。
   * team 的面板落点 = 变更快照 modal（不能跨引 chat 的审查面板）。
   */
  const snapshotAwareAction = useSnapshotAwareAction({
    sessionId,
    gatewayUrl,
    messages: state.messages,
    onOpenFileChangesPanel: () => {
      // 变更快照是 modal，底层重试 / 编辑弹窗必须先关闭，否则会挡住面板。
      setRetryPrompt(null);
      setHistoryEditPrompt(null);
      setChangesPanelOpen(true);
    },
  });

  // 去 useCallback：只在弹窗事件里调用，身份无需稳定。
  const requestRetryWithFileChoice = () => {
    snapshotAwareAction.checkAndExecute({
      action: 'retry',
      ...(retryPrompt ? { sourceMessageId: retryPrompt.messageId } : {}),
      onProceed: handleRetryCurrent,
    });
  };

  // 去 useCallback：本回调会作为 onResendHistoryEdit 进入 TeamConversationLayout 的
  // groupsWithHistoryEdit useMemo deps（TeamConversationLayout.tsx:560-595）——身份漂移
  // 只让该 memo 失效；historyEditPrompt 为空时它是 O(1) 早返回，无功能影响。
  const requestHistoryEditWithFileChoice = (text: string, inputParts?: InputImageContent[]) => {
    snapshotAwareAction.checkAndExecute({
      action: 'edit',
      ...(historyEditPrompt ? { sourceMessageId: historyEditPrompt.messageId } : {}),
      onProceed: () => handleResendHistoryEdit(text, inputParts),
    });
  };

  const {
    activePendingQuestion,
    inlineQuestionAnswers,
    inlineQuestionCustomInputs,
    inlineQuestionReplyError,
    inlineQuestionReplyStatus,
    onChangeInlineQuestionCustomInput,
    onReplyInlineQuestion,
    onToggleInlineQuestionOption,
    resolveInlinePermissionActions,
  } = useTeamConversationViewInlineInteractions({ state });

  // ─── 派生 props ─────────────────────────────────────────────────────
  /**
   * 把消息列表 group 成 ChatRenderGroup[]，喂给 TeamConversationLayout 内部的
   * ChatMessageGroupList 渲染（与 chat 端视觉一致）。
   *
   * 相比早期「最简路径」，现在补齐了与 chat 对齐的两类能力：
   *   1. 每个 assistant 组首注入团队角色身份头（多级角色展示）。
   *   2. 每条消息注入 hover actions：复制 / 编辑重试（user）/ 重试（assistant）。
   *      仅在 composerEnabled（可交互）时注入编辑/重试，避免只读视图出现无效按钮。
   *
   * 流式期间只有尾部组重建（见 useTeamRenderGroups 的引用稳定不变量），
   * 避免逐 token 全列表重渲染。
   */
  const { buildEntryActions } = useTeamConversationViewEntryActions({
    composerEnabled,
    findRetrySource,
    readOnly,
    setHistoryEditPrompt,
    setRetryPrompt,
  });

  // 交接事件行（demo `.handoff-event`）：按时间插进消息流，让「哪一步交接了 / 失败了」
  // 直接出现在对话里。被回退回合的 handoff 不再展示。
  const handoffEventGroups = useMemo(
    () =>
      buildTeamHandoffEventGroups({
        handoffs: filterActiveAuditEntries(Array.from(handoffs.values()), rollbackVoidWindows),
        layerNodes,
        sessionId,
      }),
    [handoffs, layerNodes, sessionId, rollbackVoidWindows],
  );

  const groupedMessageEntries = useTeamRenderGroups({
    messages: state.messages,
    subagentNotices: state.subagentNotices,
    dispatchAnchors: state.dispatchAnchors,
    handoffEventGroups,
    roleLayer: state.roleLayer,
    resolveInlinePermissionActions,
    // 磁盘型附件按会话取流：把本视图的会话带进渲染层。
    sessionId,
    visibleStreaming: state.visibleStreaming,
    streamBuffer: state.streamBuffer,
    streamingSegments: state.streamingSegments,
    buildEntryActions,
  });

  // Provider catalog for the model picker (composer header)。三处都是廉价的单遍派生
  // （provider 数量为个位数），内联后由编译器按 state.providers / state.active*Id 自动 memo。
  const providerCatalog = buildTeamProviderCatalog(state.providers);
  const activeProvider = findTeamActiveProvider(state.providers, state.activeProviderId);
  // 会话级挡位优先（会话 > 模型级 > 模型 preset）：模型弹层与上下文占用条
  // 都应显示本会话真正生效的值，而不是设置页里的全局默认。
  const activeModelOption =
    applyContextWindowOverride(
      findTeamActiveModelOption(activeProvider, state.activeModelId),
      state.sessionContextWindowOverride,
    ) ?? undefined;
  const activeModelCanConfigureThinking = resolveTeamActiveModelCanConfigureThinking({
    activeModelId: state.activeModelId,
    activeModelOption,
    activeProvider,
  });
  const activeModelTooltip = buildTeamActiveModelTooltip(activeProvider, activeModelOption);

  // Latest finalized assistant message id —— 驱动 CollapsibleAssistantContent
  // 的"最新一条不折叠"行为。倒序扫描命中即返回，廉价派生 → 内联。
  const latestAssistantMessageId = findTeamLatestFinalizedAssistantId(state.messages);

  // 用户输入条数 —— 驱动右侧「用户输入快捷跳转」控件（<=1 条时控件自隐）。filter 计数 → 内联。
  const userMessageCount = countTeamUserMessages(state.messages);

  // canStopCurrentSessionStream: true while the user is actively streaming
  // through THIS hook (gatewayClient runs internally) — gives the composer a
  // working "stop" button.
  const canStopCurrentSessionStream = composerEnabled && state.streaming;

  // 去 useMemo：装配函数内部只做一次 childSessions 循环 + 数组展开，属 O(消息数) 的廉价
  // 装配（无排序/正则/深比较），内联后由编译器按同一输入集自动 memo（identity 稳定）。
  const multiLayerMessages: LayerMessages[] = buildTeamConversationMultiLayerMessages({
    childSessions: state.childSessions,
    handoffs: handoffs.values(),
    layerNodes,
    messages: state.messages,
    roleLayer: state.roleLayer,
    sessionId,
    sessionMetadata: state.sessionMetadata,
    soloMode,
    streamBuffer: state.streamBuffer,
    streamingSegments: state.streamingSegments,
    visibleStreaming: state.visibleStreaming,
  });

  useEffect(() => {
    const updateNarrowLayout = () => setIsNarrowLayout(window.innerWidth < 900);
    updateNarrowLayout();
    window.addEventListener('resize', updateNarrowLayout);
    return () => window.removeEventListener('resize', updateNarrowLayout);
  }, []);

  useEffect(() => {
    if (isNarrowLayout && viewMode === 'dual') setViewMode('single');
  }, [isNarrowLayout, viewMode]);

  useEffect(() => {
    if (
      !shouldOpenTeamConversationDetails({
        compact,
        focusedLayer,
        isNarrowLayout,
        readOnly,
        viewMode,
      }) ||
      !multiLayerMessages.some((layer) => layer.layer === focusedLayer)
    )
      return;
    setSelectedLayer(focusedLayer);
    setViewMode('dual');
  }, [compact, focusedLayer, isNarrowLayout, multiLayerMessages, readOnly, viewMode]);

  // 去 useCallback（原 deps 为空，只闭包同函数内 useState 的稳定 setter）。
  const handlePanelLayerSelect = (layer: string) => {
    setSelectedLayer(layer);
  };

  // 左侧：用户与接待的主对话区（dual 模式下占 55%）
  // 注意：TeamConversationLayout 返回的是 fragment（topBar / 滚动区 / bar / composer
  // 被拍平塞进本容器），本容器必须同时设 minHeight:0 + overflow:hidden —— 否则
  // 消息流变长时，column flex 子项总高溢出会把 composer / 底部状态栏推出可视区，
  // 表现为「输入框看不到 / 滚不到最底 / 底部被裁一截」三种同源症状。
  const effectiveViewMode: ViewMode = classicWorkbench || soloMode ? 'single' : viewMode;

  return (
    <>
      {state.roleLayer === 'reception' && !readOnly ? (
        <TeamInitModal sessionId={sessionId} sessionMetadata={state.sessionMetadata} />
      ) : null}
      {readOnly ? null : (
        <PromptTemplatePanel
          isOpen={showTemplatePanel}
          onClose={() => setShowTemplatePanel(false)}
          onInsert={(content) => {
            state.setInput((prev) => (prev.trim() ? `${prev.trimEnd()}\n${content}` : content));
            requestAnimationFrame(() => state.textareaRef.current?.focus());
          }}
        />
      )}
      <SnapshotRestoreConfirmDialog
        {...snapshotAwareAction.dialogProps}
        restoring={snapshotAwareAction.restoring}
      />
      {changesPanelOpen ? (
        <TeamChangesPanelModal
          gatewayUrl={gatewayUrl}
          onClose={() => setChangesPanelOpen(false)}
          sessionId={sessionId}
        />
      ) : null}
      <div
        style={
          soloMode || classicWorkbench
            ? TEAM_CONVERSATION_SOLO_LAYOUT_STYLE
            : TEAM_CONVERSATION_DUAL_LAYOUT_STYLE
        }
      >
        {/* 左侧：用户与接待的对话 */}
        <div
          style={
            soloMode || classicWorkbench
              ? TEAM_CONVERSATION_SOLO_MAIN_PANEL_STYLE
              : resolveTeamConversationMainPanelStyle(effectiveViewMode)
          }
        >
          <LatestAssistantMessageContext value={latestAssistantMessageId}>
            <TeamConversationLayout
              sessionId={sessionId}
              sessionSource="team"
              currentUserEmail={currentUserEmail}
              currentUserDisplayName={currentUserDisplayName}
              gatewayUrl={gatewayUrl}
              token={token}
              topBar={
                <TeamConversationViewTopBar
                  activePendingPermissionCount={activePendingPermissionCount}
                  clarificationPendingCount={clarificationPendingCount}
                  classicWorkbench={classicWorkbench}
                  currentState={currentState}
                  diagnostics={diagnostics}
                  dualDisabled={isNarrowLayout}
                  multiLayerMode={multiLayerMode}
                  onFocusPendingInteraction={handleFocusPendingInteraction}
                  onMultiLayerModeChange={setMultiLayerMode}
                  onViewModeChange={handleViewModeChange}
                  roleLayer={state.roleLayer}
                  sessionId={sessionId}
                  sessionStateStatus={state.sessionStateStatus}
                  substate={state.substate}
                  topBar={topBar}
                  viewMode={viewMode}
                />
              }
              beforeMessages={
                <>
                  {/* classic 工作台弃用 SessionHeader / RunEventsPreview 等旧 chrome，
                      运营信息改由外层 ops chrome / inline cards 承载。 */}
                  {!classicWorkbench &&
                  state.roleLayer &&
                  state.roleLayer !== 'reception' &&
                  !readOnly ? (
                    <TeamSessionHeader
                      roleLayer={state.roleLayer}
                      substate={state.substate}
                      stateStatus={state.sessionStateStatus}
                      sessionMetadata={state.sessionMetadata}
                    />
                  ) : null}
                  {!classicWorkbench && state.runEvents.length > 0 && !readOnly ? (
                    <TeamRunEventsPreview runEvents={state.runEvents} />
                  ) : null}
                  {beforeMessages}
                </>
              }
              afterMessagesInline={
                <>
                  <TeamRoleTypingIndicator
                    roleLayer={state.roleLayer}
                    visible={
                      (state.streaming && !state.visibleStreaming) ||
                      (!state.visibleStreaming && state.remoteSessionBusyState === 'running')
                    }
                  />
                  {/* 推送条（团队反馈）等尾随内容也走 inline，紧贴对话流末尾，
                  消息很少时不会孤零零悬浮在输入框上方与对话脱节。 */}
                  {afterMessages}
                </>
              }
              rightFloatingSlot={
                readOnly ? null : (
                  <TeamUserJumpRail
                    scrollRegionRef={state.scrollRegionRef}
                    userCount={userMessageCount}
                    onPrev={handleScrollToPrevUser}
                    onNext={handleScrollToNextUser}
                  />
                )
              }
              anchorConversationToBottom
              composerDisabled={!composerEnabled}
              composerDisabledHint={composerDisabledHint}
              composerExtras={TEAM_CONVERSATION_COMPOSER_EXTRAS}
              composerRecipient={{
                roleLayer: state.roleLayer,
                displayName: layerNodes.get(sessionId)?.displayName,
                sessionMetadata: state.sessionMetadata,
                receptionSessionId: conversationReceptionSessionId,
                onOpenSession,
              }}
              composerWorkspaceCatalog={composerWorkspaceCatalog}
              searchMentionFiles={searchMentionFiles}
              messages={state.messages}
              groupedMessageEntries={groupedMessageEntries}
              visibleMessageCount={state.messages.length}
              hiddenMessageCount={state.hiddenMessageCount}
              visibleStreaming={state.visibleStreaming}
              showSessionSwitchSkeleton={state.isSessionLoading}
              remoteSessionBusyState={state.remoteSessionBusyState}
              staleRunningResync={state.staleRunningResync}
              onStaleRunningResync={state.onStaleRunningResync}
              pendingPermissions={state.pendingPermissions}
              resolveInlinePermissionActions={resolveInlinePermissionActions}
              providerCatalog={providerCatalog}
              activeProviderId={state.activeProviderId}
              activeModelId={state.activeModelId}
              activeProvider={activeProvider}
              activeModelOption={activeModelOption}
              activeModelCanConfigureThinking={activeModelCanConfigureThinking}
              activeModelTooltip={activeModelTooltip}
              onLoadEarlier={() => {
                void state.loadEarlierMessages();
              }}
              isLoadingEarlier={state.isLoadingEarlier}
              emptyContent={
                <TeamSessionEmptyState
                  roleLayer={state.roleLayer}
                  stateStatus={state.sessionStateStatus}
                  isLoading={state.isSessionLoading}
                  sessionMetadata={state.sessionMetadata}
                  onSelectStarter={handleSelectStarter}
                />
              }
              streaming={state.streaming}
              stoppingStream={state.stoppingStream}
              streamError={state.streamError ?? state.snapshotError ?? state.providersError}
              onDismissStreamError={() => {
                state.setStreamError(null);
                state.setSnapshotError(null);
                state.setProvidersError(null);
              }}
              checkpointCount={0}
              pendingQuestionsCount={state.pendingQuestions.length}
              stopCapability={canStopCurrentSessionStream ? 'best_effort' : 'none'}
              scrollRegionRef={state.scrollRegionRef}
              contentColumnRef={state.contentColumnRef}
              bottomRef={state.bottomRef}
              onScroll={state.onScroll}
              showScrollToBottom={state.showScrollToBottom}
              hasPendingFollowContent={state.hasPendingFollowContent}
              onScrollToBottom={(behavior, target) =>
                state.scrollToBottom(behavior, target === 'center' ? 'center' : 'latest-edge')
              }
              editorMode={false}
              compact={compact}
              sessionTodos={state.sessionTodos}
              rightOpen={false}
              activePendingQuestion={activePendingQuestion}
              inlineQuestionAnswers={inlineQuestionAnswers}
              inlineQuestionCustomInputs={inlineQuestionCustomInputs}
              inlineQuestionReplyStatus={inlineQuestionReplyStatus}
              inlineQuestionReplyError={inlineQuestionReplyError}
              onToggleInlineQuestionOption={onToggleInlineQuestionOption}
              onChangeInlineQuestionCustomInput={onChangeInlineQuestionCustomInput}
              onReplyInlineQuestion={onReplyInlineQuestion}
              historyEditPrompt={historyEditPrompt}
              onCloseHistoryEdit={() => setHistoryEditPrompt(null)}
              onResendHistoryEdit={requestHistoryEditWithFileChoice}
              onContinueHistoryEdit={handleContinueHistoryEdit}
              retryPrompt={retryPrompt}
              onCloseRetry={() => setRetryPrompt(null)}
              onRetryCurrent={requestRetryWithFileChoice}
              chatSearch={chatSearch}
              composerVariant="session"
              providers={state.providers}
              canStopCurrentSessionStream={canStopCurrentSessionStream}
              dialogueMode="coding"
              manualAgentId=""
              yoloMode={false}
              webSearchEnabled={false}
              thinkingEnabled={state.thinkingEnabled}
              reasoningEffort={state.reasoningEffort}
              selectedImageEditReferenceArtifactId={null}
              input={state.input}
              setInput={state.setInput}
              textareaRef={state.textareaRef}
              onComposerSubmit={
                composerEnabled ? handleComposerSubmit : disabledComposerSubmitAction
              }
              onStopComposer={composerEnabled ? handleStopStream : disabledComposerAsyncAction}
              onComposerModelSelect={handleComposerModelSelect}
              onRefreshProviders={handleRefreshProviders}
              providersRefreshing={providersRefreshing}
              onContextWindowOverrideChange={handleContextWindowOverrideChange}
              onToggleWebSearch={disabledComposerAction}
              onThinkingEnabledChange={state.setThinkingEnabled}
              onReasoningEffortChange={state.setReasoningEffort}
              onManualAgentChange={disabledComposerAction}
              onClearManualAgentId={disabledComposerAction}
              composerPlaceholder={effectivePlaceholder}
            />
          </LatestAssistantMessageContext>
        </div>
        {soloMode || classicWorkbench ? null : (
          <TeamConversationLayerSidePanel
            activeLayer={state.roleLayer}
            currentSessionId={sessionId}
            layers={multiLayerMessages}
            mode={multiLayerMode}
            selectedLayer={selectedLayer}
            isOpen={effectiveViewMode === 'dual'}
            activeModelId={state.activeModelId}
            activeModelLabel={activeModelOption?.label}
            activeProviderId={state.activeProviderId}
            providerCatalog={providerCatalog}
            currentUserEmail={currentUserEmail}
            currentUserDisplayName={currentUserDisplayName}
            scrollRegionRef={state.scrollRegionRef}
            resolveInlinePermissionActions={resolveInlinePermissionActions}
            // 权限与「打开完整会话」都要下沉到卡片墙：权限请求是**实例级**的
            // （网关恢复接口把整棵子树的待处理请求一并返回），只有卡片知道
            // 自己对应哪个 session。不传下去，用户就必须切回 feed 视图才能处置。
            pendingPermissions={state.pendingPermissions}
            onOpenSession={onOpenSession}
            onLayerSelect={handlePanelLayerSelect}
          />
        )}
      </div>
    </>
  );
}
