import { describe, expect, it } from 'vitest';
import {
  buildChatContextUsageSnapshot,
  resolveContextInflightTokens,
  resolveEffectiveContextWindow,
} from './context-usage.js';

describe('resolveEffectiveContextWindow', () => {
  it('挡位低于模型上限时使用挡位值', () => {
    expect(resolveEffectiveContextWindow(1_000_000, 400_000)).toBe(400_000);
  });

  it('挡位高于模型上限时同样使用挡位值（挡位为权威值）', () => {
    expect(resolveEffectiveContextWindow(128_000, 400_000)).toBe(400_000);
  });

  it('仅配置挡位时仍能提供有效窗口', () => {
    expect(resolveEffectiveContextWindow(undefined, 272_000)).toBe(272_000);
  });

  it('没有正数窗口时返回 undefined', () => {
    expect(resolveEffectiveContextWindow(0, Number.NaN)).toBeUndefined();
  });
});

describe('buildChatContextUsageSnapshot', () => {
  it('压缩完成事件的压后估算可立即覆盖旧历史快照和压缩前 usage', () => {
    expect(
      buildChatContextUsageSnapshot({
        contextWindow: 100_000,
        historicalTokens: 2_400,
        compactionTokensAfter: 18_500,
        reportedTotalTokens: 48_000,
        preferHistoricalEstimate: true,
      }),
    ).toEqual({
      estimated: true,
      maxTokens: 100_000,
      usedTokens: 18_500,
    });
  });

  it('压缩后新消息估算高于压后基线时不让仪表回退', () => {
    expect(
      buildChatContextUsageSnapshot({
        contextWindow: 100_000,
        historicalTokens: 22_000,
        compactionTokensAfter: 18_500,
        preferHistoricalEstimate: true,
      }),
    ).toEqual({
      estimated: true,
      maxTokens: 100_000,
      usedTokens: 22_000,
    });
  });

  it('压缩完成后可强制使用有效历史估算，避免沿用压缩前 usage', () => {
    expect(
      buildChatContextUsageSnapshot({
        contextWindow: 100_000,
        historicalTokens: 2_400,
        reportedTotalTokens: 48_000,
        preferHistoricalEstimate: true,
      }),
    ).toEqual({
      estimated: true,
      maxTokens: 100_000,
      usedTokens: 2_400,
    });
  });

  it('压缩后的新 provider usage 即使低于历史估算也立即生效', () => {
    expect(
      buildChatContextUsageSnapshot({
        contextWindow: 100_000,
        historicalTokens: 48_000,
        reportedTotalTokens: 12_000,
        preferReportedUsage: true,
      }),
    ).toEqual({
      estimated: false,
      maxTokens: 100_000,
      usedTokens: 12_000,
    });
  });

  it('没有压缩边界时仍优先展示后端 usage', () => {
    expect(
      buildChatContextUsageSnapshot({
        contextWindow: 100_000,
        historicalTokens: 2_400,
        reportedTotalTokens: 48_000,
      }),
    ).toEqual({
      estimated: false,
      maxTokens: 100_000,
      usedTokens: 48_000,
    });
  });

  it('后端 usage 小于当前消息估算时不让仪表回退', () => {
    expect(
      buildChatContextUsageSnapshot({
        contextWindow: 100_000,
        historicalTokens: 48_000,
        reportedTotalTokens: 35_000,
      }),
    ).toEqual({
      estimated: true,
      maxTokens: 100_000,
      usedTokens: 48_000,
    });
  });

  it('叠加本轮已生成增量后仍标记含估算成分，并给出可拆分的分段值', () => {
    expect(
      buildChatContextUsageSnapshot({
        contextWindow: 100_000,
        historicalTokens: 2_400,
        reportedTotalTokens: 48_000,
        inflightTokens: 1_200,
      }),
    ).toEqual({
      // 叠加了估算增量就不再是纯上报值，UI 要能说清楚“哪一段是估的”。
      estimated: true,
      maxTokens: 100_000,
      usedTokens: 49_200,
      inflightTokens: 1_200,
    });
  });

  it('没有增量时保持纯上报值（不因流式而恒标估算）', () => {
    expect(
      buildChatContextUsageSnapshot({
        contextWindow: 100_000,
        historicalTokens: 2_400,
        reportedTotalTokens: 48_000,
        inflightTokens: 0,
      }),
    ).toEqual({
      estimated: false,
      maxTokens: 100_000,
      usedTokens: 48_000,
    });
  });

  it('估算分支不叠加增量（避开与流式估算的重复计数）', () => {
    expect(
      buildChatContextUsageSnapshot({
        contextWindow: 100_000,
        historicalTokens: 48_000,
        reportedTotalTokens: 35_000,
        streamingTotalTokens: 44_000,
        inflightTokens: 1_200,
      }),
    ).toEqual({
      estimated: true,
      maxTokens: 100_000,
      usedTokens: 48_000,
    });
  });
});

describe('resolveContextInflightTokens', () => {
  const base = {
    streaming: true,
    reportedAt: 1_000,
    roundStartedAt: 2_000,
    streamingOutputTokens: 1_200,
  } as const;

  it('当前轮开始于上报之后时返回本轮已生成增量', () => {
    expect(resolveContextInflightTokens(base)).toBe(1_200);
  });

  it('当前轮就是上报覆盖的那一轮时不叠加（避免重复计数）', () => {
    // 轮边界尚未推进：缓冲区里的内容已经算在 usage.totalTokens 里了。
    expect(resolveContextInflightTokens({ ...base, roundStartedAt: 1_000 })).toBe(0);
    expect(resolveContextInflightTokens({ ...base, roundStartedAt: 900 })).toBe(0);
  });

  it('非流式时不叠加', () => {
    expect(resolveContextInflightTokens({ ...base, streaming: false })).toBe(0);
  });

  it('任一侧时刻缺失时不叠加（宁可慢一拍也不虚高）', () => {
    expect(resolveContextInflightTokens({ ...base, reportedAt: undefined })).toBe(0);
    expect(resolveContextInflightTokens({ ...base, reportedAt: null })).toBe(0);
    expect(resolveContextInflightTokens({ ...base, roundStartedAt: undefined })).toBe(0);
    expect(resolveContextInflightTokens({ ...base, roundStartedAt: null })).toBe(0);
  });

  it('本轮还没产出内容时增量是 0', () => {
    expect(resolveContextInflightTokens({ ...base, streamingOutputTokens: 0 })).toBe(0);
  });
});
