/**
 * AppSidebar 相关的布局与状态 hook（由 AppSidebar 主文件拆出）。
 */

import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { useNavigate } from 'react-router';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { preloadRouteModuleByPath } from '../../../routes/preloadable-route-modules.js';

// 网关探活收敛到进程级共享 store（原先本文件与 NavRail 各持一份逐字重复的实现，
// 两个常驻组件 ⇒ 同一网关被两套 30s interval 各探一次）。保留 re-export 以兼容
// 既有消费方的导入路径。
export { useGatewayStatus, type GatewayStatus } from '../../../hooks/gateway/use-gateway-status.js';

const WIDE_VIEWPORT_QUERY = '(min-width: 1280px)';

export function useWideViewport(): boolean {
  const [isWide, setIsWide] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
    return window.matchMedia(WIDE_VIEWPORT_QUERY).matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(WIDE_VIEWPORT_QUERY);
    const update = () => setIsWide(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  return isWide;
}

export const navItemStyle: CSSProperties = {
  position: 'relative',
  display: 'flex',
  width: '100%',
  minHeight: 34,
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
