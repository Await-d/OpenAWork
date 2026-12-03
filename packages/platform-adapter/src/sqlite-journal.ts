/**
 * 文件系统感知的 SQLite journal 模式选择。
 *
 * **要解决的问题**：WAL 把 wal-index 放在 mmap 的 `-shm` 文件里，依赖「跨进程一致的
 * 共享内存 + 可靠的 POSIX 锁」——网络文件系统（NFS / SMB / CIFS / FUSE / 9p）两条都
 * 不保证。当 `OPENAWORK_DATA_DIR` 指向网络挂载（这是受支持且文档化的部署方式）时，
 * 对端主机在 WAL 恢复或关闭过程中截断 / 重建 `-shm`，会把我们脚下的映射抽走，下一次
 * wal-index 读取就是 SIGBUS / 库损坏。SQLite 官方对此的结论只有一句：WAL 不能跑在
 * 网络文件系统上。
 *
 * **所以按数据库所在目录的文件系统类型选模式**：
 * - 本地盘 → `wal`：历史默认，性能最好，不动；
 * - 网络盘 → `truncate`：回滚日志，提交时**截断**而不是删除。相比 DELETE 模式省掉
 *   每次提交的 create/unlink 命名空间往返，也不会在网络盘上留下 `.nfsXXXX` 这类
 *   silly-rename 残留。
 *
 * **判定失败一律回落 `wal`**（等价于「当作本地盘」）：macOS / Windows 拿不到可用的
 * statfs 魔数，若在那里默认走 truncate，等于给所有本地用户降级——方向反了。宁可
 * 「不认识的文件系统保持历史行为」，也不要「不认识的文件系统一律降级」。
 *
 * **为什么放在 `platform-adapter` 而不是新建包或各写一份**：判定要同时被
 * `packages/agent-core`（better-sqlite3）与 `services/agent-gateway`
 * （node:sqlite / bun:sqlite）使用，而 agent-core 不允许反向依赖 services。
 * 本包是双方**已经**依赖的零运行时依赖「平台能力」包（本来就在处理 `node:os` /
 * `node:path` 的平台差异），所以这里是最小改动、零 lockfile 变动的落点：
 * - 新建 `packages/sqlite-journal` 需要改 bun.lock 与三套 tsconfig 引用，收益不抵风险；
 * - 在 agent-core 里复制一份，两份判定迟早漂移，而漂移的后果是「同一份数据目录在
 *   一台机器上 WAL、另一台 truncate」——正是本模块要消除的那种不一致。
 */

import { statfsSync } from 'node:fs';
import { hostname as readOsHostname } from 'node:os';
import { dirname } from 'node:path';

/** SQLite journal 模式。刻意只保留两档：本地盘用 WAL，网络盘用 TRUNCATE。 */
export type SqliteJournalMode = 'wal' | 'truncate';

/**
 * 决策理由。运维需要能从日志里一眼看出「为什么这台机器没用 WAL」：
 * - `network-fs`：目录在网络文件系统上（真降级）；
 * - `local-fs`：目录在本地文件系统上（历史行为）；
 * - `statfs-unavailable`：探不到文件系统类型（非 Linux / statfs 抛错 / 目录不存在），
 *   按本地处理。
 */
export type JournalDecisionReason = 'network-fs' | 'local-fs' | 'statfs-unavailable';

/**
 * `statfs(2)` 的 `f_type` 读取器。返回 `null` 表示「探不到」。
 *
 * 抽成参数是为了可测：判定不能依赖 CI 机器的真实文件系统类型。
 */
export type StatfsTypeReader = (dir: string) => number | null;

/** 一次决策的完整结果，供启动日志与调用方共用。 */
export interface JournalDecision {
  readonly mode: SqliteJournalMode;
  /** 实际要打开的库文件路径：`wal` 时原样，`truncate` 时带本机后缀。 */
  readonly effectivePath: string;
  readonly reason: JournalDecisionReason;
}

const MEMORY_DATABASE_PATH = ':memory:';
const UNKNOWN_HOST_TAG = 'unknown-host';
/** 主机名进文件名，必须封顶：NFS / SMB 对单段文件名长度并不总是 255 字节。 */
const MAX_HOST_TAG_LENGTH = 32;

