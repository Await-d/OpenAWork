/**
 * AppSidebar 相关的布局与状态 hook（由 AppSidebar 主文件拆出）。
 */

import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { useNavigate } from 'react-router';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { MEDIA } from '../../../styles/breakpoints.js';
import { useMediaQuery } from '../../../styles/use-media-query.js';
import { preloadRouteModuleByPath } from '../../../routes/preloadable-route-modules.js';

// 网关探活收敛到进程级共享 store（原先本文件与 NavRail 各持一份逐字重复的实现，
// 两个常驻组件 ⇒ 同一网关被两套 30s interval 各探一次）。保留 re-export 以兼容
// 既有消费方的导入路径。
export { useGatewayStatus, type GatewayStatus } from '../../../hooks/gateway/use-gateway-status.js';

export function useWideViewport(): boolean {
  return useMediaQuery(MEDIA.wide, true);
}

export const navItemStyle: CSSProperties = {
  position: 'relative',
  display: 'flex',
  width: '100%',
  // 由 CSS 变量驱动：粗指针（触屏）下 `.layout-app-sidebar` 把它抬到 44px。
  // 直接写死 34 的话，内联样式会压过任何媒体查询——这正是「26 处命中区 < 44px」
  // 里最核心的那一处（导航项占 5 个）。
  minHeight: 'var(--nav-item-min-height, 34px)',
  alignItems: 'center',
  gap: 10,
  borderRadius: 9,
  textDecoration: 'none',
  background: 'transparent',
  color: 'var(--fg-muted)',
  fontWeight: 500,
  overflow: 'visible',
};

/**
 * 侧栏导航：集中管理路由跳转与预加载，避免主组件堆叠重复回调。
 */
export function useAppSidebarNavigation() {
  const navigate = useNavigate();
  const triggerTeamNewWorkspace = useUIStateStore((s) => s.triggerTeamNewWorkspace);

  const preloadRoute = useCallback((path: string) => {
    void preloadRouteModuleByPath(path);
  }, []);

  const preloadChatRoute = useCallback((sessionIdToPreload: string) => {
    void preloadRouteModuleByPath(`/chat/${sessionIdToPreload}`);
  }, []);

  const openChatSession = useCallback(
    (sessionIdToOpen: string) => {
      preloadChatRoute(sessionIdToOpen);
      void navigate(`/chat/${sessionIdToOpen}`);
    },
    [navigate, preloadChatRoute],
  );

  const handleNewTeamWorkspace = useCallback(() => {
    preloadRoute('/team');
    triggerTeamNewWorkspace();
    void navigate('/team?action=newWorkspace');
  }, [navigate, preloadRoute, triggerTeamNewWorkspace]);

  return {
    navigate,
    preloadRoute,
    preloadChatRoute,
    openChatSession,
    handleNewTeamWorkspace,
  };
}
