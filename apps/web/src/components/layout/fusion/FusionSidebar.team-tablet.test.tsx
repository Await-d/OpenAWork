// @vitest-environment jsdom
/**
 * team 路由 + 小平板视口（641–1179）下的侧栏形态回归。
 *
 * ## 为什么需要这个文件
 *
 * team 页自己的侧栏已移除（会话列表由全局侧栏 `FusionSidebar` 承载），而
 * `hideGlobalSidebar` 曾把 team 路由 + 窄视口（≤1179）下的全局侧栏整个隐藏：
 * 手机档（≤640）由 ☰ 抽屉承接，**641–1179 的平板档却既没有 Rail 也没有抽屉** →
 * 现场反馈「team 小平板视图看不见会话列表」。
 *
 * 修复：不再隐藏全局侧栏，且 team 路由与 chat 视图**同口径** ——
 * 641–1179 为 Rail + Panel 常驻，≤640 走 compact 抽屉。
 *
 * 这里锁住四条：
 *
 * 1. team + 小平板（800px）→ Rail + Panel 常驻（data-compact-viewport=false）；
 * 2. team + 小平板（800px）→ 不渲染手机抽屉（常驻 Panel 由 leftSidebarOpen 控制展开）；
 * 3. team + 手机（390px）→ 仍走 compact 抽屉；
 * 4. chat + 小平板（800px）→ 与 team 同口径（一致性）。
 */
import { act, cleanup, screen } from '@testing-library/react';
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

beforeEach(() => {
  cleanup();
  prepareFusionSidebarMocks(true);
});

afterEach(() => {
  cleanup();
  resetFusionSidebarUiState(false);
});

describe('FusionSidebar · team 路由小平板', () => {
  it('team + 小平板（800px）：Rail + Panel 常驻（与 chat 同口径）', () => {
    const restore = installMatchMedia(800);

    try {
      renderFusionSidebar('/team/workspace-alpha/team-session-1');

      const aside = document.querySelector('aside.fusion-sidebar');
      expect(aside?.getAttribute('data-compact-viewport')).toBe('false');
      expect(document.querySelector('[data-fusion-sidebar-panel="true"]')).not.toBeNull();
    } finally {
      restore();
    }
  });

  it('team + 小平板（800px）：不渲染手机抽屉（Panel 常驻）', () => {
    const restore = installMatchMedia(800);

    try {
      renderFusionSidebar('/team/workspace-alpha/team-session-1');

      act(() => {
        useUIStateStore.getState().setLeftSidebarOpen(true);
      });

      expect(screen.queryByRole('dialog', { name: '会话侧栏' })).toBeNull();
    } finally {
      restore();
    }
  });

  it('team + 手机（390px）：仍走 compact 抽屉', () => {
    const restore = installMatchMedia(390);

    try {
      renderFusionSidebar('/team/workspace-alpha/team-session-1');

      const aside = document.querySelector('aside.fusion-sidebar');
      expect(aside?.getAttribute('data-compact-viewport')).toBe('true');

      act(() => {
        useUIStateStore.getState().setLeftSidebarOpen(true);
      });

      expect(screen.getByRole('dialog', { name: '会话侧栏' })).not.toBeNull();
    } finally {
      restore();
    }
  });

  it('chat + 小平板（800px）：与 team 同口径（Rail + Panel 常驻）', () => {
    const restore = installMatchMedia(800);

    try {
      renderFusionSidebar('/chat/open-session');

      const aside = document.querySelector('aside.fusion-sidebar');
      expect(aside?.getAttribute('data-compact-viewport')).toBe('false');
      expect(document.querySelector('[data-fusion-sidebar-panel="true"]')).not.toBeNull();
    } finally {
      restore();
    }
  });
});
