import { describe, expect, it } from 'vitest';
import { resolveRailTogglePlan } from './app-sidebar-rail-toggle.js';

/**
 * 侧栏折叠 / 展开的回归守卫。
 *
 * 这一组钉的是**「点展开按钮没有任何反应」**——删掉 / 改错不会有任何报错，
 * 只有真机上才发现「侧栏打不开、只能靠顶部标签滚动切会话」。
 *
 * 关键在于把 `expanded` 的派生公式也复现出来一起验：只断言 plan 的返回值
 * 挡不住「返回值对了但派生公式不认」这类改坏方式。
 */
const computeExpanded = (input: {
  navRailExpanded: boolean | null;
  wideViewport: boolean;
  leftSidebarOpen: boolean;
}): boolean => (input.navRailExpanded ?? input.wideViewport) && input.leftSidebarOpen;

describe('resolveRailTogglePlan', () => {
  it('已展开时收起，且不动 navRailExpanded（保留宽屏常驻偏好）', () => {
    expect(resolveRailTogglePlan({ expanded: true, isOverlayPresentation: false })).toEqual({
      nextLeftSidebarOpen: false,
      nextNavRailExpanded: null,
    });
  });

  it('浮层模式展开时不落盘 navRailExpanded（避免污染桌面端）', () => {
    expect(resolveRailTogglePlan({ expanded: false, isOverlayPresentation: true })).toEqual({
      nextLeftSidebarOpen: true,
      nextNavRailExpanded: null,
    });
  });

  it('inline 模式展开时无条件写 navRailExpanded=true', () => {
    expect(resolveRailTogglePlan({ expanded: false, isOverlayPresentation: false })).toEqual({
      nextLeftSidebarOpen: true,
      nextNavRailExpanded: true,
    });
  });
});

describe('点击后 expanded 必须真的翻转（死锁回归）', () => {
  /** 模拟一次点击，返回点击后的开关状态与 expanded。 */
  function click(input: {
    navRailExpanded: boolean | null;
    wideViewport: boolean;
    leftSidebarOpen: boolean;
    isOverlayPresentation: boolean;
  }): { navRailExpanded: boolean | null; leftSidebarOpen: boolean; expanded: boolean } {
    const expanded = input.isOverlayPresentation ? input.leftSidebarOpen : computeExpanded(input);
    const plan = resolveRailTogglePlan({
      expanded,
      isOverlayPresentation: input.isOverlayPresentation,
    });
    const navRailExpanded = plan.nextNavRailExpanded ?? input.navRailExpanded;
    const leftSidebarOpen = plan.nextLeftSidebarOpen;
    return {
      navRailExpanded,
      leftSidebarOpen,
      expanded: input.isOverlayPresentation
        ? leftSidebarOpen
        : computeExpanded({ ...input, navRailExpanded, leftSidebarOpen }),
    };
  }

  it('navRailExpanded 残留 false 时仍能展开（旧实现会在这里空转）', () => {
    const after = click({
      navRailExpanded: false,
      wideViewport: true,
      leftSidebarOpen: true,
      isOverlayPresentation: false,
    });
    expect(after.expanded).toBe(true);
  });

  it('1180–1279 档（inline + 非宽屏 + navRailExpanded=null）也能展开', () => {
    // isNarrowViewport=false 走 inline，但 MEDIA.wide=1280 未命中 ⇒ wideViewport=false。
    // null ?? false = false，旧实现只清 false 不写 null，这一档永远打不开。
    const after = click({
      navRailExpanded: null,
      wideViewport: false,
      leftSidebarOpen: true,
      isOverlayPresentation: false,
    });
    expect(after.expanded).toBe(true);
  });

  it('连续点击可逆：展开 → 收起 → 再展开', () => {
    let state: {
      navRailExpanded: boolean | null;
      wideViewport: boolean;
      leftSidebarOpen: boolean;
      isOverlayPresentation: boolean;
      expanded: boolean;
    } = {
      navRailExpanded: false,
      wideViewport: true,
      leftSidebarOpen: false,
      isOverlayPresentation: false,
      expanded: false,
    };

    state = { ...state, ...click(state) };
    expect(state.expanded).toBe(true);

    state = { ...state, ...click(state) };
    expect(state.expanded).toBe(false);

    state = { ...state, ...click(state) };
    expect(state.expanded).toBe(true);
  });

  it('浮层模式下点击可逆，且不会写 navRailExpanded', () => {
    let navRailExpanded: boolean | null = null;
    let leftSidebarOpen = false;

    // 展开
    let plan = resolveRailTogglePlan({ expanded: leftSidebarOpen, isOverlayPresentation: true });
    leftSidebarOpen = plan.nextLeftSidebarOpen;
    navRailExpanded = plan.nextNavRailExpanded ?? navRailExpanded;
    expect(leftSidebarOpen).toBe(true);
    expect(navRailExpanded).toBeNull();

    // 收起
    plan = resolveRailTogglePlan({ expanded: leftSidebarOpen, isOverlayPresentation: true });
    leftSidebarOpen = plan.nextLeftSidebarOpen;
    expect(leftSidebarOpen).toBe(false);
    expect(navRailExpanded).toBeNull();
  });
});
