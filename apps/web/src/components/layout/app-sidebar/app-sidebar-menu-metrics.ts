/**
 * 经典侧栏「更多」菜单的几何常量与定位纯函数。
 *
 * ## 为什么单独抽出来
 *
 * 收敛前 `AppSidebar.tsx` 的定位数学里写了 `const MENU_WIDTH = 180`，而
 * `AppSidebarBottomCluster.tsx` 的菜单容器又写了 `minWidth: 180` —— **两处各写一份**，
 * 改一处必然错位（菜单会以错误的中心点对齐按钮）。
 *
 * 另外原先的定位只做**水平**夹取，垂直方向直接 `bottom: innerHeight - rect.top + 4`
 * 让菜单向上生长。菜单约 190px 高（5 行 × 34 + 分隔线 + padding），横屏手机高度
 * 可能只有 320–400px，于是顶部被顶出视口且**不可滚动**——「更多」里的设置 / 退出
 * 就点不到了。
 */

/** 菜单最小宽度。定位数学与容器 `minWidth` 必须共用这一个值。 */
export const SIDEBAR_MENU_MIN_WIDTH = 180;

/** 菜单与视口边缘的安全距离。 */
export const SIDEBAR_MENU_MARGIN = 8;

/**
 * 菜单高度估算：5 行（通知 / 主题 / 设置 / 退出 + 可能的分隔线）× 34 + padding。
 * 只用于垂直夹取，宁可估大一点——估小了会顶出上沿。
 */
export const SIDEBAR_MENU_ESTIMATED_HEIGHT = 190;

export interface SidebarMenuPosition {
  /** 距视口底部的距离（`position: fixed` 的 `bottom`）。 */
  readonly bottom: number;
  /** 菜单中心点的 x 坐标（配合 `transform: translateX(-50%)`）。 */
  readonly left: number;
}

/**
 * 计算「更多」菜单的 `fixed` 定位。
 *
 * 水平：以按钮中心对齐，并向视口内侧夹取。
 * 垂直：菜单**向上生长**，`bottom` 越大越靠上；夹取到「顶边至少留
 * `SIDEBAR_MENU_MARGIN`」为止，避免横屏矮视口下顶部被切掉。
 *
 * @param input.buttonRect 触发按钮的 `getBoundingClientRect()`（只取用到的字段）
 * @param input.viewportWidth `window.innerWidth`
 * @param input.viewportHeight `window.innerHeight`
 */
export function resolveSidebarMenuPosition(input: {
  readonly buttonRect: { readonly left: number; readonly width: number; readonly top: number };
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}): SidebarMenuPosition {
  const { buttonRect, viewportWidth, viewportHeight } = input;
  const halfWidth = SIDEBAR_MENU_MIN_WIDTH / 2;

  let left = buttonRect.left + buttonRect.width / 2;
  if (left - halfWidth < SIDEBAR_MENU_MARGIN) {
    left = SIDEBAR_MENU_MARGIN + halfWidth;
  } else if (left + halfWidth > viewportWidth - SIDEBAR_MENU_MARGIN) {
    left = viewportWidth - SIDEBAR_MENU_MARGIN - halfWidth;
  }

  // 菜单顶部 = 视口高度 - bottom - 菜单高度，要求它 ≥ MARGIN。
  const rawBottom = viewportHeight - buttonRect.top + 4;
  const maxBottom = viewportHeight - SIDEBAR_MENU_ESTIMATED_HEIGHT - SIDEBAR_MENU_MARGIN;
  const bottom = Math.min(rawBottom, Math.max(SIDEBAR_MENU_MARGIN, maxBottom));

  return { bottom, left };
}
