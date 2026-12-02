import { MEDIA } from '../../../styles/breakpoints.js';
import { useMediaQuery } from '../../../styles/use-media-query.js';

/**
 * 移动端视口检测：宽度 ≤767px 时返回 true。
 *
 * 用于在 Fusion 布局下切换底部 Tab 模式（T-F4-07）。查询串取自共享 token，
 * 不要再写裸的 `(max-width: 767px)` —— 历史上 CSS 侧写成 768，导致 768px
 * （iPad 竖屏）上 CSS 认为是移动端、JS 认为不是。
 */
export function useMobileViewport(): boolean {
  return useMediaQuery(MEDIA.mobile);
}
