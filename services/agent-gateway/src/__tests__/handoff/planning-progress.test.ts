import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PLANNING_PROGRESS_HEARTBEAT_INTERVAL_MS,
  __resetPlanningProgressForTesting,
  clearPlanningProgressForHandoff,
  createPlanningStageTracker,
  listPlanningProgressForScope,
} from '../../handoff/runner/planning-progress.js';
import {
  __clearTeamEventsBusForTesting,
  subscribeToTeamEvents,
  type TeamEventEnvelope,
} from '../../handoff/bus/team-events-bus.js';

const BASE_INPUT = {
  userId: 'user-1',
  handoffId: 'handoff-1',
  fromSessionId: 'session-reception',
  sessionId: 'session-pm1',
  layer: 'pm1' as const,
  stage: 'plan',
  stageLabel: '生成方案 Plan',
};

let events: TeamEventEnvelope[];
let unsubscribe: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-27T10:00:00.000Z'));
  events = [];
  unsubscribe = subscribeToTeamEvents((event) => {
    if (event.type === 'planning.progress') events.push(event);
  });
});

afterEach(() => {
  unsubscribe();
  __resetPlanningProgressForTesting();
  __clearTeamEventsBusForTesting();
  vi.useRealTimers();
});

describe('planning-progress tracker', () => {
  it('publishes calling -> retrying -> calling with stable stage start and heartbeat', () => {
    const tracker = createPlanningStageTracker(BASE_INPUT);
    tracker.beginAttempt();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'planning.progress',
      taskId: 'handoff-1',
      sessionId: 'session-pm1',
      layer: 'pm1',
      userId: 'user-1',
      payload: {
        active: true,
        status: 'calling',
        attempt: 1,
        stage: 'plan',
        stageLabel: '生成方案 Plan',
      },
    });
    const first = events[0]!.payload as unknown as Record<string, unknown>;
    const stageStartedAt = first['stageStartedAt'] as number;

    vi.advanceTimersByTime(5_000);
    tracker.waitRetry({ delayMs: 10_000, reason: 'Provider is overloaded' });
    const retrying = events.at(-1)!.payload as unknown as Record<string, unknown>;
    expect(retrying).toMatchObject({
      active: true,
      status: 'retrying',
      attempt: 1,
      retryDelayMs: 10_000,
      reason: 'Provider is overloaded',
    });
    expect(retrying['retryAt']).toBe(Date.now() + 10_000);
    expect(retrying['stageStartedAt']).toBe(stageStartedAt);

    // 心跳只刷新 heartbeatAt / updatedAt，不重置阶段开始、attemptStartedAt 或重试时间。
    const attemptStartedAt = retrying['attemptStartedAt'] as number;
    const retryAt = retrying['retryAt'] as number;
    vi.advanceTimersByTime(PLANNING_PROGRESS_HEARTBEAT_INTERVAL_MS);
    const heartbeat = events.at(-1)!.payload as unknown as Record<string, unknown>;
    expect(heartbeat['active']).toBe(true);
    // 心跳定时器从 beginAttempt 起每 15s 触发一次，因此在 t0+15s 推进。
    expect(heartbeat['heartbeatAt']).toBe(new Date('2026-12-27T10:00:15.000Z').getTime());
    expect(heartbeat['attemptStartedAt']).toBe(attemptStartedAt);
    expect(heartbeat['stageStartedAt']).toBe(stageStartedAt);
    expect(heartbeat['retryAt']).toBe(retryAt);

    tracker.beginAttempt();
    const secondAttempt = events.at(-1)!.payload as unknown as Record<string, unknown>;
    expect(secondAttempt).toMatchObject({
      active: true,
      status: 'calling',
      attempt: 2,
    });
    expect(secondAttempt['stageStartedAt']).toBe(stageStartedAt);
    expect(secondAttempt).not.toHaveProperty('retryAt');
    expect(secondAttempt).not.toHaveProperty('retryDelayMs');
    expect(secondAttempt).not.toHaveProperty('reason');

    tracker.complete();
    const completed = events.at(-1)!.payload as unknown as Record<string, unknown>;
    expect(completed['active']).toBe(false);
    expect(listPlanningProgressForScope({ userId: 'user-1', sessionIds: ['session-pm1'] })).toEqual(
      [],
    );
  });

  it('filters snapshots by user and either endpoint session', () => {
    const tracker = createPlanningStageTracker(BASE_INPUT);
    tracker.beginAttempt();
    expect(
      listPlanningProgressForScope({ userId: 'user-1', sessionIds: ['session-reception'] }),
    ).toHaveLength(1);
    expect(
      listPlanningProgressForScope({ userId: 'user-1', sessionIds: ['session-pm1'] }),
    ).toHaveLength(1);
    expect(
      listPlanningProgressForScope({ userId: 'user-1', sessionIds: ['other-session'] }),
    ).toEqual([]);
    expect(listPlanningProgressForScope({ userId: 'user-2', sessionIds: ['session-pm1'] })).toEqual(
      [],
    );
    tracker.fail();
  });

  it('stale tracker cannot clear a newer stage tracker for the same handoff', () => {
    const oldTracker = createPlanningStageTracker(BASE_INPUT);
    oldTracker.beginAttempt();
    const newTracker = createPlanningStageTracker({ ...BASE_INPUT, stage: 'tasks' });
    newTracker.beginAttempt();
    const latest = events.at(-1)!.payload as unknown as Record<string, unknown>;
    expect(latest['stage']).toBe('tasks');

    oldTracker.complete();
    expect(events.at(-1)!.payload).toMatchObject({ active: true, stage: 'tasks' });
    expect(listPlanningProgressForScope({ userId: 'user-1', sessionIds: ['session-pm1'] })).toEqual(
      [expect.objectContaining({ stage: 'tasks' })],
    );
    newTracker.fail();
  });

  it('clearPlanningProgressForHandoff removes active entry and publishes cleared event', () => {
    const tracker = createPlanningStageTracker(BASE_INPUT);
    tracker.beginAttempt();
    clearPlanningProgressForHandoff({ userId: 'user-1', handoffId: 'handoff-1' });
    expect(events.at(-1)!.payload).toMatchObject({ active: false, handoffId: 'handoff-1' });
    expect(listPlanningProgressForScope({ userId: 'user-1', sessionIds: ['session-pm1'] })).toEqual(
      [],
    );
    // tracker finally 再 complete 不应再次发布重复清理事件。
    const count = events.length;
    tracker.complete();
    expect(events).toHaveLength(count);
  });
});
