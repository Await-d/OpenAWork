import { describe, expect, it } from 'vitest';
import {
  AGGREGATE_RADIUS_FLOOR,
  AGGREGATE_RADIUS_MAX,
  aggregateRadiusFor,
} from './knowledge-graph-radius.js';

describe('aggregateRadiusFor', () => {
  it('非正数 / 非法输入返回 0', () => {
    expect(aggregateRadiusFor(0)).toBe(0);
    expect(aggregateRadiusFor(-5)).toBe(0);
    expect(aggregateRadiusFor(Number.NaN)).toBe(0);
    expect(aggregateRadiusFor(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('随后代数量对数增长并钳制在硬顶内', () => {
    const small = aggregateRadiusFor(10);
    const medium = aggregateRadiusFor(100);
    const huge = aggregateRadiusFor(100000);

    expect(small).toBeGreaterThan(AGGREGATE_RADIUS_FLOOR);
    expect(medium).toBeGreaterThan(small);
    expect(huge).toBeLessThanOrEqual(AGGREGATE_RADIUS_MAX);
    expect(huge).toBeGreaterThanOrEqual(medium);
  });

  it('同一输入永远得到同一半径', () => {
    expect(aggregateRadiusFor(942)).toBe(aggregateRadiusFor(942));
  });
});
