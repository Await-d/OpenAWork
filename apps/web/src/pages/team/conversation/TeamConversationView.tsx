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

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useChatSearch } from '../../../components/chat/search/chat-search-overlay.js';
import { applyContextWindowOverride } from '../../../components/conversation-runtime/messages/context-usage.js';
import { ChatPinnedQuestionLayer } from '../../../components/conversation-runtime/views/chat-pinned-question-layer.js';
import {
  PINNED_QUESTION_EMPTY_PREVIEW,
  resolvePinnedQuestionPreview,
} from '../../../components/conversation-runtime/views/pinned-question-preview.js';
import type { PinnedQuestionTurn } from '../../../components/conversation-runtime/views/use-pinned-question-turn.js';
import { SnapshotRestoreConfirmDialog } from '../../../components/chat/snapshot/SnapshotRestoreConfirmDialog.js';
import { useSnapshotAwareAction } from '../../../components/chat/snapshot/useSnapshotAwareAction.js';
import { LatestAssistantMessageContext } from '../../../components/chat/message/collapsible-assistant-content.js';
import type { UnifiedComposerSubmitPayload } from '../../../components/chat/composer/UnifiedComposer.js';
import type { MentionFileSearchFn } from '../../../components/chat/composer/use-mention-file-search.js';
import { prepareStandardChatSendInput } from '../../../utils/chat/prepare-standard-chat-send-input.js';
import type { InputImageContent } from '@openAwork/shared';
import { useAuthStore } from '../../../stores/auth/auth.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { useDisplayPreferencesStore } from '../../../stores/settings/display-preferences.js';
import { useCurrentUserDisplayName } from '../../../stores/user-profile/current-user-profile.js';
import { useComposerWorkspaceCatalog } from '../../../hooks/chat/useComposerWorkspaceCatalog.js';
import { useProviderFastMode } from '../../../hooks/chat/useProviderFastMode.js';
import { useMessageMultiSelect } from '../../../components/chat/message/message-multi-select.js';
import { PromptTemplatePanel } from '../../../components/chat/misc/prompt-template-panel.js';
import { TeamConversationLayout } from './TeamConversationLayout.js';
import { TeamSessionEmptyState } from './extras/TeamSessionEmptyState.js';
import { TeamSessionHeader } from './extras/TeamSessionHeader.js';
import { TeamUserJumpRail } from './extras/TeamUserJumpRail.js';
import { TeamRoleTypingIndicator } from './extras/TeamRoleTypingIndicator.js';
import {
  TeamActiveChildStream,
  resolveActiveChildSessionIds,
} from './extras/TeamActiveChildStream.js';
import { TeamInitModal } from './extras/TeamInitModal.js';
import { TeamChangesPanelModal } from './extras/TeamChangesPanelModal.js';
import { TeamRunEventsPreview } from './extras/TeamRunEventsPreview.js';
import { TeamPlanningProgressCard } from './extras/TeamPlanningProgressCard.js';
import { getTeamMessagePreviewText } from './extras/team-message-content.js';
import { useTeamPlanningProgress } from '../runtime/hooks/use-team-planning-progress.js';
import type { LayerMessages } from './extras/team-layer-messages.js';
import type { MultiLayerViewMode, ViewMode } from './extras/TeamViewModeToggle.js';
import { TeamConversationLayerSidePanel } from './TeamConversationLayerSidePanel.js';
import { useTeamConversationState } from './use-team-conversation-state.js';
import { useTeamRenderGroups } from './use-team-render-groups.js';
import { useTeamCurrentState } from './extras/use-team-current-state.js';
import {
  TEAM_STATE_STAGE_LAYERS,
  type TeamPendingClarificationSummary,
  type TeamStateStageLayer,
} from './extras/team-current-state.js';
import { TeamCurrentStateCard } from './extras/TeamCurrentStateCard.js';
import { isTeamCurrentStateBlocked } from './extras/team-current-state.js';
import { buildTeamHandoffEventGroups } from './team-handoff-event-groups.js';
import { useTeamRuntimeReferenceViewData } from '../runtime/data/team-runtime-reference-data.js';
import {
  useClarificationStore,
  useHandoffStore,
  useLayerStore,
} from '../../../stores/team/team-events.js';
import {
  countActionablePendingClarifications,
  GRILL_CONFIRM_NODE_ID,
  resolveClarificationNodeId,
  resolveSupersededClarificationIds,
} from '../../../stores/team/clarification-identity.js';
import { collectSessionScope } from '../runtime/data/team-runtime-session-scope.js';
import {
  filterActiveAuditEntries,
  useRollbackVoidWindows,
} from '../../../stores/team/rollback-tombstones.js';
import {
  createTeamMentionFileSearch,
  readTeamMentionSshConnectionId,
  readTeamMentionWorkspaceDirectory,
} from './team-mention-file-search.js';
import { buildTeamComposerStatsData } from './team-composer-stats.js';
import { extractInputImageParts } from './team-conversation-input-parts.js';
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
import {
  buildLayerMessagesSignature,
  buildTeamConversationMultiLayerMessages,
} from './team-conversation-view-multi-layer.js';
import { TeamConversationViewTopBar } from './team-conversation-view-top-bar.js';
import { TEAM_CONVERSATION_COLUMN_MAX_WIDTH } from './team-conversation-column.js';
import { ClarificationsPanel } from '../runtime/tabs/tasks/ClarificationsPanel.js';
import { notifySessionExternalActivity } from './session-external-activity.js';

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
  /** 消息列表前、内容列内部 slot（随消息流滚动，不挤占滚动区高度）。 */
  beforeMessagesInline?: ReactNode;
  /** 消息列表后 slot（如 push 消息条 / 智能引导），渲染在滚动区内、随消息流滚动。 */
  afterMessages?: ReactNode;
  /**
   * 固定在滚动区之外、输入框上方的 slot（如工作流画布）。
   * 与 `afterMessages` 不同，它不随消息流滚动，始终贴近 composer 展示。
   */
  fixedAfterMessages?: ReactNode;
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
   * 初始化清单）、消息 hover actions，仅保留对话内容的滚动浏览。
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
  /**
   * 紧凑顶部当前状态卡：只保留单行状态。主对话挂了工作流画布时开启，
   * 失败详情 / 下一步由画布浮层承载，避免顶部大卡重复挤压对话区。
   */
  compactCurrentState?: boolean;
  /** 受控视图模式；不传时使用组件内部状态（默认单栏）。 */
  viewMode?: ViewMode;
  /** 受控多层展示模式；不传时使用组件内部状态（默认卡片墙）。 */
  multiLayerMode?: MultiLayerViewMode;
  onViewModeChange?: (mode: ViewMode) => void;
  onMultiLayerModeChange?: (mode: MultiLayerViewMode) => void;
  /** 外层顶栏（如 TeamTabBar）已渲染视图切换时隐藏内置 topBar 的切换按钮。 */
  hideViewModeToggle?: boolean;
  /** 手机端状态横幅 / 子状态栏右侧的运行控制（如暂停全部 / 恢复全部）。 */
  conversationRunStateActions?: ReactNode;
  /**
   * 是否启用会话快照内部定时轮询（默认 true）。
   * 只读嵌入视图（如 3D 视图成员对话面板）可传 false，改为跟随主对话的
   * 外部活动信号节流刷新，避免与主对话重复轮询。
   */
  snapshotPolling?: boolean;
  /**
   * 是否由本实例写入全局工作区读取身份（readIdentity）。
   * 用于在主对话内部再挂载只读子对话的嵌入实例：全局读取身份必须始终由
   * 主会话拥有，否则子会话挂载/卸载会把主会话身份覆盖成子会话或直接清空。
   */
  manageReadIdentity?: boolean;
  /**
   * 多层级消息派生结果回调（画布视图用）：把当前会话树（主会话 + 子会话）
   * 的 `LayerMessages[]` 上报给外层，供画布层级卡片展示各层真实消息；
   * 仅在内容签名变化时触发，不传时零副作用。
   */
  onLayerMessagesChange?: (layers: LayerMessages[]) => void;
}

