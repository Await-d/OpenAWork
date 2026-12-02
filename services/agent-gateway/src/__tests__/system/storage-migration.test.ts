import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearBootstrapConfig,
  readBootstrapConfig,
  resetBootstrapConfigCacheForTesting,
} from '../../infra/gateway-bootstrap-config.js';
import { planStorageMigration, StorageMigrationError } from '../../system/storage-migration.js';

/**
 * 迁移的校验层。
 *
 * 每条拒绝理由都对应一种「如果放过去就会丢数据」的形态：
 * - 目标非空 ⇒ 覆盖别人的数据；
 * - 目标在源之内（或反之）⇒ 递归拷贝自己 / 搬走自己；
 * - 显式 `OPENAWORK_DATABASE_PATH` ⇒ 迁了目录但数据库不动，用户以为搬完了；
 * - 同路径 ⇒ 空操作被报成成功。
 *
 * 成功路径（拷贝 + 校验 + 写 bootstrap）由集成环境验证：它要求真实 DB 句柄与磁盘，
 * 在单测里构造会让用例依赖 `VACUUM INTO` 的实现细节。
 */

const originalBootstrapPath = process.env['OPENAWORK_BOOTSTRAP_PATH'];
const originalDataDir = process.env['OPENAWORK_DATA_DIR'];
const originalDatabasePath = process.env['OPENAWORK_DATABASE_PATH'];
const originalLegacyDatabaseUrl = process.env['DATABASE_URL'];
let root = '';
let sourceDir = '';

async function expectMigrationError(
  target: string,
  code: StorageMigrationError['code'],
): Promise<void> {
  await expect(planStorageMigration(target)).rejects.toMatchObject({ code });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'openawork-migrate-'));
  sourceDir = join(root, 'data');
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(join(sourceDir, 'openAwork.db'), 'db-placeholder', 'utf8');
  writeFileSync(join(sourceDir, 'note.txt'), 'hello', 'utf8');

  process.env['OPENAWORK_BOOTSTRAP_PATH'] = join(root, 'gateway-bootstrap.json');
  process.env['OPENAWORK_DATA_DIR'] = sourceDir;
  // 让数据库路径落在数据目录下，否则会被 explicit-database-path 挡下。
  process.env['OPENAWORK_DATABASE_PATH'] = join(sourceDir, 'openAwork.db');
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

describe('planStorageMigration', () => {
  it('接受一个已存在的空目录，并返回 from/to 绝对值', async () => {
    const target = join(root, 'target');
    mkdirSync(target);

    const plan = await planStorageMigration(target);
    expect(plan.from).toBe(sourceDir);
    expect(plan.to).toBe(target);
  });

  it('目标与当前目录相同时拒绝', async () => {
    await expectMigrationError(sourceDir, 'same-path');
  });

  it('目标位于当前目录之内时拒绝（避免递归拷贝自己）', async () => {
    await expectMigrationError(join(sourceDir, 'nested'), 'nested-path');
  });

  it('当前目录位于目标之内时拒绝', async () => {
    // 把 sourceDir 移到 root 下已经是这种情况的反面：这里用 root 作为目标。
    await expectMigrationError(root, 'nested-path');
  });

  it('目标非空时拒绝，且不静默覆盖', async () => {
    const target = join(root, 'occupied');
    mkdirSync(target);
    writeFileSync(join(target, 'someone-else.txt'), 'keep', 'utf8');

    await expectMigrationError(target, 'target-not-empty');
  });

  it('数据库被显式指定为目录之外时拒绝（迁目录不会移动数据库）', async () => {
    process.env['OPENAWORK_DATABASE_PATH'] = join(root, 'elsewhere.db');

    await expectMigrationError(join(root, 'target'), 'explicit-database-path');
  });

  it('相对路径被拒绝', async () => {
    await expectMigrationError('relative/path', 'invalid-target');
  });

  it('目标父目录不可写时拒绝', async () => {
    await expectMigrationError(
      join(root, 'no-such-parent', 'deep', 'target'),
      'target-not-writable',
    );
  });

  it('校验是只读的：失败后不写 bootstrap', async () => {
    await expectMigrationError(sourceDir, 'same-path');
    expect(readBootstrapConfig()).toBeNull();
  });

  it('拒绝理由带可操作的中文说明', async () => {
    // 用确定会失败的输入（同路径），否则校验通过后 catch 到的是自己抛的哨兵错误。
    const error = await planStorageMigration(sourceDir).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StorageMigrationError);
    const message = (error as StorageMigrationError).message;
    expect(message.length).toBeGreaterThan(0);
    expect(message).toMatch(/[\u4e00-\u9fa5]/);
  });
});
