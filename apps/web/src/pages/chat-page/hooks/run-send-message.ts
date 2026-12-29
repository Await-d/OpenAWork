/**
 * `sendMessage` 的逻辑体（P4b 原样搬家）。
 *
 * `ChatPage` 保留原位 `async function sendMessage` 声明（维持函数提升，供其前的
 * 依赖数组引用），并在函数体内构造 deps —— 调用时才求值，无 TDZ、无顺序变化。
 */

import { createStreamDeltaBatch } from './stream-delta-batch.js';
import {
  confirmFinalRoundPersisted,
  hasRenderableRoundContent,
  shouldRequestFinalRoundConfirmation,
} from './final-round-confirmation.js';
import { reconcileToolSettlement } from './tool-settlement-reconciliation.js';
import { createStreamFrameController } from '../../../components/conversation-runtime/stream/stream-frame-controller.js';
import type { StreamFrameHandle } from '../../../components/conversation-runtime/stream/stream-frame-controller.js';
import { toast } from '../../../components/common/feedback/ToastNotification.js';
import { makeOrderedMessageId } from '../../../components/conversation-runtime/messages/ordered-id.js';
import type { RightPanelTabId } from '../panels/right-panel-tabs.js';
import {
  applyPermissionDecisionToLocalAssistantMessages,
  applyToolResultToLocalAssistantMessages,
  dismissPermissionEventMessage,
  hasActivePendingPermissionRequest,
  matchClientSlashCommand,
  matchServerSlashCommand,
  parseToolCallInputText,
  reconcileSnapshotChatMessages,
  sanitizeComposerPlainText,
  upsertPermissionEventMessage,
} from '../../../components/conversation-runtime/messages/support.js';
import type {
  AssistantTraceToolCall,
  ChatMessage,
  ChatMessagePart,
  ReasoningEffort,
} from '../../../components/conversation-runtime/messages/support.js';
import { shouldShowRunEventInTranscript } from '../../../components/conversation-runtime/messages/transcript-visibility.js';
import { isAutoAcceptEnabled } from '../../../components/conversation-runtime/session/permission-auto-respond.js';
import { createRoundAssistantRequestId } from '../../../components/conversation-runtime/stream/round-request-id.js';
import {
  hasGatewayAdvancedRound,
  resolveNextRoundIndex,
  shouldStartNewRound,
} from '../../../components/conversation-runtime/stream/stream-round-boundary.js';
import { mergeChatBackendUsageSnapshot } from '../../../components/conversation-runtime/stream/stream-usage.js';
import type { ChatBackendUsageSnapshot } from '../../../components/conversation-runtime/stream/stream-usage.js';
import {
  applyToolProgressToStreamingSegment,
  markStreamingReasoningSegmentEnded,
  settleRunningToolSegments,
  upsertStreamingToolSegment,
} from '../../../components/conversation-runtime/stream/streaming-segments.js';
import {
  buildStreamingThinkingChunkDeliveryKey,
  markStreamingThinkingChunkEnded,
} from '../../../components/conversation-runtime/stream/streaming-thinking.js';
import type { StreamingThinkingBlock } from '../../../components/conversation-runtime/stream/streaming-thinking.js';
import type { UseSessionTerminalsResult } from '../../../components/conversation-runtime/terminals/use-session-terminals.js';
import {
  formatGatewayStreamErrorMessage,
  useGatewayClient,
} from '../../../hooks/gateway/useGatewayClient.js';
import { DEFAULT_MESSAGE_HARD_MAX_CHARS } from '../../../hooks/use-message-limits.js';

import type {
  ChatSettingsModel,
  ChatSettingsProvider,
} from '../../../utils/chat/chat-session-defaults.js';
import { logger } from '../../../utils/log/logger.js';
import { resolveStreamTerminalStatus } from '../state/resolve-stream-terminal-status.js';
import { replyPermissionRequest } from '../../../utils/permission/permission-reply.js';
import {
  requestCurrentSessionRefresh,
  requestSessionListRefresh,
} from '../../../utils/session/session-list-events.js';
import { notifyQueuedMessageSendRejected } from '../../../utils/chat/composer-queue-events.js';
import { useRunAcceptedStore } from '../../../stores/chat/run-accepted.js';
import { prepareStandardChatSendInput } from '../../../utils/chat/prepare-standard-chat-send-input.js';
import { deleteQueuedComposerFiles } from '.././conversation/composer/queued-composer-file-store.js';
import { startStandardChatStream } from '.././conversation/composer/start-standard-chat-stream.js';
import {
  applySessionChildRuntimeEvent,
  applyTaskUpdateRuntimeEvent,
} from '.././conversation/render/apply-session-runtime-event.js';
import { applyStreamUserMessage } from '.././conversation/render/apply-stream-user-message.js';
import {
  applyStreamToolProgress,
  applyStreamToolResult,
} from '.././conversation/render/apply-stream-tool-event.js';
import { buildStreamAssistantTrace } from '.././conversation/render/build-stream-assistant-trace.js';
import {
  isImmediatelyRenderableStructuredContent,
  prepareSessionRecoveryState,
} from '.././conversation/render/chat-page-utils.js';
import type { LiveToolCallState } from '.././conversation/render/chat-page-utils.js';
import { commitStreamingRound } from '.././conversation/render/commit-streaming-round.js';
import { detectTerminalDevServer } from '.././conversation/render/detect-terminal-dev-server.js';
import { finalizeStreamMessage } from '.././conversation/render/finalize-stream-message.js';
import { handlePendingInteractionEvent } from '.././conversation/render/handle-pending-interaction-event.js';
import type { ImageEditReferenceArtifact } from '.././conversation/render/image-edit-reference-artifacts.js';
import { shouldSendExplicitStreamModelSelection } from '.././conversation/settings/model-selection-source.js';
import type { ModelSelectionSource } from '.././conversation/settings/model-selection-source.js';
import { resolveChatThinkingRequest } from '../../../utils/chat/resolve-chat-thinking-request.js';
import type { EnsuredSession } from './run-ensure-session.js';
import { runPreStreamCommand } from './run-pre-stream-command.js';
import type { SessionImageGenerationResponse } from '.././hooks/use-chat-image-generation.js';
import type { DialogueMode } from '../../../utils/chat/dialogue-mode.js';
import {
  applyChatRightPanelChunk,
  applyChatRightPanelEvent,
  clearResolvedPendingPermissionToolCalls,
  startChatRightPanelRun,
} from '.././state/chat-stream-state.js';
import type { ChatRightPanelState } from '.././state/chat-stream-state.js';
import type {
  CommandDescriptor,
  CommandResultCard,
  InputImageContent,
  PendingPermissionRequest,
  RunEvent,
  StreamThinkingChunk,
  UpstreamRouteDescriptor,
  UpstreamStreamSummary,
} from '@openAwork/shared';
import type { AttachmentItem } from '@openAwork/shared-ui';
import {
  createComposerQueueClient,
  createMessageLimitsClient,
  createPendingPermissionRequestSnapshot,
  createClientErrorReporter,
  createRandomUuid,
  createSessionsClient,
  dedupePendingPermissionRequests,
  isClientSyntheticStreamErrorCode,
} from '@openAwork/web-client';
import type { PendingQuestionRequest, Session, SessionTask } from '@openAwork/web-client';

import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react';

export {
  cleanupConsumedQueuedMessage,
  reEnqueueRejectedQueuedMessage,
} from './run-send-message-queue-helpers.js';
import {
  cleanupConsumedQueuedMessage,
  reEnqueueRejectedQueuedMessage,
} from './run-send-message-queue-helpers.js';

