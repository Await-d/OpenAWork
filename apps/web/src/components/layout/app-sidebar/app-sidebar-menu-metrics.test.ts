import { describe, expect, it } from 'vitest';
import {
  SIDEBAR_MENU_ESTIMATED_HEIGHT,
  SIDEBAR_MENU_MARGIN,
  SIDEBAR_MENU_MIN_WIDTH,
  resolveSidebarMenuPosition,
} from './app-sidebar-menu-metrics.js';

/**
 * 「更多」菜单定位数学。
 *
 * 两条边界是真实缺陷的回归：
 * ① 水平夹取原先在 `AppSidebar` 里写了两遍（首次 + resize），收敛后只剩一份；
 * ② 垂直方向原先**完全没有夹取** —— 菜单约 190px 高、向上生长，横屏手机
 *    （高 320–400px）会把顶部顶出视口，且菜单自身不可滚动，「设置 / 退出」点不到。
 */
describe('resolveSidebarMenuPosition', () => {
  it('按钮在视口中间时水平居中对齐按钮中心', () => {
    const position = resolveSidebarMenuPosition({
      buttonRect: { left: 200, width: 40, top: 600 },
      viewportWidth: 1280,
      viewportHeight: 800,
    });
    expect(position.left).toBe(220);
  });

  it('按钮贴近左边缘时向左夹取，菜单左边界不越过安全边距', () => {
    const position = resolveSidebarMenuPosition({
      buttonRect: { left: 2, width: 24, top: 600 },
      viewportWidth: 375,
      viewportHeight: 667,
    });
    expect(position.left).toBe(SIDEBAR_MENU_MARGIN + SIDEBAR_MENU_MIN_WIDTH / 2);
  });

  it('按钮贴近右边缘时向右夹取，菜单右边界不越过安全边距', () => {
    const position = resolveSidebarMenuPosition({
      buttonRect: { left: 360, width: 24, top: 600 },
      viewportWidth: 375,
      viewportHeight: 667,
    });
    expect(position.left).toBe(375 - SIDEBAR_MENU_MARGIN - SIDEBAR_MENU_MIN_WIDTH / 2);
  });

  it('正常高度下按按钮上方 4px 定位，不做垂直夹取', () => {
    const position = resolveSidebarMenuPosition({
      buttonRect: { left: 200, width: 40, top: 700 },
      viewportWidth: 1280,
      viewportHeight: 800,
    });
    // bottom = innerHeight - rect.top + 4 = 800 - 700 + 4
    expect(position.bottom).toBe(104);
  });

  it('横屏矮视口下垂直夹取，保证菜单顶部不被顶出视口', () => {
    // 375×360 的横屏手机，按钮靠上（top=100）：菜单向上生长需要 190px，
    // 不夹取时 bottom 会是 264 → 菜单顶部落在 -94，整块被切掉。
    const position = resolveSidebarMenuPosition({
      buttonRect: { left: 100, width: 40, top: 100 },
      viewportWidth: 375,
      viewportHeight: 360,
    });
    // 夹取后的 bottom 必须让「视口高 - bottom - 菜单高」不低于安全边距
    const menuTop = 360 - position.bottom - SIDEBAR_MENU_ESTIMATED_HEIGHT;
    expect(menuTop).toBeGreaterThanOrEqual(SIDEBAR_MENU_MARGIN);
    // 且确实被夹小了（未夹取时是 264）
    expect(position.bottom).toBeLessThan(264);
  });

  it('视口比菜单还矮时仍给出非负的 bottom', () => {
    const position = resolveSidebarMenuPosition({
      buttonRect: { left: 100, width: 40, top: 120 },
      viewportWidth: 320,
      viewportHeight: 160,
    });
    expect(position.bottom).toBeGreaterThanOrEqual(SIDEBAR_MENU_MARGIN);
  });
});
