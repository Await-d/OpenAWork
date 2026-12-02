/**
 * 会话过程日志归档：把「很久没动过的已终结会话」的两张过程日志表整段导出成
 * JSONL 落到磁盘，**成功落盘之后**再从库里删掉。
 *
 * ## 为什么需要这一层（与 `db-maintenance.ts` 的分工）
 *
 * `db-maintenance.ts` 的按 scope 裁剪只保留「每个 `client_request_id` 最新 N 条」，
 * 它治的是**单个 scope 内部**的超高行数（一次请求十万条 delta）。但它动不了
 * 「很多个各自都不超限的旧会话」——那些会话的每一行都还在，基线只增不减。实测
 * `session_entry` 192 万行 + `session_run_events` 150 万行，而真正的对话正文
 * （`part_v2` + `message_v2`）只有 24 万行：过程日志是内容的 14 倍。
 *
 * 所以这一层按**会话**粒度整段搬走：导出一份可离线查阅的 JSONL，再删库里的行。
 * 正文一个字都不动（`part_v2` / `message_v2`），会话本身、标题、产物也都保留 ——
 * 用户回到旧会话照样能看到完整对话，只是「断线重连能重放多少过程」变少了。
 *
 * ## 顺序不变量：先落盘，再删库（不可颠倒）
 *
 * 这是整个模块唯一真正重要的约束，四步缺一即可能丢数据：
 *
 *   a. 写 `<archiveDir>/<sessionId>.jsonl.tmp-<random>`，一批一批写并逐批 flush；
 *   b. `fsyncSync` + close，然后 `renameSync` 到最终路径 —— **rename 成功之前
 *      一个字节的库行都不许删**；
 *   c. rename 之后才分批 `DELETE`（每批一个 `BEGIN IMMEDIATE` 事务）；
 *   d. rename 之前任何一步抛错，删掉临时文件并原样抛出 —— 库必须毫发无损。
 *
 * 换句话说：宁可这次没归档成功（下次启动重试），也不能出现「文件没写成、行已经
 * 删了」。反过来「文件写成了、行没删掉」是可自愈的 —— 下次运行会用库里的内容
 * **覆盖**同名文件（内容由库重新生成，所以天然一致），然后接着删。
 *
 * ## 安全边界（与裁剪同口径）
 *
 * - 只归档 `state_status NOT IN ('running','paused')` 的已终结会话：活会话的重放
 *   缓冲是断线重连的唯一依据，搬走就等于断流。
 * - 只动 `session_entry` / `session_run_events`。
 * - 任何异常只告警、不阻断启动（归档失败远好过起不来）。
 *
 * 一处**刻意与裁剪不同**的取舍：`client_request_id IS NULL` 的 legacy 行
 * **照样归档并删除**。裁剪路径永久跳过它们（`planScopeRowTrim` 显式
 * `client_request_id IS NOT NULL`），因为按 scope 保留最新 N 条对「没有 scope」的
 * 行无从下手；如果归档也跳过，这批行就成了永远删不掉、也永远涨不上去的存量 ——
 * 而它们恰恰是最老的一批。归档把内容完整写进 JSONL 之后再删，数据不丢，
 * 只是不再占库。
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import type { DbMaintenanceLog, MaintenanceQueryApi, MaintenanceRow } from './db-maintenance.js';

/** 归档目录名（相对数据根目录）。 */
const ARCHIVE_DIR_NAME = 'session-log-archive';

/** 每批读/删多少行。删除批次决定单次持写锁的时长，所以默认比裁剪的 5000 小。 */
const DEFAULT_BATCH_ROWS = 2000;

/** 批间让出事件循环的毫秒数。 */
const DEFAULT_BATCH_PAUSE_MS = 10;

/** 单次运行最多归档多少个会话（每个会话都要整段导出，必须封顶）。 */
const DEFAULT_MAX_SESSIONS = 20;

export interface ArchivePlanEntry {
  sessionId: string;
  /** 会话最后一次活跃时间（`sessions.updated_at` 原值，用于日志与排障）。 */
  updatedAt: string;
}

export interface ArchivePlan {
  sessions: ArchivePlanEntry[];
  /** 计划内所有会话的两张表行数之和（只用于日志，不参与任何判断）。 */
  totalRows: number;
}

export interface ArchiveConfig {
  /** 会话「多久没活跃」才归档；`0` = 关闭整个机制（默认）。 */
  afterDays: number;
  /** 单次运行最多归档多少个会话。 */
  maxSessions: number;
  /** 归档文件落地目录。 */
  archiveDir: string;
  batchRows: number;
  batchPauseMs: number;
}

