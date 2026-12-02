/**
 * 会话过程日志归档的契约。
 *
 * 锁四件事（都是「丢数据」级别的边界）：
 *   1. **先落盘、再删库**：文件写不成功时库里的行必须一行不少。
 *   2. **只搬已终结 + 超期的会话**：running / paused 的重放缓冲、新会话都不许动。
 *   3. **默认关闭**：`OPENAWORK_DB_ARCHIVE_AFTER_DAYS` 不设就什么都不做（0 不兜底成 30）。
 *   4. **单会话失败不牵连其它会话**：告警后继续，下次启动重试同一个。
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createMaintenanceApi } from '../../infra/db-maintenance.js';
import {
  archiveSessionLogs,
  planScopeArchive,
  resolveSessionLogArchiveConfig,
  runSessionLogArchive,
  type ArchiveConfig,
} from '../../infra/session-log-archive.js';

const tempDirs: string[] = [];
const openDbs: DatabaseSync[] = [];

afterEach(() => {
  for (const database of openDbs.splice(0)) {
    try {
      database.close();
    } catch {
      /* 已关闭 / 已删除的临时库：清理阶段不值得再抛一次 */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface Fixture {
  database: DatabaseSync;
  dir: string;
  dbPath: string;
  api: ReturnType<typeof createMaintenanceApi>;
}

/**
 * 夹具照抄 `infra/db.ts` 的真实列（只裁掉本模块用不到的），
 * 特别是 `session_run_events.id` 是 `INTEGER PRIMARY KEY AUTOINCREMENT`、
 * `session_entry.id` 是 TEXT —— 分页用 rowid 游标，这个差异必须如实复现。
 */
function createFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'openawork-db-archive-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'openAwork.db');
  const database = new DatabaseSync(dbPath);
  openDbs.push(database);
  database.exec('PRAGMA journal_mode=WAL');
  database.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      state_status TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE session_entry (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      user_id TEXT,
      client_request_id TEXT,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      data TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_session_entry_session_request
      ON session_entry(session_id, client_request_id, seq);
    CREATE TABLE session_run_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      user_id TEXT,
      client_request_id TEXT,
      seq INTEGER,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX idx_session_run_events_request_seq
      ON session_run_events(session_id, client_request_id, seq, id);
  `);
  return { database, dir, dbPath, api: createMaintenanceApi(database) };
}

function addSession(fixture: Fixture, sessionId: string, state: string, ageDays: number): void {
  fixture.database
    .prepare(
      "INSERT INTO sessions (id, state_status, updated_at) VALUES (?, ?, datetime('now', '-' || ? || ' days'))",
    )
    .run(sessionId, state, ageDays);
}

function addEntryRows(
  fixture: Fixture,
  sessionId: string,
  clientRequestId: string | null,
  count: number,
): void {
  const insert = fixture.database.prepare(
    'INSERT INTO session_entry (id, session_id, user_id, client_request_id, seq, type, timestamp, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (let seq = 0; seq < count; seq += 1) {
    insert.run(
      `${sessionId}-${clientRequestId ?? 'legacy'}-${seq}`,
      sessionId,
      'user-1',
      clientRequestId,
      seq,
      'text.delta',
      1_700_000_000_000 + seq,
      `{"delta":"chunk-${seq}"}`,
    );
  }
}

function addRunEventRows(
  fixture: Fixture,
  sessionId: string,
  clientRequestId: string | null,
  count: number,
): void {
  const insert = fixture.database.prepare(
    'INSERT INTO session_run_events (session_id, user_id, client_request_id, seq, event_type, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (let seq = 0; seq < count; seq += 1) {
    insert.run(sessionId, 'user-1', clientRequestId, seq, 'text_delta', `{"delta":"event-${seq}"}`);
  }
}

function countRows(
  fixture: Fixture,
  table: 'session_entry' | 'session_run_events',
  sessionId: string,
): number {
  const row = fixture.database
    .prepare(`SELECT COUNT(*) AS total FROM ${table} WHERE session_id = ?`)
    .get(sessionId) as { total: number } | undefined;
  return row?.total ?? 0;
}

function readJsonl(filePath: string): Array<Record<string, unknown>> {
  const text = readFileSync(filePath, 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function archiveConfig(overrides: Partial<ArchiveConfig> = {}): ArchiveConfig {
  return {
    afterDays: 30,
    maxSessions: 20,
    archiveDir: join(tempDirs[tempDirs.length - 1] ?? tmpdir(), 'session-log-archive'),
    batchRows: 2,
    batchPauseMs: 0,
    ...overrides,
  };
}

describe('planScopeArchive', () => {
  it('只挑「已终结 + 超期 + 确有过程日志」的会话，且最老的排在前面', () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-old', 'idle', 100);
    addSession(fixture, 'idle-older', 'idle', 200);
    addSession(fixture, 'running-old', 'running', 100);
    addSession(fixture, 'paused-old', 'paused', 100);
    addSession(fixture, 'idle-new', 'idle', 1);
    addSession(fixture, 'idle-empty', 'idle', 100);
    addEntryRows(fixture, 'idle-old', 'req-1', 3);
    addRunEventRows(fixture, 'idle-old', 'req-1', 2);
    addEntryRows(fixture, 'idle-older', 'req-2', 1);
    addEntryRows(fixture, 'running-old', 'req-3', 5);
    addEntryRows(fixture, 'paused-old', 'req-4', 5);
    addEntryRows(fixture, 'idle-new', 'req-5', 5);

    const plan = planScopeArchive(fixture.api, { olderThanDays: 30, maxSessions: 20 });

    expect(plan.sessions.map((entry) => entry.sessionId)).toEqual(['idle-older', 'idle-old']);
    // 只有这两张表里的行才计入；正文表不参与。
    expect(plan.totalRows).toBe(6);
  });

  it('maxSessions 是硬上限，且优先搬最老的会话', () => {
    const fixture = createFixture();
    addSession(fixture, 's-100', 'idle', 100);
    addSession(fixture, 's-200', 'idle', 200);
    addSession(fixture, 's-150', 'idle', 150);
    for (const id of ['s-100', 's-200', 's-150']) addEntryRows(fixture, id, 'req', 1);

    const plan = planScopeArchive(fixture.api, { olderThanDays: 30, maxSessions: 2 });

    expect(plan.sessions.map((entry) => entry.sessionId)).toEqual(['s-200', 's-150']);
  });

  it('olderThanDays=0 表示关闭，不产出任何计划', () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-old', 'idle', 100);
    addEntryRows(fixture, 'idle-old', 'req-1', 5);

    expect(planScopeArchive(fixture.api, { olderThanDays: 0, maxSessions: 20 })).toEqual({
      sessions: [],
      totalRows: 0,
    });
  });
});

describe('archiveSessionLogs', () => {
  it('JSONL 行数等于库内行数，随后库内行被删干净（含分批）', async () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-old', 'idle', 100);
    addEntryRows(fixture, 'idle-old', 'req-1', 5);
    addRunEventRows(fixture, 'idle-old', 'req-1', 3);
    const archiveDir = join(fixture.dir, 'archive');
    mkdirSync(archiveDir, { recursive: true });

    // batchRows=2：5 条 entry + 3 条 run event 都要跨多批，锁住游标分页。
    const result = await archiveSessionLogs(fixture.api, {
      sessionId: 'idle-old',
      archiveDir,
      batchRows: 2,
      batchPauseMs: 0,
    });

    expect(result.writtenRows).toBe(8);
    expect(result.removedRows).toBe(8);
    expect(result.filePath).toBe(join(archiveDir, 'idle-old.jsonl'));

    const lines = readJsonl(result.filePath);
    expect(lines).toHaveLength(8);
    expect(lines.filter((line) => line['table'] === 'session_entry')).toHaveLength(5);
    expect(lines.filter((line) => line['table'] === 'session_run_events')).toHaveLength(3);
    // 载荷字段按表分叉：entry 用 data，run event 用 payload_json + event_type。
    const entryLine = lines.find((line) => line['table'] === 'session_entry');
    expect(entryLine).toMatchObject({ client_request_id: 'req-1', seq: 0 });
    expect(typeof entryLine?.['data']).toBe('string');
    const runEventLine = lines.find((line) => line['table'] === 'session_run_events');
    expect(runEventLine).toMatchObject({ event_type: 'text_delta' });
    expect(typeof runEventLine?.['payload_json']).toBe('string');

    expect(countRows(fixture, 'session_entry', 'idle-old')).toBe(0);
    expect(countRows(fixture, 'session_run_events', 'idle-old')).toBe(0);
    // 临时文件不许留下。
    expect(readdirSync(archiveDir).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('client_request_id IS NULL 的 legacy 行同样归档并删除', async () => {
    // 刻意与裁剪路径不同：`planScopeRowTrim` 永久跳过 NULL scope（按 scope 保留最新 N 条
    // 对它无从下手），归档如果也跳过，这批最老的行就永远删不掉、也永远涨不上去。
    // 内容完整写进 JSONL 之后再删，数据不丢，只是不再占库。
    const fixture = createFixture();
    addSession(fixture, 'idle-old', 'idle', 100);
    addEntryRows(fixture, 'idle-old', null, 4);
    const archiveDir = join(fixture.dir, 'archive');
    mkdirSync(archiveDir, { recursive: true });

    const result = await archiveSessionLogs(fixture.api, {
      sessionId: 'idle-old',
      archiveDir,
      batchRows: 100,
      batchPauseMs: 0,
    });

    expect(result.writtenRows).toBe(4);
    expect(countRows(fixture, 'session_entry', 'idle-old')).toBe(0);
    const lines = readJsonl(result.filePath);
    expect(lines).toHaveLength(4);
    expect(lines.every((line) => line['client_request_id'] === null)).toBe(true);
  });

  it('同名归档文件已存在时按库内容覆盖（上次归档成功但删除失败的残留）', async () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-old', 'idle', 100);
    addEntryRows(fixture, 'idle-old', 'req-1', 2);
    const archiveDir = join(fixture.dir, 'archive');
    mkdirSync(archiveDir, { recursive: true });
    const filePath = join(archiveDir, 'idle-old.jsonl');
    writeFileSync(filePath, '{"table":"stale"}\n', 'utf8');

    const result = await archiveSessionLogs(fixture.api, {
      sessionId: 'idle-old',
      archiveDir,
      batchRows: 100,
      batchPauseMs: 0,
    });

    const lines = readJsonl(result.filePath);
    expect(lines).toHaveLength(2);
    expect(lines.some((line) => line['table'] === 'stale')).toBe(false);
    expect(countRows(fixture, 'session_entry', 'idle-old')).toBe(0);
  });

  it('写文件失败时库内行一行都不动', async () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-old', 'idle', 100);
    addEntryRows(fixture, 'idle-old', 'req-1', 5);
    addRunEventRows(fixture, 'idle-old', 'req-1', 2);
    // 父路径是普通文件 → open 必然 ENOTDIR，等价于「磁盘写不进去」。
    const blocker = join(fixture.dir, 'blocker');
    writeFileSync(blocker, 'not a directory', 'utf8');

    await expect(
      archiveSessionLogs(fixture.api, {
        sessionId: 'idle-old',
        archiveDir: join(blocker, 'archive'),
        batchRows: 100,
        batchPauseMs: 0,
      }),
    ).rejects.toThrow();

    // 这是整个模块的核心不变量：文件没写成，库必须毫发无损。
    expect(countRows(fixture, 'session_entry', 'idle-old')).toBe(5);
    expect(countRows(fixture, 'session_run_events', 'idle-old')).toBe(2);
  });

  it('库内没有行时不留下空文件，也不删任何东西', async () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-old', 'idle', 100);
    const archiveDir = join(fixture.dir, 'archive');
    mkdirSync(archiveDir, { recursive: true });

    const result = await archiveSessionLogs(fixture.api, {
      sessionId: 'idle-old',
      archiveDir,
      batchRows: 100,
      batchPauseMs: 0,
    });

    expect(result.writtenRows).toBe(0);
    expect(result.removedRows).toBe(0);
    expect(existsSync(result.filePath)).toBe(false);
  });
});

describe('runSessionLogArchive', () => {
  it('默认关闭：不建目录、不删行', async () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-old', 'idle', 100);
    addEntryRows(fixture, 'idle-old', 'req-1', 5);
    const dataDir = join(fixture.dir, 'data');

    // 走真实的环境变量解析（空 env）——默认必须是「什么都不做」。
    const config = resolveSessionLogArchiveConfig({}, dataDir);
    expect(config.afterDays).toBe(0);
    await runSessionLogArchive({ api: fixture.api, dataDir, config });

    expect(existsSync(join(dataDir, 'session-log-archive'))).toBe(false);
    expect(countRows(fixture, 'session_entry', 'idle-old')).toBe(5);
  });

  it('开启后归档旧会话、建出归档目录，并留下可核对的文件', async () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-old', 'idle', 100);
    addEntryRows(fixture, 'idle-old', 'req-1', 4);
    addRunEventRows(fixture, 'idle-old', 'req-1', 2);
    const logs: string[] = [];

    await runSessionLogArchive({
      api: fixture.api,
      dataDir: fixture.dir,
      config: archiveConfig({ archiveDir: join(fixture.dir, 'nested', 'archive') }),
      log: (level, message) => logs.push(`${level}:${message}`),
    });

    // mkdirSync 的 recursive 生效：多级目录也能建出来。
    const filePath = join(fixture.dir, 'nested', 'archive', 'idle-old.jsonl');
    expect(readJsonl(filePath)).toHaveLength(6);
    expect(countRows(fixture, 'session_entry', 'idle-old')).toBe(0);
    expect(countRows(fixture, 'session_run_events', 'idle-old')).toBe(0);
    expect(logs.join('\n')).toContain('本轮归档 1 个会话');
  });

  it('running / paused 会话永不归档', async () => {
    const fixture = createFixture();
    addSession(fixture, 'running-old', 'running', 100);
    addSession(fixture, 'paused-old', 'paused', 100);
    addEntryRows(fixture, 'running-old', 'req-1', 5);
    addEntryRows(fixture, 'paused-old', 'req-2', 5);

    await runSessionLogArchive({
      api: fixture.api,
      dataDir: fixture.dir,
      config: archiveConfig({ archiveDir: join(fixture.dir, 'archive') }),
    });

    expect(countRows(fixture, 'session_entry', 'running-old')).toBe(5);
    expect(countRows(fixture, 'session_entry', 'paused-old')).toBe(5);
    expect(existsSync(join(fixture.dir, 'archive', 'running-old.jsonl'))).toBe(false);
    expect(existsSync(join(fixture.dir, 'archive', 'paused-old.jsonl'))).toBe(false);
  });

  it('未超过阈值的会话永不归档', async () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-recent', 'idle', 1);
    addEntryRows(fixture, 'idle-recent', 'req-1', 5);

    await runSessionLogArchive({
      api: fixture.api,
      dataDir: fixture.dir,
      config: archiveConfig({ afterDays: 30, archiveDir: join(fixture.dir, 'archive') }),
    });

    expect(countRows(fixture, 'session_entry', 'idle-recent')).toBe(5);
    expect(existsSync(join(fixture.dir, 'archive', 'idle-recent.jsonl'))).toBe(false);
  });

  it('单个会话失败只告警，不牵连其它会话，库里的行原样保留', async () => {
    const fixture = createFixture();
    addSession(fixture, 'bad-session', 'idle', 200);
    addSession(fixture, 'good-session', 'idle', 100);
    addEntryRows(fixture, 'bad-session', 'req-1', 3);
    addEntryRows(fixture, 'good-session', 'req-2', 3);

    const entries: Array<{ level: string; message: string }> = [];
    const failingApi = {
      ...fixture.api,
      rows: (sql: string, params?: readonly (string | number | null)[]) => {
        // 只让「归档读行」这一步炸（该 SQL 带 archiveRowId），计划阶段的计数照常。
        if (sql.includes('archiveRowId') && params?.[0] === 'bad-session') {
          throw new Error('simulated read failure');
        }
        return fixture.api.rows(sql, params);
      },
    };

    await runSessionLogArchive({
      api: failingApi,
      dataDir: fixture.dir,
      config: archiveConfig({ archiveDir: join(fixture.dir, 'archive') }),
      log: (level, message) => entries.push({ level, message }),
    });

    expect(countRows(fixture, 'session_entry', 'bad-session')).toBe(3);
    expect(countRows(fixture, 'session_entry', 'good-session')).toBe(0);
    const warn = entries.find((entry) => entry.level === 'warn');
    expect(warn?.message).toContain('bad-session');
    expect(warn?.message).toContain('simulated read failure');
  });

  it('查询直接抛错时也不向外抛（永不阻断启动）', async () => {
    const fixture = createFixture();
    const logs: string[] = [];
    const brokenApi = {
      ...fixture.api,
      rows: () => {
        throw new Error('database is locked');
      },
    };

    await expect(
      runSessionLogArchive({
        api: brokenApi,
        dataDir: fixture.dir,
        config: archiveConfig({ archiveDir: join(fixture.dir, 'archive') }),
        log: (_level, message) => logs.push(message),
      }),
    ).resolves.toBeUndefined();

    expect(logs.join('\n')).toContain('database is locked');
  });
});

describe('resolveSessionLogArchiveConfig', () => {
  it('默认关闭、单轮上限 20、目录在数据根目录下', () => {
    const config = resolveSessionLogArchiveConfig({}, '/data/gateway');
    expect(config.afterDays).toBe(0);
    expect(config.maxSessions).toBe(20);
    expect(config.archiveDir).toBe(join('/data/gateway', 'session-log-archive'));
  });

  it('三个环境变量都能覆盖，且 0 仍是 0（不兜底成 30 天）', () => {
    const config = resolveSessionLogArchiveConfig(
      {
        OPENAWORK_DB_ARCHIVE_AFTER_DAYS: '0',
        OPENAWORK_DB_ARCHIVE_MAX_SESSIONS: '5',
        OPENAWORK_DB_ARCHIVE_DIR: '/archive/here',
      },
      '/data/gateway',
    );
    expect(config.afterDays).toBe(0);
    expect(config.maxSessions).toBe(5);
    expect(config.archiveDir).toBe('/archive/here');
  });

  it('非法数值回落默认值，而不是变成 0 或 NaN', () => {
    const config = resolveSessionLogArchiveConfig(
      {
        OPENAWORK_DB_ARCHIVE_AFTER_DAYS: '-5',
        OPENAWORK_DB_ARCHIVE_MAX_SESSIONS: 'abc',
      },
      '/data/gateway',
    );
    expect(config.afterDays).toBe(0);
    expect(config.maxSessions).toBe(20);
  });
});
