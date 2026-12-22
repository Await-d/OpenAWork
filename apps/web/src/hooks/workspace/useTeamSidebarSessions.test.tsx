// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../stores/auth/auth.js';
import { publishSessionRunState } from '../../utils/session/session-list-events.js';
import { useTeamSidebarSessions } from './useTeamSidebarSessions.js';

const clientMocks = vi.hoisted(() => ({
  getRuntimeResult: vi.fn(),
  listWorkspacesResult: vi.fn(),
}));

vi.mock('@openAwork/web-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/web-client')>();
  return {
    ...actual,
    createTeamClient: () => clientMocks,
  };
});

beforeEach(() => {
  useAuthStore.setState({ accessToken: 'token-1', gatewayUrl: 'http://localhost:3000' });
  clientMocks.getRuntimeResult.mockResolvedValue({
    ok: true,
    runtime: {
      sessions: [
        {
          id: 'team-session-1',
          title: '团队会话',
          updatedAt: '2026-12-22T00:00:00.000Z',
          stateStatus: 'running',
          workspacePath: '/repo',
          parentSessionId: null,
          metadataJson: JSON.stringify({ teamWorkspaceId: 'ws-1' }),
        },
      ],
    },
  });
  clientMocks.listWorkspacesResult.mockResolvedValue({
    ok: true,
    workspaces: [{ id: 'ws-1', name: 'Blog' }],
  });
});

afterEach(() => {
  cleanup();
  clientMocks.getRuntimeResult.mockReset();
  clientMocks.listWorkspacesResult.mockReset();
});

describe('useTeamSidebarSessions', () => {
  it('收到 session.state.changed（idle）时立即把团队会话状态从 running 收回', async () => {
    const { result } = renderHook(() => useTeamSidebarSessions());

    await waitFor(() => {
      expect(result.current.sessions).toHaveLength(1);
    });
    expect(result.current.sessions[0]?.stateStatus).toBe('running');

    await act(async () => {
      publishSessionRunState('team-session-1', 'idle');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.sessions[0]?.stateStatus).toBe('idle');
    expect(result.current.workspaceGroups[0]?.sessions[0]?.stateStatus).toBe('idle');
    expect(result.current.runtime?.sessions[0]?.stateStatus).toBe('idle');
  });
});
