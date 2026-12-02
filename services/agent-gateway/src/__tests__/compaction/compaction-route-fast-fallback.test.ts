/**
 * 未配置专职压缩模型时，压缩应优先落到 fast 通道，而不是主对话模型。
 *
 * 压缩读的正是接近窗口上限的历史：用最慢最贵的主模型去读它，是最容易撞上
 * 120s 总时限与限流的组合。`active_selection` 里的 `fast` 本来就是为辅助调用
 * 准备的通道，压缩属于同一类负载。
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
}));
vi.mock('../../message/message-v2-adapter.js', () => ({
  listSessionMessagesV2: mocks.listSessionMessagesV2,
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
// 本用例只关心压缩模型回退链。不 mock 通知模块的话，压缩成功收尾会经
// `notification-store` 触真实 DB，而这里只 mock 了 `sqliteGet` —— 缺
// `sqliteRunWithChanges` 会让收口路径抛错（被吞成一条 warn），测试虽仍通过，
// 但日志噪音会掩盖真正的失败。
vi.mock('../../session/compaction-failure-notification.js', () => ({
  syncCompactionFailureNotification: vi.fn(),
  clearCompactionFailureNotification: vi.fn(),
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

const mainRoute = {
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
const fastRoute = { ...mainRoute, model: 'fast-model' };
const auxiliaryRoute = { ...mainRoute, model: 'compaction-model' };

const message = (id: string, role: Message['role']): Message => ({
  id,
  role,
  content: [{ type: 'text', text: id }],
  createdAt: 1,
});

function proactiveInput() {
  return {
    kind: 'proactive' as const,
    input: {
      userId: 'u',
      sessionId: 's',
      metadataJson: '{}',
      clientRequestId: 'c',
      runId: 'r',
      route: mainRoute,
      compactionSettings: { auto: true, prune: true, recentMessagesKept: 2 },
      signal: new AbortController().signal,
      round: 1,
      requestKind: 'conversation' as const,
      lastRoundUsage: { inputTokens: 99_000 },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveEffectiveContextWindow.mockReturnValue(100_000);
  mocks.isAutoCompactCircuitBreakerTripped.mockReturnValue(false);
  mocks.listSessionMessagesV2.mockReturnValue([message('u1', 'user'), message('a1', 'assistant')]);
  mocks.trySessionMemoryCompaction.mockResolvedValue(null);
  mocks.parseContextLimitError.mockReturnValue(null);
  mocks.reactiveCompactByTokenGap.mockReturnValue(null);
  mocks.aggressiveTruncateToolOutputs.mockReturnValue({ success: false, sufficient: false });
  mocks.getCompactionProviderConfig.mockResolvedValue(null);
  mocks.getFastProviderConfig.mockResolvedValue({
    provider: { id: 'p' },
    modelId: 'fast-model',
  });
  mocks.resolveCompactionRoute.mockImplementation((_provider: unknown, modelId: string) =>
    modelId === 'fast-model' ? fastRoute : auxiliaryRoute,
  );
  mocks.executeSessionCompaction.mockResolvedValue({
    durableSummary: { newlySummarizedMessages: 1, totalRepresentedMessages: 1, signature: 'sig' },
    metadataJson: '{"compacted":true}',
    metadata: {},
    summary: '摘要',
  });
});

describe('压缩模型的回退链', () => {
  it('falls back to the fast channel when no dedicated compaction model is configured', async () => {
    const result = await orchestrateAutomaticCompaction(proactiveInput());

    expect(result).toMatchObject({ triggered: true });
    expect(mocks.executeSessionCompaction).toHaveBeenCalledTimes(1);
    const input = mocks.executeSessionCompaction.mock.calls[0]?.[0] as { route: { model: string } };
    expect(input.route.model).toBe('fast-model');
  });

  it('prefers the dedicated compaction model over the fast channel', async () => {
    mocks.getCompactionProviderConfig.mockResolvedValue({
      provider: { id: 'p' },
      modelId: 'compaction-model',
    });

    await orchestrateAutomaticCompaction(proactiveInput());

    const input = mocks.executeSessionCompaction.mock.calls[0]?.[0] as { route: { model: string } };
    expect(input.route.model).toBe('compaction-model');
    expect(mocks.getFastProviderConfig).not.toHaveBeenCalled();
  });

  it('keeps the main route when neither selection exists', async () => {
    mocks.getFastProviderConfig.mockResolvedValue(null);

    await orchestrateAutomaticCompaction(proactiveInput());

    const input = mocks.executeSessionCompaction.mock.calls[0]?.[0] as { route: { model: string } };
    expect(input.route.model).toBe('main-model');
  });
});
