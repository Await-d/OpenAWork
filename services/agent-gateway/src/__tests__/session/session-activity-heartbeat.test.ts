/**
 * `touchRunningSessionActivity` 的行为契约。
 *
 * 用**真实内存 SQLite**：本函数的价值全在一条带条件的 `UPDATE`（`state_status` /
 * `user_id` / `updated_at` 落后阈值三重 WHERE），mock 掉 db 只会验证到自己写的 mock。
 * 同时用 `gateway_revisions.sessions` 的增量作为「是否真的写了行」的判据——触发器只在
 * 真的更新了行时 +1，这比读 `updated_at` 更能区分「写了但值相同」与「根本没写」。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import {
  SESSION_ACTIVITY_HEARTBEAT_MAX_STALE_MS,
  touchRunningSessionActivity,
} from '../../session/session-runtime-thread-store.js';

process.env['DATABASE_URL'] = ':memory:';

const OWNER_ID = 'u-activity-owner';
const OTHER_USER_ID = 'u-activity-other';
const SESSION_ID = 'sess-activity-1';

let dbModule: typeof DbModule;

function readRevision(): number {
  const row = dbModule.sqliteGet<{ revision: number }>(
    "SELECT revision FROM gateway_revisions WHERE name = 'sessions'",
  );
  return row?.revision ?? -1;
}

function readUpdatedAt(sessionId: string): string {
  const row = dbModule.sqliteGet<{ updated_at: string }>(
    'SELECT updated_at FROM sessions WHERE id = ?',
    [sessionId],
  );
  return row?.updated_at ?? '';
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OWNER_ID,
    'activity-owner@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'activity-other@example.com',
  ]);
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('touchRunningSessionActivity', () => {
  it('运行中且 updated_at 落后超过阈值时补写（并 bump revision）', () => {
    dbModule.sqliteRun(
      `INSERT INTO sessions (id, user_id, state_status, updated_at)
       VALUES (?, ?, 'running', datetime('now', '-120 seconds'))`,
      [SESSION_ID, OWNER_ID],
    );
    const before = readRevision();
    const staleUpdatedAt = readUpdatedAt(SESSION_ID);

    touchRunningSessionActivity({ sessionId: SESSION_ID, userId: OWNER_ID });

    expect(readUpdatedAt(SESSION_ID)).not.toBe(staleUpdatedAt);
    expect(readRevision()).toBe(before + 1);
  });

  it('刚更新过（未落后）时不写：不产生无谓的 revision bump', () => {
    dbModule.sqliteRun(
      `INSERT INTO sessions (id, user_id, state_status, updated_at)
       VALUES (?, ?, 'running', datetime('now'))`,
      [SESSION_ID, OWNER_ID],
    );
    const before = readRevision();
    const currentUpdatedAt = readUpdatedAt(SESSION_ID);

    touchRunningSessionActivity({ sessionId: SESSION_ID, userId: OWNER_ID });

    expect(readUpdatedAt(SESSION_ID)).toBe(currentUpdatedAt);
    // 关键：没命中 WHERE 就不能 bump revision，否则 304 会被心跳打掉。
    expect(readRevision()).toBe(before);
  });

  it('已暂停 / 空闲的会话不推进时间（暂停不是活动）', () => {
    for (const status of ['paused', 'idle'] as const) {
      dbModule.sqliteRun(
        `INSERT INTO sessions (id, user_id, state_status, updated_at)
         VALUES (?, ?, ?, datetime('now', '-600 seconds'))`,
        [`${SESSION_ID}-${status}`, OWNER_ID, status],
      );
    }
    const before = readRevision();

    for (const status of ['paused', 'idle'] as const) {
      touchRunningSessionActivity({ sessionId: `${SESSION_ID}-${status}`, userId: OWNER_ID });
    }

    expect(readRevision()).toBe(before);
  });

  it('不会跨用户写入', () => {
    dbModule.sqliteRun(
      `INSERT INTO sessions (id, user_id, state_status, updated_at)
       VALUES (?, ?, 'running', datetime('now', '-600 seconds'))`,
      [SESSION_ID, OTHER_USER_ID],
    );
    const before = readRevision();

    touchRunningSessionActivity({ sessionId: SESSION_ID, userId: OWNER_ID });

    expect(readRevision()).toBe(before);
  });

  it('阈值本身是 60 秒（文案 / 排序可接受的陈旧上限）', () => {
    expect(SESSION_ACTIVITY_HEARTBEAT_MAX_STALE_MS).toBe(60_000);
  });
});
