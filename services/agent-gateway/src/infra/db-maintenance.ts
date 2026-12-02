/**
 * 启动期数据库维护：单 scope 行数截断 + 空间回收（阈值化 VACUUM）。
 *
 * ## 为什么放在启动期
 *
 * `VACUUM` 要把整库重写进临时文件再替换，**必须独占**。运行期做会把所有写入
 * 卡在锁上（流式请求直接超时），所以它只能发生在「还没有任何连接」的窗口里 ——
 * 也就是进程启动、`app.listen` 之前。运维脚本
 * （`scripts/db/shrink-session-logs.ts`）仍然保留，用于不想重启的手工场景。
 *
 * ## 两阶段，顺序不可颠倒
 *
 * ① **裁剪**：把每个 `client_request_id` scope 内超过 `maxRowsPerScope` 的旧行
 *    按 `seq` 升序删掉（保留最新 N 条）。这一步本身可以在线做（分批事务），
 *    但启动期顺带做掉，才能和 ② 形成闭环。
 * ② **回收**：只有当 ① **没有剩余工作**、且 `freelist` 占比/体量都过阈值时才
 *    `VACUUM`。否则每次启动都重建一次库，白白多花几分钟。
 *
 * 换句话说：积压很多时，本次启动先把积压裁掉（分多次启动摊完），下一次启动
 * 才真正把文件缩小。`DELETE` 只把页标记为空闲，文件不会自己变小。
 *
 * ## 安全边界（不可放宽）
 *
 * - 只碰 `state_status NOT IN ('running','paused')` 的已终结会话；活会话的重放缓冲不动。
 * - `client_request_id IS NULL` 的 legacy 行一律不动。
 * - 只动 `session_entry` / `session_run_events`；正文在 `part_v2` / `message_v2`。
 * - 每批一个独立事务（缺省 5000 行），批间让出事件循环，避免长时间占住写锁。
 * - 任何异常只告警、不阻断启动（维护失败远好过起不来）。
 *
 * 崩溃残留的 `running` 会话会被跳过（状态对账把它收敛成 idle 后的下一轮才会裁），
 * 这个方向是刻意选的：宁可少删，不可删到正在跑的回合。
 */

import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { runSessionLogArchive } from './session-log-archive.js';

export type MaintenanceSqlParam = string | number | null;

export type MaintenanceRow = Record<string, unknown>;

/**
 * 维护模块需要的全部数据库能力。
 *
 * 刻意不直接依赖 `node:sqlite` / `bun:sqlite` 的具体类：网关用 `DatabaseSync`，
 * 运维脚本用 `bun:sqlite`，两边各自适配一次即可共用同一套 SQL（避免两份实现漂移）。
 */
export interface MaintenanceQueryApi {
  rows(sql: string, params?: readonly MaintenanceSqlParam[]): MaintenanceRow[];
  first(sql: string, params?: readonly MaintenanceSqlParam[]): MaintenanceRow | undefined;
  exec(sql: string): void;
  /** 返回受影响行数。 */
  run(sql: string, params?: readonly MaintenanceSqlParam[]): number;
}

/** `node:sqlite` 的 `DatabaseSync` 与 `bun:sqlite` 的 `Database` 都满足这个形状。 */
export interface MaintenanceSqliteLike {
  prepare(sql: string): {
    all(...params: (string | number | null)[]): unknown[];
    get(...params: (string | number | null)[]): unknown;
    run(...params: (string | number | null)[]): unknown;
  };
  exec(sql: string): unknown;
}

export function createMaintenanceApi(database: MaintenanceSqliteLike): MaintenanceQueryApi {
  return {
    rows: (sql, params = []) => database.prepare(sql).all(...params) as MaintenanceRow[],
    first: (sql, params = []) => database.prepare(sql).get(...params) as MaintenanceRow | undefined,
    exec: (sql) => {
      database.exec(sql);
    },
    run: (sql, params = []) => {
      const result = database.prepare(sql).run(...params) as { changes?: unknown } | undefined;
      return typeof result?.changes === 'number' ? result.changes : Number(result?.changes ?? 0);
    },
  };
}

