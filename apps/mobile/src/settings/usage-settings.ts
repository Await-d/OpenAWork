import type {
  UsageBreakdownResponse,
  UsageCostBreakdownItem,
  UsageMonthlyRecord,
} from '@openAwork/web-client';

export type UsageExportFormat = 'csv' | 'json';

export interface UsageExportInput {
  records: readonly UsageMonthlyRecord[];
  breakdown: UsageBreakdownResponse;
  budgetUsd: number;
}

export interface UsageExportPayload {
  format: 'openawork-usage-export';
  version: 1;
  exportedAt: string;
  budgetUsd: number;
  monthlyRecords: Array<{
    month: string;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCacheReadTokens: number;
    totalCacheWriteTokens: number;
    totalTokens: number;
    totalCostUsd: number;
    byProvider: Record<string, number>;
  }>;
  currentMonthBreakdown: {
    monthlyCostUsd: number;
    items: Array<{
      modelName: string;
      inputCost: number;
      outputCost: number;
      totalCost: number;
    }>;
  };
}

export interface UsageExportShareContent {
  title: string;
  message: string;
}

const USAGE_CSV_HEADER =
  'month,total_input_tokens,total_output_tokens,total_cache_read_tokens,total_cache_write_tokens,total_tokens,total_cost_usd';

function finiteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function sanitizeByProvider(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      result[key] = raw;
    }
  }
  return result;
}

function sanitizeBreakdownItems(
  items: readonly UsageCostBreakdownItem[] | undefined,
): UsageExportPayload['currentMonthBreakdown']['items'] {
  const result: UsageExportPayload['currentMonthBreakdown']['items'] = [];
  for (const item of items ?? []) {
    if (!item || typeof item !== 'object') continue;
    result.push({
      modelName: typeof item.modelName === 'string' ? item.modelName : '',
      inputCost: finiteNumber(item.inputCost),
      outputCost: finiteNumber(item.outputCost),
      totalCost: finiteNumber(item.totalCost),
    });
  }
  return result;
}

/**
 * 归一化 + 按月份倒序排列（网关已按 DESC 返回，但本地仍做一次防御性排序与去重，
 * 避免旧网关 / 离线快照顺序不同导致「本月概览」落到最早月份）。
 */
export function normalizeUsageMonthlyRecords(
  records: readonly UsageMonthlyRecord[],
): UsageMonthlyRecord[] {
  const byMonth = new Map<string, UsageMonthlyRecord>();
  for (const record of records ?? []) {
    if (!record || typeof record !== 'object') continue;
    const month = typeof record.month === 'string' ? record.month.trim() : '';
    if (month.length === 0 || byMonth.has(month)) continue;
    byMonth.set(month, {
      month,
      totalCostUsd: finiteNumber(record.totalCostUsd),
      totalInputTokens: finiteNumber(record.totalInputTokens),
      totalOutputTokens: finiteNumber(record.totalOutputTokens),
      totalCacheReadTokens: finiteNumber(record.totalCacheReadTokens),
      totalCacheWriteTokens: finiteNumber(record.totalCacheWriteTokens),
      byProvider: sanitizeByProvider(record.byProvider),
    });
  }
  return [...byMonth.values()].sort((left, right) => right.month.localeCompare(left.month));
}

/** 返回最新月份记录（排序后第一条）；无记录返回 null。 */
export function getLatestUsageRecord(
  records: readonly UsageMonthlyRecord[],
): UsageMonthlyRecord | null {
  return normalizeUsageMonthlyRecords(records)[0] ?? null;
}

export function hasUsageExportData(input: UsageExportInput): boolean {
  return (
    normalizeUsageMonthlyRecords(input.records).length > 0 ||
    sanitizeBreakdownItems(input.breakdown?.breakdown).length > 0
  );
}

function escapeCsv(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

/** 生成月度汇总 CSV（每行一个月，按月份倒序）。 */
export function buildUsageExportCsv(records: readonly UsageMonthlyRecord[]): string {
  const lines = [USAGE_CSV_HEADER];
  for (const record of normalizeUsageMonthlyRecords(records)) {
    const totalTokens = Math.round(record.totalInputTokens + record.totalOutputTokens);
    lines.push(
      [
        escapeCsv(record.month),
        String(Math.round(record.totalInputTokens)),
        String(Math.round(record.totalOutputTokens)),
        String(Math.round(record.totalCacheReadTokens)),
        String(Math.round(record.totalCacheWriteTokens)),
        String(totalTokens),
        record.totalCostUsd.toFixed(6),
      ].join(','),
    );
  }
  return lines.join('\n');
}

/** 生成结构化 JSON 导出（含全部月度记录与本月按模型拆分）。 */
export function buildUsageExportPayload(
  input: UsageExportInput,
  exportedAt = new Date().toISOString(),
): UsageExportPayload {
  return {
    format: 'openawork-usage-export',
    version: 1,
    exportedAt,
    budgetUsd: finiteNumber(input.budgetUsd),
    monthlyRecords: normalizeUsageMonthlyRecords(input.records).map((record) => ({
      month: record.month,
      totalInputTokens: Math.round(record.totalInputTokens),
      totalOutputTokens: Math.round(record.totalOutputTokens),
      totalCacheReadTokens: Math.round(record.totalCacheReadTokens),
      totalCacheWriteTokens: Math.round(record.totalCacheWriteTokens),
      totalTokens: Math.round(record.totalInputTokens + record.totalOutputTokens),
      totalCostUsd: record.totalCostUsd,
      byProvider: record.byProvider,
    })),
    currentMonthBreakdown: {
      monthlyCostUsd: finiteNumber(input.breakdown?.monthlyCostUsd),
      items: sanitizeBreakdownItems(input.breakdown?.breakdown),
    },
  };
}

export function buildUsageExportShareContent(
  input: UsageExportInput,
  format: UsageExportFormat,
  options?: { exportedAt?: string },
): UsageExportShareContent {
  if (format === 'csv') {
    return {
      title: 'OpenAWork 用量导出.csv',
      message: buildUsageExportCsv(input.records),
    };
  }
  const payload = buildUsageExportPayload(input, options?.exportedAt);
  return {
    title: 'OpenAWork 用量导出.json',
    message: JSON.stringify(payload, null, 2),
  };
}
