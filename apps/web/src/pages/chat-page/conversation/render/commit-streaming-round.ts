import type {
  ChatMessage,
  ChatMessagePart,
} from '../../../../components/conversation-runtime/messages/support.js';
import {
  estimateTokenCount,
  replaceOrAppendStreamedAssistantMessage,
} from '../../../../components/conversation-runtime/messages/support.js';
import { contentFromParts } from '../../../../components/conversation-runtime/messages/trace-codec.js';
import { makeOrderedMessageId } from '../../../../components/conversation-runtime/messages/ordered-id.js';
import type { StreamingThinkingBlock } from '../../../../components/conversation-runtime/stream/streaming-thinking.js';
import type { LiveToolCallState } from './chat-page-utils.js';

export interface CommitStreamingRoundOptions {
  accumulated: string;
  accumulatedSegments: ChatMessagePart[];
  accumulatedThinking: string;
  accumulatedThinkingBlocks: StreamingThinkingBlock[];
  buildTraceMessage: (
    messageId: string,
    textContent: string,
  ) => {
    content: string;
    parts: ChatMessagePart[];
    reasoningBlocksEndedFlags?: boolean[];
    reasoningBlocksDurationsMs?: number[];
  };
  clientRequestId?: string;
  currentAssistantStreamMessageIdRef: React.MutableRefObject<string | null>;
  currentRoundStartedAt: number;
  firstTokenLatencyAttached: boolean;
  firstTokenObservedAt: number | null;
  liveToolCalls: Map<string, LiveToolCallState>;
  requestAgentId?: string;
  requestModelLabel?: string;
  requestProviderId?: string;
  requestStartedAt: number;
  setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
  setStreamBuffer: React.Dispatch<React.SetStateAction<string>>;
  setStreamThinkingBlocks: React.Dispatch<React.SetStateAction<StreamingThinkingBlock[]>>;
  setStreamThinkingBuffer: React.Dispatch<React.SetStateAction<string>>;
  setStreamingSegments: React.Dispatch<React.SetStateAction<ChatMessagePart[]>>;
  streamRevealNextAllowedAtRef: React.MutableRefObject<number>;
  streamRevealTargetCodePointsRef: React.MutableRefObject<string[]>;
  streamRevealTargetRef: React.MutableRefObject<string>;
  streamRevealVisibleCodePointCountRef: React.MutableRefObject<number>;
  streamRevealVisibleRef: React.MutableRefObject<string>;
  timestamp: number;
}

export interface CommitStreamingRoundResult {
  accumulated: string;
  accumulatedSegments: ChatMessagePart[];
  accumulatedThinking: string;
  accumulatedThinkingBlocks: StreamingThinkingBlock[];
  currentRoundStartedAt: number;
  firstTokenLatencyAttached: boolean;
}