/** 维护目标。只列被清理的两张过程日志表，正文在 `part_v2` / `message_v2`。 */
export interface MaintenanceTarget {
  label: string;
  table: 'session_entry' | 'session_run_events';
}

export const MAINTENANCE_TARGETS: readonly MaintenanceTarget[] = [
  { label: 'session_run_events', table: 'session_run_events' },
  { label: 'session_entry', table: 'session_entry' },
];

export interface DbMaintenanceConfig {
  enabled: boolean;
  /** 每个 scope 保留多少条；`0` = 不裁剪。 */
  maxRowsPerScope: number;
  /** 单次运行最多删多少行；`0` = 不限。 */
  maxTrimRowsPerRun: number;
  /** VACUUM 的 freelist 占比门槛（0~1）。 */
  vacuumMinFreelistRatio: number;
  /** VACUUM 的 freelist 绝对体量门槛（字节）。 */
  vacuumMinFreelistBytes: number;
  batchRows: number;
  batchPauseMs: number;
  /** VACUUM 前的空闲空间安全系数（最终体积 × 该系数）。 */
  vacuumFreeSpaceFactor: number;
}

export const DEFAULT_DB_MAINTENANCE_CONFIG: DbMaintenanceConfig = {
  enabled: true,
  maxRowsPerScope: 2000,
  maxTrimRowsPerRun: 2_000_000,
  vacuumMinFreelistRatio: 0.15,
  vacuumMinFreelistBytes: 256 * 1024 * 1024,
  batchRows: 5000,
  batchPauseMs: 15,
  vacuumFreeSpaceFactor: 1.2,
};

function readInt(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
  min: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const parsed = Number.parseInt(raw, 10);
  // 写错就回落默认值：错误的环境变量不该把维护变成「删空」或「永不执行」。
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

function readRatio(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) return fallback;
  return parsed;
}

export function resolveDbMaintenanceConfig(
  env: Record<string, string | undefined> = process.env,
): DbMaintenanceConfig {
  const disabled = (env['OPENAWORK_DB_MAINTENANCE'] ?? '').trim().toLowerCase();
  const defaults = DEFAULT_DB_MAINTENANCE_CONFIG;
  return {
    enabled: disabled !== 'off' && disabled !== '0' && disabled !== 'false',
    maxRowsPerScope: readInt(env, 'OPENAWORK_DB_MAX_ROWS_PER_SCOPE', defaults.maxRowsPerScope, 0),
    maxTrimRowsPerRun: readInt(
      env,
      'OPENAWORK_DB_TRIM_MAX_ROWS_PER_RUN',
      defaults.maxTrimRowsPerRun,
      0,
    ),
    vacuumMinFreelistRatio: readRatio(
      env,
      'OPENAWORK_DB_VACUUM_MIN_FREELIST_RATIO',
      defaults.vacuumMinFreelistRatio,
    ),
    vacuumMinFreelistBytes:
      readInt(env, 'OPENAWORK_DB_VACUUM_MIN_FREELIST_MB', 256, 0) * 1024 * 1024,
    batchRows: readInt(env, 'OPENAWORK_DB_MAINTENANCE_BATCH_ROWS', defaults.batchRows, 100),
    batchPauseMs: readInt(env, 'OPENAWORK_DB_MAINTENANCE_BATCH_PAUSE_MS', defaults.batchPauseMs, 0),
    vacuumFreeSpaceFactor: defaults.vacuumFreeSpaceFactor,
  };
}

export interface OversizedScope {
  sessionId: string;
  clientRequestId: string;
  total: number;
}

export interface ScopeTrimPlan {
  target: MaintenanceTarget;
  scopes: OversizedScope[];
  excessRows: number;
}