/**
 * 对话内联待澄清/待确认提示的容器：与消息列 / composer 共用 860px 居中轴，
 * 固定在输入框上方（滚动区外），待办出现即自动可见，无需切到「任务与产物」页。
 */
const CLARIFICATION_INLINE_WRAP_STYLE: CSSProperties = {
  width: '100%',
  maxWidth: TEAM_CONVERSATION_COLUMN_MAX_WIDTH,
  margin: '0 auto',
  padding: '0 clamp(10px, 3vw, 32px) 8px',
  boxSizing: 'border-box',
  flexShrink: 0,
  // 多题 frontier 同时待答时面板可能很高：限高并在面板内滚动，避免把 composer 挤出视口。
  maxHeight: 'min(50vh, 420px)',
  overflowY: 'auto',
};

/** 实时执行流固定在输入框上方（滚动区外），与消息列同宽同轴。 */
const ACTIVE_CHILD_STREAM_WRAP_STYLE: CSSProperties = {
  width: '100%',
  maxWidth: TEAM_CONVERSATION_COLUMN_MAX_WIDTH,
  margin: '0 auto',
  padding: '0 clamp(10px, 3vw, 32px)',
  boxSizing: 'border-box',
  flexShrink: 0,
};

/**
 * 宽屏左侧运行侧栏尺寸：对话内容列（860）+ composer 水平内边距（32）= 892，
 * 侧栏只占用左右居中留白（每侧 (pane - 892) / 2），再留 24px 间距，不挤压主对话。
 */
