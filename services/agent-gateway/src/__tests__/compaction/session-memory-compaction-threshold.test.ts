/**
 * 溢出恢复里的会话记忆压缩必须带上「压完是否真的够」的阈值。
 *
 * `trySessionMemoryCompaction` 自带一道闸：当「会话记忆 + 保留尾部」的估算仍
 * >= `autoCompactThreshold` 时返回 null，让位给下一级恢复。`runOverflow` 此前
 * 没传这个参数，于是「压完仍然超限」也被当成 recovered=true —— 下一轮再次溢出、
 * 再次走同一条路，最多空转到 `MAX_CONTINUATION_ROUNDS` 才停。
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

const message = (id: string, role: Message['role']): Message => ({
  id,
  role,
  content: [{ type: 'text', text: id }],
  createdAt: 1,
});

const history: Message[] = [message('u1', 'user'), message('a1', 'assistant')];

function overflowInput(upstreamError: unknown) {
  return {
    kind: 'overflow' as const,
    input: {
      userId: 'u',
      sessionId: 's',
      metadataJson: '{}',
      clientRequestId: 'c',
      runId: 'r',
      route,
      compactionSettings: {
        auto: true,
        strategy: 'tail_keep' as const,
        prune: true,
        recentMessagesKept: 2,
      },
      signal: new AbortController().signal,
      round: 1,
      requestKind: 'conversation' as const,
      roundResult: { overflow: true, stopReason: 'error', upstreamError },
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
  mocks.parseContextLimitError.mockReturnValue(null);
  mocks.reactiveCompactByTokenGap.mockReturnValue(null);
  mocks.aggressiveTruncateToolOutputs.mockReturnValue({ success: false, sufficient: false });
  mocks.executeSessionCompaction.mockResolvedValue({
    durableSummary: { newlySummarizedMessages: 1, totalRepresentedMessages: 1, signature: 'sig' },
    metadataJson: '{"compacted":true}',
    metadata: {},
    summary: '摘要',
  });
});

describe('会话记忆压缩必须接收有效窗口阈值', () => {
  it('passes the effective context window as autoCompactThreshold', async () => {
    mocks.trySessionMemoryCompaction.mockResolvedValue(null);

    await orchestrateAutomaticCompaction(overflowInput(undefined));

    expect(mocks.trySessionMemoryCompaction).toHaveBeenCalledTimes(1);
    expect(mocks.trySessionMemoryCompaction.mock.calls[0]?.[0]).toMatchObject({
      autoCompactThreshold: 100_000,
    });
  });
});
