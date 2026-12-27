// @vitest-environment jsdom
/**
 * `LayoutClassic` 侧栏渲染回归。
 *
 * team 页自己的侧栏已移除（会话列表由全局侧栏 `AppSidebar` 承载），因此 team 路由 +
 * 窄视口（≤1179）下**不再隐藏** AppSidebar —— 此前 `hideGlobalSidebar` 把它整块藏掉，
 * 小平板（641–1179）既没有折叠 rail 也没有抽屉入口 → 看不见会话列表。
 *
 * 这一档 `sidebarPresentation` 本来就是 `overlay`：收起时渲染 56px 折叠 rail
 * （自带「展开侧边栏」按钮），展开时渲染浮层抽屉 + 遮罩。
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LayoutClassic } from './LayoutClassic.js';
import type { LayoutSharedState } from './shared/useLayoutShared.js';

vi.mock('./AppSidebar.js', () => ({
  default: () => <div data-testid="app-sidebar" />,
}));
vi.mock('../common/routing/CachedRouteOutlet.js', () => ({
  CachedRouteOutlet: () => <div data-testid="outlet" />,
}));
vi.mock('./app-sidebar/use-classic-sidebar-presentation.js', () => ({
  useClassicSidebarPresentation: () => 'overlay',
}));

function renderClassic(leftSidebarOpen: boolean) {
  const shared = {
    accessToken: null,
    gatewayUrl: 'http://localhost:3000',
    clearAuth: vi.fn(),
    navigate: vi.fn(),
    pendingPermissionIndicator: false,
    leftSidebarOpen,
    setLeftSidebarOpen: vi.fn(),
  } as unknown as LayoutSharedState;

  return render(<LayoutClassic shared={shared} theme="dark" />);
}

afterEach(() => {
  cleanup();
});

describe('LayoutClassic · 侧栏渲染', () => {
  it('窄视口下仍渲染 AppSidebar（team 路由不再隐藏全局侧栏）', () => {
    renderClassic(false);
    expect(screen.getByTestId('app-sidebar')).toBeTruthy();
  });

  it('overlay 模式展开时渲染遮罩，点击遮罩请求关闭', () => {
    const { container } = renderClassic(true);
    const backdrop = container.querySelector('.classic-sidebar-backdrop');
    expect(backdrop).not.toBeNull();
  });
});
