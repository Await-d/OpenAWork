/**
 * 启动期库维护的契约。
 *
 * 锁三件事（都是不可放宽的安全边界）：
 *   1. **保留最新**：每个 scope 按 `seq` 删最旧、留最新 N 条；反了就是删掉重放缓冲。
 *   2. **不碰活会话 / NULL scope**：running / paused 的重放缓冲与 legacy 行一行不动。
 *   3. **VACUUM 只在「积压已清空 + 过阈值」时跑**：否则每次启动都重建一次库。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createMaintenanceApi,
  planScopeRowTrim,
  readVacuumStats,
  resolveDbMaintenanceConfig,
  runStartupDatabaseMaintenance,
  trimScopeRowExcess,
  vacuumDatabase,
  type DbMaintenanceConfig,
  type MaintenanceTarget,
  type VacuumStats,
} from '../../infra/db-maintenance.js';

const ENTRY_TARGET: MaintenanceTarget = {
  label: 'session_entry',
  table: 'session_entry',
};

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
  dbPath: string;
  api: ReturnType<typeof createMaintenanceApi>;
}

function createFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'openawork-db-maint-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'openAwork.db');
  const database = new DatabaseSync(dbPath);
  openDbs.push(database);
  database.exec('PRAGMA journal_mode=WAL');
  database.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      state_status TEXT NOT NULL
    );
    CREATE TABLE session_entry (
      id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      user_id TEXT,
      client_request_id TEXT,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      data TEXT NOT NULL
    );
    CREATE INDEX idx_session_entry_scope
      ON session_entry(session_id, client_request_id, seq);
    CREATE TABLE session_run_events (
      id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      user_id TEXT,
      client_request_id TEXT,
      seq INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX idx_session_run_events_scope
      ON session_run_events(session_id, client_request_id, seq);
  `);
  return { database, dbPath, api: createMaintenanceApi(database) };
}

function addSession(fixture: Fixture, sessionId: string, state: string): void {
  fixture.database
    .prepare('INSERT INTO sessions (id, state_status) VALUES (?, ?)')
    .run(sessionId, state);
}

function addEntryRows(
  fixture: Fixture,
  sessionId: string,
  clientRequestId: string | null,
  count: number,
  dataSize = 200,
): void {
  const insert = fixture.database.prepare(
    'INSERT INTO session_entry (id, session_id, user_id, client_request_id, seq, type, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  for (let seq = 0; seq < count; seq += 1) {
    insert.run(
      `${sessionId}-${clientRequestId ?? 'legacy'}-${seq}`,
      sessionId,
      'user-1',
      clientRequestId,
      seq,
      'text.delta',
      'x'.repeat(dataSize),
    );
  }
}

/**
 * 取某个 scope 的 seq 序列。
 *
 * `clientRequestId === undefined` 表示不按 scope 过滤；传 `null` 表示 legacy 行。
 * 不区分 scope 会把同一会话的多个 scope 混在一起，断言就会看不出「删了哪一段」。
 */
function sequenceOf(
  fixture: Fixture,
  sessionId: string,
  clientRequestId?: string | null,
): number[] {
  const rows =
    clientRequestId === undefined
      ? (fixture.database
          .prepare('SELECT seq FROM session_entry WHERE session_id = ? ORDER BY seq ASC')
          .all(sessionId) as Array<{ seq: number }>)
      : (fixture.database
          .prepare(
            'SELECT seq FROM session_entry WHERE session_id = ? AND client_request_id IS ? ORDER BY seq ASC',
          )
          .all(sessionId, clientRequestId) as Array<{ seq: number }>);
  return rows.map((row) => row.seq);
}

function maintenanceConfig(overrides: Partial<DbMaintenanceConfig> = {}): DbMaintenanceConfig {
  return {
    ...resolveDbMaintenanceConfig({}),
    batchRows: 100,
    batchPauseMs: 0,
    ...overrides,
  };
}

