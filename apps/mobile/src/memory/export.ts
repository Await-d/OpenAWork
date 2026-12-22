import type { MemoryEntry, MemoryPage } from '@openAwork/web-client';

/** 导出分页大小：比列表页更大，减少往返次数。 */
export const MEMORY_EXPORT_PAGE_SIZE = 50;
/** 单次导出的安全上限，避免超大记忆库拖垮内存与分享通道。 */
export const MEMORY_EXPORT_MAX_ENTRIES = 1000;
/** 分享消息的字符上限：超过后明确报错而不是把巨型文本塞进系统分享面板。 */
export const MEMORY_EXPORT_MAX_MESSAGE_CHARS = 100_000;

export interface ExportMemoriesQuery {
  search?: string;
  limit: number;
  offset: number;
}

export type ExportMemoriesFetchPage = (query: ExportMemoriesQuery) => Promise<MemoryPage>;

export interface CollectMemoriesForExportOptions {
  search?: string;
  pageSize?: number;
  maxEntries?: number;
}

export type CollectMemoriesStopReason =
  'empty' | 'short-page' | 'total-reached' | 'no-new-ids' | 'cap';

export interface CollectedMemoriesForExport {
  memories: MemoryEntry[];
  /** 服务端同过滤条件下的全量总数；服务端缺失时退化为已收集条数。 */
  total: number;
  /** 因安全上限截断时为 true。 */
  truncated: boolean;
  pagesFetched: number;
  stopReason: CollectMemoriesStopReason;
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return fallback;
  return Math.floor(value);
}

