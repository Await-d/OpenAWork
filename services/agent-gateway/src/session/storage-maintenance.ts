/**
 * 「存储与清理」页的数据库侧能力：占用概览 + 历史明细裁剪。
 *
 * ## 为什么需要这一层
 *
 * 既有的两条清理链路都不覆盖这里的场景：
 *
 * - `session-auto-delete.ts` 按「会话整棵」删除，**只有彻底不要那个会话**时才适用；
 * - `session-retention-janitor.ts` 只扫「静默 14 天以上」的会话，而现实里长跑的用户
 *   每两周就会积累上 GB 的逐事件明细 —— 这些会话天天在用，永远不会进入它的候选集。
 *
 * 于是有了这里：**不删会话、只裁过期明细**（`session_run_events` / `session_entry` /
 * `session_snapshots`），并在裁剪后告诉用户还剩多少空闲页。
 *
 * ## 三条硬约束
 *
 * 1. **绝不碰在飞会话**：候选集一律 `session_id NOT IN (SELECT session_id FROM
 *    session_runtime_threads)`。裁剪的是历史明细，但「正在跑」意味着该会话的事件仍在
 *    写入，没必要和它争这个窗口。
 * 2. **分批 + 让出事件循环**：node:sqlite 是同步 API，一条删几十万行的语句会把网关
 *    钉死数秒到数十秒。每批 `BATCH_ROWS` 行后 `setImmediate` 让出，单次请求另有
 *    `MAX_ROWS_PER_REQUEST` 上限，积压靠多次点击收敛（与 janitor 的
 *    `MAX_EVICTIONS_PER_PRUNE` 同一取舍）。
 * 3. **不回写 `sessions.updated_at`**：裁剪明细不改变会话本身的活跃时间，否则会把
 *    「很久没打开的会话」刷成「刚刚活跃」，连带影响会话列表排序与自动清理的候选集。
 *
 * ## 刻意不做的事
 *
 * - **不在进程内 `VACUUM`**：10 GB 库的 VACUUM 会同步占满事件循环数分钟，页面上的
 *   一次点击就能让所有会话卡住。空间回收交给独立进程的 `scripts/compact-gateway-db.ts`
 *   （`VACUUM INTO` 一份紧凑副本），本层只负责把「能回收多少」算准。
 * - **不动 `part_v2` / `message_v2`**：那是会话正文，裁剪等于丢用户消息。
 * - **不动 `event_log` / `audit_logs`**：它们已有自己的轮转，且体积不长在主路径上。
 */

