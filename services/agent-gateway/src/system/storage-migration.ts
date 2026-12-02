import { constants, existsSync } from 'node:fs';
import { access, cp, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { db, isDbClosed } from '../infra/db.js';
import {
  readBootstrapConfigCached,
  writeBootstrapConfig,
} from '../infra/gateway-bootstrap-config.js';
import {
  describeGatewayDataDir,
  getBootedGatewayDataDir,
  resolveGatewayDataDir,
  resolveGatewayDatabasePath,
} from '../infra/storage-paths.js';

/**
 * 网关数据目录迁移 / 回滚（两步走的「第一步」）。
 *
 * 契约：**只搬数据 + 写引导配置，绝不重启**。重启由部署方（systemd / docker compose）
 * 决定时机，迁移这一刻**不动旧目录**——拷贝校验通过后立刻删旧数据，一旦新位置不可用
 * （卷没挂上、权限不对、磁盘满）就没有退路，而这些东西只有重启才暴露。
 *
 * 旧目录的删除走**登记制**（`bootstrap.pendingCleanupDataDir`）：迁移时登记，网关下次
 * 启动且 listen 成功之后由 `cleanupPendingDataDir()` 删除。不在这里删是因为当前进程仍
 * 在旧目录上跑（详见 `GatewayBootstrapConfig.pendingCleanupDataDir` 的说明）。
 *
 * ## 回滚为什么不是「删掉配置」
 *
 * 迁移之后到回滚之间，用户可能又聊了很多轮——那些增量只在新目录里。只删引导配置
 * 会回到**迁移那一刻的旧快照**，看起来就像「迁移后做的事全丢了」。所以回滚是
 * 「把当前数据反向同步回旧目录，再把配置指回去」，并且靠 `previousDataDir`
 * 记住来路（迁移后 `OPENAWORK_DATA_DIR` 很可能已被部署方改掉，靠猜会同步到陌生目录）。
 *
 * **回滚必须撤销清理登记**：登记指向回滚后的当前目录，留着就是一次潜在的删库。
 */

export type StorageMigrationErrorCode =
  | 'invalid-target'
  | 'same-path'
  | 'nested-path'
  | 'target-not-empty'
  | 'explicit-database-path'
  | 'source-missing'
  | 'target-not-writable'
  | 'no-rollback-target'
  | 'copy-failed'
  | 'verify-failed';

export class StorageMigrationError extends Error {
  override name = 'StorageMigrationError';
  constructor(
    readonly code: StorageMigrationErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface StorageMigrationResult {
  readonly from: string;
  readonly to: string;
  readonly filesCopied: number;
  readonly bytesCopied: number;
  /** 数据库由 SQLite 在线备份 API 生成（一致快照），不参与逐文件拷贝。 */
  readonly databaseSnapshotBytes: number;
  /** 旧目录保留原样，作为回滚点（**重启前**；重启后会被自动清理）。 */
  readonly previousDirRetained: boolean;
  readonly restartRequired: boolean;
  /**
   * 待清理的旧目录（网关重启且新目录可用后自动删除）。
   *
   * `null` 表示没有登记清理（不应出现在迁移结果里，留着是为了让回滚结果复用同一形状）。
   */
  readonly pendingCleanupDir: string | null;
}

/** 启动期清理旧目录的结果。`skipped` 非空表示「有意没删」并带原因。 */
export interface StorageCleanupResult {
  readonly target: string;
  readonly removed: boolean;
  /**
   * 未执行删除的原因。
   *
   * - `already-gone`：目录已不存在（上次已清或被人手动删了），键已清。
   * - `current-data-dir`：目标就是当前生效目录——**绝不能删**，删了运行中的网关立刻坏。
   * - `contains-current-data-dir`：目标是当前目录的祖先，`rm -rf` 会把当前目录一起删。
   * - `not-a-gateway-data-dir`：目录里没有 `openAwork.db`，不像一个网关数据目录。
   */
  readonly skipped:
    | 'already-gone'
    | 'current-data-dir'
    | 'contains-current-data-dir'
    | 'not-a-gateway-data-dir'
    | null;
  readonly error: string | null;
}

export interface StorageRollbackResult extends StorageMigrationResult {
  /** 回滚后 bootstrap 指向的目录（下次启动生效）。 */
  readonly rolledBackTo: string;
}

/** 目标目录里若已有这些残留，说明不是空目录——拒绝覆盖，避免把别人的数据混进来。 */
const PROBE_IGNORED_ENTRIES = new Set(['.DS_Store', 'Thumbs.db']);

/**
 * 网关数据目录的默认数据库文件名。
 *
 * 两处用途不同，共用同一个字面量：
 * 1. 迁移 / 回滚的 plan 阶段校验「数据库跟着目录走」（此时能走到这里的必然是默认路径，
 *    `explicit-database-path` 已先拒绝）；
 * 2. `cleanupPendingDataDir` 把它当**数据目录哨兵**——没有它的目录不当作数据目录删。
 *
 * **不要**改成 `basename(resolveGatewayDatabasePath())`：哨兵的语义是「这看起来像一个
 * 网关数据目录」，而不是「这里是不是当前配置的数据库」，后者被
 * `OPENAWORK_DATABASE_PATH` 影响，恰好会让保护失效。
 */
const GATEWAY_DATABASE_FILE_NAME = 'openAwork.db';

function isInsideOrEqual(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function normalizeTarget(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new StorageMigrationError('invalid-target', '目标目录不能为空。');
  }
  if (!isAbsolute(trimmed)) {
    throw new StorageMigrationError('invalid-target', '目标目录必须是绝对路径。');
  }
  return resolve(trimmed);
}

async function listEntries(dir: string): Promise<string[]> {
  const entries = await readdir(dir);
  return entries.filter((name) => !PROBE_IGNORED_ENTRIES.has(name));
}

async function assertTargetWritable(target: string): Promise<void> {
  try {
    await access(dirname(target), constants.W_OK);
  } catch {
    throw new StorageMigrationError(
      'target-not-writable',
      `目标目录的父目录不可写：${dirname(target)}`,
    );
  }
}

async function assertTargetEmpty(target: string): Promise<void> {
  try {
    const existing = await listEntries(target);
    if (existing.length > 0) {
      throw new StorageMigrationError(
        'target-not-empty',
        `目标目录必须为空（当前已有 ${existing.length} 项）：${target}`,
      );
    }
  } catch (error) {
    if (error instanceof StorageMigrationError) {
      throw error;
    }
    // 目录不存在是正常情况（下面会创建）。
  }
}

async function assertDirectoryExists(dir: string, code: StorageMigrationErrorCode): Promise<void> {
  try {
    const info = await stat(dir);
    if (!info.isDirectory()) {
      throw new StorageMigrationError(code, `不是目录：${dir}`);
    }
  } catch (error) {
    if (error instanceof StorageMigrationError) {
      throw error;
    }
    throw new StorageMigrationError(code, `目录不存在：${dir}`);
  }
}

/**
 * 递归列出 `root` 下所有文件的相对路径与字节数。
 *
 * 校验用：拷贝完成后两侧清单必须逐项对应。只比「文件数」会漏掉「大小变了」
 * （磁盘满导致截断），只比「总字节」会漏掉「换了文件但总量相同」。
 */
async function collectFileStats(root: string): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const info = await stat(absolute);
      result.set(relative(root, absolute), info.size);
    }
  };
  await walk(root);
  return result;
}