function readInt(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
  min: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const parsed = Number.parseInt(raw, 10);
  // 写错就回落默认值：错误的环境变量不该把归档变成「删空」或「永不执行」。
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

/**
 * 解析归档配置。
 *
 * `OPENAWORK_DB_ARCHIVE_AFTER_DAYS` 的默认值是 **0（关闭）**，且 0 就是 0 ——
 * **不要**给它编一个 30 天的兜底：归档会真的删行，没被显式打开之前一行都不该动。
 */
export function resolveSessionLogArchiveConfig(
  env: Record<string, string | undefined>,
  dataDir: string,
): ArchiveConfig {
  const rawDir = (env['OPENAWORK_DB_ARCHIVE_DIR'] ?? '').trim();
  return {
    afterDays: readInt(env, 'OPENAWORK_DB_ARCHIVE_AFTER_DAYS', 0, 0),
    maxSessions: readInt(env, 'OPENAWORK_DB_ARCHIVE_MAX_SESSIONS', DEFAULT_MAX_SESSIONS, 1),
    archiveDir: rawDir.length > 0 ? rawDir : join(dataDir, ARCHIVE_DIR_NAME),
    batchRows: DEFAULT_BATCH_ROWS,
    batchPauseMs: DEFAULT_BATCH_PAUSE_MS,
  };
}

function readNumber(value: unknown): number {
  // `node:sqlite` 对大整数可能返回 bigint：漏掉这一支会把「行数很多」读成 0，
  // 计划直接为空 —— 归档静默不执行，而日志里看不出任何异常。
  if (typeof value === 'bigint') return Number(value);
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function readText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 挑出可以整段归档的会话。
 *
 * **只做 `COUNT(*)`，绝不 `SUM(LENGTH(...))`**：后者要读全部 payload，而这段是
 * **每次启动**都要跑的（同 `planScopeRowTrim` 的口径）。实测带 `SUM(LENGTH)`
 * 在千万行级别要几十秒，纯计数只要几秒。
 *
 * 两级查询刻意分开：候选会话先按 `updated_at` 升序取 `maxSessions` 个（最老的
 * 先搬，多次启动自然把积压摊平），**再**对这几个会话逐个计数。反过来写成一条
 * 带 `LIMIT` 的聚合查询，计数会先对全部旧会话算一遍才截断，等于每次启动扫全表。
 */
export function planScopeArchive(
  api: MaintenanceQueryApi,
  options: { olderThanDays: number; maxSessions: number },
): ArchivePlan {
  const plan: ArchivePlan = { sessions: [], totalRows: 0 };
  if (options.olderThanDays <= 0 || options.maxSessions <= 0) return plan;

  const candidates = api.rows(
    `SELECT s.id AS sessionId,
            s.updated_at AS updatedAt
       FROM sessions s
      WHERE s.state_status NOT IN ('running','paused')
        AND s.updated_at < datetime('now', '-' || ? || ' days')
        AND (
          EXISTS (SELECT 1 FROM session_entry e WHERE e.session_id = s.id)
          OR EXISTS (SELECT 1 FROM session_run_events r WHERE r.session_id = s.id)
        )
      ORDER BY s.updated_at ASC
      LIMIT ?`,
    [options.olderThanDays, options.maxSessions],
  );

  for (const row of candidates) {
    const sessionId = readText(row['sessionId']);
    if (sessionId.length === 0) continue;
    const entryRows = readNumber(
      api.first('SELECT COUNT(*) AS total FROM session_entry WHERE session_id = ?', [sessionId])?.[
        'total'
      ],
    );
    const runEventRows = readNumber(
      api.first('SELECT COUNT(*) AS total FROM session_run_events WHERE session_id = ?', [
        sessionId,
      ])?.['total'],
    );
    const total = entryRows + runEventRows;
    // 候选查询已用 EXISTS 保证至少有一行；这里再判一次是防「两次查询之间被别的
    // 路径清掉」——没必要为它产出一个空归档文件。
    if (total === 0) continue;
    plan.sessions.push({ sessionId, updatedAt: readText(row['updatedAt']) });
    plan.totalRows += total;
  }

  return plan;
}

/**
 * 一张过程日志表的归档规格。
 *
 * 分页一律用 **rowid 游标**（`rowid > ?` + `ORDER BY rowid`）而不是 `OFFSET`：
 * `OFFSET` 在大表上是 O(offset)，一个会话几十万行时越翻越慢，而 rowid 游标每批
 * 都是索引定位。两张表都有 rowid（`session_entry` 的主键是 TEXT，仍是 rowid 表），
 * 且 rowid 就是插入顺序，对「离线回看」这个用途刚好是正确的顺序。
 */
interface ArchiveTableSpec {
  table: 'session_entry' | 'session_run_events';
  selectSql: string;
  deleteSql: string;
  toLine: (row: MaintenanceRow) => Record<string, unknown>;
}

/**
 * 导出的列是刻意收窄的（对齐归档格式契约）：`table` + `client_request_id` +
 * `seq` + `id` + `created_at` + 载荷（`data` / `payload_json`，后者另带
 * `event_type`）。`user_id` 不导出 —— 归档文件是明文落在磁盘上的，而它对这个
 * 用途（回看过程日志）没有信息价值。
 */
const ARCHIVE_TABLE_SPECS: readonly ArchiveTableSpec[] = [
  {
    table: 'session_entry',
    selectSql: `SELECT rowid AS archiveRowId, id, client_request_id, seq, created_at, data
                   FROM session_entry
                  WHERE session_id = ? AND rowid > ?
                  ORDER BY rowid ASC
                  LIMIT ?`,
    deleteSql: `DELETE FROM session_entry
                  WHERE rowid IN (
                    SELECT rowid FROM session_entry
                     WHERE session_id = ?
                     ORDER BY rowid ASC
                     LIMIT ?
                  )`,
    toLine: (row) => ({
      table: 'session_entry',
      client_request_id: row['client_request_id'] ?? null,
      seq: row['seq'] ?? null,
      id: row['id'] ?? null,
      created_at: row['created_at'] ?? null,
      data: row['data'] ?? null,
    }),
  },
  {
    table: 'session_run_events',
    selectSql: `SELECT rowid AS archiveRowId, id, client_request_id, seq, event_type, created_at, payload_json
                   FROM session_run_events
                  WHERE session_id = ? AND rowid > ?
                  ORDER BY rowid ASC
                  LIMIT ?`,
    deleteSql: `DELETE FROM session_run_events
                  WHERE rowid IN (
                    SELECT rowid FROM session_run_events
                     WHERE session_id = ?
                     ORDER BY rowid ASC
                     LIMIT ?
                  )`,
    toLine: (row) => ({
      table: 'session_run_events',
      client_request_id: row['client_request_id'] ?? null,
      seq: row['seq'] ?? null,
      id: row['id'] ?? null,
      created_at: row['created_at'] ?? null,
      event_type: row['event_type'] ?? null,
      payload_json: row['payload_json'] ?? null,
    }),
  },
];

export interface ArchiveSessionOptions {
  sessionId: string;
  archiveDir: string;
  batchRows: number;
  batchPauseMs: number;
}

export interface ArchiveSessionResult {
  writtenRows: number;
  removedRows: number;
  filePath: string;
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    /* 临时文件可能根本没创建成功（open 就失败了）；清理失败不值得盖住原始错误 */
  }
}

/**
 * 把两张表里该会话的行逐批写进文件。返回写入行数。
 *
 * 每批 `writeSync` 一次（writeSync 会写穿到内核，不再自己攒缓冲）；**fsync 只在
 * 全部写完做一次** —— 每批 fsync 会让一个几十万行的会话多出几百次磁盘屏障，
 * 而「内容已落盘」这件事只需要在 rename 之前成立。
 */
async function writeArchiveBatches(
  api: MaintenanceQueryApi,
  fd: number,
  options: ArchiveSessionOptions,
): Promise<number> {
  let written = 0;
  for (const spec of ARCHIVE_TABLE_SPECS) {
    let lastRowId = 0;
    for (;;) {
      const rows = api.rows(spec.selectSql, [options.sessionId, lastRowId, options.batchRows]);
      if (rows.length === 0) break;
      const chunk = rows.map((row) => `${JSON.stringify(spec.toLine(row))}\n`).join('');
      writeSync(fd, chunk);
      written += rows.length;
      const tail = rows[rows.length - 1];
      const rowId = readNumber(tail?.['archiveRowId']);
      // 防御：游标没前进就停，否则一个异常的 rowid 会让这里原地打转写爆磁盘。
      if (rowId <= lastRowId) break;
      lastRowId = rowId;
      if (options.batchPauseMs > 0) await pause(options.batchPauseMs);
    }
  }
  return written;
}

/**
 * 分批删掉该会话的行。返回实际删除行数。
 *
 * 每批一个独立事务（`BEGIN IMMEDIATE` + 提交），单批持写锁是毫秒级：归档虽然跑在
 * 启动期（此刻没有别的连接），但这个函数在手工场景下也可能在线跑，绝不在这里开
 * 一个大事务。
 */
async function deleteArchivedRows(
  api: MaintenanceQueryApi,
  options: ArchiveSessionOptions,
): Promise<number> {
  let removed = 0;
  for (const spec of ARCHIVE_TABLE_SPECS) {
    for (;;) {
      let changes = 0;
      api.exec('BEGIN IMMEDIATE');
      try {
        changes = api.run(spec.deleteSql, [options.sessionId, options.batchRows]);
        api.exec('COMMIT');
      } catch (error) {
        try {
          api.exec('ROLLBACK');
        } catch {
          /* 事务可能已被 SQLite 自动回滚（例如锁超时），这里的失败不影响向上抛出 */
        }
        throw error;
      }
      if (changes === 0) break;
      removed += changes;
      if (options.batchPauseMs > 0) await pause(options.batchPauseMs);
    }
  }
  return removed;
}

/**
 * 归档单个会话的过程日志。
 *
 * 顺序见文件头的「先落盘，再删库」：写临时文件 → fsync → close → rename →
 * 才删行。rename 之前任何一步失败都会删掉临时文件并抛出，**库保持原样**。
 *
 * 同名文件已存在时直接覆盖：内容是由库里的当前行重新生成的，所以「上次归档成功
 * 但删除失败」的残留不会变成陈旧副本。
 */
export async function archiveSessionLogs(
  api: MaintenanceQueryApi,
  options: ArchiveSessionOptions,
): Promise<ArchiveSessionResult> {
  const filePath = join(options.archiveDir, `${options.sessionId}.jsonl`);
  const tempPath = `${filePath}.tmp-${randomUUID()}`;
  let writtenRows = 0;

  try {
    const fd = openSync(tempPath, 'w');
    try {
      writtenRows = await writeArchiveBatches(api, fd, options);
      // 必须在 rename 之前 fsync：rename 只保证「目录项切换」，不保证内容过了页缓存。
      // 少了这一步，掉电后可能得到一个「名字对、内容半截」的归档文件 —— 而那时库行
      // 已经被删掉了。
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, filePath);
  } catch (error) {
    removeQuietly(tempPath);
    throw error;
  }

  if (writtenRows === 0) {
    // 计划阶段已过滤「两张表都没有行」的会话，走到这里只可能是两次查询之间被别的
    // 路径清空了。不留下空文件，也不去碰数据库（没有行可删）。
    removeQuietly(filePath);
    return { writtenRows: 0, removedRows: 0, filePath };
  }

  const removedRows = await deleteArchivedRows(api, options);
  return { writtenRows, removedRows, filePath };
}

/**
 * 启动期归档入口。**永不抛错**：归档失败只告警，不能把网关卡在启动阶段。
 *
 * 关闭时立刻返回，不建目录、不查库 —— 默认就是关闭的（`afterDays = 0`）。
 */
export async function runSessionLogArchive(input: {
  api: MaintenanceQueryApi;
  dataDir: string;
  config?: ArchiveConfig;
  log?: DbMaintenanceLog;
}): Promise<void> {
  const log: DbMaintenanceLog = input.log ?? (() => undefined);
  try {
    const config = input.config ?? resolveSessionLogArchiveConfig(process.env, input.dataDir);
    // 0 = 关闭。绝不兜底成 30 天：归档会真的删行，没被显式打开之前一行都不该动。
    if (config.afterDays <= 0) return;
    mkdirSync(config.archiveDir, { recursive: true });

    const plan = planScopeArchive(input.api, {
      olderThanDays: config.afterDays,
      maxSessions: config.maxSessions,
    });
    if (plan.sessions.length === 0) return;

    log(
      'info',
      `[db-archive] ${plan.sessions.length} 个会话的过程日志已 ${config.afterDays} 天未活跃，` +
        `共 ${plan.totalRows} 行，开始归档到 ${config.archiveDir}`,
    );

    let archived = 0;
    let removed = 0;
    for (const entry of plan.sessions) {
      try {
        const result = await archiveSessionLogs(input.api, {
          sessionId: entry.sessionId,
          archiveDir: config.archiveDir,
          batchRows: config.batchRows,
          batchPauseMs: config.batchPauseMs,
        });
        archived += 1;
        removed += result.removedRows;
        log(
          'info',
          `[db-archive] ${entry.sessionId} 已归档 ${result.writtenRows} 行、` +
            `从库中删除 ${result.removedRows} 行 → ${result.filePath}`,
        );
      } catch (error) {
        // 单个会话失败不牵连其它会话：库里的行原样保留，下次启动会重试同一个会话
        // （计划按 updated_at 升序取最老的，失败的那个仍排在最前面）。
        log(
          'warn',
          `[db-archive] ${entry.sessionId} 归档失败（跳过，下次启动重试）：${describeError(error)}`,
        );
      }
    }

    log('info', `[db-archive] 本轮归档 ${archived} 个会话，删除 ${removed} 行过程日志`);
  } catch (error) {
    log('warn', `[db-archive] 归档中止（不影响启动）：${describeError(error)}`);
  }
}
