import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AttachmentItem, ModelReasoningOption } from '@openAwork/shared-ui';
import { inferSupportsThinking } from '@openAwork/shared-ui';
import type { CommandDescriptor } from '@openAwork/shared';
import type {
  ImageGenerationPartialImage,
  PromptEvaluationResponse,
  PromptOptimizerResult,
} from '@openAwork/web-client';
import { createWorkflowsClient } from '@openAwork/web-client';
import { ChatComposer } from './ChatComposer.js';
import { ComposerPermissionModeSelect } from './ComposerPermissionModeSelect.js';
import type { ComposerPermissionMode } from './ComposerPermissionModeSelect.js';
import type { ComposerStatsData } from './ComposerStatsBar.js';
import { ChatImageGenerationResultStrip } from '../image/ChatImageGenerationResultStrip.js';
import { ModelPicker, ModelSettingsPopover } from '../session/ChatPageSections.js';
import type {
  ChatSettingsProvider,
  SavedChatImageDefaults,
} from '../../../utils/chat/chat-session-defaults.js';
import type { DialogueMode } from '../../../utils/chat/dialogue-mode.js';
import type {
  ComposerMenuState,
  ReasoningEffort,
  WorkspaceFileMentionItem,
} from '../../conversation-runtime/messages/support.js';
import type { ImageEditReferenceArtifact } from '../../../pages/chat-page/conversation/render/image-edit-reference-artifacts.js';
import type { ChatImageGenerationReferenceArtifact } from '../image/ChatImageGenerationControls.js';
import type { ComposerWorkspaceCatalog } from '../../../hooks/chat/useComposerWorkspaceCatalog.js';
import { useUnifiedComposerState } from './use-unified-composer-state.js';
import type { MentionFileSearchFn } from './use-mention-file-search.js';
import { buildPromptOptimizationContext } from './prompt-optimization-context.js';
import { buildAttachmentFileMap } from '../../../pages/chat-page/conversation/composer/use-composer-queue.js';
import type { QueuedComposerPreview } from '../../../pages/chat-page/conversation/composer/queued-composer-state.js';
import { useDisplayPreferencesStore } from '../../../stores/settings/display-preferences.js';
import { createVoiceRecordingFile } from './voice-recording-attachment.js';

export interface UnifiedComposerFeatures {
  attachments?: boolean;
  voice?: boolean;
  modelPicker?: boolean;
  modelSettings?: boolean;
  webSearch?: boolean;
  imageGen?: boolean;
  promptOptimize?: boolean;
  slashCommands?: boolean;
  mentions?: boolean;
  agentSwitch?: boolean;
  queuedMessages?: boolean;
  /**
   * 队列面板的「立刻发送」入口。
   *
   * **必须由宿主显式开启**：该动作会让网关在当前回合的工具调用边界插一条 user 消息，
   * 客户端要能把它渲染成用户气泡（`use-conversation-stream` 的 `user_message` 分支）。
   * team 端走的是另一套流处理（`use-team-conversation-state`），尚未接这个事件——
   * 若在那里放开按钮，用户点完只会看到「模型在回应一句自己没见过的消息」。
   */
  queuedMessageSteering?: boolean;
  /** 输入框内的工具调用审批方式档位选择器；team 会话关闭。 */
  permissionMode?: boolean;
}

export interface UnifiedComposerSubmitPayload {
  text: string;
  files: File[];
  attachmentItems: AttachmentItem[];
  imageGenerationMode: boolean;
  imageGenerationDefaults: SavedChatImageDefaults;
  hasConfiguredImageModel: boolean;
  selectedImageReferenceArtifactId: string | null;
  selectedImageReferenceArtifact: ImageEditReferenceArtifact | null;
  composerCommandDescriptors: CommandDescriptor[];
  effectiveAgentId: string;
  imageModelLabel: string;
  queuedMessageId?: string;
}

