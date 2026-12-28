/**
 * SessionConversationView · Phase 1 §1.2
 *
 * 单 session 对话布局的复用组件——把 ChatPage 中"通用对话布局"部分抽离出来，
 * 让 chat 与 team 都能基于 sessionId 渲染同一份消息流 + composer + 流式渲染。
 *
 * 关联文档：`docs/chat-conversation-reuse-plan.md` Phase 1 §1.2
 *
 * **当前阶段（Step 4a 骨架）**：本组件以 props 接收外层提供的 state/handler，
 * 不重新发明任何 hook。等 chat / team 两端都接入后，再把 ChatPage 的
 * "对话布局"hook setup（约 25 个 useState + 相关 useEffect）搬到本组件内部
 * （未来 Step 4d）。
 *
 * 设计原则（按方案文档 §0）：
 * 1. **slot 注入**：chat-only chrome（ChatTopBar / SubAgentRunList /
 *    CompanionStage / ChatImageGenerationResultStrip / MultiSelectToolbar 等）
 *    通过 topBar / beforeMessages / afterMessages slot 注入，本组件不感知。
 * 2. **composer 能力开关**：通过 composerExtras 控制 imageGen / skillRec 等
 *    chat-only 能力的显隐；team 保留模型选择与模型设置这类共享能力。
 * 3. **composer disable**：通过 composerDisabled 让 team Phase 2a 期间
 *    composer 默认 disabled。
 * 4. **session 来源标识**：sessionSource 标识来自 chat 还是 team，仅用于
 *    可观测性 / 埋点；不参与业务分支（team 接入应由父级控制 props）。
 */

import { useMemo } from 'react';
import { TeamComposerRecipientBar } from './extras/TeamComposerRecipientBar.js';
import type { TeamComposerRecipient } from './extras/TeamComposerRecipientBar.js';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import type { CommandDescriptor, InputImageContent } from '@openAwork/shared';
import type { PendingPermissionRequest, PendingQuestionRequest } from '@openAwork/web-client';
import { ChatMessageGroupList } from '../../../components/chat/message/chat-message-group-list.js';
import type {
  ChatRenderEntry,
  ChatRenderGroup,
} from '../../../components/chat/message/chat-message-group-list.js';
import { ChatSearchOverlay } from '../../../components/chat/search/chat-search-overlay.js';
import type { useChatSearch } from '../../../components/chat/search/chat-search-overlay.js';
import { ChatSessionSkeleton } from '../../../components/chat/session/chat-session-skeleton.js';
import { InlineQuestionPanel } from '../../../components/chat/misc/InlineQuestionPanel.js';
import { UnifiedComposer } from '../../../components/chat/composer/UnifiedComposer.js';
import type { UnifiedComposerSubmitPayload } from '../../../components/chat/composer/UnifiedComposer.js';
import {
  buildComposerFeatures,
  type ConversationComposerExtras,
} from '../../../components/chat/composer/composer-features.js';
import type { MentionFileSearchFn } from '../../../components/chat/composer/use-mention-file-search.js';
import { WelcomeScreen } from '../../../components/chat/session/ChatPageSections.js';
import type { DialogueMode } from '../../../utils/chat/dialogue-mode.js';
import type { ComposerWorkspaceCatalog } from '../../../hooks/chat/useComposerWorkspaceCatalog.js';
import type {
  ChatSettingsProvider,
  SavedChatImageDefaults,
} from '../../../utils/chat/chat-session-defaults.js';
import {
  CHAT_SCROLL_BOTTOM_PADDING,
  CHAT_SCROLL_BOTTOM_SPACER_HEIGHT,
} from '../../../components/conversation-runtime/scroll/scroll-constants.js';
import type { ChatImageGenerationReferenceArtifact } from '../../../components/chat/image/ChatImageGenerationControls.js';
import type { ComposerStatsData } from '../../../components/chat/composer/ComposerStatsBar.js';
import HistoryEditInlineEditor from '../../../components/conversation-runtime/views/history-edit-dialog.js';
import RetryModeDialog from '../../../components/conversation-runtime/views/retry-mode-dialog.js';
import { ChatScrollBottomButton } from '../../../components/conversation-runtime/views/scroll-bottom-button.js';
import { ChatStreamErrorBarV2 as ChatStreamErrorBar } from '../../../components/conversation-runtime/views/stream-error-bar-v2.js';
// ChatTodoFloatingPanel 现在由 ChatTopBar 内部挂载（顶部右侧），本组件不再渲染浮层；
// 仅保留与 todo 相关的最小 props（sessionTodos / rightOpen），用于消息列展示。
import { SessionRunStateBar } from '../../../components/conversation-runtime/views/session-run-state-bar.js';
import { TEAM_CONVERSATION_COLUMN_MAX_WIDTH } from './team-conversation-column.js';
import type { SessionTodoItem } from '../../../components/conversation-runtime/session/session-runtime.js';
import type {
  ChatMessage,
  ReasoningEffort,
} from '../../../components/conversation-runtime/messages/support.js';

// ─── Props 类型定义 ────────────────────────────────────────────────────────

