/**
 * checkpoint-recovery 直接单测：
 * 覆盖 Gateway 启动时 recoverInterruptedHandoffs / createStartupCheckpoint 的行为。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as CheckpointRecoveryModule from '../../handoff/store/checkpoint-recovery.js';
import type * as HandoffStoreModule from '../../handoff/store/handoff-store.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;
let store: typeof HandoffStoreModule;
let recovery: typeof CheckpointRecoveryModule;

const USER_ID = 'u-checkpoint-recovery';
const FROM_SESSION_ID = 's-cp-from';
const TO_SESSION_ID = 's-cp-to';

function seedUser(id: string, email: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    email,
  ]);
}

function seedSession(sessionId: string, userId: string): void {
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json)
     VALUES (?, ?, 'demo', '{}')`,
    [sessionId, userId],
  );
}

function createRunningHandoff(claimToken = 'tok'): string {
  const created = store.createHandoff({
    userId: USER_ID,
    fromSessionId: FROM_SESSION_ID,
    fromRoleLayer: 'pm2',
    toRoleLayer: 'executor',
  });
  store.claimHandoff({ handoffId: created.id, claimToken });
  store.startHandoff({
    handoffId: created.id,
    claimToken,
    toSessionId: TO_SESSION_ID,
  });
  return created.id;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  store = await import('../../handoff/store/handoff-store.js');
  recovery = await import('../../handoff/store/checkpoint-recovery.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun('DELETE FROM handoff_records', []);
  dbModule.sqliteRun('DELETE FROM handoff_checkpoints', []);
  seedUser(USER_ID, 'checkpoint-recovery@example.com');
  seedSession(FROM_SESSION_ID, USER_ID);
  seedSession(TO_SESSION_ID, USER_ID);
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('recoverInterruptedHandoffs', () => {
  it('把 claimed/running 的状态回退到 pending 并 retry_count+1，不触碰其它状态', () => {
    const runningId = createRunningHandoff();
    const pending = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'reception',
      toRoleLayer: 'pm1',
    });

    const result = recovery.recoverInterruptedHandoffs();

    expect(result.recoveredIds).toEqual([runningId]);
    expect(result.recoveredCount).toBe(1);
    expect(result.failedCount).toBe(0);

    const recovered = store.getHandoff({ userId: USER_ID, handoffId: runningId });
    expect(recovered).toMatchObject({
      state: 'pending',
      claimToken: null,
      claimedAt: null,
      startedAt: null,
      retryCount: 1,
    });

    const untouched = store.getHandoff({ userId: USER_ID, handoffId: pending.id });
    expect(untouched?.state).toBe('pending');
    expect(untouched?.retryCount).toBe(0);
  });

  it('达到 maxRetry 的记录标记 failed 并写入 gateway-restart-recovery-max-retry-exceeded', () => {
    const runningId = createRunningHandoff();
    dbModule.sqliteRun(`UPDATE handoff_records SET retry_count = 3 WHERE id = ?`, [runningId]);

    const result = recovery.recoverInterruptedHandoffs(3);

    expect(result.recoveredIds).toEqual([]);
    expect(result.failedIds).toEqual([runningId]);
    expect(result.failedCount).toBe(1);

    const failed = store.getHandoff({ userId: USER_ID, handoffId: runningId });
    expect(failed?.state).toBe('failed');
    expect(failed?.failureReason).toBe('gateway-restart-recovery-max-retry-exceeded');
    expect(failed?.completedAt).not.toBeNull();
  });

  it('claimed 状态同样会被恢复（不只 running）', () => {
    const created = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm2',
      toRoleLayer: 'executor',
    });
    store.claimHandoff({ handoffId: created.id, claimToken: 'tok-claimed' });

    const result = recovery.recoverInterruptedHandoffs();

    expect(result.recoveredIds).toEqual([created.id]);
    const recovered = store.getHandoff({ userId: USER_ID, handoffId: created.id });
    expect(recovered?.state).toBe('pending');
    expect(recovered?.claimToken).toBeNull();
  });

  it('无中断记录时返回空结果', () => {
    const result = recovery.recoverInterruptedHandoffs();
    expect(result).toEqual({ recoveredCount: 0, failedCount: 0, recoveredIds: [], failedIds: [] });
  });

  it('默认重启恢复上限放宽（retry_count=4 不再被 3 轮旧上限判死）', () => {
    const runningId = createRunningHandoff();
    dbModule.sqliteRun(`UPDATE handoff_records SET retry_count = 4 WHERE id = ?`, [runningId]);
    const result = recovery.recoverInterruptedHandoffs();
    expect(result.recoveredIds).toEqual([runningId]);
    expect(result.failedIds).toEqual([]);
    const after = store.getHandoff({ userId: USER_ID, handoffId: runningId });
    expect(after).toMatchObject({ state: 'pending', retryCount: 5 });
  });

  it('自定义 maxRetry 生效（retry_count >= maxRetry 时直接 failed）', () => {
    const runningId = createRunningHandoff();
    dbModule.sqliteRun(`UPDATE handoff_records SET retry_count = 1 WHERE id = ?`, [runningId]);

    const result = recovery.recoverInterruptedHandoffs(1);
    expect(result.failedIds).toEqual([runningId]);
  });

  it('已派发子任务的 running PM2 父 handoff 重启后保留 running，不重复派发', () => {
    const pm2 = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
    });
    store.claimHandoff({ handoffId: pm2.id, claimToken: 'tok-pm2-dispatched' });
    store.startHandoff({
      handoffId: pm2.id,
      claimToken: 'tok-pm2-dispatched',
      toSessionId: TO_SESSION_ID,
    });
    dbModule.sqliteRun(`UPDATE handoff_records SET result_json = ? WHERE id = ?`, [
      JSON.stringify({
        dispatchedHandoffIds: ['child-1', 'child-2'],
        qualityReviewPending: true,
      }),
      pm2.id,
    ]);

    const result = recovery.recoverInterruptedHandoffs();

    expect(result.recoveredIds).not.toContain(pm2.id);
    expect(result.failedIds).not.toContain(pm2.id);
    const after = store.getHandoff({ userId: USER_ID, handoffId: pm2.id });
    expect(after).toMatchObject({
      state: 'running',
      retryCount: 0,
      toSessionId: TO_SESSION_ID,
    });
  });

  it('尚未派发子任务的 running PM2 handoff 仍回退 pending 重试', () => {
    const pm2 = store.createHandoff({
      userId: USER_ID,
      fromSessionId: FROM_SESSION_ID,
      fromRoleLayer: 'pm1',
      toRoleLayer: 'pm2',
    });
    store.claimHandoff({ handoffId: pm2.id, claimToken: 'tok-pm2-undispatched' });
    store.startHandoff({
      handoffId: pm2.id,
      claimToken: 'tok-pm2-undispatched',
      toSessionId: TO_SESSION_ID,
    });

    const result = recovery.recoverInterruptedHandoffs();

    expect(result.recoveredIds).toContain(pm2.id);
    const after = store.getHandoff({ userId: USER_ID, handoffId: pm2.id });
    expect(after).toMatchObject({ state: 'pending', retryCount: 1 });
  });
});

describe('createStartupCheckpoint', () => {
  it('把恢复结果写入 handoff_checkpoints 并可被 getRecentCheckpoints 读回', () => {
    const runningId = createRunningHandoff();
    const recoveryResult = {
      recoveredCount: 1,
      failedCount: 0,
      recoveredIds: [runningId],
      failedIds: [],
    };

    const metadata = recovery.createStartupCheckpoint(recoveryResult);
    expect(metadata.recoveredIds).toEqual([runningId]);
    expect(metadata.failedIds).toEqual([]);
    expect(metadata.totalInterrupted).toBe(1);
    expect(Number.isFinite(metadata.timestamp)).toBe(true);

    const recent = recovery.getRecentCheckpoints(10);
    expect(recent.length).toBeGreaterThanOrEqual(1);
    expect(recent[0]?.recoveredIds).toEqual([runningId]);
  });

  it('超过 MAX_CHECKPOINT_FILES（100）时清理旧记录', () => {
    // 先写入 100 条，再写 1 条，总数应保持 100。
    for (let index = 0; index < 100; index += 1) {
      dbModule.sqliteRun(
        `INSERT INTO handoff_checkpoints (id, created_at, metadata_json)
         VALUES (?, datetime('now', ?), ?)`,
        [`legacy-${index}`, `-${200 - index} seconds`, JSON.stringify({ timestamp: index })],
      );
    }
    dbModule.sqliteRun(
      `INSERT INTO handoff_checkpoints (id, created_at, metadata_json)
       VALUES (?, datetime('now'), ?)`,
      ['legacy-newest', JSON.stringify({ timestamp: 999 })],
    );

    recovery.createStartupCheckpoint({
      recoveredCount: 0,
      failedCount: 0,
      recoveredIds: [],
      failedIds: [],
    });

    const rows = dbModule.sqliteAll<{ id: string }>(
      `SELECT id FROM handoff_checkpoints ORDER BY created_at DESC, id DESC`,
    );
    expect(rows.length).toBeLessThanOrEqual(100);
    expect(rows.some((row) => row.id === 'legacy-0')).toBe(false);
  });
});
