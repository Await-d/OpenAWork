import { useEffect, useMemo, useState } from 'react';
import { useHandoffStore, useLayerStore } from '../../../../../stores/team/team-events.js';
import {
  subscribeSessionRunState,
  type SessionRunState,
} from '../../../../../utils/session/session-list-events.js';
import type {
  AgentTeamsSidebarTeam,
  AgentTeamsWorkspaceGroup,
} from '../../data/team-runtime-types.js';
import { formatSidebarTeamStatus } from '../../data/team-runtime-status.js';
import {
  collectSessionScope,
  isHandoffInSessionScope,
} from '../../data/team-runtime-session-scope.js';

type SidebarRunStateOverride = SessionRunState;
type LiveTreeRunStateOverride = Extract<SessionRunState, 'running' | 'paused'>;

const ACTIVE_HANDOFF_STATES = new Set(['pending', 'claimed', 'running']);

function applyRunStateOverridesToWorkspaceGroups(
  workspaceGroups: AgentTeamsWorkspaceGroup[],
  localRunStateOverrides: ReadonlyMap<string, SidebarRunStateOverride>,
  liveTreeRunStateOverrides: ReadonlyMap<string, LiveTreeRunStateOverride>,
): AgentTeamsWorkspaceGroup[] {
  if (localRunStateOverrides.size === 0 && liveTreeRunStateOverrides.size === 0) {
    return workspaceGroups;
  }

  return workspaceGroups.map((group) => ({
    ...group,
    sessions: group.sessions.map((session) => {
      const localOverride = localRunStateOverrides.get(session.id);
      const liveTreeOverride = liveTreeRunStateOverrides.get(session.id);
      const nextStatus = resolveDisplayedSessionStatus({
        baseStatus: session.status,
        liveTreeOverride,
        localOverride,
      });
      if (nextStatus === session.status) {
        return session;
      }

      return {
        ...session,
        status: nextStatus,
        subtitle: formatSidebarTeamStatus(nextStatus),
      };
    }),
  }));
}

function resolveDisplayedSessionStatus(input: {
  baseStatus: AgentTeamsSidebarTeam['status'];
  liveTreeOverride?: LiveTreeRunStateOverride;
  localOverride?: SidebarRunStateOverride;
}): AgentTeamsSidebarTeam['status'] {
  if (input.liveTreeOverride === 'running') {
    return 'running';
  }
  if (input.liveTreeOverride === 'paused') {
    return 'paused';
  }
  // 快照已明确「已暂停」（例如 pause-all 写了 session.paused=1，但会话的
  // state_status 仍是 running）时，本地缓存的那条 running（来自 session.state.changed
  // / notification sync，状态列不带 paused 位）不得把暂停态压回运行中——否则
  // 暂停全部之后顶部状态栏仍显示待命/运行中，恢复全部入口也不会出现。
  if (input.baseStatus === 'paused') {
    return 'paused';
  }
  if (input.localOverride === 'running') {
    return 'running';
  }
  if (input.localOverride === 'paused') {
    return 'paused';
  }
  if (
    input.localOverride === 'idle' &&
    input.baseStatus !== 'completed' &&
    input.baseStatus !== 'failed'
  ) {
    // 这里刻意**不**排除 `baseStatus === 'running'`：本端流刚结束时，服务端快照
    // 往往还停在 running（落库晚于客户端收到 done），此刻由本地 idle 给出即时
    // 反馈才是对的。区分「服务端在跑」与「服务端还没落库」不靠显示层，而靠
    // 上游的剪除（`useTeamSessionListRuntimeState` 的 effect：快照刷新时若服务端
    // 仍报 running，说明是网关侧接手继续跑，陈旧 idle 会被丢掉）。
    return 'idle';
  }
  return input.baseStatus;
}

