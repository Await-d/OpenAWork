import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as SessionReviewEventsBusModule from '../../session/session-review-events-bus.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

const OWNER_ID = 'u-review-bus-owner';
const RECIPIENT_ID = 'u-review-bus-recipient';
const SESSION_ID = 'sess-review-bus';

let dbModule: typeof DbModule;
let bus: typeof SessionReviewEventsBusModule;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  bus = await import('../../session/session-review-events-bus.js');
});

beforeEach(() => {
  bus.__clearSessionReviewEventsBusForTesting();
  dbModule.sqliteRun('DELETE FROM session_shares', []);
  dbModule.sqliteRun('DELETE FROM team_members', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OWNER_ID,
    'owner@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    RECIPIENT_ID,
    'recipient@example.com',
  ]);
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'shared', '{}', 'idle')`,
    [SESSION_ID, OWNER_ID],
  );
  dbModule.sqliteRun(
    `INSERT INTO team_members (id, user_id, name, email, role, avatar_url, status)
     VALUES ('tm-bus', ?, 'recipient', 'recipient@example.com', 'member', NULL, 'idle')`,
    [OWNER_ID],
  );
  dbModule.sqliteRun(
    `INSERT INTO session_shares (id, user_id, session_id, member_id, permission)
     VALUES ('share-bus', ?, ?, 'tm-bus', 'operate')`,
    [OWNER_ID, SESSION_ID],
  );
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('session-review-events-bus', () => {
  it('扇出到 owner 与共享接收者，事件只带 sessionId + reason', () => {
    const events: Array<{ reason: string; sessionId: string; userId: string }> = [];
    const unsubscribe = bus.subscribeToSessionReviewEvents((event) => {
      events.push({ reason: event.reason, sessionId: event.sessionId, userId: event.userId });
    });

    bus.publishSessionReviewChanged({
      ownerUserId: OWNER_ID,
      reason: 'block_reverted',
      sessionId: SESSION_ID,
    });

    expect(events).toHaveLength(2);
    expect(events).toEqual(
      expect.arrayContaining([
        { reason: 'block_reverted', sessionId: SESSION_ID, userId: OWNER_ID },
        { reason: 'block_reverted', sessionId: SESSION_ID, userId: RECIPIENT_ID },
      ]),
    );
    unsubscribe();
  });

  it('退订后不再收到事件；单个订阅者抛错不影响其他订阅者', () => {
    const received: string[] = [];
    const stopBad = bus.subscribeToSessionReviewEvents(() => {
      throw new Error('boom');
    });
    const stopGood = bus.subscribeToSessionReviewEvents((event) => {
      received.push(event.userId);
    });

    bus.publishSessionReviewChanged({
      ownerUserId: OWNER_ID,
      reason: 'review_decided',
      sessionId: SESSION_ID,
    });
    expect(received).toHaveLength(2);
    expect(bus.getSessionReviewEventsBusStats().listenerErrorCount).toBe(2);

    stopBad();
    stopGood();
    received.length = 0;
    bus.publishSessionReviewChanged({
      ownerUserId: OWNER_ID,
      reason: 'review_decided',
      sessionId: SESSION_ID,
    });
    expect(received).toHaveLength(0);
  });
});
