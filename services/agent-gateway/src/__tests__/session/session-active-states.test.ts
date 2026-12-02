/**
 * `session-active-states` 的行为契约。
 *
 * 这层只为一件事存在：`/notification-events` 的 `sync` 握手快照要把「当前存活的会话
 * 运行态」一并下发，让客户端在任何一次重连后**立刻**对齐，而不是等 15s 级别的兜底
 * 轮询。用**真实内存 SQLite** 而非 mock：`IN ('running','paused')` 的过滤、按用户
 * 隔离、`ORDER BY updated_at DESC` 与 `LIMIT` 全都依赖真实 SQL 语义。
 *
 * 三条不可动：
 *  ① `idle` 一律不返回 —— 它是客户端初值，下发全量 idle 行只会让快照膨胀；
 *  ② 按 `user_id` 严格隔离 —— 快照是 user 级的，串用户等于把别人的会话状态泄出去；
 *  ③ 认不出的 `state_status` 被跳过 —— 未来新增状态值时老客户端不该收到它。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import { listActiveSessionStates } from '../../session/session-active-states.js';

process.env['DATABASE_URL'] = ':memory:';

const OWNER_ID = 'u-active-states-owner';
const OTHER_USER_ID = 'u-active-states-other';

let dbModule: typeof DbModule;

function insertSession(input: {
  id: string;
  stateStatus?: string;
  updatedAt?: string;
  userId?: string;
}): void {
  dbModule.sqliteRun(
    'INSERT INTO sessions (id, user_id, state_status, updated_at) VALUES (?, ?, ?, ?)',
    [
      input.id,
      input.userId ?? OWNER_ID,
      input.stateStatus ?? 'idle',
      input.updatedAt ?? '2026-01-01 00:00:00',
    ],
  );
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
});

beforeEach(() => {
  // `sessions.user_id` 有 `REFERENCES users(id)`，夹具必须先建两个用户，
  // 否则插会话行直接 `FOREIGN KEY constraint failed`。
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    OWNER_ID,
    'active-states-owner@example.test',
    'x',
  ]);
  dbModule.sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    OTHER_USER_ID,
    'active-states-other@example.test',
    'x',
  ]);
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('listActiveSessionStates', () => {
  it('只返回 running / paused，不返回 idle', () => {
    insertSession({ id: 's-idle', stateStatus: 'idle' });
    insertSession({ id: 's-running', stateStatus: 'running' });
    insertSession({ id: 's-paused', stateStatus: 'paused' });

    const states = listActiveSessionStates(OWNER_ID);

    expect(states).toHaveLength(2);
    expect(states.map((entry) => entry.sessionId).sort()).toEqual(['s-paused', 's-running']);
    expect(states.every((entry) => entry.stateStatus !== 'idle')).toBe(true);
  });

  it('按 user_id 隔离：不返回其他用户的存活会话', () => {
    insertSession({ id: 's-mine', stateStatus: 'running' });
    insertSession({ id: 's-theirs', stateStatus: 'running', userId: OTHER_USER_ID });

    const states = listActiveSessionStates(OWNER_ID);

    expect(states.map((entry) => entry.sessionId)).toEqual(['s-mine']);
  });

  it('按 updated_at 降序：最近变化的排在最后', () => {
    insertSession({ id: 's-old', stateStatus: 'running', updatedAt: '2026-01-01 00:00:00' });
    insertSession({ id: 's-new', stateStatus: 'paused', updatedAt: '2026-01-02 00:00:00' });
    insertSession({ id: 's-mid', stateStatus: 'running', updatedAt: '2026-01-01 12:00:00' });

    const states = listActiveSessionStates(OWNER_ID);

    // DESC 排序 ⇒ 最新的排在最前；客户端逐条应用时以最后一条为准，
    // 因此同一会话若重复出现，最终留下的一定是更新更晚的那条。
    expect(states.map((entry) => entry.sessionId)).toEqual(['s-new', 's-mid', 's-old']);
  });

  it('认不出的 state_status 被跳过（未来新增状态值不该透给客户端）', () => {
    insertSession({ id: 's-unknown', stateStatus: 'compacting' });
    insertSession({ id: 's-running', stateStatus: 'running' });

    const states = listActiveSessionStates(OWNER_ID);

    expect(states.map((entry) => entry.sessionId)).toEqual(['s-running']);
  });

  it('无存活会话时返回空数组（而不是 null / undefined）', () => {
    insertSession({ id: 's-idle', stateStatus: 'idle' });

    expect(listActiveSessionStates(OWNER_ID)).toEqual([]);
  });

  it('会话行被删除后不再出现（快照不得引用已不存在的会话）', () => {
    insertSession({ id: 's-gone', stateStatus: 'running' });
    expect(listActiveSessionStates(OWNER_ID)).toHaveLength(1);

    dbModule.sqliteRun('DELETE FROM sessions WHERE id = ?', ['s-gone']);

    expect(listActiveSessionStates(OWNER_ID)).toEqual([]);
  });
});