export function commitStreamingRound(
  options: CommitStreamingRoundOptions,
): CommitStreamingRoundResult | null {
  const {
    accumulated,
    accumulatedSegments,
    accumulatedThinking,
    accumulatedThinkingBlocks,
    buildTraceMessage,
    clientRequestId,
    currentAssistantStreamMessageIdRef,
    currentRoundStartedAt,
    firstTokenLatencyAttached,
    firstTokenObservedAt,
    liveToolCalls,
    requestAgentId,
    requestModelLabel,
    requestProviderId,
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
  } = options;

  const closingMessageId = currentAssistantStreamMessageIdRef.current;
  if (!closingMessageId) return null;
  if (
    liveToolCalls.size === 0 &&
    accumulatedThinking.trim().length === 0 &&
    accumulated.trim().length === 0
  ) {
    return null;
  }

  const {
    content: traceContent,
    parts: legacyParts,
    reasoningBlocksEndedFlags,
    reasoningBlocksDurationsMs,
  } = buildTraceMessage(closingMessageId, accumulated);
  const parts = accumulatedSegments.length > 0 ? accumulatedSegments : legacyParts;
  // `content` 必须与 `parts` 同源（不变量 `content === contentFromParts(parts)`）：
  // `buildTraceMessage` 只拿到正文，生成的 trace 里没有 `toolCalls`；若 parts 取自流式
  // 分段而 content 仍用那份 trace，两者描述的就是**不同的消息**——任何按 `content`
  // 重建 parts 的路径（快照对账 / 导出 / 等价比较）都会认为这条消息没有工具调用，
  // 工具卡随之退回「执行中」且只能靠整页刷新恢复。
  const content =
    accumulatedSegments.length > 0 ? contentFromParts(accumulatedSegments) : traceContent;
  const alignedReasoningMetadata = alignReasoningMetadata(
    parts,
    reasoningBlocksEndedFlags,
    reasoningBlocksDurationsMs,
  );
  const roundToolCallIds = new Set(liveToolCalls.keys());
  const shouldAttachFirstTokenLatency = firstTokenObservedAt !== null && !firstTokenLatencyAttached;

  setMessages((prev) =>
    replaceOrAppendStreamedAssistantMessage(
      prev,
      {
        id: closingMessageId,
        role: 'assistant',
        content,
        ...(clientRequestId ? { clientRequestId } : {}),
        parts,
        ...(alignedReasoningMetadata.endedFlags
          ? { reasoningBlocksEndedFlags: alignedReasoningMetadata.endedFlags }
          : {}),
        ...(alignedReasoningMetadata.durationsMs
          ? { reasoningBlocksDurationsMs: alignedReasoningMetadata.durationsMs }
          : {}),
        createdAt: timestamp,
        durationMs: timestamp - currentRoundStartedAt,
        tokenEstimate: estimateTokenCount(
          [accumulatedThinking, accumulated].filter((item) => item.trim().length > 0).join('\n\n'),
        ),
        toolCallCount: roundToolCallIds.size,
        providerId: requestProviderId,
        model: requestModelLabel,
        agentId: requestAgentId,
        ...(shouldAttachFirstTokenLatency && firstTokenObservedAt !== null
          ? { firstTokenLatencyMs: firstTokenObservedAt - requestStartedAt }
          : {}),
        status: 'completed',
      },
      roundToolCallIds,
    ),
  );

  setStreamBuffer('');
  setStreamThinkingBuffer('');
  setStreamingSegments([]);
  setStreamThinkingBlocks([]);
  streamRevealTargetRef.current = '';
  streamRevealVisibleRef.current = '';
  streamRevealTargetCodePointsRef.current = [];
  streamRevealVisibleCodePointCountRef.current = 0;
  streamRevealNextAllowedAtRef.current = 0;
  currentAssistantStreamMessageIdRef.current = makeOrderedMessageId();

  return {
    accumulated: '',
    accumulatedSegments: [],
    accumulatedThinking: '',
    accumulatedThinkingBlocks: [],
    currentRoundStartedAt: timestamp,
    firstTokenLatencyAttached: shouldAttachFirstTokenLatency ? true : firstTokenLatencyAttached,
  };
}

function alignReasoningMetadata(
  parts: ChatMessagePart[],
  endedFlags: boolean[] | undefined,
  durationsMs: number[] | undefined,
): { endedFlags?: boolean[]; durationsMs?: number[] } {
  const reasoningParts = parts.filter((part) => part.type === 'reasoning');
  if (reasoningParts.length === 0) return {};
  if (
    reasoningParts.length === (endedFlags?.length ?? 0) &&
    reasoningParts.length === (durationsMs?.length ?? 0)
  ) {
    return { endedFlags, durationsMs };
  }
  const hasPartTiming = reasoningParts.some(
    (part) => typeof part.startedAt === 'number' || typeof part.endedAt === 'number',
  );
  if (!hasPartTiming) return {};
  return {
    endedFlags: reasoningParts.map((part) => part.endedAt !== undefined),
    durationsMs: reasoningParts.map((part) =>
      typeof part.startedAt === 'number' &&
      typeof part.endedAt === 'number' &&
      part.endedAt >= part.startedAt
        ? part.endedAt - part.startedAt
        : -1,
    ),
  };
}
