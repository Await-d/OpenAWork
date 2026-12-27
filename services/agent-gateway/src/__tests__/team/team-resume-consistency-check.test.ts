import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type * as DbModule from '../../infra/db.js';
import type * as ConsistencyModule from '../../team/team-resume-consistency-check.js';
import type * as StreamCancellationModule from '../../routes/stream-cancellation.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let db: typeof DbModule;
let consistency: typeof ConsistencyModule;
let cancellation: typeof StreamCancellationModule;

const USER_ID = 'u-resume-consistency';
const ROOT_SESSION_ID = 's-consistency-root';
const PM2_SESSION_ID = 's-consistency-pm2';
const EXEC_NEW_SESSION_ID = 's-consistency-exec-new';
const EXEC_OLD_SESSION_ID = 's-consistency-exec-old';

function insertSession(input: {
  id: string;
  roleLayer: string;
  stateStatus?: string;
  teamParentSessionId?: string | null;
}): void {
  db.sqliteRun(
    `INSERT INTO sessions
       (id, user_id, title, metadata_json, role_layer, team_parent_session_id, state_status, last_heartbeat)
     VALUES (?, ?, ?, '{}', ?, ?, ?, datetime('now'))`,
    [
      input.id,
      USER_ID,
      input.id,
      input.roleLayer,
      input.teamParentSessionId ?? null,
      input.stateStatus ?? 'idle',
    ],
  );
}

function insertRunningHandoff(input: {
  createdAt: string;
  fromSessionId: string;
  id: string;
  startedAt: string | null;
  toSessionId: string;
}): void {
  db.sqliteRun(
    `INSERT INTO handoff_records
       (id, user_id, from_session_id, from_role_layer, to_role_layer, to_session_id,
        payload_json, state, started_at, claimed_at, created_at, updated_at)
     VALUES (?, ?, ?, 'pm2', 'executor', ?, '{}', 'running', ?, NULL, ?, ?)`,
    [
      input.id,
      USER_ID,
      input.fromSessionId,
      input.toSessionId,
      input.startedAt,
      input.createdAt,
      input.createdAt,
    ],
  );
}

beforeAll(async () => {
  db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  consistency = await import('../../team/team-resume-consistency-check.js');
  cancellation = await import('../../routes/stream-cancellation.js');
});

beforeEach(() => {
  db.sqliteRun('DELETE FROM handoff_records', []);
  db.sqliteRun('DELETE FROM session_inbound_messages', []);
  db.sqliteRun('DELETE FROM sessions', []);
  db.sqliteRun('DELETE FROM users', []);
  db.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'resume-consistency@example.test',
  ]);
  insertSession({ id: ROOT_SESSION_ID, roleLayer: 'reception' });
  insertSession({ id: PM2_SESSION_ID, roleLayer: 'pm2', teamParentSessionId: ROOT_SESSION_ID });
  insertSession({
    id: EXEC_NEW_SESSION_ID,
    roleLayer: 'executor',
    teamParentSessionId: ROOT_SESSION_ID,
  });
  insertSession({
    id: EXEC_OLD_SESSION_ID,
    roleLayer: 'executor',
    teamParentSessionId: ROOT_SESSION_ID,
  });
});

afterAll(async () => {
  await db.closeDb();
});

