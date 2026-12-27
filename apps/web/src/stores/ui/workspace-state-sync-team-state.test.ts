// @vitest-environment jsdom
/**
 * 团队本地现场（`teamV2.*`）变化触发工作台现场推送。
 *
 * 单独成文件：`workspace-state-sync` 在模块顶层向 window 注册事件监听，测试用
 * `vi.resetModules()` 重新加载会留下旧实例的监听；在包含多个用例的文件里派发全局
 * 事件会同时触发旧实例，导致推送次数被污染。
 */

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settingsMocks = vi.hoisted(() => ({
  getWorkspaceState: vi.fn(),
  putWorkspaceState: vi.fn(),
}));

let randomUuidCounter = 0;
vi.mock('@openAwork/web-client', () => ({
  createRandomUuid: () => `uuid-${(randomUuidCounter += 1)}`,
  createSettingsClient: () => ({
    getWorkspaceState: settingsMocks.getWorkspaceState,
    putWorkspaceState: settingsMocks.putWorkspaceState,
  }),
}));

beforeEach(() => {
  localStorage.clear();
  settingsMocks.getWorkspaceState.mockReset();
  settingsMocks.putWorkspaceState.mockReset();
  settingsMocks.putWorkspaceState.mockResolvedValue({
    updatedAt: '2026-01-01T00:00:00.000Z',
    byteSize: 0,
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
});

describe('workspace state bootstrap — 团队本地现场', () => {
  it('团队本地现场变化触发推送，且推送内容包含 teamState 与 uiState 团队标签', async () => {
    settingsMocks.getWorkspaceState.mockResolvedValue({ state: null, updatedAt: null });
    vi.resetModules();
    const sync = await import('./workspace-state-sync.js');
    const ui = await import('./uiState.js');
    const auth = await import('../auth/auth.js');
    auth.useAuthStore.setState({
      accessToken: 'token-1',
      email: 'ada@example.com',
      gatewayUrl: 'http://gateway.test',
    });

    renderHook(() => sync.useWorkspaceStateSyncBootstrap(true));
    await waitFor(() => expect(settingsMocks.putWorkspaceState).toHaveBeenCalledTimes(1));

    vi.useFakeTimers();
    act(() => {
      localStorage.setItem(
        'teamV2.sessionViewState',
        JSON.stringify({ 'team-1': { focusMode: true } }),
      );
      window.dispatchEvent(new Event('openawork:team-state-changed'));
      ui.useUIStateStore.getState().addTeamSessionTab('team-1', '团队会话一', 'workspace-alpha');
    });
    await act(async () => {
      vi.advanceTimersByTime(900);
    });

    expect(settingsMocks.putWorkspaceState).toHaveBeenCalledTimes(2);
    const payload = settingsMocks.putWorkspaceState.mock.calls[1]?.[1] as {
      uiState: Record<string, unknown>;
      teamState: Record<string, string>;
    };
    expect(payload.teamState['teamV2.sessionViewState']).toBe(
      JSON.stringify({ 'team-1': { focusMode: true } }),
    );
    expect(payload.uiState).toHaveProperty('teamTabs');
    expect(payload.uiState).toHaveProperty('activeTeamTabId');
  });
});
