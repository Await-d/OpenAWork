import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as WorkflowLogStoreModule from '../../runtime/request-workflow-log-store.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;
let logStore: typeof WorkflowLogStoreModule;

interface PersistedRow {
  request_id: string;
  user_id: string | null;
  session_id: string | null;
  path: string;
  status_code: number;
}

function readRows(): PersistedRow[] {
  return dbModule.sqliteAll<PersistedRow>(
    `SELECT request_id, user_id, session_id, path, status_code
     FROM request_workflow_logs
     ORDER BY id ASC`,
  );
}

function seedUser(id: string, email: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    email,
  ]);
}

function persist(input: { requestId: string; path: string; userId: string | null }): void {
  logStore.persistRequestWorkflowLog({
    context: {
      requestId: input.requestId,
      method: 'GET',
      path: input.path,
      startTime: Date.now(),
    },
    steps: [{ name: 'request.handle', status: 'success' }],
    statusCode: 200,
    userId: input.userId,
  });
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  logStore = await import('../../runtime/request-workflow-log-store.js');
});

beforeEach(() => {
  logStore.resetRequestWorkflowLogStoreStateForTests();
  dbModule.sqliteRun('DELETE FROM request_workflow_logs', []);
  seedUser('user-1', 'wf-constraint-1@example.com');
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('request-workflow-log-store 写入约束降级', () => {
  it('session_id 指向不存在的会话时不抛错，降级为无归属列落库', () => {
    expect(() =>
      persist({
        requestId: 'req-ghost-session',
        path: '/sessions/ghost-session-id/status',
        userId: 'user-1',
      }),
    ).not.toThrow();

    const rows = readRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.request_id).toBe('req-ghost-session');
    // 降级只丢归属列，request_id / path / status_code 必须保留——否则排障时连
    // 「哪个请求的哪个路径失败了」都查不到。
    expect(rows[0]?.path).toBe('/sessions/ghost-session-id/status');
    expect(rows[0]?.status_code).toBe(200);
    expect(rows[0]?.user_id).toBeNull();
    expect(rows[0]?.session_id).toBeNull();
  });

  it('user_id 指向不存在的用户时不抛错，降级为无归属列落库', () => {
    expect(() =>
      persist({ requestId: 'req-ghost-user', path: '/health', userId: 'ghost-user-id' }),
    ).not.toThrow();

    const rows = readRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.request_id).toBe('req-ghost-user');
    expect(rows[0]?.user_id).toBeNull();
  });

  it('归属行存在时原样保留 user_id 与 session_id', () => {
    dbModule.sqliteRun(
      "INSERT OR IGNORE INTO sessions (id, user_id, title, created_at, updated_at) VALUES ('session-1', 'user-1', 't', datetime('now'), datetime('now'))",
      [],
    );

    expect(() =>
      persist({
        requestId: 'req-real-session',
        path: '/sessions/session-1/status',
        userId: 'user-1',
      }),
    ).not.toThrow();

    const rows = readRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.user_id).toBe('user-1');
    expect(rows[0]?.session_id).toBe('session-1');
  });
});