/**
 * 判定为「网络 / 远端文件系统」的 Linux `statfs.f_type` 魔数。
 *
 * 取值来自内核头 `include/uapi/linux/magic.h`（Lustre / wekafs 取自各自模块源码）。
 * FUSE **有意**算作网络：sshfs / s3fs / gluster 等 FUSE 后端同样无法保证跨写者一致的
 * mmap，而回滚日志在那里的代价很小。
 */
export const NETWORK_FS_MAGICS: readonly number[] = [
  0x6969, // NFS
  0x517b, // SMB
  0xfe534d42, // SMB2
  0xff534d42, // CIFS
  0x01021997, // 9p（V9FS）
  0x65735546, // FUSE
  0x5346414f, // AFS
  0x6b414653, // kAFS（内核内 AFS 客户端）
  0xc36400, // Ceph
  0x73757245, // Coda
  0x0bd00bd0, // Lustre
  0x01161970, // GFS2
  0x47504653, // GPFS / Spectrum Scale
  0x7461636f, // OCFS2
  0x18031977, // wekafs（并行网络文件系统，常见于挂载的 home 目录）
];

/**
 * `statfs.f_type` 是否属于网络 / 远端文件系统。
 *
 * 只比**低 32 位**：`f_type` 在不同架构上是不同宽度的有符号字，32 位内核会把最高位为
 * 1 的魔数（例如 CIFS 的 `0xFF534D42`）符号扩展成负数；`>>> 0` 取无符号低 32 位，
 * 因此 64 位读到的 `0xFFFF_FFFF_FF53_4D42` 与 32 位读到的 `-11324654` 都能命中。
 */
export function isNetworkFsMagic(fType: number): boolean {
  if (!Number.isFinite(fType)) {
    return false;
  }
  return NETWORK_FS_MAGICS.includes(fType >>> 0);
}

/**
 * 默认读取器：只在 Linux 上给出魔数。
 *
 * darwin / win32 的 `statfs` 语义与 Linux 魔数表完全不同，拿来比对只会误判，所以直接
 * 报「探不到」。任何异常（目录不存在、权限不足、运行时没有 `statfsSync`）同样报
 * 「探不到」——判定失败不该让启动失败。
 */
function readDefaultStatfsType(dir: string): number | null {
  if (process.platform !== 'linux') {
    return null;
  }
  try {
    const stats = statfsSync(dir);
    return typeof stats.type === 'number' ? stats.type : null;
  } catch {
    return null;
  }
}

/**
 * 调读取器并吞掉它的异常，把「抛错」与「探不到」统一成 `null`。
 *
 * **必须只有这一处调读取器**：`isNetworkFileSystem` 与 `describeJournalDecision`
 * 都会走到它，而两者的调用时机不同（前者在工具路径、后者在**模块求值**的
 * `resolveEffectiveDbPath()` 上）。只在其中一处兜异常会留下一条很坏的路径：
 * 注入的读取器（或将来改动的默认实现）一抛错，网关就在 import 阶段直接起不来，
 * 而报错信息只会指向「数据库模块加载失败」，与真正的原因（探不到文件系统类型）
 * 毫无关系。判定失败一律当本地盘——「不认识的文件系统保持历史行为」。
 */
function readStatfsTypeSafely(dir: string, readStatfsType: StatfsTypeReader): number | null {
  try {
    return readStatfsType(dir);
  } catch {
    return null;
  }
}

/**
 * 目录是否位于网络 / 远端文件系统。
 *
 * `readStatfsType` 可注入：单测用它构造 NFS / ext4 两种世界，不依赖 CI 机器的真实
 * 文件系统类型。
 */
export function isNetworkFileSystem(
  dir: string,
  readStatfsType: StatfsTypeReader = readDefaultStatfsType,
): boolean {
  const fType = readStatfsTypeSafely(dir, readStatfsType);
  return fType === null ? false : isNetworkFsMagic(fType);
}

/** 库文件所在目录（库本身可能还不存在，所以只能按目录判定）。 */
function resolveDatabaseDir(dbPath: string): string {
  const dir = dirname(dbPath);
  return dir.length === 0 ? '.' : dir;
}

/** 为某个库文件选 journal 模式。`:memory:` 恒为 `wal`（没有落盘日志可言）。 */
export function resolveJournalMode(
  dbPath: string,
  readStatfsType: StatfsTypeReader = readDefaultStatfsType,
): SqliteJournalMode {
  if (dbPath === MEMORY_DATABASE_PATH) {
    return 'wal';
  }
  return isNetworkFileSystem(resolveDatabaseDir(dbPath), readStatfsType) ? 'truncate' : 'wal';
}

