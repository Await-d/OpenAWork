/**
 * 预防性压缩失败后必须立刻降到零 LLM 的本地降级，而不是空等冷却。
 *
 * 背景：`runProactive` 在 LLM 摘要失败时只发一条 failed 事件就返回 triggered:false，
 * 接下来的 30~300s 冷却期内每轮都跳过压缩，用户只能等真正撞上 overflow 才有人救场。
 * 而工具输出截断是纯本地操作、零成本、不依赖 LLM —— 失败后应立即尝试它。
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
  getFastProviderConfig: vi.fn(),
  resolveCompactionRoute: vi.fn(),
  sqliteGet: vi.fn(),
  recordDiscoveredContextWindow: vi.fn(),
  persistCompactionProjection: vi.fn(),
}));

vi.mock('../../session/session-compaction.js', () => ({
  // 这些用例不覆盖 held 命中，给一个稳定签名即可（否则 orchestrator 取不到导出会抛错）。
  buildPreparedSessionCompactionSignature: () => ({
    history: 'test-history',
    tail: 'test-tail',
    model: 'test-model',
    config: 'test-config',
  }),
  executeSessionCompaction: mocks.executeSessionCompaction,
  isAutoCompactCircuitBreakerTripped: mocks.isAutoCompactCircuitBreakerTripped,
  // 失败提醒要读「下次重试时间」：mock 缺这个导出会让失败路径抛错。
  readNextAutoCompactionAt: () => undefined,
}));
vi.mock('../../session/compaction-failure-notification.js', () => ({
  syncCompactionFailureNotification: vi.fn(),
  clearCompactionFailureNotification: vi.fn(),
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
  getFastProviderConfig: mocks.getFastProviderConfig,
}));
vi.mock('../../provider/model-router.js', () => ({
  resolveCompactionRoute: mocks.resolveCompactionRoute,
}));

import { orchestrateAutomaticCompaction } from '../../compaction/automatic-compaction-orchestrator.js';

const route = {
  model: 'main-model',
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

const bigMessage = (id: string, role: Message['role']): Message => ({
  id,
  role,
  content: [{ type: 'text', text: 'x'.repeat(40_000) }],
  createdAt: 1,
});

const history: Message[] = Array.from({ length: 12 }, (_unused, index) =>
  bigMessage(`m${index + 1}`, index % 2 === 0 ? 'user' : 'assistant'),
);

function proactiveInput() {
  return {
    kind: 'proactive' as const,
    input: {
      userId: 'u',
      sessionId: 's',
      metadataJson: '{}',
      clientRequestId: 'c',
      runId: 'r',
      route,
      compactionSettings: settings,
      signal: new AbortController().signal,
      round: 2,
      requestKind: 'conversation' as const,
      lastRoundUsage: { inputTokens: 99_000 },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveEffectiveContextWindow.mockReturnValue(100_000);
  mocks.isAutoCompactCircuitBreakerTripped.mockReturnValue(false);
  mocks.listSessionMessagesV2.mockReturnValue(history);
  mocks.getCompactionProviderConfig.mockResolvedValue(null);
  mocks.getFastProviderConfig.mockResolvedValue(null);
  mocks.trySessionMemoryCompaction.mockResolvedValue(null);
  mocks.parseContextLimitError.mockReturnValue(null);
  mocks.reactiveCompactByTokenGap.mockReturnValue(null);
  mocks.aggressiveTruncateToolOutputs.mockReturnValue({ success: false, sufficient: false });
  mocks.persistCompactionProjection.mockReturnValue({
    metadataJson: '{"projected":true}',
    signature: 'sig',
    historyTokenEstimate: { before: 120_000, after: 60_000 },
  });
});

describe('预防性压缩失败后的本地降级', () => {
  it('falls back to tool-output truncation when the LLM summary fails', async () => {
    mocks.executeSessionCompaction.mockResolvedValue({
      committed: false,
      metadataJson: '{"failed":true}',
      llmErrorMessage: 'compaction LLM timeout (120000ms)',
    });
    mocks.aggressiveTruncateToolOutputs.mockReturnValue({
      success: true,
      sufficient: true,
      truncatedCount: 4,
      messages: history,
    });

    const result = await orchestrateAutomaticCompaction(proactiveInput());

    expect(mocks.aggressiveTruncateToolOutputs).toHaveBeenCalledTimes(1);
    expect(mocks.persistCompactionProjection).toHaveBeenCalledTimes(1);
    // 本地降级成功后仍算「压过了」，否则下一轮还会在冷却里空转。
    expect(result).toMatchObject({ triggered: true, metadataJson: '{"projected":true}' });
  });

  it('keeps reporting failure when no local downgrade is possible', async () => {
    mocks.executeSessionCompaction.mockResolvedValue({
      committed: false,
      metadataJson: '{"failed":true}',
      llmErrorMessage: 'compaction LLM returned empty summary',
    });

    const result = await orchestrateAutomaticCompaction(proactiveInput());

    expect(mocks.persistCompactionProjection).not.toHaveBeenCalled();
    expect(result).toEqual({ triggered: false, metadataJson: '{"failed":true}' });
  });
});