describe('planScopeRowTrim', () => {
  it('只挑「已终结会话 + 超过 N 条」的 scope，且算清待删行数', () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-session', 'idle');
    addSession(fixture, 'running-session', 'running');
    addEntryRows(fixture, 'idle-session', 'req-1', 5);
    addEntryRows(fixture, 'running-session', 'req-2', 5);

    const plan = planScopeRowTrim(fixture.api, ENTRY_TARGET, 2);

    expect(plan.scopes).toHaveLength(1);
    expect(plan.scopes[0]?.sessionId).toBe('idle-session');
    expect(plan.excessRows).toBe(3);
  });

  it('maxRowsPerScope=0 表示不裁剪', () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-session', 'idle');
    addEntryRows(fixture, 'idle-session', 'req-1', 5);

    expect(planScopeRowTrim(fixture.api, ENTRY_TARGET, 0).scopes).toEqual([]);
  });
});

describe('trimScopeRowExcess', () => {
  it('按 seq 删最旧、保留最新 N 条，且不碰活会话与 legacy 行', async () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-session', 'idle');
    addSession(fixture, 'paused-session', 'paused');
    addEntryRows(fixture, 'idle-session', 'req-1', 5);
    addEntryRows(fixture, 'paused-session', 'req-2', 5);
    addEntryRows(fixture, 'idle-session', null, 5);

    const plan = planScopeRowTrim(fixture.api, ENTRY_TARGET, 2);
    const result = await trimScopeRowExcess(fixture.api, ENTRY_TARGET, {
      scopes: plan.scopes,
      maxRowsPerScope: 2,
      maxTrimRows: 0,
      batchRows: 100,
      batchPauseMs: 0,
    });

    expect(result.deleted).toBe(3);
    expect(result.budgetExhausted).toBe(false);
    // 保留的是最后两条（seq 3 / 4），不是最旧的两条。
    expect(sequenceOf(fixture, 'idle-session', 'req-1')).toEqual([3, 4]);
    // paused 会话：5 条原样。
    expect(sequenceOf(fixture, 'paused-session', 'req-2')).toHaveLength(5);
    // legacy（client_request_id IS NULL）：5 条原样。
    expect(sequenceOf(fixture, 'idle-session', null)).toHaveLength(5);
  });

  it('行数预算耗尽即停，并报告剩余 scope', async () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-session', 'idle');
    addEntryRows(fixture, 'idle-session', 'req-1', 10);

    const plan = planScopeRowTrim(fixture.api, ENTRY_TARGET, 2);
    const result = await trimScopeRowExcess(fixture.api, ENTRY_TARGET, {
      scopes: plan.scopes,
      maxRowsPerScope: 2,
      maxTrimRows: 2,
      batchRows: 100,
      batchPauseMs: 0,
    });

    expect(result.deleted).toBe(2);
    expect(result.budgetExhausted).toBe(true);
    expect(result.remainingScopes).toBe(1);
    expect(sequenceOf(fixture, 'idle-session')).toHaveLength(8);
  });

  it('幂等：再跑一次不产生额外删除', async () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-session', 'idle');
    addEntryRows(fixture, 'idle-session', 'req-1', 6);

    const first = await trimScopeRowExcess(fixture.api, ENTRY_TARGET, {
      scopes: planScopeRowTrim(fixture.api, ENTRY_TARGET, 2).scopes,
      maxRowsPerScope: 2,
      maxTrimRows: 0,
      batchRows: 100,
      batchPauseMs: 0,
    });
    const second = await trimScopeRowExcess(fixture.api, ENTRY_TARGET, {
      scopes: planScopeRowTrim(fixture.api, ENTRY_TARGET, 2).scopes,
      maxRowsPerScope: 2,
      maxTrimRows: 0,
      batchRows: 100,
      batchPauseMs: 0,
    });

    expect(first.deleted).toBe(4);
    expect(second.deleted).toBe(0);
    expect(second.budgetExhausted).toBe(false);
  });
});