import { lstat, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { sqliteAll, sqliteGet, sqliteRunWithChanges } from '../infra/db.js';
import { resolveGatewayDataDir } from '../infra/storage-paths.js';

/** 单批删除行数。取值的唯一依据是「一条语句的阻塞时长可以忽略」。 */
const BATCH_ROWS = 2000;
/** 单次请求的总删除上限：防止一次点击把网关占住十几分钟。 */
const MAX_ROWS_PER_REQUEST = 200_000;
/** 表级占用（`dbstat` 全库扫描）的缓存时长。查一次要分钟级，不能不缓存。 */
const TABLE_SIZES_TTL_MS = 10 * 60 * 1000;
/** 保留天数下限：低于 3 天等于把「刚才那一轮」的明细也删掉。 */
export const MIN_RETENTION_DAYS = 3;
export const MAX_RETENTION_DAYS = 365;

export interface StorageTableUsage {
  readonly name: string;
  readonly bytes: number;
}

export interface StorageDirectoryUsage {
  readonly name: string;
  readonly bytes: number;
  readonly files: number;
}

export interface StorageOverview {
  /** SQLite 逻辑大小（`page_count * page_size`），不含 WAL。 */
  readonly databaseBytes: number;
  readonly walBytes: number;
  /** 空闲页字节数：只有 `VACUUM`（或紧凑副本）才能回收。 */
  readonly freeBytes: number;
  readonly pageCount: number;
  readonly freelistCount: number;
  readonly tableUsage: readonly StorageTableUsage[] | null;
  readonly tableUsageComputedAt: number | null;
  readonly directories: readonly StorageDirectoryUsage[];
}

export interface StoragePruneCounts {
  sessionRunEvents: number;
  sessionEntries: number;
  sessionSnapshots: number;
}

export interface StoragePrunePreview extends StoragePruneCounts {
  readonly olderThanDays: number;
  readonly cutoff: string;
  /** 计数是否被单次扫描上限截断（为 true 时真实值 ≥ 返回值）。 */
  readonly truncated: boolean;
}

export interface StoragePruneResult extends StoragePruneCounts {
  readonly olderThanDays: number;
  readonly cutoff: string;
  readonly exhausted: boolean;
}

const PRUNE_TABLES = [
  { key: 'sessionRunEvents', table: 'session_run_events' },
  { key: 'sessionEntries', table: 'session_entry' },
  { key: 'sessionSnapshots', table: 'session_snapshots' },
] as const;

/** 「已过保留期且不在飞」的公共谓词；`?` 绑定 `-N days`。 */
const EXPIRED_SCOPE = `created_at < datetime('now', ?)
   AND session_id NOT IN (SELECT session_id FROM session_runtime_threads)`;

/**
 * 预览计数的扫描上限：用子查询 `LIMIT` 换「下界」。
 *
 * 直接 `COUNT(*)` 在 1.6 GB 的 `session_run_events` 上要几十秒，而页面需要一个
 * 秒级反馈。这里刻意返回「≥N」而不是精确值，并由 `truncated` 标记出来 ——
 * 比给出一个精确但让人等半分钟的答案有用，也不会催用户去点第二次。
 */
const PREVIEW_SCAN_LIMIT = 50_000;

let tableUsageCache: { at: number; rows: StorageTableUsage[] } | null = null;

function countExpired(table: string, days: number): { count: number; truncated: boolean } {
  const row = sqliteGet<{ n: number }>(
    `SELECT COUNT(*) AS n FROM (
       SELECT 1 FROM ${table} WHERE ${EXPIRED_SCOPE} LIMIT ${PREVIEW_SCAN_LIMIT + 1}
     )`,
    [`-${days} days`],
  );
  const n = row?.n ?? 0;
  return { count: Math.min(n, PREVIEW_SCAN_LIMIT), truncated: n > PREVIEW_SCAN_LIMIT };
}

function databaseFilePath(): string {
  return join(resolveGatewayDataDir(), 'openAwork.db');
}

async function fileBytes(path: string): Promise<number> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

/** 递归统计目录体积；用 `lstat` 跳过符号链接，避免把外部大目录算进来。 */
async function directoryUsage(name: string, path: string): Promise<StorageDirectoryUsage> {
  let bytes = 0;
  let files = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 6) return;
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const entry of names) {
      const child = join(dir, entry);
      try {
        const info = await lstat(child);
        if (info.isSymbolicLink()) continue;
        if (info.isDirectory()) {
          await walk(child, depth + 1);
          continue;
        }
        if (!info.isFile()) continue;
        bytes += info.size;
        files += 1;
      } catch {
        // 并发删除 / 权限变化：跳过即可，概览不需要精确到最后一次写入。
      }
    }
  };
  await walk(path, 0);
  return { name, bytes, files };
}

