import { useEffect, useState } from 'react';
import { MEDIA } from '../../../styles/breakpoints.js';

const COMPACT_ACTION_LABEL_QUERY = MEDIA.narrowMobile;
const STACKED_TEAM_TITLEBAR_QUERY = MEDIA.compactMobile;
/**
 * 手机档（≤640px）与 `FusionSidebar` 的 `compactViewport` 同源。
 *
 * 这一档下侧栏不再渲染 Rail，会话列表改由抽屉承载——入口必须落在标题栏里
 * （见 `TitlebarTabStrip` 的 `titlebar-tab-strip__sidebar-button`）。曾经的入口是
 * `FusionSidebar` 内一个 `position: fixed` 的悬浮按钮，它会压住聊天顶栏、并因
 * 祖先带 transform 而相对 0 宽容器定位被整体裁掉。
 *
 * 小平板（641–1179）**不**走 compact：与 chat 视图同口径，Rail + Panel 常驻
 * （见 `FusionSidebar` 的 compactViewport 判据）。
 */
const COMPACT_SIDEBAR_ENTRY_QUERY = MEDIA.compactMobile;

export interface TitlebarResponsiveState {
  readonly compactActionLabels: boolean;
  readonly stackedTeamTitlebar: boolean;
  /** 手机档：标题栏需要承载会话侧栏抽屉的开关入口。 */
  readonly compactSidebarEntry: boolean;
}

function getMediaQueryMatch(query: string): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(query).matches
    : false;
}

function useTitlebarMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => getMediaQueryMatch(query));

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }

    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);

  return matches;
}

export function useTitlebarResponsiveState(): TitlebarResponsiveState {
  return {
    compactActionLabels: useTitlebarMediaQuery(COMPACT_ACTION_LABEL_QUERY),
    stackedTeamTitlebar: useTitlebarMediaQuery(STACKED_TEAM_TITLEBAR_QUERY),
    compactSidebarEntry: useTitlebarMediaQuery(COMPACT_SIDEBAR_ENTRY_QUERY),
  };
}