describe('runStartupDatabaseMaintenance', () => {
  it('裁剪完成后按阈值 VACUUM，freelist 归零', async () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-session', 'idle');
    addEntryRows(fixture, 'idle-session', 'req-1', 200);
    // 制造足够多的空闲页：删掉 190 行后 freelist 才够明显。
    const before = readVacuumStats(fixture.api);
    expect(before.freelistPages).toBe(0);

    const logs: string[] = [];
    await runStartupDatabaseMaintenance({
      api: fixture.api,
      dbPath: fixture.dbPath,
      config: maintenanceConfig({
        maxRowsPerScope: 10,
        maxTrimRowsPerRun: 0,
        vacuumMinFreelistRatio: 0,
        vacuumMinFreelistBytes: 0,
      }),
      log: (_level, message) => logs.push(message),
    });

    const after = readVacuumStats(fixture.api);
    expect(after.freelistPages).toBe(0);
    expect(after.pageCount).toBeLessThan(before.pageCount);
    expect(sequenceOf(fixture, 'idle-session')).toHaveLength(10);
    expect(logs.join('\n')).toContain('VACUUM 完成');
  });

  it('VACUUM 完成后截断 WAL（否则省下的空间被 WAL 吃掉）', async () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-session', 'idle');
    addEntryRows(fixture, 'idle-session', 'req-1', 400, 600);

    // VACUUM 会把整库重写进 WAL，而 checkpoint 后 WAL **文件不缩小**（默认
    // journal_size_limit=-1）。实测 8GB 库 → 7.96GB WAL，磁盘几乎没释放。
    // 这里锁住「VACUUM 之后必须显式 TRUNCATE」这条收口。
    // 两个动作走不同入口（VACUUM 走 exec、TRUNCATE 走 first 取返回值），
    // 所以顺序要用 invocationCallOrder 跨 spy 比较，不能各自 findIndex。
    const execSpy = vi.spyOn(fixture.api, 'exec');
    const firstSpy = vi.spyOn(fixture.api, 'first');
    await runStartupDatabaseMaintenance({
      api: fixture.api,
      dbPath: fixture.dbPath,
      config: maintenanceConfig({
        maxRowsPerScope: 25,
        maxTrimRowsPerRun: 0,
        vacuumMinFreelistRatio: 0,
        vacuumMinFreelistBytes: 0,
      }),
    });

    const vacuumIndex = execSpy.mock.calls.findIndex(([sql]) => String(sql) === 'VACUUM');
    const truncateIndex = firstSpy.mock.calls.findIndex(([sql]) =>
      String(sql).includes('wal_checkpoint(TRUNCATE)'),
    );
    expect(vacuumIndex).toBeGreaterThanOrEqual(0);
    expect(truncateIndex).toBeGreaterThanOrEqual(0);
    expect(execSpy.mock.invocationCallOrder[vacuumIndex]).toBeLessThan(
      firstSpy.mock.invocationCallOrder[truncateIndex] ?? Number.POSITIVE_INFINITY,
    );
  });

  it('本轮仍有积压时跳过 VACUUM（留给下次启动）', async () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-session', 'idle');
    addEntryRows(fixture, 'idle-session', 'req-1', 50);

    const logs: string[] = [];
    await runStartupDatabaseMaintenance({
      api: fixture.api,
      dbPath: fixture.dbPath,
      config: maintenanceConfig({
        maxRowsPerScope: 10,
        maxTrimRowsPerRun: 1,
        vacuumMinFreelistRatio: 0,
        vacuumMinFreelistBytes: 0,
      }),
      log: (_level, message) => logs.push(message),
    });

    expect(logs.join('\n')).toContain('跳过 VACUUM');
    expect(sequenceOf(fixture, 'idle-session')).toHaveLength(49);
  });

  it('freelist 未达阈值时不 VACUUM', async () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-session', 'idle');
    // 1200 行 × 600 字符：删到只剩 25 行后会释放出足够多的整页。
    addEntryRows(fixture, 'idle-session', 'req-1', 1200, 600);

    const logs: string[] = [];
    await runStartupDatabaseMaintenance({
      api: fixture.api,
      dbPath: fixture.dbPath,
      config: maintenanceConfig({
        maxRowsPerScope: 25,
        maxTrimRowsPerRun: 0,
        // 用绝对体量门槛挡住：小库的 freelist 占比很高（接近 100%），占比门槛挡不住。
        vacuumMinFreelistRatio: 0,
        vacuumMinFreelistBytes: 10 * 1024 * 1024 * 1024,
      }),
      log: (_level, message) => logs.push(message),
    });

    expect(readVacuumStats(fixture.api).freelistPages).toBeGreaterThan(0);
    expect(logs.join('\n')).toContain('未达 VACUUM 阈值');
    expect(sequenceOf(fixture, 'idle-session')).toHaveLength(25);
  });

  it('磁盘余量不足时跳过 VACUUM，并说清后果与差额', async () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-session', 'idle');
    addEntryRows(fixture, 'idle-session', 'req-1', 1200, 600);

    const entries: Array<{ level: string; message: string; fields?: unknown }> = [];
    await runStartupDatabaseMaintenance({
      api: fixture.api,
      dbPath: fixture.dbPath,
      config: maintenanceConfig({
        maxRowsPerScope: 25,
        maxTrimRowsPerRun: 0,
        vacuumMinFreelistRatio: 0,
        vacuumMinFreelistBytes: 0,
      }),
      // 注入「只剩 1 字节」：真实文件系统造不出这个环境，而这条路径的后果最重
      // （库停在峰值 → 下次更新因备份空间不足失败），必须有覆盖。
      // 注意不能注入「1MB」——小测试库的 required 只有几百 KB，那样会被判成空间充足。
      readAvailableBytes: () => 1,
      log: (level, message, fields) => entries.push({ level, message, fields }),
    });

    // 没有真的 VACUUM：freelist 原样保留
    expect(readVacuumStats(fixture.api).freelistPages).toBeGreaterThan(0);
    const skip = entries.find((entry) => entry.message.includes('跳过 VACUUM'));
    expect(skip?.level).toBe('warn');
    // 三句话缺一不可：差多少、后果是什么、怎么修。只报「空间不足」等于把问题丢回去。
    expect(skip?.message).toContain('差 ');
    expect(skip?.message).toContain('下一次更新很可能因空间不足失败');
    expect(skip?.message).toContain('腾出至少');
    expect(skip?.fields).toMatchObject({
      availableBytes: 1,
      shortfallBytes: expect.any(Number),
      freelistBytes: expect.any(Number),
    });
  });

  it('读不到文件系统信息时不拦截 VACUUM', async () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-session', 'idle');
    addEntryRows(fixture, 'idle-session', 'req-1', 400, 600);

    const logs: string[] = [];
    await runStartupDatabaseMaintenance({
      api: fixture.api,
      dbPath: fixture.dbPath,
      config: maintenanceConfig({
        maxRowsPerScope: 25,
        maxTrimRowsPerRun: 0,
        vacuumMinFreelistRatio: 0,
        vacuumMinFreelistBytes: 0,
      }),
      // statfs 失败（权限 / 网络盘）时不能因此永远不回收：宁可试一次。
      readAvailableBytes: () => null,
      log: (_level, message) => logs.push(message),
    });

    expect(logs.join('\n')).toContain('VACUUM 完成');
    expect(readVacuumStats(fixture.api).freelistPages).toBe(0);
  });

  it('维护关闭时一行都不动', async () => {
    const fixture = createFixture();
    addSession(fixture, 'idle-session', 'idle');
    addEntryRows(fixture, 'idle-session', 'req-1', 20);

    await runStartupDatabaseMaintenance({
      api: fixture.api,
      dbPath: fixture.dbPath,
      config: maintenanceConfig({ enabled: false, maxRowsPerScope: 2 }),
    });

    expect(sequenceOf(fixture, 'idle-session')).toHaveLength(20);
  });
});

