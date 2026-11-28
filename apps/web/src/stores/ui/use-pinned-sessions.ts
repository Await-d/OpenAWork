/**
 * 置顶会话的 React 订阅入口。
 *
 * ## 为什么需要这个文件（一个真实缺陷）
 *
 * `useUIStateStore` 上有一个 `isPinned: (id) => get().pinnedSessions.includes(id)`。
 * 它是在 store 创建时定义一次的**闭包**，引用**永远不变**；而 Zustand 用
 * `Object.is` 比较 selector 的结果。于是：
 *
 * ```ts
 * const isPinned = useUIStateStore((s) => s.isPinned); // ❌ 引用恒定
 * ```
 *
 * 这个订阅**永远不会因为 `pinnedSessions` 变化而重渲染**。现场表现正是
 * 「置顶后该会话立刻排到前面去（排序那条读的是 `pinnedSessions` 数组，每次
 * toggle 都是新引用 → 重渲染），但行上的置顶图标要刷新页面才出现」。
 *
 * 正确做法只有一个：**订阅数组本身**，再基于它重建判断函数。
 */
import { useMemo } from 'react';
import { useUIStateStore } from './uiState.js';

/**
 * 订阅置顶会话 id 列表。
 *
 * 引用随每次 `togglePinSession` 变化（store 里用的是新建数组），因此可以作为
 * 其它派生值的依赖。
 */
export function usePinnedSessionIds(): readonly string[] {
  return useUIStateStore((state) => state.pinnedSessions);
}

/**
 * 订阅「判断某会话是否置顶」的函数。
 *
 * **所有在 React 里判置顶的地方都必须用它**，不要写
 * `useUIStateStore((s) => s.isPinned)`（见文件头）。
 *
 * 返回的函数引用随 `pinnedSessions` 变化 —— 这一点对 `memo` 子组件是必需的：
 * 它们按 props 浅比较，函数引用不变就会 bail out，即使父组件重渲染了图标也不更新。
 */
export function useIsPinnedSession(): (sessionId: string) => boolean {
  const pinnedSessions = usePinnedSessionIds();
  return useMemo(() => {
    // 用 Set 而不是 includes：这个函数通常在一屏几十行里逐行调用。
    const pinned = new Set(pinnedSessions);
    return (sessionId: string) => pinned.has(sessionId);
  }, [pinnedSessions]);
}

/** 需要按集合查询时的形态（同一份数据，避免逐行 `includes` 的 O(n) 扫描）。 */
export function usePinnedSessionSet(): ReadonlySet<string> {
  const pinnedSessions = usePinnedSessionIds();
  return useMemo(() => new Set(pinnedSessions), [pinnedSessions]);
}
