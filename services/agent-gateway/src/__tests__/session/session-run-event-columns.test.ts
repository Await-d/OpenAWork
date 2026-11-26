import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as ColumnModule from '../../session/session-run-event-columns.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;
let columns: typeof ColumnModule;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  columns = await import('../../session/session-run-event-columns.js');
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('session-run-event-columns', () => {
  it('探测到四列存在时，INSERT 语句包含全部列', () => {
    const presence = columns.resolveSessionRunEventColumnPresence();
    // 迁移只建表不删列，所以全新库上四列都应存在。
    expect(presence).toEqual({
      user_id: true,
      created_at: true,
      event_id: true,
      run_id: true,
    });

    const sql = columns.buildSessionRunEventInsertStatement(presence);
    expect(sql).toContain('user_id');
    expect(sql).toContain('created_at');
    expect(sql).toContain('event_id');
    expect(sql).toContain('run_id');
    // created_at 由 SQL 侧写值，不是占位符。
    expect(sql).toContain("datetime('now')");
  });

  it('四列都不存在时，INSERT 语句只剩必写列', () => {
    const sql = columns.buildSessionRunEventInsertStatement({
      user_id: false,
      created_at: false,
      event_id: false,
      run_id: false,
    });
    expect(sql).toBe(
      'INSERT INTO session_run_events ' +
        '(session_id, client_request_id, seq, event_type, occurred_at_ms, payload_json) ' +
        'VALUES (?, ?, ?, ?, ?, ?)',
    );
    expect(sql).not.toContain('user_id');
    expect(sql).not.toContain('run_id');
    expect(sql).not.toContain('event_id');
    expect(sql).not.toContain('created_at');
  });

  it('占位符数量与列数量始终一致（列裁剪不会错位）', () => {
    // `datetime('now')` 里也有括号，不能直接按 `,` 切；按顶层逗号计数。
    const countTopLevel = (list: string): number => {
      let depth = 0;
      let count = 1;
      for (const char of list) {
        if (char === '(') depth += 1;
        else if (char === ')') depth -= 1;
        else if (char === ',' && depth === 0) count += 1;
      }
      return count;
    };

    for (const present of [true, false]) {
      const sql = columns.buildSessionRunEventInsertStatement({
        user_id: present,
        created_at: present,
        event_id: present,
        run_id: present,
      });
      const columnList = sql.slice(sql.indexOf('(') + 1, sql.indexOf(')'));
      const valueList = sql.slice(sql.lastIndexOf(' VALUES (') + ' VALUES ('.length, -1);
      expect(countTopLevel(valueList)).toBe(columnList.split(',').length);
    }
  });

  it('删列后写入仍能成功，且不影响 payload 里的 eventId / runId', async () => {
    // 这条用例覆盖「维护窗口真的删了列」之后的热路径：
    // 走 db 层直接删列 → 缓存失效（换语句会重新探测）→ 写入不报 no column named。
    dbModule.sqliteRun('DELETE FROM session_run_events');
    dbModule.sqliteRun('DELETE FROM sessions');
    dbModule.sqliteRun('DELETE FROM users');
    dbModule.sqliteRun(
      "INSERT INTO users (id, email, password_hash) VALUES ('cols-user', 'cols@example.test', 'h')",
    );
    dbModule.sqliteRun(
      "INSERT INTO sessions (id, user_id, metadata_json) VALUES ('cols-session', 'cols-user', '{}')",
    );

    // 模拟维护窗口：删掉四列（内存库上等价于线上 DROP COLUMN）。
    dbModule.db.exec('PRAGMA foreign_keys=OFF');
    for (const column of columns.SESSION_RUN_EVENT_REDUNDANT_COLUMNS) {
      dbModule.db.exec(`ALTER TABLE session_run_events DROP COLUMN ${column}`);
    }
    dbModule.db.exec('PRAGMA foreign_keys=ON');

    // 同一连接上改 schema 不会让 WeakMap 缓存自然失效，必须显式失效。
    // （前面用例已播种过缓存，不失效就会拿着旧列清单写出 no column named。）
    columns.invalidateSessionRunEventColumnPresence(dbModule.db);
    const presence = columns.resolveSessionRunEventColumnPresence(dbModule.db);
    expect(presence).toEqual({
      user_id: false,
      created_at: false,
      event_id: false,
      run_id: false,
    });
    const insertSql = columns.buildSessionRunEventInsertStatement(presence);
    dbModule.sqliteRun(insertSql, [
      'cols-session',
      'req-cols',
      1,
      'text_delta',
      Date.now(),
      JSON.stringify({
        type: 'text_delta',
        delta: 'x',
        eventId: 'evt-1',
        runId: 'run-1',
      }),
    ]);

    const row = dbModule.sqliteGet<{ payload_json: string }>(
      'SELECT payload_json FROM session_run_events WHERE session_id = ?',
      ['cols-session'],
    );
    expect(row?.payload_json).toBeDefined();
    const parsed = JSON.parse(row!.payload_json) as { eventId?: string; runId?: string };
    // 删列不丢信息：这两个字段本就在 payload 里。
    expect(parsed.eventId).toBe('evt-1');
    expect(parsed.runId).toBe('run-1');
  });
});
