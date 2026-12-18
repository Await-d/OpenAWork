// @vitest-environment jsdom
/**
 * 手机端（紧凑视口）会话抽屉顶部的「工作台模式 + 全局导航」回归。
 *
 * ## 为什么需要这个文件
 *
 * `FusionSidebar` 在 `≤640px` 不渲染 `SidebarRailV2`，于是模式切换与整排全局导航
 * 全部不可达（现场反馈：「手机端基本上无法切换到 team 里面去」）。`FusionMobileDrawerNav`
 * 把两块补进抽屉，但 jsdom 不计算布局，既不保证 DOM 挂进了抽屉，也不保证点击真的
 * 跳到 `/team`。这里覆盖四条：
 *
 * 1. 紧凑视口下抽屉里能点到「团队」并真的换掉路由（且抽屉收起 —— 它是模态的）；
 * 2. 已在 `/chat/:id` 时点「对话」仍要发 reset 信号并把地址落回 `/chat`
 *    （与 `SidebarRailV2` 同口径，漏掉的话随后点同一个会话不触发切换）；
 * 3. 全局导航项（个人派工 / 任务池 / 技能 / 智能体 / 设置）在抽屉里可点；
 * 4. 非紧凑视口下抽屉体不挂这一块：桌面由常驻 Rail 承担，不该出现两套入口。
 */
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import {
  prepareFusionSidebarMocks,
  renderFusionSidebar,
  resetFusionSidebarUiState,
} from './FusionSidebar.test-utils.js';

function installMatchMedia(width: number): () => void {
  const originalMatchMedia = window.matchMedia;

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((query: string) => {
      const maxWidth = /max-width:\s*(\d+)px/.exec(query)?.[1];
      const matches = maxWidth ? width <= Number(maxWidth) : false;

      return {
        matches,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });

  return () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  };
}

function openMobileDrawer(): HTMLElement {
  renderFusionSidebar('/chat/open-session');
  act(() => {
    useUIStateStore.getState().setLeftSidebarOpen(true);
  });
  return screen.getByRole('dialog', { name: '会话侧栏' });
}

function renderCompactDrawer(): () => void {
  const restore = installMatchMedia(390);
  prepareFusionSidebarMocks(false);
  return restore;
}

beforeEach(() => {
  cleanup();
  prepareFusionSidebarMocks(true);
});

afterEach(() => {
  cleanup();
  resetFusionSidebarUiState(false);
});

describe('手机端抽屉顶部的工作台模式切换', () => {
  it('紧凑视口点「团队」切到 /team 并收起抽屉', () => {
    const restore = renderCompactDrawer();

    try {
      openMobileDrawer();

      fireEvent.click(screen.getByRole('button', { name: '团队' }));

      expect(screen.getByTestId('location-probe').textContent).toBe('/team');
      // 抽屉是模态的：不收起就会继续盖住刚切到的 /team。
      expect(useUIStateStore.getState().leftSidebarOpen).toBe(false);
    } finally {
      restore();
    }
  });

  it('已在会话页点「对话」：发 reset 信号并落回 /chat', () => {
    const restore = renderCompactDrawer();

    try {
      openMobileDrawer();

      fireEvent.click(screen.getByRole('button', { name: '对话' }));

      expect(screen.getByTestId('location-probe').textContent).toBe('/chat');
      expect(useUIStateStore.getState().resetToWelcomeSignal?.route).toBe('chat');
      expect(useUIStateStore.getState().leftSidebarOpen).toBe(false);
    } finally {
      restore();
    }
  });

  it('全局导航项在抽屉里可点，点了同样收起抽屉', () => {
    const restore = renderCompactDrawer();

    try {
      openMobileDrawer();

      const nav = screen.getByRole('navigation', { name: '工作台导航' });
      expect(nav).toBeTruthy();

      fireEvent.click(screen.getByRole('link', { name: '任务池' }));
      expect(screen.getByTestId('location-probe').textContent).toBe('/tasks');
      expect(useUIStateStore.getState().leftSidebarOpen).toBe(false);
    } finally {
      restore();
    }
  });

  it('非紧凑视口不挂抽屉导航（桌面由常驻 Rail 承担）', () => {
    prepareFusionSidebarMocks(false);
    renderFusionSidebar('/chat/open-session');

    // 非紧凑视口下是 inline Panel，不是抽屉；这里只断言没有重复的导航块。
    expect(screen.queryByRole('navigation', { name: '工作台导航' })).toBeNull();
  });
});
