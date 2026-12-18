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
 *    chat-only 能力的显隐；team 默认全关。
 * 3. **composer disable**：通过 composerDisabled 让 team Phase 2a 期间
 *    composer 默认 disabled。
 * 4. **session 来源标识**：sessionSource 标识来自 chat 还是 team，仅用于
 *    可观测性 / 埋点；不参与业务分支（team 接入应由父级控制 props）。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { SubagentLoadMore } from '../../../components/chat/subagent-progress.js';
import { ShellLoadMore } from '../../../components/chat/shell-progress.js';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import type {
  CommandDescriptor,
  InputImageContent,
  UpstreamStreamSummary,
} from '@openAwork/shared';
import type {
  ImageGenerationPartialImage,
  PendingPermissionRequest,
  PendingQuestionRequest,
  SessionRunQueueState,
  SessionTurnSummaryRecord,
} from '@openAwork/web-client';
import type { ModelReasoningOption } from '@openAwork/shared-ui';
import { useDisplayPreferencesStore } from '../../../stores/settings/display-preferences.js';
import {
  CHAT_COLUMN_WIDTH_MAX_PX,
  CHAT_COLUMN_WIDTH_MIN_PX,
  DEFAULT_CHAT_COLUMN_WIDTH,
} from '../../../stores/settings/display-preferences.js';
import {
  ResizeHandle,
  type ResizeHandleCommitReason,
} from '../../../components/layout/shared/resize-handle.js';
import { setElementMaxWidth, setElementRightOffset } from '../../../utils/dom/style-write.js';
import './ChatConversationView.css';
import { ChatMessageGroupList } from '../../../components/chat/message/chat-message-group-list.js';
import type {
  ChatRenderEntry,
  ChatRenderGroup,
} from '../../../components/chat/message/chat-message-group-list.js';
import { ChatSearchOverlay } from '../../../components/chat/search/chat-search-overlay.js';
import type { useChatSearch } from '../../../components/chat/search/chat-search-overlay.js';
import { ChatSessionSkeleton } from '../../../components/chat/session/chat-session-skeleton.js';
import { ChatSnapshotSyncBar } from '../../../components/chat/session/chat-snapshot-sync-bar.js';
import { SessionRunQueueBar } from '../../../components/chat/session/session-run-queue-bar.js';
import { InlineQuestionPanel } from '../../../components/chat/misc/InlineQuestionPanel.js';
import { UnifiedComposer } from '../../../components/chat/composer/UnifiedComposer.js';
import type {
  UnifiedComposerActivity,
  UnifiedComposerFeatures,
  UnifiedComposerSubmitPayload,
} from '../../../components/chat/composer/UnifiedComposer.js';
import type { MentionFileSearchFn } from '../../../components/chat/composer/use-mention-file-search.js';
import type { QueuedComposerPreview } from './composer/queued-composer-state.js';
import { QueuedSendBubbles } from './composer/queued-send-bubbles.js';
import type { ComposerPermissionMode } from '../../../components/chat/composer/ComposerPermissionModeSelect.js';
import type { WorkspaceFileMentionItem } from '../../../components/conversation-runtime/messages/support.js';
import type { ComposerStatsData } from '../../../components/chat/composer/ComposerStatsBar.js';
import { WelcomeScreen } from '../../../components/chat/session/ChatPageSections.js';
import type { DialogueMode } from '../mode/dialogue-mode.js';
import type { ComposerWorkspaceCatalog } from '../../../hooks/chat/useComposerWorkspaceCatalog.js';
import type {
  ChatSettingsProvider,
  SavedChatImageDefaults,
} from '../../../utils/chat/chat-session-defaults.js';
import {
  CHAT_SCROLL_BOTTOM_PADDING,
  CHAT_SCROLL_BOTTOM_SPACER_HEIGHT,
} from './render/chat-page-utils.js';
import {
  resolveContentMaxWidth,
  resolveFixedContentMaxWidth,
  SPLIT_CONTENT_MAX_WIDTH_RATIO_PERCENT,
} from '../layout/conversation-layout-state.js';
import type { ChatImageGenerationReferenceArtifact } from '../../../components/chat/image/ChatImageGenerationControls.js';
import HistoryEditInlineEditor from './views/history-edit-dialog.js';
import RetryModeDialog from './views/retry-mode-dialog.js';
import { useSnapshotAwareAction } from '../../../components/chat/snapshot/useSnapshotAwareAction.js';
import { SnapshotRestoreConfirmDialog } from '../../../components/chat/snapshot/SnapshotRestoreConfirmDialog.js';
import { ChatScrollBottomButton } from '../../../components/conversation-runtime/views/scroll-bottom-button.js';
import {
  captureScrollAnchor,
  restoreScrollAnchor,
  type ScrollAnchorSnapshot,
} from '../../../components/conversation-runtime/scroll/scroll-anchor.js';
import { ChatPinnedQuestionLayer } from '../../../components/conversation-runtime/views/chat-pinned-question-layer.js';
import {
  PINNED_QUESTION_EMPTY_PREVIEW,
  resolvePinnedQuestionPreview,
} from '../../../components/conversation-runtime/views/pinned-question-preview.js';
import type { PinnedQuestionTurn } from '../../../components/conversation-runtime/views/use-pinned-question-turn.js';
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

/** chat-only composer 能力开关。team 应默认全关。 */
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

export interface HistoryEditPromptInput {
  text: string;
  messageId: string;
  inputParts?: InputImageContent[];
}

/** 重试提示。 */
export interface RetryPromptInput {
  text: string;
  sourceMessageId?: string;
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
export interface ChatConversationViewProps {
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
   * 会话内联记忆提议确认卡（chat 端注入）。
   *
   * 排在 `afterMessages` 与 `InlineQuestionPanel` 之间：它同属「等用户动作」的一类，
   * 按状态栈「越靠近 composer 越需要用户动作」的排序，位置就在待回答面板之前。
   * 传 `null` / 不传即不渲染（team 端未接入，天然保持缺省）。
   */
  pendingMemoryProposals?: ReactNode;

  // ─── composer 能力开关 + disable ────────────────────────────────────
  composerDisabled?: boolean;
  composerExtras?: ConversationComposerExtras;
  composerDisabledHint?: string;

