import { useMemo } from 'react';
import { useHandoffStore, useLayerStore } from '../../../../stores/team/team-events.js';
import {
  filterActiveAuditEntries,
  useRollbackVoidWindows,
} from '../../../../stores/team/rollback-tombstones.js';
import { useTeamRunState } from '../../runtime/hooks/use-team-run-state.js';
import {
  buildTeamCurrentState,
  collectTeamScopedHandoffs,
  type TeamCurrentState,
} from './team-current-state.js';

export interface UseTeamCurrentStateInput {
  sessionId: string;
  roleLayer: string | null;
  sessionStateStatus: 'idle' | 'running' | 'paused' | null | undefined;
  pendingPermissionCount: number;
  pendingQuestionCount: number;
}

/**
 * 订阅团队 store 并聚合当前步骤 / 卡点。
 *
 * 运行态（phase / 活跃层 / 等待态 / 最后活动）复用 `useTeamRunState`，本 hook 只负责
 * 把当前会话子树作用域内的 handoff 收齐后交给纯函数 `buildTeamCurrentState`。
 */
export function useTeamCurrentState(input: UseTeamCurrentStateInput): TeamCurrentState | null {
  const handoffs = useHandoffStore((state) => state.handoffs);
  const layerNodes = useLayerStore((state) => state.nodes);
  const rollbackVoidWindows = useRollbackVoidWindows();
  const runState = useTeamRunState({
    pendingPermissionCount: input.pendingPermissionCount,
    pendingQuestionCount: input.pendingQuestionCount,
    pendingSessionId: input.sessionId,
  });

  return useMemo(() => {
    const activeHandoffs = filterActiveAuditEntries(
      Array.from(handoffs.values()),
      rollbackVoidWindows,
    );
    const scopedHandoffs = collectTeamScopedHandoffs({
      handoffs: activeHandoffs,
      layerNodes,
      sessionId: input.sessionId,
    });
    // 只看当前会话作用域内的活跃 handoff：`useTeamRunState` 的 activeLayer 是
    // 全局口径，其它会话在跑时会把它带成别的层，顶部卡片的阶段定位会串台。
    const scopedActiveHandoff = scopedHandoffs
      .filter(
        (handoff) =>
          handoff.state === 'pending' || handoff.state === 'claimed' || handoff.state === 'running',
      )
      .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))[0];

    return buildTeamCurrentState({
      activeLayer: scopedActiveHandoff?.toRoleLayer ?? null,
      currentLayer: input.roleLayer,
      handoffs: scopedHandoffs,
      lastActivityAgoMs: runState.lastActivityAgoMs,
      pendingClarificationCount: input.pendingQuestionCount,
      pendingPermissionCount: input.pendingPermissionCount,
      phase: runState.phase,
      waitingAllowed: runState.waitingAllowed,
    });
  }, [
    handoffs,
    layerNodes,
    rollbackVoidWindows,
    runState.lastActivityAgoMs,
    runState.phase,
    runState.waitingAllowed,
    input.sessionId,
    input.roleLayer,
    input.pendingPermissionCount,
    input.pendingQuestionCount,
  ]);
}
