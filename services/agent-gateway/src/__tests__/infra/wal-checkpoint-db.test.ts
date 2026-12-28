import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as DbModule from '../../infra/db.js';

const tempDir = mkdtempSync(join(tmpdir(), 'openawork-wal-checkpoint-'));
process.env['DATABASE_URL'] = join(tempDir, 'checkpoint.db');
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  dbModule.sqliteRun(
    'CREATE TABLE IF NOT EXISTS wal_checkpoint_test (id INTEGER PRIMARY KEY, body TEXT)',
  );
});

afterAll(async () => {
  await dbModule.closeDb();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('resolveWalCheckpointIntervalMs', () => {
  it('未配置 / 空白回落默认 1000ms', () => {
    expect(dbModule.resolveWalCheckpointIntervalMs({})).toBe(1000);
    expect(
      dbModule.resolveWalCheckpointIntervalMs({
        OPENAWORK_SQLITE_WAL_CHECKPOINT_INTERVAL_MS: '   ',
      }),
    ).toBe(1000);
  });

  it('0 表示关闭；非法 / 负数回落默认值', () => {
    expect(
      dbModule.resolveWalCheckpointIntervalMs({
        OPENAWORK_SQLITE_WAL_CHECKPOINT_INTERVAL_MS: '0',
      }),
    ).toBe(0);
    expect(
      dbModule.resolveWalCheckpointIntervalMs({
        OPENAWORK_SQLITE_WAL_CHECKPOINT_INTERVAL_MS: '250',
      }),
    ).toBe(250);
    expect(
      dbModule.resolveWalCheckpointIntervalMs({
        OPENAWORK_SQLITE_WAL_CHECKPOINT_INTERVAL_MS: '-5',
      }),
    ).toBe(1000);
    expect(
      dbModule.resolveWalCheckpointIntervalMs({
        OPENAWORK_SQLITE_WAL_CHECKPOINT_INTERVAL_MS: 'abc',
      }),
    ).toBe(1000);
  });
});

describe('startPeriodicWalCheckpoint', () => {
  it('interval = 0 时不启动调度', () => {
    const prepareSpy = vi.spyOn(dbModule.db, 'prepare');
    const handle = dbModule.startPeriodicWalCheckpoint({
      OPENAWORK_SQLITE_WAL_CHECKPOINT_INTERVAL_MS: '0',
    });
    expect(prepareSpy).not.toHaveBeenCalled();
    handle.stop();
    prepareSpy.mockRestore();
  });

  it('WAL 模式按间隔执行 PASSIVE checkpoint，stop 后不再调用', async () => {
    const journal = dbModule.sqliteGet<{ journal_mode: string }>('PRAGMA journal_mode');
    expect(journal?.journal_mode?.toLowerCase()).toBe('wal');

    const prepareSpy = vi.spyOn(dbModule.db, 'prepare');
    const handle = dbModule.startPeriodicWalCheckpoint({
      OPENAWORK_SQLITE_WAL_CHECKPOINT_INTERVAL_MS: '15',
    });
    dbModule.sqliteRun('INSERT INTO wal_checkpoint_test (body) VALUES (?)', ['hello']);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const watchdogCalls = () =>
      prepareSpy.mock.calls.filter(([sql]) => sql === 'PRAGMA wal_checkpoint(PASSIVE)').length;
    expect(watchdogCalls()).toBeGreaterThan(0);

    handle.stop();
    const afterStop = watchdogCalls();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(watchdogCalls()).toBe(afterStop);
    prepareSpy.mockRestore();
  });
});
