import { describe, expect, it } from 'vitest';
import type { HandoffEvent } from '../../../stores/team/team-events.js';
import { shouldReloadForTeamEvents } from './team-event-reload-policy.js';

function event(input: Partial<HandoffEvent> & { type: string; timestamp?: number }): HandoffEvent {
  return {
    type: input.type,
    taskId: input.taskId ?? '',
    sessionId: input.sessionId,
    timestamp: input.timestamp ?? 100,
    payload: input.payload ?? {},
    ...(input.layer ? { layer: input.layer } : {}),
  };
}

describe('shouldReloadForTeamEvents team scope matching', () => {
  it('匹配直接涉及根会话的 handoff 事件（既有行为）', () => {
    const root = 'root-session';
    expect(
      shouldReloadForTeamEvents({
        events: [
          event({
            type: 'handoff.completed',
            sessionId: 'pm1-session',
            taskId: 'handoff-root-pm1',
            timestamp: 200,
            payload: { fromSessionId: root, toSessionId: 'pm1-session' },
          }),
        ],
        sessionId: root,
        lastSeenTimestamp: 100,
      }),
    ).toBe(true);
  });

  it('子会话 substate 变化会触发查看根会话时 reload（否则子会话产物停在旧快照）', () => {
    const root = 'root-session';
    const pm1 = 'pm1-session';
    const events = [
      event({
        type: 'session.substate.changed',
        sessionId: pm1,
        taskId: pm1,
        timestamp: 200,
        payload: { substate: 'plan_ready' },
      }),
    ];
    expect(
      shouldReloadForTeamEvents({
        events,
        sessionId: root,
        lastSeenTimestamp: 100,
      }),
    ).toBe(false);
    expect(
      shouldReloadForTeamEvents({
        events,
        sessionId: root,
        lastSeenTimestamp: 100,
        relatedSessionIds: [pm1],
      }),
    ).toBe(true);
  });

  it('深层 pm2→executor handoff 事件在子树内时触发根会话 reload', () => {
    const root = 'root-session';
    const pm2 = 'pm2-session';
    const executor = 'executor-session';
    const events = [
      event({
        type: 'handoff.started',
        sessionId: executor,
        taskId: 'handoff-pm2-executor',
        timestamp: 200,
        payload: { fromSessionId: pm2, toSessionId: executor },
      }),
    ];
    expect(
      shouldReloadForTeamEvents({
        events,
        sessionId: root,
        lastSeenTimestamp: 100,
        relatedSessionIds: [pm2, executor],
      }),
    ).toBe(true);
  });

  it('无关团队会话 / 旧水位事件不触发 reload', () => {
    const events = [
      event({
        type: 'handoff.started',
        sessionId: 'other-session',
        taskId: 'handoff-other',
        timestamp: 50,
        payload: { fromSessionId: 'other-root', toSessionId: 'other-session' },
      }),
      event({
        type: 'handoff.started',
        sessionId: 'other-session-2',
        taskId: 'handoff-other-2',
        timestamp: 300,
        payload: { fromSessionId: 'other-root-2', toSessionId: 'other-session-2' },
      }),
    ];
    expect(
      shouldReloadForTeamEvents({
        events,
        sessionId: 'root-session',
        lastSeenTimestamp: 100,
        relatedSessionIds: ['pm2-session', 'executor-session'],
      }),
    ).toBe(false);
    expect(
      shouldReloadForTeamEvents({
        events: [events[0]!],
        sessionId: 'root-session',
        lastSeenTimestamp: 100,
      }),
    ).toBe(false);
  });
});
