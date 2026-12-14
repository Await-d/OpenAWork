/**
 * useHorizontalOverflow —— 判断「单行横向滚动列表」是否已经溢出（超出可视宽度）。
 *
 * 典型消费方：顶栏会话标签条（`.titlebar-tab-strip__tab-list`）与终端 tab 条
 * （`.terminal-tab-strip__list`）。两者都是 `overflow-x: auto` 的单行容器，溢出时
 * 「后面的条目看不见」这件事本身不报错、不抛异常，只是用户找不到它；所以需要一个
 * 显式的判据来挂「全部 N 个」收纳入口。
 *
 * 判据只比 `scrollWidth` 与 `clientWidth`，不逐条测矩形：
 * 逐条测量依赖滚动位置，会让入口在用户横向滚动时反复出现/消失。
 *
 * 刷新时机有两条，缺一不可：
 *  - 每次渲染后的 `useLayoutEffect`：条目数量与标题长度变化只改内容宽度，容器宽度
 *    不变，ResizeObserver 观察容器本身收不到通知；
 *  - `ResizeObserver`：窗口缩放 / 侧栏收展改变容器宽度，但不会触发 React 渲染。
 *
 * 容器元素本身会换（顶栏在 `isTeamRoute` 切换时卸载重挂载、终端面板换会话时重建），
 * 而 ref 对象不变，因此观察者按「当前元素」重建，而不是只在 effect 依赖变化时绑一次。
 */

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** 亚像素舍入容忍度：缩放 / 小数布局下 scrollWidth 与 clientWidth 常差 1px。 */
export const HORIZONTAL_OVERFLOW_TOLERANCE_PX = 1;

/** 纯函数判据：给测试与调用方一个不依赖 DOM 的判定口径。 */
export function isHorizontalListOverflowing(scrollWidth: number, clientWidth: number): boolean {
  return scrollWidth > clientWidth + HORIZONTAL_OVERFLOW_TOLERANCE_PX;
}

/**
 * @param containerRef 横向滚动容器。
 * @param revision 影响内容宽度的「版本号」（通常是条目数量）：变化时重测一次。
 */
export function useHorizontalOverflow(
  containerRef: RefObject<HTMLElement | null>,
  revision: number,
): boolean {
  const [overflowing, setOverflowing] = useState(false);
  const observedElementRef = useRef<HTMLElement | null>(null);
  const observerRef = useRef<ResizeObserver | null>(null);

  // 内容宽度变化（条目增删 / 标题变长）与容器元素更换都在这里收敛。
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) {
      setOverflowing(false);
      return;
    }

    setOverflowing(isHorizontalListOverflowing(container.scrollWidth, container.clientWidth));

    if (typeof ResizeObserver === 'undefined' || observedElementRef.current === container) {
      return;
    }

    observerRef.current?.disconnect();
    const observer = new ResizeObserver(() => {
      setOverflowing(isHorizontalListOverflowing(container.scrollWidth, container.clientWidth));
    });
    observer.observe(container);
    observerRef.current = observer;
    observedElementRef.current = container;
  }, [containerRef, revision]);

  useEffect(
    () => () => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      observedElementRef.current = null;
    },
    [],
  );

  return overflowing;
}
