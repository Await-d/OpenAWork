import type {
  ChatMessage,
  ChatUsageDetails,
} from '../../../../components/conversation-runtime/messages/support.js';
import { estimateTokenCount } from '../../../../components/conversation-runtime/messages/support.js';
import { readCompactionTranscriptState } from '../../../../components/conversation-runtime/messages/compaction.js';
import type { ModelPriceEntry } from './chat-page-utils.js';
import { estimateModelUsageCost, resolveModelPriceEntry } from './chat-page-utils.js';

/**
 * 这条消息是否是「压缩相关」的助手消息（marker / 显示副本）。
 *
 * 三者都落库为 `role: 'assistant'`，但都不是模型真的一轮回复：
 * `marker` 是模型面向的摘要锚点，`assistant_event` / `card` 是它在转录里的显示副本。
 * 计入轮次会让**每次压缩把轮数 +1**，其摘要正文还会被 `estimateTokenCount`
 * 当成输出 token 累加，进而污染平均输出速率。
 */
function isCompactionNotice(message: ChatMessage): boolean {
  return message.role === 'assistant' && readCompactionTranscriptState(message) !== null;
}

interface AssistantUsageInput {
  messages: ChatMessage[];
  modelPrices: ModelPriceEntry[];
  activeProviderId: string;
  activeModelId: string;
  activeModelLabel: string | undefined;
}

/** 前文累计量和价格均重新计算，仅在所有展示值相同时复用旧 usage。 */
export function buildAssistantUsageDetails(
  input: AssistantUsageInput,
  previous: Map<string, ChatUsageDetails> | null,
): Map<string, ChatUsageDetails> {
  const usageByMessageId = new Map<string, ChatUsageDetails>();
  let contextTokens = 0;
  let requestIndex = 0;
  let unchanged = previous !== null;

  for (const message of input.messages) {
    const providerUsage = message.role === 'assistant' ? message.providerUsage : undefined;
    const messageTokens =
      providerUsage?.outputTokens ?? message.tokenEstimate ?? estimateTokenCount(message.content);

    if (message.role === 'assistant' && !isCompactionNotice(message)) {
      requestIndex += 1;
      const inputTokens = providerUsage?.inputTokens ?? contextTokens;
      const outputTokens = providerUsage?.outputTokens ?? messageTokens;
      const reasoningTokens = providerUsage?.reasoningTokens;
      const cacheReadTokens = providerUsage?.cacheReadTokens ?? 0;
      const cacheWriteTokens = providerUsage?.cacheWriteTokens ?? 0;
      const matchedPrice = resolveModelPriceEntry(input.modelPrices, [
        message.providerId ? `${message.providerId}/${message.model ?? ''}` : undefined,
        input.activeProviderId ? `${input.activeProviderId}/${input.activeModelId}` : undefined,
        message.model,
        input.activeModelId,
        input.activeModelLabel,
      ]);
      const totalTokens = providerUsage?.totalTokens ?? inputTokens + outputTokens;
      const estimatedCostUsd = matchedPrice
        ? estimateModelUsageCost({
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            price: matchedPrice,
          })
        : undefined;
      const tokensPerSecond =
        message.durationMs && message.durationMs > 0
          ? outputTokens / (message.durationMs / 1000)
          : undefined;
      const cached = previous?.get(message.id);
      const usage =
        cached &&
        Object.is(cached.requestIndex, requestIndex) &&
        Object.is(cached.inputTokens, inputTokens) &&
        Object.is(cached.outputTokens, outputTokens) &&
        Object.is(cached.totalTokens, totalTokens) &&
        Object.is(cached.reasoningTokens, reasoningTokens) &&
        Object.is(cached.cacheReadTokens, cacheReadTokens) &&
        Object.is(cached.cacheWriteTokens, cacheWriteTokens) &&
        Object.is(cached.estimatedCostUsd, estimatedCostUsd) &&
        Object.is(cached.durationMs, message.durationMs) &&
        Object.is(cached.firstTokenLatencyMs, message.firstTokenLatencyMs) &&
        Object.is(cached.tokensPerSecond, tokensPerSecond)
          ? cached
          : {
              requestIndex,
              inputTokens,
              outputTokens,
              totalTokens,
              reasoningTokens,
              cacheReadTokens,
              cacheWriteTokens,
              estimatedCostUsd,
              durationMs: message.durationMs,
              firstTokenLatencyMs: message.firstTokenLatencyMs,
              tokensPerSecond,
            };
      usageByMessageId.set(message.id, usage);
      unchanged = unchanged && usage === cached;
    }
    contextTokens += messageTokens;
  }

  return unchanged && previous?.size === usageByMessageId.size ? previous : usageByMessageId;
}