export interface SendMessageDeps {
  readonly activeModelOption: ChatSettingsModel | undefined;
  readonly activeProvider: ChatSettingsProvider | undefined;
  readonly activeSessionRef: MutableRefObject<string | null>;
  readonly appendAssistantEventMessages: (
    events: RunEvent[],
    options?: { excludeCompaction?: boolean | undefined } | undefined,
  ) => void;
  readonly appendCommandCard: (card: CommandResultCard) => void;
  readonly appendImageGenerationSummaryMessage: (input: {
    artifactTitle: string;
    messageSummary: string;
    modelId: string;
    providerId: string;
    revisedPrompt: string | null;
    sourcePrompt: string;
  }) => void;
  readonly bumpCompanionPanelSignal: () => void;
  readonly client: ReturnType<typeof useGatewayClient>;
  readonly composerCommandDescriptors: CommandDescriptor[];
  readonly currentAssistantStreamMessageIdRef: MutableRefObject<string | null>;
  readonly currentSessionId: string | null;
  readonly devServerDetectedTerminalIdsRef: RefObject<Set<string>>;
  readonly dialogueMode: DialogueMode;
  readonly effectiveAgentId: string | undefined;
  readonly effectiveModelId: string;
  readonly effectiveProviderId: string;
  readonly ensureSession: () => Promise<EnsuredSession>;
  readonly gatewayUrl: string;
  readonly generateImageForSession: (params: {
    inputArtifacts?:
      | { artifactId: string; fileName?: string | undefined; mimeType?: string | undefined }[]
      | undefined;
    prompt: string;
    sessionId: string;
  }) => Promise<SessionImageGenerationResponse>;
  readonly hasConfiguredImageModel: boolean;
  readonly imageGenerationBusy: boolean;
  readonly imageGenerationMode: boolean;
  readonly imageModelLabel: string;
  readonly isFollowingRef: MutableRefObject<boolean>;
  readonly loadCurrentSessionSnapshot: (
    targetSessionId: string,
    options?:
      | {
          expectedSessionViewEpoch?: number | undefined;
          messageLimit?: number | undefined;
          /** 观察服务端视图；收尾确认用（见 `final-round-confirmation`）。 */
          onSnapshot?: ((messages: ChatMessage[]) => void) | undefined;
          replaceMessages?: boolean | undefined;
          signal?: AbortSignal | undefined;
          since?: number | undefined;
        }
      | undefined,
  ) => Promise<void>;
  readonly loadPendingQuestionForSession: (
    targetSessionId: string,
    requestId: string,
  ) => Promise<void>;
  readonly prefersReducedMotion: boolean;
  readonly queuedComposerScope: string | null;
  readonly reasoningEffort: ReasoningEffort;
  readonly remoteSessionBusyState: 'running' | 'paused' | null;
  readonly resetStreamState: () => void;
  readonly resolveAssistantCapabilityKind: (toolName: string) => AssistantTraceToolCall['kind'];
  readonly rightOpenRef: MutableRefObject<boolean>;
  readonly scheduleStreamReveal: (opts: { prefersReducedMotion: boolean }) => void;
  readonly scrollToBottom: (
    behavior?: ScrollBehavior | undefined,
    align?: 'center' | 'latest-edge' | undefined,
  ) => void;
  readonly selectedImageEditReferenceArtifact: ImageEditReferenceArtifact | null;
  readonly sessionModelSelectionSourceRef: RefObject<ModelSelectionSource | null>;
  readonly sessionModesHydrated: boolean;
  readonly sessionTerminals: UseSessionTerminalsResult;
  readonly setActiveStreamFirstTokenLatencyMs: Dispatch<SetStateAction<number | null>>;
  readonly setActiveStreamRoundStartedAt: Dispatch<SetStateAction<number | null>>;
  readonly setActiveStreamStartedAt: Dispatch<SetStateAction<number | null>>;
  readonly openBrowserPreview: (url: string, mode?: 'newTab' | 'currentTab') => void;
  readonly setChildSessions: Dispatch<SetStateAction<Session[]>>;
  readonly setHasPendingFollowContent: Dispatch<SetStateAction<boolean>>;
  readonly setInput: Dispatch<SetStateAction<string>>;
  readonly setLatestGeneratedImageResult: Dispatch<
    SetStateAction<{ artifactId: string; artifactTitle: string; modelLabel: string } | null>
  >;
  readonly setLatestUpstreamSummary: Dispatch<SetStateAction<UpstreamStreamSummary | null>>;
  readonly setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  readonly setPendingPermissions: Dispatch<SetStateAction<PendingPermissionRequest[]>>;
  readonly setPendingQuestions: Dispatch<SetStateAction<PendingQuestionRequest[]>>;
  readonly setReportedStreamUsage: Dispatch<SetStateAction<ChatBackendUsageSnapshot | null>>;
  readonly setRightOpen: (value: boolean | ((prev: boolean) => boolean)) => void;
  readonly setRightPanelState: Dispatch<SetStateAction<ChatRightPanelState>>;
  readonly setRightTab: Dispatch<SetStateAction<RightPanelTabId>>;
  readonly setSessionReloadNonce: Dispatch<SetStateAction<number>>;
  readonly setSessionStateStatus: Dispatch<
    SetStateAction<'idle' | 'running' | 'paused' | null | undefined>
  >;
  readonly setSessionTasks: Dispatch<SetStateAction<SessionTask[]>>;
  readonly setShowScrollToBottom: Dispatch<SetStateAction<boolean>>;
  readonly setStoppingStream: Dispatch<SetStateAction<boolean>>;
  readonly setStreamBuffer: Dispatch<SetStateAction<string>>;
  readonly setStreamError: (action: SetStateAction<string | null>) => void;
  readonly setStreamThinkingBlocks: Dispatch<SetStateAction<StreamingThinkingBlock[]>>;
  readonly setStreamThinkingBuffer: Dispatch<SetStateAction<string>>;
  readonly setStreaming: Dispatch<SetStateAction<boolean>>;
  readonly setStreamingSegments: Dispatch<SetStateAction<ChatMessagePart[]>>;
  readonly streamFrameHandleRef: MutableRefObject<StreamFrameHandle | null>;
  readonly streamBufferRef: MutableRefObject<string>;
  readonly streamThinkingBlocksRef: MutableRefObject<StreamingThinkingBlock[]>;
  readonly streamingSegmentsRef: MutableRefObject<ChatMessagePart[]>;
  readonly stoppingStreamRef: MutableRefObject<boolean>;
  readonly streamRevealNextAllowedAtRef: MutableRefObject<number>;
  readonly streamRevealTargetCodePointsRef: MutableRefObject<string[]>;
  readonly streamRevealTargetRef: MutableRefObject<string>;
  readonly streamRevealVisibleCodePointCountRef: MutableRefObject<number>;
  readonly streamRevealVisibleRef: MutableRefObject<string>;
  readonly streaming: boolean;
  readonly streamingRef: MutableRefObject<boolean>;
  readonly thinkingEnabled: boolean;
  readonly token: string | null;
  readonly webSearchEnabled: boolean;
  readonly yoloMode: boolean;
  readonly INITIAL_TURN_LIMIT: 10;
}

