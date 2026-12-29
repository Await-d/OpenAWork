import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AttachmentBar, VoiceRecorder } from '@openAwork/shared-ui';
import type { AttachmentItem } from '@openAwork/shared-ui';
import type {
  ComposerMenuState,
  MentionItem,
  ReasoningEffort,
  SlashCommandItem,
} from '../../conversation-runtime/messages/support.js';
import { splitComposerHighlightSegments } from '../../conversation-runtime/messages/support.js';
import type {
  PromptCandidate,
  PromptEvaluationResponse,
  PromptOptimizerResult,
} from '@openAwork/web-client';
import { detectThinkKeyword } from '../../conversation-runtime/reveal/think-keyword-detector.js';
import type { SavedChatImageDefaults } from '../../../utils/chat/chat-session-defaults.js';
import type { ImageGenerationPartialImage } from '@openAwork/web-client';
import type { ComposerQueueDeliveryMode } from '@openAwork/web-client';
import type { ChatImageGenerationReferenceArtifact } from '../image/ChatImageGenerationControls.js';
import { ChatComposerMenu } from './ChatComposerMenu.js';
import { ChatComposerOptimize } from './ChatComposerOptimize.js';
import { ChatComposerEvaluate } from './ChatComposerEvaluate.js';
import { PasteSnippetCard } from './PasteSnippetCard.js';
import { ComposerDragOverlay } from './ComposerDragOverlay.js';
import { ComposerImagePreviews } from './ComposerImagePreviews.js';
import { ComposerThinkHint } from './ComposerThinkHint.js';
import { ComposerUndoToast } from './ComposerUndoToast.js';
import { useComposerUndoToast } from './use-composer-undo-toast.js';
import { ChatComposerImagePanel } from './ChatComposerFeatureToggles.js';
import { ChatComposerQueue } from './ChatComposerQueue.js';
import { ChatComposerToolbar } from './ChatComposerToolbar.js';
import { CompactComposerStatsSummary, ComposerStatsBar } from './ComposerStatsBar.js';
import type { ComposerStatsData } from './ComposerStatsBar.js';
import type { ComposerOptimizeError } from './composer-optimize-error.js';
import { getComposerCharacterCount } from './composer-character-count.js';
import { COMPOSER_FILE_ACCEPT } from './composer-file-accept.js';
import {
  useComposerPasteCollapse,
  PASTE_COLLAPSE_THRESHOLD,
} from './use-composer-paste-collapse.js';
import { useComposerPlaceholder } from './use-composer-placeholder.js';
import { useComposerTextareaAutosize } from './use-composer-textarea-autosize.js';
import { isImeComposingKeyboardEvent } from './ime-composition.js';
import { useDisplayPreferencesStore } from '../../../stores/settings/display-preferences.js';
import { getUserVisibleErrorDescriptor } from '../../../utils/errors/user-visible-error.js';
import './ChatComposer.css';

/** 连按两次 Escape 才触发破坏性操作（清空输入 / 编辑上一条）的时间窗。 */
const DOUBLE_ESCAPE_WINDOW_MS = 700;
/** 把折叠的粘贴文本与当前输入合并成最终发送内容。 */
function combinePastedText(pastedText: string, input: string): string {
  return `${pastedText}\n\n${input}`;
}

// 独立的词法作用域：Agent 按钮不能经 ChatComposer 的共享闭包串到
// 更早渲染的排队或编辑回调，否则会保留已切走会话的消息。
function useComposerAgentCycle(
  agentCycleList: readonly string[],
  effectiveAgentId: string,
  onChangeManualAgentId: (id: string) => void,
  onClearManualAgentId: () => void,
) {
  return useCallback(() => {
    if (agentCycleList.length <= 1) return;
    const currentIdx = agentCycleList.indexOf(effectiveAgentId);
    const nextId = agentCycleList[(currentIdx + 1) % agentCycleList.length] ?? '__default__';
    if (nextId === '__default__') {
      onClearManualAgentId();
    } else {
      onChangeManualAgentId(nextId);
    }
  }, [agentCycleList, effectiveAgentId, onChangeManualAgentId, onClearManualAgentId]);
}

