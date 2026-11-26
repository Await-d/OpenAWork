// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useHorizontalWheelScroll } from './use-horizontal-wheel-scroll.js';

afterEach(cleanup);

function ScrollHost() {
  const { attachRef } = useHorizontalWheelScroll<HTMLDivElement>();
  return (
    <div data-testid="rail" ref={attachRef}>
      <button type="button">标签</button>
    </div>
  );
}

/** 双轴滚动容器（端口表 / 终端列表）：开启了 `respectVerticalScroll`。 */
function TwoAxisScrollHost() {
  const { attachRef } = useHorizontalWheelScroll<HTMLDivElement>({ respectVerticalScroll: true });
  return (
    <div data-testid="rail" ref={attachRef}>
      <button type="button">标签</button>
    </div>
  );
}

/**
 * jsdom 不实现布局，scrollWidth / clientWidth 恒为 0、scrollLeft 是只读的，
 * 这里把它们替换成可读写的自有属性，才能断言「溢出判定」与「滚动位移」。
 * 纵向度量缺省与自身相等（无纵向溢出），`respectVerticalScroll` 的用例需要显式给出。
 */
function defineScrollMetrics(
  element: HTMLElement,
  metrics: {
    scrollWidth: number;
    clientWidth: number;
    scrollHeight?: number;
    clientHeight?: number;
  },
): () => number {
  let scrollLeft = 0;

  Object.defineProperty(element, 'scrollWidth', {
    configurable: true,
    value: metrics.scrollWidth,
  });
  Object.defineProperty(element, 'clientWidth', {
    configurable: true,
    value: metrics.clientWidth,
  });
  Object.defineProperty(element, 'scrollHeight', {
    configurable: true,
    value: metrics.scrollHeight ?? metrics.clientWidth,
  });
  Object.defineProperty(element, 'clientHeight', {
    configurable: true,
    value: metrics.clientHeight ?? metrics.clientWidth,
  });
  Object.defineProperty(element, 'scrollLeft', {
    configurable: true,
    get: () => scrollLeft,
    set: (next: number) => {
      scrollLeft = next;
    },
  });

  return () => scrollLeft;
}

describe('useHorizontalWheelScroll', () => {
  it('横向溢出时把纵向滚轮翻译为 scrollLeft 并阻止默认滚动', () => {
    const { getByTestId } = render(<ScrollHost />);
    const rail = getByTestId('rail');
    const readScrollLeft = defineScrollMetrics(rail, { scrollWidth: 900, clientWidth: 300 });

    const notPrevented = fireEvent.wheel(rail, { deltaY: 120 });

    expect(notPrevented).toBe(false);
    expect(readScrollLeft()).toBe(120);

    fireEvent.wheel(rail, { deltaY: 120 });
    expect(readScrollLeft()).toBe(240);
  });

  it('没有横向溢出时不拦截原生滚动', () => {
    const { getByTestId } = render(<ScrollHost />);
    const rail = getByTestId('rail');
    const readScrollLeft = defineScrollMetrics(rail, { scrollWidth: 300, clientWidth: 300 });

    const notPrevented = fireEvent.wheel(rail, { deltaY: 120 });

    expect(notPrevented).toBe(true);
    expect(readScrollLeft()).toBe(0);
  });

  it('触控板横向滑动（deltaX 不弱于 deltaY）保持原生行为', () => {
    const { getByTestId } = render(<ScrollHost />);
    const rail = getByTestId('rail');
    const readScrollLeft = defineScrollMetrics(rail, { scrollWidth: 900, clientWidth: 300 });

    const notPrevented = fireEvent.wheel(rail, { deltaX: 120, deltaY: 40 });

    expect(notPrevented).toBe(true);
    expect(readScrollLeft()).toBe(0);
  });

  it('deltaY 为 0 时不介入', () => {
    const { getByTestId } = render(<ScrollHost />);
    const rail = getByTestId('rail');
    const readScrollLeft = defineScrollMetrics(rail, { scrollWidth: 900, clientWidth: 300 });

    const notPrevented = fireEvent.wheel(rail, { deltaY: 0 });

    expect(notPrevented).toBe(true);
    expect(readScrollLeft()).toBe(0);
  });

  it('卸载后重新挂载仍能接管滚轮', () => {
    const first = render(<ScrollHost />);
    const firstRail = first.getByTestId('rail');
    defineScrollMetrics(firstRail, { scrollWidth: 900, clientWidth: 300 });

    first.unmount();

    const second = render(<ScrollHost />);
    const secondRail = second.getByTestId('rail');
    const readScrollLeft = defineScrollMetrics(secondRail, { scrollWidth: 900, clientWidth: 300 });

    const notPrevented = fireEvent.wheel(secondRail, { deltaY: 60 });

    expect(notPrevented).toBe(false);
    expect(readScrollLeft()).toBe(60);
  });

  it('行模式增量（Firefox 鼠标滚轮）按像素折算，而不是只挪 3px', () => {
    const { getByTestId } = render(<ScrollHost />);
    const rail = getByTestId('rail');
    const readScrollLeft = defineScrollMetrics(rail, { scrollWidth: 900, clientWidth: 300 });

    fireEvent.wheel(rail, { deltaY: 3, deltaMode: 1 });

    expect(readScrollLeft()).toBe(48);
  });

  it('respectVerticalScroll：纵向还能滚时放行原生纵向滚动', () => {
    const { getByTestId } = render(<TwoAxisScrollHost />);
    const rail = getByTestId('rail');
    const readScrollLeft = defineScrollMetrics(rail, {
      scrollWidth: 900,
      clientWidth: 300,
      scrollHeight: 1200,
      clientHeight: 300,
    });

    const notPrevented = fireEvent.wheel(rail, { deltaY: 120 });

    expect(notPrevented).toBe(true);
    expect(readScrollLeft()).toBe(0);
  });

  it('respectVerticalScroll：纵向已到头才把增量搬去横向', () => {
    const { getByTestId } = render(<TwoAxisScrollHost />);
    const rail = getByTestId('rail');
    const readScrollLeft = defineScrollMetrics(rail, {
      scrollWidth: 900,
      clientWidth: 300,
      scrollHeight: 300,
      clientHeight: 300,
    });

    const notPrevented = fireEvent.wheel(rail, { deltaY: 120 });

    expect(notPrevented).toBe(false);
    expect(readScrollLeft()).toBe(120);
  });
});