  // ─── 消息列表 ───────────────────────────────────────────────────────
  messages: ChatMessage[];
  groupedMessageEntries: ChatRenderGroup[];
  /** 点击子代理通知行时打开对应子会话（未传入时通知不可点击）。 */
  onOpenSubagentChild?: (childSessionId: string) => void;
  visibleMessageCount: number;
  hiddenMessageCount: number;
  visibleStreaming: boolean;
  showSessionSwitchSkeleton: boolean;
  remoteSessionBusyState: 'running' | 'paused' | null;
  /**
   * composer 专用的占用态（缺省 = `remoteSessionBusyState`）。
   *
   * 只在「能不能发消息」这一件事上与展示态分歧：有待办交互但会话仍在真正运行时，
   * 展示态要报「等待审批」，而发送必须按 `running` 拦下（否则硬发会被网关拒成
   * SESSION_ALREADY_RUNNING，消息不落库）。
   */
  composerBusyState?: 'running' | 'paused' | null;
  /** 客户端是否正在重新接入（attach 重试待触发）；透传给 SessionRunStateBar。 */
  reconnecting?: boolean;
  /**
   * 会话状态疑似卡住时为 true（running 且无活跃流，或 paused 但已无待办交互），
   * SessionRunStateBar 会展示「重新同步」按钮，避免发送键被无限禁用 / 只能整页刷新。
   */
  staleRunningResync?: boolean;
  /** 「重新同步」点击回调（网关 stop-active 权威收敛 + 刷新本地快照）。 */
  onStaleRunningResync?: () => void;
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
  latestUpstreamSummary: UpstreamStreamSummary | null;
  onDismissStreamError: () => void;
  /**
   * Optional retry for the last failed stream turn. When provided the
   * stream-error bar shows a primary "重试" button.
   */
  onRetryStreamError?: () => void;
  /**
   * Optional "keep going" action for the failed stream. When provided the
   * stream-error bar shows a "继续对话" button that sends a fresh user turn
   * so the agent resumes the interrupted work (instead of replaying the
   * failed turn).
   */
  onContinueStreamError?: () => void;
  /**
   * Optional progress text while automatic reconnect / exponential
   * backoff is in flight (e.g. "自动重连中 · 约 1.5s 后重试…").
   */
  streamRetryProgress?: string | null;
  /**
   * agent 回合的执行槽位排队状态（`/status` 的 `runQueue`）。
   *
   * 可缺省：旧网关不返回该字段。`selfQueued` 为真时在 composer 上方状态栈展示
   * `SessionRunQueueBar`——排队期间 `activeStream` 为 null，没有任何其他信号能告诉
   * 用户「在等槽位而不是卡死」。
   */
  sessionRunQueue?: SessionRunQueueState | null;
  /** SessionRunStateBar 字段。 */
  checkpointCount: number;
  latestCompaction?: {
    trigger: 'manual' | 'automatic';
    phase?: 'started' | 'completed' | 'failed';
    compactedMessages?: number;
    representedMessages?: number;
    cause?: 'manual' | 'usage_overflow' | 'provider_overflow' | 'proactive_near_overflow';
  } | null;
  pendingQuestionsCount: number;
  stopCapability: 'none' | 'precise' | 'best_effort' | 'observe_only';
  onOpenRecovery: () => void;

  // ─── 滚动 ──────────────────────────────────────────────────────────
  scrollRegionRef: RefObject<HTMLDivElement | null>;
  /**
   * 一次性「滚动到指定历史消息」请求（nonce 变化即视为新请求）。历史跳转 /
   * 搜索扩窗后目标可能仍在虚拟视口的挂载窗口之外，虚拟视口据此先按目标组偏移
   * 粗滚动一次把目标挂载出来，调用方（jump list / search）再精确居中。
   */
  pendingMessageScroll?: { messageId: string; nonce: number } | null;
  /**
   * 「把这条消息弄进渲染窗口」的宿主入口（分页扩窗 / 载入更早历史）。
   *
   * 顶部固定提问条的跳转用它补齐被虚拟化卸载或被分页裁掉的提问；与搜索浮层、
   * 历史跳转列表共用同一实现，避免各自维护一套扩容逻辑。
   */
  ensureMessageVisible?: (messageId: string) => Promise<void> | void;
  /**
   * 轮次台账（`GET /sessions/:id/turns` 的结果）：固定提问条与历史提问跳转共用。
   *
   * 覆盖服务端**全部** user 消息（含尚未加载进客户端的更早轮次），`ordinal` 是真实
   * 轮次号。缺省 / 为空时固定条回退到本地 `messages` 派生（序号退化为窗口内序号）。
   */
  turnIndexTurns?: readonly SessionTurnSummaryRecord[];
  /** 台账里还有更早的轮次未加载。 */
  turnIndexHasOlder?: boolean;
  /** 向更早翻一页。 */
  onLoadOlderTurns?: () => void;
  contentColumnRef: RefObject<HTMLDivElement | null>;
  bottomRef: RefObject<HTMLDivElement | null>;
  onScroll: (event: React.UIEvent<HTMLDivElement>) => void;
  showScrollToBottom: boolean;
  hasPendingFollowContent: boolean;
  /**
   * 会话切换命中视图缓存后、「最新快照尚未返回」的窗口。
   *
   * 此时缓存消息已上屏（不是加载中），内容可能已过期；叠一条轻量提示条明示
   * 「正在获取最新内容」。缺省 false（无缓存 / 首次打开走骨架屏，不需要它）。
   */
  snapshotSyncPending?: boolean;
  /**
   * 快照并入后未被看到的新消息条数。
   *
   * `> 0` 时底部入口改文案为「N 条新消息」，把「你离开期间新增的内容」显式
   * 标出来，而不是让内容默默长在视口下方。缺省 0。
   */
  pendingSnapshotNewMessageCount?: number;
  onScrollToBottom: (behavior: 'smooth' | 'auto', target: 'latest-edge' | 'center') => void;
  /** 编辑器分屏打开时调整 padding。 */
  editorMode: boolean;
  /** 紧凑模式（team 嵌入时用）：减少顶部/侧边 padding，充分利用空间。 */
  compact?: boolean;
  /**
   * 内容列宽度语义:`'fluid'` 铺满容器;`'centered'`(或缺省)按容器占比居中。
   */
  contentMaxWidth?: 'fluid' | 'centered';
  centerContent?: boolean;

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
  onCreateBranchFromHistoryEdit: (text: string, inputParts?: InputImageContent[]) => void;

