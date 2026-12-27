// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import {
  useHandoffStore,
  useLayerStore,
  type HandoffEntry,
} from '../../../../../stores/team/team-events.js';
import { publishSessionRunState } from '../../../../../utils/session/session-list-events.js';
import type { AgentTeamsWorkspaceGroup } from '../../data/team-runtime-types.js';
import { useTeamSessionListRuntimeState } from './use-team-session-list-runtime-state.js';

function createWorkspaceGroups(
  status: 'idle' | 'running' | 'paused' | 'completed' | 'failed',
  subtitle: string,
): AgentTeamsWorkspaceGroup[] {
  return [
    {
      workspaceLabel: 'workspace/demo',
      workspacePath: '/workspace/demo',
      sessions: [
        {
          id: 'session-root',
          status,
          subtitle,
          title: '根会话',
          updatedAt: '2026-06-22T12:00:00.000Z',
        },
      ],
    },
  ];
}

afterEach(() => {
  cleanup();
  useHandoffStore.setState({ handoffs: new Map<string, HandoffEntry>() });
  useLayerStore.setState({ nodes: new Map() });
});

describe('useTeamSessionListRuntimeState', () => {
  it('基础快照为 completed，但下游实时仍在运行时，列表状态提升为 running', () => {
    useLayerStore.setState({
      nodes: new Map([
        [
          'session-root',
          {
            sessionId: 'session-root',
            parentSessionId: null,
            roleLayer: 'reception',
            state: 'idle',
          },
        ],
        [
          'session-child',
          {
            sessionId: 'session-child',
            parentSessionId: 'session-root',
            roleLayer: 'executor',
            state: 'running',
          },
        ],
      ]),
    });

    const { result } = renderHook(() =>
      useTeamSessionListRuntimeState(createWorkspaceGroups('completed', '已完成')),
    );

    const session = result.current.effectiveWorkspaceGroups[0]?.sessions[0];
    expect(session?.status).toBe('running');
    expect(session?.subtitle).toBe('运行中');
  });

  it('收到本地 idle 运行态事件后，列表显示已空闲而不是已完成', async () => {
    // `workspaceGroups` 刻意取稳定引用：真实调用方传的是 useMemo 结果，剪除 effect
    // 只在**快照变化**时重跑。若这里每帧新建数组，effect 会追着本地事件跑，
    // 测到的就不是「事件路径的即时反馈」而是剪除路径了。
    const groups = createWorkspaceGroups('running', '运行中');
    const { result } = renderHook(() => useTeamSessionListRuntimeState(groups));

    publishSessionRunState('session-root', 'idle');

    await waitFor(() => {
      const session = result.current.effectiveWorkspaceGroups[0]?.sessions[0];
      expect(session?.status).toBe('idle');
      expect(session?.subtitle).toBe('已空闲');
    });
  });

  it('基础快照已报 paused 时，本地缓存的 running 不得把暂停态压回运行中', async () => {
    const { result, rerender } = renderHook(
      ({ groups }: { groups: AgentTeamsWorkspaceGroup[] }) =>
        useTeamSessionListRuntimeState(groups),
      { initialProps: { groups: createWorkspaceGroups('running', '运行中') } },
    );

    publishSessionRunState('session-root', 'running');
    await waitFor(() => {
      expect(result.current.effectiveWorkspaceGroups[0]?.sessions[0]?.status).toBe('running');
    });

    // pause-all 把 session.paused 置 1（快照 -> paused），而会话的 state_status 仍是
    // running；通知通道同步过来的本地覆盖仍记着 running。
    rerender({ groups: createWorkspaceGroups('paused', '已暂停') });

    await waitFor(() => {
      const session = result.current.effectiveWorkspaceGroups[0]?.sessions[0];
      expect(session?.status).toBe('paused');
      expect(session?.subtitle).toBe('已暂停');
    });
  });

  it('快照刷新时服务端已报 running，则陈旧的本地 idle 被剪掉（会话被网关侧接手）', async () => {
    // 缺陷现场：本端这一侧的流结束 → publish idle；网关的待发队列 auto-run 紧接着
    // 起了下一轮。本地那条 idle 若不剪掉，会把服务端的 running 永久压成「已停止」，
    // 用户只有切进该会话才看得到真实状态。
    const { result, rerender } = renderHook(
      ({ groups }: { groups: AgentTeamsWorkspaceGroup[] }) =>
        useTeamSessionListRuntimeState(groups),
      { initialProps: { groups: createWorkspaceGroups('idle', '已空闲') } },
    );

    publishSessionRunState('session-root', 'idle');
    await waitFor(() => {
      expect(result.current.effectiveWorkspaceGroups[0]?.sessions[0]?.status).toBe('idle');
    });

    // 下一次快照：服务端说 running（且不是本端在跑，没有活跃流保护）。
    rerender({ groups: createWorkspaceGroups('running', '运行中') });

    await waitFor(() => {
      const session = result.current.effectiveWorkspaceGroups[0]?.sessions[0];
      expect(session?.status).toBe('running');
      expect(session?.subtitle).toBe('运行中');
    });
  });

  it('快照刷新时服务端已报 idle，则本地的 running 覆盖被剪掉（运行线程已不存在）', async () => {
    // 与 chat 侧 `pruneStaleRunStateOverrides` 的第 ④ 条同口径：两侧对
    // 「存活 ↔ 已停」必须对称收口，否则同一批会话在团队页和会话页显示不一致。
    const { result, rerender } = renderHook(
      ({ groups }: { groups: AgentTeamsWorkspaceGroup[] }) =>
        useTeamSessionListRuntimeState(groups),
      { initialProps: { groups: createWorkspaceGroups('idle', '已空闲') } },
    );

    publishSessionRunState('session-root', 'running');
    await waitFor(() => {
      expect(result.current.effectiveWorkspaceGroups[0]?.sessions[0]?.status).toBe('running');
    });

    rerender({ groups: createWorkspaceGroups('idle', '已空闲') });

    await waitFor(() => {
      const session = result.current.effectiveWorkspaceGroups[0]?.sessions[0];
      expect(session?.status).toBe('idle');
      expect(session?.subtitle).toBe('已空闲');
    });
  });
});
