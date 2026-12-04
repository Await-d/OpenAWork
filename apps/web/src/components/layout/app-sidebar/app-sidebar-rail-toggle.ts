/**
 * 侧栏折叠 / 展开的决策。
 *
 * ## 为什么单独抽出来
 *
 * `expanded` 是**两个持久化开关的组合**：
 *
 * ```ts
 * expanded = (navRailExpanded ?? wideViewport) && leftSidebarOpen
 * ```
 *
 * 旧实现只翻转 `leftSidebarOpen`，于是只要 `navRailExpanded` 被写成 `false`
 * （用户折叠过一次就会落盘），`expanded` 恒为 `false` —— 按钮在
 * 「收起 → 收起」之间空转，**侧栏再也打不开**。现场表现是「看不见会话列表，
 * 只能靠顶部的已打开会话标签滚动切会话」。
 *
 * 同一处还有第二个死角：1180–1279 这一档 `isNarrowViewport` 为假（走 inline）
 * 但 `wideViewport` 也为假（`MEDIA.wide` = 1280），`null ?? false = false`，
 * `expanded` 同样恒假。所以 inline 模式下展开时必须**无条件**把
 * `navRailExpanded` 写成 `true`，不能只清 `false`。
 *
 * ## 契约
 *
 * - 判断依据是 `expanded`（最终状态），**不是** `leftSidebarOpen`。
 * - `nextNavRailExpanded === null` 表示「不要写这个开关」：浮层模式（≤1179）
 *   下展开是瞬态动作，落盘会让桌面端继承一个来自手机的展开态。
 */

export interface RailTogglePlan {
  /** 目标 `leftSidebarOpen`。 */
  readonly nextLeftSidebarOpen: boolean;
  /** 目标 `navRailExpanded`；`null` = 不写（保持原值）。 */
  readonly nextNavRailExpanded: boolean | null;
}

export function resolveRailTogglePlan(input: {
  readonly expanded: boolean;
  readonly isOverlayPresentation: boolean;
}): RailTogglePlan {
  if (input.expanded) {
    // 收起：`expanded` 里的 `&& leftSidebarOpen` 已经足够让它变假，
    // 不需要动 `navRailExpanded`（保留用户「宽屏下想常驻展开」的偏好）。
    return { nextLeftSidebarOpen: false, nextNavRailExpanded: null };
  }
  return {
    nextLeftSidebarOpen: true,
    // 浮层模式不落盘；inline 模式无条件写 true（见文件头第二个死角）。
    nextNavRailExpanded: input.isOverlayPresentation ? null : true,
  };
}