/**
 * 主机名收敛成可进文件名的短标记：只保留 `[A-Za-z0-9._-]`，统一小写（主机名大小写
 * 不敏感，保留原样会让 `MyHost` 与 `myhost` 各自生成一个库文件），截断到
 * {@link MAX_HOST_TAG_LENGTH}，去掉首尾的分隔符（否则会拼出 `openAwork.db..host`）。
 * 全部字符都被过滤掉时回落 `unknown-host`。
 */
export function sanitizeHostDiscriminator(raw: string | null | undefined): string {
  const cleaned = (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, MAX_HOST_TAG_LENGTH)
    .replace(/^[._-]+/, '')
    .replace(/[._-]+$/, '');
  return cleaned.length === 0 ? UNKNOWN_HOST_TAG : cleaned;
}

function readSafeHostname(): string | null {
  try {
    const value = readOsHostname();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/**
 * 实际要打开的库文件路径。
 *
 * `truncate` 模式下每台主机开自己的兄弟文件（`<dbPath>.<host>`）：journal mode 是
 * **库级**属性，一个共享的库文件随时可能被对端（或旧版本二进制）改回 WAL 并重建
 * `-shm`，而 per-host 文件让这种事在结构上不可能发生——对端根本不打开这个文件。
 *
 * `wal` 模式原样返回：**本地盘的库文件名必须保持 `openAwork.db`**，加后缀会变成
 * 「升级后数据全没了」。
 *
 * 幂等：已经带本机后缀的路径原样返回，重复调用不会拼出 `db.host.host`。
 */
export function effectiveDbPath(
  dbPath: string,
  mode: SqliteJournalMode,
  host: string | null | undefined = readSafeHostname(),
): string {
  if (mode !== 'truncate' || dbPath === MEMORY_DATABASE_PATH) {
    return dbPath;
  }
  const suffix = `.${sanitizeHostDiscriminator(host)}`;
  return dbPath.endsWith(suffix) ? dbPath : `${dbPath}${suffix}`;
}

/**
 * `PRAGMA` 的赋值部分（不含 `PRAGMA ` 前缀）。
 *
 * better-sqlite3 的 `db.pragma()` 会自己补 `PRAGMA `，而 node:sqlite / bun:sqlite 走
 * `exec()` 需要完整语句——两种运行时共用这一份取值，避免「一边写 `journal_mode=WAL`、
 * 另一边写 `journal_mode = WAL`」这种无意义的分叉。
 */
export function journalModeAssignment(mode: SqliteJournalMode): string {
  return mode === 'truncate' ? 'journal_mode=TRUNCATE' : 'journal_mode=WAL';
}

/** 完整 `PRAGMA` 语句（给 `exec()` 用）。 */
export function journalModePragma(mode: SqliteJournalMode): string {
  return `PRAGMA ${journalModeAssignment(mode)}`;
}

/**
 * 决策结果（含理由），供启动日志使用。
 *
 * `:memory:` 报 `local-fs`：理由词表只有三档，内存库既不是网络盘也不是探测失败，
 * 归到「本地」不会误导任何人。
 */
export function describeJournalDecision(
  dbPath: string,
  readStatfsType: StatfsTypeReader = readDefaultStatfsType,
  host: string | null | undefined = readSafeHostname(),
): JournalDecision {
  if (dbPath === MEMORY_DATABASE_PATH) {
    return { mode: 'wal', effectivePath: dbPath, reason: 'local-fs' };
  }
  // 走同一处安全读取器：本函数在 `db.ts` 的模块求值路径上（`resolveEffectiveDbPath()`），
  // 读取器抛错会让网关在 import 阶段直接起不来。
  const fType = readStatfsTypeSafely(resolveDatabaseDir(dbPath), readStatfsType);
  let reason: JournalDecisionReason;
  if (fType === null) {
    reason = 'statfs-unavailable';
  } else {
    reason = isNetworkFsMagic(fType) ? 'network-fs' : 'local-fs';
  }
  const mode: SqliteJournalMode = reason === 'network-fs' ? 'truncate' : 'wal';
  return { mode, effectivePath: effectiveDbPath(dbPath, mode, host), reason };
}
