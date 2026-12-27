// @vitest-environment jsdom
/**
 * `useTitlebarResponsiveState` 的侧栏入口判据回归。
 *
 * ☰ 入口只在手机档（≤640）出现 —— 与 `FusionSidebar` 的 `compactViewport` 判据同源。
 * 小平板（641–1179）与 chat 视图同口径：Rail + Panel 常驻，不需要 ☰。
 */
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTitlebarResponsiveState } from './useTitlebarResponsiveState.js';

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

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useTitlebarResponsiveState', () => {
  it('小平板（800px）：不出现 ☰ 入口（Rail + Panel 常驻，与 chat 同口径）', () => {
    const restore = installMatchMedia(800);

    try {
      const { result } = renderHook(() => useTitlebarResponsiveState());
      expect(result.current.compactSidebarEntry).toBe(false);
    } finally {
      restore();
    }
  });

  it('手机档（390px）：☰ 入口出现', () => {
    const restore = installMatchMedia(390);

    try {
      const { result } = renderHook(() => useTitlebarResponsiveState());
      expect(result.current.compactSidebarEntry).toBe(true);
    } finally {
      restore();
    }
  });
});
