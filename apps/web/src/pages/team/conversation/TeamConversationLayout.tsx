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
import { getRoleLayerIdentity } from '../runtime/data/role-layer-identity.js';
import { readRoleInstanceDisplayName } from './team-conversation-view-helpers.js';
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
import type {
  UnifiedComposerFeatures,
  UnifiedComposerSubmitPayload,
} from '../../../components/chat/composer/UnifiedComposer.js';
import type { MentionFileSearchFn } from '../../../components/chat/composer/use-mention-file-search.js';
import { WelcomeScreen } from '../../../components/chat/session/ChatPageSections.js';
import type { DialogueMode } from '../../chat-page/mode/dialogue-mode.js';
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
import HistoryEditInlineEditor from '../../chat-page/conversation/views/history-edit-dialog.js';
import RetryModeDialog from '../../chat-page/conversation/views/retry-mode-dialog.js';
import { ChatScrollBottomButton } from '../../../components/conversation-runtime/views/scroll-bottom-button.js';
import { ChatStreamErrorBarV2 as ChatStreamErrorBar } from '../../../components/conversation-runtime/views/stream-error-bar-v2.js';
// ChatTodoFloatingPanel 现在由 ChatTopBar 内部挂载（顶部右侧），本组件不再渲染浮层；
// 仅保留与 todo 相关的最小 props（sessionTodos / rightOpen），用于消息列展示。
import { SessionRunStateBar } from '../../../components/conversation-runtime/views/session-run-state-bar.js';
import type { SessionTodoItem } from '../../../components/conversation-runtime/session/session-runtime.js';
import type {
  ChatMessage,
  ReasoningEffort,
} from '../../../components/conversation-runtime/messages/support.js';

// ─── Props 类型定义 ────────────────────────────────────────────────────────

/** session 来源标识。仅用于埋点 / 调试，不参与业务分支。 */
export type SessionConversationSource = 'chat' | 'team';

/** chat-only composer 能力开关。team 只关闭 chat 专属能力，保留共享模型能力。 */
export interface ConversationComposerExtras {
  imageGeneration?: boolean;
  skillRecommendation?: boolean;
  multiSelect?: boolean;
  bookmarks?: boolean;
  promptTemplate?: boolean;
  commandPalette?: boolean;
  dialogueModeToggle?: boolean;
  permissionMode?: boolean;
  agentSwitch?: boolean;
  voice?: boolean;
}

/** 历史编辑提示。chat 用 truncate 重发，team 暂不支持（Phase 2a 只读模式）。 */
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
  afterMessages?: ReactNode;
  /**
   * 渲染在内容列**内部**（消息流之内，紧跟最后一条消息之后、随滚动一起流动）的
   * 额外内容。与 `afterMessages`（渲染在滚动区**外**、固定悬浮在 composer 之上）
   * 的关键区别：inline 内容跟随对话流，不会在消息很少时与对话脱节悬浮在底部。
   * team 用它渲染「角色 typing 指示 + 推送条」，让"团队正在处理 / 团队反馈"
   * 紧贴在最后一条消息下方，而不是孤零零地飘在输入框上方。
   */
  afterMessagesInline?: ReactNode;
  /**
   * 是否把对话整体贴底对齐（消息很少时）。开启后内容列顶部插入一个弹性 spacer
   * 吃掉多余高度，让首条消息 + 尾随活动贴近 composer，消除"消息在最顶、中间一大
   * 片空白"的割裂感；消息撑满后 spacer 塌缩为 0，回到正常滚动。team 默认开启，
   * chat 走经典自顶向下布局不传此项。
   */
  anchorConversationToBottom?: boolean;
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
  /** 当前 session 的接收身份；与多层历史面板的选中层无关。 */
  composerRecipient?: {
    roleLayer: string | null;
    displayName?: string | null;
    sessionMetadata: Record<string, unknown> | null;
    receptionSessionId?: string | null;
    onOpenSession?: (sessionId: string) => void;
  };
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

/**
 * Bottom-anchor spacer：内容列顶部的弹性占位。消息很少时它撑开吃掉多余高度，
 * 把对话 + 尾随活动（typing / 推送条）整体推到底部贴近 composer；消息撑满后
 * 它自然塌缩为 0，回到正常自顶向下滚动。仅 team 在「贴底」模式下渲染。
 */
const BOTTOM_ANCHOR_SPACER_STYLE: CSSProperties = {
  flex: '1 1 auto',
  minHeight: 0,
};

