// @vitest-environment jsdom
/**
 * 横向列表溢出判据测试。
 *
 * 判据只有一条规则（`scrollWidth > clientWidth`），但它决定「全部 N 个」收纳入口是否
 * 出现：边界算错会让入口在贴着不多不少时反复闪，或者永远不出现。
 */

import { describe, expect, it } from 'vitest';
import {
  HORIZONTAL_OVERFLOW_TOLERANCE_PX,
  isHorizontalListOverflowing,
} from './use-horizontal-overflow.js';

describe('isHorizontalListOverflowing', () => {
  it('内容窄于容器时不溢出', () => {
    expect(isHorizontalListOverflowing(320, 480)).toBe(false);
  });

  it('内容与容器等宽时不溢出', () => {
    expect(isHorizontalListOverflowing(480, 480)).toBe(false);
  });

  it('亚像素舍入差异（容忍度以内）不算溢出', () => {
    expect(isHorizontalListOverflowing(480 + HORIZONTAL_OVERFLOW_TOLERANCE_PX, 480)).toBe(false);
  });

  it('超出容忍度才算溢出', () => {
    expect(isHorizontalListOverflowing(480 + HORIZONTAL_OVERFLOW_TOLERANCE_PX + 1, 480)).toBe(true);
  });

  it('容器尚未布局（宽度 0）而内容有宽 → 视为溢出', () => {
    // 0 宽容器在隐藏容器 / 首帧测量中出现；此时内容确实「装不下」，
    // 交给上层按需渲染即可，判据本身不特殊处理。
    expect(isHorizontalListOverflowing(200, 0)).toBe(true);
    // 两边都是 0（尚未渲染任何条目）时不溢出。
    expect(isHorizontalListOverflowing(0, 0)).toBe(false);
  });
});
