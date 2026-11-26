import { useCallback } from 'react';
import type { SessionMessageRatingRecord, SessionMessageRatingValue } from '@openAwork/web-client';
import type { InputImageContent } from '@openAwork/shared';
import type { ChatMessage } from '../../../components/conversation-runtime/messages/support.js';
import { parseAssistantEventContent } from '../../../components/conversation-runtime/messages/support.js';
import { getCopyableMessageText } from '../../../components/conversation-runtime/messages/copyable-message-text.js';
import { copyTextToClipboard } from '../../../components/layout/file-tree/file-tree-actions.js';

export interface HistoryEditPrompt {
  hasCodeMarkers: boolean;
  inputParts?: InputImageContent[];
  messageId: string;
  text: string;
}

export interface RetryPrompt {
  inputParts?: InputImageContent[];
  sourceMessageId: string;
  text: string;
}

export interface MessageActionItem {
  id: string;
  label: string;
  onClick: () => void;
}

export interface UseChatMessageActionsOptions {
  messages: ChatMessage[];
  messageRatings: Record<string, SessionMessageRatingRecord>;
  onToggleMessageRating: (message: ChatMessage, rating: SessionMessageRatingValue) => void;
  setHistoryEditPrompt: React.Dispatch<React.SetStateAction<HistoryEditPrompt | null>>;
  setRetryPrompt: React.Dispatch<React.SetStateAction<RetryPrompt | null>>;
}

export interface UseChatMessageActionsReturn {
  getCopyableMessageText: (message: ChatMessage) => string;
  handleCopyMessage: (message: ChatMessage) => void;
  handleCopyMessageGroup: (groupMessages: ChatMessage[]) => void;
  handleEditRetryMessage: (message: ChatMessage) => void;
  handleRetryMessage: (messageId: string) => void;
  findRetrySource: (
    messageId: string,
  ) => { id: string; inputParts?: InputImageContent[]; text: string } | null;
  isHistoricalUserMessage: (messageId: string) => boolean;
  containsCodeMarkers: (text: string) => boolean;
  buildMessageActions: (message: ChatMessage) => MessageActionItem[];
}

/**
 * 判断是否为「压缩标记」内容（`{"type":"compaction"}`，即系统提示而非可重试的助手回合）。
 *
 * 必须留在模块级：try 内的 `?.` / `===` 是值块，会让编译器报
 * "Support value blocks … within a try/catch statement" 并放弃优化整个 hook（实测）。
 */
function isCompactionMarkerContent(content: string): boolean {
  try {
    const parsed = JSON.parse(content) as { type?: unknown };
    return parsed?.type === 'compaction';
  } catch {
    return false;
  }
}

