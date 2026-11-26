import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as JanitorModule from '../../session/session-retention-janitor.js';
import type * as ScopeRecencyModule from '../../session/scope-recency-index.js';
import type * as SessionEntryModule from '../../session/session-entry-store.js';
import type { SessionEventID } from '../../session/session-event.js';
import type * as SessionRunEventsModule from '../../session/session-run-events.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;
let janitor: typeof JanitorModule;
let scopeRecency: typeof ScopeRecencyModule;
let sessionEntry: typeof SessionEntryModule;
let sessionRunEvents: typeof SessionRunEventsModule;

const USER_ID = 'u-janitor';
/** 测试统一用的 per-session scope 上限。 */
const RETENTION_SCOPES = 5;
/**
 * 把写路径的 prune 间隔调到不可能触发的量级。
 *
 * 这是本文件的核心隔离手段：`persistSessionRunEventForRequest` 会调
 * `maybePruneSessionRunEvents`，若不关掉，用例就分不清「行是被写时收缩的」还是
 * 「被 janitor 回收的」——而 janitor 的存在理由恰恰是后者。
 */
const WRITE_PATH_PRUNE_NEVER = 1_000_000;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  scopeRecency = await import('../../session/scope-recency-index.js');
  sessionRunEvents = await import('../../session/session-run-events.js');
  sessionEntry = await import('../../session/session-entry-store.js');
  janitor = await import('../../session/session-retention-janitor.js');
});

beforeEach(() => {
  // scope 次序索引是进程级全局状态：不清会让上一个用例的次序漏进来。
  scopeRecency.__resetScopeRecencyIndexForTesting();
  sessionRunEvents.__resetSessionRunEventBatchingForTesting();
  sessionEntry.__resetSessionEntryBatchingForTesting();
  janitor.__setRetentionJanitorDisabledForTesting(false);
  delete process.env['OPENAWORK_RETENTION_JANITOR_MAX_SESSIONS'];

  dbModule.sqliteRun('DELETE FROM session_runtime_threads');
  dbModule.sqliteRun('DELETE FROM session_entry');
  dbModule.sqliteRun('DELETE FROM session_run_events');
  dbModule.sqliteRun('DELETE FROM notifications');
  dbModule.sqliteRun('DELETE FROM session_messages');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);

  // 写路径不收缩，只有 sweep 会动手。
  sessionRunEvents.__setSessionRunEventRetentionForTesting(
    RETENTION_SCOPES,
    WRITE_PATH_PRUNE_NEVER,
  );
  sessionEntry.__setSessionEntryRetentionForTesting(RETENTION_SCOPES, WRITE_PATH_PRUNE_NEVER);
});

afterEach(() => {
  sessionRunEvents.__setSessionRunEventRetentionForTesting(null);
  sessionEntry.__setSessionEntryRetentionForTesting(null);
  janitor.__setRetentionJanitorDisabledForTesting(false);
  delete process.env['OPENAWORK_RETENTION_JANITOR_MAX_SESSIONS'];
});

afterAll(async () => {
  janitor.__stopSessionRetentionJanitorForTesting();
  await dbModule.closeDb();
});

/**
 * 建一个会话，并把 `updated_at` 推到 `idleDays` 天前。
 *
 * 直接用 SQL 写 `updated_at`，因为没有任何公开写入路径能表达「这个会话很久没人动过」
 * ——而 janitor 的候选集判定正是只看这一个字段。
 */
