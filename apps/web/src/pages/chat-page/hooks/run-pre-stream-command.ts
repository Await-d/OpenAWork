import type { CommandDescriptor, CommandResultCard, RunEvent } from '@openAwork/shared';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { ChatMessage } from '../../../components/conversation-runtime/messages/support.js';
import { toast } from '../../../components/common/feedback/ToastNotification.js';
import { isImageFile } from '../../../components/conversation-runtime/attachments/attachment-upload.js';
import { logger } from '../../../utils/log/logger.js';
import type { ChatRightPanelState } from '../state/chat-stream-state.js';
import type { RightPanelTabId } from '../panels/right-panel-tabs.js';
import type { ImageEditReferenceArtifact } from '../conversation/render/image-edit-reference-artifacts.js';
import { cleanupConsumedQueuedMessage } from './run-send-message-queue-helpers.js';
import { executeServerCommand } from '.././conversation/composer/server-command-item.js';
import { prepareImageGenerationInput } from '.././conversation/composer/prepare-image-generation-input.js';
import { submitImageGeneration } from '.././conversation/composer/submit-image-generation.js';
import { applyChatRightPanelEvent } from '.././state/chat-stream-state.js';
import type { SessionImageGenerationResponse } from './use-chat-image-generation.js';

/**
 * `sendMessage` 在**起流之前**要处理掉的一类输入：内置 client 命令、图片生成模式、
 * 服务端命令。
 *
 * 这三类都不是聊天消息——它们各自提前 `return`，永远走不到流式代码。此前它们内联在
 * `run-send-message.ts` 的 `runSendMessage` 里（约 196 行），与流式主体混在同一个函数体
 * 内，使该文件长期超出行数上限。这里按职责边界整块搬出，逻辑逐字未改。
 */
export interface PreStreamCommandContext {
  activeSessionRef: MutableRefObject<string | null>;
  appendAssistantEventMessages: (events: RunEvent[]) => void;
  appendCommandCard: (card: CommandResultCard) => void;
  appendImageGenerationSummaryMessage: (input: {
    artifactTitle: string;
    messageSummary: string;
    modelId: string;
    providerId: string;
    revisedPrompt: string | null;
    sourcePrompt: string;
  }) => void;
  bumpCompanionPanelSignal: () => void;
  currentSessionId: string | null;
  effectiveFiles: File[];
  ensureSession: () => Promise<{ sessionId: string }>;
  /** 显式指定的目标会话（重试 / 分支等场景），优先于 `ensureSession()`。 */
  forcedSessionId: string | undefined;
  gatewayUrl: string;
  generateImageForSession: (params: {
    inputArtifacts?:
      | { artifactId: string; fileName?: string | undefined; mimeType?: string | undefined }[]
      | undefined;
    prompt: string;
    sessionId: string;
  }) => Promise<SessionImageGenerationResponse>;
  hasConfiguredImageModel: boolean;
  imageGenerationMode: boolean;
  imageModelLabel: string;
  /** 调用方已匹配好的客户端命令（本函数只负责执行）。 */
  matchedClientCommand: { action: { kind: string }; label: string } | null;
  /** 调用方已匹配好的服务端命令（本函数只负责执行）。 */
  matchedServerCommand: CommandDescriptor | null;
  openBrowserPreview: (url: string, mode?: 'newTab' | 'currentTab') => void;
  /** 原始 `overrideText`：`undefined` 表示用户在输入框里发的（需要清空输入框）。 */
  overrideText: string | undefined;
  queuedComposerScope: string | null;
  queuedMessageId: string | undefined;
  requestOriginSessionId: string | null;
  requestSessionListRefresh: () => void;
  selectedImageEditReferenceArtifact: ImageEditReferenceArtifact | null;
  setInput: Dispatch<SetStateAction<string>>;
  setLatestGeneratedImageResult: Dispatch<
    SetStateAction<{ artifactId: string; artifactTitle: string; modelLabel: string } | null>
  >;
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  setRightOpen: (value: boolean | ((prev: boolean) => boolean)) => void;
  setRightPanelState: Dispatch<SetStateAction<ChatRightPanelState>>;
  setRightTab: Dispatch<SetStateAction<RightPanelTabId>>;
  setSessionReloadNonce: Dispatch<SetStateAction<number>>;
  setStreamError: (action: SetStateAction<string | null>) => void;
  text: string;
  token: string | null;
}

/**
 * 尝试把本次输入当作「起流前命令」处理掉。
 *
 * @returns `undefined` = 不是命令，调用方继续走流式；否则就是该直接返回给
 * `sendMessage` 的布尔结果（`true` 已处理、`false` 失败或用户取消）。
 */
export async function runPreStreamCommand(
  ctx: PreStreamCommandContext,
): Promise<boolean | undefined> {
  const {
    activeSessionRef,
    appendAssistantEventMessages,
    appendCommandCard,
    appendImageGenerationSummaryMessage,
    bumpCompanionPanelSignal,
    currentSessionId,
    effectiveFiles,
    ensureSession,
    forcedSessionId,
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
    queuedMessageId,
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
  } = ctx;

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
        queuedMessageId,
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
      sid = forcedSessionId ?? (await ensureSession()).sessionId;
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
          queuedMessageId,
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
      queuedMessageId,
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
      // 事件 / 卡片只在「命令发起时的会话仍是当前会话」时落库：服务端命令
      // （尤其 `/compact`）是异步往返，切走后落库就会把压缩卡片写进新会话。
      isSessionActive: (sessionId) => activeSessionRef.current === sessionId,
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
      queuedMessageId,
      sessionId: requestOriginSessionId,
      token,
    });
    return true;
  }

  return undefined;
}