/** session 来源标识。仅用于埋点 / 调试，不参与业务分支。 */
export type SessionConversationSource = 'chat' | 'team';

export type { ConversationComposerExtras } from '../../../components/chat/composer/composer-features.js';

/**
 * 历史编辑提示。team 端由 `useTeamConversationViewComposerActions` 持有
 * （`team-conversation-view-composer-actions.ts:171`），点 user 消息的「编辑重试」置非空，
 * 在下方消息列表里原位渲染 `HistoryEditInlineEditor`；回调落到 `truncateAndResend`
 * （`sessionsClient.truncateMessages` 真实截断后重发）。
 * 注意：team 只支持「当前会话重发 / 追加到末尾」，分支入口 `onCreateBranchFromHistoryEdit`
 * 刻意不接线（见 conversation/AGENTS.md 的依赖约束段）。
 */
export interface HistoryEditPromptInput {
  text: string;
  messageId: string;
  inputParts?: InputImageContent[];
}

/** 重试提示。 */
export interface RetryPromptInput {
  text: string;
  /** 重试源消息 id（用于截断重发）。 */
  messageId: string;
  inputParts?: unknown[];
}

/**
 * SessionConversationView 完整 props。
 *
 * 字段分组（**严格保持顺序便于 review**）：
 * - 必填基础（sessionId、currentUserEmail、currentUserDisplayName、gatewayUrl、token）
 * - chrome slots（topBar / beforeMessages / afterMessages）
 * - composer 能力开关
 * - 消息列表 props（messages、render entries、pendingPermissions 等）
 * - 流式状态 props（streaming、stoppingStream、streamError 等）
 * - 滚动 / 加载 props
 * - composer props（继承自 UnifiedComposer）
 * - 编辑与重试交互 props（历史消息原位编辑 / RetryModeDialog）
 * - 业务回调
 */
export interface TeamConversationLayoutProps {
  // ─── 基础 ────────────────────────────────────────────────────────────
  sessionId: string | null;
  sessionSource: SessionConversationSource;
  currentUserEmail: string;
  currentUserDisplayName?: string;
  gatewayUrl: string;
  token: string | null;

  // ─── chrome slots ───────────────────────────────────────────────────
  topBar?: ReactNode;
  beforeMessages?: ReactNode;
  /**
   * 渲染在内容列**内部**（消息流之前、随滚动一起流动）的额外内容。
   * 与 `beforeMessages`（滚动区外、固定占高）区分：适合体量较大、
   * 应随对话滚动而不是长期挤占滚动区高度的过程回放 / 上下文摘要。
   */
  beforeMessagesInline?: ReactNode;
  afterMessages?: ReactNode;
  /**
   * 宽屏左侧运行侧栏：把工作流画布 / 实时执行流 / 待澄清等固定卡片从输入框上方
   * 挪到消息列左侧的留白区，避免挤压主对话与 composer 的纵向空间。
   */
  leftRail?: ReactNode;
  leftRailWidth?: number;
  /**
   * 渲染在内容列**内部**（消息流之内，紧跟最后一条消息之后、随滚动一起流动）的
   * 额外内容。与 `afterMessages`（渲染在滚动区**外**、固定悬浮在 composer 之上）
   * 的关键区别：inline 内容跟随对话流，不会在消息很少时与对话脱节悬浮在底部。
   * team 用它渲染「角色 typing 指示 + 推送条」，让"团队正在处理 / 团队反馈"
   * 紧贴在最后一条消息下方，而不是孤零零地飘在输入框上方。
   */
  afterMessagesInline?: ReactNode;
  /**
   * 悬浮在对话流容器（相对定位）内的额外内容，与「滚动到底部」按钮同层。
   * team 用它渲染右侧「用户输入快捷跳转」控件。
   */
  rightFloatingSlot?: ReactNode;

  // ─── composer 能力开关 + disable ────────────────────────────────────
  composerDisabled?: boolean;
  composerExtras?: ConversationComposerExtras;
  composerDisabledHint?: string;

  // ─── 消息列表 ───────────────────────────────────────────────────────
  messages: ChatMessage[];
  groupedMessageEntries: ChatRenderGroup[];
  visibleMessageCount: number;
  hiddenMessageCount: number;
  visibleStreaming: boolean;
  showSessionSwitchSkeleton: boolean;
  remoteSessionBusyState: 'running' | 'paused' | null;
  pendingPermissions: PendingPermissionRequest[];
  resolveInlinePermissionActions?: (requestId: string) =>
    | {
        errorMessage?: string;
        helperMessage?: string;
        items: Array<{
          danger?: boolean;
          disabled?: boolean;
          hint?: string;
          id: string;
          label: string;
          onClick: () => void;
          primary?: boolean;
        }>;
        pendingLabel?: string;
      }
    | undefined;
  providerCatalog: Map<string, { id: string; name: string; type: string }>;
  activeProviderId: string;
  activeModelId: string;
  activeModelLabel?: string;
  onLoadEarlier: () => void;
  /** 是否正在加载更早消息（滚动到顶部触发时禁用按钮）。 */
  isLoadingEarlier?: boolean;
  /**
   * 初始无消息时显示的 WelcomeScreen 行为（chat 用，team 不传 = 不显示）。
   */
  welcomeScreen?: {
    hasWorkspace: boolean;
    dialogueMode: DialogueMode;
    onNewSession: () => void;
    onOpenWorkspace: () => void;
    onSelectMode: (mode: DialogueMode) => void;
  };
  /**
   * 当 messages 为空、未在 streaming、且 remoteSessionBusyState 为 null 时
   * 显示的空状态内容。chat 端可不传（继续使用 WelcomeScreen），team 端用此
   * slot 注入自己的空态（如"会话尚未开始 / 等待 b 派发任务"等引导）。
   */
  emptyContent?: ReactNode;

