/**
 * 会话自动清理的配置存储：**DB 优先，环境变量兜底**。
 *
 * ## 为什么要有这一层
 *
 * 自动清理原先只能通过环境变量配置。这带来两个真实问题：
 *
 * 1. **桌面端根本开不了** —— Tauri sidecar 的环境变量是白名单注入
 *    （`apps/desktop/src-tauri/src/lib.rs` 只传 GATEWAY_PORT / OPENAWORK_DATA_DIR 等），
 *    用户没有任何途径给 sidecar 加一个 `OPENAWORK_SESSION_AUTO_DELETE_IDLE_DAYS`。
 * 2. **改一次配置要重启网关** —— 而重启网关会把正在跑的会话一起打断。
 *
 * 落库后这两个问题一起消失：设置页可改、改完热生效、桌面端自动可用。
 *
 * ## 优先级（顺序不可调换）
 *
 * 1. `OPENAWORK_DISABLE_SESSION_AUTO_DELETE=1` —— 部署级**硬禁用**，压过一切（含 DB）。
 *    运维说「这台机器不许删」时，页面上的开关不该能推翻它。
 * 2. **DB 行存在** → 用 DB（页面保存过就以页面为准）。
 * 3. **DB 无行 + env 配了 IDLE_DAYS** → 用 env（部署脚本 / 容器的既有用法继续有效）。
 * 4. 两者都没有 → 未启用。
 *
 * `source` 字段把这四种情况如实告诉 UI：`'db' | 'env' | 'none'` + `hardDisabled`。
 * **不要**把它简化成「只要解析出配置就显示已启用」—— 用户改过 env 却没生效时，
 * 唯一能解释原因的就是这个字段。
 *
 * ## 每次读取都查库
 *
 * 与 `message-limits-store.ts` 同口径：不做进程内缓存。sweep 是低频操作（默认 6 小时
 * 一轮），一次索引查找的成本可以忽略，换来的是「保存即生效」而不需要任何失效广播。
 */

import { z } from 'zod';
import { sqliteGet, sqliteRun } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';

/**
 * 各字段的合法区间。
 *
 * 上限不是装饰：`maxScannedRootsPerSweep` 拉到百万级就等于没有扫描上限，
 * 一轮 sweep 会在同步 SQLite 上跑几分钟；`idleDays` 上限 10 年足够覆盖任何真实
 * 场景，再大只是把「永不清理」伪装成「已配置」。
 */
export const SESSION_AUTO_DELETE_BOUNDS = {
  idleDays: { min: 1, max: 3650, default: 30 },
  maxRootsPerSweep: { min: 1, max: 10_000, default: 100 },
  maxSessionsPerSweep: { min: 1, max: 50_000, default: 500 },
  maxScannedRootsPerSweep: { min: 1, max: 50_000, default: 2000 },
  batchSize: { min: 1, max: 500, default: 20 },
  intervalHours: { min: 1, max: 720, default: 6 },
  startDelayMs: { min: 1_000, max: 86_400_000, default: 600_000 },
} as const;

/** 配置来源：页面保存过 / 环境变量 / 未启用。 */
export type SessionAutoDeleteConfigSource = 'db' | 'env' | 'none';

export interface SessionAutoDeleteConfig {
  idleDays: number;
  dryRun: boolean;
  maxRootsPerSweep: number;
  maxSessionsPerSweep: number;
  /** 单轮最多扫描多少个候选根（防止「删不动但扫得完」的长跑）。 */
  maxScannedRootsPerSweep: number;
  batchSize: number;
  intervalMs: number;
  startDelayMs: number;
}

/** 可写的配置项（`intervalMs` 在 UI / API 层用小时表达，落库也只存小时）。 */
export interface SessionAutoDeleteSettingsInput {
  enabled: boolean;
  idleDays: number;
  dryRun: boolean;
  maxRootsPerSweep: number;
  maxSessionsPerSweep: number;
  maxScannedRootsPerSweep: number;
  batchSize: number;
  intervalHours: number;
  startDelayMs: number;
}