const LOAD_EARLIER_BTN_STYLE: CSSProperties = {
  alignSelf: 'center',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  minHeight: 32,
  padding: '0 14px',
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

// ─── 默认 features 计算（基于 composerExtras 推导）─────────────────────────

function buildComposerFeatures(
  extras: ConversationComposerExtras | undefined,
): UnifiedComposerFeatures {
  const ex = extras ?? {};
  return {
    attachments: true, // 附件是基础能力，不通过 extras 控制
    voice: ex.voice ?? false,
    modelPicker: true,
    modelSettings: true,
    webSearch: false,
    permissionMode: false,
    imageGen: ex.imageGeneration ?? false,
    promptOptimize: true,
    slashCommands: true,
    mentions: true,
    agentSwitch: ex.agentSwitch ?? false,
    queuedMessages: true,
    // 「立刻发送」要求宿主能把网关插入的 user 消息渲染出来。team 虽然复用同一个
    // `useConversationStream.handleEvent`（因此会跑到 `user_message` 分支），但 team 的
    // snapshot / 分组渲染路径没有针对「运行中被插入一条 user 消息」做过验证，先只保留
    // 排队语义；接入时把这里改成 true 即可（无需改网关）。
    queuedMessageSteering: false,
  };
}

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
    afterMessages,
    afterMessagesInline,
    anchorConversationToBottom,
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
  } = props;

  const composerFeatures = buildComposerFeatures(composerExtras);
  const recipient = props.composerRecipient;
  const recipientRole = getRoleLayerIdentity(recipient?.roleLayer);
  const recipientLabel =
    recipient?.roleLayer === 'reception'
      ? '接待'
      : recipient?.displayName?.trim() ||
        readRoleInstanceDisplayName(recipient?.sessionMetadata ?? null) ||
        (recipientRole.label === '团队' ? '未指定' : recipientRole.label);
  const receptionSessionId = recipient?.receptionSessionId?.trim();
  const canReturnToReception = Boolean(
    recipient?.roleLayer &&
    recipient.roleLayer !== 'reception' &&
    receptionSessionId &&
    receptionSessionId !== sessionId &&
    recipient.onOpenSession,
  );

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
    // team 主对话区在 dual 模式下是窄面板（~55%），内容列直接铺满容器，
    // 不再用 maxWidth + margin auto 居中（那样会在窄面板内产生不均匀边距）。
    // 仅 editorMode（分屏编辑）保留较窄居中以给编辑器让位。
    maxWidth: editorMode ? 680 : '100%',
    margin: editorMode ? '0 auto' : 0,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: compact ? '1rem' : '1.5rem',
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
              {/* 贴底锚点：仅在「有对话内容 + 非骨架 + 非欢迎页」时插入弹性
                  spacer，消息少时把对话推到底部贴近 composer，消除顶部消息与
                  底部 composer 之间的大段空白。 */}
              {anchorConversationToBottom &&
              !showSessionSwitchSkeleton &&
              !(showWelcome && welcomeScreen) &&
              (messages.length > 0 || visibleStreaming || remoteSessionBusyState) ? (
                <div data-testid="team-bottom-anchor-spacer" style={BOTTOM_ANCHOR_SPACER_STYLE} />
              ) : null}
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
              padding: '10px 16px',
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
          onContextWindowOverrideChange={onContextWindowOverrideChange}
          onToggleWebSearch={onToggleWebSearch}
          onThinkingEnabledChange={onThinkingEnabledChange}
          onReasoningEffortChange={onReasoningEffortChange}
          onManualAgentChange={onManualAgentChange}
          onClearManualAgentId={onClearManualAgentId}
          onContinueEditingImage={onContinueEditingImage}
          onNavigateToArtifacts={onNavigateToArtifacts}
          onSelectImageReferenceArtifactId={onSelectImageReferenceArtifactId}
          markSessionMetadataDirty={markSessionMetadataDirty}
          contextUsedTokens={contextUsedTokens}
          contextMaxTokens={contextMaxTokens}
          contextIsEstimated={contextIsEstimated}
          placeholder={composerPlaceholder}
          composerRightSlot={composerRightSlot}
          composerFooterSlot={
            recipient ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  width: '100%',
                  minWidth: 0,
                  fontSize: 12,
                  color: 'var(--fg-muted)',
                }}
              >
                <span
                  title={`发送给：${recipientLabel}`}
                  style={{
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {`发送给：${recipientLabel}`}
                </span>
                {canReturnToReception ? (
                  <button
                    type="button"
                    className="team-v2-control team-v2-control--surface"
                    style={{ flexShrink: 0, fontSize: 12 }}
                    onClick={() => {
                      if (receptionSessionId) recipient.onOpenSession?.(receptionSessionId);
                    }}
                  >
                    回到接待
                  </button>
                ) : null}
              </div>
            ) : undefined
          }
        />
      )}
    </>
  );
}

// ─── 子类型再导出（方便消费方）────────────────────────────────────────────

export type { ChatRenderEntry, ChatRenderGroup };
export type { UnifiedComposerSubmitPayload };
