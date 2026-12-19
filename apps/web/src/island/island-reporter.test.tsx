import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  islandInvoke: vi.fn(() => Promise.resolve()),
  islandListen: vi.fn(() => Promise.resolve(() => undefined)),
  hasIslandBridge: vi.fn(() => true),
}));

vi.mock('react-router', () => ({
  useNavigate: () => vi.fn(),
}));

vi.mock('../stores/ui/uiState.js', () => ({
  useUIStateStore: (selector: (state: { tabs: unknown[]; activeTabId: null }) => unknown) =>
    selector({ tabs: [], activeTabId: null }),
}));

vi.mock('../utils/session/session-list-events.js', () => ({
  subscribeSessionRunState: () => () => undefined,
}));

vi.mock('./island-bridge.js', () => ({
  hasIslandBridge: mocks.hasIslandBridge,
  islandInvoke: mocks.islandInvoke,
  islandListen: mocks.islandListen,
}));

import { IslandReporter } from './island-reporter.js';

beforeEach(() => {
  mocks.islandInvoke.mockClear();
  mocks.islandListen.mockClear();
  mocks.hasIslandBridge.mockReturnValue(true);
});

describe('IslandReporter 主题上报', () => {
  it('把当前主题风格与已解析明暗模式上报给 Rust', () => {
    render(<IslandReporter themeStyle="sakura" mode="light" />);

    expect(mocks.islandInvoke).toHaveBeenCalledWith('island_report_theme', {
      style: 'sakura',
      mode: 'light',
    });
  });

  it('主题变化时重新上报', () => {
    const view = render(<IslandReporter themeStyle="carbon" mode="dark" />);
    mocks.islandInvoke.mockClear();

    view.rerender(<IslandReporter themeStyle="ocean" mode="light" />);

    expect(mocks.islandInvoke).toHaveBeenCalledWith('island_report_theme', {
      style: 'ocean',
      mode: 'light',
    });
  });

  it('非 Tauri 环境不上报', () => {
    mocks.hasIslandBridge.mockReturnValue(false);
    render(<IslandReporter themeStyle="nebula" mode="dark" />);

    expect(mocks.islandInvoke).not.toHaveBeenCalled();
  });
});