const boundedInt = (bounds: { min: number; max: number }) =>
  z.number().int().min(bounds.min).max(bounds.max);

export const sessionAutoDeleteSettingsSchema = z
  .object({
    enabled: z.boolean(),
    idleDays: boundedInt(SESSION_AUTO_DELETE_BOUNDS.idleDays),
    dryRun: z.boolean(),
    maxRootsPerSweep: boundedInt(SESSION_AUTO_DELETE_BOUNDS.maxRootsPerSweep),
    maxSessionsPerSweep: boundedInt(SESSION_AUTO_DELETE_BOUNDS.maxSessionsPerSweep),
    maxScannedRootsPerSweep: boundedInt(SESSION_AUTO_DELETE_BOUNDS.maxScannedRootsPerSweep),
    batchSize: boundedInt(SESSION_AUTO_DELETE_BOUNDS.batchSize),
    intervalHours: boundedInt(SESSION_AUTO_DELETE_BOUNDS.intervalHours),
    startDelayMs: boundedInt(SESSION_AUTO_DELETE_BOUNDS.startDelayMs),
  })
  .strict();

interface StoredSettingsRow {
  batch_size: number;
  dry_run: number;
  enabled: number;
  idle_days: number;
  interval_hours: number;
  max_roots: number;
  max_scanned: number;
  max_sessions: number;
  start_delay_ms: number;
}

function readEnvInt(name: string, fallback: number, minimum: number): number {
  const raw = globalThis.process?.env[name];
  if (raw === undefined || raw === null || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < minimum) return fallback;
  return Math.floor(parsed);
}

function readEnvFlag(name: string): boolean {
  return globalThis.process?.env[name] === '1';
}

/**
 * 部署级硬禁用（`OPENAWORK_DISABLE_SESSION_AUTO_DELETE=1`）。
 *
 * 与「页面上的开关关掉了」不是一回事：那个是用户意愿，这个是运维约束。
 * UI 据此把整块表单置为只读并说明原因 —— 让人对着一个必然保存失败的开关反复点，
 * 比直接说「这台机器被禁用了」糟糕得多。
 */
export function isSessionAutoDeleteHardDisabled(): boolean {
  return readEnvFlag('OPENAWORK_DISABLE_SESSION_AUTO_DELETE');
}

function toStoredRow(row: StoredSettingsRow): SessionAutoDeleteSettingsInput | null {
  const parsed = sessionAutoDeleteSettingsSchema.safeParse({
    enabled: row.enabled !== 0,
    idleDays: row.idle_days,
    dryRun: row.dry_run !== 0,
    maxRootsPerSweep: row.max_roots,
    maxSessionsPerSweep: row.max_sessions,
    maxScannedRootsPerSweep: row.max_scanned,
    batchSize: row.batch_size,
    intervalHours: row.interval_hours,
    startDelayMs: row.start_delay_ms,
  });
  if (!parsed.success) {
    // 手改库 / 旧版本写入的越界值：当作没有配置，回落到环境变量。
    // 直接 clamp 会静默改掉用户的选择，而越界值往往意味着有人在排查问题。
    logGatewayWarn('会话自动清理配置损坏，已回落到环境变量。', { issues: parsed.error.issues });
    return null;
  }
  return parsed.data;
}

/** 读取页面保存的配置；从未保存过时返回 `null`。 */
export function readSessionAutoDeleteStoredSettings(): SessionAutoDeleteSettingsInput | null {
  const row = sqliteGet<StoredSettingsRow>(
    `SELECT enabled, idle_days, dry_run, max_roots, max_sessions, max_scanned,
            batch_size, interval_hours, start_delay_ms
       FROM session_auto_delete_settings WHERE id = 1`,
  );
  return row ? toStoredRow(row) : null;
}