  // ─── 流式状态 ───────────────────────────────────────────────────────
  streaming: boolean;
  stoppingStream: boolean;
  streamError: string | null;
  onDismissStreamError: () => void;
  /** SessionRunStateBar 字段。 */
  checkpointCount: number;
  pendingQuestionsCount: number;
  stopCapability: 'none' | 'precise' | 'best_effort' | 'observe_only';
  onOpenRecovery?: () => void;
  /** 会话状态疑似卡住（running 无活跃流 / paused 无待办）时展示「重新同步」。 */
  staleRunningResync?: boolean;
  /** 「重新同步」点击回调（网关 stop-active 权威收敛 + 重载快照）。 */
  onStaleRunningResync?: () => void;

  // ─── 滚动 ──────────────────────────────────────────────────────────
  scrollRegionRef: RefObject<HTMLDivElement | null>;
  contentColumnRef: RefObject<HTMLDivElement | null>;
  bottomRef: RefObject<HTMLDivElement | null>;
  onScroll: (event: React.UIEvent<HTMLDivElement>) => void;
  showScrollToBottom: boolean;
  hasPendingFollowContent: boolean;
  onScrollToBottom: (behavior: 'smooth' | 'auto', target: 'latest-edge' | 'center') => void;
  /** 编辑器分屏打开时调整 padding。 */
  editorMode: boolean;
  /** 紧凑模式（team 嵌入时用）：减少顶部/侧边 padding，充分利用空间。 */
  compact?: boolean;

  // ─── todo bar ───────────────────────────────────────────────────────
  sessionTodos: SessionTodoItem[];
  rightOpen: boolean;

  // ─── 行内 question / 历史编辑 / retry ───────────────────────────────
  activePendingQuestion?: PendingQuestionRequest | null;
  inlineQuestionAnswers: string[][];
  inlineQuestionCustomInputs: string[];
  inlineQuestionReplyStatus: 'answered' | 'dismissed' | null;
  inlineQuestionReplyError: string | null;
  onToggleInlineQuestionOption: (
    questionIndex: number,
    optionLabel: string,
    multiple: boolean,
  ) => void;
  onChangeInlineQuestionCustomInput: (questionIndex: number, value: string) => void;
  onReplyInlineQuestion: (status: 'answered' | 'dismissed') => Promise<void> | void;

  historyEditPrompt: HistoryEditPromptInput | null;
  onCloseHistoryEdit: () => void;
  onResendHistoryEdit: (text: string, inputParts?: InputImageContent[]) => void;
  onContinueHistoryEdit: (text: string, inputParts?: InputImageContent[]) => void;
  onCreateBranchFromHistoryEdit?: (text: string, inputParts?: InputImageContent[]) => void;

  retryPrompt: RetryPromptInput | null;
  onCloseRetry: () => void;
  onRetryCurrent: () => void;
  onRetryBranch?: () => void;

  // ─── search overlay ────────────────────────────────────────────────
  chatSearch: ReturnType<typeof useChatSearch>;