export async function readStorageOverview(input?: {
  /** 是否顺带用 `dbstat` 算表级占用（分钟级，默认走缓存）。 */
  readonly analyzeTables?: boolean;
}): Promise<StorageOverview> {
  const pageCount = sqliteGet<{ page_count: number }>('PRAGMA page_count')?.page_count ?? 0;
  const pageSize = sqliteGet<{ page_size: number }>('PRAGMA page_size')?.page_size ?? 0;
  const freelistCount =
    sqliteGet<{ freelist_count: number }>('PRAGMA freelist_count')?.freelist_count ?? 0;

  const dataDir = resolveGatewayDataDir();
  const [walBytes, snapshots, toolOutputs, fileBackups, artifacts, repos] = await Promise.all([
    fileBytes(`${databaseFilePath()}-wal`),
    directoryUsage('snapshots', join(dataDir, 'snapshots')),
    directoryUsage('tool-outputs', join(dataDir, 'tool-outputs')),
    directoryUsage('file-backups', join(dataDir, 'file-backups')),
    directoryUsage('artifacts', join(dataDir, 'artifacts')),
    directoryUsage('repos', join(dataDir, 'repos')),
  ]);

  let tableUsage = tableUsageCache?.rows ?? null;
  let tableUsageComputedAt = tableUsageCache?.at ?? null;
  const cacheFresh =
    tableUsageCache !== null && Date.now() - tableUsageCache.at < TABLE_SIZES_TTL_MS;
  if (input?.analyzeTables === true && !cacheFresh) {
    try {
      const rows = sqliteAll<{ name: string; bytes: number }>(
        // 只取前 12 名：尾部都是几百 KB 的小表，列出来只是噪音。
        'SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 12',
      );
      tableUsage = rows.map((row) => ({ name: row.name, bytes: row.bytes ?? 0 }));
      tableUsageComputedAt = Date.now();
      tableUsageCache = { at: tableUsageComputedAt, rows: tableUsage };
    } catch {
      // 该 SQLite 构建没编译 dbstat：保持 null，前端显示「无法分析」而不是报错。
      tableUsage = null;
      tableUsageComputedAt = null;
    }
  }

  return {
    databaseBytes: pageCount * pageSize,
    walBytes,
    freeBytes: freelistCount * pageSize,
    pageCount,
    freelistCount,
    tableUsage,
    tableUsageComputedAt,
    directories: [snapshots, toolOutputs, fileBackups, artifacts, repos],
  };
}

export function previewStoragePrune(olderThanDays: number): StoragePrunePreview {
  const counts: StoragePruneCounts = {
    sessionRunEvents: 0,
    sessionEntries: 0,
    sessionSnapshots: 0,
  };
  let truncated = false;
  for (const { key, table } of PRUNE_TABLES) {
    const result = countExpired(table, olderThanDays);
    counts[key] = result.count;
    truncated = truncated || result.truncated;
  }
  return {
    ...counts,
    olderThanDays,
    cutoff: `-${olderThanDays} days`,
    truncated,
  };
}

/**
 * 分批删除过期明细。
 *
 * `session_snapshots` 没有单列主键（复合主键），所以统一用 `rowid` 做批定位：
 * 三张表都是普通表，rowid 一定存在，且 `rowid IN (SELECT ... LIMIT n)` 是 SQLite
 * 上唯一既能分批、又不依赖 `SQLITE_ENABLE_UPDATE_DELETE_LIMIT` 的写法。
 */
export async function runStoragePrune(olderThanDays: number): Promise<StoragePruneResult> {
  const counts: StoragePruneCounts = {
    sessionRunEvents: 0,
    sessionEntries: 0,
    sessionSnapshots: 0,
  };
  let exhausted = false;

  for (const { key, table } of PRUNE_TABLES) {
    for (;;) {
      const total = counts.sessionRunEvents + counts.sessionEntries + counts.sessionSnapshots;
      if (total >= MAX_ROWS_PER_REQUEST) {
        exhausted = true;
        break;
      }
      const changes = sqliteRunWithChanges(
        `DELETE FROM ${table}
          WHERE rowid IN (
            SELECT rowid FROM ${table} WHERE ${EXPIRED_SCOPE} LIMIT ${BATCH_ROWS}
          )`,
        [`-${olderThanDays} days`],
      );
      if (changes === 0) break;
      counts[key] += changes;
      await yieldToEventLoop();
    }
    if (exhausted) break;
  }

  return { ...counts, olderThanDays, cutoff: `-${olderThanDays} days`, exhausted };
}
