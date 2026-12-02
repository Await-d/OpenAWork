import { useEffect, useState } from 'react';

/**
 * 订阅一个媒体查询的匹配状态。
 *
 * ## 为什么单独抽出来
 *
 * 收敛前 `apps/web` 里有 **10 处**逐字重复的「useState + matchMedia + addEventListener
 * + useEffect 清理」实现，且各自的 SSR 兜底值互不相同（`false` / `true` /
 * `'desktop'`）。重复本身不是最大的问题 —— 问题是每一份都自己写查询串，于是断点值
 * 不断发散（22 个值）。查询串一律从 `styles/breakpoints.ts` 的 `MEDIA` /
 * `POINTER_MEDIA` 取，不要在这里传裸值。
 *
 * @param query 媒体查询串，例如 `MEDIA.mobile`
 * @param defaultValue 无 `window.matchMedia` 时的兜底值。各调用点语义不同，必须显式给：
 *   侧栏 / 停靠这类「窄屏才降级」的能力兜底 `true`（宁可先按宽屏渲染再收敛），
 *   「移动端才启用」的能力兜底 `false`。
 */
export function useMediaQuery(query: string, defaultValue = false): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return defaultValue;
    }
    return window.matchMedia(query).matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }

    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    // 挂载时同步一次：初始 state 是在 render 期求值的，若两次 render 之间视口已变化，
    // 只依赖 change 事件会一直停在旧值上。
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);

  return matches;
}