/** 保存配置（单行 upsert）。调用方负责校验与热生效。 */
export function writeSessionAutoDeleteSettings(input: SessionAutoDeleteSettingsInput): void {
  const validated = sessionAutoDeleteSettingsSchema.parse(input);
  sqliteRun(
    `INSERT INTO session_auto_delete_settings
       (id, enabled, idle_days, dry_run, max_roots, max_sessions, max_scanned,
        batch_size, interval_hours, start_delay_ms, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET
       enabled = excluded.enabled,
       idle_days = excluded.idle_days,
       dry_run = excluded.dry_run,
       max_roots = excluded.max_roots,
       max_sessions = excluded.max_sessions,
       max_scanned = excluded.max_scanned,
       batch_size = excluded.batch_size,
       interval_hours = excluded.interval_hours,
       start_delay_ms = excluded.start_delay_ms,
       updated_at = datetime('now')`,
    [
      validated.enabled ? 1 : 0,
      validated.idleDays,
      validated.dryRun ? 1 : 0,
      validated.maxRootsPerSweep,
      validated.maxSessionsPerSweep,
      validated.maxScannedRootsPerSweep,
      validated.batchSize,
      validated.intervalHours,
      validated.startDelayMs,
    ],
  );
}

function toConfig(input: SessionAutoDeleteSettingsInput): SessionAutoDeleteConfig {
  return {
    idleDays: input.idleDays,
    dryRun: input.dryRun,
    maxRootsPerSweep: input.maxRootsPerSweep,
    maxSessionsPerSweep: input.maxSessionsPerSweep,
    maxScannedRootsPerSweep: input.maxScannedRootsPerSweep,
    batchSize: input.batchSize,
    intervalMs: input.intervalHours * 3_600_000,
    startDelayMs: input.startDelayMs,
  };
}

/**
 * 「什么都没配」时的安全默认值。
 *
 * 只给两条需要它的路径用：设置页在**未启用**状态下点「预览」/「立即运行」——
 * 此时还没有 DB 行也没有 env，但仍要拿一套值去扫一遍给用户看数量。
 * `dryRun` 恒为 `true`：没明确说「不要 dry-run」就按 dry-run 走。
 */
export function buildDefaultSessionAutoDeleteConfig(): SessionAutoDeleteConfig {
  return {
    idleDays: SESSION_AUTO_DELETE_BOUNDS.idleDays.default,
    dryRun: true,
    maxRootsPerSweep: SESSION_AUTO_DELETE_BOUNDS.maxRootsPerSweep.default,
    maxSessionsPerSweep: SESSION_AUTO_DELETE_BOUNDS.maxSessionsPerSweep.default,
    maxScannedRootsPerSweep: SESSION_AUTO_DELETE_BOUNDS.maxScannedRootsPerSweep.default,
    batchSize: SESSION_AUTO_DELETE_BOUNDS.batchSize.default,
    intervalMs: SESSION_AUTO_DELETE_BOUNDS.intervalHours.default * 3_600_000,
    startDelayMs: SESSION_AUTO_DELETE_BOUNDS.startDelayMs.default,
  };
}

/**
 * 环境变量配置（升级前的老用法）。
 *
 * 保留天数必须是 ≥1 的整数：`0` / 负数 / 非法值一律视为未配置，**不得**兜底成某个
 * 「看起来合理」的默认天数 —— 那样用户只是手滑写错一个值，就会开始删数据。
 */
function resolveEnvConfig(): SessionAutoDeleteConfig | null {
  const idleDays = readEnvInt('OPENAWORK_SESSION_AUTO_DELETE_IDLE_DAYS', 0, 1);
  if (idleDays < 1) return null;
  return {
    idleDays,
    dryRun: readEnvFlag('OPENAWORK_SESSION_AUTO_DELETE_DRY_RUN'),
    maxRootsPerSweep: readEnvInt(
      'OPENAWORK_SESSION_AUTO_DELETE_MAX_ROOTS',
      SESSION_AUTO_DELETE_BOUNDS.maxRootsPerSweep.default,
      1,
    ),
    maxSessionsPerSweep: readEnvInt(
      'OPENAWORK_SESSION_AUTO_DELETE_MAX_SESSIONS',
      SESSION_AUTO_DELETE_BOUNDS.maxSessionsPerSweep.default,
      1,
    ),
    maxScannedRootsPerSweep: readEnvInt(
      'OPENAWORK_SESSION_AUTO_DELETE_MAX_SCANNED',
      SESSION_AUTO_DELETE_BOUNDS.maxScannedRootsPerSweep.default,
      1,
    ),
    batchSize: readEnvInt(
      'OPENAWORK_SESSION_AUTO_DELETE_BATCH_SIZE',
      SESSION_AUTO_DELETE_BOUNDS.batchSize.default,
      1,
    ),
    intervalMs:
      readEnvInt(
        'OPENAWORK_SESSION_AUTO_DELETE_INTERVAL_HOURS',
        SESSION_AUTO_DELETE_BOUNDS.intervalHours.default,
        1,
      ) * 3_600_000,
    startDelayMs: readEnvInt(
      'OPENAWORK_SESSION_AUTO_DELETE_START_DELAY_MS',
      SESSION_AUTO_DELETE_BOUNDS.startDelayMs.default,
      1_000,
    ),
  };
}