export interface UnifiedComposerActivity {
  readonly attachedCount: number;
  readonly queuedCount: number;
  readonly showVoice: boolean;
}

export interface UnifiedComposerProps {
  variant: 'home' | 'session';
  sessionId: string | null;
  currentUserEmail: string;
  gatewayUrl: string;
  token: string | null;
  streaming: boolean;
  stoppingStream: boolean;
  canStopSession: boolean;
  stopCapability: 'none' | 'precise' | 'best_effort' | 'observe_only';
  sessionBusyState: 'running' | 'paused' | null;
  editorMode?: boolean;
  providers: ChatSettingsProvider[];
  fastEnabled?: boolean;
  activeProviderId: string;
  activeModelId: string;
  activeProvider?: { name?: string; type?: string } | null;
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
  dialogueMode: DialogueMode;
  manualAgentId: string;
  /** 工具调用审批方式档位：ask（每次询问）/ auto-edit（编辑自动）/ yolo（免审批）。 */
  permissionMode: ComposerPermissionMode;
  /**
   * 切换工具调用审批方式（档位语义，不再用布尔取反）。
   * 未提供时不渲染输入框内的档位选择器。
   */
  onPermissionModeChange?: (next: ComposerPermissionMode) => void;
  /** 档位选择器禁用原因；提供后触发按钮以禁用态展示并附带 title。 */
  yoloModeDisabledReason?: string;
  webSearchEnabled: boolean;
  thinkingEnabled: boolean;
  reasoningEffort: ReasoningEffort;
  imageReferenceArtifacts?: ChatImageGenerationReferenceArtifact[];
  selectedImageReferenceArtifactId?: string | null;
  latestGeneratedImageResult?: {
    artifactId: string;
    artifactTitle: string;
    modelLabel: string;
  } | null;
  artifactsWorkspaceHref?: string | null;
  features?: UnifiedComposerFeatures;
  onSubmit: (payload: UnifiedComposerSubmitPayload) => boolean | void | Promise<boolean | void>;
  onStop: () => void | Promise<void>;
  onModelSelect?: (providerId: string, modelId: string) => Promise<void>;
  /**
   * 重新拉取 Provider / 模型目录，供模型弹层里的「刷新」按钮使用。
   *
   * 弹层里的列表是宿主页面进页面时抓取的快照，用户在设置页改完模型后不重载整页
   * 就一直是旧数据；提供该回调即在该弹层内提供就地刷新入口。不传则不渲染按钮。
   */
  onRefreshProviders?: () => void | Promise<void>;
  /** 模型目录刷新进行中：弹层按钮转旋转态并禁用重复触发。 */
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
  /**
   * 待发队列条目变化时上报给宿主（对话视图），由它渲染在消息流末尾。
   *
   * 队列状态目前只活在 composer 内部（`useUnifiedComposerState` 的本地 state，
   * Zustand `useChatQueueStore` 只是**持久化快照**、不是实时镜像），所以渲染层
   * 无法自行订阅；要让它出现在对话流里，只能由 composer 主动上报。
   */
  onQueuedMessagesChange?: (previews: QueuedComposerPreview[]) => void;
  markSessionMetadataDirty?: () => void;
  /** 会话统计数据，渲染在输入框下方 */
  statsData?: ComposerStatsData | null;
  contextUsedTokens?: number;
  contextMaxTokens?: number;
  contextIsEstimated?: boolean;
  /**
   * Optional slot rendered next to the composer input box on the right.
   * Forwarded to ChatComposer.composerRightSlot which renders it as a
   * sibling of the visible input box (outside, not inside).
   */
  composerRightSlot?: React.ReactNode;
  /**
   * Optional slot rendered above the composer input box, on the outer side (left aligned).
   * ChatPage 用它挂载「选择工作空间」下拉；team 会话不传即不渲染。
   */
  composerFooterSlot?: React.ReactNode;
  /**
   * 自定义 textarea placeholder。team 接待会话用此覆盖默认的 chat 占位文案。
   */
  placeholder?: string;

