// @vitest-environment jsdom
/**
 * `LayoutFusion` 的侧栏渲染条件回归。
 *
 * ## 为什么需要这个文件
 *
 * team 路由 + 窄视口（≤1179）下 team 页自己的侧栏已经移除（会话列表由全局侧栏承载），
 * 且 team 路由与 chat 视图**同口径**：641–1179 为 Rail + Panel 常驻，≤640 走 compact 抽屉。
 * 此前 `hideGlobalSidebar` 把整个 FusionSidebar 隐藏，结果 641–1179 的 team 页既没有
 * Rail 也没有 ☰ 抽屉 → **小平板完全看不见会话列表**（≤640 的手机档由 ☰ 抽屉承接，
 * 只有这一档缺）。
 *
 * 现在 `LayoutFusion` 始终渲染 `FusionSidebar`，由它自己的 compact 判据决定
 * 「Rail + Panel」还是「width:0 抽屉壳」。这里锁住三条：
 *
 * 1. team + 紧凑视口（≤640）→ 渲染 FusionSidebar（抽屉可开）；
 * 2. team + 非紧凑窄视口（641–1179）→ 同样渲染 FusionSidebar（Rail + Panel 常驻，
 *    此前这里被隐藏 → 看不见会话列表）；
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
  useFusionLayout: () => ({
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

function renderFusion(isTeamRoute: boolean) {
  const shared = { isTeamRoute } as unknown as LayoutSharedState;
  return render(<LayoutFusion shared={shared} theme="dark" />);
}

afterEach(() => {
  cleanup();
});

describe('LayoutFusion · 侧栏渲染条件', () => {
  it('team + 紧凑视口（≤640）：渲染 FusionSidebar（抽屉可开）', () => {
    const restore = installMatchMedia(390);

    try {
      renderFusion(true);
      expect(screen.getByTestId('fusion-sidebar')).toBeTruthy();
    } finally {
      restore();
    }
  });

  it('team + 非紧凑窄视口（641–1179）：同样渲染 FusionSidebar（Rail + Panel 常驻）', () => {
    const restore = installMatchMedia(800);

    try {
      renderFusion(true);
      expect(screen.getByTestId('fusion-sidebar')).toBeTruthy();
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
