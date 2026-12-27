import { useMemo } from 'react';
import {
  useHandoffStore,
  useLayerStore,
  useTeamNotificationStore,
  useTeamPlanningProgressStore,
} from '../../../../stores/team/team-events.js';
import {
  filterActiveAuditEntries,
  useRollbackVoidWindows,
} from '../../../../stores/team/rollback-tombstones.js';
import { collectSessionScope } from '../../runtime/data/team-runtime-session-scope.js';
import { useTeamRunState } from '../../runtime/hooks/use-team-run-state.js';
import {
  buildTeamCurrentState,
  collectTeamScopedHandoffs,
  type TeamCurrentState,
  type TeamPendingClarificationSummary,
} from './team-current-state.js';

export interface UseTeamCurrentStateInput {
  sessionId: string;
  roleLayer: string | null;
  sessionStateStatus: 'idle' | 'running' | 'paused' | null | undefined;
  pendingPermissionCount: number;
  pendingQuestionCount: number;
  /** 待回答澄清摘要（对话内联面板同源）；缺省时等待卡回落通用文案。 */
  pendingClarification?: TeamPendingClarificationSummary | null;
}

const ACTIVE_HANDOFF_STATES = new Set(['pending', 'claimed', 'running']);

/**
 * 订阅团队 store 并聚合当前步骤 / 卡点。
 *
 * 运行态（phase / 活跃层 / 最后活动）必须按当前会话子树作用域计算：
 * `useTeamRunState` 是全局口径，其它团队会话在跑 / 失败 / 等待时会把
 * phase、activeLayer 与最后活动时间带偏，顶部卡片就会在空闲会话上误报卡点。
 * 这里只复用 `useTeamRunState` 的 `waitingAllowed`（全局保守值只会漏报不会误报）。
 */
export function useTeamCurrentState(input: UseTeamCurrentStateInput): TeamCurrentState | null {
  const handoffs = useHandoffStore((state) => state.handoffs);
  const layerNodes = useLayerStore((state) => state.nodes);
  const events = useTeamNotificationStore((state) => state.events);
  const planningProgressEntries = useTeamPlanningProgressStore((state) => state.entries);
  const rollbackVoidWindows = useRollbackVoidWindows();
  const runState = useTeamRunState({
    pendingPermissionCount: input.pendingPermissionCount,
    pendingQuestionCount: input.pendingQuestionCount,
    pendingSessionId: input.sessionId,
    rootSessionId: input.sessionId,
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

    const scopeIds = collectSessionScope(input.sessionId, layerNodes.values());
    for (const handoff of scopedHandoffs) {
      for (const id of [handoff.fromSessionId, handoff.toSessionId, handoff.sessionId]) {
        if (typeof id === 'string' && id.length > 0) {
          scopeIds.add(id);
        }
      }
    }

    const scopedActive = scopedHandoffs.filter(
      (handoff) => ACTIVE_HANDOFF_STATES.has(handoff.state) && handoff.paused !== true,
    );
    const scopedPaused = scopedHandoffs.filter(
      (handoff) =>
        handoff.paused === true &&
        handoff.state !== 'completed' &&
        handoff.state !== 'failed' &&
        handoff.state !== 'cancelled',
    );
    const activeLayer =
      scopedActive.toSorted((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))[0]
        ?.toRoleLayer ?? null;
    const failedCount = scopedHandoffs.filter(
      (handoff) => handoff.state === 'failed' && handoff.reviewDispositionHandled !== true,
    ).length;
    const completedCount = scopedHandoffs.filter((handoff) => handoff.state === 'completed').length;

    let phase: string;
    if (runState.phase === 'disconnected') {
      phase = 'disconnected';
    } else if (scopedActive.length > 0) {
      phase = 'working';
    } else if (scopedPaused.length > 0) {
      // 暂停态沿用全局运行态的语义：不展示「停滞」卡点，等待用户恢复即可。
      phase = 'paused';
    } else if (failedCount > 0 && completedCount === 0) {
      phase = 'failed';
    } else if (scopedHandoffs.length > 0) {
      phase = 'completed';
    } else if (input.sessionStateStatus === 'running') {
      phase = 'working';
    } else {
      phase = 'idle';
    }

    const handoffLatest = scopedHandoffs.reduce(
      (max, handoff) => Math.max(max, handoff.updatedAt ?? 0),
      0,
    );
    const eventLatest = filterActiveAuditEntries(events, rollbackVoidWindows).reduce(
      (max, event) => {
        if (event.sessionId && !scopeIds.has(event.sessionId)) {
          return max;
        }
        return Math.max(max, event.timestamp);
      },
      0,
    );
    // 执行层单任务可能跑几十分钟，期间 handoff.updatedAt 不动；服务端会给 running
    // 会话每 ~60s 推进一次 sessions.updated_at（心跳），更新到 LayerNode.updatedAt。
    // 纳入最后活动时间，避免主对话误报「长时间没有新进展 / 可能卡住了」。
    const nodeLatest = Array.from(layerNodes.values()).reduce((max, node) => {
      if (!scopeIds.has(node.sessionId)) return max;
      return typeof node.updatedAt === 'number' && node.updatedAt > max ? node.updatedAt : max;
    }, 0);
    const progressLatest = Array.from(planningProgressEntries.values()).reduce((max, entry) => {
      if (
        !scopeIds.has(entry.sessionId) &&
        !(entry.fromSessionId.length > 0 && scopeIds.has(entry.fromSessionId))
      ) {
        return max;
      }
      return Math.max(max, entry.heartbeatAt);
    }, 0);
    const latestActivity = Math.max(handoffLatest, eventLatest, nodeLatest, progressLatest);
    const lastActivityAgoMs = latestActivity > 0 ? Math.max(0, Date.now() - latestActivity) : null;

    return buildTeamCurrentState({
      activeLayer,
      currentLayer: input.roleLayer,
      handoffs: scopedHandoffs,
      lastActivityAgoMs,
      pendingClarificationCount: input.pendingQuestionCount,
      pendingClarification: input.pendingClarification ?? null,
      pendingPermissionCount: input.pendingPermissionCount,
      phase,
      waitingAllowed: runState.waitingAllowed,
    });
  }, [
    handoffs,
    layerNodes,
    events,
    planningProgressEntries,
    rollbackVoidWindows,
    runState.phase,
    runState.waitingAllowed,
    // `useTeamRunState` 每 5s 触发一次重算并更新该值；作为依赖项让本 hook 的
    // `lastActivityAgoMs`（基于 Date.now()）随 tick 刷新，否则「停滞」态永远不会出现。
    runState.lastActivityAgoMs,
    input.sessionId,
    input.roleLayer,
    input.sessionStateStatus,
    input.pendingPermissionCount,
    input.pendingQuestionCount,
    input.pendingClarification,
  ]);
}
