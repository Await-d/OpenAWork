// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { UnifiedCodeDiff, parseSnapshotDiffRows, toUnifiedDisplayRows } from './UnifiedCodeDiff.js';

// 两处互不相邻的改动 ⇒ 两个变更块（导航计数与跳转都以块为单位）。
const BEFORE_TEXT = ['line1', 'line2', 'line3', 'line4', 'line5', 'line6'].join('\n');
const AFTER_TEXT = ['line1', 'LINE2', 'line3', 'line4', 'LINE5', 'line6'].join('\n');

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/**
 * 让 `data-diff-block="block:1"` 的行拥有可控的 `top`。
 *
 * 组件用「容器 scrollTop + 目标 rect.top - 容器 rect.top - 偏移」定位，
 * 因此只要区分出目标块，就能精确断言滚动结果，无需真实布局。
 */
function stubBlockLayout(targetTop: number): void {
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(240);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: Element,
  ): DOMRect {
    const top = this.getAttribute('data-diff-block') === 'block:1' ? targetTop : 0;
    return new DOMRect(0, top, 0, 0);
  });
}

function expectedBlockCount(): number {
  const rows = toUnifiedDisplayRows(parseSnapshotDiffRows(BEFORE_TEXT, AFTER_TEXT));
  return rows.filter((row) => row.blockHead !== undefined).length;
}

function findScrollViewport(container: HTMLElement): Element | null {
  return container.firstElementChild?.lastElementChild ?? null;
}

describe('UnifiedCodeDiff changeNavigation', () => {
  it('按 unified 编排上报变更块数量', () => {
    stubBlockLayout(0);
    const onBlockCountChange = vi.fn();

    render(
      <UnifiedCodeDiff
        afterText={AFTER_TEXT}
        beforeText={BEFORE_TEXT}
        changeNavigation={{ onBlockCountChange }}
      />,
    );

    expect(expectedBlockCount()).toBe(2);
    expect(onBlockCountChange).toHaveBeenCalledWith(2);
  });

  it('jumpRequest 把目标块滚到视口顶部（留出 8px 空隙）', () => {
    stubBlockLayout(300);
    const onBlockCountChange = vi.fn();
    const { container, rerender } = render(
      <UnifiedCodeDiff
        afterText={AFTER_TEXT}
        beforeText={BEFORE_TEXT}
        changeNavigation={{ onBlockCountChange }}
      />,
    );

    rerender(
      <UnifiedCodeDiff
        afterText={AFTER_TEXT}
        beforeText={BEFORE_TEXT}
        changeNavigation={{ jumpRequest: { index: 1, nonce: 1 }, onBlockCountChange }}
      />,
    );

    // 300（目标 rect.top） - 0（容器 rect.top） - 8（偏移）
    expect(findScrollViewport(container)?.scrollTop).toBe(292);
  });

  it('同一 index 换 nonce 也要再生效（「回到这一块顶部」）', () => {
    stubBlockLayout(120);
    const onBlockCountChange = vi.fn();
    const { container, rerender } = render(
      <UnifiedCodeDiff
        afterText={AFTER_TEXT}
        beforeText={BEFORE_TEXT}
        changeNavigation={{ onBlockCountChange }}
      />,
    );
    const viewport = findScrollViewport(container);
    if (viewport === null) {
      throw new Error('未找到滚动容器');
    }

    rerender(
      <UnifiedCodeDiff
        afterText={AFTER_TEXT}
        beforeText={BEFORE_TEXT}
        changeNavigation={{ jumpRequest: { index: 1, nonce: 1 }, onBlockCountChange }}
      />,
    );
    expect(viewport.scrollTop).toBe(112);

    // 用户先手动滚走，再点一次同一个方向按钮
    viewport.scrollTop = 0;
    rerender(
      <UnifiedCodeDiff
        afterText={AFTER_TEXT}
        beforeText={BEFORE_TEXT}
        changeNavigation={{ jumpRequest: { index: 1, nonce: 2 }, onBlockCountChange }}
      />,
    );
    expect(viewport.scrollTop).toBe(112);
  });

  it('左右对比不上报变更块（导航在该布局不可用）', () => {
    stubBlockLayout(0);
    const onBlockCountChange = vi.fn();

    render(
      <UnifiedCodeDiff
        afterText={AFTER_TEXT}
        beforeText={BEFORE_TEXT}
        changeNavigation={{ onBlockCountChange }}
        viewMode="split"
      />,
    );

    expect(onBlockCountChange).toHaveBeenCalledWith(0);
  });

  it('切回上下对比后重新上报块数', () => {
    stubBlockLayout(0);
    const onBlockCountChange = vi.fn();
    const { rerender } = render(
      <UnifiedCodeDiff
        afterText={AFTER_TEXT}
        beforeText={BEFORE_TEXT}
        changeNavigation={{ onBlockCountChange }}
        viewMode="split"
      />,
    );
    expect(onBlockCountChange).toHaveBeenLastCalledWith(0);

    rerender(
      <UnifiedCodeDiff
        afterText={AFTER_TEXT}
        beforeText={BEFORE_TEXT}
        changeNavigation={{ onBlockCountChange }}
        viewMode="unified"
      />,
    );

    expect(onBlockCountChange).toHaveBeenLastCalledWith(2);
  });

  it('未启用导航时不触达块序列（不传 changeNavigation 即可）', () => {
    stubBlockLayout(0);
    const onBlockCountChange = vi.fn();

    render(<UnifiedCodeDiff afterText={AFTER_TEXT} beforeText={BEFORE_TEXT} />);

    expect(onBlockCountChange).not.toHaveBeenCalled();
  });
});
