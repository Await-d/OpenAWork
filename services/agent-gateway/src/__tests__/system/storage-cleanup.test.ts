import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readBootstrapConfig,
  resetBootstrapConfigCacheForTesting,
  writeBootstrapConfig,
} from '../../infra/gateway-bootstrap-config.js';
import {
  cleanupPendingDataDir,
  getStorageCleanupState,
  resetStorageCleanupStateForTesting,
} from '../../system/storage-migration.js';

/**
 * 「迁移后清除旧版本」的清理准入（`cleanupPendingDataDir`）。
 *
 * ## 为什么这个文件比迁移测试更值得写
 *
 * 这是全仓**唯一**一处 `rm -rf` 一个由配置驱动的路径的地方。迁移 / 回滚写错只是
 * 数据搬错地方（还能再搬回来），而这里判据写松就是**删库**。所以每条准入都单独
 * 一条用例，并且都断言「键被清掉」——留着无效登记会让每次启动都重判一次，而
 * 判据一旦将来被改宽，那条登记就会变成一次真实删除。
 *
 * 覆盖：没有登记 / 目录已消失 / 等于当前目录 / 是当前目录的祖先 / 不像数据目录 /
 * 正常删除。
 */

const originalBootstrapPath = process.env['OPENAWORK_BOOTSTRAP_PATH'];
const originalDataDir = process.env['OPENAWORK_DATA_DIR'];
const originalDatabasePath = process.env['OPENAWORK_DATABASE_PATH'];
const originalLegacyDatabaseUrl = process.env['DATABASE_URL'];

let root = '';
let currentDir = '';

/** 造一个「看起来像网关数据目录」的目录（清理判据要求有 openAwork.db）。 */
function seedDataDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'openAwork.db'), 'db', 'utf8');
  writeFileSync(join(dir, 'note.txt'), 'hello', 'utf8');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'openawork-storage-cleanup-'));
  currentDir = join(root, 'current');
  seedDataDir(currentDir);

  process.env['OPENAWORK_BOOTSTRAP_PATH'] = join(root, 'gateway-bootstrap.json');
  process.env['OPENAWORK_DATA_DIR'] = currentDir;
  delete process.env['OPENAWORK_DATABASE_PATH'];
  delete process.env['DATABASE_URL'];
  resetBootstrapConfigCacheForTesting();
  // 清理状态是模块级的：不复位的话，前面用例把 `completed` 置成 true 后，后面
  // 「跑之前应当是进行中」这类断言会直接失败。
  resetStorageCleanupStateForTesting();
});

afterEach(() => {
  if (originalBootstrapPath === undefined) delete process.env['OPENAWORK_BOOTSTRAP_PATH'];
  else process.env['OPENAWORK_BOOTSTRAP_PATH'] = originalBootstrapPath;

  if (originalDataDir === undefined) delete process.env['OPENAWORK_DATA_DIR'];
  else process.env['OPENAWORK_DATA_DIR'] = originalDataDir;

  if (originalDatabasePath === undefined) delete process.env['OPENAWORK_DATABASE_PATH'];
  else process.env['OPENAWORK_DATABASE_PATH'] = originalDatabasePath;

  if (originalLegacyDatabaseUrl === undefined) delete process.env['DATABASE_URL'];
  else process.env['DATABASE_URL'] = originalLegacyDatabaseUrl;

  resetBootstrapConfigCacheForTesting();
  rmSync(root, { recursive: true, force: true });
});