  imageGenerationMode?: boolean;
  hasConfiguredImageModel?: boolean;
  imageGenerationBusy?: boolean;
  /** 流式生图的中间稿预览（官方 `partial_image`）；仅 chat 会话链路会传。 */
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

  input?: string;
  setInput?: React.Dispatch<React.SetStateAction<string>>;
  attachmentItems?: AttachmentItem[];
  setAttachmentItems?: React.Dispatch<React.SetStateAction<AttachmentItem[]>>;
  workspaceFileItems?: WorkspaceFileMentionItem[];
  setWorkspaceFileItems?: React.Dispatch<React.SetStateAction<WorkspaceFileMentionItem[]>>;
  searchMentionFiles?: MentionFileSearchFn;
  composerMenu?: ComposerMenuState;
  setComposerMenu?: React.Dispatch<React.SetStateAction<ComposerMenuState>>;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
}

const DEFAULT_FEATURES: Required<UnifiedComposerFeatures> = {
  attachments: true,
  voice: true,
  modelPicker: true,
  modelSettings: true,
  webSearch: true,
  imageGen: true,
  promptOptimize: true,
  slashCommands: true,
  mentions: true,
  agentSwitch: true,
  queuedMessages: true,
  // 默认关闭：立刻发送要求宿主接了 `user_message` 事件，未显式开启就不该出现按钮。
  queuedMessageSteering: false,
  permissionMode: true,
};

