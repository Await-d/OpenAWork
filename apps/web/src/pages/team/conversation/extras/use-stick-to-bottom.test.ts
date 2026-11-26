// @vitest-environment jsdom
/**
 * `useStickToBottom` 的行为约定：
 *   1. 内容签名变化时贴底（流式 / 新消息）；
 *   2. 用户上滚离开底部后**不再**抢滚动，直到自己滚回底部或点「回到底部」；
 *   3. 内容**迟到增长**（markdown / 高亮异步补上）后仍贴底 ——
 *      这是「展开卡片看不到最新消息」的历史缺陷，靠 MutationObserver 兜住；
 *   4. `enabled=false` 时完全不写 scrollTop。
 *
 * jsdom 没有布局引擎，scrollHeight / clientHeight 恒为 0，所以这里用
 * `Object.defineProperty` 把三个几何量做成可控值，再手动派发 scroll / mutation。
 */

import { act, renderHook } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { useStickToBottom } from './use-stick-to-bottom.js';

interface FakeScroller {
  element: HTMLDivElement;
  setGeometry: (next: { scrollHeight: number; clientHeight: number }) => void;
  scrollToBottomCalls: () => number;
}

function makeScroller(initial: { scrollHeight: number; clientHeight: number }): FakeScroller {
  const element = document.createElement('div');
  document.body.appendChild(element);

  let scrollHeight = initial.scrollHeight;
  let clientHeight = initial.clientHeight;
  let scrollTop = 0;
  let calls = 0;

  Object.defineProperty(element, 'scrollHeight', {
    configurable: true,
    get: () => scrollHeight,
  });
  Object.defineProperty(element, 'clientHeight', {
    configurable: true,
    get: () => clientHeight,
  });
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      calls += 1;
      // 浏览器会钳到 [0, scrollHeight - clientHeight]
      scrollTop = Math.max(0, Math.min(value, scrollHeight - clientHeight));
    },
  });

  return {
    element,
    setGeometry: (next) => {
      scrollHeight = next.scrollHeight;
      clientHeight = next.clientHeight;
    },
    scrollToBottomCalls: () => calls,
  };
}

function dispatchScroll(element: HTMLElement): void {
  act(() => {
    element.dispatchEvent(new Event('scroll'));
  });
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('useStickToBottom', () => {
  it('签名变化时贴底（scrollTop 落到最底）', async () => {
    const scroller = makeScroller({ scrollHeight: 600, clientHeight: 300 });
    const ref = createRef<HTMLDivElement>();
    ref.current = scroller.element;

    const { rerender } = renderHook(
      ({ signature }: { signature: string }) => useStickToBottom(ref, signature, true),
      { initialProps: { signature: 'a' } },
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    rerender({ signature: 'b' });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    expect(scroller.element.scrollTop).toBe(300);
  });

  it('用户上滚后不再贴底', async () => {
    const scroller = makeScroller({ scrollHeight: 600, clientHeight: 300 });
    const ref = createRef<HTMLDivElement>();
    ref.current = scroller.element;

    const { result, rerender } = renderHook(
      ({ signature }: { signature: string }) => useStickToBottom(ref, signature, true),
      { initialProps: { signature: 'a' } },
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    // 用户滚到顶部
    scroller.element.scrollTop = 0;
    dispatchScroll(scroller.element);
    expect(result.current.pinned).toBe(false);

    rerender({ signature: 'b' });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    expect(scroller.element.scrollTop).toBe(0);
  });

  it('pinToBottom 恢复跟随并贴底', async () => {
    const scroller = makeScroller({ scrollHeight: 600, clientHeight: 300 });
    const ref = createRef<HTMLDivElement>();
    ref.current = scroller.element;

    const { result } = renderHook(() => useStickToBottom(ref, 'a', true));

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    scroller.element.scrollTop = 0;
    dispatchScroll(scroller.element);
    expect(result.current.pinned).toBe(false);

    act(() => {
      result.current.pinToBottom();
    });
    expect(result.current.pinned).toBe(true);
    expect(scroller.element.scrollTop).toBe(300);
  });

  it('内容迟到增长（mutation）后仍贴底', async () => {
    const scroller = makeScroller({ scrollHeight: 600, clientHeight: 300 });
    const ref = createRef<HTMLDivElement>();
    ref.current = scroller.element;

    renderHook(() => useStickToBottom(ref, 'a', true));

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(scroller.element.scrollTop).toBe(300);

    // 内容异步撑高：scrollTop 不变时底部距离变大
    scroller.setGeometry({ scrollHeight: 900, clientHeight: 300 });
    scroller.element.appendChild(document.createElement('span'));

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    expect(scroller.element.scrollTop).toBe(600);
  });

  it('enabled=false 时不写 scrollTop', async () => {
    const scroller = makeScroller({ scrollHeight: 600, clientHeight: 300 });
    const ref = createRef<HTMLDivElement>();
    ref.current = scroller.element;

    renderHook(() => useStickToBottom(ref, 'a', false));

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    expect(scroller.scrollToBottomCalls()).toBe(0);
  });
});
