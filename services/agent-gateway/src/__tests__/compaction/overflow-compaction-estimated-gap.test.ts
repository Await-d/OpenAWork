/**
 * 溢出恢复的本地兜底不能依赖「上游报错文案能被解析出数字」。
 *
 * 背景（真实缺陷）：`runOverflow` 的第①②级（快速投影丢弃、工具输出激进截断）
 * 都以 `parseContextLimitError` 解析出 `maxTokens > 0` 为前提。中转/非 OpenAI 系
 * 渠道一旦报错文案不在关键词表、或抽不出两个数字，`discoveredLimit` 就是
 * undefined —— 两级零成本本地恢复被整体跳过，直接落到最重的第④级 LLM 摘要
 * （它读的是刚刚溢出过的全量历史，最不可能成功），于是「压缩失败」。
 *
 * 而 `reactiveCompactByTokenGap` 本身早就写好了「gap 不可解析就丢 20% 组」的
 * 兜底分支——只是调用方从不给它 undefined，那段是死代码。
 *
 * 本文件锁定三条行为：
 * 1. 溢出但解析不出数字时，用本地估算 + 有效窗口算 gap，仍然先走快速投影；
 * 2. 连有效窗口都没有时，把 undefined gap 交给快速投影的 20% 兜底；
 * 3. 工具输出激进截断同样接受估算值，不再被 `maxTokens > 0` 挡住。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '@openAwork/shared';

const mocks = vi.hoisted(() => ({
  executeSessionCompaction: vi.fn(),
  listSessionMessagesV2: vi.fn(),
  publishSessionRunEvent: vi.fn(),
  trySessionMemoryCompaction: vi.fn(),
  reactiveCompactByTokenGap: vi.fn(),
  aggressiveTruncateToolOutputs: vi.fn(),
  parseContextLimitError: vi.fn(),
  resolveEffectiveContextWindow: vi.fn(),
  isAutoCompactCircuitBreakerTripped: vi.fn(),
  getCompactionProviderConfig: vi.fn(),
  resolveCompactionRoute: vi.fn(),
  sqliteGet: vi.fn(),
  recordDiscoveredContextWindow: vi.fn(),
  persistCompactionProjection: vi.fn(),
}));

vi.mock('../../session/session-compaction.js', () => ({
  executeSessionCompaction: mocks.executeSessionCompaction,
  isAutoCompactCircuitBreakerTripped: mocks.isAutoCompactCircuitBreakerTripped,
}));
vi.mock('../../message/message-v2-adapter.js', () => ({
  listSessionMessagesV2: mocks.listSessionMessagesV2,
  listActiveSessionMessagesV2: mocks.listSessionMessagesV2,
}));
vi.mock('../../session/session-run-events.js', () => ({
  publishSessionRunEvent: mocks.publishSessionRunEvent,
}));
vi.mock('../../compaction/session-memory-compact.js', () => ({
  trySessionMemoryCompaction: mocks.trySessionMemoryCompaction,
}));
vi.mock('../../compaction/reactive-compact.js', () => ({
  reactiveCompactByTokenGap: mocks.reactiveCompactByTokenGap,
}));
vi.mock('../../compaction/context-window-resolver.js', () => ({
  AGGRESSIVE_TRUNCATION_CONFIG: {
    targetTokenRatio: 0.5,
    charsPerToken: 4,
    minOutputSizeToTruncate: 500,
    maxTruncateAttempts: 20,
  },
  aggressiveTruncateToolOutputs: mocks.aggressiveTruncateToolOutputs,
  parseContextLimitError: mocks.parseContextLimitError,
  resolveEffectiveContextWindow: mocks.resolveEffectiveContextWindow,
  recordDiscoveredContextWindow: mocks.recordDiscoveredContextWindow,
}));
vi.mock('../../compaction/compaction-projection.js', () => ({
  persistCompactionProjection: mocks.persistCompactionProjection,
}));
vi.mock('../../infra/db.js', () => ({ sqliteGet: mocks.sqliteGet }));
vi.mock('../../provider/provider-config.js', () => ({
  getCompactionProviderConfig: mocks.getCompactionProviderConfig,
}));
vi.mock('../../provider/model-router.js', () => ({
  resolveCompactionRoute: mocks.resolveCompactionRoute,
}));

import { orchestrateAutomaticCompaction } from '../../compaction/automatic-compaction-orchestrator.js';

const route = {
  model: 'model',
  apiBaseUrl: 'http://localhost',
  apiKey: 'key',
  contextWindow: 100_000,
  maxTokens: 2_000,
  temperature: 0,
  upstreamProtocol: 'chat_completions' as const,
  requestOverrides: {},
  supportsThinking: false,
};
const settings = { auto: true, strategy: 'tail_keep' as const, prune: true, recentMessagesKept: 2 };

/** 每条 10K token 的文本消息，便于用估算值稳定超过窗口。 */
const bigMessage = (id: string, role: Message['role']): Message => ({
  id,
  role,
  content: [{ type: 'text', text: 'x'.repeat(40_000) }],
  createdAt: 1,
});

const history: Message[] = Array.from({ length: 12 }, (_unused, index) =>
  bigMessage(`m${index + 1}`, index % 2 === 0 ? 'user' : 'assistant'),
);

