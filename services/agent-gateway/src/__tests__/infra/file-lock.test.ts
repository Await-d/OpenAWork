import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DataDirLockError,
  __resetFileLockForTesting,
  acquireDataDirLock,
  type DataDirLockRecord,
} from '../../infra/file-lock.js';

const OWN_HOST = 'test-host';
const OWN_PID = 4242;

let dataDir: string;
let lockPath: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'openawork-lock-'));
  lockPath = join(dataDir, 'gateway.lock');
  __resetFileLockForTesting();
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  __resetFileLockForTesting();
});

function writeLock(record: DataDirLockRecord, ageMs = 0): void {
  writeFileSync(lockPath, `${JSON.stringify(record)}\n`);
  if (ageMs > 0) {
    const seconds = (Date.now() - ageMs) / 1000;
    utimesSync(lockPath, seconds, seconds);
  }
}

function readLock(): DataDirLockRecord {
  return JSON.parse(readFileSync(lockPath, 'utf8')) as DataDirLockRecord;
}

describe('acquire / release 往返', () => {
  it('取得锁后写入本进程记录，释放后文件消失', async () => {
    const lock = await acquireDataDirLock(dataDir, { host: OWN_HOST, pid: OWN_PID });

    expect(lock.path).toBe(lockPath);
    expect(existsSync(lockPath)).toBe(true);
    const record = readLock();
    expect(record.pid).toBe(OWN_PID);
    expect(record.host).toBe(OWN_HOST);
    expect(record.startedAt.length).toBeGreaterThan(0);
    expect(record.instanceId?.length).toBeGreaterThan(0);

    await lock.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it('release 幂等（重复调用不抛错）', async () => {
    const lock = await acquireDataDirLock(dataDir, { host: OWN_HOST, pid: OWN_PID });
    await lock.release();
    await lock.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it('数据目录不存在时自动创建（首次启动 / 刚改过配置）', async () => {
    const nested = join(dataDir, 'a', 'b');
    const lock = await acquireDataDirLock(nested, { host: OWN_HOST, pid: OWN_PID });
    expect(existsSync(join(nested, 'gateway.lock'))).toBe(true);
    await lock.release();
  });
});

describe('占用与报错', () => {
  it('同进程重复取锁立即失败，并指明持有者', async () => {
    const lock = await acquireDataDirLock(dataDir, { host: OWN_HOST, pid: OWN_PID });

    await expect(
      acquireDataDirLock(dataDir, { host: OWN_HOST, pid: OWN_PID, waitMs: 500 }),
    ).rejects.toThrow(/本进程已持有数据目录锁/);
    await expect(
      acquireDataDirLock(dataDir, { host: OWN_HOST, pid: OWN_PID, waitMs: 500 }),
    ).rejects.toThrow(new RegExp(`pid=${OWN_PID} @ ${OWN_HOST}`));

    await lock.release();
  });

  it('锁被另一个存活进程占用时失败，消息里带对方 pid 与主机', async () => {
    writeLock({ pid: 9999, host: OWN_HOST, startedAt: new Date().toISOString() });

    const error = await acquireDataDirLock(dataDir, {
      host: OWN_HOST,
      pid: OWN_PID,
      waitMs: 80,
      retryIntervalMs: 10,
      isProcessAlive: () => true,
    }).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(DataDirLockError);
    const lockError = error as DataDirLockError;
    expect(lockError.message).toContain('pid=9999');
    expect(lockError.message).toContain(OWN_HOST);
    expect(lockError.message).toContain(lockPath);
    expect(lockError.holder?.pid).toBe(9999);
    // 对方的锁必须原样保留。
    expect(readLock().pid).toBe(9999);
  });

  it('等待预算耗尽时有界返回（不会无限等）', async () => {
    writeLock({ pid: 9999, host: OWN_HOST, startedAt: new Date().toISOString() });
    const startedAt = Date.now();

    await expect(
      acquireDataDirLock(dataDir, {
        host: OWN_HOST,
        pid: OWN_PID,
        waitMs: 80,
        retryIntervalMs: 10,
        isProcessAlive: () => true,
      }),
    ).rejects.toThrow(/无法在 80ms 内取得数据目录锁/);

    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(60);
    expect(elapsed).toBeLessThan(2_000);
  });
});

describe('陈旧锁接管', () => {
  it('同主机且 pid 已死 → 接管', async () => {
    writeLock({ pid: 9999, host: OWN_HOST, startedAt: new Date().toISOString() });

    const lock = await acquireDataDirLock(dataDir, {
      host: OWN_HOST,
      pid: OWN_PID,
      waitMs: 500,
      retryIntervalMs: 10,
      isProcessAlive: () => false,
    });

    expect(readLock().pid).toBe(OWN_PID);
    await lock.release();
  });

  it('同主机但 pid 仍存活 → 不接管（哪怕文件很旧）', async () => {
    writeLock({ pid: 9999, host: OWN_HOST, startedAt: new Date().toISOString() }, 60 * 60 * 1_000);

    await expect(
      acquireDataDirLock(dataDir, {
        host: OWN_HOST,
        pid: OWN_PID,
        waitMs: 80,
        retryIntervalMs: 10,
        isProcessAlive: () => true,
      }),
    ).rejects.toThrow(DataDirLockError);

    expect(readLock().pid).toBe(9999);
  });

  it('外来主机 + 旧文件 → 接管', async () => {
    writeLock(
      { pid: 9999, host: 'other-host', startedAt: new Date().toISOString() },
      11 * 60 * 1_000,
    );

    const lock = await acquireDataDirLock(dataDir, {
      host: OWN_HOST,
      pid: OWN_PID,
      waitMs: 500,
      retryIntervalMs: 10,
      // 外来主机的 pid 探活无意义，即便探活说「活着」也必须按年龄接管。
      isProcessAlive: () => true,
    });

    expect(readLock().host).toBe(OWN_HOST);
    await lock.release();
  });

  it('外来主机 + 新文件 → 不接管', async () => {
    writeLock({ pid: 9999, host: 'other-host', startedAt: new Date().toISOString() });

    await expect(
      acquireDataDirLock(dataDir, {
        host: OWN_HOST,
        pid: OWN_PID,
        waitMs: 80,
        retryIntervalMs: 10,
      }),
    ).rejects.toThrow(/pid=9999 @ other-host/);

    const record = readLock();
    expect(record.host).toBe('other-host');
    expect(record.pid).toBe(9999);
  });

  it('锁文件内容不可解析 + 超过陈旧阈值 → 接管（崩溃残留的空锁不能永久挡住启动）', async () => {
    writeFileSync(lockPath, '');
    const seconds = (Date.now() - 11 * 60 * 1_000) / 1000;
    utimesSync(lockPath, seconds, seconds);

    const lock = await acquireDataDirLock(dataDir, {
      host: OWN_HOST,
      pid: OWN_PID,
      waitMs: 500,
      retryIntervalMs: 10,
    });

    expect(readLock().pid).toBe(OWN_PID);
    await lock.release();
  });

  it('锁文件内容不可解析但很新 → 不接管（可能是对端刚创建还没写完）', async () => {
    writeFileSync(lockPath, '');

    await expect(
      acquireDataDirLock(dataDir, {
        host: OWN_HOST,
        pid: OWN_PID,
        waitMs: 80,
        retryIntervalMs: 10,
      }),
    ).rejects.toThrow(/未知持有者/);
  });
});

describe('同进程热重载残留锁（bun --watch）', () => {
  it('同 pid 同 host 但 instanceId 不同 → 视为上一代模块实例残留并接管', async () => {
    writeLock({
      pid: OWN_PID,
      host: OWN_HOST,
      startedAt: new Date().toISOString(),
      instanceId: 'previous-module-instance',
    });

    const lock = await acquireDataDirLock(dataDir, {
      host: OWN_HOST,
      pid: OWN_PID,
      instanceId: 'current-module-instance',
      waitMs: 500,
      retryIntervalMs: 10,
      // 同一进程当然「活着」，不能依赖 pid 探活来判陈旧。
      isProcessAlive: () => true,
    });

    expect(readLock().instanceId).toBe('current-module-instance');
    await lock.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it('旧版本写出的无 instanceId 锁文件（同 pid 同 host）→ 同样接管', async () => {
    writeLock({ pid: OWN_PID, host: OWN_HOST, startedAt: new Date().toISOString() });

    const lock = await acquireDataDirLock(dataDir, {
      host: OWN_HOST,
      pid: OWN_PID,
      instanceId: 'current-module-instance',
      waitMs: 500,
      retryIntervalMs: 10,
      isProcessAlive: () => true,
    });

    expect(readLock().instanceId).toBe('current-module-instance');
    await lock.release();
  });

  it('同 pid 同 host 且 instanceId 相同 → 不接管（仍按存活占用处理）', async () => {
    writeLock({
      pid: OWN_PID,
      host: OWN_HOST,
      startedAt: new Date().toISOString(),
      instanceId: 'same-module-instance',
    });

    await expect(
      acquireDataDirLock(dataDir, {
        host: OWN_HOST,
        pid: OWN_PID,
        instanceId: 'same-module-instance',
        waitMs: 80,
        retryIntervalMs: 10,
        isProcessAlive: () => true,
      }),
    ).rejects.toThrow(DataDirLockError);

    expect(readLock().instanceId).toBe('same-module-instance');
  });
});

describe('release 的所有权校验', () => {
  it('锁已被同 pid 同 host 的新模块实例接管时不删除对方的锁', async () => {
    const lock = await acquireDataDirLock(dataDir, {
      host: OWN_HOST,
      pid: OWN_PID,
      instanceId: 'old-module-instance',
    });
    writeLock({
      pid: OWN_PID,
      host: OWN_HOST,
      startedAt: new Date().toISOString(),
      instanceId: 'new-module-instance',
    });

    await lock.release();

    expect(existsSync(lockPath)).toBe(true);
    expect(readLock().instanceId).toBe('new-module-instance');
  });

  it('锁已被别人接管时不删除对方的锁', async () => {
    const lock = await acquireDataDirLock(dataDir, { host: OWN_HOST, pid: OWN_PID });
    writeLock({ pid: 7777, host: 'other-host', startedAt: new Date().toISOString() });

    await lock.release();

    expect(existsSync(lockPath)).toBe(true);
    expect(readLock().pid).toBe(7777);
  });

  it('锁文件已被删除时 release 不抛错', async () => {
    const lock = await acquireDataDirLock(dataDir, { host: OWN_HOST, pid: OWN_PID });
    rmSync(lockPath, { force: true });

    await expect(lock.release()).resolves.toBeUndefined();
  });

  it('释放后同一进程可以重新取锁', async () => {
    const first = await acquireDataDirLock(dataDir, { host: OWN_HOST, pid: OWN_PID });
    await first.release();

    const second = await acquireDataDirLock(dataDir, { host: OWN_HOST, pid: OWN_PID });
    expect(readLock().pid).toBe(OWN_PID);
    await second.release();
  });
});
