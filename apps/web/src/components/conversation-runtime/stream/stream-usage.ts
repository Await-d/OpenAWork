import type { StreamUsageChunk } from '@openAwork/shared';

export interface ChatBackendUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  peakTotalTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  contextBudget?: StreamUsageChunk['contextBudget'];
  round: number;
  /**
   * 客户端收到这份上报的本地时刻（`Date.now()`）。
   *
   * 唯一用途：判定「当前正在生成的轮次是否已经被这份上报覆盖」——网关的 `usage`
   * 是**轮级**事件（每轮模型调用结束才发一次），而当前轮的正文/工具结果会持续流式
   * 到达。只有比较「当前轮开始时刻」与「最近一次上报时刻」，才能知道实时缓冲区里
   * 的增量是否已经被 `totalTokens` 计入；不记录就只能一直显示上一轮的值。
   */
  receivedAt?: number;
}

export function hasUsableReportedUsageSnapshot(
  snapshot: ChatBackendUsageSnapshot | null,
): snapshot is ChatBackendUsageSnapshot {
  return snapshot !== null && snapshot.totalTokens > 0;
}

function normalizeTokenCount(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }

  return Math.max(0, Math.round(value));
}

function normalizeOptionalTokenCount(value: number | undefined): number | undefined {
  return typeof value === 'number' ? normalizeTokenCount(value) : undefined;
}

export function toChatBackendUsageSnapshot(
  event: StreamUsageChunk,
  receivedAt?: number,
): ChatBackendUsageSnapshot {
  const reasoningTokens = normalizeOptionalTokenCount(event.reasoningTokens);
  const cacheReadTokens = normalizeOptionalTokenCount(event.cacheReadTokens);
  const cacheWriteTokens = normalizeOptionalTokenCount(event.cacheWriteTokens);
  return {
    inputTokens: normalizeTokenCount(event.inputTokens),
    outputTokens: normalizeTokenCount(event.outputTokens),
    totalTokens: normalizeTokenCount(event.totalTokens),
    peakTotalTokens: normalizeTokenCount(event.totalTokens),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(event.contextBudget ? { contextBudget: event.contextBudget } : {}),
    ...(receivedAt !== undefined ? { receivedAt } : {}),
    round: Math.max(1, Math.trunc(event.round)),
  };
}

export function mergeChatBackendUsageSnapshot(
  previous: ChatBackendUsageSnapshot | null,
  event: StreamUsageChunk,
  receivedAt?: number,
): ChatBackendUsageSnapshot {
  const next = toChatBackendUsageSnapshot(event, receivedAt);
  if (!previous) {
    return next;
  }

  if (next.round !== previous.round) {
    if (next.round < previous.round) {
      // 迟到的旧轮上报：token 值一概不采纳，`receivedAt` 也不能前进——
      // 它表示「最近一次有意义的覆盖时刻」，前进会让当前轮被误判成已上报。
      return previous;
    }
    return {
      ...next,
      peakTotalTokens: Math.max(previous.peakTotalTokens ?? previous.totalTokens, next.totalTokens),
    };
  }

  const primary = next.totalTokens >= previous.totalTokens ? next : previous;
  const fallback = primary === next ? previous : next;
  const reasoningTokens = primary.reasoningTokens ?? fallback.reasoningTokens;
  const cacheReadTokens = primary.cacheReadTokens ?? fallback.cacheReadTokens;
  const cacheWriteTokens = primary.cacheWriteTokens ?? fallback.cacheWriteTokens;
  const contextBudget = next.contextBudget ?? previous.contextBudget;
  return {
    ...primary,
    peakTotalTokens: Math.max(
      previous.peakTotalTokens ?? previous.totalTokens,
      next.peakTotalTokens ?? next.totalTokens,
    ),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(contextBudget ? { contextBudget } : {}),
    // 同一轮可能重复到达（SSE 重连重放）：时刻取最新一次，语义是「这份轮值
    // 最新被确认的时间」，与 token 值取大者互不影响。
    ...(receivedAt !== undefined ? { receivedAt } : {}),
  };
}
