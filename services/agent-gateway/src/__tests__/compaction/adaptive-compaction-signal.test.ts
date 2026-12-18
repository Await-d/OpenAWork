import { beforeEach, describe, expect, it } from 'vitest';
import {
  __resetAllRoundGrowthForTest,
  readRoundGrowth,
  recordRoundUsage,
  resetRoundGrowth,
  resolveAdaptiveCompactionDecision,
  resolveAdaptivePreserveTokens,
} from '../../compaction/adaptive-compaction-signal.js';

const WINDOW = 200_000;
const OUTPUT_RESERVE = 8_000;

function baseInput(
  overrides: Partial<Parameters<typeof resolveAdaptiveCompactionDecision>[0]> = {},
) {
  return {
    usedTokens: 0,
    contextWindow: WINDOW,
    outputReserve: OUTPUT_RESERVE,
    turns: 10,
    messageCount: 40,
    toolRatio: 0,
    growthTokens: 0,
    ...overrides,
  };
}

beforeEach(() => {
  __resetAllRoundGrowthForTest();
});

describe('自适应触发点', () => {
  it('softCeiling 恒落在 [window − 0.50w, window − max(0.08w, 8K)]', () => {
    const lower = WINDOW - WINDOW * 0.5;
    const upper = WINDOW - Math.max(WINDOW * 0.08, 8_000);

    for (const growthTokens of [0, 1_000, 10_000, 50_000, 1_000_000]) {
      const decision = resolveAdaptiveCompactionDecision(baseInput({ growthTokens }));
      expect(decision.softCeiling).toBeGreaterThanOrEqual(lower);
      expect(decision.softCeiling).toBeLessThanOrEqual(upper);
    }
  });

  it('growth=0 时触发点不晚于契约默认阈值（触发下限 share 主导）', () => {
    // 自适应余量取 max(outputReserve, 既有余量 max(8%·window, 8K)=16K, 增长项, 12%·window=24K)
    // = 24K，因此触发点 176K；契约的默认触发点是 200K − 16K = 184K。
    // 自适应只能更早、不得更晚，这条不变量仍然成立。
    const decision = resolveAdaptiveCompactionDecision(baseInput({ growthTokens: 0 }));
    expect(decision.softCeiling).toBe(176_000);
    expect(decision.adaptiveBuffer).toBe(24_000);
    expect(decision.softCeiling).toBeLessThanOrEqual(WINDOW - Math.max(WINDOW * 0.08, 8_000));
  });

  it('增长越快触发点越早（单调不增）', () => {
    let previous = Number.POSITIVE_INFINITY;
    for (const growthTokens of [0, 10_000, 25_000, 40_000, 100_000]) {
      const { softCeiling } = resolveAdaptiveCompactionDecision(baseInput({ growthTokens }));
      expect(softCeiling).toBeLessThanOrEqual(previous);
      previous = softCeiling;
    }
  });

  it('growth=0 且未达既有阈值时不压', () => {
    const decision = resolveAdaptiveCompactionDecision(baseInput({ usedTokens: 130_000 }));
    expect(decision.shouldCompact).toBe(false);
    expect(decision.reason).toBe('none');
    expect(decision.pressure).toBeCloseTo(0.65, 5);
  });

  it('已过 90% 窗口时硬兜底触发（reason=pressure）', () => {
    const decision = resolveAdaptiveCompactionDecision(baseInput({ usedTokens: 185_000 }));
    expect(decision.shouldCompact).toBe(true);
    expect(decision.reason).toBe('pressure');
  });

  it('工具密集会话在 65% 提前触发（reason=tool-density）', () => {
    const decision = resolveAdaptiveCompactionDecision(
      baseInput({ usedTokens: 135_000, toolRatio: 0.7 }),
    );
    expect(decision.shouldCompact).toBe(true);
    expect(decision.reason).toBe('tool-density');
  });

  it('增长预测越过 softCeiling 时触发（reason=growth）', () => {
    // growth=25K ⇒ growthBuffer=75K > 既有 60K ⇒ softCeiling=125K；
    // used 130K + growth 25K = 155K ≥ 125K
    const decision = resolveAdaptiveCompactionDecision(
      baseInput({ usedTokens: 130_000, growthTokens: 25_000 }),
    );
    expect(decision.shouldCompact).toBe(true);
    expect(decision.reason).toBe('growth');
    expect(decision.softCeiling).toBe(125_000);
  });

  it('三个 reason 分支都可达（判定顺序不可调换）', () => {
    const reasons = new Set([
      resolveAdaptiveCompactionDecision(baseInput({ usedTokens: 185_000 })).reason,
      resolveAdaptiveCompactionDecision(baseInput({ usedTokens: 135_000, toolRatio: 0.7 })).reason,
      resolveAdaptiveCompactionDecision(baseInput({ usedTokens: 130_000, growthTokens: 25_000 }))
        .reason,
    ]);
    expect(reasons).toEqual(new Set(['pressure', 'tool-density', 'growth']));
  });

  it('无历史可摘时不压（轮次 / 条数门槛）', () => {
    expect(
      resolveAdaptiveCompactionDecision(baseInput({ usedTokens: 190_000, turns: 1 })).reason,
    ).toBe('none');
    expect(
      resolveAdaptiveCompactionDecision(baseInput({ usedTokens: 190_000, messageCount: 5 })).reason,
    ).toBe('none');
  });

  it('窗口不可用时不做判定', () => {
    const decision = resolveAdaptiveCompactionDecision(baseInput({ contextWindow: 0 }));
    expect(decision.shouldCompact).toBe(false);
    expect(decision.reason).toBe('none');
    expect(decision.softCeiling).toBe(0);
  });
});