describe('vacuumDatabase', () => {
  const stats: VacuumStats = {
    pageCount: 1000,
    pageSize: 4096,
    freelistPages: 600,
    freelistBytes: 600 * 4096,
    freelistRatio: 0.6,
    estimatedFinalBytes: 400 * 4096,
  };
  const requiredBytes = Math.ceil(400 * 4096 * 1.2);

  function createApi(executed: string[]): ReturnType<typeof createMaintenanceApi> {
    return {
      rows: () => [],
      first: () => undefined,
      exec: (sql) => {
        executed.push(sql);
      },
      run: () => 0,
    };
  }

  it('空间不足时返回差额，且不执行 VACUUM', () => {
    const executed: string[] = [];
    const result = vacuumDatabase(createApi(executed), {
      dbPath: '/tmp/openAwork.db',
      stats,
      freeSpaceFactor: 1.2,
      readAvailable: () => 1024 * 1024,
    });

    expect(result.vacuumed).toBe(false);
    expect(result.availableBytes).toBe(1024 * 1024);
    expect(result.requiredBytes).toBe(requiredBytes);
    expect(result.shortfallBytes).toBe(requiredBytes - 1024 * 1024);
    expect(result.reason).toContain('差 ');
    expect(executed).not.toContain('VACUUM');
  });

  it('空间充足时执行 VACUUM 并带上需求值', () => {
    const executed: string[] = [];
    const result = vacuumDatabase(createApi(executed), {
      dbPath: '/tmp/openAwork.db',
      stats,
      freeSpaceFactor: 1.2,
      readAvailable: () => requiredBytes + 1,
    });

    expect(result.vacuumed).toBe(true);
    expect(result.requiredBytes).toBe(requiredBytes);
    expect(result.shortfallBytes).toBeUndefined();
    expect(executed).toContain('VACUUM');
  });

  it('恰好等于需求时执行（边界值不拦截）', () => {
    const executed: string[] = [];
    const result = vacuumDatabase(createApi(executed), {
      dbPath: '/tmp/openAwork.db',
      stats,
      freeSpaceFactor: 1.2,
      readAvailable: () => requiredBytes,
    });

    expect(result.vacuumed).toBe(true);
    expect(executed).toContain('VACUUM');
  });

  it('读不到可用空间（null）时不拦截', () => {
    const executed: string[] = [];
    const result = vacuumDatabase(createApi(executed), {
      dbPath: '/tmp/openAwork.db',
      stats,
      freeSpaceFactor: 1.2,
      readAvailable: () => null,
    });

    expect(result.vacuumed).toBe(true);
    expect(executed).toContain('VACUUM');
  });
});