function deriveLiveTreeRunStateOverrides(input: {
  sessions: AgentTeamsSidebarTeam[];
  nodes: ReturnType<typeof useLayerStore.getState>['nodes'];
  handoffs: ReturnType<typeof useHandoffStore.getState>['handoffs'];
}): Map<string, LiveTreeRunStateOverride> {
  const handoffEntries = Array.from(input.handoffs.values());
  const nodeEntries = Array.from(input.nodes.values());
  const overrides = new Map<string, LiveTreeRunStateOverride>();

  for (const session of input.sessions) {
    if (session.isSharedSession === true) {
      continue;
    }

    const sessionScope = collectSessionScope(session.id, nodeEntries);
    let hasPausedHandoff = false;
    let hasActiveHandoff = false;
    let hasRunningDescendantNode = false;

    for (const node of nodeEntries) {
      if (!sessionScope.has(node.sessionId)) {
        continue;
      }
      if (node.sessionId !== session.id && node.state === 'running') {
        hasRunningDescendantNode = true;
        break;
      }
    }

    for (const handoff of handoffEntries) {
      if (!isHandoffInSessionScope(handoff, sessionScope)) {
        continue;
      }

      if (
        handoff.paused === true &&
        handoff.state !== 'completed' &&
        handoff.state !== 'failed' &&
        handoff.state !== 'cancelled'
      ) {
        hasPausedHandoff = true;
      }

      if (ACTIVE_HANDOFF_STATES.has(handoff.state) && handoff.paused !== true) {
        hasActiveHandoff = true;
      }
    }

    if (hasActiveHandoff || hasRunningDescendantNode) {
      overrides.set(session.id, 'running');
    } else if (hasPausedHandoff) {
      overrides.set(session.id, 'paused');
    }
  }

  return overrides;
}

export interface TeamSessionListRuntimeState {
  effectiveWorkspaceGroups: AgentTeamsWorkspaceGroup[];
}

export function useTeamSessionListRuntimeState(
  workspaceGroups: AgentTeamsWorkspaceGroup[],
): TeamSessionListRuntimeState {
  const handoffs = useHandoffStore((state) => state.handoffs);
  const nodes = useLayerStore((state) => state.nodes);
  const [runStateOverrides, setRunStateOverrides] = useState<Map<string, SidebarRunStateOverride>>(
    () => new Map(),
  );
  const baseAllSessions = useMemo(
    () => workspaceGroups.flatMap((group) => group.sessions),
    [workspaceGroups],
  );
  const liveTreeRunStateOverrides = useMemo(
    () =>
      deriveLiveTreeRunStateOverrides({
        sessions: baseAllSessions,
        nodes,
        handoffs,
      }),
    [baseAllSessions, handoffs, nodes],
  );
  const effectiveWorkspaceGroups = useMemo(
    () =>
      applyRunStateOverridesToWorkspaceGroups(
        workspaceGroups,
        runStateOverrides,
        liveTreeRunStateOverrides,
      ),
    [liveTreeRunStateOverrides, runStateOverrides, workspaceGroups],
  );
  useEffect(() => {
    const sessionsById = new Map(
      workspaceGroups.flatMap((group) => group.sessions.map((session) => [session.id, session])),
    );
    const liveSessionIds = new Set(
      workspaceGroups.flatMap((group) => group.sessions.map((session) => session.id)),
    );
    setRunStateOverrides((previous) => {
      if (previous.size === 0) {
        return previous;
      }

      let changed = false;
      const next = new Map(previous);
      for (const [sessionId, overrideState] of next.entries()) {
        if (!liveSessionIds.has(sessionId)) {
          next.delete(sessionId);
          changed = true;
          continue;
        }

        const freshSession = sessionsById.get(sessionId);
        if (!freshSession) {
          continue;
        }

        const freshStatus = freshSession.status;
        if (
          freshStatus === overrideState ||
          freshStatus === 'completed' ||
          freshStatus === 'failed'
        ) {
          next.delete(sessionId);
          changed = true;
          continue;
        }

        // 服务端说这个会话在跑 / 已暂停，而本地记着已停：那条 idle 来自「本端自己
        // 的流结束」，但会话可能已被别的端 / 网关侧接手继续跑。保留它会把 running
        // 永久压成「已停止」（`resolveDisplayedSessionStatus` 的上游），用户只能
        // 切进该会话才看得到真实状态。方向单向：以服务端为准。
        if (overrideState === 'idle' && (freshStatus === 'running' || freshStatus === 'paused')) {
          next.delete(sessionId);
          changed = true;
          continue;
        }

        // 反方向：服务端说已停（运行线程已不存在），本地还记着 running / paused。
        // 与 chat 侧 `pruneStaleRunStateOverrides` 的第 ④ 条同口径——两侧对
        // 「存活 ↔ 已停」必须对称收口，否则同一批会话在团队页和会话页显示不一致。
        if (freshStatus === 'idle') {
          next.delete(sessionId);
          changed = true;
          continue;
        }
      }
      return changed ? next : previous;
    });
  }, [workspaceGroups]);

  useEffect(() => {
    return subscribeSessionRunState((sessionId, state) => {
      setRunStateOverrides((previous) => {
        const next = new Map(previous);
        next.set(sessionId, state);
        return next;
      });
    });
  }, []);

  return {
    effectiveWorkspaceGroups,
  };
}
