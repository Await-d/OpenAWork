/**
 * `countMessagesBySessionIds` 的分片边界。
 *
 * `/recovery` 的 children 预览要为每个子会话带回消息条数，而一个会话树上可能有
 * 几十到几百个子会话。逐个 `countMessages` 是几十次索引扫描，所以改成一次
 * `GROUP BY` —— 但 SQL 里除了 `session_id IN (...)` 还有一个 `user_id = ?`，
 * **绑定参数总数 = ids + 1**。
 *
 * 这条边界很隐蔽：`chunkSqliteBindValues(ids)` 默认按 `fixedParamCount = 0` 分片，
 * 于是 ids = 900 时正好拼出 901 个参数，越过 `MAX_SQLITE_BIND_PARAMS`（900）。
 * 注意 bun:sqlite 的实际上限是 32766，所以这条越界在本地**不会**报错——它破坏的
 * 是那个常量存在的理由（跨 Bun / node:sqlite 变体保持可用）。因此这里断言的是
 * 「950 个 id 也能正确返回结果」，而不是「抛错」。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as MessageStoreModule from '../../message/message-store-v2.js';
import type * as MessageV2AdapterModule from '../../message/message-v2-adapter.js';

const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-count-msgs-ws-'));
const dataDir = mkdtempSync(join(tmpdir(), 'openawork-count-msgs-data-'));
const USER_ID = 'u-count-msgs';
const SESSION_A = 'sess-count-a';
const SESSION_B = 'sess-count-b';

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'count-msgs-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

let dbModule: typeof DbModule;
let store: typeof MessageStoreModule;
let adapter: typeof MessageV2AdapterModule;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  store = await import('../../message/message-store-v2.js');
  adapter = await import('../../message/message-v2-adapter.js');
  await dbModule.connectDb();
  await dbModule.migrate();
});

afterAll(async () => {
  await dbModule.closeDb();
  rmSync(workspaceRoot, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM part_v2');
  dbModule.sqliteRun('DELETE FROM message_v2');
  dbModule.sqliteRun('DELETE FROM session_messages');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun(
    "INSERT INTO users (id, email, password_hash) VALUES (?, 'count-msgs@example.com', 'x')",
    [USER_ID],
  );
  for (const sessionId of [SESSION_A, SESSION_B]) {
    dbModule.sqliteRun(
      `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
       VALUES (?, ?, ?, '{}', 'idle')`,
      [sessionId, USER_ID, sessionId],
    );
  }
});

function appendMessage(sessionId: string, turn: number): void {
  adapter.appendSessionMessageV2({
    sessionId,
    userId: USER_ID,
    role: 'user',
    clientRequestId: `req-${turn}`,
    createdAt: turn * 10,
    content: [{ type: 'text', text: `问${turn}` }],
  });
}

describe('countMessagesBySessionIds', () => {
  it('按会话分组返回条数，缺失的 sessionId 不出现在结果里', () => {
    appendMessage(SESSION_A, 1);
    appendMessage(SESSION_A, 2);
    appendMessage(SESSION_B, 1);

    const counts = store.countMessagesBySessionIds({
      sessionIds: [SESSION_A, SESSION_B, 'sess-missing'],
      userId: USER_ID,
    });

    expect(counts.get(SESSION_A)).toBe(2);
    expect(counts.get(SESSION_B)).toBe(1);
    expect(counts.has('sess-missing')).toBe(false);
  });

  it('sessionIds 越过绑定参数保守上限时仍能完成（分片必须给 user_id 留位）', () => {
    appendMessage(SESSION_A, 1);

    // 950 个 id：按默认分片会拼出 901 个绑定参数，越过 900 的保守上限。
    const manyIds = Array.from({ length: 950 }, (_, index) => `sess-bulk-${index}`);
    const counts = store.countMessagesBySessionIds({
      sessionIds: [SESSION_A, ...manyIds],
      userId: USER_ID,
    });

    expect(counts.get(SESSION_A)).toBe(1);
    expect(counts.size).toBe(1);
  });

  it('空列表直接返回空 Map，不执行 SQL', () => {
    const counts = store.countMessagesBySessionIds({ sessionIds: [], userId: USER_ID });
    expect(counts.size).toBe(0);
  });
});