interface TransferOptions {
  readonly from: string;
  readonly to: string;
  /**
   * 目标非空时是否允许继续。
   *
   * 迁移为 `false`（绝不覆盖别人的数据）；回滚为 `true`——旧目录里本来就有迁移前的
   * 数据，不覆盖就回不去。
   */
  readonly allowExistingTarget: boolean;
}

interface TransferOutcome {
  readonly filesCopied: number;
  readonly bytesCopied: number;
  readonly databaseSnapshotBytes: number;
}

/**
 * 拷贝数据目录 + 数据库一致性快照 + 逐文件校验。迁移与回滚共用同一份实现。
 *
 * 数据库走 `VACUUM INTO` 而不是 `cp`：网关此刻仍在读写，直接拷主库会拷到半截事务，
 * `-wal` / `-shm` 也不该被单独带走。`VACUUM INTO` 要求目标文件不存在，因此拷贝阶段
 * 先把它 filter 掉；回滚时目标库可能已存在，先改名挪开（保留，不删）。
 */
async function transferDataDirectory(options: TransferOptions): Promise<TransferOutcome> {
  const { from, to } = options;

  if (options.allowExistingTarget) {
    await mkdir(to, { recursive: true });
  } else {
    await mkdir(to, { recursive: true });
    await assertTargetEmpty(to);
  }

  const databaseFile = basename(resolveGatewayDatabasePath());
  const databaseSkip = new Set([databaseFile, `${databaseFile}-wal`, `${databaseFile}-shm`]);
  const targetDatabasePath = join(to, databaseFile);

  // 回滚场景：目标库已存在。`VACUUM INTO` 不接受已存在的文件，先改名挪开。
  if (options.allowExistingTarget) {
    try {
      await stat(targetDatabasePath);
      const backupPath = `${targetDatabasePath}.pre-rollback-${Date.now()}`;
      await rename(targetDatabasePath, backupPath);
    } catch {
      // 目标库不存在 —— 正常情况，继续。
    }
  }

  try {
    await cp(from, to, {
      recursive: true,
      force: options.allowExistingTarget,
      errorOnExist: false,
      filter: (source) => !databaseSkip.has(basename(source)),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new StorageMigrationError('copy-failed', `拷贝失败：${message}`);
  }

  let databaseSnapshotBytes = 0;
  if (!isDbClosed()) {
    try {
      const escapedPath = targetDatabasePath.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escapedPath}'`);
      databaseSnapshotBytes = (await stat(targetDatabasePath)).size;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new StorageMigrationError('copy-failed', `数据库快照失败：${message}`);
    }
  }

  const sourceStats = await collectFileStats(from);
  const targetStats = await collectFileStats(to);
  const mismatches: string[] = [];
  for (const [relativePath, size] of sourceStats) {
    if (databaseSkip.has(basename(relativePath))) {
      continue;
    }
    const targetSize = targetStats.get(relativePath);
    if (targetSize === undefined) {
      mismatches.push(`${relativePath}（目标缺失）`);
    } else if (targetSize !== size) {
      mismatches.push(`${relativePath}（${size} → ${targetSize} 字节）`);
    }
  }
  if (!isDbClosed() && !targetStats.has(databaseFile)) {
    mismatches.push(`${databaseFile}（数据库快照缺失）`);
  }
  if (mismatches.length > 0) {
    const preview = mismatches.slice(0, 5).join('；');
    const suffix = mismatches.length > 5 ? ` 等 ${mismatches.length} 项` : '';
    throw new StorageMigrationError('verify-failed', `拷贝校验失败：${preview}${suffix}`);
  }

  let bytesCopied = 0;
  for (const [relativePath, size] of targetStats) {
    if (!databaseSkip.has(basename(relativePath))) {
      bytesCopied += size;
    }
  }

  return { filesCopied: targetStats.size, bytesCopied, databaseSnapshotBytes };
}

/**
 * 迁移前的可执行性校验（只读，不改任何东西）。
 *
 * 单独暴露是为了让 `POST .../migrate` 能「先算计划再执行」，也让 UI 能在用户
 * 真正点下按钮之前把问题说清楚。
 */
export async function planStorageMigration(
  targetInput: string,
): Promise<{ from: string; to: string }> {
  const from = resolve(describeGatewayDataDir().path);
  const to = normalizeTarget(targetInput);

  if (from === to) {
    throw new StorageMigrationError('same-path', '目标目录与当前数据目录相同，无需迁移。');
  }
  if (isInsideOrEqual(from, to)) {
    throw new StorageMigrationError(
      'nested-path',
      `目标目录不能位于当前数据目录之内（${to} 在 ${from} 之下）。`,
    );
  }
  if (isInsideOrEqual(to, from)) {
    throw new StorageMigrationError(
      'nested-path',
      `当前数据目录不能位于目标目录之内（${from} 在 ${to} 之下）。`,
    );
  }

  const databasePath = resolveGatewayDatabasePath();
  const expectedDatabasePath = join(from, GATEWAY_DATABASE_FILE_NAME);
  if (resolve(databasePath) !== resolve(expectedDatabasePath)) {
    throw new StorageMigrationError(
      'explicit-database-path',
      `数据库文件被 OPENAWORK_DATABASE_PATH / DATABASE_URL 显式指定为 ${databasePath}，` +
        '迁移数据目录不会移动它。请先移除该变量，或直接改它的指向。',
    );
  }

  await assertDirectoryExists(from, 'source-missing');
  await assertTargetWritable(to);
  await assertTargetEmpty(to);

  return { from, to };
}

/**
 * 回滚前的可执行性校验。
 *
 * 目标取自 `bootstrap.previousDataDir`，**不允许**调用方指定——回滚的语义是「撤销
 * 上一次迁移」，让调用方自由选目录就变成了「再迁移一次」，与「恢复」混淆。
 */
export async function planStorageRollback(): Promise<{ from: string; to: string }> {
  const from = resolve(describeGatewayDataDir().path);
  const previous = readBootstrapConfigCached()?.previousDataDir;

  if (!previous) {
    throw new StorageMigrationError(
      'no-rollback-target',
      '引导配置里没有记录迁移前的目录，无法回滚。若只是想恢复默认，请使用「删除引导配置」。',
    );
  }

  const to = resolve(previous);
  if (to === from) {
    throw new StorageMigrationError('same-path', '迁移前的目录与当前目录相同，无需回滚。');
  }
  if (isInsideOrEqual(from, to) || isInsideOrEqual(to, from)) {
    throw new StorageMigrationError(
      'nested-path',
      `迁移前的目录与当前目录存在包含关系（${from} / ${to}），拒绝回滚。`,
    );
  }

  const databasePath = resolveGatewayDatabasePath();
  const expectedDatabasePath = join(from, GATEWAY_DATABASE_FILE_NAME);
  if (resolve(databasePath) !== resolve(expectedDatabasePath)) {
    throw new StorageMigrationError(
      'explicit-database-path',
      `数据库文件被 OPENAWORK_DATABASE_PATH / DATABASE_URL 显式指定为 ${databasePath}，` +
        '回滚数据目录不会移动它。',
    );
  }

  await assertDirectoryExists(from, 'source-missing');
  await assertDirectoryExists(to, 'no-rollback-target');
  await assertTargetWritable(to);

  return { from, to };
}

/**
 * 执行迁移。
 *
 * ## 单级回滚（有意为之，不是遗漏）
 *
 * `previousDataDir` 是**一个值而不是一个栈**，所以 A→B→C 连续迁移两次后只能回到 B，
 * 回不到 A。这是刻意选的：多级回滚要求用户回答「到底退回哪一级」，而界面上只有
 * 一个按钮，猜错就等于把数据写进一个更旧的目录。单级语义下按钮含义永远唯一——
 * 「撤销刚才那一次」。
 *
 * 代价必须让用户看得见：连续迁移时 `previousDataDir` 被**覆盖**（下面的
 * `writeBootstrapConfig` 直接写 `from`），所以界面文案必须说「最近一次」而不是
 * 「最初的目录」；旧目录（A）也不会被删，只是不再被引用。
 */
export async function executeStorageMigration(
  targetInput: string,
): Promise<StorageMigrationResult> {
  const { from, to } = await planStorageMigration(targetInput);
  const outcome = await transferDataDirectory({ from, to, allowExistingTarget: false });

  // 记下来路：回滚要回到 `from`，而不是去猜 env / 平台默认（迁移后部署方很可能
  // 已经把 `OPENAWORK_DATA_DIR` 改成了新目录，猜出来的就是 `to` 自己）。
  //
  // 这里的**覆盖**就是单级语义的实现：再来一次迁移，回滚点就前移一格。
  //
  // `pendingCleanupDataDir` = 「迁移后清除旧版本」的登记：当前进程仍在使用 `from`，
  // 此刻删会直接弄坏运行中的网关（详见 `GatewayBootstrapConfig.pendingCleanupDataDir`
  // 的说明），因此实际删除交给下次启动的 `cleanupPendingDataDir()`。
  writeBootstrapConfig({ dataDir: to, previousDataDir: from, pendingCleanupDataDir: from });

  return {
    from,
    to,
    ...outcome,
    previousDirRetained: true,
    restartRequired: true,
    pendingCleanupDir: from,
  };
}

/**
 * 执行回滚：把当前数据反向同步回迁移前的目录，并把引导配置指回去。
 *
 * 四条不可动：
 * 1. **先把数据同步回去，再改配置**——顺序反了的话，一旦同步失败，进程下次启动
 *    会直接切到一个内容陈旧的目录，看起来就像「回滚把数据弄丢了」。
 * 2. **目标库已存在时先改名保留**（`.pre-rollback-<ts>`），不删——那是旧目录里的
 *    历史库，出问题时唯一能对照的东西。
 * 3. **`dataDir` 写 `to` 而不是删键**：删键会回落到 env，而 env 很可能已被改成新
 *    目录，于是「回滚成功」之后进程启动仍然在新目录。显式写死才可预测。
 * 4. **`previousDataDir` 置 `null`（而不是保留）**：回滚已消费掉这个回滚点，
 *    再点一次应当 409（“没有可回滚目标”）而不是把数据反向再搬一遍。
 * 5. **`pendingCleanupDataDir` 必须一并清掉**：它指向 `to`，而回滚后 `to` 就是
 *    当前生效目录。留着虽然会被 `cleanupPendingDataDir` 的「等于当前目录」判据
 *    拦住，但那是一次无意义的启动告警，且万一判据将来被改宽就是删库。
 */
export async function executeStorageRollback(): Promise<StorageRollbackResult> {
  const { from, to } = await planStorageRollback();
  const outcome = await transferDataDirectory({ from, to, allowExistingTarget: true });

  writeBootstrapConfig({ dataDir: to, previousDataDir: null, pendingCleanupDataDir: null });

  return {
    from,
    to,
    ...outcome,
    previousDirRetained: true,
    restartRequired: true,
    rolledBackTo: to,
    pendingCleanupDir: null,
  };
}

/** 网关数据目录的标志文件：没有它的目录不当作数据目录删。 */
const GATEWAY_DATA_DIR_SENTINEL = GATEWAY_DATABASE_FILE_NAME;

/**
 * 本次进程内清理是否已跑完，以及跑出来的结果。
 *
 * ## 为什么需要这个状态（而不是只看 `pendingCleanupDataDir` 有没有值）
 *
 * 清理是 fire-and-forget 的（19GB / 84728 个文件的 `rm -rf` 要几十秒），而
 * `bootstrap.pendingCleanupDataDir` 只在**成功删除**后才被清。于是「登记还在」同时
 * 覆盖两种完全不同的情形：
 *
 * - 正在删（正常，几十秒后自己就消失了）
 * - 删失败（需要用户介入）
 *
 * 只靠 bootstrap 无法区分，UI 就会在每次重启后的那几十秒里误报「本该删除但还没删掉」
 * ——而它给出的建议是「手动删除」，用户照做之后刷新发现告警消失，会以为是手动删的功劳，
 * 进而认为自动清理从来没生效过。
 *
 * 因此把「跑完没有 + 结果」放进内存：`completed === false` 表示仍在进行，UI 不该告警。
 */
let cleanupCompleted = false;
let lastCleanupResult: StorageCleanupResult | null = null;

export interface StorageCleanupState {
  /** 本次进程内的清理是否已跑完（`false` = 仍在进行 / 尚未开始）。 */
  readonly completed: boolean;
  /** 跑完后的结果；`null` 表示没有登记可清理（或尚未跑完）。 */
  readonly result: StorageCleanupResult | null;
}

export function getStorageCleanupState(): StorageCleanupState {
  return { completed: cleanupCompleted, result: lastCleanupResult };
}

/**
 * 仅测试用：把清理状态复位。
 *
 * 这两个变量是模块级的，而 `cleanupCompleted` 一旦被某个用例置成 `true` 就不会自己
 * 回到 `false`——后续用例里「跑之前应当是进行中」这类断言会直接失败。与
 * `resetBootstrapConfigCacheForTesting` 同一模式。
 */
export function resetStorageCleanupStateForTesting(): void {
  cleanupCompleted = false;
  lastCleanupResult = null;
}

/**
 * 清理「上一次迁移留下的旧目录」（**只应在网关启动时调用**）。
 *
 * ## 为什么只在启动时跑
 *
 * 迁移写完配置后，**当前进程仍在旧目录上跑**（SQLite 已按旧路径打开，产物索引与
 * 文件备份缓存了旧路径）。此时 `rm -rf` 旧目录会立刻让网关坏掉：`createDatabase`
 * 带 `mkdirSync(dbDir, { recursive: true })`，按路径重新打开会**重建一个空库**。
 * 因此删除被推到下次启动——那时 `bootedDataDir` 已经是新目录，旧目录彻底没人用。
 *
 * ## 五道准入（缺一不可）
 *
 * 1. **目标不得等于当前生效目录**（也查一次本进程启动时固定下来的 `bootedDataDir`）：
 *    bootstrap 写入失败 / 被手改坏时，`pendingCleanupDataDir` 完全可能指回当前目录，
 *    而这条路径的后果是删掉整个数据库。
 * 2. **目标不得是当前目录的祖先**：`/data` 与 `/data/new` 的关系会让 `rm -rf` 把当前
 *    目录一起删掉。
 * 3. **目标必须包含 `openAwork.db`**：挡住 `/` / `/home/user` 这类被误写进来的路径。
 *    能走到迁移的一定是默认数据库路径（`explicit-database-path` 已在 plan 阶段拒绝），
 *    所以旧目录里必然有这个文件。
 * 4. **目录已不存在就算成功**：幂等，不报错。
 * 5. **删除失败保留登记**：下次启动重试，期间旧目录仍在、仍可回滚。
 *
 * 删除成功才清 `previousDataDir`——旧目录没了，回滚入口指向一个不存在的目录只会
 * 让人以为功能坏了。失败时保留两者，因为旧目录确实还在。
 */
export async function cleanupPendingDataDir(): Promise<StorageCleanupResult | null> {
  cleanupCompleted = false;
  lastCleanupResult = null;
  try {
    const result = await runCleanupPendingDataDir();
    lastCleanupResult = result;
    return result;
  } finally {
    // 抛错也要置位：否则 UI 会永远停在「正在清理」，比误报更难查。
    cleanupCompleted = true;
  }
}

async function runCleanupPendingDataDir(): Promise<StorageCleanupResult | null> {
  const pending = readBootstrapConfigCached()?.pendingCleanupDataDir;
  if (!pending) {
    return null;
  }

  const target = resolve(pending);
  const current = resolve(resolveGatewayDataDir());
  const booted = resolve(getBootedGatewayDataDir());

  if (!existsSync(target)) {
    writeBootstrapConfig({ pendingCleanupDataDir: null, previousDataDir: null });
    return { target, removed: false, skipped: 'already-gone', error: null };
  }

  if (target === current || target === booted) {
    writeBootstrapConfig({ pendingCleanupDataDir: null });
    return { target, removed: false, skipped: 'current-data-dir', error: null };
  }

  if (isInsideOrEqual(target, current)) {
    writeBootstrapConfig({ pendingCleanupDataDir: null });
    return { target, removed: false, skipped: 'contains-current-data-dir', error: null };
  }

  if (!existsSync(join(target, GATEWAY_DATA_DIR_SENTINEL))) {
    writeBootstrapConfig({ pendingCleanupDataDir: null });
    return { target, removed: false, skipped: 'not-a-gateway-data-dir', error: null };
  }

  try {
    await rm(target, { recursive: true, force: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { target, removed: false, skipped: null, error: message };
  }

  writeBootstrapConfig({ pendingCleanupDataDir: null, previousDataDir: null });
  return { target, removed: true, skipped: null, error: null };
}
