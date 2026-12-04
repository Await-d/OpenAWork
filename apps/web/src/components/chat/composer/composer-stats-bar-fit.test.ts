import { describe, expect, it } from 'vitest';
import {
  estimateTextWidth,
  resolveStatsBarFit,
  type StatsBarItemMetrics,
} from './composer-stats-bar-fit.js';

function stack(priority = 0): StatsBarItemMetrics {
  return { kind: 'stack', label: '', value: '', priority };
}

function legend(label: string, value: string, priority: number): StatsBarItemMetrics {
  return { kind: 'legend', label, value, priority };
}

function tail(value: string, priority: number, hasMeter = false): StatsBarItemMetrics {
  return { kind: 'tail', label: '', value, priority, hasMeter };
}

function note(value: string, priority: number): StatsBarItemMetrics {
  return { kind: 'note', label: '', value, priority };
}

/** 与 `composer-stats-bar-entries.ts` 的 PRIORITY 表同构的一组项。 */
const ITEMS: StatsBarItemMetrics[] = [
  stack(0),
  legend('缓存', '57%', 6),
  legend('未命中', '259.3K', 10),
  legend('输出', '41.9K', 14),
  tail('4.9%', 0, true),
  tail('15 轮', 22),
  tail('132 tok/s', 28),
  note('* 估算', 80),
];

/**
 * 裁剪不变量：任何被裁掉的项，其优先级都不得低于任何保留下来的项。
 *
 * 这条比「断言某个具体下标被裁」稳健得多——后者会把测试绑死在
 * 字体估算常量上，改一个 gap 就要重算全套期望值。
 */
function expectPriorityOrderRespected(visible: boolean[]): void {
  const dropped: number[] = [];
  const kept: number[] = [];
  ITEMS.forEach((item, index) => {
    (visible[index] ? kept : dropped).push(item.priority);
  });
  if (dropped.length === 0 || kept.length === 0) return;
  expect(Math.min(...dropped)).toBeGreaterThanOrEqual(Math.max(...kept));
}

describe('resolveStatsBarFit', () => {
  it('宽度充足时全部可见且不进入紧凑模式', () => {
    const fit = resolveStatsBarFit({ availableWidth: 2000, items: ITEMS });

    expect(fit.compact).toBe(false);
    expect(fit.visible.every(Boolean)).toBe(true);
  });

  it('宽度收窄时按优先级从低到高裁项，并保留堆叠条与上下文', () => {
    const fit = resolveStatsBarFit({ availableWidth: 500, items: ITEMS });

    expect(fit.compact).toBe(false);
    // 脚注与速度是最先让位的两项。
    expect(fit.visible[7]).toBe(false); // * 估算
    expect(fit.visible[6]).toBe(false); // 速度
    // 两个 anchor 永不隐藏。
    expect(fit.visible[0]).toBe(true); // 堆叠条
    expect(fit.visible[4]).toBe(true); // 上下文
    expectPriorityOrderRespected(fit.visible);
  });

  it('窄容器下进入紧凑模式并保留堆叠条与上下文', () => {
    // 阈值来自实测：非紧凑态下「堆叠条 + 上下文」已需约 209px，
    // 因此只有容器再窄一档（≈180px）才会切到紧凑形态。
    const fit = resolveStatsBarFit({ availableWidth: 180, items: ITEMS });

    expect(fit.compact).toBe(true);
    expect(fit.visible[0]).toBe(true); // 堆叠条
    expect(fit.visible[4]).toBe(true); // 上下文
    expectPriorityOrderRespected(fit.visible);
  });

  it('极窄容器下退化为单项展示', () => {
    const fit = resolveStatsBarFit({ availableWidth: 60, items: ITEMS });

    expect(fit.compact).toBe(true);
    expect(fit.visible.filter(Boolean)).toHaveLength(1);
  });

  it('容器宽度未知时全部可见，交由 overflow 兜底', () => {
    const fit = resolveStatsBarFit({ availableWidth: 0, items: ITEMS });

    expect(fit.compact).toBe(false);
    expect(fit.visible.every(Boolean)).toBe(true);
  });

  it('空列表不报错', () => {
    expect(resolveStatsBarFit({ availableWidth: 600, items: [] })).toEqual({
      visible: [],
      compact: false,
    });
  });
});

describe('estimateTextWidth', () => {
  it('全角字符按 1em、ASCII 按 0.58em 估算', () => {
    expect(estimateTextWidth('输入', 10)).toBe(20);
    expect(estimateTextWidth('543.8K', 10)).toBeCloseTo(6 * 0.58 * 10, 5);
  });
});
