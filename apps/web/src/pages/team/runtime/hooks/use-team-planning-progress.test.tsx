// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';
import {
  dispatchTeamEvent,
  hydrateTeamPlanningProgressStore,
  useHandoffStore,
  useLayerStore,
  useTeamNotificationStore,
  useTeamPlanningProgressStore,
} from '../../../../stores/team/team-events.js';
import { useTeamRunState } from './use-team-run-state.js';
import {
  selectPlanningProgressForSession,
  useTeamPlanningProgress,
} from './use-team-planning-progress.js';

function setLayerTree(): void {
  useLayerStore.setState({
    nodes: new Map([
      [
        'root',
        {
          sessionId: 'root',
          parentSessionId: null,
          roleLayer: 'reception',
          state: 'idle',
        },
      ],
      [
        'pm1',
        {
          sessionId: 'pm1',
          parentSessionId: 'root',
          roleLayer: 'pm1',
          state: 'idle',
        },
      ],
      [
        'pm2',
        {
          sessionId: 'pm2',
          parentSessionId: 'pm1',
          roleLayer: 'pm2',
          state: 'idle',
        },
      ],
    ]),
  });
  useHandoffStore.setState({
    handoffs: new Map([
      [
        'h1',
        {
          id: 'h1',
          state: 'running',
          fromRoleLayer: 'reception',
          toRoleLayer: 'pm1',
          fromSessionId: 'root',
          toSessionId: 'pm1',
          sessionId: 'pm1',
          updatedAt: Date.now(),
        },
      ],
    ]),
  });
}

function progressPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now();
  return {
    active: true,
    handoffId: 'h1',
    fromSessionId: 'root',
    sessionId: 'pm1',
    layer: 'pm1',
    stage: 'plan',
    stageLabel: '生成方案 Plan',
    status: 'calling',
    attempt: 1,
    stageStartedAt: now - 2_000,
    attemptStartedAt: now - 2_000,
    heartbeatAt: now,
    updatedAt: now,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  useTeamPlanningProgressStore.getState().clear();
  useTeamNotificationStore.setState({ events: [], readEventKeys: new Set(), unreadCount: 0 });
  useHandoffStore.setState({ handoffs: new Map() });
  useLayerStore.setState({ nodes: new Map() });
});

describe('planning progress store 与作用域选择', () => {
  it('planning.progress 事件只进入进度 store，不污染通知未读', () => {
    dispatchTeamEvent({
      type: 'planning.progress',
      taskId: 'h1',
      sessionId: 'pm1',
      layer: 'pm1',
      timestamp: Date.now(),
      payload: progressPayload(),
    });

    const entry = useTeamPlanningProgressStore.getState().entries.get('h1');
    expect(entry).toMatchObject({
      handoffId: 'h1',
      sessionId: 'pm1',
      stageLabel: '生成方案 Plan',
      status: 'calling',
    });
    expect(useTeamNotificationStore.getState().events).toHaveLength(0);
    expect(useTeamNotificationStore.getState().unreadCount).toBe(0);

    dispatchTeamEvent({
      type: 'planning.progress',
      taskId: 'h1',
      sessionId: 'pm1',
      layer: 'pm1',
      timestamp: Date.now(),
      payload: { active: false, handoffId: 'h1' },
    });
    expect(useTeamPlanningProgressStore.getState().entries.size).toBe(0);
  });

  it('按根会话子树与 handoff 传递闭包筛选进度', () => {
    setLayerTree();
    const entry = {
      handoffId: 'h1',
      fromSessionId: 'root',
      sessionId: 'pm2',
      layer: 'pm2' as const,
      stage: 'constitution-check',
      stageLabel: '宪法检查',
      status: 'calling' as const,
      attempt: 1,
      stageStartedAt: 1,
      attemptStartedAt: 1,
      heartbeatAt: 2,
      updatedAt: 2,
    };
    const selected = selectPlanningProgressForSession({
      entries: [entry],
      sessionId: 'root',
      nodes: useLayerStore.getState().nodes,
      handoffs: useHandoffStore.getState().handoffs,
    });
    expect(selected?.handoffId).toBe('h1');
    expect(
      selectPlanningProgressForSession({
        entries: [entry],
        sessionId: 'other-root',
        nodes: useLayerStore.getState().nodes,
        handoffs: useHandoffStore.getState().handoffs,
      }),
    ).toBeNull();
  });

  it('hydration 写入快照进度，hook 返回当前会话子树进度', () => {
    setLayerTree();
    hydrateTeamPlanningProgressStore([
      {
        handoffId: 'h1',
        fromSessionId: 'root',
        sessionId: 'pm1',
        layer: 'pm1',
        stage: 'tasks',
        stageLabel: '拆解任务 Tasks',
        status: 'calling',
        attempt: 1,
        stageStartedAt: Date.now() - 3_000,
        attemptStartedAt: Date.now() - 3_000,
        heartbeatAt: Date.now(),
        updatedAt: Date.now(),
      },
    ]);
    const { result } = renderHook(() => useTeamPlanningProgress({ sessionId: 'root' }));
    expect(result.current.progress?.stageLabel).toBe('拆解任务 Tasks');
  });

  it('hydration 不会用较旧的 runtime 快照回退已收到的心跳', () => {
    const now = Date.now();
    dispatchTeamEvent({
      type: 'planning.progress',
      taskId: 'h1',
      sessionId: 'pm1',
      layer: 'pm1',
      timestamp: now,
      payload: progressPayload({ attempt: 1, heartbeatAt: now, updatedAt: now }),
    });
    hydrateTeamPlanningProgressStore([
      {
        handoffId: 'h1',
        fromSessionId: 'root',
        sessionId: 'pm1',
        layer: 'pm1',
        stage: 'plan',
        stageLabel: '生成方案 Plan',
        status: 'calling',
        attempt: 1,
        stageStartedAt: now - 60_000,
        attemptStartedAt: now - 60_000,
        heartbeatAt: now - 41_000,
        updatedAt: now - 41_000,
      },
    ]);
    const entry = useTeamPlanningProgressStore.getState().entries.get('h1');
    expect(entry?.heartbeatAt).toBe(now);
    expect(entry?.updatedAt).toBe(now);
  });

  it('规划心跳计入 useTeamRunState 的最后活动时间，避免长调用被判为停滞', () => {
    setLayerTree();
    const old = Date.now() - 10 * 60_000;
    useHandoffStore.setState({
      handoffs: new Map([
        [
          'h1',
          {
            id: 'h1',
            state: 'running',
            fromRoleLayer: 'reception',
            toRoleLayer: 'pm1',
            fromSessionId: 'root',
            toSessionId: 'pm1',
            sessionId: 'pm1',
            updatedAt: old,
          },
        ],
      ]),
    });
    useTeamPlanningProgressStore.getState().applyEvent({
      type: 'planning.progress',
      taskId: 'h1',
      sessionId: 'pm1',
      timestamp: Date.now(),
      payload: progressPayload({ heartbeatAt: Date.now() }),
    });
    const { result } = renderHook(() => useTeamRunState({ rootSessionId: 'root' }));
    expect(result.current.lastActivityAgoMs).not.toBeNull();
    expect(result.current.lastActivityAgoMs ?? Infinity).toBeLessThan(5_000);
  });
});