export async function runSendMessage(
  deps: SendMessageDeps,
  overrideText?: string,
  options?: {
    existingInputParts?: InputImageContent[];
    forcedSessionId?: string;
    queuedAttachmentItems?: AttachmentItem[];
    queuedFiles?: File[];
    queuedMessageId?: string;
  },
): Promise<boolean> {
  const {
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
    remoteSessionBusyState,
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
    openBrowserPreview,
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
  } = deps;

  const sourceInput = sanitizeComposerPlainText(overrideText ?? '');
  const effectiveFiles = options?.queuedFiles ?? [];
  const trimmedSourceInput = sourceInput.trim();
  const matchedClientCommand =
    effectiveFiles.length === 0
      ? matchClientSlashCommand(trimmedSourceInput, composerCommandDescriptors)
      : null;
  const matchedServerCommand =
    effectiveFiles.length === 0
      ? matchServerSlashCommand(trimmedSourceInput, composerCommandDescriptors)
      : null;
  if (
    (!trimmedSourceInput && (imageGenerationMode || effectiveFiles.length === 0)) ||
    // streamingRef 兜住「流已开、streaming 状态尚未提交」的窗口:只看 state 会漏判,
    // 第二次发送会再起一个流,被网关单飞锁拒成 SESSION_ALREADY_RUNNING。
    //
    // 只拦 `running`:那才是网关真的持有单飞锁的形态。`paused`（等待权限审批 / 等待
    // 回答问题）时暂停流已收尾并释放了锁，用户可以直接继续发消息——这正是本轮
    // 「等待交互不再阻塞输入」的落点。审批 / 回答随后提交时会排队等待这一轮让出执行权
    // （见 stream-runtime 的 waitForSessionStreamSlot），不会出现「点了没反应」。
    ((streaming || streamingRef.current || remoteSessionBusyState === 'running') &&
      !matchedServerCommand &&
      !matchedClientCommand) ||
    imageGenerationBusy
  ) {
    return false;
  }
  const requestOriginSessionId = activeSessionRef.current;
  setStreamError(null);
  let text = trimmedSourceInput;
  /**
   * 回填待发队列时用的**原文**。
   *
   * `text` 在 `prepareStandardChatSendInput` 之后会被改写（非图片附件会追加一段摘要行，
   * `appendAttachmentSummary` **没有幂等保护**）。入队若用改写后的版本，重发时会再走一次
   * 同一条准备流程 → 摘要行叠加成两份、三份。队列是「待重放的用户意图」，必须存原文。
   */
  const replayText = trimmedSourceInput;

  // 起流前的三类输入（内置 client 命令 / 图片生成 / 服务端命令）由独立模块处理：
  // 它们都不是聊天消息，各自提前返回，永远走不到下面的流式代码。
  const preStreamCommandResult = await runPreStreamCommand({
    activeSessionRef,
    appendAssistantEventMessages,
    appendCommandCard,
    appendImageGenerationSummaryMessage,
    bumpCompanionPanelSignal,
    currentSessionId,
    effectiveFiles,
    ensureSession,
    forcedSessionId: options?.forcedSessionId,
    gatewayUrl,
    generateImageForSession,
    hasConfiguredImageModel,
    imageGenerationMode,
    imageModelLabel,
    matchedClientCommand,
    matchedServerCommand,
    openBrowserPreview,
    overrideText,
    queuedComposerScope,
    queuedMessageId: options?.queuedMessageId,
    requestOriginSessionId,
    requestSessionListRefresh,
    selectedImageEditReferenceArtifact,
    setInput,
    setLatestGeneratedImageResult,
    setMessages,
    setRightOpen,
    setRightPanelState,
    setRightTab,
    setSessionReloadNonce,
    setStreamError,
    text,
    token,
  });
  if (preStreamCommandResult !== undefined) {
    return preStreamCommandResult;
  }

  let ensuredSession: EnsuredSession;
  try {
    ensuredSession = options?.forcedSessionId
      ? { sessionId: options.forcedSessionId }
      : await ensureSession();
  } catch (err) {
    logger.error('session create failed', err);
    if (activeSessionRef.current === requestOriginSessionId) {
      resetStreamState();
      setStreamError(err instanceof Error ? err.message : '会话创建失败');
    }
    return false;
  }

  const { sessionId: sid, newSessionModel } = ensuredSession;
  if (activeSessionRef.current !== sid) {
    return false;
  }

  let preparedStandardInput: Awaited<ReturnType<typeof prepareStandardChatSendInput>>;
  try {
    preparedStandardInput = await prepareStandardChatSendInput({
      ...(options?.existingInputParts ? { existingInputParts: options.existingInputParts } : {}),
      files: effectiveFiles,
      gatewayUrl,
      sessionId: sid,
      text,
      token,
    });
    const limits = await createMessageLimitsClient(gatewayUrl).read(token ?? '');
    // `maxChars` 是「内联上限」：超过它的正文会在网关落库时自动转成工作区文件索引
    // （模型只看到索引），因此这里不再按 `maxChars` 拒绝；只有硬上限仍不可发送。
    const hardMaxChars = limits.hardMaxChars ?? DEFAULT_MESSAGE_HARD_MAX_CHARS;
    if (preparedStandardInput.text.length > hardMaxChars) {
      const message = `消息（含附件摘要）超过最大可发送字符数 ${hardMaxChars.toLocaleString()}，请缩短文本或移除附件后重试。内容已保留。`;
      setStreamError(message);
      toast(message, 'warning');
      return false;
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : '请求失败';
    const message = `发送前准备或读取消息字符上限失败：${detail}。内容已保留，请重试。`;
    setStreamError(message);
    toast(message, 'error');
    return false;
  }
  if (activeSessionRef.current !== sid || streamingRef.current) return false;
  text = preparedStandardInput.text;
  const { requestInputParts, localRequestInputParts } = preparedStandardInput;

  const { displayMessageForStream, requestStartedAt, requestText, userMessageId } =
    startStandardChatStream({
      currentAssistantStreamMessageIdRef,
      // 发送消息 = 用户明确回到最新：清除中断并把视口落到底部（与回底按钮同一原语）。
      requestReturnToLatest: () => scrollToBottom('auto', 'latest-edge'),
      ...(localRequestInputParts ? { localRequestInputParts } : {}),
      // 标准发送同样是「消费成功」出口:必须把服务端队列记录一起删掉。
      // 只清本地附件而留下网关记录时,条目会在下一次水合时复活并被再发一遍;那条重发
      // 往往撞在会话仍在运行的窗口上,被单飞锁拒成 SESSION_ALREADY_RUNNING——用户看到
      // 的就是「当前会话已有请求正在运行。」
      onQueuedMessageConsumed: () =>
        cleanupConsumedQueuedMessage({
          gatewayUrl,
          queuedComposerScope,
          queuedMessageId: options?.queuedMessageId,
          sessionId: sid,
          token,
        }),
      ...(requestInputParts ? { requestInputParts } : {}),
      setActiveStreamFirstTokenLatencyMs,
      setActiveStreamStartedAt,
      setHasPendingFollowContent,
      setMessages,
      setReportedStreamUsage,
      setSessionStateStatus,
      setShowScrollToBottom,
      setStoppingStream,
      setStreamBuffer,
      setStreamThinkingBlocks,
      setStreamThinkingBuffer,
      setStreaming,
      stoppingStreamRef,
      streamRevealNextAllowedAtRef,
      streamRevealTargetCodePointsRef,
      streamRevealTargetRef,
      streamRevealVisibleCodePointCountRef,
      streamRevealVisibleRef,
      streamingRef,
      text,
    });
  // 第 1 轮的起点 = 请求起点；后续轮次由 `closeRoundIfGatewayAdvanced` 推进。
  setActiveStreamRoundStartedAt(requestStartedAt);
  const liveToolCalls = new Map<string, LiveToolCallState>();
  /**
   * 已随某轮提交进 messages 的 `toolCallId`（**同步真相**，不能读 React state：
   * `setMessages` 是异步提交，同一事件回调里读不到刚提交的那条消息）。
   *
   * 用途见 `applyStreamToolResult` 的同名参数：审批通过后的续跑、`done` 之后迟到的
   * `tool_result` 都属于「已提交轮次的结果」，它们的归属是那条历史消息，不能在
   * 当前（下一轮）的 segments 里插占位段——否则界面上会多出一条只有工具卡、服务端
   * 并不存在的幽灵消息，且位置落在后续正文之后（刷新走快照所以看不到）。
   *
   * 每次轮次提交后把该轮的工具 id 写入；`runSendMessage` 每次调用新建一份，
   * 历史轮次（本次请求之前）的结果不会再来，无需预填。
   */
  const committedToolCallIds = new Set<string>();
  let streamTerminalized = false;
  // 首轮沿用建会话时的选型，不再读取点击发送时可能尚未加载默认值的快照。
  const requestModelId = newSessionModel?.modelId ?? effectiveModelId;
  const requestProviderId = (newSessionModel?.providerId ?? effectiveProviderId) || undefined;
  const requestModelLabel = newSessionModel
    ? newSessionModel.modelLabel || requestModelId || undefined
    : (activeModelOption?.label ?? requestModelId) || undefined;
  /**
   * 首轮**必须**显式透传建会话时的选型，不能交给 `shouldSendExplicitStreamModelSelection`
   * 的通用判定。
   *
   * 那个判定依赖两个此刻已经不可靠的输入：① `sessionModelSelectionSourceRef`——
   * `runEnsureSession` 里 `navigate('/chat/<id>')` 之后，会话切换 effect
   * （`run-chat-session-switch-effect.ts` 的进入会话分支）会把它清成 `null`；而本函数
   * 在 `ensureSession()` 之后还有两次 await（附件准备 + `/settings/message-limits` 的
   * 真实 fetch），React 必然已 flush 那个 effect。② `sessionModesHydrated` 是发送那一刻
   * 的闭包值，欢迎页恒为 `false`（`setSessionModesHydrated(true)` 在 `runEnsureSession`
   * 内部，改不到本闭包）。
   *
   * 两者叠加 → 判定落到 false → 首条消息以 `model: 'default'` 发出且**不带 providerId**，
   * 网关只能按「会话 metadata → chat 默认 → `AI_DEFAULT_MODEL`/`gpt-4o`」兜底，
   * 于是实际模型与输入框显示的可能毫无关系（用户没配那个 provider 就直接报错）。
   *
   * `newSessionModel` 是刚创建会话的服务端确认值，一定有效，且只在首条消息上存在。
   * 只有同时带上 `providerId` 才能让网关 `hasExplicitRequestSelection` 成立、
   * 走 `honorRequestedModel`，从而避免被静默替换成另一个模型。
   */
  const shouldSendExplicitSelection =
    newSessionModel !== undefined ||
    shouldSendExplicitStreamModelSelection(sessionModelSelectionSourceRef.current, {
      sessionModesHydrated,
      effectiveModelId: requestModelId,
    });
  const requestAgentId = effectiveAgentId || undefined;

  const buildAssistantTraceMessage = (
    messageId: string,
    textContent: string,
    finalStatus?: 'completed' | 'error' | 'cancelled' | 'paused',
  ) =>
    buildStreamAssistantTrace({
      accumulatedThinkingBlocks,
      finalStatus,
      messageId,
      resolveAssistantCapabilityKind,
      textContent,
      toolCalls: liveToolCalls,
    });

  let accumulated = '';
  let accumulatedThinking = '';
  let accumulatedThinkingBlocks: StreamingThinkingBlock[] = [];
  // Ordered, wire-faithful segment list — kept alongside the legacy
  // accumulated* buffers so existing flows (thinking duration extraction,
  // stream-reveal, etc.) keep working while the UI now reads `parts`
  // straight from this list. Reset on round boundaries / cancel / done.
  let accumulatedSegments: ChatMessagePart[] = [];
  const reasoningSegmentMeta = new Map<string, { blockKey: string }>();
  const deltaBatch = createStreamDeltaBatch();
  const drainStreamDeltas = () => {
    const next = deltaBatch.drain(
      {
        segments: accumulatedSegments,
        thinkingBlocks: accumulatedThinkingBlocks,
        thinking: accumulatedThinking,
      },
      reasoningSegmentMeta,
    );
    accumulatedSegments = next.segments;
    accumulatedThinkingBlocks = next.thinkingBlocks;
    accumulatedThinking = next.thinking;
  };
  const syncStreamSnapshot = () => {
    streamingSegmentsRef.current = accumulatedSegments;
    streamThinkingBlocksRef.current = accumulatedThinkingBlocks;
    streamBufferRef.current = accumulated;
  };
  const frameController = createStreamFrameController({
    sessionId: sid,
    handleRef: streamFrameHandleRef,
    isActive: () => streamingRef.current && activeSessionRef.current === sid,
    drain: drainStreamDeltas,
    syncSnapshot: syncStreamSnapshot,
    publishThinking: () => {
      setStreamThinkingBlocks(accumulatedThinkingBlocks);
      setStreamThinkingBuffer(accumulatedThinking);
    },
    publishSegments: () => setStreamingSegments(accumulatedSegments),
  });
  const { scheduleThinkingFlush, scheduleSegmentsFlush, cancelThinkingFlush, cancelSegmentsFlush } =
    frameController;
  let firstTokenObservedAt: number | null = null;
  const deliveredThinkingChunkKeys = new Set<string>();
  let toolPanelRevealed = false;
  let pausedForPermission = false;
  let pausedForQuestion = false;
  let latestUpstreamRoute: UpstreamRouteDescriptor | null = null;
  let latestRoundUpstreamSummary: UpstreamStreamSummary | null = null;
  let currentRoundStartedAt = requestStartedAt;
  let firstTokenLatencyAttached = false;
  // 轮次边界状态（见 `stream-round-boundary`）：网关在每轮结束时回报
  // `usage.round`，客户端在下一轮内容到达时据此提交上一轮。
  let currentRoundIndex = 1;
  let lastCompletedRoundIndex: number | null = null;
  // rid 由 `client.stream()` 内部生成，调用返回后同步可读；提交闭包在事件
  // 到达时才执行，因此这里先声明、stream() 之后立即赋值。
  let streamClientRequestId: string | null = null;
  // 客户端合成的传输错误（网关侧无记录）需要 best-effort 上报落库，
  // 否则刷新页面后错误气泡消失。写入由网关执行，幂等由 clientRequestId 保证。
  const clientErrorReporter = createClientErrorReporter(gatewayUrl);
  const reportClientSideStreamError = (
    code: string,
    resolvedMessage: string,
    technicalDetail: string | undefined,
  ): void => {
    if (!token || !isClientSyntheticStreamErrorCode(code)) return;
    const clientRequestId = streamClientRequestId;
    if (!clientRequestId) return;
    void clientErrorReporter
      .reportClientStreamError(token, {
        clientRequestId,
        code,
        message: resolvedMessage,
        sessionId: sid,
        ...(technicalDetail ? { technicalDetail } : {}),
      })
      .then((result) => {
        if (!result.ok) {
          logger.warn(
            'stream error report failed',
            `${code}: ${result.errorMessage ?? '未知原因'}`,
          );
        }
      });
  };
  const resolveRoundModelLabel = (summary?: UpstreamStreamSummary | null): string | undefined =>
    summary?.modelId ?? latestUpstreamRoute?.modelId ?? requestModelLabel;
  const resolveRoundProviderId = (summary?: UpstreamStreamSummary | null): string | undefined =>
    summary?.providerId ?? latestUpstreamRoute?.providerId ?? requestProviderId;

  // Round boundary commit:
  // The gateway persists one assistant message per agent round (see
  // `routes/stream-model-round.ts`); the live UI must mirror that structure
  // so reasoning/tool/text parts render in the true wire order both during
  // streaming and after refresh.
  /**
   * 把当前累积轮落成一条历史消息。
   *
   * @returns 提交时使用的轮次号；本轮没有任何可提交内容时返回 `null`。
   * 调用方据返回值推进 `currentRoundIndex` —— 无内容可提交时不得推进，否则轮次号
   * 会凭空跳跃，与网关实际的 `<req>:assistant:<n>` 序列脱节。
   */
  const closeCurrentStreamingRoundIntoMessage = (timestamp: number): number | null => {
    // Cancel any pending RAF so the upcoming setStreamThinkingBlocks([])
    // / setStreamThinkingBuffer('') reset is not overwritten by a late flush.
    cancelThinkingFlush();
    cancelSegmentsFlush();
    drainStreamDeltas();
    const committedRoundIndex = currentRoundIndex;
    const committed = commitStreamingRound({
      accumulated,
      accumulatedSegments,
      accumulatedThinking,
      accumulatedThinkingBlocks,
      buildTraceMessage: (messageId, textContent) =>
        buildAssistantTraceMessage(messageId, textContent, 'completed'),
      clientRequestId: streamClientRequestId
        ? createRoundAssistantRequestId(streamClientRequestId, currentRoundIndex)
        : undefined,
      currentAssistantStreamMessageIdRef,
      currentRoundStartedAt,
      firstTokenLatencyAttached,
      firstTokenObservedAt,
      liveToolCalls,
      requestAgentId,
      requestModelLabel: resolveRoundModelLabel(),
      requestProviderId: resolveRoundProviderId(),
      requestStartedAt,
      setMessages,
      setStreamBuffer,
      setStreamThinkingBlocks,
      setStreamThinkingBuffer,
      setStreamingSegments,
      streamRevealNextAllowedAtRef,
      streamRevealTargetCodePointsRef,
      streamRevealTargetRef,
      streamRevealVisibleCodePointCountRef,
      streamRevealVisibleRef,
      timestamp,
    });
    if (!committed) return null;
    // 该轮的工具 id 从此属于「已提交」：它后续迟到的 tool_result 必须回写到这条
    // 消息（`applyToolResultToLocalAssistantMessages`），不得在当前轮 segments 里
    // 插占位段。必须在 `liveToolCalls.clear()` **之前**取，否则 id 就丢了。
    for (const toolCallId of liveToolCalls.keys()) {
      committedToolCallIds.add(toolCallId);
    }
    accumulated = committed.accumulated;
    accumulatedThinking = committed.accumulatedThinking;
    accumulatedThinkingBlocks = committed.accumulatedThinkingBlocks;
    accumulatedSegments = committed.accumulatedSegments;
    syncStreamSnapshot();
    reasoningSegmentMeta.clear();
    liveToolCalls.clear();
    firstTokenLatencyAttached = committed.firstTokenLatencyAttached;
    currentRoundStartedAt = committed.currentRoundStartedAt;
    return committedRoundIndex;
  };

  /**
   * 把本轮仍停在 `running` / `streaming` 的工具收口为终态。
   *
   * 仅在「网关已推进到下一轮」或「本轮正常结束」时调用：这两个时刻网关侧不可能
   * 还有上一轮的工具在跑（新模型轮只在工具全部返回后才开始）。仍停在运行中只可能
   * 是 `tool_result` 在传输 / 合并中丢失；不收口的话卡片会一直转圈（截图现场：
   * `run_code` 子调用 4/4 完成但状态永久停在运行中），直到整轮请求结束后的对账或
   * 刷新才恢复。
   *
   * 收口后另发一次快照对账把服务端的真实结果补回来（`onSnapshot` 绕过流式期间
   * 跳过消息合并的守卫；`reconcileSnapshotChatMessages` 对工具分片是快照优先，
   * 会带回 output 与终态）。
   */
  const settleLingeringRunningTools = (): boolean => {
    let settled = false;
    for (const [toolCallId, toolCall] of liveToolCalls) {
      if (toolCall.status !== 'streaming') continue;
      if (toolCall.pendingPermissionRequestId !== undefined) continue;
      liveToolCalls.set(toolCallId, {
        ...toolCall,
        status: toolCall.isError === true ? 'error' : 'completed',
        completedAt: toolCall.completedAt ?? Date.now(),
      });
      settled = true;
    }
    const nextSegments = settleRunningToolSegments(accumulatedSegments);
    if (nextSegments !== accumulatedSegments) {
      accumulatedSegments = nextSegments;
      settled = true;
    }
    return settled;
  };

  /**
   * 补回丢失的结果：只读拉一次 recovery 快照并合流消息。
   *
   * 不走 `loadCurrentSessionSnapshot`：那条路径会同步全局恢复态
   * （`recoveredStreamSnapshot` 等），而它正是 attach effect 的依赖 —— 流式期间
   * 触发会把 attach 重跑一遍、冲掉当前实时分段。
   */
  const backfillMissedToolResults = () => {
    if (!token) return;
    void createSessionsClient(gatewayUrl)
      .getRecovery(token, sid, { messageLimit: INITIAL_TURN_LIMIT })
      .then((recovery) => {
        if (activeSessionRef.current !== sid) return;
        const prepared = prepareSessionRecoveryState(recovery);
        setMessages((previous) =>
          reconcileSnapshotChatMessages(previous, prepared.normalizedMessages),
        );
      })
      .catch(() => undefined);
  };

  /**
   * 网关切到下一轮时提交当前轮。必须在追加新内容之前调用（轮次边界只有在新一轮
   * 内容到达时才能观察到），且不能在 `usage` 事件上调用——本轮的工具结果在这之后
   * 才会到达，必须仍落在本轮消息里。
   */
  const closeRoundIfGatewayAdvanced = (options?: { gatewayOnly?: boolean }) => {
    const gatewayAdvanced = hasGatewayAdvancedRound({
      currentRoundIndex,
      lastCompletedRound: lastCompletedRoundIndex,
    });
    const boundary = options?.gatewayOnly
      ? gatewayAdvanced
      : shouldStartNewRound({
          currentRoundIndex,
          lastCompletedRound: lastCompletedRoundIndex,
          toolCalls: liveToolCalls.values(),
        });
    if (!boundary) {
      return;
    }
    // 网关已推进到下一轮 ⇒ 上一轮的工具必然已结束；仍停在运行中的只可能是结果
    // 事件丢失，先收口再提交，避免把运行中卡片钉进历史消息。
    const settledLingeringTools = gatewayAdvanced ? settleLingeringRunningTools() : false;
    const boundaryAt = Date.now();
    // 提交失败（本轮无内容）时**也要**推进，而且不需要看返回值：
    // `closeCurrentStreamingRoundIntoMessage` 返回的就是提交前的 `currentRoundIndex`，
    // 而 `resolveNextRoundIndex` 的基准是 `lastCompletedRound` —— 网关已完成第 N 轮时
    // 本地就该累积 N+1，哪怕这一轮一个内容事件都没收到。
    // 反过来「提交失败就不推进」会让本地落后于网关：下一轮内容与已落库的那一轮**同键**，
    // 在 `deduplicateOverlappingMessages` 里被当成同一回合并顶掉旧槽位。
    closeCurrentStreamingRoundIntoMessage(boundaryAt);
    if (settledLingeringTools) {
      backfillMissedToolResults();
    }
    // 新一轮从这一刻开始，实时气泡的 createdAt 必须跟着轮次走。
    setActiveStreamRoundStartedAt(boundaryAt);
    currentRoundIndex = resolveNextRoundIndex({
      currentRoundIndex,
      lastCompletedRound: lastCompletedRoundIndex,
    });
  };

  setRightPanelState((prev) => startChatRightPanelRun(prev, text));

  const resolvedThinkingRequest =
    newSessionModel?.thinkingRequest ??
    resolveChatThinkingRequest({
      providerType: activeProvider?.type,
      modelId: activeModelOption?.id ?? effectiveModelId,
      declaredSupportsThinking: activeModelOption?.supportsThinking === true,
      thinkingEnabled,
      reasoningEffort,
      reasoningOptions: activeModelOption?.reasoningOptions,
    });

  client.stream(sid, requestText, {
    agentId: effectiveAgentId,
    dialogueMode,
    displayMessage: displayMessageForStream,
    model: shouldSendExplicitSelection ? requestModelId || 'default' : 'default',
    ...(shouldSendExplicitSelection && requestProviderId ? { providerId: requestProviderId } : {}),
    thinkingEnabled: resolvedThinkingRequest.thinkingEnabled,
    reasoningEffort: resolvedThinkingRequest.reasoningEffort,
    webSearchEnabled,
    yoloMode,
    ...(requestInputParts ? { inputParts: requestInputParts } : {}),
    onEvent: (event) => {
      if (activeSessionRef.current !== sid) {
        return;
      }
      if (event.type !== 'thinking_delta' && event.type !== 'text_delta') {
        drainStreamDeltas();
      }

      if (event.type === 'user_message') {
        // 待发队列「立刻发送」：网关在本回合的工具调用边界把这条消息写进历史并广播，
        // 且**已把它从服务端队列出队**。chat 端不共用 team 的
        // `use-conversation-stream`（那里有同名分支），漏了这一处就是
        // 「消息发出去了、队列面板还挂着，刷新才消失」。
        applyStreamUserMessage({ event, sessionId: sid, setMessages });
        return;
      }

      if (event.type === 'run_accepted') {
        // 服务端凭据：这条到了才说明「消息真的被收下了」。占位气泡据此从「等待接收」
        // 切到「正在准备上下文与工具」。
        //
        // 记的是**本端收到确认的时刻**而不是 `event.occurredAt`（服务端时刻）：该值只
        // 用来判断「本轮有没有被受理」，一旦混入服务端时钟，将来任何一次时间比较都会
        // 被两端偏差坑到。
        useRunAcceptedStore.getState().markAccepted(Date.now());
      }

      if (event.type === 'upstream_route') {
        latestUpstreamRoute = {
          modelId: event.modelId,
          ...(event.providerId ? { providerId: event.providerId } : {}),
        };
      }

      if ((event.type === 'done' || event.type === 'error') && event.upstreamSummary) {
        latestRoundUpstreamSummary = event.upstreamSummary;
        const nextRouteModelId = event.upstreamSummary.modelId ?? latestUpstreamRoute?.modelId;
        const nextRouteProviderId =
          event.upstreamSummary.providerId ?? latestUpstreamRoute?.providerId;
        if (nextRouteModelId) {
          latestUpstreamRoute = {
            modelId: nextRouteModelId,
            ...(nextRouteProviderId ? { providerId: nextRouteProviderId } : {}),
          };
        }
        setLatestUpstreamSummary(event.upstreamSummary);
      }

      if (event.type === 'tool_call_delta') {
        // First-token latency is "time-to-first-content of any kind".
        // Without this, reasoning-heavy rounds that emit tool calls before
        // any text delta would render "首 token --" forever even though the
        // model has clearly started producing output. The same observation
        // is later attached to the first finalized round (gated by
        // `firstTokenLatencyAttached`) so this does not double-count.
        if (firstTokenObservedAt === null) {
          firstTokenObservedAt = event.occurredAt ?? Date.now();
          setActiveStreamFirstTokenLatencyMs(firstTokenObservedAt - requestStartedAt);
        }
        // 新一轮可能以裸工具调用开头（链式工具调用，没有文本/思考），此处只用
        // 网关轮次信号判断，见 `closeRoundIfGatewayAdvanced`。
        closeRoundIfGatewayAdvanced({ gatewayOnly: true });
        const previous = liveToolCalls.get(event.toolCallId);
        const nextInputText = `${previous?.inputText ?? ''}${event.inputDelta}`;
        liveToolCalls.set(event.toolCallId, {
          createdAt: previous?.createdAt ?? event.occurredAt ?? Date.now(),
          inputText: nextInputText,
          output: previous?.output,
          isError: previous?.isError,
          resumedAfterApproval: previous?.resumedAfterApproval,
          toolCallId: event.toolCallId,
          status: 'streaming',
          toolName: event.toolName,
        });
        // Mirror into the ordered segment list — first delta opens a new
        // tool segment positioned at the current end of the list, later
        // deltas update the segment in place with the parsed input.
        accumulatedSegments = upsertStreamingToolSegment(accumulatedSegments, {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          input: parseToolCallInputText(nextInputText),
          status: 'running',
          kind: resolveAssistantCapabilityKind(event.toolName) as
            'agent' | 'mcp' | 'skill' | 'tool' | undefined,
        });
        scheduleSegmentsFlush();
      }

      if (event.type === 'usage') {
        // 网关在该轮结束时回报轮次序号；仅记录，边界在下一轮内容到达时应用。
        lastCompletedRoundIndex = Math.max(lastCompletedRoundIndex ?? 0, event.round);
        // 带上本地到达时刻：上下文仪表靠它判断「当前轮是否已被这份上报覆盖」，
        // 从而决定要不要叠加实时缓冲区里的增量（见 `buildChatContextUsageSnapshot`）。
        // 时刻在 updater 外部取——updater 由 React 在渲染阶段执行、可能被推迟，
        // 用它当「到达时刻」会把 `receivedAt` 推后并跨过下一个轮边界。
        const receivedAt = Date.now();
        setReportedStreamUsage((previous) =>
          mergeChatBackendUsageSnapshot(previous, event, receivedAt),
        );
      }

      if (
        event.type === 'terminal_started' ||
        event.type === 'terminal_output' ||
        event.type === 'terminal_exited'
      ) {
        sessionTerminals.applyRunEvent(event);

        // Auto-detect dev-server URLs from terminal output
        if (
          (event.type === 'terminal_output' || event.type === 'terminal_started') &&
          !devServerDetectedTerminalIdsRef.current.has((event as { terminalId: string }).terminalId)
        ) {
          const terminalEvent =
            event.type === 'terminal_output'
              ? {
                  type: 'terminal_output' as const,
                  outputTail: (event as { outputTail: string }).outputTail,
                  terminalId: (event as { terminalId: string }).terminalId,
                }
              : {
                  type: 'terminal_started' as const,
                  command: (event as { command: string }).command,
                  terminalId: (event as { terminalId: string }).terminalId,
                };
          const detected = detectTerminalDevServer({
            detectedTerminalIds: devServerDetectedTerminalIdsRef.current,
            event: terminalEvent,
          });
          if (detected.shouldMarkTerminalHandled) {
            devServerDetectedTerminalIdsRef.current.add(terminalEvent.terminalId);
          }
          if (detected.detectedUrl) {
            openBrowserPreview(detected.detectedUrl, 'currentTab');
          }
        }
      }

      if (event.type === 'tool_progress') {
        applyStreamToolProgress({ event, liveToolCalls });
        // tool_progress 只更新 Map 不会触发渲染；同步写回当前流的分段并调度
        // RAF，长命令才能持续刷新实时终端。
        accumulatedSegments = applyToolProgressToStreamingSegment(accumulatedSegments, event);
        scheduleSegmentsFlush();
      }

      if (event.type === 'tool_result') {
        const hasPendingPermission = hasActivePendingPermissionRequest(event);
        const { accumulatedSegments: nextSegments, rawPendingPermissionRequestId } =
          applyStreamToolResult({
            accumulatedSegments,
            committedToolCallIds,
            event,
            hasPendingPermission,
            liveToolCalls,
          });
        accumulatedSegments = nextSegments;
        scheduleSegmentsFlush();
        setMessages((previousMessages) => {
          const nextMessages = applyToolResultToLocalAssistantMessages(previousMessages, event);
          return typeof rawPendingPermissionRequestId === 'string' &&
            rawPendingPermissionRequestId.length > 0 &&
            !hasPendingPermission
            ? dismissPermissionEventMessage(nextMessages, rawPendingPermissionRequestId)
            : nextMessages;
        });
        if (
          typeof rawPendingPermissionRequestId === 'string' &&
          rawPendingPermissionRequestId.length > 0 &&
          !hasPendingPermission
        ) {
          setPendingPermissions((previousPermissions) =>
            previousPermissions.filter(
              (permission) => permission.requestId !== rawPendingPermissionRequestId,
            ),
          );
        }
      }

      if (event.type === 'session_child') {
        setChildSessions((previous) => applySessionChildRuntimeEvent(previous, event));
      }

      if (event.type === 'task_update') {
        setSessionTasks((previous) => applyTaskUpdateRuntimeEvent(previous, event));
      }

      if (
        event.type === 'permission_asked' ||
        event.type === 'permission_replied' ||
        event.type === 'question_asked' ||
        event.type === 'question_replied'
      ) {
        const handledPendingInteraction = handlePendingInteractionEvent({
          event,
          gatewayUrl,
          isAutoAcceptEnabled,
          onPermissionAsked: (permissionEvent) => {
            setSessionStateStatus('paused');
            setMessages((previous) => upsertPermissionEventMessage(previous, permissionEvent));
            setPendingPermissions((previous) => {
              return dedupePendingPermissionRequests([
                createPendingPermissionRequestSnapshot(permissionEvent, sid),
                ...previous,
              ]);
            });
          },
          onPermissionAskedAutoReplyFallback: (permissionEvent) => {
            setSessionStateStatus('paused');
            setMessages((previous) => upsertPermissionEventMessage(previous, permissionEvent));
          },
          onPermissionReplied: (permissionEvent) => {
            if (permissionEvent.decision !== 'reject') {
              setSessionStateStatus('running');
            }
            setMessages((previous) =>
              dismissPermissionEventMessage(
                applyPermissionDecisionToLocalAssistantMessages(
                  previous,
                  permissionEvent.requestId,
                  permissionEvent.decision,
                  permissionEvent.feedback,
                ),
                permissionEvent.requestId,
              ),
            );
            setPendingPermissions((previous) =>
              previous.filter((permission) => permission.requestId !== permissionEvent.requestId),
            );
            setRightPanelState((previous) =>
              clearResolvedPendingPermissionToolCalls(
                previous,
                permissionEvent.requestId,
                permissionEvent.decision,
              ),
            );
          },
          onQuestionAsked: (questionEvent) => {
            // 暂停即轮次边界：网关把这一轮按 `<req>:assistant:<n>` 落库后就不再续写
            // 它（续跑是下一轮），客户端必须同样把这一轮落成历史消息。
            //
            // 不落库的后果是「提交回答后正文整段消失，几秒后才恢复」：
            //   1. 这一轮只活在实时气泡里（暂停走不到 `commitCurrentRound`，
            //      `done` 又在 `pausedForQuestion` 分支直接 return）；
            //   2. 暂停会清掉网关 runtime thread，`recoverActiveAssistantStream` 在
            //      `paused && !hasActiveStream` 时返回 null，拿不到新的恢复快照；
            //   3. 气泡一旦消失（`streaming` 转 false / 续跑重置缓冲），正文与工具卡
            //      就没了 —— 历史里从未有过这一轮，只能等下一拍快照把它带回来。
            //
            // 仍然**不能**改调 `resetStreamState()`：它会抹掉
            // `recoveredStreamSnapshot` / `recoveryActiveStream` 与助手消息 id，
            // 回答后重启的输出接不回来（「提问一弹出就断流」）。
            const committedQuestionRound = closeCurrentStreamingRoundIntoMessage(Date.now());
            // 续跑是下一轮：轮次号必须前进，否则续跑内容会与刚提交的那条**同键**，
            // 在 `deduplicateOverlappingMessages` 里被当成同一回合并顶掉旧槽位。
            // 本轮没有任何可提交内容时不推进——轮次号必须与网关实际的
            // `<req>:assistant:<n>` 序列对齐，凭空 +1 会让后续每一轮都错位。
            if (committedQuestionRound !== null) {
              currentRoundIndex = resolveNextRoundIndex({
                currentRoundIndex: committedQuestionRound,
                lastCompletedRound: lastCompletedRoundIndex,
              });
            }
            setSessionStateStatus('paused');
            void loadPendingQuestionForSession(sid, questionEvent.requestId);
          },
          onQuestionReplied: (questionEvent) => {
            setSessionStateStatus(questionEvent.status === 'answered' ? 'running' : 'idle');
            setPendingQuestions((previous) =>
              previous.filter((q) => q.requestId !== questionEvent.requestId),
            );
          },
          pausedForPermission,
          pausedForQuestion,
          refreshCurrentSession: () => requestCurrentSessionRefresh(sid),
          requestSessionListRefresh,
          replyPermissionRequest,
          sessionId: sid,
          token,
        });
        pausedForPermission = handledPendingInteraction.pausedForPermission;
        pausedForQuestion = handledPendingInteraction.pausedForQuestion;
      }

      setRightPanelState((prev) => {
        if (
          event.type === 'tool_call_delta' ||
          event.type === 'tool_search' ||
          event.type === 'done' ||
          event.type === 'error'
        ) {
          return applyChatRightPanelChunk(prev, event);
        }
        return applyChatRightPanelEvent(prev, event);
      });

      if (!isFollowingRef.current) {
        setHasPendingFollowContent((previous) => previous || true);
      }

      if (shouldShowRunEventInTranscript(event)) {
        appendAssistantEventMessages([event]);
      }
    },
    onDelta: (delta: string) => {
      if (activeSessionRef.current !== sid || stoppingStreamRef.current) {
        return;
      }
      if (firstTokenObservedAt === null) {
        firstTokenObservedAt = Date.now();
        setActiveStreamFirstTokenLatencyMs(firstTokenObservedAt - requestStartedAt);
      }
      // 网关已结束上一轮时，到来的正文属于下一轮，先提交当前轮，否则实时视图会
      // 渲染出 `tool → text` 单条气泡，刷新后被拆成两条。
      closeRoundIfGatewayAdvanced();
      accumulated += delta;
      // Mirror the delta into the ordered segment list so the live render
      // reflects the true wire-arrival order. Coalesces consecutive text
      // deltas into a single trailing text segment if no other segment
      // (reasoning / tool) was recorded between them.
      const messageId = currentAssistantStreamMessageIdRef.current ?? makeOrderedMessageId();
      deltaBatch.appendText(delta, messageId);
      scheduleSegmentsFlush();
      streamRevealTargetRef.current = accumulated;
      streamRevealTargetCodePointsRef.current.push(...Array.from(delta));
      const shouldRevealStructuredContentImmediately =
        isImmediatelyRenderableStructuredContent(accumulated);
      if (prefersReducedMotion || shouldRevealStructuredContentImmediately) {
        streamRevealVisibleRef.current = accumulated;
        streamRevealVisibleCodePointCountRef.current =
          streamRevealTargetCodePointsRef.current.length;
        streamRevealNextAllowedAtRef.current = 0;
        setStreamBuffer(accumulated);
      } else {
        scheduleStreamReveal({ prefersReducedMotion });
      }
      if (!isFollowingRef.current) {
        setHasPendingFollowContent((previous) => previous || true);
      }
    },
    onThinkingDelta: (chunk: StreamThinkingChunk) => {
      if (activeSessionRef.current !== sid || stoppingStreamRef.current) {
        return;
      }

      // First-token latency tracks "time-to-first-content of any kind".
      // For reasoning models, the very first response chunk is typically
      // a thinking delta (sometimes minutes before any text token), so we
      // must capture it here too — otherwise rounds that emit reasoning
      // and then a tool call without text would render "首 token --" even
      // when the gateway has clearly delivered tokens.
      if (firstTokenObservedAt === null) {
        firstTokenObservedAt = Date.now();
        setActiveStreamFirstTokenLatencyMs(firstTokenObservedAt - requestStartedAt);
      }

      const thinkingChunkKey = buildStreamingThinkingChunkDeliveryKey(chunk);
      if (deliveredThinkingChunkKeys.has(thinkingChunkKey)) return;
      deliveredThinkingChunkKeys.add(thinkingChunkKey);

      // 轮次边界判定见 `closeRoundIfGatewayAdvanced`（此前用 `liveToolCalls.size > 0`
      // 会把同一轮内 `tool_call → reasoning` 的交错错误拆成两条消息）。
      closeRoundIfGatewayAdvanced();

      const messageId = currentAssistantStreamMessageIdRef.current ?? makeOrderedMessageId();
      deltaBatch.appendThinking(chunk, messageId);
      scheduleSegmentsFlush();
      // Coalesce per-chunk setState into one React commit per animation frame
      // — SSE `EventSource.onmessage` runs outside React's batching scope, so
      // an unthrottled setState here would force a synchronous render (incl.
      // markdown / rehype-highlight) for every reasoning delta, blocking the
      // main thread for 100–400ms on dense streams.
      scheduleThinkingFlush();
    },
    onThinkingEnd: (chunk) => {
      if (activeSessionRef.current !== sid || stoppingStreamRef.current) {
        return;
      }
      drainStreamDeltas();
      accumulatedThinkingBlocks = markStreamingThinkingChunkEnded(accumulatedThinkingBlocks, chunk);
      accumulatedSegments = markStreamingReasoningSegmentEnded(
        accumulatedSegments,
        reasoningSegmentMeta,
        chunk,
      );
      scheduleSegmentsFlush();
      scheduleThinkingFlush();
    },
    onToolCall: (chunk) => {
      if (!frameController.isCurrent() || activeSessionRef.current !== sid) {
        return;
      }
      if (!toolPanelRevealed) {
        toolPanelRevealed = true;
        if (!rightOpenRef.current) {
          setRightTab('tools');
        }
      }
    },
    onDone: (stopReason, streamAgentId, cancellation, upstreamSummary) => {
      drainStreamDeltas();
      cancelThinkingFlush();
      cancelSegmentsFlush();
      if (streamTerminalized) {
        return;
      }
      streamTerminalized = true;
      const ownsFrames = frameController.isCurrent();
      frameController.dispose();
      if (!ownsFrames || activeSessionRef.current !== sid) {
        requestSessionListRefresh();
        return;
      }
      // `onQuestionAsked` 已把这一轮落成历史消息（并推进了轮次号），这里再走一遍
      // `commitCurrentRound` 只会用**新铸的消息 id** 再落一条同内容的副本。Bail out。
      // （注意：不能改成 `resetStreamState()` —— 它会抹掉 `recoveredStreamSnapshot`
      // 与助手消息 id，回答后重启的输出就接不回来了。）
      if (pausedForQuestion) {
        streamingRef.current = false;
        setStreaming(false);
        requestSessionListRefresh();
        return;
      }
      const resolvedUpstreamSummary = upstreamSummary ?? latestRoundUpstreamSummary;
      if (resolvedUpstreamSummary) {
        latestRoundUpstreamSummary = resolvedUpstreamSummary;
        setLatestUpstreamSummary(resolvedUpstreamSummary);
      }
      const finishedAt = Date.now();
      const resolvedStopReason = stopReason ?? 'end_turn';
      const wasCancelled = String(resolvedStopReason) === 'cancelled';
      // P1-CANCEL / T-CANCEL-08: always surface a stop reason toast.
      //   - `parent_aborted` / `ancestor_aborted` → descendant was
      //     stopped because a parent session aborted.
      //   - `user_aborted` with cascade → stopped self + N children.
      //   - bare stop / missing cancellation → short "已停止生成".
      if (wasCancelled) {
        if (cancellation) {
          const suffix = cancellation.timedOut ? '（超时）' : '';
          if (
            cancellation.reason === 'parent_aborted' ||
            cancellation.reason === 'ancestor_aborted'
          ) {
            toast(
              `本会话由${cancellation.reason === 'parent_aborted' ? '父' : '上游'}会话中断${suffix}`,
              'info',
              3200,
            );
          } else if (cancellation.descendantSessions > 0) {
            const desc = cancellation.descendantSessions;
            const streams = cancellation.cancelledStreams;
            toast(
              `已停止当前会话 + ${desc} 个子会话${
                streams > 0 ? `（共 ${streams} 个运行中请求）` : ''
              }${suffix}`,
              'success',
              3200,
            );
          } else {
            // Bare user stop — still surface a short toast so the
            // stop reason is never silent.
            toast(`已停止生成${suffix}`, 'info', 2200);
          }
        } else {
          toast('已停止生成', 'info', 2200);
        }
      }
      const isPausedForPermission = resolvedStopReason === 'tool_permission';
      const finalAccumulatedText = wasCancelled ? streamRevealVisibleRef.current : accumulated;
      const traceFinalStatus = wasCancelled
        ? 'cancelled'
        : resolvedStopReason === 'error'
          ? 'error'
          : isPausedForPermission
            ? 'paused'
            : 'completed';
      const resolvedMessageModel = resolveRoundModelLabel(resolvedUpstreamSummary);
      const resolvedMessageProviderId = resolveRoundProviderId(resolvedUpstreamSummary);
      // 判空只能看**本轮**，不能看请求级 `toolCallIds`：后者在 `tool_call_delta` /
      // `tool_result` 里无条件累加、从不清理，只要本次请求跑过任何工具就恒为真。
      // 于是「最后一轮内容已在轮次边界提交、缓冲已清空」时它仍为真，`finalizeStreamMessage`
      // 会拿空内容 append 一条**零高度空壳消息**（而该函数本身没有判空）—— 空壳占住
      // 「最新消息」位置，后续快照把它当重复项处理，正文要刷新才回到原位。
      // 与 `needsFinalRoundConfirmation` 共用同一口径（`hasRenderableRoundContent`）。
      const roundHasRenderableContent = hasRenderableRoundContent({
        accumulatedSegments: accumulatedSegments.length,
        accumulatedText: finalAccumulatedText,
        accumulatedThinking,
        liveToolCallCount: liveToolCalls.size,
      });
      // 本轮（而不是整个请求）有没有可渲染内容，以及该不该走“向服务端确认”。
      //
      // 口径差异很关键：上一轮跑过工具时请求级 `toolCallIds` 恒非空，拿它判会把
      // 「本轮正文一个 delta 都没收到」误判成有内容，然后写出一条**空**助手消息：
      // 渲染成零高度、抹掉真实回复可能到达的位置，而 `done` 早于服务端落库，收尾
      // 快照又可能错过 —— 之后没有任何路径再对账，界面就停在上一轮的工具卡片上，
      // 只能刷新。判空口径与 reason 排除统一收在 `shouldRequestFinalRoundConfirmation`。
      const needsFinalRoundConfirmation = shouldRequestFinalRoundConfirmation({
        stopReason: String(resolvedStopReason),
        wasCancelled,
        roundHasRenderableContent,
      });
      if (needsFinalRoundConfirmation) {
        logger.warn(
          'stream finished without final round content',
          `session=${sid} request=${streamClientRequestId ?? '--'} round=${currentRoundIndex}`,
        );
      }
      // Preserve cancelled / error as first-class message statuses so the
      // message meta row can show "已停止" / "错误" without depending on a
      // display preference the user may have turned off.
      const messageStatus: 'completed' | 'error' | 'cancelled' = wasCancelled
        ? 'cancelled'
        : resolvedStopReason === 'error'
          ? 'error'
          : 'completed';
      // 正常收尾（非取消 / 非错误）：本轮已结束，仍停在 running 的工具只能是结果
      // 事件丢失。收口后再定稿，避免把永久转圈的卡片写进历史消息。
      if (
        messageStatus === 'completed' &&
        resolvedStopReason !== 'tool_permission' &&
        settleLingeringRunningTools()
      ) {
        backfillMissedToolResults();
      }
      if (needsFinalRoundConfirmation) {
        // 空终轮不定稿：不写空的助手消息，改为下面向服务端有界确认。
      } else if (roundHasRenderableContent || !wasCancelled) {
        const msgId = currentAssistantStreamMessageIdRef.current ?? makeOrderedMessageId();
        const finalized = finalizeStreamMessage({
          accumulatedSegments,
          accumulatedThinking,
          agentId: streamAgentId || requestAgentId,
          buildTraceMessage: (messageId, textContent) =>
            buildAssistantTraceMessage(messageId, textContent, traceFinalStatus),
          clientRequestId: streamClientRequestId ?? undefined,
          contentText: finalAccumulatedText,
          createdAt: finishedAt,
          currentRoundStartedAt,
          firstTokenLatencyAttached,
          firstTokenObservedAt,
          messageId: msgId,
          model: resolvedMessageModel,
          providerId: resolvedMessageProviderId,
          requestStartedAt,
          setMessages,
          status: messageStatus,
          stopReason: resolvedStopReason,
          toolCallIds: new Set(liveToolCalls.keys()),
          traceFinalStatus,
        });
        firstTokenLatencyAttached = finalized.firstTokenLatencyAttached;
      } else if (wasCancelled) {
        const msgId = currentAssistantStreamMessageIdRef.current ?? makeOrderedMessageId();
        const finalized = finalizeStreamMessage({
          accumulatedSegments,
          accumulatedThinking,
          agentId: streamAgentId || requestAgentId,
          buildTraceMessage: (messageId, textContent) =>
            buildAssistantTraceMessage(messageId, textContent, traceFinalStatus),
          clientRequestId: streamClientRequestId ?? undefined,
          contentText: '已停止',
          createdAt: finishedAt,
          currentRoundStartedAt,
          firstTokenLatencyAttached,
          firstTokenObservedAt,
          messageId: msgId,
          model: resolvedMessageModel,
          providerId: resolvedMessageProviderId,
          requestStartedAt,
          setMessages,
          status: 'cancelled',
          stopReason: resolvedStopReason,
          toolCallIds: new Set(liveToolCalls.keys()),
          traceFinalStatus,
        });
        firstTokenLatencyAttached = finalized.firstTokenLatencyAttached;
      }
      // 交互回复与旧流收尾可能交错：回复请求会先乐观置为 running，而暂停中的
      // 旧流随后才收到 done。此处必须保留已经恢复的 running，不能让迟到的 done
      // 把续跑窗口降回 idle/paused，导致下一条消息抢先启动并撞上单飞锁。
      setSessionStateStatus((currentStatus) => {
        return resolveStreamTerminalStatus({
          currentStatus,
          pausedForPermission,
          pausedForQuestion,
        });
      });
      resetStreamState();
      if (needsFinalRoundConfirmation && streamClientRequestId) {
        // 空终轮：按退避向服务端确认这一轮是否已落库（见 `final-round-confirmation`）。
        // 这条同时取代下面那次一次性快照 —— 它的第一档就是 800ms。
        //
        // `!streamingRef.current` 是硬约束，不能省：确认链最多跟 7.8s，而
        // `loadCurrentSessionSnapshot` 内部对 `setSessionStateStatus` 这类状态写**没有**
        // streaming 守卫（只有 messages 合并有）。用户在这段窗口里发了下一条消息时，
        // 旧回合的快照回来会把 `running` 覆盖成 `idle`（下一轮起手刚置的）—— composer
        // 会误以为空闲。新流一起就停手：它自己会把一切刷新。
        void confirmFinalRoundPersisted({
          clientRequestId: streamClientRequestId,
          isStillCurrent: () => activeSessionRef.current === sid && !streamingRef.current,
          loadSnapshot: (onSnapshot) =>
            loadCurrentSessionSnapshot(sid, {
              messageLimit: INITIAL_TURN_LIMIT,
              onSnapshot,
            }),
        });
      } else if (streamClientRequestId) {
        // 正常收尾但本轮仍有工具卡未结算（撞审批后续跑的那批最常见）：
        // 一次性快照赌不起 —— 错过之后没有任何路径再对账，卡片会永久停在运行中，
        // 用户只能整页刷新。这里按退避重试，直到本次请求不再有 running / 残留 paused
        // 的工具分片为止（首档 800ms 与旧行为同值，正常情况不多发一次请求）。
        // 见 `tool-settlement-reconciliation.ts` 的成因说明。
        void reconcileToolSettlement({
          clientRequestId: streamClientRequestId,
          // 与 `confirmFinalRoundPersisted` 同口径的硬约束：新流一起就停手，
          // 否则旧回合的对账会与下一轮抢 messages / 状态。
          isStillCurrent: () => activeSessionRef.current === sid && !streamingRef.current,
          loadSnapshot: (onSnapshot) =>
            loadCurrentSessionSnapshot(sid, {
              messageLimit: INITIAL_TURN_LIMIT,
              onSnapshot,
            }),
        });
      } else {
        // 拿不到请求 id：无法区分「本回合」，仍保留那次一次性快照 —— 它同时负责
        // 用量 / 子会话 / 右栏刷新，收尾后「零刷新」是不可接受的退化。
        // 延迟 800ms 避免用户感知到不一致，同时确保服务器已完成持久化。
        window.setTimeout(() => {
          void loadCurrentSessionSnapshot(sid, {
            messageLimit: INITIAL_TURN_LIMIT,
          }).catch(() => undefined);
        }, 800);
      }
      requestSessionListRefresh();
    },
    onError: (code: string, message?: string, technicalDetail?: string) => {
      drainStreamDeltas();
      const ownsFrames = frameController.isCurrent();
      frameController.dispose();
      // 撞上会话单飞锁（`SESSION_ALREADY_RUNNING`）或待交互门禁
      // （`SESSION_PENDING_INTERACTION`）：**回流到待发队列**，不按错误终态处理。
      //
      // 网关在落库用户消息**之前**就拒绝了这次请求，会话历史里不会有这条消息；弹
      // 「当前会话已有请求正在运行。」/「会话正在等待你的回答或审批」只会让用户以为
      // 消息丢了，而且这条本地错误气泡不会出现在服务端快照里，会一直留在界面直到刷新。
      // 而「会话正忙 / 正等着处理交互」恰恰应当排队等待：交互消解（或会话空闲）后由
      // 网关自动续跑（`scheduleComposerQueueAutoRun`）发出。
      //
      // 两种来源同一条出口，只有 `itemId` 不同：
      // - 队列来源（`queuedMessageId` 存在）：消费路径已删掉服务端记录，用**原 id** 幂等
      //   重建，保住 FIFO 位置与多端 claim 的身份；
      // - 直接发送：本地生成新 id，等价于「此刻才入队」——修复前这条分支只处理队列来源，
      //   直接发送会落到下面的错误气泡里，消息文本随输入框清空一起消失。
      //
      // 回流必须排在 activeSessionRef 判定之前——用户可能已切走会话，但条目照样要回
      // 服务端队列；本地回填由编辑器按 payload.sessionId 自行判定归属。
      //
      // 已知边界：带附件的直发在 `prepareStandardChatSendInput` 里已经上传过一份副本，
      // 回流后重发会再传一份，前一份成为孤儿产物。复用队列副本、跳过重传是既有的后续
      // 优化方向（见 AGENTS.md「待发队列附件跨端」），此处不为它引入额外分支。
      if (code === 'SESSION_ALREADY_RUNNING' || code === 'SESSION_PENDING_INTERACTION') {
        const rejectedByPendingInteraction = code === 'SESSION_PENDING_INTERACTION';
        const rejectedItemId = options?.queuedMessageId ?? createRandomUuid();
        const rejectedAttachmentItems = options?.queuedAttachmentItems ?? [];
        reEnqueueRejectedQueuedMessage({
          attachmentItems: rejectedAttachmentItems,
          gatewayUrl,
          itemId: rejectedItemId,
          sessionId: sid,
          // 必须是原文（`replayText`）：`text` 此时已被附件摘要改写，重放会重复叠加。
          text: replayText,
          token,
        });
        notifyQueuedMessageSendRejected({
          attachmentItems: rejectedAttachmentItems,
          files: options?.queuedFiles ?? [],
          itemId: rejectedItemId,
          sessionId: sid,
          text: replayText,
        });
        // 直接发送的用户并不知道自己「被排队」了（他没主动按排队键），必须给一条回执，
        // 否则「点了发送、对话里没出现」会被当成发送失败。
        if (!options?.queuedMessageId) {
          toast(
            rejectedByPendingInteraction
              ? '会话正在等待你的回答或审批，这条消息已排队，处理后会自动发送。'
              : '会话正忙，这条消息已排队，稍后会自动发送。',
            'info',
          );
        }
        // 流状态复位只在仍停留在该会话时做：切走后这些 setter 属于新会话的视图，
        // 旧流的清理已被切换路径处理过，这里再动会清掉新会话的实时状态。
        if (ownsFrames && activeSessionRef.current === sid) {
          // 乐观用户气泡一并撤掉：消息未送达（已转入队列），不应留痕。
          if (userMessageId) {
            setMessages((previous) => previous.filter((item) => item.id !== userMessageId));
          }
          if (rejectedByPendingInteraction) {
            // 网关已把会话判为 paused。同步置 paused 并立刻拉一次快照，把
            // pendingPermissions / pendingQuestions 带回来，让审批卡 / 提问面板马上出现；
            // 否则前端停在 idle，用户看不到可处理的交互，只能刷新页面。
            setSessionStateStatus('paused');
            resetStreamState();
            void loadCurrentSessionSnapshot(sid, {
              messageLimit: INITIAL_TURN_LIMIT,
            }).catch(() => undefined);
            requestSessionListRefresh();
          } else {
            setSessionStateStatus('idle');
            resetStreamState();
          }
        }
        return;
      }
      if (!ownsFrames || activeSessionRef.current !== sid) {
        requestSessionListRefresh();
        return;
      }
      if (pausedForPermission || pausedForQuestion) {
        requestSessionListRefresh();
        return;
      }
      const finishedAt = Date.now();
      const resolvedMessage = formatGatewayStreamErrorMessage(code, message, technicalDetail);
      const errorContent = `[错误: ${code}] ${resolvedMessage}`;
      logger.error('stream error', `${code}: ${resolvedMessage}`);
      reportClientSideStreamError(code, resolvedMessage, technicalDetail);
      // 错误消息必须**替换**当前轮的气泡，而不是再追加一条。
      //
      // 另铸新 id 会让 `finalizeStreamMessage` 的强匹配全部落空（id / 分片 /
      // toolCallId 都对不上新建的空消息），于是错误消息被追加到回合末尾，而原本
      // 正在流式显示的那条助手消息仍留在原地 —— 用户看到的是「同一次请求两条助手
      // 消息」，刷新后服务端只剩一条（错误那条），即「界面重复渲染」。其余三条
      // 收尾路径（终轮定稿 / 已停止 / attach）用的都是当前流式 id，这里对齐。
      const errorMsgId = currentAssistantStreamMessageIdRef.current ?? makeOrderedMessageId();
      const resolvedMessageModel = resolveRoundModelLabel(latestRoundUpstreamSummary);
      const resolvedMessageProviderId = resolveRoundProviderId(latestRoundUpstreamSummary);
      const finalized = finalizeStreamMessage({
        accumulatedSegments: [],
        accumulatedThinking,
        agentId: requestAgentId,
        buildTraceMessage: (messageId, textContent) =>
          buildAssistantTraceMessage(messageId, textContent, 'error'),
        clientRequestId: streamClientRequestId ?? undefined,
        contentText: errorContent,
        createdAt: finishedAt,
        currentRoundStartedAt,
        firstTokenLatencyAttached,
        firstTokenObservedAt,
        messageId: errorMsgId,
        model: resolvedMessageModel,
        providerId: resolvedMessageProviderId,
        requestStartedAt,
        setMessages,
        status: 'error',
        stopReason: 'error',
        toolCallIds: new Set(liveToolCalls.keys()),
      });
      firstTokenLatencyAttached = finalized.firstTokenLatencyAttached;
      setSessionStateStatus('idle');
      resetStreamState();
      setStreamError(resolvedMessage);
      requestSessionListRefresh();
    },
  });
  streamClientRequestId = client.getActiveStreamClientRequestId();
  const clientRequestId = streamClientRequestId;
  if (clientRequestId) {
    setMessages((previous) =>
      previous.map((msg) =>
        msg.id === userMessageId && msg.role === 'user' && msg.clientRequestId !== clientRequestId
          ? { ...msg, clientRequestId }
          : msg,
      ),
    );
  }
  return true;
}