export function useChatMessageActions(
  options: UseChatMessageActionsOptions,
): UseChatMessageActionsReturn {
  const { messages, messageRatings, onToggleMessageRating, setHistoryEditPrompt, setRetryPrompt } =
    options;

  const findRetrySource = useCallback(
    (messageId: string): { id: string; inputParts?: InputImageContent[]; text: string } | null => {
      const index = messages.findIndex((item) => item.id === messageId);
      if (index === -1) return null;
      for (let cursor = index; cursor >= 0; cursor -= 1) {
        const candidate = messages[cursor];
        if (candidate?.role === 'user') {
          const inputParts = extractInputImageParts(candidate.rawContent);
          return {
            id: candidate.id,
            text: candidate.content,
            ...(inputParts.length > 0 ? { inputParts } : {}),
          };
        }
      }
      return null;
    },
    [messages],
  );

  const isHistoricalUserMessage = useCallback(
    (messageId: string): boolean => {
      const index = messages.findIndex((item) => item.id === messageId && item.role === 'user');
      return index !== -1 && index < messages.length - 1;
    },
    [messages],
  );

  const containsCodeMarkers = useCallback((text: string): boolean => {
    return /```|<file\s+name=|diff --git|^\s*(import|export|function|const|let|class)\s+/m.test(
      text,
    );
  }, []);

  const handleCopyMessage = useCallback((message: ChatMessage) => {
    void copyTextToClipboard(getCopyableMessageText(message)).catch(() => undefined);
  }, []);

  const handleCopyMessageGroup = useCallback((groupMessages: ChatMessage[]) => {
    const combinedText = groupMessages
      .map((message) => getCopyableMessageText(message))
      .filter((text) => text.trim().length > 0)
      .join('\n\n');

    if (combinedText.length === 0) {
      return;
    }

    void copyTextToClipboard(combinedText).catch(() => undefined);
  }, []);

  const handleEditRetryMessage = useCallback(
    (message: ChatMessage) => {
      const inputParts = extractInputImageParts(message.rawContent);
      setHistoryEditPrompt({
        messageId: message.id,
        text: message.content,
        hasCodeMarkers: containsCodeMarkers(message.content),
        ...(inputParts.length > 0 ? { inputParts } : {}),
      });
    },
    [containsCodeMarkers, setHistoryEditPrompt],
  );

  const handleRetryMessage = useCallback(
    (messageId: string) => {
      const retrySource = findRetrySource(messageId);
      if (!retrySource) return;
      setRetryPrompt({
        sourceMessageId: retrySource.id,
        text: retrySource.text,
        ...(retrySource.inputParts ? { inputParts: retrySource.inputParts } : {}),
      });
    },
    [findRetrySource, setRetryPrompt],
  );

  const buildMessageActions = useCallback(
    (message: ChatMessage): MessageActionItem[] => {
      // Compaction markers are system notices, not retriable assistant turns.
      if (message.role === 'assistant') {
        // 解析（含 try/catch 与 `?.`）下沉到模块级 `isCompactionMarkerContent`。
        if (isCompactionMarkerContent(message.content)) {
          return [
            {
              id: 'copy',
              label: '复制',
              onClick: () => handleCopyMessage(message),
            },
          ];
        }
        const assistantEvent = parseAssistantEventContent(message.content);
        if (assistantEvent?.kind === 'compaction') {
          return [
            {
              id: 'copy',
              label: '复制',
              onClick: () => handleCopyMessage(message),
            },
          ];
        }
      }

      return [
        {
          id: 'copy',
          label: '复制',
          onClick: () => handleCopyMessage(message),
        },
        ...(message.role === 'assistant' && message.rawContent
          ? [
              {
                id: 'rate-up',
                label: messageRatings[message.id]?.rating === 'up' ? '👍 已赞' : '👍',
                onClick: () => void onToggleMessageRating(message, 'up'),
              },
              {
                id: 'rate-down',
                label: messageRatings[message.id]?.rating === 'down' ? '👎 已踩' : '👎',
                onClick: () => void onToggleMessageRating(message, 'down'),
              },
            ]
          : []),
        ...(message.role === 'user'
          ? [
              {
                id: 'edit-retry',
                label: '编辑重试',
                onClick: () => handleEditRetryMessage(message),
              },
            ]
          : [
              {
                id: 'retry',
                label: '重试',
                onClick: () => handleRetryMessage(message.id),
              },
            ]),
      ];
    },
    [
      handleCopyMessage,
      handleEditRetryMessage,
      handleRetryMessage,
      messageRatings,
      onToggleMessageRating,
    ],
  );

  return {
    getCopyableMessageText,
    handleCopyMessage,
    handleCopyMessageGroup,
    handleEditRetryMessage,
    handleRetryMessage,
    findRetrySource,
    isHistoricalUserMessage,
    containsCodeMarkers,
    buildMessageActions,
  };
}

function extractInputImageParts(rawContent: unknown): InputImageContent[] {
  if (!Array.isArray(rawContent)) return [];
  return rawContent.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    if (record['type'] !== 'input_image') return [];
    const part: InputImageContent = {
      type: 'input_image',
      ...(typeof record['artifactId'] === 'string' ? { artifactId: record['artifactId'] } : {}),
      ...(typeof record['fileName'] === 'string' ? { fileName: record['fileName'] } : {}),
      ...(typeof record['imageUrl'] === 'string' ? { imageUrl: record['imageUrl'] } : {}),
      ...(typeof record['mimeType'] === 'string' ? { mimeType: record['mimeType'] } : {}),
    };
    return [part];
  });
}
