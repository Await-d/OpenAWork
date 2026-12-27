/**
 * use-team-run-state · 团队会话「整体运行状态」聚合
 *
 * 背景：用户提交需求后，真正的工作发生在子会话（pm1→pm2→executor→reviewer）的
 * handoff 链路里，reception 会话本身常回到 idle，导致前端「看不出团队是在跑、卡住了、
 * 还是异常停了」。本 hook 把分散的运行信号聚合成一个明确的运行态：
 *
 *   - working    : 有活跃 handoff（pending/claimed/running），且近期有活动
 *   - failed     : 最近一次 handoff 进入 failed（需要用户关注）
 *   - completed  : 曾经跑过、当前无活跃 handoff（全部结束）
 *   - idle       : 从未开始（没有任何 handoff）
 *   - disconnected: team-events WS 断开（拿不到实时状态）
 *
 * 数据源：useHandoffStore（handoff 状态 + updatedAt）、useTeamEventsConnectionStore
 * （WS 连接态）、useTeamNotificationStore（最近事件时间，用于「最后活动」）。
 */

import { useEffect, useMemo, useState } from 'react';
import {
  useClarificationStore,
  useHandoffStore,
  useLayerStore,
  useTeamEventsConnectionStore,
  useTeamNotificationStore,
  useTeamPlanningProgressStore,
} from '../../../../stores/team/team-events.js';
import {
  filterActiveAuditEntries,
  useRollbackVoidWindows,
} from '../../../../stores/team/rollback-tombstones.js';
import { useSessionPendingInteractionSnapshot } from '../../../../utils/session/use-session-pending-interaction-snapshot.js';
import {
  collectSessionScope,
  isHandoffInSessionScope,
  isSessionInScope,
} from '../data/team-runtime-session-scope.js';
import {
  resolvePendingInteractionCountsInScope,
  resolveSessionScopeStallState,
} from '../data/team-runtime-stall-detection.js';
import { selectCurrentRoundHandoffs } from './team-run-current-round.js';

export type TeamRunPhase = 'idle' | 'working' | 'paused' | 'failed' | 'completed' | 'disconnected';

export interface TeamRunState {
  phase: TeamRunPhase;
  /** 活跃 handoff 数（pending/claimed/running，且未被暂停）。 */
  activeCount: number;
  /** 已暂停的活跃 handoff 数。 */
  pausedCount: number;
  /** 失败 handoff 数。 */
  failedCount: number;
  /** 已完成 handoff 数。 */
  completedCount: number;
  /** 已取消 handoff 数。 */
  cancelledCount: number;
  /** handoff 总数。 */
  totalCount: number;
  /** 最近一次活动距今的毫秒数（无活动为 null）。 */
  lastActivityAgoMs: number | null;
  /** 当前正在运行的层级（取最近活跃 handoff 的目标层）。 */
  activeLayer: string | null;
  /** 当前是否处于允许的等待态（如澄清/等待下游/待用户决策）。 */
  waitingAllowed: boolean;
}

const ACTIVE_STATES = new Set(['pending', 'claimed', 'running']);

const ACTIVITY_WINDOW_MS = 300_000;