export function UnifiedComposer(props: UnifiedComposerProps) {
  const {
    sessionId,
    currentUserEmail,
    gatewayUrl,
    token,
    streaming,
    stoppingStream,
    canStopSession,
    stopCapability,
    sessionBusyState,
    editorMode = false,
    providers,
    fastEnabled,
    activeProviderId,
    activeModelId,
    activeProvider,
    activeModelOption,
    activeModelCanConfigureThinking,
    activeModelTooltip,
    dialogueMode,
    manualAgentId,
    permissionMode,
    onPermissionModeChange,
    yoloModeDisabledReason,
    webSearchEnabled,
    thinkingEnabled,
    reasoningEffort,
    imageReferenceArtifacts: imageReferenceArtifactsProp,
    selectedImageReferenceArtifactId: selectedImageRefIdProp,
    latestGeneratedImageResult,
    artifactsWorkspaceHref,
    features: featuresProp,
    onSubmit,
    onStop,
    onModelSelect,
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
    onQueuedMessagesChange,
    statsData: statsDataProp,
    contextUsedTokens,
    contextMaxTokens,
    contextIsEstimated,

    imageGenerationMode: imageGenerationModeProp,
    hasConfiguredImageModel: hasConfiguredImageModelProp,
    imageGenerationBusy: imageGenerationBusyProp,
    imageGenerationPreview: imageGenerationPreviewProp,
    imageGenerationDefaults: imageGenerationDefaultsProp,
    imageModelLabel: imageModelLabelProp,
    imagePluginEnabled: imagePluginEnabledProp,
    toggleImageGenerationMode: toggleImageGenerationModeProp,
    updateImageGenerationDefaults: updateImageGenerationDefaultsProp,

    composerWorkspaceCatalog: composerWorkspaceCatalogProp,
    composerCommandDescriptors: composerCommandDescriptorsProp,

    agentOptions: agentOptionsProp,
    effectiveAgentId: effectiveAgentIdProp,
    defaultAgentLabel: defaultAgentLabelProp,

    input: inputProp,
    setInput: setInputProp,
    attachmentItems: attachmentItemsProp,
    setAttachmentItems: setAttachmentItemsProp,
    workspaceFileItems: workspaceFileItemsProp,
    setWorkspaceFileItems: setWorkspaceFileItemsProp,
    searchMentionFiles: searchMentionFilesProp,
    composerMenu: composerMenuProp,
    setComposerMenu: setComposerMenuProp,
    textareaRef: textareaRefProp,
  } = props;

  /**
   * 语音入口可见性 = 页面能力开关 AND 用户偏好。
   *
   * - `featuresProp.voice` 是页面级准入（team 恒为 false），由`composerExtras` 推导；
   * - `showVoiceInputButton` 是用户级偏好（设置 → 显示 → 语音输入），全局关闭麦克风入口。
   *
   * 两者取交集：任一为false 都不展示入口。
   */
  const showVoiceInputEnabled = useDisplayPreferencesStore((s) => s.showVoiceInputButton);
  const features = useMemo<Required<UnifiedComposerFeatures>>(
    () => ({
      ...DEFAULT_FEATURES,
      ...featuresProp,
      voice: (featuresProp?.voice ?? DEFAULT_FEATURES.voice) && showVoiceInputEnabled,
    }),
    [featuresProp, showVoiceInputEnabled],
  );

  const availableImageRefs = useMemo<ImageEditReferenceArtifact[]>(() => {
    return (imageReferenceArtifactsProp ?? []) as ImageEditReferenceArtifact[];
  }, [imageReferenceArtifactsProp]);

  const [internalInput, setInternalInput] = useState('');
  const [internalAttachmentItems, setInternalAttachmentItems] = useState<AttachmentItem[]>([]);
  const [internalWorkspaceFileItems, setInternalWorkspaceFileItems] = useState<
    WorkspaceFileMentionItem[]
  >([]);
  const [internalComposerMenu, setInternalComposerMenu] = useState<ComposerMenuState>(null);
  const internalTextareaRef = useRef<HTMLTextAreaElement>(null);

  const resolvedInput = inputProp ?? internalInput;
  const resolvedSetInput = setInputProp ?? setInternalInput;
  const resolvedAttachmentItems = attachmentItemsProp ?? internalAttachmentItems;
  const resolvedSetAttachmentItems = setAttachmentItemsProp ?? setInternalAttachmentItems;
  const resolvedWorkspaceFileItems = workspaceFileItemsProp ?? internalWorkspaceFileItems;
  const resolvedSetWorkspaceFileItems = setWorkspaceFileItemsProp ?? setInternalWorkspaceFileItems;
  const resolvedComposerMenu = composerMenuProp ?? internalComposerMenu;
  const resolvedSetComposerMenu = setComposerMenuProp ?? setInternalComposerMenu;
  const resolvedTextareaRef = textareaRefProp ?? internalTextareaRef;
  const resolvedStatsData = useMemo<ComposerStatsData | null>(() => {
    if (statsDataProp) {
      return statsDataProp;
    }
    if (contextUsedTokens === undefined || contextMaxTokens === undefined) {
      return null;
    }
    return {
      totalCostUsd: 0,
      currentRoundCostUsd: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      contextUsedTokens,
      contextMaxTokens,
      contextIsEstimated: contextIsEstimated ?? true,
      messageTurns: 0,
      hiddenMessageCount: 0,
      serverTotalTurnCount: null,
      compactionCount: 0,
      childSessionCount: 0,
      sessionTaskCount: 0,
      totalDurationMs: 0,
      streaming,
    };
  }, [contextIsEstimated, contextMaxTokens, contextUsedTokens, statsDataProp, streaming]);

  const composerState = useUnifiedComposerState({
    sessionId,
    gatewayUrl,
    token,
    currentUserEmail,
    streaming,
    stoppingStream,
    canStopSession,
    stopCapability,
    sessionBusyState,
    providers,
    activeProviderId,
    activeModelId,
    dialogueMode,
    manualAgentId,
    webSearchEnabled,
    thinkingEnabled,
    features,
    imageReferenceArtifacts: availableImageRefs,
    selectedImageReferenceArtifactId: selectedImageRefIdProp ?? null,
    onSubmit,
    onStop,
    stopActiveMessage: () => void onStop(),

    imageGenerationMode: imageGenerationModeProp,
    hasConfiguredImageModel: hasConfiguredImageModelProp,
    imageGenerationBusy: imageGenerationBusyProp,
    imageGenerationPreview: imageGenerationPreviewProp,
    imageGenerationDefaults: imageGenerationDefaultsProp,
    imageModelLabel: imageModelLabelProp,
    imagePluginEnabled: imagePluginEnabledProp,
    toggleImageGenerationMode: toggleImageGenerationModeProp,
    updateImageGenerationDefaults: updateImageGenerationDefaultsProp,

    composerWorkspaceCatalog: composerWorkspaceCatalogProp,
    composerCommandDescriptors: composerCommandDescriptorsProp,

    agentOptions: agentOptionsProp,
    effectiveAgentId: effectiveAgentIdProp,
    defaultAgentLabel: defaultAgentLabelProp,

    input: resolvedInput,
    setInput: resolvedSetInput,
    attachmentItems: resolvedAttachmentItems,
    setAttachmentItems: resolvedSetAttachmentItems,
    workspaceFileItems: resolvedWorkspaceFileItems,
    setWorkspaceFileItems: resolvedSetWorkspaceFileItems,
    searchMentionFiles: searchMentionFilesProp,
    composerMenu: resolvedComposerMenu,
    setComposerMenu: resolvedSetComposerMenu,
    textareaRef: resolvedTextareaRef,
  });

  const {
    input,
    setInput,
    attachmentItems,
    composerMenu,
    setComposerMenu,
    showVoice,
    setShowVoice,
    showModelPicker,
    setShowModelPicker,
    showModelSettings,
    setShowModelSettings,
    textareaRef,
    fileInputRef,
    modelPickerBtnRef,
    modelSettingsBtnRef,
    isBrowsingInputHistory,
    submitPending,
    messageMaxChars,
    messageHardMaxChars,
    agentOptions,
    defaultAgentLabel,
    queuedComposerPreviews,
    hasConfiguredImageModel,
    imageGenerationBusy,
    imageGenerationDefaults,
    imageGenerationMode,
    imageModelLabel,
    imagePluginEnabled,
    toggleImageGenerationMode,
    updateImageGenerationDefaults,
    appendFiles,
    handleFileChange,
    removeAttachment,
    enqueueComposerMessage,
    moveQueuedMessage,
    removeQueuedComposerMessage,
    requestQueuedMessageSteering,
    restoreQueuedComposerMessage,
    handleKeyDown,
    handleInputChange,
    handleInputSelect,
    handlePaste,
    applyComposerSelection,
    sendMessage,
    restoreInputFromHistory,
    slashCommandItems,
    slashHighlightTokens,
    mentionItems,
    mentionSearchState,
    attachedFiles,
  } = composerState;

  const handleOptimizePrompt = useCallback(
    async (text: string): Promise<PromptOptimizerResult> => {
      if (!token) throw new Error('未登录，无法优化提示词。');
      const client = createWorkflowsClient(gatewayUrl);
      return client.optimizePrompt(token, {
        originalPrompt: text,
        context: buildPromptOptimizationContext({
          dialogueMode,
          providerId: activeProviderId,
          providerType: activeProvider?.type,
          modelId: activeModelId,
          input: text,
          imageGenerationMode,
          imageGenerationBackground: imageGenerationDefaults.background,
          imageGenerationOutputFormat: imageGenerationDefaults.outputFormat,
          imageGenerationQuality: imageGenerationDefaults.quality,
          imageGenerationSize: imageGenerationDefaults.size,
          webSearchEnabled,
          thinkingEnabled,
          reasoningEffort,
          attachmentCount: attachmentItems.length,
          hasAgentOverride: manualAgentId.trim().length > 0,
          hasSlashCommands: features.slashCommands,
          hasMentions: features.mentions,
          hasSelectedImageReference: Boolean(selectedImageRefIdProp),
        }),
        targetAudience: 'AI助手',
        candidateCount: 3,
      });
    },
    [
      activeModelId,
      activeProvider?.type,
      activeProviderId,
      attachmentItems.length,
      dialogueMode,
      features.mentions,
      features.slashCommands,
      gatewayUrl,
      imageGenerationDefaults.background,
      imageGenerationDefaults.outputFormat,
      imageGenerationDefaults.quality,
      imageGenerationDefaults.size,
      imageGenerationMode,
      manualAgentId,
      reasoningEffort,
      selectedImageRefIdProp,
      thinkingEnabled,
      token,
      webSearchEnabled,
    ],
  );

  const handleEvaluatePrompt = useCallback(
    async (text: string): Promise<PromptEvaluationResponse> => {
      if (!token) throw new Error('未登录，无法评估提示词。');
      const client = createWorkflowsClient(gatewayUrl);
      return client.evaluatePrompt(token, {
        type: 'prompt-only',
        workspacePrompt: text,
      });
    },
    [gatewayUrl, token],
  );

  const composerVariant = props.variant;

  // 图片预览按 id 取文件，避免把「两个数组同序同长」的隐式契约复制到 ChatComposer。
  const attachmentFilesById = useMemo(
    () => buildAttachmentFileMap(attachmentItems, attachedFiles),
    [attachmentItems, attachedFiles],
  );

  // 供 @ 菜单区分「工作区没有文件」与「查询无匹配文件」两种空状态。
  const hasWorkspaceFiles =
    mentionSearchState.hasAnyEntries || resolvedWorkspaceFileItems.length > 0;

  useEffect(() => {
    onCompanionActivityChange?.({
      attachedCount: attachmentItems.length,
      queuedCount: queuedComposerPreviews.length,
      showVoice,
    });
  }, [attachmentItems.length, onCompanionActivityChange, queuedComposerPreviews.length, showVoice]);

  useEffect(() => {
    onQueuedMessagesChange?.(queuedComposerPreviews);
  }, [onQueuedMessagesChange, queuedComposerPreviews]);

  return (
    <>
      {latestGeneratedImageResult && artifactsWorkspaceHref && (
        <ChatImageGenerationResultStrip
          artifactId={latestGeneratedImageResult.artifactId}
          artifactTitle={latestGeneratedImageResult.artifactTitle}
          modelLabel={latestGeneratedImageResult.modelLabel}
          onContinueEditing={onContinueEditingImage ?? (() => undefined)}
          onOpenArtifactsWorkspace={onNavigateToArtifacts ?? (() => undefined)}
        />
      )}

      <ChatComposer
        messageMaxChars={messageMaxChars}
        messageHardMaxChars={messageHardMaxChars}
        variant={composerVariant}
        editorMode={editorMode}
        activeProviderId={activeProviderId}
        activeProviderName={activeProvider?.name}
        activeProviderType={activeProvider?.type}
        showModelPickerButton={features.modelPicker}
        showModelSettingsButton={features.modelSettings}
        showWebSearchButton={features.webSearch}
        showImageGenerationButton={features.imageGen}
        showVoiceButton={features.voice}
        showAttachmentButton={features.attachments}
        activeModelTooltip={activeModelTooltip}
        activeModelLabel={(activeModelOption?.label ?? activeModelId) || undefined}
        reasoningEffort={reasoningEffort}
        modelPickerRef={modelPickerBtnRef}
        modelSettingsRef={modelSettingsBtnRef}
        showModelPicker={showModelPicker}
        showModelSettings={showModelSettings}
        activeModelSupportsThinking={inferSupportsThinking(
          activeProvider?.type,
          activeModelOption?.id ?? activeModelId,
          activeModelOption?.supportsThinking === true,
        )}
        hasConfiguredImageModel={hasConfiguredImageModel}
        imageGenerationBusy={imageGenerationBusy}
        imageGenerationPreview={imageGenerationPreviewProp}
        imageGenerationDefaults={imageGenerationDefaults}
        imageGenerationMode={imageGenerationMode}
        imageModelLabel={imageModelLabel}
        imagePluginEnabled={imagePluginEnabled}
        imageReferenceArtifacts={imageReferenceArtifactsProp}
        webSearchEnabled={webSearchEnabled}
        thinkingEnabled={thinkingEnabled}
        input={input}
        canStopSession={canStopSession}
        stopCapability={stopCapability}
        sessionBusyState={sessionBusyState}
        streaming={streaming}
        stoppingStream={stoppingStream}
        attachedFiles={attachedFiles}
        attachmentFilesById={attachmentFilesById}
        attachmentItems={attachmentItems}
        queuedMessages={features.queuedMessages ? queuedComposerPreviews : undefined}
        submitPending={submitPending}
        showVoice={showVoice}
        composerMenu={composerMenu}
        slashCommandItems={features.slashCommands ? slashCommandItems : []}
        slashHighlightTokens={features.slashCommands ? slashHighlightTokens : []}
        mentionItems={features.mentions ? mentionItems : []}
        hasWorkspaceFiles={hasWorkspaceFiles}
        mentionLoading={mentionSearchState.loading}
        mentionError={mentionSearchState.error}
        onRefreshMention={mentionSearchState.refresh}
        textareaRef={textareaRef}
        fileInputRef={fileInputRef}
        onFileChange={handleFileChange}
        onInputChange={handleInputChange}
        onInputSelect={handleInputSelect}
        onInputPaste={handlePaste}
        onKeyDown={handleKeyDown}
        onRemoveAttachment={removeAttachment}
        onApplyComposerSelection={applyComposerSelection}
        onComposerHover={(index) =>
          setComposerMenu((prev) => (prev ? { ...prev, selectedIndex: index } : prev))
        }
        onToggleVoice={() => setShowVoice((v) => !v)}
        // 面板内的 × 用「置 false」而不是 toggle：收起面板必须是幂等动作，
        // 否则一旦宿主状态与渲染不同步（或同帧内触发两次），关闭会变成重新打开。
        onCloseVoice={() => setShowVoice(false)}
        onVoiceTranscript={(text) => {
          setInput((prev) => (prev.trim() ? `${prev.trimEnd()}\n${text}` : text));
          setShowVoice(false);
        }}
        onVoiceRecordingComplete={(blob) => appendFiles([createVoiceRecordingFile(blob)])}
        onQueueMessage={
          features.queuedMessages
            ? (overrideText) => void enqueueComposerMessage(overrideText)
            : undefined
        }
        onMoveQueuedMessage={features.queuedMessages ? moveQueuedMessage : undefined}
        onRemoveQueuedMessage={removeQueuedComposerMessage}
        onRestoreQueuedMessage={restoreQueuedComposerMessage}
        onSteerQueuedMessage={
          features.queuedMessageSteering ? (id) => void requestQueuedMessageSteering(id) : undefined
        }
        steerDisabledHint={
          sessionBusyState === 'paused'
            ? '会话正在等待你的审批 / 回答，处理完后会在下一个步骤发出'
            : undefined
        }
        onSend={(overrideText) => void sendMessage(overrideText)}
        onStop={() => void onStop()}
        onRequestFiles={() => fileInputRef.current?.click()}
        onToggleModelPicker={() => setShowModelPicker((v) => !v)}
        onToggleModelSettings={() => setShowModelSettings((v) => !v)}
        onToggleImageGenerationMode={toggleImageGenerationMode}
        onSelectImageReferenceArtifactId={onSelectImageReferenceArtifactId}
        onToggleWebSearch={onToggleWebSearch}
        onUpdateImageGenerationDefaults={updateImageGenerationDefaults}
        selectedImageReferenceArtifactId={selectedImageRefIdProp}
        agentOptions={features.agentSwitch ? agentOptions : []}
        manualAgentId={manualAgentId}
        defaultAgentLabel={defaultAgentLabel}
        isBrowsingInputHistory={isBrowsingInputHistory}
        onChangeManualAgentId={onManualAgentChange}
        onClearManualAgentId={onClearManualAgentId}
        onEditPreviousUserMessage={onEditPreviousUserMessage}
        onRestoreInputFromHistory={restoreInputFromHistory}
        onOptimizePrompt={features.promptOptimize && token ? handleOptimizePrompt : undefined}
        onEvaluatePrompt={features.promptOptimize && token ? handleEvaluatePrompt : undefined}
        onDropFiles={appendFiles}
        onReplaceInput={(nextValue: string) => setInput(nextValue)}
        statsData={resolvedStatsData}
        placeholder={props.placeholder}
        // 档位直通：控件自身负责「首次开启免审批」的内联确认，这里不再做布尔适配。
        permissionModeControl={
          features.permissionMode && onPermissionModeChange ? (
            // key 绑定会话：切换会话即重挂载控件，使「首次开启免审批」的确认重新询问。
            <ComposerPermissionModeSelect
              key={sessionId ?? 'draft'}
              value={permissionMode}
              onChange={onPermissionModeChange}
              disabled={yoloModeDisabledReason !== undefined}
              disabledReason={yoloModeDisabledReason}
            />
          ) : undefined
        }
        composerRightSlot={props.composerRightSlot}
        composerFooterSlot={props.composerFooterSlot}
        gatewayUrl={gatewayUrl}
        snippetsToken={token}
        onInsertAtCursor={(text: string) => {
          const textarea = textareaRef.current;
          if (!textarea) {
            setInput((prev) => prev + text);
            return;
          }
          const start = textarea.selectionStart ?? 0;
          const end = textarea.selectionEnd ?? 0;
          setInput((prev) => {
            const before = prev.slice(0, start);
            const after = prev.slice(end);
            return before + text + after;
          });
          // Restore cursor position after the inserted text
          requestAnimationFrame(() => {
            textarea.selectionStart = start + text.length;
            textarea.selectionEnd = start + text.length;
            textarea.focus();
          });
        }}
      />

      {features.modelPicker && showModelPicker && (
        <ModelPicker
          providers={providers}
          activeProviderId={activeProviderId}
          activeModelId={activeModelId}
          anchorRef={modelPickerBtnRef}
          onSelect={async (pid: string, mid: string) => {
            setShowModelPicker(false);
            if (onModelSelect) {
              await onModelSelect(pid, mid);
            }
          }}
          onRefresh={onRefreshProviders}
          refreshing={providersRefreshing}
          onClose={() => setShowModelPicker(false)}
        />
      )}

      {features.modelSettings && (
        <ModelSettingsPopover
          anchorRef={modelSettingsBtnRef}
          open={showModelSettings}
          onClose={() => setShowModelSettings(false)}
          modelLabel={(activeModelOption?.label ?? activeModelId) || '当前模型'}
          providerType={activeProvider?.type}
          modelId={activeModelOption?.id ?? activeModelId}
          supportsThinking={inferSupportsThinking(
            activeProvider?.type,
            activeModelOption?.id ?? activeModelId,
            activeModelOption?.supportsThinking === true,
          )}
          canConfigureThinking={activeModelCanConfigureThinking ?? false}
          reasoningOptions={activeModelOption?.reasoningOptions}
          contextWindow={activeModelOption?.contextWindow}
          contextWindowOverride={activeModelOption?.contextWindowOverride}
          onChangeContextWindowOverride={onContextWindowOverrideChange}
          supportsTools={activeModelOption?.supportsTools}
          supportsVision={activeModelOption?.supportsVision}
          thinkingEnabled={thinkingEnabled}
          reasoningEffort={reasoningEffort}
          onChangeThinkingEnabled={onThinkingEnabledChange}
          onChangeReasoningEffort={onReasoningEffortChange}
          fastEnabled={fastEnabled ?? false}
          onFastToggle={onFastModeToggle}
        />
      )}
    </>
  );
}