function seedSession(input: { id: string; idleDays: number }): void {
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status, created_at, updated_at)
     VALUES (?, ?, 'janitor', '{}', 'idle', datetime('now'), datetime('now', ?))`,
    [input.id, USER_ID, `-${input.idleDays} days`],
  );
}

/** 写入 `scopeCount` 个 scope、每个 scope `rowsPerScope` 行 run event。 */
function writeRunEventScopes(sessionId: string, scopeCount: number, rowsPerScope = 2): void {
  for (let scope = 0; scope < scopeCount; scope += 1) {
    const clientRequestId = `${sessionId}-req-${scope}`;
    for (let row = 0; row < rowsPerScope; row += 1) {
      sessionRunEvents.persistSessionRunEventForRequest(
        sessionId,
        {
          type: 'text_delta',
          delta: `chunk-${scope}-${row}`,
          eventId: `${clientRequestId}:${row}`,
          occurredAt: Date.now(),
        },
        { clientRequestId },
      );
    }
  }
}

function countRows(sql: string, params: readonly (string | number)[]): number {
  return dbModule.sqliteGet<{ n: number }>(sql, params)?.n ?? 0;
}

function countRunEventScopes(sessionId: string): number {
  return countRows(
    'SELECT COUNT(DISTINCT client_request_id) AS n FROM session_run_events WHERE session_id = ?',
    [sessionId],
  );
}

function countRunEventRows(sessionId: string): number {
  return countRows('SELECT COUNT(*) AS n FROM session_run_events WHERE session_id = ?', [
    sessionId,
  ]);
}

function countEntryScopes(sessionId: string): number {
  return countRows(
    'SELECT COUNT(DISTINCT client_request_id) AS n FROM session_entry WHERE session_id = ?',
    [sessionId],
  );
}

describe('session-retention-janitor', () => {
  it('把静默会话的存量 scope 收缩到 retention 上限', async () => {
    seedSession({ id: 'sess-idle', idleDays: 30 });
    writeRunEventScopes('sess-idle', 12);
    expect(countRunEventScopes('sess-idle')).toBe(12);
    expect(countRunEventRows('sess-idle')).toBe(24);

    const result = await janitor.runSessionRetentionSweep();

    expect(result.scanned).toBe(1);
    expect(result.prunedSessions).toBe(1);
    // 保留 5 段（10 行），淘汰 7 段（14 行）。
    expect(result.deletedRunEvents).toBe(14);
    expect(result.exhausted).toBe(false);
    expect(countRunEventScopes('sess-idle')).toBe(RETENTION_SCOPES);
    expect(countRunEventRows('sess-idle')).toBe(RETENTION_SCOPES * 2);
  });

  it('不触碰仍有运行线程的会话', async () => {
    seedSession({ id: 'sess-flying', idleDays: 30 });
    writeRunEventScopes('sess-flying', 12);
    const now = Date.now();
    dbModule.sqliteRun(
      `INSERT INTO session_runtime_threads
         (session_id, user_id, client_request_id, started_at_ms, heartbeat_at_ms)
       VALUES (?, ?, 'req-live', ?, ?)`,
      ['sess-flying', USER_ID, now, now],
    );

    const result = await janitor.runSessionRetentionSweep();

    expect(result.scanned).toBe(0);
    expect(countRunEventScopes('sess-flying')).toBe(12);
  });

  it('不触碰 updated_at 仍在静默阈值内的会话', async () => {
    seedSession({ id: 'sess-active', idleDays: 0 });
    writeRunEventScopes('sess-active', 12);

    const result = await janitor.runSessionRetentionSweep();

    expect(result.scanned).toBe(0);
    expect(countRunEventScopes('sess-active')).toBe(12);
  });

  it('同时收缩 session_entry 的存量 scope', async () => {
    seedSession({ id: 'sess-entry', idleDays: 30 });
    for (let scope = 0; scope < 12; scope += 1) {
      const clientRequestId = `sess-entry-req-${scope}`;
      sessionEntry.appendSessionEvent({
        sessionId: 'sess-entry',
        clientRequestId,
        event: {
          id: `${clientRequestId}:evt` as SessionEventID,
          type: 'text.delta',
          timestamp: Date.now(),
          delta: `d-${scope}`,
        },
      });
    }
    expect(countEntryScopes('sess-entry')).toBe(12);

    const result = await janitor.runSessionRetentionSweep();

    expect(result.deletedSessionEntries).toBe(7);
    expect(countEntryScopes('sess-entry')).toBe(RETENTION_SCOPES);
  });

  it('达到单轮上限时标记 exhausted 并保留剩余会话给下一轮', async () => {
    process.env['OPENAWORK_RETENTION_JANITOR_MAX_SESSIONS'] = '1';
    for (const id of ['sess-a', 'sess-b', 'sess-c']) {
      seedSession({ id, idleDays: 30 });
      // 6 段 → 只淘汰 1 段，确保被处理的那个会话确实有回收动作。
      writeRunEventScopes(id, 6);
    }

    const result = await janitor.runSessionRetentionSweep();

    expect(result.scanned).toBe(1);
    expect(result.exhausted).toBe(true);
    // 只处理了一个会话：另一个被保留给下一轮。
    expect(countRunEventScopes('sess-b')).toBe(6);
    expect(countRunEventScopes('sess-c')).toBe(6);
  });

  it('开关关闭时不扫描也不删除', async () => {
    seedSession({ id: 'sess-disabled', idleDays: 30 });
    writeRunEventScopes('sess-disabled', 12);
    janitor.__setRetentionJanitorDisabledForTesting(true);

    const result = await janitor.runSessionRetentionSweep();

    expect(result.scanned).toBe(0);
    expect(countRunEventScopes('sess-disabled')).toBe(12);
  });
});