describe('resolveDbMaintenanceConfig', () => {
  it('默认启用、每 scope 保留 2000 条', () => {
    const config = resolveDbMaintenanceConfig({});
    expect(config.enabled).toBe(true);
    expect(config.maxRowsPerScope).toBe(2000);
    expect(config.vacuumMinFreelistBytes).toBe(256 * 1024 * 1024);
  });

  it('OPENAWORK_DB_MAINTENANCE=off/0/false 都关闭', () => {
    for (const value of ['off', '0', 'false', 'OFF']) {
      expect(resolveDbMaintenanceConfig({ OPENAWORK_DB_MAINTENANCE: value }).enabled).toBe(false);
    }
  });

  it('非法数值回落默认值，而不是变成 0 或 NaN', () => {
    const config = resolveDbMaintenanceConfig({
      OPENAWORK_DB_MAX_ROWS_PER_SCOPE: 'abc',
      OPENAWORK_DB_VACUUM_MIN_FREELIST_RATIO: '2',
      OPENAWORK_DB_VACUUM_MIN_FREELIST_MB: '-1',
    });
    expect(config.maxRowsPerScope).toBe(2000);
    expect(config.vacuumMinFreelistRatio).toBe(0.15);
    expect(config.vacuumMinFreelistBytes).toBe(256 * 1024 * 1024);
  });

  it('0 是合法值（表示关闭对应阶段）', () => {
    const config = resolveDbMaintenanceConfig({
      OPENAWORK_DB_MAX_ROWS_PER_SCOPE: '0',
      OPENAWORK_DB_TRIM_MAX_ROWS_PER_RUN: '0',
    });
    expect(config.maxRowsPerScope).toBe(0);
    expect(config.maxTrimRowsPerRun).toBe(0);
  });
});