describe('cleanupPendingDataDir', () => {
  it('没有登记时返回 null，不碰任何目录', async () => {
    const result = await cleanupPendingDataDir();

    expect(result).toBeNull();
    expect(existsSync(currentDir)).toBe(true);
  });

  it('目录已不存在时算成功（幂等），并清掉登记', async () => {
    const gone = join(root, 'already-gone');
    writeBootstrapConfig({ pendingCleanupDataDir: gone, previousDataDir: gone });

    const result = await cleanupPendingDataDir();

    expect(result?.skipped).toBe('already-gone');
    expect(result?.removed).toBe(false);
    expect(readBootstrapConfig()?.pendingCleanupDataDir).toBeUndefined();
    // 旧目录都没了，回滚点也没有意义，一并清掉。
    expect(readBootstrapConfig()?.previousDataDir).toBeUndefined();
  });

  it('目标就是当前生效目录时拒绝删除（否则等于删库）', async () => {
    writeBootstrapConfig({ pendingCleanupDataDir: currentDir });

    const result = await cleanupPendingDataDir();

    expect(result?.skipped).toBe('current-data-dir');
    expect(result?.removed).toBe(false);
    expect(existsSync(join(currentDir, 'openAwork.db'))).toBe(true);
    // 无效登记必须清掉，否则每次启动都会重判一次。
    expect(readBootstrapConfig()?.pendingCleanupDataDir).toBeUndefined();
  });

  it('目标是当前目录的祖先时拒绝删除（rm -rf 会把当前目录一起带走）', async () => {
    // root 是 currentDir 的父级。
    writeFileSync(join(root, 'openAwork.db'), 'db', 'utf8');
    writeBootstrapConfig({ pendingCleanupDataDir: root });

    const result = await cleanupPendingDataDir();

    expect(result?.skipped).toBe('contains-current-data-dir');
    expect(result?.removed).toBe(false);
    expect(existsSync(join(currentDir, 'openAwork.db'))).toBe(true);
    expect(readBootstrapConfig()?.pendingCleanupDataDir).toBeUndefined();
  });

  it('目录里没有 openAwork.db 时不当作数据目录删除', async () => {
    const strangerDir = join(root, 'stranger');
    mkdirSync(strangerDir, { recursive: true });
    writeFileSync(join(strangerDir, 'important.txt'), 'do not delete me', 'utf8');
    writeBootstrapConfig({ pendingCleanupDataDir: strangerDir });

    const result = await cleanupPendingDataDir();

    expect(result?.skipped).toBe('not-a-gateway-data-dir');
    expect(result?.removed).toBe(false);
    expect(existsSync(join(strangerDir, 'important.txt'))).toBe(true);
    expect(readBootstrapConfig()?.pendingCleanupDataDir).toBeUndefined();
  });

  it('正常删除旧目录，并同时清掉回滚点（旧目录没了，回滚入口必须消失）', async () => {
    const oldDir = join(root, 'old');
    seedDataDir(oldDir);
    writeBootstrapConfig({ dataDir: currentDir, previousDataDir: oldDir });
    writeBootstrapConfig({ pendingCleanupDataDir: oldDir });

    const result = await cleanupPendingDataDir();

    expect(result?.removed).toBe(true);
    expect(result?.skipped).toBeNull();
    expect(result?.error).toBeNull();
    expect(existsSync(oldDir)).toBe(false);
    expect(readBootstrapConfig()?.pendingCleanupDataDir).toBeUndefined();
    expect(readBootstrapConfig()?.previousDataDir).toBeUndefined();
    // 当前目录与 dataDir 配置不受影响。
    expect(existsSync(join(currentDir, 'openAwork.db'))).toBe(true);
    expect(readBootstrapConfig()?.dataDir).toBe(currentDir);
  });

  it('第二次调用是空操作（登记已被消费，不会重复删）', async () => {
    const oldDir = join(root, 'old');
    seedDataDir(oldDir);
    writeBootstrapConfig({ pendingCleanupDataDir: oldDir });

    await cleanupPendingDataDir();
    const second = await cleanupPendingDataDir();

    expect(second).toBeNull();
  });

  /**
   * `getStorageCleanupState` 是 UI 区分「正在删」与「删失败」的唯一依据。
   *
   * 清理是 fire-and-forget 的（真实数据目录 19GB / 84728 个文件，`rm -rf` 要几十秒），
   * 而登记只在成功后才清——于是「登记还在」同时覆盖「还没删完」和「删失败」两种状态。
   * 没有这个内存状态，UI 每次重启后的那几十秒都会误报「本该删除但还没删掉」，并建议
   * 用户手动删除；用户照做后刷新发现告警消失，会以为是手动删的功劳。
   */
  it('暴露「跑完没有」的状态，供 UI 区分进行中与失败', async () => {
    const oldDir = join(root, 'old');
    seedDataDir(oldDir);
    writeBootstrapConfig({ pendingCleanupDataDir: oldDir });

    // 跑之前：没跑完。
    expect(getStorageCleanupState().completed).toBe(false);

    await cleanupPendingDataDir();

    const state = getStorageCleanupState();
    expect(state.completed).toBe(true);
    expect(state.result?.removed).toBe(true);
    expect(state.result?.error).toBeNull();
  });

  it('没有登记时也算跑完（result 为 null），不会让 UI 永远停在「进行中」', async () => {
    await cleanupPendingDataDir();

    const state = getStorageCleanupState();
    expect(state.completed).toBe(true);
    expect(state.result).toBeNull();
  });
});