interface ChatComposerProps {
  variant: 'home' | 'session';
  editorMode?: boolean;
  showModelPickerButton?: boolean;
  showModelSettingsButton?: boolean;
  showWebSearchButton?: boolean;
  showImageGenerationButton?: boolean;
  showVoiceButton?: boolean;
  showAttachmentButton?: boolean;
  activeProviderId: string;
  activeProviderName?: string;
  activeProviderType?: string;
  activeModelTooltip?: string;
  /** 当前模型的显示名，用于工具条上的模型按钮。 */
  activeModelLabel?: string;
  /** 当前思考等级，用于工具条上的思考按钮。 */
  reasoningEffort?: ReasoningEffort;
  modelPickerRef: React.RefObject<HTMLButtonElement | null>;
  modelSettingsRef: React.RefObject<HTMLButtonElement | null>;
  showModelPicker: boolean;
  showModelSettings: boolean;
  activeModelSupportsThinking: boolean;
  hasConfiguredImageModel: boolean;
  imageGenerationBusy: boolean;
  /** 流式生图的中间稿预览；非流式链路不传。 */
  imageGenerationPreview?: ImageGenerationPartialImage | null;
  imageGenerationDefaults: SavedChatImageDefaults;
  imageGenerationMode: boolean;
  imageModelLabel: string;
  imagePluginEnabled?: boolean;
  imageReferenceArtifacts?: readonly ChatImageGenerationReferenceArtifact[];
  selectedImageReferenceArtifactId?: string | null;
  webSearchEnabled: boolean;
  thinkingEnabled: boolean;
  input: string;
  streaming: boolean;
  canStopSession?: boolean;
  stopCapability?: 'none' | 'precise' | 'best_effort' | 'observe_only';
  sessionBusyState?: 'running' | 'paused' | null;
  stoppingStream?: boolean;
  /**
   * 已提交、尚未进入流式的窗口期（会话创建 / 附件上传中）。只驱动发送键的
   * 「发送中…」呈现与禁用，不参与 `sessionBusyState` 那套执行权语义。
   */
  submitPending?: boolean;
  attachedFiles: File[];
  /**
   * 附件条目 id 到源文件的映射，由 UnifiedComposer 统一构建。
   * 图片预览必须按 id 取文件：`attachedFiles` 与 `attachmentItems` 的索引
   * 对应是上游的内部契约，不应在这里被第二次假设。
   */
  attachmentFilesById?: ReadonlyMap<string, File>;
  attachmentItems: AttachmentItem[];
  queuedMessages?: Array<{
    /**
     * 投递语义：`steering` = 网关会在当前回合的下一个工具调用边界把它插进对话。
     * 缺省表示按普通排队展示。
     */
    deliveryMode?: ComposerQueueDeliveryMode;
    exceedsMessageLimit?: boolean;
    id: string;
    label: string;
    requiresAttachmentRebind?: boolean;
    title?: string;
  }>;
  showVoice: boolean;
  composerMenu: ComposerMenuState;
  slashCommandItems: SlashCommandItem[];
  /**
   * 输入框中需要高亮强调的斜杠 token（如 `/git-master`）。
   * 由 `useUnifiedComposerState` 从完整斜杠目录导出；缺省不高亮。
   */
  slashHighlightTokens?: readonly string[];
  mentionItems: MentionItem[];
  /** 工作区是否已索引出文件；用于 @ 菜单区分「无文件」与「无匹配」。 */
  hasWorkspaceFiles?: boolean;
  mentionLoading?: boolean;
  mentionError?: string | null;
  /** @ 菜单手动刷新工作区文件索引。 */
  onRefreshMention?: () => void;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  agentOptions: Array<{ id: string; label: string }>;
  manualAgentId: string;
  defaultAgentLabel: string;
  onFileChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onInputChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => void;
  onInputSelect: (e: React.SyntheticEvent<HTMLTextAreaElement>) => void;
  onInputPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onRemoveAttachment: (id: string) => void;
  onApplyComposerSelection: (item: SlashCommandItem | MentionItem) => void | Promise<void>;
  onComposerHover: (index: number) => void;
  onToggleVoice: () => void;
  /**
   * 显式收起语音面板（面板内的 × 走这里）。
   *
   * 与 `onToggleVoice` 分开是必要的：那个是工具栏按钮的开关语义，用它实现「关闭」
   * 依赖「面板渲染中 ⇒ showVoice === true」这一隐式不变量。一旦该不变量被打破
   * （宿主在别处渲染、或状态已被并发改动），「关闭」会变成「关掉又打开」。
   * 未提供时回落到 `onToggleVoice` 以兼容既有调用方。
   */
  onCloseVoice?: () => void;
  onVoiceTranscript: (text: string) => void;
  /**
   * 录音完成回调。把 blob 交给调用方转成附件落库（与图片附件同一条管线），
   * 不传则只做实时转写、不保留音频。
   */
  onVoiceRecordingComplete?: (blob: Blob) => void;
  /** 传入 overrideText 时以该文本入队，用于合并折叠的粘贴内容。 */
  onQueueMessage?: (overrideText?: string) => void | Promise<void>;
  /**
   * 上移 / 下移待发消息（队列顺序的真相源在网关）。
   *
   * 缺省时不渲染该操作：team 端等未接入此能力的宿主仍按纯排队语义展示。
   */
  onMoveQueuedMessage?: (id: string, direction: 'down' | 'up') => void;
  onRemoveQueuedMessage: (id: string) => void;
  onRestoreQueuedMessage?: (id: string) => void;
  /** 立刻发送：交给网关插进当前回合（缺省时不渲染该操作）。 */
  onSteerQueuedMessage?: (id: string) => void;
  /** 「立刻发送」此刻不可用的原因（会话等待审批 / 回答时给出）。 */
  steerDisabledHint?: string;
  /** 当前网关配置的单条消息字符上限（超过后自动转文件索引）。 */
  messageMaxChars?: number;
  /** 单条消息可发送的硬上限（超过后仍会被拒绝，不会转文件索引）。 */
  messageHardMaxChars?: number;
  /** 传入 overrideText 时以该文本发送，用于合并折叠的粘贴内容。 */
  onSend: (overrideText?: string) => void | Promise<void>;
  onStop: () => void | Promise<void>;
  onRequestFiles: () => void;
  onToggleModelPicker: () => void;
  onToggleModelSettings: () => void;
  onToggleImageGenerationMode: () => void;
  onSelectImageReferenceArtifactId?: (artifactId: string | null) => void;
  onToggleWebSearch: () => void;
  onUpdateImageGenerationDefaults: (updates: Partial<SavedChatImageDefaults>) => void;
  onChangeManualAgentId: (agentId: string) => void;
  onClearManualAgentId: () => void;
  onEditPreviousUserMessage?: () => void;
  isBrowsingInputHistory?: boolean;
  onRestoreInputFromHistory?: () => boolean;
  onDropFiles?: (files: File[]) => void;
  onOptimizePrompt?: (text: string) => Promise<PromptOptimizerResult>;
  /** 评估提示词（prompt-evaluation 闭环）。返回评估结果，供 UI 展示补丁计划。 */
  onEvaluatePrompt?: (text: string) => Promise<PromptEvaluationResponse>;
  onReplaceInput?: (nextValue: string) => void;
  /**
   * 自定义 textarea placeholder。team 接待会话用此覆盖默认的 chat 占位文案，
   * 与 D26（b 直答 vs 走 c 路由）的语义对齐——告诉用户"输入需求会被派发给团队"。
   * 不传时回落到 chat 默认占位。
   */
  placeholder?: string;
  /**
   * Optional slot rendered as a sibling of the visible input box (the
   * `composer-shell`), aligned to its right side. Used by ChatPage to
   * mount the Buddy companion chip outside the input field while keeping
   * it visually attached to the composer area.
   */
  composerRightSlot?: React.ReactNode;
  /**
   * 输入框外壳上方的外侧插槽（左对齐，位于输入框外部）：ChatPage 用它挂载「选择工作空间」下拉。
   */
  composerFooterSlot?: React.ReactNode;
  /**
   * 工具条左侧功能组内的「审批方式」档位选择器插槽（由 UnifiedComposer 构造）。
   */
  permissionModeControl?: React.ReactNode;
  /** Gateway URL for prompt snippets API. */
  gatewayUrl?: string;
  /** Auth token for prompt snippets API. */
  snippetsToken?: string | null;
  /** Callback to insert text at cursor position in the textarea. */
  onInsertAtCursor?: (text: string) => void;
  /** 会话统计数据，渲染在输入框下方 */
  statsData?: ComposerStatsData | null;
}

