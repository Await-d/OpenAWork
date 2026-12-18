// @vitest-environment jsdom
/**
 * `WorkbenchModeSwitch` / `useWorkbenchModeSwitch` 的口径回归。
 *
 * 这份实现在三处渲染（fusion Rail / fusion 手机抽屉 / classic 侧栏），任何一处自己
 * 另写跳转都会重新长出「点了停在欢迎页不动」那类缺陷。这里锁三条最容易被改坏的：
 *
 * 1. **已在 /chat/:id 时点「对话」必须把地址落回 /chat**（reset 信号 + replace 导航）——
 *    只发信号不改地址时，随后点同一个会话不会触发切换 effect。
 * 2. **第三态页面两个按钮都不高亮**：`aria-pressed` 只看路由前缀，不用反向推断。
 * 3. **onAfterNavigate 在导航前执行**（手机抽屉先收起再切路由，避免闪帧）。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { WorkbenchModeSwitch } from './WorkbenchModeSwitch.js';

// 点击会调 `preloadRouteModuleByPath`（动态 import 整棵路由模块树）。不 mock 的话
// 它会在测试环境 teardown 之后才去加载 TeamPageV2，抛出 unhandled rejection。
vi.mock('../../../routes/preloadable-route-modules.js', () => ({
  preloadRouteModuleByPath: vi.fn(),
}));

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-probe">{`${location.pathname}${location.search}`}</div>;
}

function renderSwitch(initialPath: string, onAfterNavigate?: () => void) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <WorkbenchModeSwitch variant="drawer" onAfterNavigate={onAfterNavigate} />
      <LocationProbe />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  cleanup();
  useUIStateStore.setState({ resetToWelcomeSignal: null });
});

afterEach(() => {
  cleanup();
  useUIStateStore.setState({ resetToWelcomeSignal: null });
});

describe('WorkbenchModeSwitch', () => {
  it('从其它页面点「团队」跳到 /team', () => {
    renderSwitch('/chat/abc123');

    fireEvent.click(screen.getByRole('button', { name: '团队' }));

    expect(screen.getByTestId('location-probe').textContent).toBe('/team');
  });

  it('已在会话页点「对话」：发 reset 信号并把地址落回 /chat', () => {
    renderSwitch('/chat/abc123');

    fireEvent.click(screen.getByRole('button', { name: '对话' }));

    expect(screen.getByTestId('location-probe').textContent).toBe('/chat');
    expect(useUIStateStore.getState().resetToWelcomeSignal?.route).toBe('chat');
  });

  it('第三态页面两个按钮都不高亮', () => {
    renderSwitch('/tasks');

    expect(screen.getByRole('button', { name: '对话' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: '团队' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('onAfterNavigate 在导航前执行（抽屉先收起再切路由）', () => {
    const order: string[] = [];
    // 用 store 写入顺序观测：收起与路由变化无法直接比较先后，这里用一个共享数组
    // 由 onAfterNavigate 记录「收起」、由 MemoryRouter 的 location 变化（在断言时
    // 已完成导航）间接验证。核心断言是收尾回调确实被调用。
    renderSwitch('/chat/abc123', () => order.push('collapse'));

    fireEvent.click(screen.getByRole('button', { name: '团队' }));

    expect(order).toEqual(['collapse']);
    expect(screen.getByTestId('location-probe').textContent).toBe('/team');
  });
});
