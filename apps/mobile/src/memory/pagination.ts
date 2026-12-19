import type { ListMemoriesQuery } from '@openAwork/web-client';

export const MEMORY_PAGE_SIZE = 20;
export const PROPOSAL_PAGE_SIZE = 20;
export const REVISION_PAGE_SIZE = 20;
export const MEMORY_SEARCH_DEBOUNCE_MS = 300;

/** 构造服务端分页查询：搜索词 trim 后非空才下发，offset 由调用方按已加载条数传入。 */
export function buildMemoryListQuery(
  search: string,
  offset: number,
  limit: number = MEMORY_PAGE_SIZE,
): ListMemoriesQuery {
  const trimmed = search.trim();
  return {
    ...(trimmed.length > 0 ? { search: trimmed } : {}),
    limit,
    offset: Math.max(0, Math.floor(offset)),
  };
}

/** 追加下一页并按 `id` 去重（翻页期间条目增删会导致 offset 错位）。 */
export function mergeById<T extends { id: string }>(
  previous: readonly T[],
  next: readonly T[],
): T[] {
  const seen = new Set(previous.map((item) => item.id));
  const merged = [...previous];
  for (const item of next) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

/** 是否还有下一页：只认服务端同过滤条件下的全量总数。 */
export function shouldLoadMore(loadedCount: number, total: number): boolean {
  if (!Number.isFinite(loadedCount) || !Number.isFinite(total)) return false;
  return Math.max(0, loadedCount) < Math.max(0, total);
}

/** 版本历史按版本号倒序（最新在前）；使用 slice().sort() 兼容 Hermes（无 toSorted）。 */
export function sortRevisionsDescending<T extends { revision: number }>(
  revisions: readonly T[],
): T[] {
  return [...revisions].sort((left, right) => right.revision - left.revision);
}

/** 追加版本历史并按 `id` 去重后保持版本号倒序。 */
export function mergeRevisionPage<T extends { id: string; revision: number }>(
  previous: readonly T[],
  next: readonly T[],
): T[] {
  return sortRevisionsDescending(mergeById(previous, next));
}

/** 版本历史没有总数接口，只能以「本页是否满页」推断是否还有更多。 */
export function hasMoreRevisions(
  pageLength: number,
  pageSize: number = REVISION_PAGE_SIZE,
): boolean {
  return pageSize > 0 && pageLength >= pageSize;
}

export function formatCountLabel(shown: number, total: number): string {
  return `已显示 ${String(Math.max(0, shown))} / 共 ${String(Math.max(0, total))} 条`;
}

/** 提议列表计数缺省（count 接口失败）时，用本页长度推断是否还有更多。 */
export function shouldLoadMoreProposals(
  loadedCount: number,
  totalCount: number | null,
  lastPageLength: number,
  pageSize: number = PROPOSAL_PAGE_SIZE,
): boolean {
  if (totalCount !== null) {
    return shouldLoadMore(loadedCount, totalCount);
  }
  return hasMoreRevisions(lastPageLength, pageSize);
}
