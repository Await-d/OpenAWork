/**
 * 经典布局（`workbenchLayoutMode === 'classic'`）侧栏的呈现模式。
 *
 * ## 为什么需要这个 hook
 *
 * `LayoutClassic` 此前完全没有响应式判据：`AppSidebar` 的根 `<nav>` 是
 * `flexShrink: 0` + 内联 `width: 260 | 56` 的**静态 flex 项**，因此
 * 「展开侧栏」在窄视口下会真实挤压内容区 —— 375px 屏幕上 260px 占 69%，
 * 对话区只剩 115px，而 `LayoutClassic` 根的 `overflow: hidden` 让页面
 * **不产生横向滚动条**，内容是被压扁而不是可滚动。
 *
 * `shared/useLayoutShared.ts` 里「1180 以下侧栏一律浮层」的注释描述的是
 * **意图**，实现从未落地。本 hook 把该意图收敛成唯一判据。
 *
 * ## 两态的语义边界
 *
 * - `inline`  —— 静态 flex 项，占位挤压。**桌面唯一形态**，与改动前逐字一致。
 * - `overlay` —— 浮层抽屉，脱离文档流 + 遮罩。平板与手机。
 *
 * ## 断点来源
 *
 * 复用 `MEDIA.belowDesktop`（≤1179），与 `useLayoutShared.isNarrowViewport`
 * **同源**。不要另起一套 1280 / 1920 —— 历史上 `AppSidebar` 用 1280、
 * `NavRail` 用 1920、`isNarrowViewport` 用 1179，三者分裂正是
 * 「1024 横屏出现死区」的成因（见 `styles/breakpoints.ts` 文件头）。
 */

import { MEDIA } from '../../../styles/breakpoints.js';
import { useMediaQuery } from '../../../styles/use-media-query.js';

export type ClassicSidebarPresentation = 'inline' | 'overlay';

export function useClassicSidebarPresentation(): ClassicSidebarPresentation {
  // 兜底 `false`（即 inline）：与 `useLayoutShared.isNarrowViewport` 保持同一
  // 默认方向。浏览器里 `matchMedia` 一定可用，首帧就能拿到真实值；兜底值只在
  // SSR / 无 `matchMedia` 的环境生效，那里也不存在「375px 被挤压」的现场。
  const isNarrowViewport = useMediaQuery(MEDIA.belowDesktop);
  return isNarrowViewport ? 'overlay' : 'inline';
}