  retryPrompt: RetryPromptInput | null;
  onCloseRetry: () => void;
  onRetryCurrent: () => void;
  onRetryBranch: () => void;
  /** 文件变更面板入口（回退对话框 / 回退成功 toast 共用）。 */
  onOpenFileChangesPanel?: () => void;

  // ─── search overlay ────────────────────────────────────────────────
  chatSearch: ReturnType<typeof useChatSearch>;

  // ─── composer ──────────────────────────────────────────────────────
  composerVariant: 'home' | 'session';
  providers: ChatSettingsProvider[];
  activeProvider?: { name?: string; type?: string; openaiFastMode?: boolean } | null;
  activeModelOption?: {
    id?: string;
    label?: string;
    supportsThinking?: boolean;
    supportsTools?: boolean;
    supportsVision?: boolean;
    contextWindow?: number;
    contextWindowOverride?: number;
    reasoningOptions?: readonly ModelReasoningOption[];
  } | null;
  activeModelCanConfigureThinking?: boolean;
  activeModelTooltip?: string;
  canStopCurrentSessionStream: boolean;
  dialogueMode: DialogueMode;
  manualAgentId: string;
  /** 输入框内审批方式档位（ask / auto-edit / yolo）。 */
  permissionMode: ComposerPermissionMode;
  /** 输入框内审批方式档位切换；不提供时不渲染该控件。 */
  onPermissionModeChange?: (next: ComposerPermissionMode) => void;
  fastEnabled?: boolean;
  webSearchEnabled: boolean;
  webSearchAvailable?: boolean;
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
  /** 流式生图的中间稿预览；非流式端点 / 未接入方不传。 */
  imageGenerationPreview?: ImageGenerationPartialImage | null;
  imageGenerationDefaults?: SavedChatImageDefaults;
  imageModelLabel?: string;
  imagePluginEnabled?: boolean;
  toggleImageGenerationMode?: () => void;
  updateImageGenerationDefaults?: (defaults: Partial<SavedChatImageDefaults>) => void;
  composerWorkspaceCatalog?: ComposerWorkspaceCatalog;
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
  onFastModeToggle?: (enabled: boolean) => Promise<void>;
  onContextWindowOverrideChange?: (value: number | undefined) => Promise<void>;
  onToggleWebSearch: () => void;
  onThinkingEnabledChange: (enabled: boolean) => void;
  onReasoningEffortChange: (effort: ReasoningEffort) => void;
  onManualAgentChange: (agentId: string) => void;
  onClearManualAgentId: () => void;
  onEditPreviousUserMessage?: () => void;
  onContinueEditingImage?: () => void;
  onNavigateToArtifacts?: () => void;
  onSelectImageReferenceArtifactId?: (id: string | null) => void;
  onCompanionActivityChange?: (activity: UnifiedComposerActivity) => void;
  markSessionMetadataDirty?: () => void;
  /** Context window usage to render inline next to the send button. */
  /** 会话统计数据，渲染在输入框下方 */
  statsData?: ComposerStatsData | null;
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
  /**
   * 输入框外壳上方（外层、左对齐）插槽。ChatPage 用它挂载「选择工作空间」下拉，
   * 转发到 UnifiedComposer.composerFooterSlot；team 会话不传即不渲染。
   */
  composerFooterSlot?: ReactNode;
  /** 已索引的工作区文件，供 @ 菜单引用。不传时 @ 菜单会一直显示空状态。 */
  workspaceFileItems?: WorkspaceFileMentionItem[];
  searchMentionFiles?: MentionFileSearchFn;
}

// ─── 内部样式常量（提到顶层避免每次渲染创建新对象）────────────────────────

const SPLIT_INNER_STYLE: CSSProperties = {
  display: 'flex',
  flex: 1,
  minHeight: 0,
  overflow: 'hidden',
  position: 'relative',
};

const CONVERSATION_STREAM_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  width: '100%',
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
  webSearchAvailable: boolean,
): UnifiedComposerFeatures {
  const ex = extras ?? {};
  return {
    attachments: true, // 附件是基础能力，不通过 extras 控制
    voice: ex.voice ?? false,
    modelPicker: true,
    modelSettings: true,
    webSearch: webSearchAvailable,
    imageGen: ex.imageGeneration ?? false,
    promptOptimize: true,
    slashCommands: true,
    mentions: true,
    agentSwitch: ex.agentSwitch ?? false,
    queuedMessages: true,
    queuedMessageSteering: true,
    permissionMode: ex.permissionMode ?? false,
  };
}

// ─── 主组件 ────────────────────────────────────────────────────────────────

/** 稳定的空数组：无待发队列时复用同一引用，避免把下游的 memo 全部打穿。 */
const EMPTY_QUEUED_PREVIEWS: QueuedComposerPreview[] = [];

/**
 * 视口内最靠上的消息元素，用作宽度变化前后的滚动锚点。
 *
 * 直接查 `[data-message-id]` 而不是消息组：一条组里可能有多条消息，锚点越细恢复
 * 越准。`MergedToolAnchor` 那种零高度锚点也带该属性，但 `captureScrollAnchor`
 * 对 `height === 0` 的元素本来就不取几何（`anchorTop` 保持 null），不会误用。
 *
 * 用逐项比对而不是 `querySelector('[...="id"]')`：消息 id 来自服务端，不确定
 * 是否含需转义字符，拼选择器一旦命中特殊字符会直接抛错（而这里在 layout 阶段）。
 */
function resolveVisibleMessageAnchor(region: HTMLDivElement): Element | null {
  const regionTop = region.getBoundingClientRect().top;
  for (const element of region.querySelectorAll('[data-message-id]')) {
    if (element.getBoundingClientRect().bottom > regionTop) return element;
  }
  return null;
}