export function useTeamRunState(input?: {
  pendingPermissionCount?: number;
  pendingQuestionCount?: number;
  pendingSessionId?: string | null;
  /**
   * 团队根会话 id（或任意 team 会话 id）。传入时只聚合该会话子树内的
   * handoff / 事件 / 暂停与失败计数 —— 多个团队并行时顶部横幅与胶囊只反映
   * 当前团队，不被其它团队会话的运行态带偏。不传时保持全量口径（兼容
   * 无团队上下文的紧凑胶囊 scene）。
   */
  rootSessionId?: string | null;
}): TeamRunState {
  const handoffs = useHandoffStore((s) => s.handoffs);
  const nodes = useLayerStore((s) => s.nodes);
  const clarifications = useClarificationStore((s) => s.items);
  const connectionState = useTeamEventsConnectionStore((s) => s.state);
  const events = useTeamNotificationStore((s) => s.events);
  const planningProgressEntries = useTeamPlanningProgressStore((s) => s.entries);
  const rollbackVoidWindows = useRollbackVoidWindows();
  const pendingInteractionSnapshot = useSessionPendingInteractionSnapshot();

  // 每 5s 触发一次重算，让「最后活动 N 秒前」能随时间推进刷新，
  // 不依赖新事件到达。
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((v) => v + 1), 5_000);
    return () => clearInterval(timer);
  }, []);

  return useMemo(() => {
    void tick;
    // 被回退回合的 handoff / 事件不再参与运行态聚合：否则失败横幅会停留在
    // 已经回退掉的回合上，直到下一次全量快照才消失。
    const allEntries = filterActiveAuditEntries(Array.from(handoffs.values()), rollbackVoidWindows);
    const allEvents = filterActiveAuditEntries(events, rollbackVoidWindows);
    const nodeEntries = Array.from(nodes.values());
    const rootSessionId = input?.rootSessionId?.trim() || null;
    const scope = rootSessionId ? collectSessionScope(rootSessionId, nodeEntries) : null;
    if (scope) {
      // handoff / event 引用的会话可能尚未进入 layer store（节点晚于 handoff 落库），
      // 按「与当前 scope 有交集」做传递闭包补全，避免漏统计自己子树里的下游 handoff；
      // 不能无条件把**所有** handoff 的会话都塞进 scope，否则其它团队会被一起并进来。
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const entry of allEntries) {
          const ids = [entry.fromSessionId, entry.toSessionId, entry.sessionId].filter(
            (value): value is string => typeof value === 'string' && value.length > 0,
          );
          if (!ids.some((sessionId) => scope.has(sessionId))) {
            continue;
          }
          for (const sessionId of ids) {
            if (!scope.has(sessionId)) {
              scope.add(sessionId);
              expanded = true;
            }
          }
        }
      }
    }
    const entries = scope
      ? allEntries.filter((entry) => isHandoffInSessionScope(entry, scope))
      : allEntries;
    const scopedEvents = scope
      ? allEvents.filter((event) => {
          const payload = event.payload as Record<string, unknown>;
          const candidates = [
            event.sessionId,
            payload['sessionId'],
            payload['fromSessionId'],
            payload['toSessionId'],
          ];
          return candidates.some(
            (value) => typeof value === 'string' && isSessionInScope(value, scope),
          );
        })
      : allEvents;
    const roundEntries = selectCurrentRoundHandoffs(entries);
    const totalCount = roundEntries.length;
    // 暂停的 handoff 在 DB 里仍是 running/pending（paused 是独立标志位），不能算作
    // 「正在执行」——否则用户点了暂停全部，顶部仍一直显示「运行中 / 执行中」。
    const pausedEntries = roundEntries.filter(
      (h) =>
        h.paused === true &&
        h.state !== 'completed' &&
        h.state !== 'failed' &&
        h.state !== 'cancelled',
    );
    const activeEntries = roundEntries.filter(
      (h) => ACTIVE_STATES.has(h.state) && h.paused !== true,
    );
    const failedCount = roundEntries.filter(
      (h) => h.state === 'failed' && h.reviewDispositionHandled !== true,
    ).length;
    const completedCount = roundEntries.filter((h) => h.state === 'completed').length;
    const cancelledCount = roundEntries.filter((h) => h.state === 'cancelled').length;

    // 最近活动时间：取所有 handoff updatedAt 与最近事件 timestamp 的最大值。
    const handoffLatest = entries.reduce(
      (max, h) => (h.updatedAt && h.updatedAt > max ? h.updatedAt : max),
      0,
    );
    const eventLatest = scopedEvents.reduce(
      (max, event) => (event.timestamp > max ? event.timestamp : max),
      0,
    );
    // 长任务执行期间 handoff.updatedAt 不变（只在状态切换时写），但 running 会话
    // 的服务端心跳会每 ~60s 推进 sessions.updated_at；纳入它，避免把正常执行误报成停滞。
    const nodeLatest = nodeEntries.reduce((max, node) => {
      if (scope && !scope.has(node.sessionId)) return max;
      return typeof node.updatedAt === 'number' && node.updatedAt > max ? node.updatedAt : max;
    }, 0);
    // 规划模型调用的心跳：PM1 / PM2 走非流式请求，sessions.updated_at 不会推进；
    // 把 planner progress 的 heartbeatAt 纳入活动时间，避免长调用被误判成停滞。
    const progressLatest = Array.from(planningProgressEntries.values()).reduce((max, entry) => {
      if (
        scope &&
        !scope.has(entry.sessionId) &&
        !(entry.fromSessionId.length > 0 && scope.has(entry.fromSessionId))
      ) {
        return max;
      }
      return Math.max(max, entry.heartbeatAt);
    }, 0);
    const latestActivity = Math.max(handoffLatest, eventLatest, nodeLatest, progressLatest);
    let lastActivityAgoMs = latestActivity > 0 ? Math.max(0, Date.now() - latestActivity) : null;

    // 最近活跃 handoff 的目标层（用于「正在 X 层工作」提示）。
    const activeLayer =
      activeEntries.toSorted((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]?.toRoleLayer ??
      null;
    const activeScopeStates = activeEntries.map((entry) => {
      const scopeRootSessionId =
        entry.sessionId ?? entry.toSessionId ?? entry.fromSessionId ?? null;
      const sessionScope = scope
        ? new Set(scope)
        : scopeRootSessionId
          ? collectSessionScope(scopeRootSessionId, nodeEntries)
          : new Set<string>();
      const scopePending = resolvePendingInteractionCountsInScope(
        pendingInteractionSnapshot,
        sessionScope,
      );
      const pendingSessionId = input?.pendingSessionId ?? null;
      const includeExtraPending =
        pendingSessionId !== null &&
        pendingSessionId.length > 0 &&
        sessionScope.has(pendingSessionId);
      return resolveSessionScopeStallState({
        clarifications,
        events: scopedEvents,
        handoffs: entries,
        nodes: nodeEntries,
        pendingPermissionCount:
          scopePending.pendingPermissionCount +
          (includeExtraPending ? (input?.pendingPermissionCount ?? 0) : 0),
        pendingQuestionCount:
          scopePending.pendingQuestionCount +
          (includeExtraPending ? (input?.pendingQuestionCount ?? 0) : 0),
        running: true,
        sessionScope,
        thresholdMs: ACTIVITY_WINDOW_MS,
      });
    });
    const waitingAllowed = activeScopeStates.some((state) => state.waitingAllowed);

    let phase: TeamRunPhase;
    if (connectionState === 'offline' || connectionState === 'stopped') {
      phase = 'disconnected';
    } else if (activeEntries.length > 0) {
      phase = 'working';
    } else if (pausedEntries.length > 0) {
      phase = 'paused';
    } else if (failedCount > 0 && completedCount === 0) {
      // 有失败且没有任何完成 → 整体失败态需要用户关注。
      phase = 'failed';
    } else if (totalCount > 0) {
      phase = 'completed';
    } else {
      phase = 'idle';
    }

    return {
      phase,
      activeCount: activeEntries.length,
      pausedCount: pausedEntries.length,
      failedCount,
      completedCount,
      cancelledCount,
      totalCount,
      lastActivityAgoMs,
      activeLayer,
      waitingAllowed,
    };
  }, [
    handoffs,
    nodes,
    clarifications,
    connectionState,
    events,
    planningProgressEntries,
    rollbackVoidWindows,
    pendingInteractionSnapshot,
    tick,
    input?.pendingPermissionCount,
    input?.pendingQuestionCount,
    input?.pendingSessionId,
    input?.rootSessionId,
  ]);
}
