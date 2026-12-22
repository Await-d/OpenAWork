/**
 * 移动端「存储与清理」页的纯展示 / 校验 / 错误归一化逻辑。
 *
 * 与 Web 端 `apps/web/src/pages/settings/storage/*` 的展示口径保持一致，
 * 但移动端不直接依赖 Web 应用源码，因此字节格式、保留天数校验与
 * 管理员权限错误文案都在这里单独收敛并带测试。
 */

export const MIN_PRUNE_DAYS = 3;
export const MAX_PRUNE_DAYS = 365;
export const DEFAULT_PRUNE_DAYS = 30;

/** 网关 403 的固定文案：非主管理员无法执行历史明细裁剪。 */
export const ADMIN_ONLY_PRUNE_MESSAGE = '仅管理员可以执行历史明细裁剪。';

export interface PruneCountsLike {
  sessionRunEvents: number;
  sessionEntries: number;
  sessionSnapshots: number;
}

export type PruneDaysValidation = { ok: true; days: number } | { ok: false; error: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/**
 * 字节数展示格式：与 Web `storage-format.ts` 同口径。
 *
 * `0` / 非法值收敛成 `0 B`；超过 100 的数值舍弃小数；超出 TB 仍按 TB 计。
 */
export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exponent;
  return `${value >= 100 || exponent === 0 ? Math.round(value) : value.toFixed(1)} ${units[exponent]}`;
}

/** 校验保留天数：必须是 3–365 之间的整数（与网关 Zod schema 一致）。 */
export function validatePruneDays(input: string | number): PruneDaysValidation {
  const raw = typeof input === 'string' ? input.trim() : String(input);
  if (raw.length === 0) {
    return {
      ok: false,
      error: `请输入保留天数（${MIN_PRUNE_DAYS}–${MAX_PRUNE_DAYS} 的整数）`,
    };
  }
  if (!/^\d+$/.test(raw)) {
    return {
      ok: false,
      error: `保留天数必须是 ${MIN_PRUNE_DAYS}–${MAX_PRUNE_DAYS} 之间的整数`,
    };
  }
  const days = Number(raw);
  if (!Number.isSafeInteger(days) || days < MIN_PRUNE_DAYS || days > MAX_PRUNE_DAYS) {
    return {
      ok: false,
      error: `保留天数必须是 ${MIN_PRUNE_DAYS}–${MAX_PRUNE_DAYS} 之间的整数`,
    };
  }
  return { ok: true, days };
}

export function totalPruneCount(counts: PruneCountsLike): number {
  return counts.sessionRunEvents + counts.sessionEntries + counts.sessionSnapshots;
}

/** 预览/结果里单表计数的展示：被扫描上限截断时带 `+`。 */
export function formatPruneCount(count: number, truncated: boolean): string {
  const safe = Number.isFinite(count) && count > 0 ? Math.round(count) : 0;
  return `${safe.toLocaleString()}${truncated ? '+' : ''} 行`;
}

export function describePruneRunNotice(result: PruneCountsLike & { exhausted: boolean }): string {
  const total = totalPruneCount(result).toLocaleString();
  return result.exhausted
    ? `本轮已删除 ${total} 行（触到单次上限），还有剩余，请再执行一次。`
    : `已删除 ${total} 行过程明细。`;
}

/**
 * 归一化存储接口错误。
 *
 * 网关 403 对非主管理员固定返回「仅管理员可以执行历史明细裁剪。」；
 * `HttpError` 的 `serverMessage` 可能为空（`expectJson` 只把响应体放进 `data`），
 * 因此两条来源都要读，避免把 `failed: 403` 原样摊给用户。
 */
export function describeStorageError(cause: unknown, fallback: string): string {
  const record = asRecord(cause);
  if (record) {
    const status = typeof record['status'] === 'number' ? record['status'] : null;
    const data = asRecord(record['data']);
    const nestedData = data ? asRecord(data['data']) : null;
    const serverMessage =
      readNonEmptyString(record['serverMessage']) ??
      readNonEmptyString(data?.['error']) ??
      readNonEmptyString(data?.['message']) ??
      readNonEmptyString(nestedData?.['message']);

    if (status === 403) {
      return serverMessage && serverMessage.includes('管理员')
        ? serverMessage
        : ADMIN_ONLY_PRUNE_MESSAGE;
    }
    if (serverMessage) return serverMessage;
    const message = readNonEmptyString(record['message']);
    if (message) return message;
  }
  const text = readNonEmptyString(cause);
  if (text) return text;
  return fallback;
}

/** 表占用横条比例：最小 2%（避免极小表看不见），最大 100%。 */
export function formatTableUsageRatio(tableBytes: number, maxBytes: number): number {
  if (
    !Number.isFinite(tableBytes) ||
    !Number.isFinite(maxBytes) ||
    tableBytes <= 0 ||
    maxBytes <= 0
  ) {
    return 0;
  }
  const ratio = Math.round((tableBytes / maxBytes) * 100);
  return Math.min(100, Math.max(2, ratio));
}

export function formatStorageTimestamp(timestampMs: number | null): string | null {
  if (timestampMs === null || !Number.isFinite(timestampMs) || timestampMs <= 0) return null;
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString();
}
