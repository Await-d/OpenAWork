import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isDbClosed } from '../../infra/db.js';
import {
  clearBootstrapConfig,
  readBootstrapConfig,
  resetBootstrapConfigCacheForTesting,
} from '../../infra/gateway-bootstrap-config.js';
import {
  executeStorageMigration,
  executeStorageRollback,
  planStorageRollback,
  StorageMigrationError,
} from '../../system/storage-migration.js';

/**
 * 迁移 / 回滚的**真实演练**（真磁盘、真 SQLite）。
 *
 * 校验层的用例只覆盖「拒绝理由」，而真正会丢数据的形态全在成功路径上：拷贝漏文件、
 * `VACUUM INTO` 目标已存在、回滚把旧库覆盖成空文件、bootstrap 记错来路。这些只有真跑
 * 一遍才看得见，所以这里不 mock 文件系统。
 *
 * 覆盖的三条链路：
 * 1. 迁移：文件逐项到位 + 数据库快照可打开 + bootstrap 记住来路；
 * 2. 回滚：反向同步把迁移后的增量带回旧目录 + 旧库改名保留 + 配置指回旧目录；
 * 3. 回滚的拒绝路径（没有来路 / 来路已消失 / 与当前目录相同）。
 */

const originalBootstrapPath = process.env['OPENAWORK_BOOTSTRAP_PATH'];
const originalDataDir = process.env['OPENAWORK_DATA_DIR'];
const originalDatabasePath = process.env['OPENAWORK_DATABASE_PATH'];
const originalLegacyDatabaseUrl = process.env['DATABASE_URL'];

let root = '';
let sourceDir = '';
let targetDir = '';

/** 演练用的小目录树：普通文件 + 子目录 + 一个「产物」二进制文件。 */
function seedSourceTree(dir: string): void {
  writeFileSync(join(dir, 'openAwork.db'), 'db-placeholder', 'utf8');
  writeFileSync(join(dir, 'note.txt'), 'hello migration', 'utf8');
  mkdirSync(join(dir, 'artifacts'), { recursive: true });
  writeFileSync(join(dir, 'artifacts', 'image.bin'), Buffer.from([1, 2, 3, 4, 5]));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'openawork-migrate-roundtrip-'));
  sourceDir = join(root, 'data');
  targetDir = join(root, 'target');
  mkdirSync(sourceDir, { recursive: true });
  seedSourceTree(sourceDir);

  process.env['OPENAWORK_BOOTSTRAP_PATH'] = join(root, 'gateway-bootstrap.json');
  process.env['OPENAWORK_DATA_DIR'] = sourceDir;
  // 刻意**不**设 `OPENAWORK_DATABASE_PATH`：显式指定时迁移与回滚都会以
  // `explicit-database-path` 拒绝（数据库不跟着目录走），那条拒绝由
  // storage-migration.test.ts 覆盖。这里要演练的是「数据库跟着目录走」的正常路径。
  delete process.env['OPENAWORK_DATABASE_PATH'];
  delete process.env['DATABASE_URL'];
  resetBootstrapConfigCacheForTesting();
});

afterEach(() => {
  clearBootstrapConfig();
  rmSync(root, { recursive: true, force: true });
  const restore = (key: string, value: string | undefined): void => {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  };
  restore('OPENAWORK_BOOTSTRAP_PATH', originalBootstrapPath);
  restore('OPENAWORK_DATA_DIR', originalDataDir);
  restore('OPENAWORK_DATABASE_PATH', originalDatabasePath);
  restore('DATABASE_URL', originalLegacyDatabaseUrl);
  resetBootstrapConfigCacheForTesting();
});

