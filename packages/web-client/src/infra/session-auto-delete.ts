import {
  authHeader,
  jsonAuthHeaders,
  expectJson,
  fetchWithTimeout,
  HttpError,
} from '../gateway/http.js';

/** 各字段的合法区间（与网关 `SESSION_AUTO_DELETE_BOUNDS` 一致）。 */
export interface SessionAutoDeleteBounds {
  idleDays: { min: number; max: number; default: number };
  maxRootsPerSweep: { min: number; max: number; default: number };
  maxSessionsPerSweep: { min: number; max: number; default: number };
  maxScannedRootsPerSweep: { min: number; max: number; default: number };
  batchSize: { min: number; max: number; default: number };
  intervalHours: { min: number; max: number; default: number };
  startDelayMs: { min: number; max: number; default: number };
}

export interface SessionAutoDeleteSettings {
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

export type SessionAutoDeleteConfigSource = 'db' | 'env' | 'none';

export interface SessionAutoDeleteSnapshot {
  settings: SessionAutoDeleteSettings;
  /** 当前是否真的在清理（`settings.enabled` 只是用户意愿）。 */
  active: boolean;
  /** 生效配置来自页面保存（`db`）、环境变量（`env`）还是都没有（`none`）。 */
  source: SessionAutoDeleteConfigSource;
  /** 部署级硬禁用（`OPENAWORK_DISABLE_SESSION_AUTO_DELETE=1`），压过页面开关。 */
  hardDisabled: boolean;
  canEdit: boolean;
  bounds: SessionAutoDeleteBounds;
}

/** 一轮 sweep 的记账（预览与立即运行共用）。 */
export interface SessionAutoDeleteSweepResult {
  dryRun: boolean;
  scannedRoots: number;
  /** dry-run 下语义是「将会删除」。 */
  deletedRoots: number;
  /** dry-run 下语义是「将会删除」。 */
  deletedSessions: number;
  skipped: Record<string, number>;
  exhausted: boolean;
  previewSessionIds: string[];
}

export interface SessionAutoDeleteSweepOutcome {
  running: boolean;
  result: SessionAutoDeleteSweepResult;
  trigger: 'startup' | 'interval' | 'manual';
  idleDays: number;
  finishedAt: string;
}

/** 预览可覆盖的字段（只影响候选集的那几个）。 */
export type SessionAutoDeletePreviewInput = Partial<
  Pick<
    SessionAutoDeleteSettings,
    | 'idleDays'
    | 'maxRootsPerSweep'
    | 'maxSessionsPerSweep'
    | 'maxScannedRootsPerSweep'
    | 'batchSize'
  >
>;

export interface SessionAutoDeleteClient {
  read(token: string, options?: { signal?: AbortSignal }): Promise<SessionAutoDeleteSnapshot>;
  write(
    token: string,
    settings: SessionAutoDeleteSettings,
    options?: { signal?: AbortSignal },
  ): Promise<SessionAutoDeleteSnapshot>;
  preview(
    token: string,
    input: SessionAutoDeletePreviewInput,
    options?: { signal?: AbortSignal },
  ): Promise<SessionAutoDeleteSweepOutcome>;
  run(token: string, options?: { signal?: AbortSignal }): Promise<SessionAutoDeleteSweepOutcome>;
}

function invalid(value: unknown): HttpError {
  return new HttpError('会话自动清理配置响应格式无效。', 502, value);
}

function readNumber(row: Record<string, unknown>, key: string): number {
  const value = row[key];
  if (typeof value !== 'number' || !Number.isInteger(value)) throw invalid(row);
  return value;
}

function readBoolean(row: Record<string, unknown>, key: string): boolean {
  const value = row[key];
  if (typeof value !== 'boolean') throw invalid(row);
  return value;
}

function parseSettings(value: unknown): SessionAutoDeleteSettings {
  if (typeof value !== 'object' || value === null) throw invalid(value);
  const row = value as Record<string, unknown>;
  return {
    enabled: readBoolean(row, 'enabled'),
    idleDays: readNumber(row, 'idleDays'),
    dryRun: readBoolean(row, 'dryRun'),
    maxRootsPerSweep: readNumber(row, 'maxRootsPerSweep'),
    maxSessionsPerSweep: readNumber(row, 'maxSessionsPerSweep'),
    maxScannedRootsPerSweep: readNumber(row, 'maxScannedRootsPerSweep'),
    batchSize: readNumber(row, 'batchSize'),
    intervalHours: readNumber(row, 'intervalHours'),
    startDelayMs: readNumber(row, 'startDelayMs'),
  };
}

function parseBounds(value: unknown): SessionAutoDeleteBounds {
  if (typeof value !== 'object' || value === null) throw invalid(value);
  const row = value as Record<string, unknown>;
  const read = (key: string) => {
    const entry = row[key];
    if (typeof entry !== 'object' || entry === null) throw invalid(row);
    const range = entry as Record<string, unknown>;
    return {
      min: readNumber(range, 'min'),
      max: readNumber(range, 'max'),
      default: readNumber(range, 'default'),
    };
  };
  return {
    idleDays: read('idleDays'),
    maxRootsPerSweep: read('maxRootsPerSweep'),
    maxSessionsPerSweep: read('maxSessionsPerSweep'),
    maxScannedRootsPerSweep: read('maxScannedRootsPerSweep'),
    batchSize: read('batchSize'),
    intervalHours: read('intervalHours'),
    startDelayMs: read('startDelayMs'),
  };
}

function parseSnapshot(value: unknown): SessionAutoDeleteSnapshot {
  if (typeof value !== 'object' || value === null) throw invalid(value);
  const row = value as Record<string, unknown>;
  const source = row['source'];
  if (source !== 'db' && source !== 'env' && source !== 'none') throw invalid(value);
  return {
    settings: parseSettings(row['settings']),
    active: readBoolean(row, 'active'),
    source,
    hardDisabled: readBoolean(row, 'hardDisabled'),
    canEdit: readBoolean(row, 'canEdit'),
    bounds: parseBounds(row['bounds']),
  };
}

function parseSweepResult(value: unknown): SessionAutoDeleteSweepResult {
  if (typeof value !== 'object' || value === null) throw invalid(value);
  const row = value as Record<string, unknown>;
  const skipped = row['skipped'];
  if (typeof skipped !== 'object' || skipped === null) throw invalid(value);
  const preview = row['previewSessionIds'];
  if (!Array.isArray(preview) || preview.some((item) => typeof item !== 'string')) {
    throw invalid(value);
  }
  return {
    dryRun: readBoolean(row, 'dryRun'),
    scannedRoots: readNumber(row, 'scannedRoots'),
    deletedRoots: readNumber(row, 'deletedRoots'),
    deletedSessions: readNumber(row, 'deletedSessions'),
    skipped: skipped as Record<string, number>,
    exhausted: readBoolean(row, 'exhausted'),
    previewSessionIds: preview as string[],
  };
}

function parseOutcome(value: unknown): SessionAutoDeleteSweepOutcome {
  if (typeof value !== 'object' || value === null) throw invalid(value);
  const row = value as Record<string, unknown>;
  const trigger = row['trigger'];
  if (trigger !== 'startup' && trigger !== 'interval' && trigger !== 'manual') throw invalid(value);
  const finishedAt = row['finishedAt'];
  if (typeof finishedAt !== 'string') throw invalid(value);
  return {
    running: readBoolean(row, 'running'),
    result: parseSweepResult(row['result']),
    trigger,
    idleDays: readNumber(row, 'idleDays'),
    finishedAt,
  };
}

export function createSessionAutoDeleteClient(gatewayUrl: string): SessionAutoDeleteClient {
  const url = `${gatewayUrl.replace(/\/$/, '')}/settings/session-auto-delete`;
  return {
    async read(token, options) {
      const response = await fetchWithTimeout(url, {
        headers: authHeader(token),
        signal: options?.signal,
      });
      return parseSnapshot(await expectJson<unknown>(response, '读取会话自动清理配置'));
    },
    async write(token, settings, options) {
      const response = await fetchWithTimeout(url, {
        method: 'PUT',
        headers: jsonAuthHeaders(token),
        body: JSON.stringify(settings),
        signal: options?.signal,
      });
      return parseSnapshot(await expectJson<unknown>(response, '保存会话自动清理配置'));
    },
    async preview(token, input, options) {
      const response = await fetchWithTimeout(`${url}/preview`, {
        method: 'POST',
        headers: jsonAuthHeaders(token),
        body: JSON.stringify(input),
        signal: options?.signal,
      });
      return parseOutcome(await expectJson<unknown>(response, '预览会话自动清理'));
    },
    async run(token, options) {
      const response = await fetchWithTimeout(`${url}/run`, {
        method: 'POST',
        // 该端点不接受任何参数（只用已保存配置）。没有 body 时不能带
        // Content-Type: application/json：Fastify 会按「声明了 JSON 却无请求体」
        // 直接 400（FST_ERR_CTP_EMPTY_JSON_BODY）。
        headers: authHeader(token),
        signal: options?.signal,
      });
      return parseOutcome(await expectJson<unknown>(response, '执行会话自动清理'));
    },
  };
}