function normalizePageTotal(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

/**
 * 按服务端分页循环拉取全部匹配记忆。
 *
 * 终止条件（先到先停）：
 * - 空页；
 * - 本页没有新增 id（翻页期间条目变化导致重复页，继续拉会死循环）；
 * - 已收集条数达到 `maxEntries`（标记 `truncated`）；
 * - 已拉取偏移达到服务端 `total`；
 * - 本页返回少于 `pageSize` 条（末页）。
 *
 * 按 `id` 去重，并对 `pageSize` / `maxEntries` 做正整数归一化。
 */
export async function collectMemoriesForExport(
  fetchPage: ExportMemoriesFetchPage,
  options: CollectMemoriesForExportOptions = {},
): Promise<CollectedMemoriesForExport> {
  const pageSize = normalizePositiveInt(options.pageSize, MEMORY_EXPORT_PAGE_SIZE);
  const maxEntries = normalizePositiveInt(options.maxEntries, MEMORY_EXPORT_MAX_ENTRIES);
  const trimmedSearch = options.search?.trim() ?? '';
  const search = trimmedSearch.length > 0 ? trimmedSearch : undefined;

  const memories: MemoryEntry[] = [];
  const seen = new Set<string>();
  let offset = 0;
  let total = 0;
  let pagesFetched = 0;
  let truncated = false;
  let stopReason: CollectMemoriesStopReason = 'empty';

  for (;;) {
    if (memories.length >= maxEntries) {
      truncated = true;
      stopReason = 'cap';
      break;
    }

    const page = await fetchPage({
      ...(search ? { search } : {}),
      limit: pageSize,
      offset,
    });
    pagesFetched += 1;

    const entries = Array.isArray(page.memories) ? page.memories : [];
    const pageTotal = normalizePageTotal(page.total);
    if (pageTotal > 0) total = pageTotal;

    if (entries.length === 0) {
      stopReason = 'empty';
      break;
    }

    let added = 0;
    let hitCap = false;
    for (const entry of entries) {
      if (!entry || typeof entry.id !== 'string' || entry.id.length === 0) continue;
      if (seen.has(entry.id)) continue;
      if (memories.length >= maxEntries) {
        hitCap = true;
        break;
      }
      seen.add(entry.id);
      memories.push(entry);
      added += 1;
    }

    offset += entries.length;

    if (hitCap) {
      truncated = true;
      stopReason = 'cap';
      break;
    }

    if (added === 0) {
      stopReason = 'no-new-ids';
      break;
    }

    if (memories.length >= maxEntries) {
      const hasMoreByTotal = total > 0 && offset < total;
      const hasMoreByPage = total === 0 && entries.length >= pageSize;
      if (hasMoreByTotal || hasMoreByPage) {
        truncated = true;
        stopReason = 'cap';
      } else {
        stopReason = total > 0 ? 'total-reached' : 'short-page';
      }
      break;
    }

    if (total > 0 && offset >= total) {
      stopReason = 'total-reached';
      break;
    }

    if (entries.length < pageSize) {
      stopReason = 'short-page';
      break;
    }
  }

  return {
    memories,
    total: total > 0 ? total : memories.length,
    truncated,
    pagesFetched,
    stopReason,
  };
}

export interface MemoryExportEntry {
  id: string;
  type: string;
  key: string;
  value: string;
  source: string;
  scope: { type: string; id: string } | null;
  lifecycle: string | null;
  revision: number | null;
  priority: number;
  confidence: number;
  enabled: boolean;
  workspaceRoot: string | null;
  confirmationKind: string | null;
  confirmedAt: string | null;
  changeSeq: number | null;
  validUntil: string | null;
  supersededBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryExportPayload {
  exportedAt: string;
  search: string | null;
  total: number;
  exported: number;
  truncated: boolean;
  memories: MemoryExportEntry[];
}

export interface BuildMemoryExportPayloadInput {
  memories: readonly MemoryEntry[];
  total: number;
  truncated?: boolean;
  search?: string;
  exportedAt: string;
}

function toExportEntry(entry: MemoryEntry): MemoryExportEntry {
  return {
    id: entry.id,
    type: entry.type,
    key: entry.key,
    value: entry.value,
    source: entry.source,
    scope: entry.scope ? { type: entry.scope.type, id: entry.scope.id } : null,
    lifecycle: entry.lifecycle ?? null,
    revision: entry.revision ?? null,
    priority: entry.priority,
    confidence: entry.confidence,
    enabled: entry.enabled,
    workspaceRoot: entry.workspaceRoot ?? null,
    confirmationKind: entry.confirmationKind ?? null,
    confirmedAt: entry.confirmedAt ?? null,
    changeSeq: entry.changeSeq ?? null,
    validUntil: entry.validUntil ?? null,
    supersededBy: entry.supersededBy ?? null,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

/** 构造可读 JSON 导出载荷：包含导出时间、搜索过滤、总数/导出数、截断标记与逐条关键字段。 */
export function buildMemoryExportPayload(
  input: BuildMemoryExportPayloadInput,
): MemoryExportPayload {
  const trimmedSearch = input.search?.trim() ?? '';
  const exported = input.memories.length;
  const normalizedTotal =
    typeof input.total === 'number' && Number.isFinite(input.total) && input.total >= 0
      ? Math.max(Math.floor(input.total), exported)
      : exported;
  return {
    exportedAt: input.exportedAt,
    search: trimmedSearch.length > 0 ? trimmedSearch : null,
    total: normalizedTotal,
    exported,
    truncated: input.truncated ?? false,
    memories: input.memories.map(toExportEntry),
  };
}

export type MemoryExportShareContentResult =
  | { ok: true; title: string; message: string }
  | { ok: false; error: string; charCount: number; maxChars: number };

function buildExportTitle(payload: MemoryExportPayload): string {
  const searchLabel =
    payload.search && payload.search.length > 0
      ? `（搜索：${payload.search.length > 40 ? `${payload.search.slice(0, 40)}…` : payload.search}）`
      : '';
  const truncatedLabel = payload.truncated ? ' · 已截断' : '';
  return `记忆导出${searchLabel} · ${String(payload.exported)} 条${truncatedLabel}`;
}

/** 序列化导出 JSON 并检查分享消息长度；超限时返回可展示的错误说明。 */
export function buildMemoryExportShareContent(
  payload: MemoryExportPayload,
  options?: { maxChars?: number },
): MemoryExportShareContentResult {
  const maxChars = normalizePositiveInt(options?.maxChars, MEMORY_EXPORT_MAX_MESSAGE_CHARS);
  const message = JSON.stringify(payload, null, 2);
  if (message.length > maxChars) {
    return {
      ok: false,
      error: `导出内容过大（${String(message.length)} 字符，上限 ${String(maxChars)} 字符），请缩小搜索范围或减少记忆条数后重试。`,
      charCount: message.length,
      maxChars,
    };
  }
  return {
    ok: true,
    title: buildExportTitle(payload),
    message,
  };
}
