import { MEDIA } from '../../../styles/breakpoints.js';
import { useMediaQuery } from '../../../styles/use-media-query.js';

/**
 * 会话面板是否可停靠（而非浮层抽屉）。
 *
 * 门槛 `desktopMin`（1180px）与全局侧栏的常驻门槛同源 —— 两者曾经分别是 1180 与
 * 960，中间 220px 没有任何档位负责：1024 横屏下侧栏吃掉 260px，会话面板再叠
 * 520px overlay，对话区只剩 244px。
 */
export function useFusionDockedPanelViewport(): boolean {
  return useMediaQuery(MEDIA.desktop, true);
}
