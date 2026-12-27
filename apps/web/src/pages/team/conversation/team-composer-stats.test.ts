// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../../components/conversation-runtime/messages/support.js';
import type { ChatBackendUsageSnapshot } from '../../../components/conversation-runtime/stream/stream-usage.js';
import { buildTeamComposerStatsData } from './team-composer-stats.js';

function makeMessages(): ChatMessage[] {
  return [
    { id: 'u1', role: 'user', content: '请帮我实现登录页' },
    {
      id: 'a1',
      role: 'assistant',
      content: '好的，已开始实现',
      providerUsage: {
        inputTokens: 1000,
        outputTokens: 200,
        totalTokens: 1200,
        cacheReadTokens: 300,
        reasoningTokens: 50,
      },
      durationMs: 2000,
    },
  ];
}

function makeReportedUsage(
  overrides: Partial<ChatBackendUsageSnapshot> = {},
): ChatBackendUsageSnapshot {
  return {
    inputTokens: 2000,
    outputTokens: 400,
    totalTokens: 2400,
    round: 1,
    receivedAt: 1_000,
    ...overrides,
  };
}

describe('buildTeamComposerStatsData', () => {
  it('无 assistant 消息且未流式时返回 null（不渲染统计栏）', () => {
    const stats = buildTeamComposerStatsData({
      messages: [{ id: 'u1', role: 'user', content: '你好' }],
      streaming: false,
      streamBuffer: '',
      reportedStreamUsage: null,
      contextWindow: 128_000,
      hiddenMessageCount: 0,
      childSessionCount: 0,
    });

    expect(stats).toBeNull();
  });

  it('累加 assistant 消息的 providerUsage / 耗时并派生上下文估算', () => {
    const stats = buildTeamComposerStatsData({
      messages: makeMessages(),
      streaming: false,
      streamBuffer: '',
      reportedStreamUsage: null,
      contextWindow: 100_000,
      hiddenMessageCount: 2,
      childSessionCount: 3,
    });

    expect(stats).not.toBeNull();
    expect(stats?.messageTurns).toBe(1);
    expect(stats?.totalInputTokens).toBe(1000);
    expect(stats?.totalOutputTokens).toBe(200);
    expect(stats?.cacheReadTokens).toBe(300);
    expect(stats?.reasoningTokens).toBe(50);
    expect(stats?.totalDurationMs).toBe(2000);
    expect(stats?.averageTokensPerSecond).toBe(100);
    expect(stats?.hiddenMessageCount).toBe(2);
    expect(stats?.childSessionCount).toBe(3);
    expect(stats?.contextMaxTokens).toBe(100_000);
    expect(stats?.contextIsEstimated).toBe(true);
    expect(stats?.contextUsedTokens).toBeGreaterThan(0);
  });

  it('流式中把实时缓冲区计入估算上下文', () => {
    const idle = buildTeamComposerStatsData({
      messages: makeMessages(),
      streaming: false,
      streamBuffer: '',
      reportedStreamUsage: null,
      contextWindow: 100_000,
      hiddenMessageCount: 0,
      childSessionCount: 0,
    });
    const streaming = buildTeamComposerStatsData({
      messages: makeMessages(),
      streaming: true,
      streamBuffer: '正在流式输出的内容'.repeat(40),
      reportedStreamUsage: null,
      contextWindow: 100_000,
      hiddenMessageCount: 0,
      childSessionCount: 0,
    });

    expect(streaming?.streaming).toBe(true);
    expect(streaming?.contextUsedTokens ?? 0).toBeGreaterThan(idle?.contextUsedTokens ?? 0);
  });

  it('优先采用后端上报的 usage 作为上下文占用', () => {
    const stats = buildTeamComposerStatsData({
      messages: makeMessages(),
      streaming: false,
      streamBuffer: '',
      reportedStreamUsage: makeReportedUsage({
        totalTokens: 50_000,
        peakTotalTokens: 60_000,
        contextBudget: {
          windowTokens: 200_000,
          autoCompactThresholdTokens: 160_000,
        },
      }),
      contextWindow: 100_000,
      hiddenMessageCount: 0,
      childSessionCount: 0,
    });

    expect(stats?.contextMaxTokens).toBe(200_000);
    expect(stats?.contextUsedTokens).toBe(60_000);
    expect(stats?.contextIsEstimated).toBe(false);
  });
});
