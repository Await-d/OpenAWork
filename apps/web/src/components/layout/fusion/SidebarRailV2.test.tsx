// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { SidebarRailV2 } from './SidebarRailV2.js';

const preloadRouteModuleByPath = vi.hoisted(() => vi.fn());

vi.mock('../../../routes/preloadable-route-modules.js', () => ({
  preloadRouteModuleByPath,
}));

function resetUiState(): void {
  useUIStateStore.setState({
    savedWorkspaces: [
      { workspacePath: '/home/await/project/OpenAWork', sshConnectionId: null },
      { workspacePath: '/home/await/project/MarketAgent', sshConnectionId: null },
    ],
    selectedWorkspacePath: '/home/await/project/OpenAWork',
  });
}

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-probe">{`${location.pathname}${location.search}`}</div>;
}

function renderRail(
  props: Partial<Parameters<typeof SidebarRailV2>[0]> = {},
  initialPath = '/chat/session-1',
) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <SidebarRailV2 accessToken={null} gatewayUrl="http://localhost:3000" {...props} />
      <LocationProbe />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  cleanup();
  preloadRouteModuleByPath.mockClear();
  resetUiState();
});

afterEach(() => {
  cleanup();
  resetUiState();
});

describe('SidebarRailV2', () => {
  it('对话和团队入口使用点击切换路由', () => {
    renderRail({}, '/settings');

    fireEvent.click(screen.getByRole('button', { name: '对话' }));
    expect(screen.getByTestId('location-probe').textContent).toBe('/chat');
    expect(preloadRouteModuleByPath).toHaveBeenCalledWith('/chat');

    fireEvent.click(screen.getByRole('button', { name: '团队' }));
    expect(screen.getByTestId('location-probe').textContent).toBe('/team');
    expect(preloadRouteModuleByPath).toHaveBeenCalledWith('/team');
  });

  it('已在会话页时点对话：发重置信号并把地址收回 /chat', () => {
    // 只发信号不改地址时，路由参数仍是旧会话 id —— 随后点**同一个会话**不会触发
    // 切换（`sessionId` 没变 → 切换 effect 不重跑），页面停在欢迎页不响应。
    renderRail({}, '/chat/session-1');

    fireEvent.click(screen.getByRole('button', { name: '对话' }));

    expect(screen.getByTestId('location-probe').textContent).toBe('/chat');
    expect(useUIStateStore.getState().resetToWelcomeSignal?.route).toBe('chat');
  });

  it('Panel 收起时点击对话或团队图标重新展开 Panel', () => {
    useUIStateStore.setState({ leftSidebarOpen: false });

    renderRail({}, '/settings');

    fireEvent.click(screen.getByRole('button', { name: '对话' }));
    expect(useUIStateStore.getState().leftSidebarOpen).toBe(true);

    useUIStateStore.setState({ leftSidebarOpen: false });

    fireEvent.click(screen.getByRole('button', { name: '团队' }));
    expect(useUIStateStore.getState().leftSidebarOpen).toBe(true);
  });

  it('Panel 收起时点击项目头像重新展开 Panel', () => {
    useUIStateStore.setState({ leftSidebarOpen: false });

    renderRail({}, '/chat/session-1');

    fireEvent.click(screen.getByRole('button', { name: '团队' }));
    expect(useUIStateStore.getState().leftSidebarOpen).toBe(true);
  });
});
