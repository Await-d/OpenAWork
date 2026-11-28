// @vitest-environment jsdom
/**
 * 置顶图标的实时性回归。
 *
 * 现场缺陷：会话置顶后**列表里立刻排到最前**（排序读的是 `pinnedSessions` 数组，
 * 每次 toggle 都是新引用 → 重渲染），但行上的置顶图标要刷新页面才出现（图标读的是
 * store 上的 `isPinned`，那是定义一次、引用永不变化的闭包 → Zustand 按 `Object.is`
 * 比较 selector 结果 → 订阅它的组件永不重渲染）。
 *
 * 这里锁三件事：
 *  ① 置顶 / 取消置顶后判断结果**立刻**正确；
 *  ② 返回的函数**引用**随 `pinnedSessions` 变化（memo 的行组件靠 props 浅比较，
 *    引用不变就会 bail out，即使父组件重渲染了图标也不更新）；
 *  ③ `usePinnedSessionSet` 得到同一份数据。
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useUIStateStore } from './uiState.js';
import {
  useIsPinnedSession,
  usePinnedSessionIds,
  usePinnedSessionSet,
} from './use-pinned-sessions.js';

beforeEach(() => {
  useUIStateStore.setState({ pinnedSessions: [] });
});

afterEach(() => {
  cleanup();
  useUIStateStore.setState({ pinnedSessions: [] });
});

describe('useIsPinnedSession', () => {
  it('置顶后立即反映为 true（不依赖刷新）', () => {
    const { result } = renderHook(() => useIsPinnedSession());
    expect(result.current('s1')).toBe(false);

    act(() => {
      useUIStateStore.getState().togglePinSession('s1');
    });

    expect(result.current('s1')).toBe(true);
  });

  it('取消置顶后立即反映为 false', () => {
    useUIStateStore.setState({ pinnedSessions: ['s1'] });
    const { result } = renderHook(() => useIsPinnedSession());
    expect(result.current('s1')).toBe(true);

    act(() => {
      useUIStateStore.getState().togglePinSession('s1');
    });

    expect(result.current('s1')).toBe(false);
  });

  it('返回的函数引用随 pinnedSessions 变化（memo 子组件才会更新）', () => {
    const { result } = renderHook(() => useIsPinnedSession());
    const before = result.current;

    act(() => {
      useUIStateStore.getState().togglePinSession('s1');
    });

    // 引用不变 ⇒ 按 props 浅比较的 memo 行组件会 bail out，图标就停在旧值上。
    expect(result.current).not.toBe(before);
  });

  it('无关的 store 变更不会重建函数引用（避免整列白重渲染）', () => {
    const { result } = renderHook(() => useIsPinnedSession());
    const before = result.current;

    act(() => {
      useUIStateStore.setState({ sidebarTab: 'files' });
    });

    expect(result.current).toBe(before);
  });
});

describe('usePinnedSessionIds / usePinnedSessionSet', () => {
  it('两者与 store 的值同源', () => {
    const ids = renderHook(() => usePinnedSessionIds());
    const set = renderHook(() => usePinnedSessionSet());

    act(() => {
      useUIStateStore.getState().togglePinSession('s2');
    });

    expect([...ids.result.current]).toEqual(['s2']);
    expect(set.result.current.has('s2')).toBe(true);
    expect(set.result.current.has('s1')).toBe(false);
  });
});