describe('自适应 preserve 预算', () => {
  it('同一「相对密度」在 128K 与 1M 窗口下保留同一比例', () => {
    // density/window = 0.01 ⇒ densityScore = 0.5 ⇒ share = 0.165
    const small = resolveAdaptivePreserveTokens({
      contextWindow: 128_000,
      messageCount: 20,
      usedTokens: 25_600,
    });
    const large = resolveAdaptivePreserveTokens({
      contextWindow: 1_000_000,
      messageCount: 20,
      usedTokens: 200_000,
    });

    expect(small / 128_000).toBeCloseTo(0.165, 3);
    expect(large / 1_000_000).toBeCloseTo(0.165, 3);
  });

  it('小窗口受 MIN 下限保护', () => {
    // window=32K、share=0.25 ⇒ 8K < MIN(10K)
    expect(
      resolveAdaptivePreserveTokens({
        contextWindow: 32_000,
        messageCount: 10,
        usedTokens: 20_000,
      }),
    ).toBe(10_000);
  });

  it('大窗口受绝对上限保护', () => {
    // window=2M、share=0.165 ⇒ 330K > 200K 上限
    expect(
      resolveAdaptivePreserveTokens({
        contextWindow: 2_000_000,
        messageCount: 10,
        usedTokens: 200_000,
      }),
    ).toBe(200_000);
  });

  it('窗口为 0 时回落 MIN', () => {
    expect(
      resolveAdaptivePreserveTokens({ contextWindow: 0, messageCount: 1, usedTokens: 0 }),
    ).toBe(10_000);
  });
});

describe('进程内增长 EWMA', () => {
  it('首轮无增量可比，返回 0', () => {
    recordRoundUsage('s-1', 100_000);
    expect(readRoundGrowth('s-1')).toBe(0);
  });

  it('按 alpha=0.3 平滑累积', () => {
    recordRoundUsage('s-2', 100_000);
    recordRoundUsage('s-2', 110_000);
    expect(readRoundGrowth('s-2')).toBeCloseTo(3_000, 5);

    recordRoundUsage('s-2', 130_000);
    expect(readRoundGrowth('s-2')).toBeCloseTo(8_100, 5);
  });

  it('负增量（压缩 / 分支回退）按 0 计，不把预测拉成负数', () => {
    recordRoundUsage('s-3', 100_000);
    recordRoundUsage('s-3', 130_000);
    expect(readRoundGrowth('s-3')).toBeCloseTo(9_000, 5);

    recordRoundUsage('s-3', 90_000);
    expect(readRoundGrowth('s-3')).toBeCloseTo(6_300, 5);
  });

  it('reset 后归零', () => {
    recordRoundUsage('s-4', 100_000);
    recordRoundUsage('s-4', 200_000);
    resetRoundGrowth('s-4');
    expect(readRoundGrowth('s-4')).toBe(0);
  });
});