function readNumber(value: unknown): number {
  // `node:sqlite` 对大整数可能返回 bigint：漏掉这一支会让「行数很多」被读成 0，
  // 计划直接为空 —— 维护静默不执行，而日志里看不出任何异常。
  if (typeof value === 'bigint') return Number(value);
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function readText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * 找出需要裁剪的 scope。
 *
 * **只做 `COUNT(*)` 分组，不要带 `SUM(LENGTH(data))`**：后者要读全部 payload，
 * 而这段是**每次启动**都要跑的。实测（18.8GB 库、`session_run_events` 550 万行 /
 * 2.6GB payload）带 `SUM(LENGTH)` 要 ~45s，纯计数只要几秒——启动期维护本身是为了
 * 省事，不能先给每次启动加一分钟。体积估算由手工脚本（按待删 scope 逐条算）提供。
 */
export function planScopeRowTrim(
  api: MaintenanceQueryApi,
  target: MaintenanceTarget,
  maxRowsPerScope: number,
): ScopeTrimPlan {
  const plan: ScopeTrimPlan = { target, scopes: [], excessRows: 0 };
  if (maxRowsPerScope <= 0) return plan;
  const rows = api.rows(
    `SELECT t.session_id AS sessionId,
            t.client_request_id AS clientRequestId,
            COUNT(*) AS total
       FROM ${target.table} t
      WHERE t.client_request_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM sessions s
           WHERE s.id = t.session_id
             AND s.state_status NOT IN ('running','paused')
        )
      GROUP BY t.session_id, t.client_request_id
     HAVING COUNT(*) > ?
      ORDER BY total DESC`,
    [maxRowsPerScope],
  );
  for (const row of rows) {
    const total = readNumber(row['total']);
    plan.scopes.push({
      sessionId: readText(row['sessionId']),
      clientRequestId: readText(row['clientRequestId']),
      total,
    });
    plan.excessRows += Math.max(total - maxRowsPerScope, 0);
  }
  return plan;
}

export type DbMaintenanceLog = (level: 'info' | 'warn', message: string, fields?: unknown) => void;

export interface TrimScopeRowExcessResult {
  deleted: number;
  /** 因为行数预算耗尽而没处理完的 scope 数（>0 表示本轮不完整）。 */
  remainingScopes: number;
  budgetExhausted: boolean;
}

/**
 * 按 scope 删掉最旧的超限行。
 *
 * 顺序固定为 `seq ASC, id ASC`：`seq` 是 flush 时按会话单调分配的，同一 scope 内
 * 的事件先后完全由它表达（时间戳只有毫秒精度，密集 delta 会并列）。
 */
export async function trimScopeRowExcess(
  api: MaintenanceQueryApi,
  target: MaintenanceTarget,
  options: {
    scopes: readonly OversizedScope[];
    maxRowsPerScope: number;
    maxTrimRows: number;
    batchRows: number;
    batchPauseMs: number;
  },
): Promise<TrimScopeRowExcessResult> {
  let deleted = 0;
  let remainingScopes = 0;
  let budgetExhausted = false;

  for (const [scopeIndex, scope] of options.scopes.entries()) {
    let remaining = scope.total - options.maxRowsPerScope;
    while (remaining > 0) {
      if (options.maxTrimRows > 0 && deleted >= options.maxTrimRows) {
        budgetExhausted = true;
        break;
      }
      const batchSize =
        options.maxTrimRows > 0
          ? Math.min(options.batchRows, remaining, options.maxTrimRows - deleted)
          : Math.min(options.batchRows, remaining);
      let changes = 0;
      api.exec('BEGIN IMMEDIATE');
      try {
        changes = api.run(
          `DELETE FROM ${target.table}
            WHERE rowid IN (
              SELECT rowid FROM ${target.table}
               WHERE session_id = ? AND client_request_id = ?
               ORDER BY seq ASC, id ASC
               LIMIT ?
            )`,
          [scope.sessionId, scope.clientRequestId, batchSize],
        );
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
      deleted += changes;
      remaining -= changes;
      // 让出事件循环：即便是启动期，也别把单次 CPU/IO 切片拉得过长。
      await new Promise((resolve) => setTimeout(resolve, options.batchPauseMs));
    }
    if (budgetExhausted) {
      remainingScopes = options.scopes.length - scopeIndex;
      break;
    }
  }

  return { deleted, remainingScopes, budgetExhausted };
}

export interface VacuumStats {
  pageCount: number;
  pageSize: number;
  freelistPages: number;
  freelistBytes: number;
  /** freelist 占总页数的比例（0~1）。 */
  freelistRatio: number;
  /** VACUUM 之后的预期文件体积。 */
  estimatedFinalBytes: number;
}

export function readVacuumStats(api: MaintenanceQueryApi): VacuumStats {
  const pageCount = readNumber(api.first('PRAGMA page_count')?.['page_count']);
  const pageSize = readNumber(api.first('PRAGMA page_size')?.['page_size']);
  const freelistPages = readNumber(api.first('PRAGMA freelist_count')?.['freelist_count']);
  const freelistBytes = freelistPages * pageSize;
  return {
    pageCount,
    pageSize,
    freelistPages,
    freelistBytes,
    freelistRatio: pageCount > 0 ? freelistPages / pageCount : 0,
    estimatedFinalBytes: Math.max(pageCount - freelistPages, 0) * pageSize,
  };
}

function readAvailableBytes(path: string): number | null {
  try {
    const stats = statfsSync(path);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

export interface VacuumDatabaseResult {
  vacuumed: boolean;
  reason?: string;
  /** 校验时刻的实际可用字节（`null`/缺省 = 读不到文件系统信息，此时不做拦截）。 */
  availableBytes?: number;
  /** 按「最终体积 × 安全系数」算出的需求字节。 */
  requiredBytes?: number;
  /** 差额（不足时才 > 0）。 */
  shortfallBytes?: number;
}

/**
 * 执行 VACUUM。
 *
 * 磁盘余量按「最终体积 × 安全系数」校验：VACUUM 会在同目录写一份新库，
 * 空间不足时它会失败并把磁盘塞满（其它一切跟着挂），不如提前跳过留给人工处理。
 *
 * 返回差额而不只是「失败」：调用方要能告诉用户「差多少、腾多少就够」。只报
 * 「空间不足」等于把问题原样丢回给用户——而这条跳过路径的后果很重（库停在峰值，
 * 下次更新要一整份峰值大小的备份空间，于是更新失败），所以文案必须能连到那一步。
 *
 * `readAvailable` 是测试注入点：真实路径走 `statfsSync`，单测里没法造出
 * 「磁盘只剩 1GB」的环境，不注入就只能覆盖「空间充足」那一半。
 */
export function vacuumDatabase(
  api: MaintenanceQueryApi,
  input: {
    dbPath: string;
    stats: VacuumStats;
    freeSpaceFactor: number;
    readAvailable?: (path: string) => number | null;
  },
): VacuumDatabaseResult {
  const readAvailable = input.readAvailable ?? readAvailableBytes;
  const available = readAvailable(dirname(input.dbPath));
  const required = Math.ceil(input.stats.estimatedFinalBytes * input.freeSpaceFactor);
  if (available !== null && available < required) {
    const shortfall = required - available;
    return {
      vacuumed: false,
      availableBytes: available,
      requiredBytes: required,
      shortfallBytes: shortfall,
      reason:
        `磁盘余量不足（可用 ${(available / 1024 / 1024).toFixed(0)}MB，` +
        `VACUUM 需要约 ${(required / 1024 / 1024).toFixed(0)}MB，` +
        `差 ${(shortfall / 1024 / 1024).toFixed(0)}MB）`,
    };
  }
  api.exec('VACUUM');
  return { vacuumed: true, availableBytes: available ?? undefined, requiredBytes: required };
}

/**
 * 启动期维护入口。**永不抛错**：维护失败只告警，不能把网关卡在启动阶段。
 */
export async function runStartupDatabaseMaintenance(input: {
  api: MaintenanceQueryApi;
  dbPath: string;
  config?: DbMaintenanceConfig;
  log?: DbMaintenanceLog;
  /** 测试注入点：默认读真实文件系统，见 `vacuumDatabase`。 */
  readAvailableBytes?: (path: string) => number | null;
}): Promise<void> {
  const config = input.config ?? resolveDbMaintenanceConfig();
  const log: DbMaintenanceLog = input.log ?? (() => undefined);
  if (!config.enabled) return;

  // 归档必须排在裁剪之前：裁剪按 scope 只保留最新 N 条，先裁就把「完整历史」裁掉了，
  // 归档出来的文件只剩尾部 —— 等于用归档的名义丢数据。
  // 归档不参与 `drained` 判定：它是「把整段搬走」，不是「本轮还没裁完」，所以失败或
  // 有剩余会话都不该挡住 VACUUM —— 反过来它删掉的大量行正好会让 freelist 达到阈值。
  try {
    await runSessionLogArchive({ api: input.api, dataDir: dirname(input.dbPath), log });
  } catch (error) {
    // `runSessionLogArchive` 内部已吞掉业务异常，这里只兜住「连日志都抛」这类意外。
    log(
      'warn',
      `[db-maintenance] 过程日志归档失败（跳过，不影响启动）：` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let drained = true;
  if (config.maxRowsPerScope > 0) {
    for (const target of MAINTENANCE_TARGETS) {
      try {
        const plan = planScopeRowTrim(input.api, target, config.maxRowsPerScope);
        if (plan.scopes.length === 0) continue;
        log(
          'info',
          `[db-maintenance] ${target.label} 存在 ${plan.scopes.length} 个超长 scope，` +
            `待裁剪 ${plan.excessRows} 行，每个 scope 保留最新 ${config.maxRowsPerScope} 条`,
        );
        const result = await trimScopeRowExcess(input.api, target, {
          scopes: plan.scopes,
          maxRowsPerScope: config.maxRowsPerScope,
          maxTrimRows: config.maxTrimRowsPerRun,
          batchRows: config.batchRows,
          batchPauseMs: config.batchPauseMs,
        });
        log(
          'info',
          `[db-maintenance] ${target.label} 已裁剪 ${result.deleted} 行` +
            (result.remainingScopes > 0
              ? `，仍有 ${result.remainingScopes} 个 scope 待下次启动处理`
              : ''),
        );
        if (result.budgetExhausted || result.remainingScopes > 0) drained = false;
      } catch (error) {
        drained = false;
        log(
          'warn',
          `[db-maintenance] ${target.label} 裁剪失败（跳过，不影响启动）：` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  try {
    if (!drained) {
      log('info', '[db-maintenance] 本轮仍有未完成的裁剪，跳过 VACUUM（下次启动会接着处理）');
      return;
    }
    const stats = readVacuumStats(input.api);
    if (stats.freelistBytes <= 0) return;
    if (
      stats.freelistRatio < config.vacuumMinFreelistRatio ||
      stats.freelistBytes < config.vacuumMinFreelistBytes
    ) {
      log(
        'info',
        `[db-maintenance] freelist ${(stats.freelistBytes / 1024 / 1024).toFixed(0)}MB` +
          `（${(stats.freelistRatio * 100).toFixed(1)}%），未达 VACUUM 阈值，跳过`,
      );
      return;
    }
    log(
      'info',
      `[db-maintenance] 开始 VACUUM：当前 ${((stats.pageCount * stats.pageSize) / 1024 / 1024).toFixed(0)}MB，` +
        `预计缩到 ${(stats.estimatedFinalBytes / 1024 / 1024).toFixed(0)}MB（期间不监听端口）`,
    );
    const startedAt = Date.now();
    const result = vacuumDatabase(input.api, {
      dbPath: input.dbPath,
      stats,
      freeSpaceFactor: config.vacuumFreeSpaceFactor,
      ...(input.readAvailableBytes ? { readAvailable: input.readAvailableBytes } : {}),
    });
    if (!result.vacuumed) {
      // 这条跳过路径的后果必须说清：库停在峰值 → 更新前的整库备份要一整份峰值空间
      // → 更新因空间不足失败。现场（2026-12-01）只报「磁盘余量不足」，用户是在
      // 更新失败时才反推出因果，中间隔了两周。文案要把这段因果和「怎么修」一起给出。
      const mb = (bytes: number): number => Math.ceil(bytes / 1024 / 1024);
      const fileMb = mb(stats.pageCount * stats.pageSize);
      const reclaimMb = mb(stats.freelistBytes);
      const shortfallMb = result.shortfallBytes === undefined ? null : mb(result.shortfallBytes);
      log(
        'warn',
        `[db-maintenance] 跳过 VACUUM：${result.reason ?? '未知原因'}。` +
          `库文件保持 ${fileMb}MB（其中 ${reclaimMb}MB 是已删未回收的空洞）；` +
          `更新前的整库备份需要同等量级的空间，因此下一次更新很可能因空间不足失败。` +
          (shortfallMb === null
            ? '腾出足够空闲后重启网关即可回收。'
            : `腾出至少 ${shortfallMb}MB 空闲后重启网关即可回收。`),
        {
          availableBytes: result.availableBytes ?? null,
          requiredBytes: result.requiredBytes ?? null,
          shortfallBytes: result.shortfallBytes ?? null,
          fileBytes: stats.pageCount * stats.pageSize,
          freelistBytes: stats.freelistBytes,
          estimatedFinalBytes: stats.estimatedFinalBytes,
        },
      );
      return;
    }
    // VACUUM 会把整库重写进 WAL（实测 8GB 库 → 7.96GB WAL）。checkpoint 会把内容
    // 回写主库，但**文件不会自己缩小**：`journal_size_limit` 只在 checkpoint 完成后
    // 生效，而此刻还没有任何连接跑过 checkpoint。启动期是唯一能安全 TRUNCATE 的窗口
    // ——没有并发读者，不会阻塞任何人。不收回这份空洞，「VACUUM 省下 9.8GB」就会被
    // WAL 原样吃掉（现场：主库 17.7GB→7.9GB，WAL 0.04GB→7.96GB，磁盘几乎没变）。
    let walTruncated = false;
    try {
      const checkpoint = input.api.first('PRAGMA wal_checkpoint(TRUNCATE)');
      const busy = readNumber(checkpoint?.['busy']);
      // `log > 0` 说明确实有内容被 checkpoint + 截断；本来就空的 WAL 不算「截断了」。
      walTruncated = busy === 0 && readNumber(checkpoint?.['log']) > 0;
      if (busy !== 0) {
        log('warn', '[db-maintenance] WAL 截断被读事务阻塞，下次 checkpoint 会重试');
      }
    } catch (error) {
      log(
        'warn',
        `[db-maintenance] WAL 截断失败（不影响启动）：` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const after = readVacuumStats(input.api);
    log(
      'info',
      `[db-maintenance] VACUUM 完成，耗时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s，` +
        `现在 ${((after.pageCount * after.pageSize) / 1024 / 1024).toFixed(0)}MB` +
        (walTruncated ? '（WAL 已截断）' : ''),
    );
  } catch (error) {
    log(
      'warn',
      `[db-maintenance] VACUUM 失败（跳过，不影响启动）：` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