describe('team-resume-consistency-check', () => {
  it('重复 running handoff 按 started_at 保留最新者，不依赖 UUID 字典序', () => {
    const newerId = '00000000-0000-4000-8000-000000000001';
    const olderId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    // 新记录先插入（rowid 更小）且 id 字典序更小；旧实现按 id 降序会错误保留旧记录。
    insertRunningHandoff({
      createdAt: '2026-01-02 00:00:00',
      fromSessionId: PM2_SESSION_ID,
      id: newerId,
      startedAt: '2026-01-02 00:00:00',
      toSessionId: EXEC_NEW_SESSION_ID,
    });
    insertRunningHandoff({
      createdAt: '2026-01-01 00:00:00',
      fromSessionId: PM2_SESSION_ID,
      id: olderId,
      startedAt: '2026-01-01 00:00:00',
      toSessionId: EXEC_OLD_SESSION_ID,
    });

    const oldInFlight = cancellation.reserveInFlightStreamRequest({
      clientRequestId: 'old-stream',
      sessionId: EXEC_OLD_SESSION_ID,
      userId: USER_ID,
    });
    const newInFlight = cancellation.reserveInFlightStreamRequest({
      clientRequestId: 'new-stream',
      sessionId: EXEC_NEW_SESSION_ID,
      userId: USER_ID,
    });
    try {
      const report = consistency.preResumeConsistencyCheck({
        rootSessionId: ROOT_SESSION_ID,
        userId: USER_ID,
      });

      expect(report.duplicateHandoffCount).toBe(1);
      expect(report.fixes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'duplicate_handoff_cancelled', handoffId: olderId }),
        ]),
      );
      const rows = db.sqliteAll<{ id: string; state: string }>(
        'SELECT id, state FROM handoff_records ORDER BY id',
      );
      expect(rows.find((row) => row.id === newerId)?.state).toBe('running');
      expect(rows.find((row) => row.id === olderId)?.state).toBe('cancelled');
      expect(oldInFlight.abortController.signal.aborted).toBe(true);
      expect(newInFlight.abortController.signal.aborted).toBe(false);

      const cancelSignals = db.sqliteAll<{ to_session_id: string; message_type: string }>(
        `SELECT to_session_id, message_type
           FROM session_inbound_messages
          WHERE message_type = 'cancel_signal'`,
      );
      expect(cancelSignals).toEqual([
        expect.objectContaining({
          to_session_id: EXEC_OLD_SESSION_ID,
          message_type: 'cancel_signal',
        }),
      ]);
    } finally {
      cancellation.clearInFlightStreamRequest({
        clientRequestId: 'old-stream',
        execution: oldInFlight.execution,
        sessionId: EXEC_OLD_SESSION_ID,
      });
      cancellation.clearInFlightStreamRequest({
        clientRequestId: 'new-stream',
        execution: newInFlight.execution,
        sessionId: EXEC_NEW_SESSION_ID,
      });
    }
  });

  it('取消重复 handoff 时若目标会话没有在途流，不注入无 TTL 的 cancel_signal', () => {
    const newerId = '00000000-0000-4000-8000-000000000011';
    const olderId = 'ffffffff-ffff-4fff-8fff-fffffffffff1';
    insertRunningHandoff({
      createdAt: '2026-01-02 00:00:00',
      fromSessionId: PM2_SESSION_ID,
      id: newerId,
      startedAt: '2026-01-02 00:00:00',
      toSessionId: EXEC_NEW_SESSION_ID,
    });
    insertRunningHandoff({
      createdAt: '2026-01-01 00:00:00',
      fromSessionId: PM2_SESSION_ID,
      id: olderId,
      startedAt: '2026-01-01 00:00:00',
      toSessionId: EXEC_OLD_SESSION_ID,
    });

    const report = consistency.preResumeConsistencyCheck({
      rootSessionId: ROOT_SESSION_ID,
      userId: USER_ID,
    });

    expect(report.duplicateHandoffCount).toBe(1);
    // 空闲会话不会被消费的控制信号：留下它会让该层之后的新一轮对话在首个 round
    // 边界就被取消（team 页面表现为完全看不到流式输出）。
    const cancelSignals = db.sqliteAll<{ to_session_id: string }>(
      `SELECT to_session_id FROM session_inbound_messages WHERE message_type = 'cancel_signal'`,
    );
    expect(cancelSignals).toEqual([]);
  });

  it('started_at 缺失时按 created_at 保留最新者', () => {
    const newerId = '00000000-0000-4000-8000-000000000002';
    const olderId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    insertRunningHandoff({
      createdAt: '2026-01-02 00:00:00',
      fromSessionId: PM2_SESSION_ID,
      id: newerId,
      startedAt: null,
      toSessionId: EXEC_NEW_SESSION_ID,
    });
    insertRunningHandoff({
      createdAt: '2026-01-01 00:00:00',
      fromSessionId: PM2_SESSION_ID,
      id: olderId,
      startedAt: null,
      toSessionId: EXEC_OLD_SESSION_ID,
    });

    const report = consistency.preResumeConsistencyCheck({
      rootSessionId: ROOT_SESSION_ID,
      userId: USER_ID,
    });

    expect(report.duplicateHandoffCount).toBe(1);
    const rows = db.sqliteAll<{ id: string; state: string }>(
      'SELECT id, state FROM handoff_records ORDER BY id',
    );
    expect(rows.find((row) => row.id === newerId)?.state).toBe('running');
    expect(rows.find((row) => row.id === olderId)?.state).toBe('cancelled');
  });

  it('running team 会话有在途流时不被重置，无在途流时仍重置为 idle', () => {
    const liveSessionId = 's-consistency-in-flight';
    insertSession({
      id: liveSessionId,
      roleLayer: 'executor',
      stateStatus: 'running',
      teamParentSessionId: ROOT_SESSION_ID,
    });
    const reservation = cancellation.reserveInFlightStreamRequest({
      clientRequestId: 'live-stream',
      sessionId: liveSessionId,
      userId: USER_ID,
    });
    try {
      const kept = consistency.preResumeConsistencyCheck({
        rootSessionId: ROOT_SESSION_ID,
        userId: USER_ID,
      });
      expect(kept.stuckRunningCount).toBe(0);
      expect(kept.fixes.some((fix) => fix.sessionId === liveSessionId)).toBe(false);
      expect(
        db.sqliteGet<{ state_status: string }>('SELECT state_status FROM sessions WHERE id = ?', [
          liveSessionId,
        ])?.state_status,
      ).toBe('running');
    } finally {
      cancellation.clearInFlightStreamRequest({
        clientRequestId: 'live-stream',
        execution: reservation.execution,
        sessionId: liveSessionId,
      });
    }

    const reset = consistency.preResumeConsistencyCheck({
      rootSessionId: ROOT_SESSION_ID,
      userId: USER_ID,
    });
    expect(reset.stuckRunningCount).toBe(1);
    expect(reset.fixes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'stuck_running_reset', sessionId: liveSessionId }),
      ]),
    );
    expect(
      db.sqliteGet<{ state_status: string }>('SELECT state_status FROM sessions WHERE id = ?', [
        liveSessionId,
      ])?.state_status,
    ).toBe('idle');
  });
});