/**
 * 解析生效配置，并如实报告来源。
 *
 * `config === null` 表示「未启用」。`enabled === false` 的 DB 行同样返回 `null` ——
 * 关掉的开关与从未配置过在**行为**上完全一致，区别只在 `source`（`'db'` vs `'none'`），
 * UI 靠它区分「用户主动关掉」与「从没配过」。
 */
export function resolveSessionAutoDeleteConfigWithSource(): {
  config: SessionAutoDeleteConfig | null;
  source: SessionAutoDeleteConfigSource;
  hardDisabled: boolean;
} {
  const hardDisabled = isSessionAutoDeleteHardDisabled();
  if (hardDisabled) return { config: null, source: 'none', hardDisabled };

  const stored = readSessionAutoDeleteStoredSettings();
  if (stored) {
    return {
      config: stored.enabled ? toConfig(stored) : null,
      source: 'db',
      hardDisabled,
    };
  }

  const envConfig = resolveEnvConfig();
  return {
    config: envConfig,
    source: envConfig ? 'env' : 'none',
    hardDisabled,
  };
}

/** 给设置页的快照：生效值 + 来源 + 权限 + 边界。 */
export function readSessionAutoDeleteSnapshot(canEdit: boolean) {
  const resolved = resolveSessionAutoDeleteConfigWithSource();
  const stored = readSessionAutoDeleteStoredSettings();
  // 表单要显示「如果现在打开开关会用哪些值」——未启用时用 env 或默认值预填，
  // 而不是给一排 0 让用户从零开始填。
  const envConfig = resolveEnvConfig();
  const draft: SessionAutoDeleteSettingsInput = stored ?? {
    enabled: false,
    idleDays: envConfig?.idleDays ?? SESSION_AUTO_DELETE_BOUNDS.idleDays.default,
    dryRun: envConfig?.dryRun ?? false,
    maxRootsPerSweep:
      envConfig?.maxRootsPerSweep ?? SESSION_AUTO_DELETE_BOUNDS.maxRootsPerSweep.default,
    maxSessionsPerSweep:
      envConfig?.maxSessionsPerSweep ?? SESSION_AUTO_DELETE_BOUNDS.maxSessionsPerSweep.default,
    maxScannedRootsPerSweep:
      envConfig?.maxScannedRootsPerSweep ??
      SESSION_AUTO_DELETE_BOUNDS.maxScannedRootsPerSweep.default,
    batchSize: envConfig?.batchSize ?? SESSION_AUTO_DELETE_BOUNDS.batchSize.default,
    intervalHours:
      envConfig === null
        ? SESSION_AUTO_DELETE_BOUNDS.intervalHours.default
        : Math.round(envConfig.intervalMs / 3_600_000),
    startDelayMs: envConfig?.startDelayMs ?? SESSION_AUTO_DELETE_BOUNDS.startDelayMs.default,
  };
  return {
    settings: draft,
    /** 当前是否真的在清理（`settings.enabled` 只是用户意愿，这里才是生效态）。 */
    active: resolved.config !== null,
    source: resolved.source,
    hardDisabled: resolved.hardDisabled,
    canEdit,
    bounds: SESSION_AUTO_DELETE_BOUNDS,
  };
}
