// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  usePinnedQuestionTurn,
  type PinnedQuestionTurn,
  type UsePinnedQuestionTurnOptions,
} from './use-pinned-question-turn.js';

/**
 * jsdom 不做布局，所以这里把「内容坐标系」显式建出来：
 * - 每个锚点自带 `top`（内容坐标）与高度；
 * - `getBoundingClientRect` 按 `top - scrollTop` 换算成视口坐标。
 *
 * 这样测量链路（rect → 内容坐标 → 判据）跑的是真实代码，只有布局换成了模型。
 */

const REGION_HEIGHT = 400;

interface AnchorState {
  top: number;
  height: number;
}

let scrollRegion: HTMLDivElement;
let anchorStates: Map<string, AnchorState>;
let scrollTopValue: number;

/** jsdom 的 `scrollTop` 在不可滚动元素上写不进去，这里用自有属性兜住。 */
function setScrollTop(value: number): void {
  scrollTopValue = value;
}

function rect(top: number, height: number): DOMRect {
  return {
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 0,
    width: 0,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function mountAnchor(id: string, top: number, height = 100, role = 'user'): HTMLElement {
  const node = document.createElement('article');
  node.dataset.role = role;
  node.dataset.messageId = id;
  scrollRegion.append(node);
  anchorStates.set(id, { top, height });
  return node;
}

function unmountAnchor(id: string): void {
  const node = scrollRegion.querySelector(`[data-message-id="${id}"]`);
  node?.remove();
  anchorStates.delete(id);
}

/** 视口坐标：内容坐标 − 当前 scrollTop。 */
function moveAnchor(id: string, top: number): void {
  const state = anchorStates.get(id);
  if (state) state.top = top;
}

function scrollTo(value: number): void {
  act(() => {
    setScrollTop(value);
    scrollRegion.dispatchEvent(new Event('scroll'));
  });
}

/** 等 rAF（测试里被换成 setTimeout）+ 微任务跑完。 */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
}

class TestResizeObserver {
  static instances: TestResizeObserver[] = [];

  readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    TestResizeObserver.instances.push(this);
  }

  observe = (): void => undefined;
  unobserve = (): void => undefined;
  disconnect = (): void => undefined;

  static latest(): TestResizeObserver | undefined {
    return TestResizeObserver.instances.at(-1);
  }

  trigger(): void {
    this.callback([], this as unknown as ResizeObserver);
  }
}

const TURNS: PinnedQuestionTurn[] = [
  { id: 'q1', text: '第一问：先看现状' },
  { id: 'q2', text: '第二问：把接口补齐' },
];

function renderPinned(overrides: Partial<UsePinnedQuestionTurnOptions> = {}) {
  const scrollRegionRef = { current: scrollRegion };
  const initialProps: UsePinnedQuestionTurnOptions = {
    scrollRegionRef,
    turns: TURNS,
    sessionKey: 'session-1',
    ...overrides,
  };
  return renderHook((props: UsePinnedQuestionTurnOptions) => usePinnedQuestionTurn(props), {
    initialProps,
  });
}

beforeEach(() => {
  TestResizeObserver.instances = [];
  anchorStates = new Map();
  scrollTopValue = 0;

  document.body.innerHTML = '';
  scrollRegion = document.createElement('div');
  Object.defineProperty(scrollRegion, 'scrollTop', {
    configurable: true,
    get: () => scrollTopValue,
    set: (value: number) => {
      scrollTopValue = value;
    },
  });
  // 内容列：ResizeObserver 观察的就是它
  scrollRegion.append(document.createElement('div'));
  document.body.append(scrollRegion);

  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this === scrollRegion) return rect(0, REGION_HEIGHT);
    const id = this.dataset.messageId;
    const state = id === undefined ? undefined : anchorStates.get(id);
    if (!state) return rect(0, 0);
    return rect(state.top - scrollTopValue, state.height);
  });

  // rAF 换成宏任务：waitForAnchor 是递归 rAF，同步执行会打满栈
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    setTimeout(() => callback(performance.now()), 0),
  );
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => clearTimeout(handle));
  vi.stubGlobal('ResizeObserver', TestResizeObserver);
});

