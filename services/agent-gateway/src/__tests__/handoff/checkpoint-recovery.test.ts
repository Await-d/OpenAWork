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

  it('达到 maxRetry 的记录转入暂停待恢复（pending + paused），不再标 failed 级联下游', () => {
    const runningId = createRunningHandoff();
    dbModule.sqliteRun(`UPDATE handoff_records SET crash_retry_count = 3 WHERE id = ?`, [
      runningId,
    ]);

    const result = recovery.recoverInterruptedHandoffs(3);

    expect(result.recoveredIds).toEqual([]);
    expect(result.failedIds).toEqual([]);
    expect(result.pausedIds).toEqual([runningId]);
    expect(result.pausedCount).toBe(1);

    const parked = store.getHandoff({ userId: USER_ID, handoffId: runningId });
    expect(parked).toMatchObject({
      state: 'pending',
      paused: true,
      pauseReason: 'gateway-restart-recovery-max-retry-exceeded',
      retryCount: 1,
      completedAt: null,
      failureReason: null,
    });
    const row = dbModule.sqliteGet<{ crash_retry_count: number }>(
      `SELECT crash_retry_count FROM handoff_records WHERE id = ?`,
      [runningId],
    );
    expect(row?.crash_retry_count).toBe(4);
  });

  it('暂停待恢复的 handoff 可被用户恢复，并重置连续重启计数', () => {
    const runningId = createRunningHandoff();
    dbModule.sqliteRun(`UPDATE handoff_records SET crash_retry_count = 3 WHERE id = ?`, [
      runningId,
    ]);
    recovery.recoverInterruptedHandoffs(3);

    expect(store.resumeHandoff({ userId: USER_ID, handoffId: runningId })).toBe(true);
    const resumed = store.getHandoff({ userId: USER_ID, handoffId: runningId });
    expect(resumed).toMatchObject({
      state: 'pending',
      paused: false,
      pauseReason: null,
    });
    const row = dbModule.sqliteGet<{ crash_retry_count: number }>(
      `SELECT crash_retry_count FROM handoff_records WHERE id = ?`,
      [runningId],
    );
    expect(row?.crash_retry_count).toBe(0);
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
    expect(result).toEqual({
      recoveredCount: 0,
      failedCount: 0,
      recoveredIds: [],
      failedIds: [],
      pausedCount: 0,
      pausedIds: [],
    });
  });

  it('优雅关闭后的恢复不计 crash_retry_count 并清零历史崩溃计数、消费标记', () => {
    const runningId = createRunningHandoff();
    dbModule.sqliteRun(`UPDATE handoff_records SET crash_retry_count = 3 WHERE id = ?`, [
      runningId,
    ]);

    recovery.markHandoffGracefulShutdown();
    const graceful = recovery.recoverInterruptedHandoffs(3);
    expect(graceful.recoveredIds).toEqual([runningId]);
    expect(graceful.pausedIds).toEqual([]);
    const afterGraceful = store.getHandoff({ userId: USER_ID, handoffId: runningId });
    expect(afterGraceful).toMatchObject({ state: 'pending', retryCount: 1 });
    const rowAfterGraceful = dbModule.sqliteGet<{ crash_retry_count: number }>(
      `SELECT crash_retry_count FROM handoff_records WHERE id = ?`,
      [runningId],
    );
    expect(rowAfterGraceful?.crash_retry_count).toBe(0);
    expect(dbModule.getAppMetaValue(recovery.HANDOFF_GRACEFUL_SHUTDOWN_META_KEY)).toBeUndefined();

    // 标记已消费：下一次（模拟真正崩溃）仍按崩溃累计并达到上限暂停
    store.claimHandoff({ handoffId: runningId, claimToken: 'tok-after-graceful' });
    store.startHandoff({
      handoffId: runningId,
      claimToken: 'tok-after-graceful',
      toSessionId: TO_SESSION_ID,
    });
    dbModule.sqliteRun(`UPDATE handoff_records SET crash_retry_count = 3 WHERE id = ?`, [
      runningId,
    ]);
    const crash = recovery.recoverInterruptedHandoffs(3);
    expect(crash.pausedIds).toEqual([runningId]);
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

  it('自定义 maxRetry 生效（crash_retry_count >= maxRetry 时进入暂停待恢复）', () => {
    const runningId = createRunningHandoff();
    dbModule.sqliteRun(`UPDATE handoff_records SET crash_retry_count = 1 WHERE id = ?`, [
      runningId,
    ]);

    const result = recovery.recoverInterruptedHandoffs(1);
    expect(result.pausedIds).toEqual([runningId]);
    expect(result.failedIds).toEqual([]);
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
      pausedCount: 0,
      pausedIds: [],
    };

    const metadata = recovery.createStartupCheckpoint(recoveryResult);
    expect(metadata.recoveredIds).toEqual([runningId]);
    expect(metadata.failedIds).toEqual([]);
    expect(metadata.pausedIds).toEqual([]);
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
      pausedCount: 0,
      pausedIds: [],
    });

    const rows = dbModule.sqliteAll<{ id: string }>(
      `SELECT id FROM handoff_checkpoints ORDER BY created_at DESC, id DESC`,
    );
    expect(rows.length).toBeLessThanOrEqual(100);
    expect(rows.some((row) => row.id === 'legacy-0')).toBe(false);
  });
});
