import { describe, expect, it } from 'vitest';

import { shouldShowChangeBlockHeader } from './diff-types.js';

/**
 * 块头的存在价值是「把一段重写概括成一句话」。单行改动不需要这句话——
 * 下面两行内容本身就是最准确的摘要，多一行块头只是复述。
 */

function block(removedCount: number, addedCount: number) {
  return { id: 'block:0', removedCount, addedCount };
}

describe('shouldShowChangeBlockHeader', () => {
  it('单行替换（1 删 1 增）不出块头', () => {
    // 按「两侧总和 ≥ 2」判断会在这里误判：1 + 1 = 2 刚好撞上阈值。
    expect(shouldShowChangeBlockHeader(block(1, 1))).toBe(false);
  });

  it('单行新增 / 单行删除不出块头', () => {
    expect(shouldShowChangeBlockHeader(block(0, 1))).toBe(false);
    expect(shouldShowChangeBlockHeader(block(1, 0))).toBe(false);
  });

  it('任一侧达到 2 行就出块头', () => {
    expect(shouldShowChangeBlockHeader(block(2, 0))).toBe(true);
    expect(shouldShowChangeBlockHeader(block(0, 2))).toBe(true);
    expect(shouldShowChangeBlockHeader(block(1, 2))).toBe(true);
    expect(shouldShowChangeBlockHeader(block(3, 3))).toBe(true);
  });
});