describe('迁移 → 回滚 完整往返', () => {
  it('迁移后目标目录内容完整，bootstrap 记住来路', async () => {
    const result = await executeStorageMigration(targetDir);

    expect(result.from).toBe(sourceDir);
    expect(result.to).toBe(targetDir);
    expect(result.restartRequired).toBe(true);
    expect(result.previousDirRetained).toBe(true);
    // 普通文件 + 子目录里的文件都要到。
    expect(existsSync(join(targetDir, 'note.txt'))).toBe(true);
    expect(existsSync(join(targetDir, 'artifacts', 'image.bin'))).toBe(true);
    expect(statSync(join(targetDir, 'artifacts', 'image.bin')).size).toBe(5);

    // 数据库快照：有连接时 `VACUUM INTO` 一定产出非空文件。
    if (!isDbClosed()) {
      expect(existsSync(join(targetDir, 'openAwork.db'))).toBe(true);
      expect(statSync(join(targetDir, 'openAwork.db')).size).toBeGreaterThan(0);
    }

    // 旧目录**不得**被删（回滚点）。
    expect(existsSync(join(sourceDir, 'note.txt'))).toBe(true);

    const bootstrap = readBootstrapConfig();
    expect(bootstrap?.dataDir).toBe(targetDir);
    expect(bootstrap?.previousDataDir).toBe(sourceDir);
    // 「迁移后清除旧版本」的登记：旧目录会在**网关重启时**被删除，而不是现在——
    // 迁移这一刻当前进程仍在使用它，当场删会让运行中的网关立刻坏掉。
    expect(bootstrap?.pendingCleanupDataDir).toBe(sourceDir);
  });

  it('回滚把迁移后的增量带回旧目录，并把配置指回旧目录', async () => {
    await executeStorageMigration(targetDir);

    // 模拟「迁移之后又产生了新数据」——这些只在新目录里。
    writeFileSync(join(targetDir, 'after-migration.txt'), 'new data', 'utf8');

    const result = await executeStorageRollback();

    expect(result.from).toBe(targetDir);
    expect(result.to).toBe(sourceDir);
    expect(result.rolledBackTo).toBe(sourceDir);
    // 增量必须回来，否则「回滚」等于回到迁移那一刻的旧快照。
    expect(existsSync(join(sourceDir, 'after-migration.txt'))).toBe(true);

    const bootstrap = readBootstrapConfig();
    // 显式写 `dataDir` 而不是删键：删键会回落到 env，而 env 可能已被改成新目录。
    expect(bootstrap?.dataDir).toBe(sourceDir);
    // 来路已消费掉，避免反复回滚。
    expect(bootstrap?.previousDataDir).toBeUndefined();
    // 回滚必须撤销清理登记：它指向回滚后的当前目录，留着就是一次潜在的删库。
    expect(bootstrap?.pendingCleanupDataDir).toBeUndefined();
  });

  it('回滚时旧库改名保留而不是被覆盖', async () => {
    // 旧目录里先放一个「历史库」，回滚时必须能看到它被改名留下。
    writeFileSync(join(sourceDir, 'openAwork.db'), 'historic-db', 'utf8');

    await executeStorageMigration(targetDir);
    await executeStorageRollback();

    if (isDbClosed()) {
      // 没有连接时不产出快照，旧库原样还在，不算「被覆盖」。
      expect(existsSync(join(sourceDir, 'openAwork.db'))).toBe(true);
      return;
    }

    const preserved = readdirSync(sourceDir).filter((name) =>
      name.startsWith('openAwork.db.pre-rollback-'),
    );
    expect(preserved.length).toBe(1);
    expect(statSync(join(sourceDir, preserved[0] ?? '')).size).toBeGreaterThan(0);
  });
});

describe('planStorageRollback 的拒绝路径', () => {
  it('没有 previousDataDir 时拒绝，并指引用「删除引导配置」', async () => {
    await expect(planStorageRollback()).rejects.toMatchObject({
      code: 'no-rollback-target',
    });
    await expect(planStorageRollback()).rejects.toThrow(/删除引导配置/);
  });

  it('previousDataDir 指向的目录已不存在时拒绝', async () => {
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(
      process.env['OPENAWORK_BOOTSTRAP_PATH'] ?? '',
      JSON.stringify({ dataDir: targetDir, previousDataDir: join(root, 'gone') }),
      'utf8',
    );
    resetBootstrapConfigCacheForTesting();

    await expect(planStorageRollback()).rejects.toMatchObject({
      code: 'no-rollback-target',
    });
  });

  it('previousDataDir 与当前目录相同时拒绝', async () => {
    writeFileSync(
      process.env['OPENAWORK_BOOTSTRAP_PATH'] ?? '',
      JSON.stringify({ dataDir: sourceDir, previousDataDir: sourceDir }),
      'utf8',
    );
    resetBootstrapConfigCacheForTesting();

    await expect(planStorageRollback()).rejects.toMatchObject({ code: 'same-path' });
  });

  it('previousDataDir 与当前目录存在包含关系时拒绝', async () => {
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(
      process.env['OPENAWORK_BOOTSTRAP_PATH'] ?? '',
      JSON.stringify({ dataDir: targetDir, previousDataDir: join(targetDir, 'inner') }),
      'utf8',
    );
    resetBootstrapConfigCacheForTesting();

    await expect(planStorageRollback()).rejects.toBeInstanceOf(StorageMigrationError);
    await expect(planStorageRollback()).rejects.toMatchObject({ code: 'nested-path' });
  });
});