  // ─── composer ──────────────────────────────────────────────────────
  composerVariant: 'home' | 'session';
  providers: ChatSettingsProvider[];
  activeProvider?: { name?: string; type?: string } | null;
  activeModelOption?: {
    id?: string;
    label?: string;
    supportsThinking?: boolean;
    supportsTools?: boolean;
    supportsVision?: boolean;
    contextWindow?: number;
    contextWindowOverride?: number;
  } | null;
  activeModelCanConfigureThinking?: boolean;
  activeModelTooltip?: string;
  canStopCurrentSessionStream: boolean;
  dialogueMode: DialogueMode;
  manualAgentId: string;
  yoloMode: boolean;
  webSearchEnabled: boolean;
  thinkingEnabled: boolean;
  reasoningEffort: ReasoningEffort;
  imageReferenceArtifacts?: ChatImageGenerationReferenceArtifact[];
  selectedImageEditReferenceArtifactId: string | null;
  latestGeneratedImageResult?: {
    artifactId: string;
    artifactTitle: string;
    modelLabel: string;
  } | null;
  artifactsWorkspaceHref?: string | null;
  imageGenerationMode?: boolean;
  hasConfiguredImageModel?: boolean;
  imageGenerationBusy?: boolean;
  imageGenerationDefaults?: SavedChatImageDefaults;
  imageModelLabel?: string;
  imagePluginEnabled?: boolean;
  toggleImageGenerationMode?: () => void;
  updateImageGenerationDefaults?: (defaults: Partial<SavedChatImageDefaults>) => void;
  composerWorkspaceCatalog?: ComposerWorkspaceCatalog;
  /** `@` 文件提及检索函数；不传时 @ 菜单恒为空状态（与 chat 同契约）。 */
  searchMentionFiles?: MentionFileSearchFn;
  composerCommandDescriptors?: CommandDescriptor[];
  agentOptions?: Array<{ id: string; label: string }>;
  effectiveAgentId?: string;
  defaultAgentLabel?: string;
  input: string;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onComposerSubmit: (
    payload: UnifiedComposerSubmitPayload,
  ) => Promise<boolean | void> | boolean | void;
  onStopComposer: () => void | Promise<void>;
  onComposerModelSelect?: (providerId: string, modelId: string) => Promise<void>;
  /** 模型弹层里的「刷新模型列表」入口；不提供时弹层不渲染刷新按钮。 */
  onRefreshProviders?: () => void | Promise<void>;
  /** 模型目录刷新进行中（弹层按钮转旋转态）。 */
  providersRefreshing?: boolean;
  onContextWindowOverrideChange?: (value: number | undefined) => Promise<void>;
  onToggleWebSearch: () => void;
  onThinkingEnabledChange: (enabled: boolean) => void;
  onReasoningEffortChange: (effort: ReasoningEffort) => void;
  onManualAgentChange: (agentId: string) => void;
  onClearManualAgentId: () => void;
  onContinueEditingImage?: () => void;
  onNavigateToArtifacts?: () => void;
  onSelectImageReferenceArtifactId?: (id: string | null) => void;
  markSessionMetadataDirty?: () => void;
  /** Context window usage to render inline next to the send button. */
  contextUsedTokens?: number;
  contextMaxTokens?: number;
  contextIsEstimated?: boolean;
  /**
   * 自定义 composer textarea placeholder。team 接待会话用此覆盖默认占位，
   * 与 D26（b 直答 vs 走 c 路由）的语义对齐——告诉用户"输入需求会被派发给团队"。
   */
  composerPlaceholder?: string;
  /**
   * Optional slot rendered on the right side of the composer's bottom
   * toolbar (alongside the send button). Forwarded straight to
   * UnifiedComposer.composerRightSlot.
   */
  composerRightSlot?: ReactNode;
  /** composer footer slot 右侧附加内容（如团队当前步骤与卡点卡）。 */
  composerFooterRightSlot?: ReactNode;
  /** 当前 session 的接收身份；与多层历史面板的选中层无关。 */
  composerRecipient?: TeamComposerRecipient;
  /** 输入框下方统计栏数据；不传时按 contextUsedTokens 三件套回退（与 chat 同契约）。 */
  statsData?: ComposerStatsData | null;
  /** 当前 Provider 是否开启 OpenAI Fast 模式。 */
  fastEnabled?: boolean;
  /** 切换 OpenAI Fast 模式；不传时模型设置里的开关禁用。 */
  onFastModeToggle?: (enabled: boolean) => Promise<void>;
  /** 双击 Esc（输入框为空）时编辑上一条用户消息。 */
  onEditPreviousUserMessage?: () => void;
}

// ─── 内部样式常量（提到顶层避免每次渲染创建新对象）────────────────────────

const SPLIT_INNER_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  flex: 1,
  minHeight: 0,
  overflow: 'hidden',
  position: 'relative',
};

const BODY_ROW_STYLE: CSSProperties = {
  position: 'relative',
  display: 'flex',
  flex: 1,
  minHeight: 0,
  minWidth: 0,
};

const MAIN_COLUMN_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  flex: 1,
  minWidth: 0,
  minHeight: 0,
  overflow: 'hidden',
};

const LEFT_RAIL_STYLE: CSSProperties = {
  position: 'absolute',
  top: 8,
  bottom: 8,
  left: 12,
  zIndex: 1,
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  minHeight: 0,
  // 不用 overflow 裁剪：工作流画布浮层从画布向下展开，需要盖过侧栏边界；
  // 待澄清面板自身在侧栏内限高滚动（见 TeamConversationView）。
  overflow: 'visible',
  // 容器本身不拦截指针；只有真实渲染出的侧栏内容接收事件，避免空侧栏
  // 覆盖左侧留白后吞掉滚轮 / 点击。
  pointerEvents: 'none',
  boxSizing: 'border-box',
};

const COMPOSER_FOOTER_LEFT_STYLE: CSSProperties = {
  flex: '1 1 auto',
  minWidth: 0,
};

const COMPOSER_FOOTER_RIGHT_STYLE: CSSProperties = {
  display: 'flex',
  justifyContent: 'flex-end',
  flex: '0 1 auto',
  minWidth: 0,
  maxWidth: '100%',
  marginLeft: 'auto',
};

