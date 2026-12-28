// @vitest-environment jsdom
/**
 * use-team-workspace-state · /team 入口的工作区回退解析守卫
 */

import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TeamWorkspaceSummary } from '@openAwork/web-client';

vi.mock('../../../stores/auth/auth.js', () => ({
  useAuthStore: (selector: (s: { accessToken: string; gatewayUrl: string }) => unknown) =>
    selector({ accessToken: 'tok', gatewayUrl: 'http://localhost:3000' }),
}));

const mocks = vi.hoisted(() => ({
  listWorkspacesResult: vi.fn(),
  getWorkspaceResult: vi.fn(),
}));

vi.mock('@openAwork/web-client', () => ({
  createTeamClient: () => mocks,
}));

import { useTeamWorkspaceState } from './use-team-workspace-state.js';

function makeWorkspace(id: string, name: string): TeamWorkspaceSummary {
  return {
    id,
    name,
    description: null,
    visibility: 'open',
    defaultWorkingRoot: `/tmp/${id}`,
    defaultTeamRoster: [],
    createdByUserId: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

const WORKSPACES = [makeWorkspace('ws-1', 'Blog'), makeWorkspace('ws-2', 'Dice')];

describe('useTeamWorkspaceState', () => {
  afterEach(() => {
    cleanup();
    mocks.listWorkspacesResult.mockReset();
    mocks.getWorkspaceResult.mockReset();
  });

  it('/team 入口未带 workspaceId 时，回退加载工作区列表首项详情', async () => {
    mocks.listWorkspacesResult.mockResolvedValue({
      ok: true,
      retryable: false,
      workspaces: WORKSPACES,
    });
    mocks.getWorkspaceResult.mockResolvedValue({
      ok: true,
      retryable: false,
      workspace: WORKSPACES[0],
    });

    const { result } = renderHook(() => useTeamWorkspaceState(undefined));

    await waitFor(() => {
      expect(result.current.activeWorkspace?.id).toBe('ws-1');
    });
    expect(mocks.getWorkspaceResult).toHaveBeenCalledWith('tok', 'ws-1');
    expect(result.current.loading).toBe(false);
  });

  it('显式 workspaceId 仍优先使用 URL 指定的工作区', async () => {
    mocks.listWorkspacesResult.mockResolvedValue({
      ok: true,
      retryable: false,
      workspaces: WORKSPACES,
    });
    mocks.getWorkspaceResult.mockResolvedValue({
      ok: true,
      retryable: false,
      workspace: WORKSPACES[1],
    });

    const { result } = renderHook(() => useTeamWorkspaceState('ws-2'));

    await waitFor(() => {
      expect(result.current.activeWorkspace?.id).toBe('ws-2');
    });
    expect(mocks.getWorkspaceResult).toHaveBeenCalledWith('tok', 'ws-2');
  });

  it('工作区列表为空时保持 activeWorkspace=null 且不请求详情', async () => {
    mocks.listWorkspacesResult.mockResolvedValue({
      ok: true,
      retryable: false,
      workspaces: [],
    });

    const { result } = renderHook(() => useTeamWorkspaceState(undefined));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.activeWorkspace).toBeNull();
    expect(mocks.getWorkspaceResult).not.toHaveBeenCalled();
  });
});
