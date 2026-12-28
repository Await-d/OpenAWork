// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../stores/auth/auth.js';
import {
  useHandoffStore,
  useTeamEventsConnectionStore,
  type HandoffEntry,
} from '../../stores/team/team-events.js';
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
  useHandoffStore.setState({ handoffs: new Map() });
  useTeamEventsConnectionStore.setState({ state: 'idle' });
});

const ROOT_SESSION = {
  id: 'team-session-1',
  title: '团队会话',
  updatedAt: '2026-12-22T00:00:00.000Z',
  stateStatus: 'idle',
  workspacePath: '/repo',
  parentSessionId: null,
  metadataJson: JSON.stringify({ teamWorkspaceId: 'ws-1' }),
};

function mockRuntime(runtime: Record<string, unknown>): void {
  clientMocks.getRuntimeResult.mockResolvedValue({
    ok: true,
    runtime: { sessions: [ROOT_SESSION], ...runtime },
  });
}

function createLiveHandoff(overrides: Partial<HandoffEntry> = {}): HandoffEntry {
  return {
    id: 'handoff-1',
    state: 'running',
    fromRoleLayer: 'reception',
    toRoleLayer: 'executor',
    fromSessionId: 'team-session-1',
    toSessionId: 'team-child-1',
    updatedAt: Date.now(),
    ...overrides,
  };
}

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

  it('根会话空闲但子会话仍在运行时，侧栏按会话树聚合显示 running', async () => {
    mockRuntime({
      handoffs: [],
      runtimeTaskGroups: [],
      sessions: [
        ROOT_SESSION,
        {
          ...ROOT_SESSION,
          id: 'team-child-1',
          parentSessionId: 'team-session-1',
          stateStatus: 'running',
        },
      ],
    });

    const { result } = renderHook(() => useTeamSidebarSessions());

    await waitFor(() => {
      expect(result.current.sessions).toHaveLength(1);
    });
    expect(result.current.sessions[0]?.stateStatus).toBe('running');
    expect(result.current.workspaceGroups[0]?.sessions[0]?.stateStatus).toBe('running');
  });

  it('暂停全部写入 paused 标记时，即使 state_status 仍是 running 也显示 paused', async () => {
    mockRuntime({
      handoffs: [],
      runtimeTaskGroups: [],
      sessions: [{ ...ROOT_SESSION, stateStatus: 'running', paused: true }],
    });

    const { result } = renderHook(() => useTeamSidebarSessions());

    await waitFor(() => {
      expect(result.current.sessions).toHaveLength(1);
    });
    expect(result.current.sessions[0]?.stateStatus).toBe('paused');
  });

  it('快照里有活跃 handoff 或运行中任务时，侧栏随团队运行时状态显示 running', async () => {
    mockRuntime({
      sessions: [ROOT_SESSION],
      handoffs: [],
      runtimeTaskGroups: [
        {
          sessionIds: ['team-session-1'],
          tasks: [{ id: 'task-1', sessionId: 'team-session-1', status: 'running' }],
          updatedAt: 0,
          workspacePath: '/repo',
        },
      ],
    });

    const { result } = renderHook(() => useTeamSidebarSessions());

    await waitFor(() => {
      expect(result.current.sessions).toHaveLength(1);
    });
    expect(result.current.sessions[0]?.stateStatus).toBe('running');
  });

  it('角色子会话的 session.state.changed 会把根会话聚合状态带回 running', async () => {
    mockRuntime({
      handoffs: [],
      runtimeTaskGroups: [],
      sessions: [
        ROOT_SESSION,
        {
          ...ROOT_SESSION,
          id: 'team-child-1',
          parentSessionId: 'team-session-1',
          stateStatus: 'idle',
        },
      ],
    });

    const { result } = renderHook(() => useTeamSidebarSessions());

    await waitFor(() => {
      expect(result.current.sessions).toHaveLength(1);
    });
    expect(result.current.sessions[0]?.stateStatus).toBe('idle');

    await act(async () => {
      publishSessionRunState('team-child-1', 'running');
      await Promise.resolve();
    });

    expect(result.current.sessions[0]?.stateStatus).toBe('running');
  });

  it('team-events 连接中时，实时 handoff 状态覆盖旧快照；断开后不再采信陈旧 store', async () => {
    mockRuntime({ handoffs: [], runtimeTaskGroups: [], sessions: [ROOT_SESSION] });
    useTeamEventsConnectionStore.setState({ state: 'connected' });
    useHandoffStore.setState({
      handoffs: new Map([['handoff-1', createLiveHandoff()]]),
    });

    const { result } = renderHook(() => useTeamSidebarSessions());

    await waitFor(() => {
      expect(result.current.sessions).toHaveLength(1);
    });
    expect(result.current.sessions[0]?.stateStatus).toBe('running');

    act(() => {
      useTeamEventsConnectionStore.setState({ state: 'stopped' });
    });

    expect(result.current.sessions[0]?.stateStatus).toBe('idle');
  });
});