const CONVERSATION_STREAM_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  flex: 1,
  width: '100%',
  minHeight: 0,
  minWidth: 0,
  overflow: 'hidden',
  position: 'relative',
  transition: 'none',
};

const SKELETON_BOTTOM_SPACER_STYLE: CSSProperties = {
  height: CHAT_SCROLL_BOTTOM_SPACER_HEIGHT,
  flexShrink: 0,
};

const EMPTY_BOTTOM_REF_STYLE: CSSProperties = { flexShrink: 0 };

const LOAD_EARLIER_BTN_STYLE: CSSProperties = {
  alignSelf: 'center',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 8,
  minHeight: 32,
  padding: '0 12px',
  borderRadius: 999,
  border: '1px solid var(--border-default)',
  background: 'var(--bg-overlay)',
  color: 'var(--fg-default)',
  fontSize: 11,
  fontWeight: 600,
  cursor: 'pointer',
  marginBottom: 4,
  flexShrink: 0,
};

// ─── 主组件 ────────────────────────────────────────────────────────────────

export function TeamConversationLayout(props: TeamConversationLayoutProps): React.ReactElement {
  const {
    sessionId,
    currentUserEmail,
    currentUserDisplayName,
    gatewayUrl,
    token,

    topBar,
    beforeMessages,
    beforeMessagesInline,
    afterMessages,
    afterMessagesInline,
    leftRail,
    leftRailWidth,
    rightFloatingSlot,

    composerDisabled,
    composerExtras,
    composerDisabledHint,

    messages,
    groupedMessageEntries,
    visibleMessageCount: _visibleMessageCount,
    hiddenMessageCount,
    visibleStreaming,
    showSessionSwitchSkeleton,
    remoteSessionBusyState,
    pendingPermissions,
    resolveInlinePermissionActions,
    providerCatalog,
    activeProviderId,
    activeModelId,
    activeModelLabel,
    onLoadEarlier,
    isLoadingEarlier,
    welcomeScreen,
    emptyContent,

    streaming,
    stoppingStream,
    streamError,
    onDismissStreamError,
    checkpointCount,
    pendingQuestionsCount,
    stopCapability,
    onOpenRecovery,
    staleRunningResync,
    onStaleRunningResync,

    scrollRegionRef,
    contentColumnRef,
    bottomRef,
    onScroll,
    showScrollToBottom,
    hasPendingFollowContent,
    onScrollToBottom,
    editorMode,
    compact,

    sessionTodos: _sessionTodos,
    rightOpen: _rightOpen,

    activePendingQuestion,
    inlineQuestionAnswers,
    inlineQuestionCustomInputs,
    inlineQuestionReplyStatus,
    inlineQuestionReplyError,
    onToggleInlineQuestionOption,
    onChangeInlineQuestionCustomInput,
    onReplyInlineQuestion,

    historyEditPrompt,
    onCloseHistoryEdit,
    onResendHistoryEdit,
    onContinueHistoryEdit,
    onCreateBranchFromHistoryEdit,

    retryPrompt,
    onCloseRetry,
    onRetryCurrent,
    onRetryBranch,

    chatSearch,

    composerVariant,
    providers,
    activeProvider,
    activeModelOption,
    activeModelCanConfigureThinking,
    activeModelTooltip,
    canStopCurrentSessionStream,
    dialogueMode,
    manualAgentId,
    webSearchEnabled,
    thinkingEnabled,
    reasoningEffort,
    imageReferenceArtifacts,
    selectedImageEditReferenceArtifactId,
    latestGeneratedImageResult,
    artifactsWorkspaceHref,
    imageGenerationMode,
    hasConfiguredImageModel,
    imageGenerationBusy,
    imageGenerationDefaults,
    imageModelLabel,
    imagePluginEnabled,
    toggleImageGenerationMode,
    updateImageGenerationDefaults,
    composerWorkspaceCatalog,
    searchMentionFiles,
    composerCommandDescriptors,
    agentOptions,
    effectiveAgentId,
    defaultAgentLabel,
    input,
    setInput,
    textareaRef,
    onComposerSubmit,
    onStopComposer,
    onComposerModelSelect,
    onRefreshProviders,
    providersRefreshing,
    onContextWindowOverrideChange,
    onToggleWebSearch,
    onThinkingEnabledChange,
    onReasoningEffortChange,
    onManualAgentChange,
    onClearManualAgentId,
    onContinueEditingImage,
    onNavigateToArtifacts,
    onSelectImageReferenceArtifactId,
    markSessionMetadataDirty,
    contextUsedTokens,
    contextMaxTokens,
    contextIsEstimated,
    composerPlaceholder,
    composerRightSlot,
    composerFooterRightSlot,
    composerRecipient,
    statsData,
    fastEnabled,
    onFastModeToggle,
    onEditPreviousUserMessage,
  } = props;

  // team 保留 chat 的 composer 能力推导，只关闭 team 不支持的三项：
  // webSearch（网关 inbound 未透传）/ permissionMode（固定每次询问）/
  // queuedMessageSteering（team 流未处理运行中注入 user 消息）。
  const composerFeatures = buildComposerFeatures(composerExtras, {
    permissionModeAvailable: false,
  });
  const hasLeftRail = Boolean(leftRail && leftRailWidth);

  const groupsWithHistoryEdit = useMemo(() => {
    if (!historyEditPrompt) return groupedMessageEntries;

    return groupedMessageEntries.map((group) => {
      // 通知群组没有可编辑的消息，原样透传（判别联合保证此处已窄化）。
      if (group.kind !== 'messages') return group;
      return {
        ...group,
        entries: group.entries.map((entry) => {
          if (entry.message.id !== historyEditPrompt.messageId) return entry;

          return {
            ...entry,
            renderContent: () => (
              <HistoryEditInlineEditor
                key={historyEditPrompt.messageId}
                initialText={historyEditPrompt.text}
                inputParts={historyEditPrompt.inputParts}
                onClose={onCloseHistoryEdit}
                onResendCurrent={onResendHistoryEdit}
                onContinueCurrent={onContinueHistoryEdit}
                onCreateBranch={onCreateBranchFromHistoryEdit}
              />
            ),
          };
        }),
      };
    });
  }, [
    groupedMessageEntries,
    historyEditPrompt,
    onCloseHistoryEdit,
    onContinueHistoryEdit,
    onCreateBranchFromHistoryEdit,
    onResendHistoryEdit,
  ]);

  const showWelcome =
    welcomeScreen !== undefined &&
    !showSessionSwitchSkeleton &&
    messages.length === 0 &&
    !visibleStreaming &&
    !remoteSessionBusyState;

  const scrollPadding = compact
    ? `0.5rem clamp(12px, 2vw, 20px) ${CHAT_SCROLL_BOTTOM_PADDING}`
    : editorMode
      ? `1rem clamp(20px, 4vw, 44px) ${CHAT_SCROLL_BOTTOM_PADDING}`
      : `0.9rem clamp(10px, 3vw, 32px) ${CHAT_SCROLL_BOTTOM_PADDING}`;

  const scrollRegionStyle: CSSProperties = {
    flex: 1,
    overflowY: 'auto',
    overflowAnchor: 'none',
    overscrollBehavior: 'contain',
    padding: scrollPadding,
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    scrollPaddingBottom: CHAT_SCROLL_BOTTOM_SPACER_HEIGHT,
  };

  const contentColumnStyle: CSSProperties = {
    width: '100%',
    // 与 composer / 空态卡片 / 引导条共用同一条 860px 居中内容轴：消息、
    // 时间分隔线、引导条、团队动态都收在这条列里，宽屏下不再贴着内容区
    // 最左侧、与居中的输入框错位。容器窄于 860（dual 模式窄面板）时
    // width: 100% 自然铺满，不产生额外边距；editorMode（分屏编辑）更窄。
    maxWidth: editorMode ? 680 : TEAM_CONVERSATION_COLUMN_MAX_WIDTH,
    margin: '0 auto',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'stretch',
    // 与 chat 端 `ChatConversationView` 同口径（组间距 = gap + 两侧行内 padding
    // 12px；虚拟化时由 `GROUP_GAP_PX` 补同样的值）。两套布局的间距一旦分叉，
    // 同一个用户在 chat / team 之间切换就会看到两种节奏。
    gap: compact ? '0.375rem' : '0.5rem',
    minHeight: '100%',
    // 与 chat 端 `ChatConversationView` 同因同修：`minHeight: 100%` + 默认
    // `flex-shrink: 1` 会把内容列盒子压回滚动区高度，导致滚动跟随依赖的内容列
    // ResizeObserver 永不回调（详见 chat 端同名字段的注释）。
    flexShrink: 0,
  };

  // 待办 controller 与浮层都由 ChatTopBar 一侧挂载（顶部右侧 popover）；本组件不再
  // 渲染浮层。chat-todo-composer-anchor 已移除。

  return (
    <>
      {topBar}

      <RetryModeDialog
        open={retryPrompt !== null}
        messagePreview={retryPrompt?.text ?? ''}
        onClose={onCloseRetry}
        onRetryCurrent={onRetryCurrent}
        {...(onRetryBranch ? { onRetryBranch } : {})}
      />

      <div style={BODY_ROW_STYLE}>
        {hasLeftRail ? (
          <aside
            className="team-conversation-left-rail"
            aria-label="团队运行侧栏"
            data-testid="team-conversation-left-rail"
            style={{ ...LEFT_RAIL_STYLE, width: leftRailWidth }}
          >
            {leftRail}
          </aside>
        ) : null}
        <div className="team-conversation-main-column" style={MAIN_COLUMN_STYLE}>
          <div style={SPLIT_INNER_STYLE}>
            <div style={CONVERSATION_STREAM_STYLE}>
              <ChatSearchOverlay controller={chatSearch} />
              {beforeMessages}
              <div
                ref={scrollRegionRef}
                onScroll={onScroll}
                data-testid="chat-scroll-region"
                style={scrollRegionStyle}
              >
                <div
                  ref={contentColumnRef}
                  data-testid="chat-content-column"
                  style={contentColumnStyle}
                >
                  {beforeMessagesInline}
                  {showSessionSwitchSkeleton ? <ChatSessionSkeleton /> : null}
                  {showWelcome && welcomeScreen ? (
                    <WelcomeScreen
                      hasWorkspace={welcomeScreen.hasWorkspace}
                      dialogueMode={welcomeScreen.dialogueMode}
                      onNewSession={welcomeScreen.onNewSession}
                      onOpenWorkspace={welcomeScreen.onOpenWorkspace}
                      onSelectMode={welcomeScreen.onSelectMode}
                    />
                  ) : null}
                  {showSessionSwitchSkeleton ? (
                    <div ref={bottomRef} style={SKELETON_BOTTOM_SPACER_STYLE} />
                  ) : messages.length > 0 || visibleStreaming || remoteSessionBusyState ? (
                    <>
                      {hiddenMessageCount > 0 && (
                        <button
                          type="button"
                          data-testid="chat-load-earlier"
                          onClick={onLoadEarlier}
                          style={{
                            ...LOAD_EARLIER_BTN_STYLE,
                            opacity: isLoadingEarlier ? 0.6 : 1,
                            cursor: isLoadingEarlier ? 'wait' : 'pointer',
                          }}
                        >
                          <svg
                            aria-hidden="true"
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M12 19V5" />
                            <path d="m5 12 7-7 7 7" />
                          </svg>
                          {isLoadingEarlier
                            ? '加载中…'
                            : `上滑继续加载更早消息（还有 ${hiddenMessageCount} 条）`}
                        </button>
                      )}
                      <ChatMessageGroupList
                        activeModelId={activeModelId}
                        activeModelLabel={activeModelLabel}
                        activeProviderId={activeProviderId}
                        bottomRef={bottomRef}
                        currentUserDisplayName={currentUserDisplayName}
                        currentUserEmail={currentUserEmail}
                        groups={groupsWithHistoryEdit}
                        pendingPermissions={pendingPermissions}
                        providerCatalog={providerCatalog}
                        resolveInlinePermissionActions={resolveInlinePermissionActions}
                        scrollRegionRef={scrollRegionRef}
                        bottomSpacerHeight={0}
                      />
                    </>
                  ) : (
                    <>
                      <div
                        style={{
                          flex: 1,
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'stretch',
                          justifyContent: 'center',
                          width: '100%',
                          minHeight: 0,
                        }}
                      >
                        {emptyContent ?? null}
                      </div>
                      <div ref={bottomRef} style={EMPTY_BOTTOM_REF_STYLE} />
                    </>
                  )}
                  {/* 内容列内部的尾随 slot：跟随对话流、随滚动一起流动。team 用它
                  渲染「角色 typing 指示 + 推送条」，让它们紧贴最后一条消息下方，
                  而不是固定悬浮在 composer 之上与对话脱节。 */}
                  {afterMessagesInline}
                </div>
              </div>

              {showScrollToBottom && (
                <ChatScrollBottomButton
                  streaming={streaming}
                  hasPendingFollowContent={hasPendingFollowContent}
                  onScrollToBottom={() => onScrollToBottom('smooth', 'latest-edge')}
                />
              )}
              {rightFloatingSlot}
            </div>
          </div>

          <ChatStreamErrorBar streamError={streamError} onDismiss={onDismissStreamError} />

          {remoteSessionBusyState && (
            <SessionRunStateBar
              checkpointCount={checkpointCount}
              onOpenRecovery={onOpenRecovery}
              pendingPermissionsCount={pendingPermissions.length}
              pendingQuestionsCount={pendingQuestionsCount}
              staleRunning={staleRunningResync}
              onResync={onStaleRunningResync}
              status={remoteSessionBusyState}
              stopCapability={stopCapability}
            />
          )}

          {afterMessages}

          {activePendingQuestion && (
            <InlineQuestionPanel
              answers={inlineQuestionAnswers}
              customInputs={inlineQuestionCustomInputs}
              editorMode={editorMode}
              errorMessage={inlineQuestionReplyError ?? undefined}
              pendingAction={inlineQuestionReplyStatus}
              request={activePendingQuestion}
              onDismiss={() => void onReplyInlineQuestion('dismissed')}
              onSubmit={() => void onReplyInlineQuestion('answered')}
              onToggleOption={onToggleInlineQuestionOption}
              onCustomInputChange={onChangeInlineQuestionCustomInput}
            />
          )}

          {composerDisabled ? (
            composerDisabledHint ? (
              <div
                role="note"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                  padding: '12px 16px',
                  fontSize: 12,
                  fontWeight: 500,
                  color: 'var(--fg-default)',
                  background:
                    'color-mix(in srgb, var(--accent) 6%, color-mix(in srgb, var(--bg-overlay) 80%, var(--bg-base)))',
                  borderTop: '1px solid color-mix(in srgb, var(--accent) 25%, transparent)',
                  flexShrink: 0,
                }}
              >
                <svg
                  aria-hidden="true"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ flexShrink: 0, color: 'var(--accent)' }}
                >
                  <circle cx="12" cy="12" r="10" />
                  <line x1="12" y1="8" x2="12" y2="12" />
                  <line x1="12" y1="16" x2="12.01" y2="16" />
                </svg>
                <span>{composerDisabledHint}</span>
              </div>
            ) : null
          ) : (
            <UnifiedComposer
              variant={composerVariant}
              sessionId={sessionId}
              currentUserEmail={currentUserEmail}
              gatewayUrl={gatewayUrl}
              token={token}
              streaming={streaming}
              stoppingStream={stoppingStream}
              canStopSession={canStopCurrentSessionStream}
              stopCapability={stopCapability}
              sessionBusyState={remoteSessionBusyState}
              editorMode={editorMode}
              providers={providers}
              activeProviderId={activeProviderId}
              activeModelId={activeModelId}
              activeProvider={activeProvider}
              activeModelOption={activeModelOption}
              activeModelCanConfigureThinking={activeModelCanConfigureThinking}
              activeModelTooltip={activeModelTooltip}
              dialogueMode={dialogueMode}
              manualAgentId={manualAgentId}
              // team 端不渲染审批方式控件（features.permissionMode=false），档位固定为每次询问。
              permissionMode="ask"
              fastEnabled={fastEnabled}
              webSearchEnabled={webSearchEnabled}
              thinkingEnabled={thinkingEnabled}
              reasoningEffort={reasoningEffort}
              imageReferenceArtifacts={imageReferenceArtifacts}
              selectedImageReferenceArtifactId={selectedImageEditReferenceArtifactId}
              latestGeneratedImageResult={latestGeneratedImageResult}
              artifactsWorkspaceHref={artifactsWorkspaceHref}
              imageGenerationMode={imageGenerationMode}
              hasConfiguredImageModel={hasConfiguredImageModel}
              imageGenerationBusy={imageGenerationBusy}
              imageGenerationDefaults={imageGenerationDefaults}
              imageModelLabel={imageModelLabel}
              imagePluginEnabled={imagePluginEnabled}
              toggleImageGenerationMode={toggleImageGenerationMode}
              updateImageGenerationDefaults={updateImageGenerationDefaults}
              composerWorkspaceCatalog={composerWorkspaceCatalog}
              searchMentionFiles={searchMentionFiles}
              composerCommandDescriptors={composerCommandDescriptors}
              agentOptions={agentOptions}
              effectiveAgentId={effectiveAgentId}
              defaultAgentLabel={defaultAgentLabel}
              input={input}
              setInput={setInput}
              textareaRef={textareaRef}
              features={composerFeatures}
              onSubmit={composerDisabled ? () => undefined : onComposerSubmit}
              onStop={onStopComposer}
              onModelSelect={onComposerModelSelect}
              onRefreshProviders={onRefreshProviders}
              providersRefreshing={providersRefreshing}
              onFastModeToggle={onFastModeToggle}
              onContextWindowOverrideChange={onContextWindowOverrideChange}
              onToggleWebSearch={onToggleWebSearch}
              onThinkingEnabledChange={onThinkingEnabledChange}
              onReasoningEffortChange={onReasoningEffortChange}
              onManualAgentChange={onManualAgentChange}
              onClearManualAgentId={onClearManualAgentId}
              onEditPreviousUserMessage={onEditPreviousUserMessage}
              onContinueEditingImage={onContinueEditingImage}
              onNavigateToArtifacts={onNavigateToArtifacts}
              onSelectImageReferenceArtifactId={onSelectImageReferenceArtifactId}
              markSessionMetadataDirty={markSessionMetadataDirty}
              contextUsedTokens={contextUsedTokens}
              contextMaxTokens={contextMaxTokens}
              contextIsEstimated={contextIsEstimated}
              statsData={statsData}
              placeholder={composerPlaceholder}
              composerRightSlot={composerRightSlot}
              composerFooterSlot={
                // 必须保留「无接收身份且无右侧附加内容 → undefined」这一分支：ChatComposer 用
                // `{composerFooterSlot && <div className="chat-composer__footer-slot">}` 判断，
                // 而 JSX 元素恒为真值。直接无条件传 <TeamComposerRecipientBar /> 会让
                // 组件内部返回 null 时外层 wrapper 仍被渲染，凭空多出
                // `padding-bottom: var(--spacing-2)` 的死空白。
                composerRecipient || composerFooterRightSlot ? (
                  <>
                    {composerRecipient ? (
                      <div style={COMPOSER_FOOTER_LEFT_STYLE}>
                        <TeamComposerRecipientBar
                          recipient={composerRecipient}
                          sessionId={sessionId}
                        />
                      </div>
                    ) : null}
                    {composerFooterRightSlot ? (
                      <div style={COMPOSER_FOOTER_RIGHT_STYLE}>{composerFooterRightSlot}</div>
                    ) : null}
                  </>
                ) : undefined
              }
            />
          )}
        </div>
      </div>
    </>
  );
}

// ─── 子类型再导出（方便消费方）────────────────────────────────────────────

export type { ChatRenderEntry, ChatRenderGroup };
export type { UnifiedComposerSubmitPayload };