function overflowInput() {
  return {
    kind: 'overflow' as const,
    input: {
      userId: 'u',
      sessionId: 's',
      metadataJson: '{}',
      clientRequestId: 'c',
      runId: 'r',
      route,
      compactionSettings: settings,
      signal: new AbortController().signal,
      round: 1,
      requestKind: 'conversation' as const,
      roundResult: {
        overflow: true,
        stopReason: 'error',
        upstreamError: new Error('该模型的输入有点长'),
      },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveEffectiveContextWindow.mockReturnValue(100_000);
  mocks.isAutoCompactCircuitBreakerTripped.mockReturnValue(false);
  mocks.listSessionMessagesV2.mockReturnValue(history);
  mocks.getCompactionProviderConfig.mockResolvedValue(null);
  mocks.executeSessionCompaction.mockResolvedValue({
    durableSummary: { newlySummarizedMessages: 1, totalRepresentedMessages: 1, signature: 'sig' },
    metadataJson: '{"compacted":true}',
    metadata: {},
    summary: '摘要',
  });
  mocks.reactiveCompactByTokenGap.mockReturnValue(null);
  mocks.aggressiveTruncateToolOutputs.mockReturnValue({ success: false, sufficient: false });
  mocks.trySessionMemoryCompaction.mockResolvedValue(null);
  mocks.parseContextLimitError.mockReturnValue(null);
  mocks.persistCompactionProjection.mockReturnValue({
    metadataJson: '{"projected":true}',
    signature: 'reactive-sig',
    historyTokenEstimate: { before: 120_000, after: 60_000 },
  });
});

describe('溢出恢复：解析不出数字时不得跳过本地兜底', () => {
  it('uses the local estimate as the token gap when the error carries no numbers', async () => {
    mocks.parseContextLimitError.mockReturnValue({
      currentTokens: 0,
      maxTokens: 0,
      errorType: 'token_limit_exceeded_string',
    });
    mocks.reactiveCompactByTokenGap.mockReturnValue({
      recovered: true,
      droppedGroups: 3,
      droppedMessages: 5,
      tokensFreed: 40_000,
      remainingMessages: history.slice(5),
    });

    const result = await orchestrateAutomaticCompaction(overflowInput());

    expect(mocks.reactiveCompactByTokenGap).toHaveBeenCalledTimes(1);
    const gap = mocks.reactiveCompactByTokenGap.mock.calls[0]?.[1];
    expect(typeof gap).toBe('number');
    expect(gap).toBeGreaterThan(0);
    expect(mocks.persistCompactionProjection).toHaveBeenCalledTimes(1);
    expect(mocks.executeSessionCompaction).not.toHaveBeenCalled();
    expect(result).toMatchObject({ triggered: true, recovered: true });
  });

  it('lets the reactive compactor drop groups when even the window is unknown', async () => {
    mocks.resolveEffectiveContextWindow.mockReturnValue(undefined);
    mocks.parseContextLimitError.mockReturnValue({
      currentTokens: 0,
      maxTokens: 0,
      errorType: 'token_limit_exceeded_string',
    });
    mocks.reactiveCompactByTokenGap.mockReturnValue({
      recovered: true,
      droppedGroups: 2,
      droppedMessages: 4,
      tokensFreed: 40_000,
      remainingMessages: history.slice(4),
    });

    const result = await orchestrateAutomaticCompaction(overflowInput());

    expect(mocks.reactiveCompactByTokenGap).toHaveBeenCalledTimes(1);
    expect(mocks.reactiveCompactByTokenGap.mock.calls[0]?.[1]).toBeUndefined();
    expect(result).toMatchObject({ triggered: true, recovered: true });
  });

  it('keeps using the parsed numbers when the provider reports them', async () => {
    mocks.parseContextLimitError.mockReturnValue({ currentTokens: 130_000, maxTokens: 100_000 });
    mocks.reactiveCompactByTokenGap.mockReturnValue({
      recovered: true,
      droppedGroups: 3,
      droppedMessages: 5,
      tokensFreed: 40_000,
      remainingMessages: history.slice(5),
    });

    await orchestrateAutomaticCompaction(overflowInput());

    expect(mocks.reactiveCompactByTokenGap.mock.calls[0]?.[1]).toBe(30_000);
    // 第 5 个参数是挡位：探底值必须按挡位分桶，否则会压过同模型其它会话的挡位。
    // 本用例的 route 未设挡位，因此为 undefined。
    expect(mocks.recordDiscoveredContextWindow).toHaveBeenCalledWith(
      'u',
      'model',
      100_000,
      100_000,
      undefined,
    );
  });

  it('falls back to the local estimate for aggressive tool-output truncation', async () => {
    mocks.parseContextLimitError.mockReturnValue({
      currentTokens: 0,
      maxTokens: 0,
      errorType: 'token_limit_exceeded_string',
    });
    mocks.aggressiveTruncateToolOutputs.mockReturnValue({
      success: true,
      sufficient: true,
      truncatedCount: 3,
      messages: history,
    });

    const result = await orchestrateAutomaticCompaction(overflowInput());

    expect(mocks.aggressiveTruncateToolOutputs).toHaveBeenCalledTimes(1);
    const [, currentTokens, maxTokens] = mocks.aggressiveTruncateToolOutputs.mock.calls[0] ?? [];
    expect(currentTokens).toBeGreaterThan(100_000);
    expect(maxTokens).toBe(100_000);
    expect(result).toMatchObject({ triggered: true, recovered: true });
  });
});
