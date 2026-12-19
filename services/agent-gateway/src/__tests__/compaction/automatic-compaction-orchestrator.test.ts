import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '@openAwork/shared';

const mocks = vi.hoisted(() => ({
  executeSessionCompaction: vi.fn(),
  prepareSessionCompaction: vi.fn(),
  buildPreparedSessionCompactionSignature: vi.fn((input) => ({
    history: 'h',
    tail: 't',
    model: 'm',
    config: JSON.stringify(input),
  })),
  heldSessionCompactionCache: {
    prepare: vi.fn(async (_id, _signature, fn) => fn(new AbortController().signal)),
    get: vi.fn(),
    invalidate: vi.fn(),
  },
  listSessionMessagesV2: vi.fn(),
  publishSessionRunEvent: vi.fn(),
  trySessionMemoryCompaction: vi.fn(),
  reactiveCompactByTokenGap: vi.fn(),
  aggressiveTruncateToolOutputs: vi.fn(),
  parseContextLimitError: vi.fn(),
  resolveEffectiveContextWindow: vi.fn(),
  isAutoCompactCircuitBreakerTripped: vi.fn(),
  hasPendingSessionInteraction: vi.fn(),
  getCompactionProviderConfig: vi.fn(),
  getFastProviderConfig: vi.fn(),
  resolveCompactionRoute: vi.fn(),
  sqliteGet: vi.fn(),
  recordDiscoveredContextWindow: vi.fn(),
  persistCompactionProjection: vi.fn(),
  syncCompactionFailureNotification: vi.fn(),
  clearCompactionFailureNotification: vi.fn(),
}));