const LEFT_RAIL_CENTER_COLUMN_WIDTH = 892;
const LEFT_RAIL_GAP = 24;
const LEFT_RAIL_MIN_WIDTH = 300;
const LEFT_RAIL_MAX_WIDTH = 560;

export function TeamConversationView({
  sessionId,
  topBar,
  beforeMessages,
  beforeMessagesInline,
  afterMessages,
  fixedAfterMessages,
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
  compactCurrentState = false,
  viewMode: controlledViewMode,
  multiLayerMode: controlledMultiLayerMode,
  onViewModeChange: controlledOnViewModeChange,
  onMultiLayerModeChange: controlledOnMultiLayerModeChange,
  hideViewModeToggle = false,
  conversationRunStateActions,
  snapshotPolling = true,
  manageReadIdentity = true,
  onLayerMessagesChange,
}: TeamConversationViewProps) {
  const token = useAuthStore((s) => s.accessToken);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const currentUserEmail = useAuthStore((s) => s.email) ?? '';
  const currentUserDisplayName = useCurrentUserDisplayName();
  const { diagnostics } = useTeamRuntimeReferenceViewData();
  // 主对话顶部横幅只反映当前会话：workspace 级 diagnostics 会把同工作区其它
  // 历史团队会话的 failed handoff / 告警一起带进来（例如「86 条 failed handoff」），
  // 让当前会话看起来像出了问题。当前会话自己的失败/等待已由 scoped currentState
  // 优先渲染成卡点卡；这里清掉全局 alerts / incidents 摘要，只保留运行态聚合。
  const bannerDiagnostics = useMemo(() => {
    if (!diagnostics) {
      return undefined;
    }
    return { ...diagnostics, activeAlerts: [], incidents: [] };
  }, [diagnostics]);
  const layerNodes = useLayerStore((s) => s.nodes);
  const handoffs = useHandoffStore((s) => s.handoffs);
  const clarificationItems = useClarificationStore((s) => s.items);
  const rollbackVoidWindows = useRollbackVoidWindows();
  // team 会话的「提问」计数唯一来源：澄清 store（可回答 pending，已被新一轮取代的不计）。
  // 必须按当前会话子树作用域过滤：clarification store 是全用户级别的，
  // 其它团队/历史会话遗留的 pending 澄清不能显示在当前主对话的「待处理」chip 上。
  const clarificationScope = useMemo(() => {
    const scope = collectSessionScope(sessionId, layerNodes.values());
    // 只从与当前作用域有交集的 handoff 扩展端点（不能把 workspace 内其它团队会话
    // 的 handoff 端点全塞进 scope，否则其它会话的澄清会被误计入当前会话）。
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const handoff of handoffs.values()) {
        const endpoints = [handoff.fromSessionId, handoff.toSessionId, handoff.sessionId].filter(
          (value): value is string => typeof value === 'string' && value.length > 0,
        );
        if (!endpoints.some((id) => scope.has(id))) {
          continue;
        }
        for (const endpoint of endpoints) {
          if (!scope.has(endpoint)) {
            scope.add(endpoint);
            expanded = true;
          }
        }
      }
    }
    return scope;
  }, [handoffs, layerNodes, sessionId]);

  const scopedClarificationItems = useMemo(
    () =>
      clarificationItems.filter(
        (item) =>
          clarificationScope.has(item.sessionId) || clarificationScope.has(item.fromSessionId),
      ),
    [clarificationItems, clarificationScope],
  );

  const clarificationPendingCount = useMemo(
    () => countActionablePendingClarifications(scopedClarificationItems),
    [scopedClarificationItems],
  );

  // 等待卡摘要与内联面板同源：展示首条问题、发起层（pm1 而非误标接待层）与确认轮语义。
  const pendingClarificationSummary = useMemo<TeamPendingClarificationSummary | null>(() => {
    const supersededIds = resolveSupersededClarificationIds(scopedClarificationItems);
    const pending = scopedClarificationItems.filter(
      (item) => item.status === 'pending' && !supersededIds.has(item.id),
    );
    const first = pending[0];
    if (!first) return null;
    const sourceSessionId = first.fromSessionId || first.sessionId;
    const rawLayer = layerNodes.get(sourceSessionId)?.roleLayer ?? null;
    const sourceLayer =
      rawLayer && (TEAM_STATE_STAGE_LAYERS as readonly string[]).includes(rawLayer)
        ? (rawLayer as TeamStateStageLayer)
        : null;
    return {
      question: first.question,
      sourceLayer,
      awaitingConfirmation: pending.every(
        (item) => resolveClarificationNodeId(item) === GRILL_CONFIRM_NODE_ID,
      ),
    };
  }, [layerNodes, scopedClarificationItems]);

  const [internalViewMode, setInternalViewMode] = useState<ViewMode>('single');
  const [internalMultiLayerMode, setInternalMultiLayerMode] = useState<MultiLayerViewMode>('cards');
  const viewMode = controlledViewMode ?? internalViewMode;
  const multiLayerMode = controlledMultiLayerMode ?? internalMultiLayerMode;
  const setViewMode = useCallback(
    (mode: ViewMode) => {
      if (controlledOnViewModeChange) {
        controlledOnViewModeChange(mode);
        return;
      }
      setInternalViewMode(mode);
    },
    [controlledOnViewModeChange],
  );
  const setMultiLayerMode = useCallback(
    (mode: MultiLayerViewMode) => {
      if (controlledOnMultiLayerModeChange) {
        controlledOnMultiLayerModeChange(mode);
        return;
      }
      setInternalMultiLayerMode(mode);
    },
    [controlledOnMultiLayerModeChange],
  );
  const [selectedLayer, setSelectedLayer] = useState<string | null>(focusedLayer);
  const [isNarrowLayout, setIsNarrowLayout] = useState(() =>
    typeof window === 'undefined' ? false : window.innerWidth < 900,
  );

  const snapshotCacheScope = `${gatewayUrl}\u0000${currentUserEmail}`;
  const state = useTeamConversationState({
    sessionId,
    currentUserEmail,
    gatewayUrl,
    token,
    enableWriters: composerEnabled,
    snapshotPolling,
    snapshotCacheScope,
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
    if (!manageReadIdentity) return;
    setReadIdentity({
      sessionId,
      sshConnectionId: mentionSshConnectionId,
      // 边界根与 `@` 菜单同源：读取消费方缺这个参数时网关判不了本地根，
      // 绑过 SSH 连接的会话会把网关本机路径当远端路径去开 SFTP。
      workspaceRoot: mentionWorkspaceDirectory,
      remote: Boolean(mentionSshConnectionId),
    });
  }, [
    sessionId,
    mentionSshConnectionId,
    mentionWorkspaceDirectory,
    manageReadIdentity,
    setReadIdentity,
  ]);

  useEffect(() => {
    if (!manageReadIdentity) return undefined;
    return () => {
      clearReadIdentity();
    };
  }, [clearReadIdentity, manageReadIdentity]);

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
  }, [sessionId, focusedLayer, multiSelect, chatSearch, setViewMode, setMultiLayerMode]);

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
    pendingQuestionCount: state.pendingQuestions.length + clarificationPendingCount,
    pendingClarification: pendingClarificationSummary,
  });
  const blockedState = isTeamCurrentStateBlocked(currentState) ? currentState : null;
  // 主对话（composer 可用）把当前步骤 / 卡点卡放到 composer footer slot 右侧；
  // 只读嵌入 / classic 工作台 / composer 不可用场景仍留在顶栏，避免卡片消失。
  const currentStateCardInComposerFooter = composerEnabled && !classicWorkbench && !readOnly;
  const currentStateCard = blockedState ? (
    <TeamCurrentStateCard
      state={blockedState}
      onFocusPendingInteraction={handleFocusPendingInteraction}
      // 等待澄清/确认时问题与操作已由输入框上方的内联面板承载，footer 卡压成单行，
      // 避免多行文案把 composer 整体撑高。
      compact={compactCurrentState || blockedState.tone === 'waiting'}
      placement="composerFooter"
    />
  ) : null;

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
    activeStreamClientRequestId: state.activeStreamClientRequestId ?? null,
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
  const { progress: planningProgress, now: planningProgressNow } = useTeamPlanningProgress({
    sessionId,
  });
  const planningLatestPreview = planningProgress
    ? (() => {
        const child = state.childSessions.find((item) => item.id === planningProgress.sessionId);
        const latestAssistant = child?.messages.findLast(
          (message) => message.role === 'assistant' && message.content.trim().length > 0,
        );
        return latestAssistant ? getTeamMessagePreviewText(latestAssistant, 180) : null;
      })()
    : null;
  const fastEnabled = activeProvider?.openaiFastMode === true;
  // Fast 模式复用 chat 的同一份 hook（写设置服务 + 就地更新 providers），
  // 不在 team 侧维护副本。
  const handleFastModeToggle = useProviderFastMode({
    activeProviderType: activeProvider?.type,
    effectiveProviderId: state.activeProviderId,
    gatewayUrl,
    setProviders: state.setProviders,
    token,
  });

  // 输入框下方统计栏（与 chat 同口径）：上下文占用 / 轮数 / token / 耗时。
  // 派生逻辑见 team-composer-stats.ts；无消息且无上下文窗口时返回 null（不渲染）。
  const composerStatsData = buildTeamComposerStatsData({
    messages: state.messages,
    streaming: state.streaming,
    streamBuffer: state.streamBuffer,
    reportedStreamUsage: state.reportedStreamUsage,
    contextWindow: activeModelOption?.contextWindow,
    contextWindowOverride: activeModelOption?.contextWindowOverride,
    hiddenMessageCount: state.hiddenMessageCount,
    childSessionCount: state.childSessions.length,
    sessionTaskCount: 0,
  });

  // 双击 Esc（输入框为空）编辑上一条用户消息：与 chat 端
  // `useChatComposerShortcuts.handleEditPreviousUserMessage` 同语义。
  const handleEditPreviousUserMessage = () => {
    if (!composerEnabled || state.streaming) return;
    const previousUserMessage = state.messages.findLast((message) => message.role === 'user');
    if (!previousUserMessage) return;
    const inputParts = extractInputImageParts(previousUserMessage.rawContent);
    setRetryPrompt(null);
    setHistoryEditPrompt({
      messageId: previousUserMessage.id,
      text: previousUserMessage.content,
      ...(inputParts.length > 0 ? { inputParts } : {}),
    });
  };

  // Latest finalized assistant message id —— 驱动 CollapsibleAssistantContent
  // 的"最新一条不折叠"行为。倒序扫描命中即返回，廉价派生 → 内联。
  const latestAssistantMessageId = findTeamLatestFinalizedAssistantId(state.messages);

  // 用户输入条数 —— 驱动右侧「用户输入快捷跳转」控件（<=1 条时控件自隐）。filter 计数 → 内联。
  const userMessageCount = countTeamUserMessages(state.messages);

  // 顶部固定提问条（与 chat 侧同一组件）：提问滚出视口顶部后停一条，点了跳回去。
  // team 的轮次列表直接由本地 user 消息派生（没有服务端轮次台账时与 chat 的回退口径一致）。
  const showPinnedQuestion = useDisplayPreferencesStore((s) => s.showPinnedQuestion);
  const pinnedMessageOrderById = useMemo(
    () => new Map(state.messages.map((message, index) => [message.id, index] as const)),
    [state.messages],
  );
  const resolvePinnedMessageOrder = useCallback(
    (messageId: string) => pinnedMessageOrderById.get(messageId) ?? null,
    [pinnedMessageOrderById],
  );
  const pinnedQuestionTurns = useMemo<PinnedQuestionTurn[]>(
    () =>
      state.messages
        .filter((message) => message.role === 'user')
        .map((message) => {
          const preview = resolvePinnedQuestionPreview(message.id, message.content);
          return {
            id: message.id,
            text: preview.length > 0 ? preview : PINNED_QUESTION_EMPTY_PREVIEW,
          };
        }),
    [state.messages],
  );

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
    activeStreamClientRequestId: state.activeStreamClientRequestId ?? null,
  });

  const layerMessagesSignature = buildLayerMessagesSignature(multiLayerMessages);
  const layerMessagesCallbackRef = useRef({
    layers: multiLayerMessages,
    callback: onLayerMessagesChange,
  });
  useEffect(() => {
    layerMessagesCallbackRef.current = {
      layers: multiLayerMessages,
      callback: onLayerMessagesChange,
    };
  });
  useEffect(() => {
    const { layers, callback } = layerMessagesCallbackRef.current;
    callback?.(layers);
  }, [layerMessagesSignature]);

  useEffect(() => {
    const updateNarrowLayout = () => setIsNarrowLayout(window.innerWidth < 900);
    updateNarrowLayout();
    window.addEventListener('resize', updateNarrowLayout);
    return () => window.removeEventListener('resize', updateNarrowLayout);
  }, []);

  useEffect(() => {
    if (isNarrowLayout && viewMode === 'dual') setViewMode('single');
  }, [isNarrowLayout, viewMode, setViewMode]);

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
  }, [compact, focusedLayer, isNarrowLayout, multiLayerMessages, readOnly, viewMode, setViewMode]);

  // 去 useCallback（原 deps 为空，只闭包同函数内 useState 的稳定 setter）。
  const handlePanelLayerSelect = (layer: string) => {
    setSelectedLayer(layer);
  };

  // 左侧：用户与接待的主对话区（dual 模式下占 55%）
  // 注意：TeamConversationLayout 返回的是 fragment（topBar / 滚动区 / bar / composer
  // 被拍平塞进本容器），本容器必须同时设 minHeight:0 + overflow:hidden —— 否则
  // 消息流变长时，column flex 子项总高溢出会把 composer / 底部状态栏推出可视区，
  // 表现为「输入框看不到 / 滚不到最底 / 底部被裁一截」三种同源症状。
  const effectiveViewMode: ViewMode = classicWorkbench || soloMode || compact ? 'single' : viewMode;

  // 宽屏把工作流画布 / 实时执行流 / 待澄清挪到左侧留白区；窄屏回落到 composer 上方。
  const layoutMainPanelRef = useRef<HTMLDivElement | null>(null);
  const [leftRailWidth, setLeftRailWidth] = useState(0);
  useEffect(() => {
    const node = layoutMainPanelRef.current;
    if (!node || typeof ResizeObserver !== 'function') return undefined;
    const update = (width: number) => {
      const available = Math.floor((width - LEFT_RAIL_CENTER_COLUMN_WIDTH) / 2) - LEFT_RAIL_GAP;
      const next = available >= LEFT_RAIL_MIN_WIDTH ? Math.min(LEFT_RAIL_MAX_WIDTH, available) : 0;
      setLeftRailWidth((previous) => (previous === next ? previous : next));
    };
    update(node.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) update(entry.contentRect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const showActiveChildStream =
    !readOnly && !state.streaming && !state.visibleStreaming && effectiveViewMode === 'single';
  // 左侧详情对话跟随「点击的活跃会话」：默认选中首个活跃子会话，切换活跃流时同步。
  const [selectedDetailSessionId, setSelectedDetailSessionId] = useState<string | null>(null);
  const activeChildSessionIds = useMemo(
    () => resolveActiveChildSessionIds(state.childSessions, layerNodes),
    [state.childSessions, layerNodes],
  );
  const detailSessionId =
    selectedDetailSessionId && activeChildSessionIds.includes(selectedDetailSessionId)
      ? selectedDetailSessionId
      : (activeChildSessionIds[0] ?? null);
  useEffect(() => {
    if (!detailSessionId) return;
    // 左侧详情是只读嵌入视图（snapshotPolling=false）：主视图收到子会话活动
    // （消息增量 / 节点状态变化）时通知它按节流节奏刷新，而不是再开一份定时轮询。
    notifySessionExternalActivity(detailSessionId);
  }, [detailSessionId, layerNodes, state.childSessions]);

  const activeChildStream = showActiveChildStream ? (
    <TeamActiveChildStream
      childSessions={state.childSessions}
      layerNodes={layerNodes}
      visible
      onOpenSession={onOpenSession}
      selectedSessionId={detailSessionId}
      onSelectSession={setSelectedDetailSessionId}
    />
  ) : null;
  const clarificationPanel =
    !readOnly && clarificationPendingCount > 0 ? (
      <ClarificationsPanel sessionScope={clarificationScope} pendingOnly />
    ) : null;
  const canUseLeftRail = !readOnly && !compact && !soloMode;
  const hasLeftRailContent = Boolean(
    fixedAfterMessages || activeChildStream || detailSessionId || clarificationPanel,
  );
  const showLeftRail = canUseLeftRail && leftRailWidth > 0 && hasLeftRailContent;
  const leftRail = showLeftRail ? (
    <>
      {fixedAfterMessages}
      {activeChildStream}
      {detailSessionId ? (
        <div
          className="team-left-rail-detail"
          data-testid="team-left-rail-detail"
          aria-label="活跃会话详细对话"
        >
          <TeamConversationView
            key={detailSessionId}
            sessionId={detailSessionId}
            compact
            readOnly
            soloMode
            topBar={null}
            snapshotPolling={false}
            manageReadIdentity={false}
          />
        </div>
      ) : null}
      {clarificationPanel ? (
        <div
          data-testid="team-inline-clarifications"
          style={{ maxHeight: 'min(50vh, 420px)', overflowY: 'auto' }}
        >
          {clarificationPanel}
        </div>
      ) : null}
    </>
  ) : undefined;
  const fixedAfterContent = showLeftRail ? null : (
    <>
      {fixedAfterMessages}
      {/* 接待层/主会话空闲时，把当前活跃子会话的流式输出固定在输入框上方，
      避免用户只看到静态的接待层消息而误以为团队没在推进；固定在滚动区外，
      滚动历史消息时不会被带走。 */}
      {activeChildStream ? (
        <div style={ACTIVE_CHILD_STREAM_WRAP_STYLE}>{activeChildStream}</div>
      ) : null}
      {clarificationPanel ? (
        <div style={CLARIFICATION_INLINE_WRAP_STYLE} data-testid="team-inline-clarifications">
          {clarificationPanel}
        </div>
      ) : null}
    </>
  );

  return (
    <>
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
      {readOnly ? null : (
        <SnapshotRestoreConfirmDialog
          {...snapshotAwareAction.dialogProps}
          restoring={snapshotAwareAction.restoring}
        />
      )}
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
          ref={layoutMainPanelRef}
          style={
            soloMode || classicWorkbench
              ? TEAM_CONVERSATION_SOLO_MAIN_PANEL_STYLE
              : resolveTeamConversationMainPanelStyle(effectiveViewMode)
          }
        >
          {/* 画布内嵌的紧凑对话面板宽度有限：最新超长回复也走折叠，避免整屏文字墙。 */}
          <LatestAssistantMessageContext value={compact ? null : latestAssistantMessageId}>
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
                  compact={compact}
                  showViewModeToggle={!hideViewModeToggle}
                  showCurrentStateCard={!currentStateCardInComposerFooter}
                  compactCurrentState={compactCurrentState}
                  currentState={currentState}
                  diagnostics={bannerDiagnostics}
                  dualDisabled={isNarrowLayout}
                  multiLayerMode={multiLayerMode}
                  onFocusPendingInteraction={handleFocusPendingInteraction}
                  onMultiLayerModeChange={setMultiLayerMode}
                  onViewModeChange={handleViewModeChange}
                  roleLayer={state.roleLayer}
                  runStateActions={conversationRunStateActions}
                  sessionId={sessionId}
                  sessionStateStatus={state.sessionStateStatus}
                  substate={state.substate}
                  topBar={topBar}
                  viewMode={viewMode}
                />
              }
              beforeMessages={
                <>
                  {/* 初始化清单内联在会话顶部（不再自动弹全屏遮罩弹窗）。 */}
                  {state.roleLayer === 'reception' && !readOnly ? (
                    <TeamInitModal sessionId={sessionId} sessionMetadata={state.sessionMetadata} />
                  ) : null}
                  {!readOnly && showPinnedQuestion ? (
                    <ChatPinnedQuestionLayer
                      scrollRegionRef={state.scrollRegionRef}
                      sessionKey={sessionId}
                      turns={pinnedQuestionTurns}
                      resolveMessageOrder={resolvePinnedMessageOrder}
                    />
                  ) : null}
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
              beforeMessagesInline={beforeMessagesInline}
              leftRail={leftRail}
              leftRailWidth={leftRailWidth}
              afterMessages={fixedAfterContent}
              afterMessagesInline={
                <>
                  {/* 推送条（团队反馈）等尾随内容走 inline，紧贴对话流末尾，
                  消息很少时不会孤零零悬浮在输入框上方与对话脱节；工作流画布 /
                  实时执行流 / 待澄清面板等需要常驻在输入框上方的控件走
                  fixedAfterMessages（滚动区外、composer 上方）。 */}
                  {afterMessages}
                  {/* 上游规划（PM1/PM2）是非流式调用：在模型返回前用进度卡展示
                  当前阶段/尝试次数/心跳/重试原因，避免主对话只有接待层静态消息时
                  看起来像卡住；返回后该层规划对话会通过子会话消息更新。 */}
                  {planningProgress && !readOnly && !soloMode ? (
                    <TeamPlanningProgressCard
                      progress={planningProgress}
                      now={planningProgressNow}
                      modelLabel={activeModelOption?.label ?? null}
                      latestMessagePreview={planningLatestPreview}
                      onOpenSession={onOpenSession}
                    />
                  ) : null}
                  {/* typing 占位固定压在对话流最末尾：尾随内容一律排在上面，
                  避免「正在思考」提示下面还跟着消息内容。 */}
                  <TeamRoleTypingIndicator
                    roleLayer={state.roleLayer}
                    visible={
                      (state.streaming && !state.visibleStreaming) ||
                      (!state.visibleStreaming && state.remoteSessionBusyState === 'running')
                    }
                  />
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
              composerDisabled={!composerEnabled}
              composerDisabledHint={readOnly ? '' : composerDisabledHint}
              composerExtras={TEAM_CONVERSATION_COMPOSER_EXTRAS}
              composerFooterRightSlot={currentStateCardInComposerFooter ? currentStateCard : null}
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
              fastEnabled={fastEnabled}
              onFastModeToggle={handleFastModeToggle}
              onContextWindowOverrideChange={handleContextWindowOverrideChange}
              onToggleWebSearch={disabledComposerAction}
              onThinkingEnabledChange={state.setThinkingEnabled}
              onReasoningEffortChange={state.setReasoningEffort}
              onManualAgentChange={disabledComposerAction}
              onClearManualAgentId={disabledComposerAction}
              onEditPreviousUserMessage={handleEditPreviousUserMessage}
              statsData={composerStatsData}
              composerPlaceholder={effectivePlaceholder}
            />
          </LatestAssistantMessageContext>
        </div>
        {soloMode || classicWorkbench || compact ? null : (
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