afterEach(() => {
  cleanup();
  // 先断开容器：`waitForAnchor` 的递归 rAF 靠 `isConnected` 退出，
  // 留着一个仍挂在文档上的容器会让「补齐超时」用例空转到 1500ms。
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('usePinnedQuestionTurn · 判据', () => {
  it('停在顶部时收起，滚过提问后固定该轮', async () => {
    mountAnchor('q1', 0);
    mountAnchor('q2', 800);
    const { result } = renderPinned();

    expect(result.current.activeIndex).toBe(-1);

    scrollTo(200);
    await flush();
    // q1 内容坐标 0..100，阈值 196 ⇒ 已完全遮住
    expect(result.current.activeIndex).toBe(0);
  });

  it('只露出半截的提问不算遮住', async () => {
    mountAnchor('q1', 0);
    mountAnchor('q2', 800);
    const { result } = renderPinned();

    scrollTo(60);
    await flush();
    // bottom=100 ≥ 阈值 56 ⇒ 还在视口里
    expect(result.current.activeIndex).toBe(-1);

    scrollTo(150);
    await flush();
    expect(result.current.activeIndex).toBe(0);
  });

  it('取最后一条已遮住的提问（读最新回复时指向最新提问）', async () => {
    mountAnchor('q1', 0);
    mountAnchor('q2', 500);
    const { result } = renderPinned();

    scrollTo(700);
    await flush();

    expect(result.current.activeIndex).toBe(1);
  });

  it('打开长会话时首个已挂载锚点之前的那一轮被固定（锚点从未挂载也有结果）', async () => {
    // q1 已被虚拟化卸载、从未测量；只有 q2 在 DOM 里
    mountAnchor('q2', 900);
    const { result } = renderPinned();

    setScrollTop(800);
    scrollTo(800);
    await flush();

    expect(result.current.activeIndex).toBe(0);
  });

  it('enabled=false 时一律收起，恢复后重新判定', async () => {
    mountAnchor('q1', 0);
    mountAnchor('q2', 800);
    const { result, rerender } = renderPinned();

    scrollTo(200);
    await flush();
    expect(result.current.activeIndex).toBe(0);

    rerender({
      scrollRegionRef: { current: scrollRegion },
      turns: TURNS,
      sessionKey: 'session-1',
      enabled: false,
    });
    expect(result.current.activeIndex).toBe(-1);

    rerender({ scrollRegionRef: { current: scrollRegion }, turns: TURNS, sessionKey: 'session-1' });
    await flush();
    expect(result.current.activeIndex).toBe(0);
  });

  it('切换会话清空缓存：旧会话的坐标不得参与新会话', async () => {
    mountAnchor('q1', 0);
    mountAnchor('q2', 800);
    const { result, rerender } = renderPinned();

    scrollTo(200);
    await flush();
    expect(result.current.activeIndex).toBe(0);

    // 新会话里这两个锚点还没挂载（节点被虚拟化卸载）
    unmountAnchor('q1');
    unmountAnchor('q2');
    rerender({ scrollRegionRef: { current: scrollRegion }, turns: TURNS, sessionKey: 'session-2' });
    await flush();

    expect(result.current.activeIndex).toBe(-1);
  });

  it('内容尺寸变化后按新布局重算（force measure）', async () => {
    mountAnchor('q1', 0);
    mountAnchor('q2', 800);
    const { result } = renderPinned();

    scrollTo(200);
    await flush();
    expect(result.current.activeIndex).toBe(0);

    // 上方插入内容：q1 被推到 900 之下，视口位置不变 ⇒ 不该再固定
    moveAnchor('q1', 900);
    moveAnchor('q2', 1400);
    act(() => {
      TestResizeObserver.latest()?.trigger();
    });
    await flush();

    expect(result.current.activeIndex).toBe(-1);
  });

  it('一条提问锚点都没挂载时，用已遮住的回复行定位它之前那一轮', async () => {
    // 视口停在一条超长回复中段：q1 / q2 都被虚拟化卸载，DOM 里只有回复行。
    // 没有文档顺序兜底时这里始终返回 -1（顶部条整条消失）。
    mountAnchor('a-reply', 900, 300, 'assistant');
    const orders = new Map([
      ['q1', 0],
      ['q2', 4],
      ['a-reply', 6],
    ]);
    const { result } = renderPinned({
      resolveMessageOrder: (id) => orders.get(id) ?? null,
    });

    // 回复行还在视口下方 ⇒ 它之前的内容未必被遮住，不能凭它推断
    expect(result.current.activeIndex).toBe(-1);

    scrollTo(1300);
    await flush();

    // 回复行（900..1200）已越过顶边（1300-4）⇒ 之前的最后一轮是 q2
    expect(result.current.activeIndex).toBe(1);
  });
});

describe('usePinnedQuestionTurn · 跳转', () => {
  it('跳到已测量目标：滚到其上方留白处并高亮落点', () => {
    const anchor = mountAnchor('q1', 100);
    const { result } = renderPinned();

    act(() => {
      result.current.jumpToTurn(0);
    });

    // 100 − PINNED_QUESTION_JUMP_MARGIN_PX(44)
    expect(scrollTopValue).toBe(56);
    expect(anchor.getAttribute('data-search-flash')).toBe('true');
  });

  it('目标未挂载时先请宿主补齐，节点出现后落到新位置', async () => {
    const ensureMessageVisible = vi.fn(async (messageId: string) => {
      // 模拟宿主扩窗：目标在下一帧被挂载出来
      mountAnchor(messageId, 500);
    });
    const { result } = renderPinned({ ensureMessageVisible });

    act(() => {
      result.current.jumpToTurn(1);
    });

    expect(ensureMessageVisible).toHaveBeenCalledWith('q2');

    await flush();
    await flush();

    expect(scrollTopValue).toBe(456);
    expect(
      scrollRegion.querySelector('[data-message-id="q2"]')?.getAttribute('data-search-flash'),
    ).toBe('true');
  });

  it('宿主补齐失败也不抛错，且不改动滚动位置', async () => {
    const ensureMessageVisible = vi.fn(async () => {
      throw new Error('扩窗失败');
    });
    const { result } = renderPinned({ ensureMessageVisible });

    act(() => {
      result.current.jumpToTurn(1);
    });

    await flush();
    await flush();

    expect(scrollTopValue).toBe(0);
  });
});
