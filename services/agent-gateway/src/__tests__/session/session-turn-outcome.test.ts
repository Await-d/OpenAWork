/**
 * `markSessionTurnOutcome` 的行为契约（真实内存 SQLite）。
 *
 * 关注三件事：能不能写、能不能清、**会不会顺手推进 `updated_at`**。
 * 最后一条容易写错：失败本身不是「活动」，收尾路径上的
 * `setPersistedSessionStateStatus` 已经推进过时间，再推一次会让「刚失败」看起来
 * 像「刚活跃」，排序与「最近活跃窗口」都会跟着偏。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import {
  clearSessionTurnFailure,
  markSessionTurnOutcome,
} from '../../session/session-runtime-state.js';

process.env['DATABASE_URL'] = ':memory:';

const OWNER_ID = 'u-turn-outcome-owner';
const OTHER_USER_ID = 'u-turn-outcome-other';
const SESSION_ID = 'sess-turn-outcome-1';

let dbModule: typeof DbModule;

function readOutcome(): string | null {
  const row = dbModule.sqliteGet<{ last_turn_status: string | null }>(
    'SELECT last_turn_status FROM sessions WHERE id = ?',
    [SESSION_ID],
  );
  return row?.last_turn_status ?? null;
}

function readUpdatedAt(): string {
  const row = dbModule.sqliteGet<{ updated_at: string }>(
    'SELECT updated_at FROM sessions WHERE id = ?',
    [SESSION_ID],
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
    'turn-outcome-owner@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'turn-outcome-other@example.com',
  ]);
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, state_status, updated_at)
     VALUES (?, ?, 'idle', datetime('now', '-300 seconds'))`,
    [SESSION_ID, OWNER_ID],
  );
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('markSessionTurnOutcome', () => {
  it('记录失败结果', () => {
    markSessionTurnOutcome({ outcome: 'error', sessionId: SESSION_ID, userId: OWNER_ID });

    expect(readOutcome()).toBe('error');
  });

  it('起流时清空（重试后旧的失败标识必须消失）', () => {
    markSessionTurnOutcome({ outcome: 'error', sessionId: SESSION_ID, userId: OWNER_ID });
    markSessionTurnOutcome({ outcome: null, sessionId: SESSION_ID, userId: OWNER_ID });

    expect(readOutcome()).toBeNull();
  });

  it('不推进 updated_at：失败/收尾结果不是「活动」', () => {
    const before = readUpdatedAt();

    markSessionTurnOutcome({ outcome: 'error', sessionId: SESSION_ID, userId: OWNER_ID });

    expect(readUpdatedAt()).toBe(before);
  });

  it('不会跨用户写入', () => {
    markSessionTurnOutcome({ outcome: 'error', sessionId: SESSION_ID, userId: OTHER_USER_ID });

    expect(readOutcome()).toBeNull();
  });

  it('确认（打开会话）后清掉 error', () => {
    markSessionTurnOutcome({ outcome: 'error', sessionId: SESSION_ID, userId: OWNER_ID });

    clearSessionTurnFailure({ sessionId: SESSION_ID, userId: OWNER_ID });

    expect(readOutcome()).toBeNull();
  });

  it('确认是幂等的：没有 error 时不动 completed 行、不 bump revision', () => {
    markSessionTurnOutcome({ outcome: 'completed', sessionId: SESSION_ID, userId: OWNER_ID });
    const revisionBefore = dbModule.sqliteGet<{ revision: number }>(
      "SELECT revision FROM gateway_revisions WHERE name = 'sessions'",
    )?.revision;

    clearSessionTurnFailure({ sessionId: SESSION_ID, userId: OWNER_ID });

    expect(readOutcome()).toBe('completed');
    const revisionAfter = dbModule.sqliteGet<{ revision: number }>(
      "SELECT revision FROM gateway_revisions WHERE name = 'sessions'",
    )?.revision;
    // 命中 0 行 ⇒ 触发器不跑 ⇒ 侧栏的 304 优化不受影响。
    expect(revisionAfter).toBe(revisionBefore);
  });
});
