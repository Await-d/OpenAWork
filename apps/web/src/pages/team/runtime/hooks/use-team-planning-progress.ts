/**
 * useTeamPlanningProgress · 读取当前会话作用域内正在执行的规划模型调用进度。
 *
 * 作用域与团队运行态一致：先把根会话子树内的 session 收集起来，再沿 handoff
 * 端点做传递闭包扩展（层级节点尚未 hydrate 时也能覆盖到 PM1 / PM2 子会话）。
 * 进度存在时启动 1s 计时器刷新「阶段耗时 / 最近心跳 / 重试倒计时」。
 */

import { useEffect, useMemo, useState } from 'react';
import {
  useHandoffStore,
  useLayerStore,
  useTeamPlanningProgressStore,
  type HandoffEntry,
  type LayerNode,
  type TeamPlanningProgressEntry,
} from '../../../../stores/team/team-events.js';
import { collectSessionScope } from '../data/team-runtime-session-scope.js';

export function selectPlanningProgressForSession(input: {
  entries: Iterable<TeamPlanningProgressEntry>;
  sessionId?: string | null;
  nodes: ReadonlyMap<string, Pick<LayerNode, 'sessionId' | 'parentSessionId'>>;
  handoffs?: ReadonlyMap<
    string,
    Pick<HandoffEntry, 'id' | 'fromSessionId' | 'toSessionId' | 'sessionId'>
  >;
}): TeamPlanningProgressEntry | null {
  const sorted = Array.from(input.entries).sort((left, right) => right.updatedAt - left.updatedAt);
  if (sorted.length === 0) return null;
  const rootSessionId = input.sessionId?.trim();
  if (!rootSessionId) return sorted[0] ?? null;

  const scope = collectSessionScope(rootSessionId, input.nodes.values());
  scope.add(rootSessionId);
  if (input.handoffs) {
    let expanded = true;
    let passes = 0;
    while (expanded && passes < 16) {
      expanded = false;
      passes += 1;
      for (const handoff of input.handoffs.values()) {
        const endpoints = [handoff.fromSessionId, handoff.toSessionId, handoff.sessionId].filter(
          (value): value is string => typeof value === 'string' && value.length > 0,
        );
        if (!endpoints.some((endpoint) => scope.has(endpoint))) continue;
        for (const endpoint of endpoints) {
          if (!scope.has(endpoint)) {
            scope.add(endpoint);
            expanded = true;
          }
        }
      }
    }
  }

  return (
    sorted.find(
      (entry) =>
        scope.has(entry.sessionId) ||
        (entry.fromSessionId.length > 0 && scope.has(entry.fromSessionId)),
    ) ?? null
  );
}

export function useTeamPlanningProgress(input: { sessionId?: string | null }): {
  progress: TeamPlanningProgressEntry | null;
  now: number;
} {
  const entries = useTeamPlanningProgressStore((state) => state.entries);
  const nodes = useLayerStore((state) => state.nodes);
  const handoffs = useHandoffStore((state) => state.handoffs);
  const [now, setNow] = useState(() => Date.now());

  const progress = useMemo(
    () =>
      selectPlanningProgressForSession({
        entries: entries.values(),
        sessionId: input.sessionId ?? null,
        nodes,
        handoffs,
      }),
    [entries, handoffs, input.sessionId, nodes],
  );
  const activeHandoffId = progress?.handoffId ?? null;

  useEffect(() => {
    if (!activeHandoffId) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activeHandoffId]);

  return { progress, now };
}
