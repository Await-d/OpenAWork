// @vitest-environment jsdom
/**
 * `LayoutFusion` 的侧栏渲染条件回归。
 *
 * ## 为什么需要这个文件
 *
 * `hideGlobalSidebar`（team 路由 + 窄视口）会把整个 `FusionSidebar` 隐藏 —— 但**紧凑
 * 视口（≤640）下 FusionSidebar 本身是 width:0 且只渲染抽屉**，隐藏它只会让标题栏那个
 * ☰ 变成死按钮：`leftSidebarOpen` 翻转了，却没有任何组件消费它。现场反馈就是
 * 「融合模式下（team 页）打不开抽屉切换」——点 ☰ 没反应，也就切不回 chat。
 *
 * 这里锁住三条：
 *
 * 1. team + 紧凑视口 → 仍然渲染 FusionSidebar（抽屉可开）；
 * 2. team + 非紧凑窄视口（641–1179）→ 仍然隐藏（那里 Rail 会真的占 64px）；
 * 3. 非 team（chat）→ 照常渲染。
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LayoutFusion } from './LayoutFusion.js';
import type { LayoutSharedState } from '../shared/useLayoutShared.js';

vi.mock('./FusionSidebar.js', () => ({
  FusionSidebar: () => <div data-testid="fusion-sidebar" />,
}));
vi.mock('./TitlebarTabStrip.js', () => ({
  TitlebarTabStrip: () => <div data-testid="titlebar" />,
}));
vi.mock('./useFusionLayout.js', () => ({
  useFusionLayout: ({ shared }: { shared: { hideGlobalSidebar: boolean } }) => ({
    hideGlobalSidebar: shared.hideGlobalSidebar,
    layoutModeKey: 'fusion',
    sidebarProps: {},
    titlebarProps: {},
  }),
}));
vi.mock('../../common/routing/CachedRouteOutlet.js', () => ({
  CachedRouteOutlet: () => <div data-testid="outlet" />,
}));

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

function renderFusion(hideGlobalSidebar: boolean) {
  const shared = { hideGlobalSidebar } as unknown as LayoutSharedState;
  return render(<LayoutFusion shared={shared} theme="dark" />);
}

afterEach(() => {
  cleanup();
});

describe('LayoutFusion · 侧栏渲染条件', () => {
  it('team + 紧凑视口（≤640）：即使 hideGlobalSidebar 也渲染 FusionSidebar（抽屉可开）', () => {
    const restore = installMatchMedia(390);

    try {
      renderFusion(true);
      expect(screen.getByTestId('fusion-sidebar')).toBeTruthy();
    } finally {
      restore();
    }
  });

  it('team + 非紧凑窄视口（641–1179）：仍然隐藏（Rail 会真占 64px）', () => {
    const restore = installMatchMedia(800);

    try {
      renderFusion(true);
      expect(screen.queryByTestId('fusion-sidebar')).toBeNull();
    } finally {
      restore();
    }
  });

  it('非 team 路由：照常渲染', () => {
    const restore = installMatchMedia(390);

    try {
      renderFusion(false);
      expect(screen.getByTestId('fusion-sidebar')).toBeTruthy();
    } finally {
      restore();
    }
  });
});