export function ChatConversationView(props: ChatConversationViewProps): React.ReactElement {
  const {
    sessionId,
    currentUserEmail,
    currentUserDisplayName,
    gatewayUrl,
    token,

    topBar,
    beforeMessages,
    afterMessages,
    pendingMemoryProposals,

    composerDisabled,
    composerExtras,
    composerDisabledHint,

    messages,
    groupedMessageEntries,
    onOpenSubagentChild,
    visibleMessageCount: _visibleMessageCount,
    hiddenMessageCount,
    visibleStreaming,
    showSessionSwitchSkeleton,
    remoteSessionBusyState,
    composerBusyState,
    reconnecting,
    staleRunningResync,
    onStaleRunningResync,
    pendingPermissions,
    resolveInlinePermissionActions,
    providerCatalog,
    activeProviderId,
    activeModelId,
    activeModelLabel,
    onLoadEarlier,
    welcomeScreen,
    emptyContent,

    streaming,
    stoppingStream,
    streamError,
    latestUpstreamSummary,
    onDismissStreamError,
    onRetryStreamError,
    onContinueStreamError,
    streamRetryProgress,
    sessionRunQueue,
    checkpointCount,
    latestCompaction,
    pendingQuestionsCount,
    stopCapability,
    onOpenRecovery,

    scrollRegionRef,
    pendingMessageScroll,
    ensureMessageVisible,
    turnIndexTurns,
    turnIndexHasOlder,
    onLoadOlderTurns,
    contentColumnRef,
    bottomRef,
    onScroll,
    showScrollToBottom,
    hasPendingFollowContent,
    snapshotSyncPending = false,
    pendingSnapshotNewMessageCount = 0,
    onScrollToBottom,
    editorMode,
    compact,
    contentMaxWidth,
    centerContent,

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
    onOpenFileChangesPanel,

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
    permissionMode,
    onPermissionModeChange,
    fastEnabled,
    webSearchEnabled,
    webSearchAvailable = true,
    thinkingEnabled,
    reasoningEffort,
    imageReferenceArtifacts,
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
    workspaceFileItems,
    searchMentionFiles,
    onComposerSubmit,
    onStopComposer,
    onComposerModelSelect,
    onRefreshProviders,
    providersRefreshing,
    onFastModeToggle,
    onContextWindowOverrideChange,
    onToggleWebSearch,
    onThinkingEnabledChange,
    onReasoningEffortChange,
    onManualAgentChange,
    onClearManualAgentId,
    onEditPreviousUserMessage,
    onContinueEditingImage,
    onNavigateToArtifacts,
    onSelectImageReferenceArtifactId,
    onCompanionActivityChange,
    markSessionMetadataDirty,
    statsData,
    composerPlaceholder,
    composerRightSlot,
    composerFooterSlot,
  } = props;

  const composerFeatures = buildComposerFeatures(composerExtras, webSearchAvailable);

  /**
   * 错误条上「继续对话」的忙态。
   *
   * 判据与 composer 发送键同源（`composerBusyState ?? remoteSessionBusyState`）：
   * `runSendMessage` 在 `streaming` / 会话 `running` / 图片生成中会**静默返回 false**，
   * 不置灰的话用户点下去就是「点了没作用」。
   */
  const streamErrorContinueDisabled =
    streaming ||
    (composerBusyState ?? remoteSessionBusyState) === 'running' ||
    Boolean(imageGenerationBusy);

  const snapshotAwareAction = useSnapshotAwareAction({
    sessionId,
    gatewayUrl,
    messages,
    ...(onOpenFileChangesPanel ? { onOpenFileChangesPanel } : {}),
  });

  const messageLayout = useDisplayPreferencesStore((s) => s.messageLayout);
  // 「可读宽度上限」（设置 → 显示 → 消息布局 → 可读宽度）。
  // 语义是**上限**而不是固定宽度：容器比它窄时内容列跟随容器，比它宽时居中留白，
  // 因此 `auto` 与「手动」不互斥——默认 `auto` 下渲染结果与改动前逐字一致。
  const chatColumnWidth = useDisplayPreferencesStore((s) => s.chatColumnWidth);
  const setChatColumnWidth = useDisplayPreferencesStore((s) => s.setChatColumnWidth);
  // 吸顶提问条的用户开关（设置 → 显示 → 消息展示）。缺省开启。
  const showPinnedQuestion = useDisplayPreferencesStore((s) => s.showPinnedQuestion);

  // 宽度相关输入一旦变化，虚拟列表的离屏块高度缓存就整体过期——块高签名**不含宽度**
  // （见 `chat-message-group-list.tsx` 的 `getGroupLayoutSignature`），离屏块没有 DOM
  // 节点、ResizeObserver 看不到，只能由宿主显式告知。
  //
  // 用字符串 key 而不是直接监听宽度值：只有真正影响宽度的输入才该触发全表重算，
  // 时间戳显隐之类的无关偏好变化不该顺带清一遍布局。
  const contentWidthKey = [
    chatColumnWidth.mode,
    chatColumnWidth.px,
    messageLayout,
    contentMaxWidth ?? 'auto',
    compact === true ? 'compact' : 'full',
  ].join('|');
  const [layoutEpoch, setLayoutEpoch] = useState(0);
  const previousWidthKeyRef = useRef(contentWidthKey);
  useEffect(() => {
    if (previousWidthKeyRef.current === contentWidthKey) return;
    previousWidthKeyRef.current = contentWidthKey;
    setLayoutEpoch((value) => value + 1);
  }, [contentWidthKey]);

  /**
   * 宽度变化时的滚动锚点。
   *
   * 宽度一变，整条时间线的高度就变了（换行重排），而 `overflowAnchor: 'none'`
   * 明确关掉了浏览器的滚动锚定——于是「用户正在读的那一行」会随内容上移或下移，
   * `scrollTop` 却纹丝不动。`useScrollManager` 只在「已贴底」时补位，翻历史的
   * 场景它按设计让位，不会补偿。
   *
   * 复用 prepend-load 的同一套锚点：`anchorBaselineRef` 保存的是**上一次**宽度下
   * 捕获的几何（视口顶部那条消息 + 它的绝对偏移），本次变化后按它落位。
   * 用 `useLayoutEffect` 而不是 `useEffect`：要在浏览器绘制前把位置摆好，
   * 否则用户会先看到一帧错位再跳回来。
   */
  const anchorBaselineRef = useRef<{
    snapshot: ScrollAnchorSnapshot;
    messageId: string | null;
  } | null>(null);
  const cancelAnchorRestoreRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const region = scrollRegionRef.current;
    if (!region) return;

    const baseline = anchorBaselineRef.current;

    // 贴底判据必须用**变化前**的几何：本 effect 运行时 DOM 已是新宽度，
    // `region.scrollHeight` 已经变了。若用新几何判断「是否贴底」，贴底用户在内容
    // 变矮后会被算成「离底部很远」→ 又走锚点恢复 → 正是这条要避免的。
    const wasAtBottom =
      baseline !== null &&
      baseline.snapshot.scrollHeight - baseline.snapshot.scrollTop - region.clientHeight <= 4;

    if (baseline !== null && !wasAtBottom && baseline.messageId !== null) {
      const resolveAnchor = (): Element | null => {
        const targetId = baseline.messageId;
        for (const element of region.querySelectorAll('[data-message-id]')) {
          if (element.getAttribute('data-message-id') === targetId) return element;
        }
        return null;
      };

      // 锚点不在当前挂载窗口（会话已切换 / 该消息被分页裁掉）时**不做任何事**：
      // 此时交给 `restoreScrollAnchor` 的「距底部距离不变」回退会把视口推到
      // 一个毫无关系的位，而那些场景自有其他机制（会话切换恢复 / 分页扩窗）负责。
      if (resolveAnchor() !== null) {
        cancelAnchorRestoreRef.current?.();
        cancelAnchorRestoreRef.current = restoreScrollAnchor(
          region,
          baseline.snapshot,
          resolveAnchor,
        );
      }
    }

    // 记录「本帧宽度下」的基线，供下一次变化使用。
    const topAnchor = resolveVisibleMessageAnchor(region);
    anchorBaselineRef.current = {
      snapshot: captureScrollAnchor(region, topAnchor),
      messageId: topAnchor?.getAttribute('data-message-id') ?? null,
    };
  }, [contentWidthKey, scrollRegionRef]);

  // 卸载时清掉悬挂的双层 rAF（否则它会在已卸载的节点上写 scrollTop）。
  useEffect(
    () => () => {
      cancelAnchorRestoreRef.current?.();
      cancelAnchorRestoreRef.current = null;
    },
    [],
  );

  // 「骨架 → 真实内容」的交接淡入：只在骨架真实出现过的那次切换上播一次
  // （下降沿）；缓存命中的瞬时渲染不播——那是本页面的快速路径，不该被
  // 动画拖慢。动画只做 opacity、零位移，不干扰切换后的滚动恢复。
  //
  // 不需要监听动画结束来清理类：CSS animation 只在类从无到有时启动，常驻
  // 不会重播；「骨架再次出现」的上升沿会复位状态，保证下一次下降沿必定重播。
  const [handoffFadeActive, setHandoffFadeActive] = useState(false);
  const prevSkeletonRef = useRef(showSessionSwitchSkeleton);
  useEffect(() => {
    const wasSkeleton = prevSkeletonRef.current;
    prevSkeletonRef.current = showSessionSwitchSkeleton;
    if (!wasSkeleton && showSessionSwitchSkeleton) {
      // 新一次骨架出现：复位，保证下一次「骨架 → 内容」必定重播
      setHandoffFadeActive(false);
    } else if (wasSkeleton && !showSessionSwitchSkeleton) {
      setHandoffFadeActive(true);
    }
  }, [showSessionSwitchSkeleton]);

  // 待发队列由 composer 上报（它才是队列状态的持有者，见 `UnifiedComposer` 的
  // `onQueuedMessagesChange`）。本组件只负责把它渲染到消息流末尾。
  const [queuedSendState, setQueuedSendState] = useState<{
    sessionId: string | null;
    items: QueuedComposerPreview[];
  }>({ sessionId: null, items: EMPTY_QUEUED_PREVIEWS });
  const handleQueuedMessagesChange = useCallback(
    (items: QueuedComposerPreview[]) => {
      // 引用相等即视为无变化：本回调挂在 `useEffect` 依赖上，若每次都写入新对象，
      // 会「上报 → 重渲染 → 再上报」自激。
      setQueuedSendState((previous) =>
        previous.sessionId === sessionId && previous.items === items
          ? previous
          : { sessionId, items },
      );
    },
    [sessionId],
  );
  // 会话切换后、新会话的 composer 完成首次上报之前，旧会话的队列不得继续挂在新会话
  // 的消息流末尾——那会让用户以为消息排到了别人的会话里。
  const visibleQueuedSendPreviews =
    queuedSendState.sessionId === sessionId ? queuedSendState.items : EMPTY_QUEUED_PREVIEWS;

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
                onResendCurrent={(text, editedInputParts) => {
                  snapshotAwareAction.checkAndExecute({
                    action: 'edit',
                    sourceMessageId: historyEditPrompt.messageId,
                    onProceed: () => onResendHistoryEdit(text, editedInputParts),
                  });
                }}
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
    snapshotAwareAction,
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
  // 内容列宽度 = 用户设定的「可读宽度上限」× 布局模式（见 resolveContentMaxWidth）。
  // - `auto`：沿用容器占比 + 420px 下限（72% / split 96%），即改动前的行为；
  // - `fixed`：用用户设定的 px 作为 cap，并保留 420px 下限与 `min(100%, …)` 防溢出。
  //
  // **「铺满容器」的判据必须与手柄可见性共用同一个**（`isContentWidthFluid`）：
  // 只要铺满，就没有「右边缘」可拖，也就不能把用户上限套上去。两边判据一旦分叉，
  // 就会出现「手柄能拖、但 React 侧恒为 100%」——命令式写入的 `max-width` 再也
  // 不会被 React 纠正（字符串没变，`setValueForStyles` 会跳过）。
  //
  // `compact` 不是「嵌入窄面板」而是 fusion 外壳的紧凑间距（padding / gap），因此
  // 它**不**单独触发铺满；`contentMaxWidth === undefined && compact` 分支只是给
  // 「未接布局状态的调用方」的防御性兼容（chat 链路恒传 `contentMaxWidth`）。
  const isContentWidthFluid =
    contentMaxWidth === 'fluid' || (contentMaxWidth === undefined && compact === true);

  const effectiveContentMaxWidth: CSSProperties['maxWidth'] = isContentWidthFluid
    ? '100%'
    : resolveContentMaxWidth(
        chatColumnWidth,
        messageLayout === 'split' ? SPLIT_CONTENT_MAX_WIDTH_RATIO_PERCENT : undefined,
      );

  const shouldCenterContent = centerContent ?? !compact;
  const scrollRegionClassName = showWelcome
    ? 'chat-conversation-view__scroll chat-conversation-view__scroll--welcome'
    : 'chat-conversation-view__scroll';

  const contentColumnStyle: CSSProperties = {
    width: '100%',
    maxWidth: effectiveContentMaxWidth,
    margin: shouldCenterContent ? '0 auto' : 0,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'stretch',
    // 消息组之间的间距。注意这只是**一半**：组间的视觉留白 =
    // 这个 gap + 相邻两行各自的 `padding: 6px 0`（`chat-message.css`），
    // 所以 0.5rem 对应实际约 20px，而不是 8px。
    //
    // 虚拟列表（≥32 组）走 `position: absolute` 定位，flex gap 对它完全失效，
    // 由 `chat-message-group-list.tsx` 的 `GROUP_GAP_PX` 补同样的值 —— 改这里
    // 必须同步那一处，否则短会话变紧、长会话不变。
    gap: compact ? '0.375rem' : '0.5rem',
    minHeight: '100%',
    // `minHeight: 100%` 会关闭 flex 项的内容自动最小高度，而默认 `flex-shrink: 1`
    // 会把内容列的**盒子**压回滚动区高度（内容溢出但盒子不变）。`useScrollManager`
    // 的自动跟随依赖「内容列 ResizeObserver 在内容增长时回调」——盒子被钉住后这条
    // 主路径完全失效：流式期间只有正文增量（buffer 变化）能触发跟随，推理段增长、
    // 工具卡输出、定稿时的 Markdown / meta 渲染都追不上，收尾时视口会停在最新回复
    // 上方。`flexShrink: 0` 让盒子等于内容高度（空态仍由 minHeight 撑满），恢复
    // 观测路径。
    flexShrink: 0,
  };

  // ── 列宽拖拽手柄 ─────────────────────────────────────────────
  //
  // 手柄要贴在**内容列右边缘**，而内容列是居中的、宽度是 `max(72%, 420px)` 这类
  // 表达式——`calc()` 无法从它推导出右边缘坐标。所以这里走「测一次、写一次」：
  // ResizeObserver 观测内容列与滚动区，把差值命令式写到手柄容器的 `right` 上。
  //
  // 拖拽中的宽度**不经过 React**：`onWidthChange` 直接写内容列的 `max-width`。
  // 否则每帧一次 store 写入会连带 persist 落盘、远端 500ms 防抖反复重置，以及
  // 整棵消息树 re-render。松手（`onWidthCommit`）才落库。
  const columnResizeHandleRef = useRef<HTMLDivElement>(null);
  const isColumnResizingRef = useRef(false);
  // 手柄 `width` prop 的起始值必须是**当前实际渲染宽度**，否则 auto 模式下按下
  // 手柄的第一帧会从记忆值（默认 900）跳一下。
  const [renderedColumnWidth, setRenderedColumnWidth] = useState(0);

  // 铺满容器时「内容列右边缘」没有意义——它等于容器右缘，拖拽只会把列压窄或
  // 溢出。判据与 `effectiveContentMaxWidth` 共用 `isContentWidthFluid`。
  //
  // **不要**把 `compact` 单独排除在这里：`compact` 在 fusion（默认工作台布局，
  // `uiState.ts` 的 `workbenchLayoutMode: 'fusion'`）下恒为 true，但 fusion 的内容
  // 列仍是居中的（`contentMaxWidth='centered'`），右边缘明确存在。早期版本排除了
  // compact，导致**默认布局下根本没有手柄**（三个入口只剩两个）。
  const canResizeColumn = !isContentWidthFluid && !chatSearch.isOpen;

  const clampColumnWidth = useCallback(
    (px: number) =>
      Math.min(CHAT_COLUMN_WIDTH_MAX_PX, Math.max(CHAT_COLUMN_WIDTH_MIN_PX, Math.round(px))),
    [],
  );

  const handleColumnWidthChange = useCallback(
    (px: number) => {
      isColumnResizingRef.current = true;
      const element = contentColumnRef.current;
      if (!element) return;
      // 写入走模块级收敛函数：直接在回调里写 `el.style.*` 会被 React Compiler
      // 判成「Updating a value used previously in JSX」，让本组件退出优化。
      setElementMaxWidth(element, resolveFixedContentMaxWidth(clampColumnWidth(px)));
    },
    [clampColumnWidth, contentColumnRef],
  );

  const handleColumnWidthCommit = useCallback(
    (px: number, reason: ResizeHandleCommitReason) => {
      isColumnResizingRef.current = false;
      const next = clampColumnWidth(px);

      // 双击 / Enter 是「恢复默认」，而本功能的默认是**自适应**（72% / 96%），
      // 不是一个恰好等于 900 的固定 px。
      if (reason === 'reset') {
        // `onWidthChange` 已经把 DOM 命令式写成了「固定 px」。这里若只改 store 的
        // `mode`，React 算出的 `maxWidth` 字符串与上一次渲染完全相同（都是
        // `max(72%, 420px)`），`setValueForStyles` 逐键 diff 会直接跳过 → DOM 永久
        // 停在拖拽时的 px 上，而设置里写着「自适应」。必须显式写回。
        const element = contentColumnRef.current;
        if (element) {
          setElementMaxWidth(
            element,
            resolveContentMaxWidth(
              { mode: 'auto', px: next },
              messageLayout === 'split' ? SPLIT_CONTENT_MAX_WIDTH_RATIO_PERCENT : undefined,
            ),
          );
        }
        // 记忆值保持不变：复位是「回到自适应」，不该顺手把用户调过的 px 冲成
        // 手柄的 `bounds.default`（900）。
        setChatColumnWidth({ mode: 'auto', px: chatColumnWidth.px });
        return;
      }

      // 记**实测**宽度而不是请求值：cap 可能大于容器（手柄就在容器右缘，很容易
      // 拖过头），此时实际列宽没变。若把 cap 写进 `renderedColumnWidth`，下一次
      // 按下手柄的起始值就比真实宽度大一截，拖拽会先「空走一段」——死区。
      const element = contentColumnRef.current;
      if (element) {
        const measured = Math.round(element.getBoundingClientRect().width);
        if (measured > 0) setRenderedColumnWidth(measured);
      }
      setChatColumnWidth({ mode: 'fixed', px: next });
    },
    [chatColumnWidth.px, clampColumnWidth, contentColumnRef, messageLayout, setChatColumnWidth],
  );

  /**
   * `canResizeColumn` 翻假时手柄会被卸载：`pointerup` 不会再来，拖拽态必须手动
   * 复位——否则 `isColumnResizingRef` 恒 true（`renderedColumnWidth` 从此不再同步），
   * 且 DOM 上的临时 `max-width` 也没人交还给 React。
   */
  useEffect(() => {
    if (canResizeColumn) return;
    isColumnResizingRef.current = false;
    setRenderedColumnWidth(0);
  }, [canResizeColumn]);

  useLayoutEffect(() => {
    if (!canResizeColumn) return;
    const contentColumn = contentColumnRef.current;
    const scrollRegion = scrollRegionRef.current;
    const handleHost = columnResizeHandleRef.current;
    if (!contentColumn || !scrollRegion || !handleHost) return;

    const sync = () => {
      const columnRect = contentColumn.getBoundingClientRect();
      const regionRect = scrollRegion.getBoundingClientRect();
      if (columnRect.width <= 0 || regionRect.width <= 0) return;
      // 滚动区右边框 → 内容列右边框的距离（含右 padding 与居中留白）。
      setElementRightOffset(
        handleHost,
        Math.max(0, Math.round(regionRect.right - columnRect.right)),
      );
      // 拖拽中不同步：`onWidthChange` 已在写 DOM，再 setState 会把每帧变成一次
      // 重渲染，正是这套设计要避免的。
      if (!isColumnResizingRef.current) {
        setRenderedColumnWidth(Math.round(columnRect.width));
      }
    };

    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    observer.observe(contentColumn);
    observer.observe(scrollRegion);
    return () => observer.disconnect();
  }, [canResizeColumn, contentColumnRef, scrollRegionRef]);

  // 待办 controller 与浮层都由 ChatTopBar 一侧挂载（顶部右侧 popover）；本组件不再
  // 渲染浮层。chat-todo-composer-anchor 已移除。

  /**
   * 顶部固定提问条的轮次列表。
   *
   * 优先用**服务端轮次台账**（`turnIndexTurns`）：它覆盖全部 user 消息，含尚未加载
   * 进客户端的更早轮次，`ordinal` 是真实轮次号。台账不可用（拉取失败 / 首帧尚未
   * 返回）时回退到本地 `messages` 派生 —— 那时序号只是「已加载窗口内序号」。
   *
   * `text` 走 `resolvePinnedQuestionPreview` 而不是原始内容：条只有 34px 单行，
   * 塞整段（可能是五万字日志）会让每个流式帧都 diff 一个大字符串，而且 Markdown
   * 标记会原样露在条上。规范化后为空的（纯图片 / 附件消息）用占位文案 —— **不能**
   * 让 `text` 为空，展示层会把它当成「无内容」而整条收起。
   */
  // 消息 id → 文档顺序（`messages` 索引）。固定提问条的「文档顺序兜底」用它：一条
  // 提问锚点都没挂载时（视口停在超长回复中段 / 提问被分页裁掉），只有「已越过顶边的
  // 已挂载行」能说明视口在哪一轮之后 —— 没有它，条会在最该出现时整条消失。
  const pinnedMessageOrderById = useMemo(
    () => new Map(messages.map((message, index) => [message.id, index] as const)),
    [messages],
  );
  const resolvePinnedMessageOrder = useCallback(
    (messageId: string) => pinnedMessageOrderById.get(messageId) ?? null,
    [pinnedMessageOrderById],
  );

  const pinnedQuestionTurns = useMemo<PinnedQuestionTurn[]>(() => {
    if (turnIndexTurns && turnIndexTurns.length > 0) {
      return turnIndexTurns.map((turn) => {
        const preview = resolvePinnedQuestionPreview(turn.messageId, turn.preview);
        return {
          id: turn.messageId,
          text: preview.length > 0 ? preview : PINNED_QUESTION_EMPTY_PREVIEW,
          ordinal: turn.ordinal,
        };
      });
    }

    return messages
      .filter((message) => message.role === 'user')
      .map((message) => {
        const preview = resolvePinnedQuestionPreview(message.id, message.content);
        return {
          id: message.id,
          text: preview.length > 0 ? preview : PINNED_QUESTION_EMPTY_PREVIEW,
        };
      });
  }, [messages, turnIndexTurns]);

  return (
    <>
      {topBar}

      <RetryModeDialog
        open={retryPrompt !== null}
        messagePreview={retryPrompt?.text ?? ''}
        onClose={onCloseRetry}
        onRetryCurrent={() => {
          snapshotAwareAction.checkAndExecute({
            action: 'retry',
            sourceMessageId: retryPrompt?.sourceMessageId,
            onProceed: onRetryCurrent,
          });
        }}
        onRetryBranch={onRetryBranch}
      />

      <SnapshotRestoreConfirmDialog
        {...snapshotAwareAction.dialogProps}
        restoring={snapshotAwareAction.restoring}
      />

      <div style={SPLIT_INNER_STYLE}>
        {beforeMessages}
        <div style={CONVERSATION_STREAM_STYLE}>
          <ChatSearchOverlay controller={chatSearch} />
          {/*
            固定提问条：提问滚出视口顶部后在这里停一条，点了跳回去。

            挂在 `CONVERSATION_STREAM_STYLE`（`position: relative`）里而不是滚动区内：
            它必须**不随内容滚动**，且不能占布局高度（占了下移一次会把正在读的那行顶走）。
            搜索浮层打开时让位（`enabled=false`），那一层是临时态、优先级更高。
          */}
          <ChatPinnedQuestionLayer
            scrollRegionRef={scrollRegionRef}
            sessionKey={sessionId}
            turns={pinnedQuestionTurns}
            // 两重门：设置里关掉就整条不渲染；搜索浮层打开时临时让位。
            enabled={showPinnedQuestion && !chatSearch.isOpen}
            hasOlder={turnIndexHasOlder ?? false}
            {...(onLoadOlderTurns ? { onLoadOlder: onLoadOlderTurns } : {})}
            {...(ensureMessageVisible ? { ensureMessageVisible } : {})}
            resolveMessageOrder={resolvePinnedMessageOrder}
          />
          <div
            ref={scrollRegionRef}
            onScroll={onScroll}
            className={scrollRegionClassName}
            data-testid="chat-scroll-region"
            style={scrollRegionStyle}
          >
            <div
              ref={contentColumnRef}
              data-testid="chat-content-column"
              data-message-layout={messageLayout}
              data-content-width-mode={chatColumnWidth.mode}
              className={handoffFadeActive ? 'omo-content-handoff-in' : undefined}
              style={contentColumnStyle}
            >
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
                      style={LOAD_EARLIER_BTN_STYLE}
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
                      加载更早的 {Math.min(hiddenMessageCount, 20)} 条消息（共 {hiddenMessageCount}{' '}
                      条隐藏）
                    </button>
                  )}
                  <SubagentLoadMore />
                  <ShellLoadMore />
                  <ChatMessageGroupList
                    activeModelId={activeModelId}
                    activeModelLabel={activeModelLabel}
                    activeProviderId={activeProviderId}
                    bottomRef={bottomRef}
                    currentUserDisplayName={currentUserDisplayName}
                    currentUserEmail={currentUserEmail}
                    groups={groupsWithHistoryEdit}
                    layoutEpoch={layoutEpoch}
                    pendingPermissions={pendingPermissions}
                    providerCatalog={providerCatalog}
                    resolveInlinePermissionActions={resolveInlinePermissionActions}
                    scrollRegionRef={scrollRegionRef}
                    pendingMessageScroll={pendingMessageScroll}
                    {...(onOpenSubagentChild ? { onOpenSubagentChild } : {})}
                    trailingContent={
                      visibleQueuedSendPreviews.length > 0 ? (
                        <QueuedSendBubbles items={visibleQueuedSendPreviews} />
                      ) : undefined
                    }
                  />
                </>
              ) : (
                <>
                  {emptyContent ?? null}
                  <div ref={bottomRef} style={EMPTY_BOTTOM_REF_STYLE} />
                </>
              )}
            </div>
          </div>

          {canResizeColumn ? (
            <div
              ref={columnResizeHandleRef}
              data-testid="chat-column-resize-handle"
              style={{
                position: 'absolute',
                top: 0,
                bottom: 0,
                width: 8,
                // 首帧同步前先藏起来，避免在错误位置闪一下。
                visibility: renderedColumnWidth > 0 ? 'visible' : 'hidden',
              }}
            >
              <ResizeHandle
                ariaLabel="消息列宽度"
                bounds={{
                  min: CHAT_COLUMN_WIDTH_MIN_PX,
                  max: CHAT_COLUMN_WIDTH_MAX_PX,
                  default: DEFAULT_CHAT_COLUMN_WIDTH.px,
                }}
                clamp={clampColumnWidth}
                onWidthChange={handleColumnWidthChange}
                onWidthCommit={handleColumnWidthCommit}
                placement="inside"
                width={renderedColumnWidth}
              />
            </div>
          ) : null}

          {showScrollToBottom && (
            <ChatScrollBottomButton
              streaming={streaming}
              hasPendingFollowContent={hasPendingFollowContent}
              pendingNewMessageCount={pendingSnapshotNewMessageCount}
              onScrollToBottom={() => onScrollToBottom('smooth', 'latest-edge')}
            />
          )}
        </div>
      </div>

      {/*
        composer 上方状态栈：快照同步（数据新鲜度）→ 排队（等执行槽位）→ 流错误 →
        运行状态 → 待回答面板 → composer。顺序按「越靠近 composer 越需要用户动作」排，
        同步 / 排队是纯状态、无动作，因此放最外侧（最贴近消息区）。

        形态统一由 `status-stack-tone.ts` 的卡片几何与色板决定（快照同步 / 排队走
        `StatusStackBar`）——不要再给某一条单独写满宽贴边条，那会与邻居形成两套视觉语言。
      */}
      <ChatSnapshotSyncBar pending={snapshotSyncPending} />

      <SessionRunQueueBar runQueue={sessionRunQueue} />

      <ChatStreamErrorBar
        streamError={streamError}
        latestUpstreamSummary={latestUpstreamSummary}
        onDismiss={onDismissStreamError}
        onRetry={onRetryStreamError}
        onContinue={onContinueStreamError}
        continueDisabled={streamErrorContinueDisabled}
        retryProgress={streamRetryProgress}
      />

      {remoteSessionBusyState && (
        <SessionRunStateBar
          checkpointCount={checkpointCount}
          latestCompaction={latestCompaction ?? null}
          latestUpstreamSummary={latestUpstreamSummary}
          onOpenRecovery={onOpenRecovery}
          pendingPermissionsCount={pendingPermissions.length}
          pendingQuestionsCount={pendingQuestionsCount}
          reconnecting={reconnecting}
          staleRunning={staleRunningResync}
          onResync={onStaleRunningResync}
          status={remoteSessionBusyState}
          stopCapability={stopCapability}
        />
      )}

      {afterMessages}

      {/*
        记忆提议确认卡（chat 注入）：同属「等用户动作」的一类，按状态栈「越靠近
        composer 越需要用户动作」的排序，落在待回答面板之前、消息尾部之后。
      */}
      {pendingMemoryProposals}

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
          sessionBusyState={composerBusyState ?? remoteSessionBusyState}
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
          permissionMode={permissionMode}
          onPermissionModeChange={onPermissionModeChange}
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
          imageGenerationPreview={imageGenerationPreview}
          imageGenerationDefaults={imageGenerationDefaults}
          imageModelLabel={imageModelLabel}
          imagePluginEnabled={imagePluginEnabled}
          toggleImageGenerationMode={toggleImageGenerationMode}
          updateImageGenerationDefaults={updateImageGenerationDefaults}
          composerWorkspaceCatalog={composerWorkspaceCatalog}
          composerCommandDescriptors={composerCommandDescriptors}
          agentOptions={agentOptions}
          effectiveAgentId={effectiveAgentId}
          defaultAgentLabel={defaultAgentLabel}
          input={input}
          setInput={setInput}
          textareaRef={textareaRef}
          workspaceFileItems={workspaceFileItems}
          searchMentionFiles={searchMentionFiles}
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
          onCompanionActivityChange={onCompanionActivityChange}
          onQueuedMessagesChange={handleQueuedMessagesChange}
          markSessionMetadataDirty={markSessionMetadataDirty}
          statsData={statsData}
          placeholder={composerPlaceholder}
          composerRightSlot={composerRightSlot}
          composerFooterSlot={composerFooterSlot}
        />
      )}
    </>
  );
}

// ─── 子类型再导出（方便消费方）────────────────────────────────────────────

export type { ChatRenderEntry, ChatRenderGroup };
export type { UnifiedComposerSubmitPayload };
