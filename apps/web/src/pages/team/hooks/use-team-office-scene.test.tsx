import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTeamOfficeScene } from './use-team-office-scene.js';
import type { TeamSessionViewStateControls } from './use-team-session-view-state.js';

function buildViewState(showOfficeFullscreen: boolean): {
  viewState: TeamSessionViewStateControls;
  setShowOfficeFullscreen: ReturnType<typeof vi.fn>;
} {
  const setShowOfficeFullscreen = vi.fn();
  return {
    viewState: {
      showOfficeFullscreen,
      setShowOfficeFullscreen,
    } as unknown as TeamSessionViewStateControls,
    setShowOfficeFullscreen,
  };
}

function pressEscape(): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  document.body.dispatchEvent(event);
  return event;
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  delete (window as unknown as { TeamStudio?: unknown }).TeamStudio;
  vi.restoreAllMocks();
});

describe('useTeamOfficeScene · 全屏 ESC', () => {
  it('ESC 退出全屏时 preventDefault，避免后台 office tab 实例误清空选中', () => {
    const { viewState, setShowOfficeFullscreen } = buildViewState(true);
    renderHook(() => useTeamOfficeScene({ viewState }));

    const event = pressEscape();

    expect(setShowOfficeFullscreen).toHaveBeenCalledWith(false);
    expect(event.defaultPrevented).toBe(true);
  });

  it('全屏内协作指南抽屉打开时，ESC 只关抽屉不退出全屏', () => {
    const closeTech = vi.fn();
    (window as unknown as { TeamStudio?: { closeTech: () => void } }).TeamStudio = { closeTech };
    const { viewState, setShowOfficeFullscreen } = buildViewState(true);
    const shell = document.createElement('div');
    shell.className = 'team-v2-fullscreen-shell';
    const drawer = document.createElement('aside');
    drawer.className = 'ts-tech-drawer';
    shell.appendChild(drawer);
    document.body.appendChild(shell);

    renderHook(() => useTeamOfficeScene({ viewState }));
    const event = pressEscape();

    expect(closeTech).toHaveBeenCalledTimes(1);
    expect(setShowOfficeFullscreen).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
  });

  it('未全屏时不注册 ESC 监听', () => {
    const { viewState, setShowOfficeFullscreen } = buildViewState(false);
    renderHook(() => useTeamOfficeScene({ viewState }));

    pressEscape();

    expect(setShowOfficeFullscreen).not.toHaveBeenCalled();
  });
});