vi.mock('../../session/session-compaction.js', () => ({
  executeSessionCompaction: mocks.executeSessionCompaction,
  prepareSessionCompaction: mocks.prepareSessionCompaction,
  buildPreparedSessionCompactionSignature: mocks.buildPreparedSessionCompactionSignature,
  isAutoCompactCircuitBreakerTripped: mocks.isAutoCompactCircuitBreakerTripped,
  // 失败提醒要读「下次重试时间」：mock 缺这个导出会让整条失败路径抛
  // `No "readNextAutoCompactionAt" export is defined on the mock`。
  readNextAutoCompactionAt: (metadataJson: string) => {
    try {
      const parsed = JSON.parse(metadataJson) as { nextAutoCompactionAt?: unknown };
      return typeof parsed.nextAutoCompactionAt === 'number'
        ? parsed.nextAutoCompactionAt
        : undefined;
    } catch {
      return undefined;
    }
  },
}));
vi.mock('../../compaction/held-session-compaction-cache.js', () => ({
  heldSessionCompactionCache: mocks.heldSessionCompactionCache,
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
  // 终局兜底（last-resort-compaction）靠这个前缀区分「真实落库消息」与只存在于
  // 投影内存里的合成占位：漏了这两个导出，整条兜底链会在调用时报
  // `No "..." export is defined on the mock` / `isReactiveCompactSyntheticId is not a function`。
  REACTIVE_COMPACT_SYNTHETIC_ID_PREFIX: 'reactive-compact-marker-',
  isReactiveCompactSyntheticId: (id: string) => id.startsWith('reactive-compact-marker-'),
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
vi.mock('../../session/compaction-failure-notification.js', () => ({
  syncCompactionFailureNotification: mocks.syncCompactionFailureNotification,
  clearCompactionFailureNotification: mocks.clearCompactionFailureNotification,
}));
vi.mock('../../infra/db.js', () => ({ sqliteGet: mocks.sqliteGet }));
vi.mock('../../session/session-runtime-state.js', () => ({
  hasPendingSessionInteraction: mocks.hasPendingSessionInteraction,
}));
vi.mock('../../provider/provider-config.js', () => ({
  getCompactionProviderConfig: mocks.getCompactionProviderConfig,
  getFastProviderConfig: mocks.getFastProviderConfig,
}));
vi.mock('../../provider/model-router.js', () => ({
  resolveCompactionRoute: mocks.resolveCompactionRoute,
}));

import { orchestrateAutomaticCompaction } from '../../compaction/automatic-compaction-orchestrator.js';
import { COMPACTION_CIRCUIT_BREAKER_SKIP_MESSAGE } from '../../compaction/compaction-failure-reason.js';
import { heldPrepareThrottle } from '../../compaction/held-prepare-throttle.js';
import { readCompactionSettings } from '../../compaction/compaction-policy.js';

function requestPrefix(cycleStartTokens: number, anchorCreatedAt = Date.now()) {
  return {
    system: [],
    tools: undefined,
    thinking: undefined,
    messageFingerprints: ['a', 'b', 'c', 'd', 'e', 'f'],
    firstHistoryMessageId: 'u1',
    routeFingerprint: 'route',
    measuredContext: { cycleStartTokens, anchorCreatedAt },
  };
}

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
const message = (id: string, role: Message['role']): Message => ({
  id,
  role,
  content: [{ type: 'text', text: id }],
  createdAt: 1,
});
const context = () => ({
  userId: 'u',
  sessionId: 's',
  metadataJson: '{}',
  clientRequestId: 'c',
  runId: 'r',
  route,
  compactionSettings: settings,
  signal: new AbortController().signal,
});

beforeEach(() => {
  // resetAllMocks 而非 clearAllMocks：后者只清调用记录，`mockReturnValue` 与
  // `mockReturnValueOnce` 队列会跨用例残留，让后一个用例"凭空"拿到前一个用例
  // 的返回值（终局兜底用例最容易被这一点误导）。
  vi.resetAllMocks();
  heldPrepareThrottle.clear();
  mocks.resolveEffectiveContextWindow.mockReturnValue(100_000);
  mocks.isAutoCompactCircuitBreakerTripped.mockReturnValue(false);
  mocks.hasPendingSessionInteraction.mockReturnValue(false);
  mocks.heldSessionCompactionCache.prepare.mockClear();
  mocks.heldSessionCompactionCache.get.mockReset();
  mocks.listSessionMessagesV2.mockReturnValue([message('u1', 'user'), message('a1', 'assistant')]);
  mocks.getCompactionProviderConfig.mockResolvedValue(null);
  mocks.getFastProviderConfig.mockResolvedValue(null);
  mocks.executeSessionCompaction.mockResolvedValue({
    durableSummary: { newlySummarizedMessages: 1, totalRepresentedMessages: 1, signature: 'sig' },
    metadataJson: '{"compacted":true}',
    metadata: {},
    summary: '结构化摘要',
  });
  mocks.reactiveCompactByTokenGap.mockReturnValue(null);
  mocks.aggressiveTruncateToolOutputs.mockReturnValue({ success: false, sufficient: false });
  mocks.trySessionMemoryCompaction.mockResolvedValue(null);
  mocks.parseContextLimitError.mockReturnValue(null);
});

describe('provider 无关自动压缩统一编排', () => {
  it('自动压缩出错也释放父会话写入，其他会话不受影响', async () => {
    const { deferCompactionWrite } = await import('../../compaction/compaction-write-barrier.js');
    const write = vi.fn();
    const scope = context();
    mocks.executeSessionCompaction.mockImplementationOnce(async () => {
      deferCompactionWrite(scope, 'notice', (batch) => {
        write();
        batch.historyChanged = true;
      });
      throw new Error('test failure');
    });
    const pending = orchestrateAutomaticCompaction({
      ...scope,
      round: 1,
      lastRoundUsage: { inputTokens: 95_000 },
    });
    expect(deferCompactionWrite({ ...scope, sessionId: 'other' }, 'notice', write)).toBe(false);
    expect(write).not.toHaveBeenCalled();
    expect(await pending).toMatchObject({ triggered: false, historyChanged: true });
    expect(write).toHaveBeenCalledTimes(1);
    expect(deferCompactionWrite(scope, 'notice', write)).toBe(false);
  });

  it('按 proactive 统一入口执行，并在持久化返回后才发布 completed', async () => {
    const order: string[] = [];
    mocks.executeSessionCompaction.mockImplementation(async () => {
      order.push('persisted');
      return {
        durableSummary: {
          newlySummarizedMessages: 1,
          totalRepresentedMessages: 1,
          signature: 'sig',
        },
        metadataJson: '{"ok":1}',
        metadata: {},
        summary: '摘要',
        historyTokenEstimate: { before: 80_000, after: 20_000 },
      };
    });
    mocks.publishSessionRunEvent.mockImplementation((_id: string, event: { phase?: string }) =>
      order.push(event.phase ?? 'unknown'),
    );

    const result = await orchestrateAutomaticCompaction({
      kind: 'proactive',
      input: { ...context(), round: 1, lastRoundUsage: { inputTokens: 95_000 } },
    });

    expect(result).toEqual({ triggered: true, metadataJson: '{"ok":1}' });
    expect(order).toEqual(['started', 'persisted', 'completed']);
    expect(mocks.publishSessionRunEvent).toHaveBeenLastCalledWith(
      's',
      expect.objectContaining({
        phase: 'completed',
        historyTokenEstimate: { before: 80_000, after: 20_000 },
      }),
      expect.anything(),
    );
  });

  it('在 lead window 启动后台准备，不等待也不持久化，并非 auto/non-subrequest 时不触发', async () => {
    mocks.prepareSessionCompaction.mockImplementation(() => new Promise(() => {}));
    const result = await orchestrateAutomaticCompaction({
      kind: 'proactive',
      input: {
        ...context(),
        round: 1,
        lastRoundUsage: { inputTokens: 70_000 },
        requestPrefix: requestPrefix(40_000),
      },
    });
    expect(result).toEqual({ triggered: false, metadataJson: '{}' });
    await vi.waitFor(() =>
      expect(mocks.heldSessionCompactionCache.prepare).toHaveBeenCalledTimes(1),
    );
    expect(mocks.executeSessionCompaction).not.toHaveBeenCalled();
    expect(mocks.publishSessionRunEvent).not.toHaveBeenCalled();

    await orchestrateAutomaticCompaction({
      kind: 'proactive',
      input: {
        ...context(),
        requestKind: 'session_memory',
        round: 1,
        lastRoundUsage: { inputTokens: 70_000 },
      },
    });
    expect(mocks.heldSessionCompactionCache.prepare).toHaveBeenCalledTimes(1);
  });

  it.each([
    { window: 100_000, cycleStart: 60_000, used: 71_999, starts: false },
    { window: 100_000, cycleStart: 60_000, used: 72_000, starts: true },
    { window: 300_000, cycleStart: 30_000, used: 194_999, starts: false },
    { window: 300_000, cycleStart: 30_000, used: 195_000, starts: true },
  ])(
    'lead 按周期半程和 60K 上限判断：$window/$used',
    async ({ window, cycleStart, used, starts }) => {
      mocks.resolveEffectiveContextWindow.mockReturnValue(window);
      await orchestrateAutomaticCompaction({
        ...context(),
        round: 1,
        lastRoundUsage: { inputTokens: used },
        requestPrefix: requestPrefix(cycleStart),
      });
      expect(mocks.heldSessionCompactionCache.prepare).toHaveBeenCalledTimes(starts ? 1 : 0);
      expect(mocks.executeSessionCompaction).not.toHaveBeenCalled();
    },
  );

  it('没有实测锚点或锚点过期时不启动后台准备', async () => {
    const input = { ...context(), round: 1, lastRoundUsage: { inputTokens: 76_000 } };
    await orchestrateAutomaticCompaction(input);
    await orchestrateAutomaticCompaction({
      ...input,
      requestPrefix: requestPrefix(40_000, Date.now() - 271_000),
    });
    expect(mocks.heldSessionCompactionCache.prepare).not.toHaveBeenCalled();
    expect(mocks.executeSessionCompaction).not.toHaveBeenCalled();
  });

  it('默认策略实际使用 15K 尾部预算', async () => {
    await orchestrateAutomaticCompaction({
      ...context(),
      compactionSettings: readCompactionSettings({}),
      round: 1,
      lastRoundUsage: { inputTokens: 84_000 },
    });
    expect(mocks.executeSessionCompaction).toHaveBeenCalledWith(
      expect.objectContaining({ strategy: 'tail_keep', preserveRecentTokens: 15_000 }),
    );
  });

  it('正式阈值触发时仅把签名匹配的 held 结果交给正常提交路径', async () => {
    const held = {
      durableSummary: {
        newlySummarizedMessages: 1,
        totalRepresentedMessages: 1,
        signature: 'held-signature',
      },
      llmSummary: 'held summary',
      messagesToKeep: [message('a1', 'assistant')],
      summary: 'held summary',
    };
    mocks.heldSessionCompactionCache.get.mockReturnValue(held);

    await orchestrateAutomaticCompaction({
      kind: 'proactive',
      input: { ...context(), round: 1, lastRoundUsage: { inputTokens: 95_000 } },
    });

    expect(mocks.heldSessionCompactionCache.get).not.toHaveBeenCalled();
    expect(mocks.executeSessionCompaction).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: expect.any(Array),
        route,
      }),
    );
  });

  it('存在待处理交互时不预生成也不接管 held 摘要', async () => {
    mocks.hasPendingSessionInteraction.mockReturnValue(true);

    // lead 窗口内：不启动后台准备（此刻历史还可能被审批后的续跑改写）。
    await orchestrateAutomaticCompaction({
      ...context(),
      round: 1,
      lastRoundUsage: { inputTokens: 76_000 },
      requestPrefix: requestPrefix(40_000),
    });
    expect(mocks.heldSessionCompactionCache.prepare).not.toHaveBeenCalled();

    // 正式阈值：不读取 held，避免用「等审批之前」的边界去压缩当前历史。
    await orchestrateAutomaticCompaction({
      kind: 'proactive',
      input: { ...context(), round: 1, lastRoundUsage: { inputTokens: 95_000 } },
    });
    expect(mocks.heldSessionCompactionCache.get).not.toHaveBeenCalled();
  });

  it('使用模型目标比例计算自动保留预算', async () => {
    await orchestrateAutomaticCompaction({
      kind: 'proactive',
      input: {
        ...context(),
        route: { ...route, autoCompactTargetRatio: 0.2 },
        round: 1,
        lastRoundUsage: { inputTokens: 95_000 },
      },
    });

    expect(mocks.executeSessionCompaction).toHaveBeenCalledWith(
      expect.objectContaining({ preserveRecentTokens: 20_000 }),
    );
  });

  it('overflow 使用 reactive → aggressive → session-memory → full 的固定顺序', async () => {
    const calls: string[] = [];
    mocks.parseContextLimitError.mockReturnValue({ currentTokens: 120_000, maxTokens: 100_000 });
    mocks.reactiveCompactByTokenGap.mockImplementation(() => {
      calls.push('reactive');
      return null;
    });
    mocks.aggressiveTruncateToolOutputs.mockImplementation(() => {
      calls.push('aggressive');
      return { success: false, sufficient: false };
    });
    mocks.trySessionMemoryCompaction.mockImplementation(async () => {
      calls.push('session-memory');
      return null;
    });
    mocks.executeSessionCompaction.mockImplementation(async () => {
      calls.push('full');
      return { durableSummary: null, metadataJson: '{"full":1}', metadata: {}, summary: '摘要' };
    });

    await orchestrateAutomaticCompaction({
      kind: 'overflow',
      input: {
        ...context(),
        round: 1,
        roundResult: { overflow: true, stopReason: 'error', upstreamError: new Error('context') },
      },
    });
    expect(calls).toEqual(['reactive', 'aggressive', 'session-memory', 'full']);
  });

  it.each(['end_turn', 'error'] as const)(
    '沿用模型轮的 %s 溢出结论，即使用量低于自动压缩阈值',
    async (stopReason) => {
      const result = await orchestrateAutomaticCompaction({
        kind: 'overflow',
        input: {
          ...context(),
          round: 1,
          roundResult: {
            overflow: true,
            stopReason,
            usage: { inputTokens: 5_000, outputTokens: 100, totalTokens: 5_100 },
          },
        },
      });

      expect(result).toMatchObject({ triggered: true, recovered: true });
    },
  );

  it('session-memory 的同一持久化 reservation 只发布一次完成事件', async () => {
    const sessionMemoryResult = {
      success: true,
      committed: true,
      signature: 'session-memory-signature',
      summary: '会话记忆摘要',
      messagesToKeep: [message('recent-user', 'user')],
      metadataJson: '{"sessionMemory":true}',
      preCompactTokenEstimate: 100_000,
      postCompactTokenEstimate: 10_000,
    };
    mocks.trySessionMemoryCompaction
      .mockResolvedValueOnce(sessionMemoryResult)
      .mockResolvedValueOnce({ ...sessionMemoryResult, committed: false });

    const overflow = {
      ...context(),
      round: 3,
      roundResult: { overflow: true, stopReason: 'error' },
    };
    await orchestrateAutomaticCompaction({ kind: 'overflow', input: overflow });
    await orchestrateAutomaticCompaction({ kind: 'overflow', input: overflow });

    expect(mocks.trySessionMemoryCompaction).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ clientRequestId: 'c', round: 3 }),
    );
    const compactionPhases = mocks.publishSessionRunEvent.mock.calls
      .map((call) => call[1].phase)
      .filter((phase) => phase === 'started' || phase === 'completed');
    expect(compactionPhases).toEqual(['started', 'completed']);
  });

  it('压缩子请求（session_memory）被统一入口拒绝重入，辅助模型失败返回 failed 并保留结构化回退', async () => {
    const input = {
      ...context(),
      requestKind: 'session_memory' as const,
      round: 1,
      lastRoundUsage: { inputTokens: 100_000 },
    };
    const result = await orchestrateAutomaticCompaction({ kind: 'proactive', input });
    expect(result).toEqual({ triggered: false, metadataJson: '{}' });

    mocks.executeSessionCompaction.mockResolvedValue({
      durableSummary: {
        newlySummarizedMessages: 1,
        totalRepresentedMessages: 1,
        signature: 'fallback',
      },
      llmErrorMessage: 'upstream unavailable',
      metadataJson: '{"fallback":true}',
      metadata: {},
      summary: '结构化回退',
    });
    const failed = await orchestrateAutomaticCompaction({
      kind: 'proactive',
      input: { ...context(), round: 2, lastRoundUsage: { inputTokens: 95_000 } },
    });
    expect(failed).toEqual({ triggered: false, metadataJson: '{"fallback":true}' });
    const phases = mocks.publishSessionRunEvent.mock.calls.map((call) => call[1].phase);
    expect(phases).toContain('failed');
    expect(phases).not.toContain('completed');
  });

  it.each(['proactive', 'overflow'] as const)(
    '%s 的 busy/noop 不发布成功或失败事件',
    async (kind) => {
      for (const retryable of [false, true]) {
        mocks.publishSessionRunEvent.mockClear();
        mocks.executeSessionCompaction.mockResolvedValue({
          committed: false,
          retryable,
          durableSummary: null,
          metadataJson: '{"fresh":true}',
          ...(retryable ? { llmErrorMessage: 'busy' } : {}),
        });
        const result =
          kind === 'proactive'
            ? await orchestrateAutomaticCompaction({
                ...context(),
                round: 1,
                lastRoundUsage: { inputTokens: 95_000 },
              })
            : await orchestrateAutomaticCompaction({
                ...context(),
                round: 1,
                roundResult: { overflow: true, stopReason: 'error' },
              });
        expect(result).toMatchObject({ triggered: false, metadataJson: '{"fresh":true}' });
        expect(mocks.publishSessionRunEvent.mock.calls.map((call) => call[1].phase)).not.toContain(
          'completed',
        );
        expect(mocks.publishSessionRunEvent.mock.calls.map((call) => call[1].phase)).not.toContain(
          'failed',
        );
      }
    },
  );

  it('失败保留原始错误文本且不恢复 overflow', async () => {
    // 文案必须含可识别特征（503 / rate limit / fetch failed…）：自造的「upstream unavailable」
    // 本身不在 patterns 里，会被归成 unknown（这是有意的——分类只认真实上游文案）。
    const upstreamError = '503 service unavailable: upstream overloaded';
    mocks.executeSessionCompaction.mockResolvedValue({
      committed: true,
      summary: 'legacy fallback',
      llmErrorMessage: upstreamError,
      metadataJson: '{"cooldown":true}',
    });
    const result = await orchestrateAutomaticCompaction({
      ...context(),
      round: 1,
      roundResult: { overflow: true, stopReason: 'error' },
    });
    expect(result).toEqual({
      triggered: false,
      recovered: false,
      metadataJson: '{"cooldown":true}',
    });
    expect(mocks.publishSessionRunEvent).toHaveBeenCalledWith(
      's',
      expect.objectContaining({
        phase: 'failed',
        summary: upstreamError,
        // 失败原因随事件下发：客户端据此把「压缩失败」补成「压缩失败 · 上游不可用」，
        // 不必自己再对原始错误文案做正则。
        failureReason: 'upstream_unavailable',
      }),
      expect.anything(),
    );
  });

  it('synthetic continuation 成功明确 recovered', async () => {
    const result = await orchestrateAutomaticCompaction({
      ...context(),
      round: 1,
      roundResult: { overflow: true, stopReason: 'error' },
    });
    expect(result).toMatchObject({
      triggered: true,
      recovered: true,
      syntheticContinuationPrompt: expect.any(String),
    });
  });

  it('LLM 冷却不阻断本地 reactive 投影', async () => {
    mocks.isAutoCompactCircuitBreakerTripped.mockReturnValue(true);
    mocks.parseContextLimitError.mockReturnValue({ currentTokens: 120_000, maxTokens: 100_000 });
    mocks.reactiveCompactByTokenGap.mockReturnValue({
      recovered: true,
      tokensFreed: 30_000,
      remainingMessages: [message('a1', 'assistant')],
      droppedGroups: 1,
      droppedMessages: 1,
    });
    mocks.persistCompactionProjection.mockReturnValue({
      metadataJson: '{"local":true}',
      signature: 'local',
    });
    const result = await orchestrateAutomaticCompaction({
      ...context(),
      round: 1,
      roundResult: { overflow: true, stopReason: 'error', upstreamError: new Error('context') },
    });
    expect(result).toMatchObject({
      triggered: true,
      recovered: true,
      metadataJson: '{"local":true}',
    });
    // 压缩恢复必须带强制续跑指令：否则模型只看到一份已完成摘要，会退化成总结。
    expect(result.syntheticContinuationPrompt).toContain('Resume the task that was in progress');
    expect(mocks.executeSessionCompaction).not.toHaveBeenCalled();
  });

  it('await 后取消直接传播且不发布失败或投影', async () => {
    const controller = new AbortController();
    mocks.trySessionMemoryCompaction.mockImplementation(async () => {
      controller.abort();
      return null;
    });
    await expect(
      orchestrateAutomaticCompaction({
        ...context(),
        signal: controller.signal,
        round: 1,
        roundResult: { overflow: true, stopReason: 'error' },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(mocks.executeSessionCompaction).not.toHaveBeenCalled();
    expect(mocks.publishSessionRunEvent).not.toHaveBeenCalled();
  });

  it.each(['tool_output', 'session_memory'] as const)(
    'LLM 冷却仍允许 %s 本地恢复',
    async (kind) => {
      mocks.isAutoCompactCircuitBreakerTripped.mockReturnValue(true);
      mocks.parseContextLimitError.mockReturnValue({ currentTokens: 120_000, maxTokens: 100_000 });
      if (kind === 'tool_output') {
        mocks.aggressiveTruncateToolOutputs.mockReturnValue({
          success: true,
          sufficient: true,
          truncatedCount: 1,
          messages: [message('a1', 'assistant')],
        });
        mocks.persistCompactionProjection.mockReturnValue({
          metadataJson: '{"local":true}',
          signature: 'local',
        });
      } else {
        mocks.trySessionMemoryCompaction.mockResolvedValue({
          success: true,
          committed: true,
          messagesToKeep: [message('a1', 'assistant')],
          metadataJson: '{"local":true}',
          signature: 'local',
        });
      }
      const result = await orchestrateAutomaticCompaction({
        ...context(),
        round: 1,
        roundResult: { overflow: true, stopReason: 'error', upstreamError: new Error('context') },
      });
      expect(result).toMatchObject({
        triggered: true,
        recovered: true,
        metadataJson: '{"local":true}',
      });
      // 三条本地降级路径都必须在恢复后要求模型继续执行。
      expect(result.syntheticContinuationPrompt).toContain('Resume the task that was in progress');
      expect(mocks.executeSessionCompaction).not.toHaveBeenCalled();
    },
  );

  it.each(['proactive', 'overflow'] as const)(
    '%s 原样传播 AbortError 且不发布失败',
    async (kind) => {
      const error = new DOMException('caller cancelled', 'AbortError');
      mocks.executeSessionCompaction.mockRejectedValue(error);
      const result =
        kind === 'proactive'
          ? orchestrateAutomaticCompaction({
              ...context(),
              round: 1,
              lastRoundUsage: { inputTokens: 95_000 },
            })
          : orchestrateAutomaticCompaction({
              ...context(),
              round: 1,
              roundResult: { overflow: true, stopReason: 'error' },
            });
      await expect(result).rejects.toBe(error);
      expect(mocks.publishSessionRunEvent.mock.calls.map((call) => call[1].phase)).not.toContain(
        'failed',
      );
    },
  );

  it('LLM 摘要失败后由终局兜底强制投影恢复本轮', async () => {
    // 需要至少一轮「可丢的较早历史」：最后一条 user（u2）之前还有一组。
    // 空历史场景（只有本轮请求）不得兑底，另有专门用例锁定。
    mocks.listSessionMessagesV2.mockReturnValue([
      message('u1', 'user'),
      message('a1', 'assistant'),
      message('u2', 'user'),
      message('a2', 'assistant'),
    ]);
    mocks.executeSessionCompaction.mockResolvedValue({
      committed: false,
      llmErrorMessage: 'upstream unavailable',
      metadataJson: '{"failed":true}',
    });
    mocks.persistCompactionProjection.mockReturnValue({
      metadataJson: '{"lastResort":true}',
      signature: 'last-resort',
    });

    const result = await orchestrateAutomaticCompaction({
      ...context(),
      round: 1,
      roundResult: { overflow: true, stopReason: 'error' },
    });

    expect(result).toMatchObject({
      triggered: true,
      recovered: true,
      metadataJson: '{"lastResort":true}',
      syntheticContinuationPrompt: expect.any(String),
    });
    expect(mocks.persistCompactionProjection).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'reactive',
        droppedMessages: [expect.objectContaining({ id: 'u1' })],
        extraMetadata: expect.objectContaining({ lastResortCompactionClientRequestId: 'c' }),
      }),
    );
    const phases = mocks.publishSessionRunEvent.mock.calls.map((call) => call[1].phase);
    expect(phases).toContain('failed');
    expect(phases).toContain('completed');
  });

  it('终局兜底同一请求只执行一次', async () => {
    mocks.executeSessionCompaction.mockResolvedValue({
      committed: false,
      metadataJson: '{"lastResortCompactionClientRequestId":"c"}',
    });

    const result = await orchestrateAutomaticCompaction({
      ...context(),
      round: 1,
      roundResult: { overflow: true, stopReason: 'error' },
    });

    expect(result).toEqual({
      triggered: false,
      recovered: false,
      metadataJson: '{"lastResortCompactionClientRequestId":"c"}',
    });
    expect(mocks.persistCompactionProjection).not.toHaveBeenCalled();
  });

  it('压缩失败投递 actionable 提醒并带上下次重试时间', async () => {
    mocks.executeSessionCompaction.mockResolvedValue({
      committed: false,
      llmErrorMessage: 'upstream unavailable',
      metadataJson: '{"nextAutoCompactionAt":1730000000000}',
    });

    const result = await orchestrateAutomaticCompaction({
      kind: 'proactive',
      input: { ...context(), round: 1, lastRoundUsage: { inputTokens: 95_000 } },
    });

    expect(result).toEqual({
      triggered: false,
      metadataJson: '{"nextAutoCompactionAt":1730000000000}',
    });
    expect(mocks.syncCompactionFailureNotification).toHaveBeenCalledWith({
      message: 'upstream unavailable',
      nextRetryAt: 1730000000000,
      sessionId: 's',
      userId: 'u',
    });
    // 失败后仍会尝试零 LLM 降级，但那不代表上游恢复：提醒不应被收起。
    expect(mocks.clearCompactionFailureNotification).not.toHaveBeenCalled();
  });

  it('LLM 摘要成功后收口失败提醒', async () => {
    await orchestrateAutomaticCompaction({
      kind: 'proactive',
      input: { ...context(), round: 1, lastRoundUsage: { inputTokens: 95_000 } },
    });

    expect(mocks.clearCompactionFailureNotification).toHaveBeenCalledWith({
      sessionId: 's',
      userId: 'u',
    });
  });

  it('熔断（上游不可用）期间仍执行零 LLM 工具输出截断', async () => {
    mocks.isAutoCompactCircuitBreakerTripped.mockReturnValue(true);
    const bigMessage: Message = {
      id: 'u-big',
      role: 'user',
      content: [{ type: 'text', text: 'x'.repeat(400_000) }],
      createdAt: 1,
    };
    mocks.listSessionMessagesV2.mockReturnValue([bigMessage]);
    mocks.aggressiveTruncateToolOutputs.mockReturnValue({
      success: true,
      sufficient: true,
      truncatedCount: 1,
      messages: [message('u-big', 'user')],
    });
    mocks.persistCompactionProjection.mockReturnValue({
      metadataJson: '{"local":true}',
      signature: 'local',
    });

    const result = await orchestrateAutomaticCompaction({
      kind: 'proactive',
      input: { ...context(), round: 1, lastRoundUsage: { inputTokens: 120_000 } },
    });

    expect(result).toEqual({ triggered: true, metadataJson: '{"local":true}' });
    expect(mocks.persistCompactionProjection).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'tool_output' }),
    );
    // 熔断期间绝不能再打一次必然失败的 LLM 摘要。
    expect(mocks.executeSessionCompaction).not.toHaveBeenCalled();
    // 零 LLM 降级成功不代表上游恢复：提醒保留，等 LLM 摘要真的成功再收。
    expect(mocks.clearCompactionFailureNotification).not.toHaveBeenCalled();
  });

  it('熔断竞态：执行层返回冷却哨兵时不投失败提醒（不覆盖已有的真实原因）', async () => {
    // 编排层判熔断用的是手里的 metadata，判完到执行层读新鲜 metadata 之间，并发路径
    // 可能已把会话推进到熔断。此时执行层借 llmErrorMessage 把冷却带出来。
    mocks.executeSessionCompaction.mockResolvedValue({
      committed: false,
      llmErrorMessage: COMPACTION_CIRCUIT_BREAKER_SKIP_MESSAGE,
      metadataJson: '{"nextAutoCompactionAt":1730000000000}',
    });

    const result = await orchestrateAutomaticCompaction({
      kind: 'proactive',
      input: { ...context(), round: 1, lastRoundUsage: { inputTokens: 95_000 } },
    });

    expect(result).toEqual({
      triggered: false,
      metadataJson: '{"nextAutoCompactionAt":1730000000000}',
    });
    // 冷却不是失败：投递提醒会把「上游不可用」那条未读项刷成「原因未知」。
    expect(mocks.syncCompactionFailureNotification).not.toHaveBeenCalled();
    const phases = mocks.publishSessionRunEvent.mock.calls.map((call) => call[1].phase);
    expect(phases).not.toContain('failed');
  });

  it('熔断竞态下的溢出恢复：跳过提醒，但仍尝试零 LLM 终局兜底', async () => {
    mocks.executeSessionCompaction.mockResolvedValue({
      committed: false,
      llmErrorMessage: COMPACTION_CIRCUIT_BREAKER_SKIP_MESSAGE,
      metadataJson: '{}',
    });

    const result = await orchestrateAutomaticCompaction({
      ...context(),
      round: 1,
      roundResult: { overflow: true, stopReason: 'error' },
    });

    expect(result).toEqual({ triggered: false, recovered: false, metadataJson: '{}' });
    expect(mocks.syncCompactionFailureNotification).not.toHaveBeenCalled();
    const phases = mocks.publishSessionRunEvent.mock.calls.map((call) => call[1].phase);
    expect(phases).not.toContain('failed');
    // 跳过的是「LLM 摘要 + 提醒」，不是降级本身：熔断期正是最需要最后一档的时刻。
    expect(mocks.executeSessionCompaction).toHaveBeenCalledTimes(1);
  });

  it('session-memory 子请求在编排入口前被拒绝，且不读取会话消息', async () => {
    const result = await orchestrateAutomaticCompaction({
      kind: 'overflow',
      input: {
        ...context(),
        requestKind: 'session_memory',
        round: 9,
        roundResult: { overflow: true, stopReason: 'error' },
      },
    });

    expect(result).toEqual({ triggered: false, recovered: false, metadataJson: '{}' });
    expect(mocks.listSessionMessagesV2).not.toHaveBeenCalled();
    expect(mocks.trySessionMemoryCompaction).not.toHaveBeenCalled();
  });
});
