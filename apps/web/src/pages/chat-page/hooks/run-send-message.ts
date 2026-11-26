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
import { createStreamFrameController } from '../../../components/conversation-runtime/stream/stream-frame-controller.js';
import type { StreamFrameHandle } from '../../../components/conversation-runtime/stream/stream-frame-controller.js';
import { toast } from '../../../components/common/feedback/ToastNotification.js';
import { isImageFile } from '../../../components/conversation-runtime/attachments/attachment-upload.js';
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
import { prepareImageGenerationInput } from '.././conversation/composer/prepare-image-generation-input.js';
import { prepareStandardChatSendInput } from '.././conversation/composer/prepare-standard-chat-send-input.js';
import { deleteQueuedComposerFiles } from '.././conversation/composer/queued-composer-file-store.js';
import { executeServerCommand } from '.././conversation/composer/server-command-item.js';
import { startStandardChatStream } from '.././conversation/composer/start-standard-chat-stream.js';
import { submitImageGeneration } from '.././conversation/composer/submit-image-generation.js';
import {
  applySessionChildRuntimeEvent,
  applyTaskUpdateRuntimeEvent,
} from '.././conversation/render/apply-session-runtime-event.js';
import {
  applyStreamToolProgress,
  applyStreamToolResult,
} from '.././conversation/render/apply-stream-tool-event.js';
import { buildStreamAssistantTrace } from '.././conversation/render/build-stream-assistant-trace.js';
import { isImmediatelyRenderableStructuredContent } from '.././conversation/render/chat-page-utils.js';
import type { LiveToolCallState } from '.././conversation/render/chat-page-utils.js';
import { commitStreamingRound } from '.././conversation/render/commit-streaming-round.js';
import { detectTerminalDevServer } from '.././conversation/render/detect-terminal-dev-server.js';
import { finalizeStreamMessage } from '.././conversation/render/finalize-stream-message.js';
import { handlePendingInteractionEvent } from '.././conversation/render/handle-pending-interaction-event.js';
import type { ImageEditReferenceArtifact } from '.././conversation/render/image-edit-reference-artifacts.js';
import { shouldSendExplicitStreamModelSelection } from '.././conversation/settings/model-selection-source.js';
import type { ModelSelectionSource } from '.././conversation/settings/model-selection-source.js';
import { resolveChatThinkingRequest } from '.././conversation/settings/resolve-chat-thinking-request.js';
import type { EnsuredSession } from './run-ensure-session.js';
import type { SessionImageGenerationResponse } from '.././hooks/use-chat-image-generation.js';
import type { DialogueMode } from '.././mode/dialogue-mode.js';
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

  // ── 内置 client 命令:/open <url> ─────────────────────────────────
  // 直接打开内置浏览器到指定 URL,不发送给 LLM。
  // 支持:/open https://example.com、/open localhost:3000、/open example.com
  {
    const openMatch = text.match(/^\/open\s+(.+)$/i);
    if (openMatch) {
      const arg = openMatch[1]?.trim() ?? '';
      if (arg.length === 0) {
        toast('用法:/open <url>', 'warning');
        return false;
      }
      const normalizedUrl = (() => {
        if (/^https?:\/\//i.test(arg)) return arg;
        if (/^[a-z0-9-]+\.[a-z]{2,}/i.test(arg)) return `https://${arg}`;
        // localhost:3000 / 127.0.0.1:5173 之类不带 schema 的本地地址
        if (/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/.*)?$/i.test(arg)) {
          return `http://${arg}`;
        }
        return arg;
      })();
      openBrowserPreview(normalizedUrl, 'newTab');
      toast(`已在浏览器中打开 ${normalizedUrl}`, 'success');
      cleanupConsumedQueuedMessage({
        gatewayUrl,
        queuedComposerScope,
        queuedMessageId: options?.queuedMessageId,
        sessionId: requestOriginSessionId,
        token,
      });
      return true;
    }
  }

  if (imageGenerationMode) {
    if (!hasConfiguredImageModel) {
      const message = '请先在设置中配置可用的图片模型，然后再使用图片生成模式。';
      setStreamError(message);
      toast(message, 'warning');
      return false;
    }

    let sid: string;
    try {
      sid = options?.forcedSessionId ?? (await ensureSession()).sessionId;
    } catch (err) {
      logger.error('session create failed', err);
      if (activeSessionRef.current === requestOriginSessionId) {
        setStreamError(err instanceof Error ? err.message : '会话创建失败');
      }
      return false;
    }

    if (activeSessionRef.current !== sid) {
      return false;
    }

    if (selectedImageEditReferenceArtifact && effectiveFiles.length > 0) {
      const message = '当前图片编辑一次只支持一张参考图，请在会话图片和新上传图片之间二选一。';
      setStreamError(message);
      toast(message, 'warning');
      return false;
    }

    if (effectiveFiles.length > 0) {
      const invalidAttachment = effectiveFiles.find((file) => !isImageFile(file));
      if (invalidAttachment) {
        const message = '图片生成模式只支持图片作为参考图，请移除非图片附件后重试。';
        setStreamError(message);
        toast(message, 'warning');
        return false;
      }
    }

    const { imageEditArtifacts, localImageInputs } = await prepareImageGenerationInput({
      files: effectiveFiles,
      gatewayUrl,
      selectedImageEditReferenceArtifact,
      sessionId: sid,
      token,
    });

    return submitImageGeneration({
      activeSessionRef,
      appendImageGenerationSummaryMessage,
      generateImageForSession,
      ...(imageEditArtifacts ? { imageEditArtifacts } : {}),
      imageModelLabel,
      ...(localImageInputs ? { localImageInputs } : {}),
      onError: (message) => {
        setStreamError(message);
        toast(message, 'error');
      },
      onQueuedMessageConsumed: () =>
        cleanupConsumedQueuedMessage({
          gatewayUrl,
          queuedComposerScope,
          queuedMessageId: options?.queuedMessageId,
          sessionId: sid,
          token,
        }),
      requestSessionListRefresh,
      sessionId: sid,
      setLatestGeneratedImageResult,
      setMessages,
      setSessionReloadNonce,
      sourcePrompt: text,
      toast,
    });
  }

  if (matchedClientCommand?.action.kind === 'open_companion_panel') {
    bumpCompanionPanelSignal();
    cleanupConsumedQueuedMessage({
      gatewayUrl,
      queuedComposerScope,
      queuedMessageId: options?.queuedMessageId,
      sessionId: requestOriginSessionId,
      token,
    });
    return true;
  }

  if (matchedServerCommand) {
    // Server commands are actions, not chat messages. Clear the composer
    // immediately so the command is not left in the input while it runs.
    if (overrideText === undefined) {
      setInput('');
    }
    void executeServerCommand({
      command: matchedServerCommand,
      currentSessionId,
      gatewayUrl,
      rawInput: text,
      token,
      unavailableTitle:
        matchedServerCommand.action.kind === 'generate_handoff'
          ? '交接暂不可用'
          : matchedServerCommand.action.kind === 'compact_session'
            ? '压缩暂不可用'
            : `${matchedServerCommand.label} 暂不可用`,
      unavailableMessage: `需要先进入一个已有会话后再执行 ${matchedServerCommand.label}。`,
      onCard: (card) => appendCommandCard(card),
      onEvents: (events) => {
        setRightPanelState((prev) =>
          events.reduce((next, event) => applyChatRightPanelEvent(next, event), prev),
        );
        appendAssistantEventMessages(events);
      },
      onOpenRightPanel: () => {
        setRightOpen(true);
        setRightTab(
          matchedServerCommand.action.kind === 'compact_session' ? 'history' : 'overview',
        );
      },
    });
    requestSessionListRefresh();
    cleanupConsumedQueuedMessage({
      gatewayUrl,
      queuedComposerScope,
      queuedMessageId: options?.queuedMessageId,
      sessionId: requestOriginSessionId,
      token,
    });
    return true;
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
    if (preparedStandardInput.text.length > limits.maxChars) {
      const message = `消息（含附件摘要）超过当前 ${limits.maxChars.toLocaleString()} 字符上限，请缩短文本或移除附件后重试。内容已保留。`;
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
  const toolCallIds = new Set<string>();
  const liveToolCalls = new Map<string, LiveToolCallState>();
  let streamTerminalized = false;
  // 首轮沿用建会话时的选型，不再读取点击发送时可能尚未加载默认值的快照。
  const requestModelId = newSessionModel?.modelId ?? effectiveModelId;
  const requestProviderId = (newSessionModel?.providerId ?? effectiveProviderId) || undefined;
  const requestModelLabel = newSessionModel
    ? newSessionModel.modelLabel || requestModelId || undefined
    : (activeModelOption?.label ?? requestModelId) || undefined;
  const shouldSendExplicitSelection = shouldSendExplicitStreamModelSelection(
    sessionModelSelectionSourceRef.current,
    { sessionModesHydrated, effectiveModelId: requestModelId },
  );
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
  const closeCurrentStreamingRoundIntoMessage = (timestamp: number) => {
    // Cancel any pending RAF so the upcoming setStreamThinkingBlocks([])
    // / setStreamThinkingBuffer('') reset is not overwritten by a late flush.
    cancelThinkingFlush();
    cancelSegmentsFlush();
    drainStreamDeltas();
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
    if (!committed) return;
    accumulated = committed.accumulated;
    accumulatedThinking = committed.accumulatedThinking;
    accumulatedThinkingBlocks = committed.accumulatedThinkingBlocks;
    accumulatedSegments = committed.accumulatedSegments;
    syncStreamSnapshot();
    reasoningSegmentMeta.clear();
    liveToolCalls.clear();
    firstTokenLatencyAttached = committed.firstTokenLatencyAttached;
    currentRoundStartedAt = committed.currentRoundStartedAt;
  };

  /**
   * 网关切到下一轮时提交当前轮。必须在追加新内容之前调用（轮次边界只有在新一轮
   * 内容到达时才能观察到），且不能在 `usage` 事件上调用——本轮的工具结果在这之后
   * 才会到达，必须仍落在本轮消息里。
   */
  const closeRoundIfGatewayAdvanced = (options?: { gatewayOnly?: boolean }) => {
    const boundary = options?.gatewayOnly
      ? hasGatewayAdvancedRound({
          currentRoundIndex,
          lastCompletedRound: lastCompletedRoundIndex,
        })
      : shouldStartNewRound({
          currentRoundIndex,
          lastCompletedRound: lastCompletedRoundIndex,
          toolCalls: liveToolCalls.values(),
        });
    if (!boundary) {
      return;
    }
    const boundaryAt = Date.now();
    closeCurrentStreamingRoundIntoMessage(boundaryAt);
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
        toolCallIds.add(event.toolCallId);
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
        setReportedStreamUsage((previous) => mergeChatBackendUsageSnapshot(previous, event));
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
        toolCallIds.add(event.toolCallId);
        const hasPendingPermission = hasActivePendingPermissionRequest(event);
        const { accumulatedSegments: nextSegments, rawPendingPermissionRequestId } =
          applyStreamToolResult({
            accumulatedSegments,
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
            // 与 `onPermissionAsked` 保持对称：提问同样是「流暂停等用户输入」，
            // **不能**清空流式状态。
            //
            // 曾经这里调 `resetStreamState()`，它会 `setStreamBuffer('')`、
            // `setStreamingSegments([])`、`setRecoveredStreamSnapshot(null)`、
            // `setRecoveryActiveStream(null)` 并把 `currentAssistantStreamMessageIdRef`
            // 置 null。后果有三个，用户看到的就是「提问一弹出就断流」：
            //   1. 正在输出的助手内容被整体清空；
            //   2. `recoveryActiveStreamPresent` 变 false，attach 判定不再成立，
            //      回答后重启的那部分输出根本不会流回来（要靠刷新 / 切会话）；
            //   3. 助手消息 id 丢失，回答后的 delta 会重新铸 id，同一轮被拆成两条消息。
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
      toolCallIds.add(chunk.toolCallId);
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
      // question_asked already called resetStreamState(), so an unexpected onDone
      // would create a duplicate assistant message with a fresh ID. Bail out.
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
      const hasRenderableAssistantReply =
        finalAccumulatedText.trim().length > 0 ||
        accumulatedThinking.trim().length > 0 ||
        toolCallIds.size > 0;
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
        roundHasRenderableContent: hasRenderableRoundContent({
          accumulatedSegments: accumulatedSegments.length,
          accumulatedText: finalAccumulatedText,
          accumulatedThinking,
          liveToolCallCount: liveToolCalls.size,
        }),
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
      if (needsFinalRoundConfirmation) {
        // 空终轮不定稿：不写空的助手消息，改为下面向服务端有界确认。
      } else if (hasRenderableAssistantReply || !wasCancelled) {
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
      } else {
        // 正常收尾，或拿不到请求 id（确认链的条件同为空，会直接返回）——两种情形都必须
        // 保留这次快照：它同时负责用量 / 子会话 / 右栏刷新。收尾后「零刷新」是不可接受的退化。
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
      // 队列来源的发送撞上单飞锁：回流重排，不按错误终态处理。
      // 网关在落库用户消息**之前**就拒绝了这次请求，会话历史里不会有这条消息；弹
      // 「当前会话已有请求正在运行。」只会让用户以为消息丢了。
      // 回流必须排在 activeSessionRef 判定之前——用户可能已切走会话，但条目照样要回
      // 服务端队列；本地回填由编辑器按 payload.sessionId 自行判定归属。
      if (options?.queuedMessageId && code === 'SESSION_ALREADY_RUNNING') {
        reEnqueueRejectedQueuedMessage({
          attachmentItems: options.queuedAttachmentItems ?? [],
          gatewayUrl,
          itemId: options.queuedMessageId,
          sessionId: sid,
          text,
          token,
        });
        notifyQueuedMessageSendRejected({
          attachmentItems: options.queuedAttachmentItems ?? [],
          files: options.queuedFiles ?? [],
          itemId: options.queuedMessageId,
          sessionId: sid,
          text,
        });
        // 流状态复位只在仍停留在该会话时做：切走后这些 setter 属于新会话的视图，
        // 旧流的清理已被切换路径处理过，这里再动会清掉新会话的实时状态。
        if (ownsFrames && activeSessionRef.current === sid) {
          // 乐观用户气泡一并撤掉：消息未送达，不应留痕。
          if (userMessageId) {
            setMessages((previous) => previous.filter((item) => item.id !== userMessageId));
          }
          setSessionStateStatus('idle');
          resetStreamState();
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
      const errorMsgId = makeOrderedMessageId();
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