export function ChatComposer({
  variant,
  editorMode = false,
  showModelPickerButton = true,
  showModelSettingsButton = true,
  showWebSearchButton = true,
  showImageGenerationButton = true,
  showVoiceButton = true,
  showAttachmentButton = true,
  activeProviderId,
  activeProviderName,
  activeProviderType,
  activeModelTooltip,
  activeModelLabel,
  reasoningEffort,
  modelPickerRef,
  modelSettingsRef,
  showModelPicker,
  showModelSettings,
  activeModelSupportsThinking,
  hasConfiguredImageModel,
  imageGenerationBusy,
  imageGenerationPreview,
  imageGenerationDefaults,
  imageGenerationMode,
  imageModelLabel,
  imagePluginEnabled = true,
  imageReferenceArtifacts = [],
  selectedImageReferenceArtifactId = null,
  webSearchEnabled,
  thinkingEnabled,
  input,
  streaming,
  canStopSession = false,
  stopCapability = 'none',
  sessionBusyState = null,
  stoppingStream = false,
  submitPending = false,
  attachedFiles,
  attachmentFilesById,
  attachmentItems,
  queuedMessages = [],
  showVoice,
  composerMenu,
  slashCommandItems,
  slashHighlightTokens = [],
  mentionItems,
  hasWorkspaceFiles = false,
  mentionLoading = false,
  mentionError = null,
  onRefreshMention,
  textareaRef,
  fileInputRef,
  agentOptions,
  manualAgentId,
  defaultAgentLabel,
  onFileChange,
  onInputChange,
  onInputSelect,
  onInputPaste,
  onKeyDown,
  onRemoveAttachment,
  onApplyComposerSelection,
  onComposerHover,
  onToggleVoice,
  onCloseVoice,
  onVoiceTranscript,
  onVoiceRecordingComplete,
  onQueueMessage,
  onMoveQueuedMessage,
  onRemoveQueuedMessage,
  onRestoreQueuedMessage,
  onSteerQueuedMessage,
  steerDisabledHint,
  messageMaxChars,
  messageHardMaxChars,
  onSend,
  onStop,
  onRequestFiles,
  onToggleModelPicker,
  onToggleModelSettings,
  onToggleImageGenerationMode,
  onSelectImageReferenceArtifactId,
  onToggleWebSearch,
  onUpdateImageGenerationDefaults,
  onChangeManualAgentId,
  onClearManualAgentId,
  onEditPreviousUserMessage,
  isBrowsingInputHistory = false,
  onRestoreInputFromHistory,
  onDropFiles,
  onOptimizePrompt,
  onEvaluatePrompt,
  onReplaceInput,
  placeholder,
  composerRightSlot,
  composerFooterSlot,
  permissionModeControl,
  gatewayUrl,
  snippetsToken,
  onInsertAtCursor,
  statsData,
}: ChatComposerProps) {
  const showComposerStatsBar = useDisplayPreferencesStore((s) => s.showComposerStatsBar);
  const [composerDragging, setComposerDragging] = useState(false);
  const composerDragCounterRef = useRef(0);
  const [optimizeLoading, setOptimizeLoading] = useState(false);
  const [optimizeResult, setOptimizeResult] = useState<PromptOptimizerResult | null>(null);
  const [optimizeError, setOptimizeError] = useState<ComposerOptimizeError | null>(null);
  const optimizePopoverRef = useRef<HTMLDivElement | null>(null);
  const isHomeVariant = variant === 'home';
  const {
    collapsed: pasteCollapsed,
    previewExpanded: pastePreviewExpanded,
    collapse: collapsePaste,
    clear: clearPaste,
    togglePreview: togglePastePreview,
    updateText: updatePasteText,
  } = useComposerPasteCollapse();
  const { undoText, escapeHint, showUndo, showEscapeHint, hideEscapeHint, dismiss } =
    useComposerUndoToast();
  const composerPlaceholder = useComposerPlaceholder(input, placeholder);
  const characterCount = useMemo(
    () => getComposerCharacterCount(input, statsData?.contextMaxTokens),
    [input, statsData?.contextMaxTokens],
  );

  useComposerTextareaAutosize(textareaRef, input);

  const composerListRef = useRef<HTMLDivElement | null>(null);
  const composerItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const highlightLayerRef = useRef<HTMLDivElement | null>(null);

  const currentItems = composerMenu?.type === 'slash' ? slashCommandItems : mentionItems;
  const highlightSegments = useMemo(
    () =>
      splitComposerHighlightSegments({
        text: input,
        slashTokens: slashHighlightTokens,
        slashActiveRange:
          composerMenu?.type === 'slash'
            ? { start: composerMenu.start, end: composerMenu.end }
            : null,
        mentionActiveRange:
          composerMenu?.type === 'mention'
            ? { start: composerMenu.start, end: composerMenu.end }
            : null,
      }),
    [composerMenu, input, slashHighlightTokens],
  );
  const hasHighlight = highlightSegments.some((segment) => segment.kind !== null);
  const lastEscapeKeyAtRef = useRef(0);

  const agentCycleList = useMemo(
    () => ['__default__', ...agentOptions.map((a) => a.id)],
    [agentOptions],
  );
  const effectiveAgentId = manualAgentId.trim() || '__default__';
  const currentAgentLabel = manualAgentId.trim()
    ? (agentOptions.find((a) => a.id === manualAgentId.trim())?.label ?? manualAgentId.trim())
    : defaultAgentLabel;
  const hasAgentOverride = manualAgentId.trim().length > 0;
  const messageCharacterCount = (
    pasteCollapsed ? combinePastedText(pasteCollapsed.text, input) : input
  ).length;
  const messageOverLimit = messageMaxChars !== undefined && messageCharacterCount > messageMaxChars;
  // 超过内联上限只提示「将转文件索引」；真正不可发送的是硬上限。未传硬上限的
  // 旧宿主退回内联上限，保持原有的阻止行为。
  const messageHardLimit = messageHardMaxChars ?? messageMaxChars;
  const messageOverHardLimit =
    messageHardLimit !== undefined && messageCharacterCount > messageHardLimit;

  const slashIncludesWorkspaceCatalog = slashCommandItems.some(
    (item) => item.source !== 'command' && item.source !== 'quick',
  );
  const canSubmit = imageGenerationMode
    ? input.trim().length > 0 || pasteCollapsed !== null
    : input.trim().length > 0 || attachedFiles.length > 0 || pasteCollapsed !== null;
  const effectiveStopCapability =
    stopCapability !== 'none' ? stopCapability : canStopSession ? 'precise' : 'none';
  const showStopAction =
    streaming ||
    effectiveStopCapability === 'precise' ||
    effectiveStopCapability === 'best_effort' ||
    effectiveStopCapability === 'observe_only';
  // 只有 running 才算「执行权被占用」：paused 表示有待用户处理的交互，但网关此刻并不
  // 持有单飞锁，用户仍可直接发送。因此 paused 不再把 Enter 降级成「排队」，也不禁用发送键。
  const hasRemoteSessionBusyState = !showStopAction && sessionBusyState === 'running';
  const showQueueAction =
    !imageGenerationMode &&
    Boolean(onQueueMessage) &&
    (showStopAction || hasRemoteSessionBusyState) &&
    canSubmit &&
    !messageOverHardLimit;
  // 数组字面量里的「展开 + 三元」会被编译器判为
  // "Unexpected terminal kind `ternary` for logical test block" 并放弃优化本组件。
  // 改成顺序 push：拼出来的字符串与原来逐字一致（无快捷键时同样为 undefined）。
  const composerShortcutParts: string[] = [];
  if (showQueueAction) composerShortcutParts.push('Control+Enter', 'Meta+Enter');
  if (showStopAction) composerShortcutParts.push('Escape');
  const composerKeyboardShortcuts = composerShortcutParts.join(' ') || undefined;

  const advanceAgentSelection = useComposerAgentCycle(
    agentCycleList,
    effectiveAgentId,
    onChangeManualAgentId,
    onClearManualAgentId,
  );

  // 粘贴大文本时自动折叠成内联卡片，文本不进入 textarea，用户可直接继续输入
  const wrappedOnPaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const pastedText = e.clipboardData.getData('text/plain');
      if (pastedText.length > PASTE_COLLAPSE_THRESHOLD) {
        e.preventDefault();
        collapsePaste(pastedText);
        // 同时处理可能存在的图片
        const imageFiles = Array.from(e.clipboardData.items)
          .filter((item) => item.type.startsWith('image/'))
          .map((item) => item.getAsFile())
          .filter((file): file is File => Boolean(file));
        if (imageFiles.length > 0) onDropFiles?.(imageFiles);
        // 保持焦点在 textarea，用户可继续输入
        requestAnimationFrame(() => textareaRef.current?.focus());
        return;
      }
      onInputPaste(e);
    },
    [collapsePaste, onDropFiles, onInputPaste, textareaRef],
  );

  const wrappedOnSend = useCallback(() => {
    if (messageOverHardLimit) return;
    if (pasteCollapsed) {
      const combined = combinePastedText(pasteCollapsed.text, input);
      clearPaste();
      // 写回受控 input 是为了发送失败时内容仍留在输入框；真正发送的文本则直接
      // 作为参数交给发送链路，不再依赖「input 变化后再补发」的两阶段往返。
      onReplaceInput?.(combined);
      void onSend(combined);
      return;
    }
    void onSend();
  }, [clearPaste, input, onSend, onReplaceInput, pasteCollapsed, messageOverHardLimit]);

  const wrappedOnQueueMessage = useCallback(() => {
    if (messageOverHardLimit) return;
    if (pasteCollapsed) {
      const combined = combinePastedText(pasteCollapsed.text, input);
      clearPaste();
      onReplaceInput?.(combined);
      void onQueueMessage?.(combined);
      return;
    }
    void onQueueMessage?.();
  }, [clearPaste, input, onQueueMessage, onReplaceInput, pasteCollapsed, messageOverHardLimit]);

  const wrappedOnKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // 输入法组合态下不做任何拦截：此时 Enter 是「确认候选词」、
      // Escape 是「取消候选词」，都应原样交还浏览器/输入法处理。
      if (isImeComposingKeyboardEvent(e)) {
        return;
      }
      if (e.key !== 'Escape') {
        lastEscapeKeyAtRef.current = 0;
      }
      // 追加排队用 Cmd/Ctrl+Enter，刻意不占用 Tab——Tab 必须留给键盘用户
      // 跳出输入框，否则在生成期间会构成键盘陷阱（WCAG 2.1.2）。
      // 需排在粘贴卡片分支之前：wrappedOnQueueMessage 自身会合并粘贴内容。
      if (
        e.key === 'Enter' &&
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        !composerMenu &&
        showQueueAction
      ) {
        e.preventDefault();
        void wrappedOnQueueMessage();
        return;
      }
      // 粘贴卡片存在时，Enter 发送或排队前先合并文本
      if (pasteCollapsed && e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (showStopAction || hasRemoteSessionBusyState) {
          void wrappedOnQueueMessage();
        } else {
          void wrappedOnSend();
        }
        return;
      }
      if (e.key === 'Escape' && isBrowsingInputHistory && onRestoreInputFromHistory) {
        e.preventDefault();
        lastEscapeKeyAtRef.current = 0;
        hideEscapeHint();
        onRestoreInputFromHistory();
        return;
      }
      if (
        e.key === 'Escape' &&
        !showStopAction &&
        !composerMenu &&
        input.length === 0 &&
        onEditPreviousUserMessage
      ) {
        e.preventDefault();
        const now = Date.now();
        if (now - lastEscapeKeyAtRef.current <= DOUBLE_ESCAPE_WINDOW_MS) {
          lastEscapeKeyAtRef.current = 0;
          onEditPreviousUserMessage();
          return;
        }
        lastEscapeKeyAtRef.current = now;
        return;
      }
      if (
        e.key === 'Escape' &&
        !showStopAction &&
        !composerMenu &&
        input.trim().length > 0 &&
        !streaming
      ) {
        e.preventDefault();
        const now = Date.now();
        // 单击 Escape 只给提示，连按两次才真正清空，避免误触丢掉草稿。
        if (now - lastEscapeKeyAtRef.current <= DOUBLE_ESCAPE_WINDOW_MS) {
          lastEscapeKeyAtRef.current = 0;
          showUndo(input);
          onReplaceInput?.('');
          return;
        }
        lastEscapeKeyAtRef.current = now;
        showEscapeHint();
        return;
      }
      // Escape 清空粘贴卡片（无输入文本时）
      if (
        e.key === 'Escape' &&
        !showStopAction &&
        !composerMenu &&
        pasteCollapsed &&
        input.trim().length === 0
      ) {
        e.preventDefault();
        clearPaste();
        return;
      }
      onKeyDown(e);
    },
    [
      clearPaste,
      composerMenu,
      hasRemoteSessionBusyState,
      hideEscapeHint,
      input,
      isBrowsingInputHistory,
      onEditPreviousUserMessage,
      onKeyDown,
      onReplaceInput,
      onRestoreInputFromHistory,
      pasteCollapsed,
      showEscapeHint,
      showQueueAction,
      showStopAction,
      showUndo,
      streaming,
      wrappedOnQueueMessage,
      wrappedOnSend,
    ],
  );

  const runOptimizePrompt = useCallback(() => {
    if (!onOptimizePrompt || optimizeLoading || streaming || input.trim().length === 0) {
      return;
    }
    setOptimizeLoading(true);
    setOptimizeError(null);
    void onOptimizePrompt(input.trim())
      .then((result) => {
        setOptimizeResult(result);
      })
      .catch((error: unknown) => {
        setOptimizeError(getUserVisibleErrorDescriptor(error, '提示词优化失败，请稍后重试。'));
      })
      .finally(() => {
        setOptimizeLoading(false);
      });
  }, [input, onOptimizePrompt, optimizeLoading, streaming]);

  // 评估提示词：复用配置的 fast 模型做单结果评估（prompt-only），
  // 产出评分、改进建议与补丁计划。评估目标是弹窗里被选中的候选文本，
  // evaluateTarget 记录该文本供补丁应用与面板展示。
  const [evaluateResult, setEvaluateResult] = useState<PromptEvaluationResponse | null>(null);
  const [evaluateLoading, setEvaluateLoading] = useState(false);
  const [evaluateError, setEvaluateError] = useState<string | null>(null);
  const [evaluateTarget, setEvaluateTarget] = useState<string>('');

  const runEvaluatePrompt = useCallback(
    (text: string) => {
      if (!onEvaluatePrompt || evaluateLoading || streaming) {
        return;
      }
      const target = text.trim();
      if (target.length === 0) {
        return;
      }
      setEvaluateTarget(target);
      setEvaluateLoading(true);
      setEvaluateError(null);
      setEvaluateResult(null);
      void onEvaluatePrompt(target)
        .then((result) => {
          setEvaluateResult(result);
        })
        .catch((error: unknown) => {
          setEvaluateError(
            getUserVisibleErrorDescriptor(error, '提示词评估失败，请稍后重试。').message,
          );
        })
        .finally(() => {
          setEvaluateLoading(false);
        });
    },
    [evaluateLoading, onEvaluatePrompt, streaming],
  );

  const handleEvaluateCandidate = useCallback(
    (candidate: PromptCandidate) => {
      setEvaluateTarget(candidate.text);
      runEvaluatePrompt(candidate.text);
    },
    [runEvaluatePrompt],
  );

  const retryEvaluate = useCallback(() => {
    if (evaluateTarget.length > 0) {
      runEvaluatePrompt(evaluateTarget);
    }
  }, [evaluateTarget, runEvaluatePrompt]);

  const closeEvaluate = useCallback(() => {
    setEvaluateResult(null);
    setEvaluateLoading(false);
    setEvaluateError(null);
    setEvaluateTarget('');
  }, []);

  const applyEvaluatedPatch = useCallback(
    (appliedText: string) => {
      onReplaceInput?.(appliedText);
      closeEvaluate();
      setOptimizeResult(null);
      setOptimizeError(null);
      requestAnimationFrame(() => {
        if (!textareaRef.current) return;
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(appliedText.length, appliedText.length);
      });
    },
    // `textareaRef` 必须列入：memo 体内引用了 ref 对象，漏列会让编译器报
    // "Existing memoization could not be preserved" 并放弃优化整个组件
    // （AGENTS.md 的 ②）。ref 身份稳定，补上不改变触发节奏。
    [closeEvaluate, onReplaceInput, textareaRef],
  );

  useEffect(() => {
    composerItemRefs.current.length = currentItems.length;
  }, [currentItems.length]);

  useEffect(() => {
    if (!composerMenu || currentItems.length === 0) {
      return;
    }

    const selectedItem = composerItemRefs.current[composerMenu.selectedIndex];
    if (
      !selectedItem ||
      !composerListRef.current ||
      typeof selectedItem.scrollIntoView !== 'function'
    ) {
      return;
    }

    selectedItem.scrollIntoView({ block: 'nearest' });
  }, [composerMenu, currentItems.length]);

  return (
    <div className="chat-composer">
      <div className={`chat-composer__inner${editorMode ? ' chat-composer__inner--editor' : ''}`}>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          onChange={onFileChange}
          style={{ display: 'none' }}
          accept={COMPOSER_FILE_ACCEPT}
        />
        {composerMenu && (currentItems.length > 0 || composerMenu.type === 'mention') && (
          <ChatComposerMenu
            composerMenu={composerMenu}
            currentItems={currentItems}
            slashIncludesWorkspaceCatalog={slashIncludesWorkspaceCatalog}
            composerListRef={composerListRef}
            composerItemRefs={composerItemRefs}
            onComposerHover={onComposerHover}
            onApplyComposerSelection={onApplyComposerSelection}
            hasWorkspaceFiles={hasWorkspaceFiles}
            mentionLoading={mentionLoading}
            mentionError={mentionError}
            onRefreshMention={onRefreshMention}
          />
        )}

        {composerFooterSlot && (
          <div className="chat-composer__footer-slot">{composerFooterSlot}</div>
        )}

        {/* 输入框与 buddy chip 同行；chip 不参与 textarea / 工具条布局，仅视觉上紧贴右侧。 */}
        <div className="chat-composer__body">
          <div
            className={`composer-shell${hasAgentOverride ? ' agent-override' : ''}${streaming ? ' composer-streaming' : ''}${isHomeVariant ? ' composer-home-variant' : ''}${composerDragging ? ' composer-shell--drop' : ''}`}
            onDragEnter={(e) => {
              e.preventDefault();
              e.stopPropagation();
              composerDragCounterRef.current += 1;
              if (composerDragCounterRef.current === 1) setComposerDragging(true);
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              e.stopPropagation();
              composerDragCounterRef.current -= 1;
              if (composerDragCounterRef.current <= 0) {
                composerDragCounterRef.current = 0;
                setComposerDragging(false);
              }
            }}
            onDragOver={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            onDrop={(e) => {
              e.preventDefault();
              e.stopPropagation();
              composerDragCounterRef.current = 0;
              setComposerDragging(false);
              const files = Array.from(e.dataTransfer.files);
              if (files.length > 0 && onDropFiles) onDropFiles(files);
            }}
          >
            <ComposerDragOverlay visible={composerDragging} />
            <ComposerImagePreviews
              attachmentItems={attachmentItems}
              attachmentFilesById={attachmentFilesById}
              onRemoveAttachment={onRemoveAttachment}
            />

            {showVoice && (
              <div className="composer-voice-panel">
                <VoiceRecorder
                  onTranscript={onVoiceTranscript}
                  onRecordingComplete={onVoiceRecordingComplete}
                  onClose={onCloseVoice ?? onToggleVoice}
                  autoConfirm
                  style={{ marginBottom: 0 }}
                />
              </div>
            )}

            <ChatComposerImagePanel
              imageGenerationBusy={imageGenerationBusy}
              imageGenerationPreview={imageGenerationPreview}
              streaming={streaming}
              hasConfiguredImageModel={hasConfiguredImageModel}
              imageGenerationDefaults={imageGenerationDefaults}
              imageGenerationMode={imageGenerationMode}
              imageModelLabel={imageModelLabel}
              imagePluginEnabled={imagePluginEnabled}
              imageReferenceArtifacts={imageReferenceArtifacts}
              selectedImageReferenceArtifactId={selectedImageReferenceArtifactId}
              onToggleImageGenerationMode={onToggleImageGenerationMode}
              onSelectImageReferenceArtifactId={onSelectImageReferenceArtifactId}
              onUpdateImageGenerationDefaults={onUpdateImageGenerationDefaults}
            />

            {attachmentItems.length > 0 && (
              <div className="composer-attachment-row">
                <AttachmentBar
                  attachments={attachmentItems}
                  onRemove={onRemoveAttachment}
                  onAdd={onRequestFiles}
                />
              </div>
            )}

            <ChatComposerQueue
              queuedMessages={queuedMessages}
              onMoveQueuedMessage={onMoveQueuedMessage}
              onRemoveQueuedMessage={onRemoveQueuedMessage}
              onRestoreQueuedMessage={onRestoreQueuedMessage}
              onSteerQueuedMessage={onSteerQueuedMessage}
              steerDisabledHint={steerDisabledHint}
            />

            {/* 表面（背景 / 渐变 / 毛玻璃）统一由 .composer-shell 承载，
                这里只负责纵向排布与行距，避免两层 padding 叠加出双层边缘。 */}
            <div className="composer-input-area">
              <div style={{ position: 'relative' }}>
                {pasteCollapsed && (
                  <PasteSnippetCard
                    text={pasteCollapsed.text}
                    lineCount={pasteCollapsed.lineCount}
                    expanded={pastePreviewExpanded}
                    onToggleExpand={togglePastePreview}
                    onUpdateText={updatePasteText}
                    onDiscard={clearPaste}
                  />
                )}
                <div className="composer-input-surface">
                  {hasHighlight && (
                    <div
                      className="composer-highlight-layer"
                      aria-hidden="true"
                      ref={highlightLayerRef}
                    >
                      {highlightSegments.map((segment, index) =>
                        segment.kind === 'slash' ? (
                          <span key={index} className="composer-slash-token-highlight">
                            {segment.text}
                          </span>
                        ) : segment.kind === 'mention' ? (
                          <span key={index} className="composer-mention-token-highlight">
                            {segment.text}
                          </span>
                        ) : (
                          <span key={index}>{segment.text}</span>
                        ),
                      )}
                      {'\n'}
                    </div>
                  )}
                  <textarea
                    className="chat-composer__textarea"
                    ref={textareaRef}
                    value={input}
                    onChange={onInputChange}
                    onSelect={onInputSelect}
                    onPaste={wrappedOnPaste}
                    onKeyDown={wrappedOnKeyDown}
                    onScroll={(e) => {
                      const layer = highlightLayerRef.current;
                      if (layer) {
                        layer.scrollTop = e.currentTarget.scrollTop;
                      }
                    }}
                    onFocus={composerPlaceholder.onFocus}
                    onBlur={composerPlaceholder.onBlur}
                    placeholder={composerPlaceholder.placeholder}
                    aria-label="消息输入框"
                    aria-keyshortcuts={composerKeyboardShortcuts}
                    rows={3}
                  />
                  {/* 仅在接近上下文上限时提示，避免常驻噪音。 */}
                  {input.length > 0 && characterCount.tone !== 'normal' && (
                    <span className={`composer-char-counter composer-char-${characterCount.tone}`}>
                      {characterCount.label}
                    </span>
                  )}
                </div>
              </div>

              <ComposerThinkHint
                visible={
                  thinkingEnabled &&
                  activeModelSupportsThinking &&
                  input.trim().length > 0 &&
                  detectThinkKeyword(input)
                }
              />

              <ChatComposerOptimize
                optimizeError={optimizeError}
                optimizeResult={optimizeResult}
                optimizePopoverRef={optimizePopoverRef}
                onClearError={() => setOptimizeError(null)}
                onRetryOptimize={optimizeError?.retryable ? runOptimizePrompt : undefined}
                onEvaluateCandidate={onEvaluatePrompt ? handleEvaluateCandidate : undefined}
                evaluatingCandidateId={evaluateLoading ? evaluateTarget || null : null}
                // 评估结果一旦产出就接管正文区（两者内容都高，并排会把彼此挤爆）。
                evaluateHasResult={evaluateResult !== null}
                onExitEvaluate={closeEvaluate}
                evaluatePanel={
                  <ChatComposerEvaluate
                    sourceText={evaluateTarget}
                    evaluateResult={evaluateResult}
                    evaluateLoading={evaluateLoading}
                    evaluateError={evaluateError}
                    onRetry={retryEvaluate}
                    onApplyPatch={applyEvaluatedPatch}
                  />
                }
                onClose={() => {
                  setOptimizeResult(null);
                  setOptimizeError(null);
                  closeEvaluate();
                }}
                onSelectCandidate={(candidate) => {
                  onReplaceInput?.(candidate.text);
                  setOptimizeResult(null);
                  setOptimizeError(null);
                  closeEvaluate();
                  requestAnimationFrame(() => {
                    if (!textareaRef.current) return;
                    textareaRef.current.focus();
                    textareaRef.current.setSelectionRange(
                      candidate.text.length,
                      candidate.text.length,
                    );
                  });
                }}
              />

              <ChatComposerToolbar
                agentChip={
                  agentOptions.length > 1
                    ? {
                        label: currentAgentLabel,
                        overridden: hasAgentOverride,
                        onCycle: advanceAgentSelection,
                      }
                    : undefined
                }
                activeProviderId={activeProviderId}
                activeProviderName={activeProviderName}
                activeProviderType={activeProviderType}
                activeModelTooltip={activeModelTooltip}
                activeModelLabel={activeModelLabel}
                activeModelSupportsThinking={activeModelSupportsThinking}
                thinkingEnabled={thinkingEnabled}
                reasoningEffort={reasoningEffort}
                modelPickerRef={modelPickerRef}
                modelSettingsRef={modelSettingsRef}
                showModelPicker={showModelPicker}
                showModelSettings={showModelSettings}
                showModelPickerButton={showModelPickerButton}
                showModelSettingsButton={showModelSettingsButton}
                showWebSearchButton={showWebSearchButton}
                showImageGenerationButton={showImageGenerationButton}
                showVoiceButton={showVoiceButton}
                showAttachmentButton={showAttachmentButton}
                permissionModeControl={permissionModeControl}
                streaming={streaming}
                imageGenerationBusy={imageGenerationBusy}
                canSubmit={canSubmit && !messageOverHardLimit}
                webSearchEnabled={webSearchEnabled}
                showVoice={showVoice}
                imageGenerationMode={imageGenerationMode}
                hasConfiguredImageModel={hasConfiguredImageModel}
                imageGenerationDefaults={imageGenerationDefaults}
                imageModelLabel={imageModelLabel}
                imagePluginEnabled={imagePluginEnabled}
                input={input}
                stoppingStream={stoppingStream}
                submitPending={submitPending}
                sessionBusyState={sessionBusyState}
                effectiveStopCapability={effectiveStopCapability}
                showStopAction={showStopAction}
                showQueueAction={showQueueAction}
                queuedMessageCount={queuedMessages.length}
                characterCountControl={
                  messageMaxChars !== undefined ? (
                    <>
                      <span
                        className={`composer-character-count${messageOverLimit ? ' composer-character-count--over-limit' : ''}`}
                        title={
                          messageOverHardLimit
                            ? '消息超过最大可发送字符数，请缩短文本后再发送或排队。内容已保留。'
                            : messageOverLimit
                              ? '消息超过字符上限，发送时将自动转为文件索引（原文保存到工作区文件，模型按需读取）。'
                              : '消息字符数 / 字符上限'
                        }
                      >
                        {messageCharacterCount.toLocaleString()} /{' '}
                        {messageMaxChars.toLocaleString()} 字符
                        {messageOverHardLimit
                          ? '（超过可发送上限）'
                          : messageOverLimit
                            ? '（将转文件索引）'
                            : ''}
                      </span>
                      {messageOverHardLimit ? (
                        <span role="alert" className="sr-only">
                          消息超过最大可发送字符数，请缩短文本后再发送或排队。内容已保留。
                        </span>
                      ) : messageOverLimit ? (
                        <span role="alert" className="sr-only">
                          消息超过字符上限，发送时将自动转为文件索引（原文保存到工作区文件，模型按需读取）。
                        </span>
                      ) : null}
                    </>
                  ) : undefined
                }
                optimizeError={optimizeError}
                optimizeLoading={optimizeLoading}
                optimizeResult={optimizeResult}
                gatewayUrl={gatewayUrl}
                snippetsToken={snippetsToken}
                onInsertAtCursor={onInsertAtCursor}
                onRunOptimizePrompt={runOptimizePrompt}
                onClearOptimizeResult={() => setOptimizeResult(null)}
                onClearOptimizeError={() => setOptimizeError(null)}
                onQueueMessage={wrappedOnQueueMessage}
                onSend={wrappedOnSend}
                onStop={onStop}
                onToggleModelPicker={onToggleModelPicker}
                onToggleModelSettings={onToggleModelSettings}
                onToggleWebSearch={onToggleWebSearch}
                onToggleVoice={onToggleVoice}
                onRequestFiles={onRequestFiles}
                onToggleImageGenerationMode={onToggleImageGenerationMode}
                onUpdateImageGenerationDefaults={onUpdateImageGenerationDefaults}
              />
            </div>
          </div>
          {composerRightSlot && (
            <div className="chat-composer__right-slot">{composerRightSlot}</div>
          )}
        </div>
        <ComposerUndoToast
          undoText={undoText}
          escapeHint={escapeHint}
          onRestore={(text) => {
            onReplaceInput?.(text);
            dismiss();
          }}
          onDismiss={dismiss}
        />
        {statsData &&
          (showComposerStatsBar ? (
            <ComposerStatsBar data={statsData} variant={variant} />
          ) : (
            <CompactComposerStatsSummary data={statsData} variant={variant} />
          ))}
      </div>
    </div>
  );
}
