/**
 * team-composer-stats · team 端输入框下方统计栏数据派生
 *
 * 与 chat 端 `useChatPageDerivations.composerStatsData` 同口径，但 team 侧没有
 * `assistantUsageDetails` / `modelPrices` / 压缩记录，故只基于本会话的
 * `messages`、流式缓冲区与 `reportedStreamUsage` 做轻量派生：
 * - 上下文占用：复用共享 `buildChatContextUsageSnapshot`（与 chat 同判据）；
 * - 轮数 / token / 耗时：从 assistant 消息的 `providerUsage`、`durationMs` 累加；
 * - 费用与压缩计数：team 侧暂无对应数据源，保持 0 / 省略（详情面板自动隐藏）。
 */

import type { ComposerStatsData } from '../../../components/chat/composer/ComposerStatsBar.js';
import {
  buildChatContextUsageSnapshot,
  resolveEffectiveContextWindow,
} from '../../../components/conversation-runtime/messages/context-usage.js';
import type { ChatMessage } from '../../../components/conversation-runtime/messages/support.js';
import {
  estimateContextMessageTokens,
  estimateTokenCount,
  filterChatMessagesForContext,
  readCompactionTranscriptState,
} from '../../../components/conversation-runtime/messages/support.js';
import type { ChatBackendUsageSnapshot } from '../../../components/conversation-runtime/stream/stream-usage.js';
import { hasUsableReportedUsageSnapshot } from '../../../components/conversation-runtime/stream/stream-usage.js';

export interface BuildTeamComposerStatsInput {
  messages: ChatMessage[];
  streaming: boolean;
  streamBuffer: string;
  reportedStreamUsage: ChatBackendUsageSnapshot | null;
  /** 模型上下文窗口（未叠加会话级挡位；由 resolveEffectiveContextWindow 统一解析）。 */
  contextWindow?: number;
  contextWindowOverride?: number;
  hiddenMessageCount: number;
  childSessionCount: number;
  sessionTaskCount?: number;
}

export function buildTeamComposerStatsData(
  input: BuildTeamComposerStatsInput,
): ComposerStatsData | null {
  const {
    messages,
    streaming,
    streamBuffer,
    reportedStreamUsage,
    contextWindow,
    contextWindowOverride,
    hiddenMessageCount,
    childSessionCount,
    sessionTaskCount = 0,
  } = input;

  const assistantMessages = messages.filter(
    (message) => message.role === 'assistant' && readCompactionTranscriptState(message) === null,
  );

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let reasoningTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let totalDurationMs = 0;

  for (const message of assistantMessages) {
    const usage = message.providerUsage;
    if (usage) {
      totalInputTokens += usage.inputTokens ?? 0;
      totalOutputTokens += usage.outputTokens ?? 0;
      reasoningTokens += usage.reasoningTokens ?? 0;
      cacheReadTokens += usage.cacheReadTokens ?? 0;
      cacheWriteTokens += usage.cacheWriteTokens ?? 0;
    } else {
      totalOutputTokens += message.tokenEstimate ?? estimateTokenCount(message.content);
    }
    totalDurationMs += message.durationMs ?? 0;
  }

  const reported = hasUsableReportedUsageSnapshot(reportedStreamUsage)
    ? reportedStreamUsage
    : undefined;
  const historicalTokens = filterChatMessagesForContext(messages).reduce(
    (sum, message) => sum + estimateContextMessageTokens(message),
    0,
  );
  const streamingOutputTokens = streaming && streamBuffer ? estimateTokenCount(streamBuffer) : 0;
  const contextSnapshot = buildChatContextUsageSnapshot({
    contextWindow:
      reported?.contextBudget?.windowTokens ??
      resolveEffectiveContextWindow(contextWindow, contextWindowOverride),
    autoCompactThresholdTokens: reported?.contextBudget?.autoCompactThresholdTokens,
    historicalTokens,
    reportedTotalTokens: reported ? (reported.peakTotalTokens ?? reported.totalTokens) : undefined,
    streamingTotalTokens: historicalTokens + streamingOutputTokens,
  });

  if (assistantMessages.length === 0 && !streaming) {
    return null;
  }

  return {
    totalCostUsd: 0,
    currentRoundCostUsd: 0,
    totalInputTokens,
    totalOutputTokens,
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    contextUsedTokens: contextSnapshot?.usedTokens ?? 0,
    contextMaxTokens: contextSnapshot?.maxTokens ?? 0,
    contextIsEstimated: contextSnapshot?.estimated ?? true,
    ...(contextSnapshot?.inflightTokens
      ? { contextInflightTokens: contextSnapshot.inflightTokens }
      : {}),
    messageTurns: assistantMessages.length,
    hiddenMessageCount,
    serverTotalTurnCount: null,
    compactionCount: 0,
    childSessionCount,
    sessionTaskCount,
    averageTokensPerSecond:
      totalDurationMs > 0 ? totalOutputTokens / (totalDurationMs / 1000) : undefined,
    totalDurationMs,
    streaming,
  };
}
