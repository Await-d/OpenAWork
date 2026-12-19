import type {
  CreateGroupInput,
  CreateSnippetInput,
  PromptSnippet,
  PromptSnippetGroup,
  PromptSnippetVersion,
  UpdateGroupInput,
  UpdateSnippetInput,
} from '@openAwork/web-client';

// ─── Constants ──────────────────────────────────────────────────────────────

export const MAX_GROUP_NAME_LENGTH = 80;
export const MAX_SNIPPET_TITLE_LENGTH = 120;
export const UNKNOWN_GROUP_NAME = '未知分组';

export const VERSION_SOURCE_LABELS: Record<PromptSnippetVersion['source'], string> = {
  created: '首次创建',
  updated: '内容更新',
  restored: '版本回滚',
};

// ─── Normalization & validation ─────────────────────────────────────────────

export function normalizeGroupName(value: string): string {
  return value.trim();
}

export function normalizeSnippetTitle(value: string): string {
  return value.trim();
}

export function normalizeSnippetContent(value: string): string {
  return value.trim();
}

export type GroupNameValidation = { ok: true; name: string } | { ok: false; error: string };

export function validateGroupName(raw: string): GroupNameValidation {
  const name = normalizeGroupName(raw);
  if (!name) {
    return { ok: false, error: '分组名称不能为空。' };
  }
  if (name.length > MAX_GROUP_NAME_LENGTH) {
    return { ok: false, error: `分组名称不能超过 ${MAX_GROUP_NAME_LENGTH} 个字符。` };
  }
  return { ok: true, name };
}

export interface SnippetDraft {
  title: string;
  content: string;
  groupId: string;
}

export interface SnippetDraftErrors {
  title?: string;
  content?: string;
  groupId?: string;
}

export type SnippetDraftValidation =
  | { ok: true; value: SnippetDraft; errors: SnippetDraftErrors }
  | { ok: false; errors: SnippetDraftErrors };

export function validateSnippetDraft(
  draft: SnippetDraft,
  groups: ReadonlyArray<Pick<PromptSnippetGroup, 'id'>>,
): SnippetDraftValidation {
  const title = normalizeSnippetTitle(draft.title);
  const content = normalizeSnippetContent(draft.content);
  const groupId = draft.groupId.trim();
  const errors: SnippetDraftErrors = {};

  if (!title) {
    errors.title = '标题不能为空。';
  } else if (title.length > MAX_SNIPPET_TITLE_LENGTH) {
    errors.title = `标题不能超过 ${MAX_SNIPPET_TITLE_LENGTH} 个字符。`;
  }

  if (!content) {
    errors.content = '提示词内容不能为空。';
  }

  if (!groupId) {
    errors.groupId = '请选择分组。';
  } else if (!groups.some((group) => group.id === groupId)) {
    errors.groupId = '所选分组不存在。';
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, value: { title, content, groupId }, errors };
}

// ─── Payload builders ───────────────────────────────────────────────────────

export function buildCreateGroupInput(name: string): CreateGroupInput {
  return { name: normalizeGroupName(name) };
}

export function buildUpdateGroupInput(name: string): UpdateGroupInput {
  return { name: normalizeGroupName(name) };
}

export function buildCreateSnippetInput(draft: SnippetDraft): CreateSnippetInput {
  return {
    groupId: draft.groupId.trim(),
    title: normalizeSnippetTitle(draft.title),
    content: normalizeSnippetContent(draft.content),
  };
}

export function buildUpdateSnippetInput(draft: SnippetDraft): UpdateSnippetInput {
  return {
    groupId: draft.groupId.trim(),
    title: normalizeSnippetTitle(draft.title),
    content: normalizeSnippetContent(draft.content),
  };
}

// ─── Ordering ───────────────────────────────────────────────────────────────

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function sortGroups(groups: ReadonlyArray<PromptSnippetGroup>): PromptSnippetGroup[] {
  return [...groups].sort(
    (a, b) =>
      a.order - b.order || compareText(a.createdAt, b.createdAt) || compareText(a.name, b.name),
  );
}

export function sortSnippets(snippets: ReadonlyArray<PromptSnippet>): PromptSnippet[] {
  return [...snippets].sort(
    (a, b) =>
      a.order - b.order || compareText(a.createdAt, b.createdAt) || compareText(a.title, b.title),
  );
}

export function sortVersionsDescending(
  versions: ReadonlyArray<PromptSnippetVersion>,
): PromptSnippetVersion[] {
  return [...versions].sort((a, b) => b.version - a.version);
}

// ─── Grouping & filtering ───────────────────────────────────────────────────

export function buildGroupNameMap(groups: ReadonlyArray<PromptSnippetGroup>): Map<string, string> {
  const map = new Map<string, string>();
  for (const group of groups) {
    map.set(group.id, group.name);
  }
  return map;
}

export function resolveGroupName(
  groups: ReadonlyArray<PromptSnippetGroup>,
  groupId: string,
): string {
  const found = groups.find((group) => group.id === groupId);
  return found ? found.name : UNKNOWN_GROUP_NAME;
}

export function countSnippetsByGroup(snippets: ReadonlyArray<PromptSnippet>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const snippet of snippets) {
    counts.set(snippet.groupId, (counts.get(snippet.groupId) ?? 0) + 1);
  }
  return counts;
}

export function countSnippetsInGroup(
  snippets: ReadonlyArray<PromptSnippet>,
  groupId: string,
): number {
  let count = 0;
  for (const snippet of snippets) {
    if (snippet.groupId === groupId) count += 1;
  }
  return count;
}

export function tokenizeSnippetQuery(query: string): string[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [];
  return trimmed.split(/\s+/).filter((token) => token.length > 0);
}

export interface SnippetFilterOptions {
  /** `null` / `undefined` means all groups. */
  groupId?: string | null;
  query?: string;
  groups?: ReadonlyArray<PromptSnippetGroup>;
}

/**
 * Filters snippets by group and free-text query. Every whitespace-separated
 * token must match (case-insensitive) the title, content, or group name.
 * Input order is preserved.
 */
export function filterSnippets(
  snippets: ReadonlyArray<PromptSnippet>,
  options: SnippetFilterOptions = {},
): PromptSnippet[] {
  const groupId = options.groupId ?? null;
  const tokens = tokenizeSnippetQuery(options.query ?? '');
  const groupNames = options.groups ? buildGroupNameMap(options.groups) : null;

  return snippets.filter((snippet) => {
    if (groupId && snippet.groupId !== groupId) return false;
    if (tokens.length === 0) return true;

    const groupName = groupNames?.get(snippet.groupId) ?? '';
    const haystack = `${snippet.title}\n${snippet.content}\n${groupName}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

// ─── Labels & formatting ────────────────────────────────────────────────────

export function describeVersionSource(source: string): string {
  const label = (VERSION_SOURCE_LABELS as Record<string, string | undefined>)[source];
  if (label) return label;
  const trimmed = source.trim();
  return trimmed.length > 0 ? trimmed : '未知来源';
}

export function formatVersionLabel(version: number): string {
  return `v${version}`;
}

export function formatContentPreview(content: string, maxLength = 120): string {
  const collapsed = content.replace(/\s+/g, ' ').trim();
  if (!collapsed || maxLength <= 0) return '';
  if (collapsed.length <= maxLength) return collapsed;
  if (maxLength === 1) return '…';
  return `${collapsed.slice(0, maxLength - 1)}…`;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function parseTimestamp(value: string): Date | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  // SQLite datetime('now') emits "YYYY-MM-DD HH:MM:SS" in UTC without a zone.
  const sqliteMatch = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(trimmed);
  const normalized = sqliteMatch ? `${sqliteMatch[1]}T${sqliteMatch[2]}Z` : trimmed;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** Formats an API timestamp into local `YYYY-MM-DD HH:mm`, or `—` when invalid. */
export function formatLocalDateTime(value: string): string {
  const parsed = parseTimestamp(value);
  if (!parsed) return '—';
  return `${parsed.getFullYear()}-${pad2(parsed.getMonth() + 1)}-${pad2(parsed.getDate())} ${pad2(
    parsed.getHours(),
  )}:${pad2(parsed.getMinutes())}`;
}

export function formatSnippetUpdatedAt(value: string): string {
  const formatted = formatLocalDateTime(value);
  return formatted === '—' ? '更新时间未知' : `更新于 ${formatted}`;
}

// ─── Confirmation copy ──────────────────────────────────────────────────────

export function buildDeleteGroupConfirmMessage(groupName: string, snippetCount?: number): string {
  if (snippetCount === 0) {
    return `确认删除分组「${groupName}」？该分组下暂无提示词，此操作不可撤销。`;
  }
  if (typeof snippetCount === 'number') {
    return `确认删除分组「${groupName}」？分组内的 ${snippetCount} 个提示词及其版本历史将被一并删除，此操作不可撤销。`;
  }
  return `确认删除分组「${groupName}」？分组内的所有提示词及其版本历史将被一并删除，此操作不可撤销。`;
}

export function buildDeleteSnippetConfirmMessage(title: string): string {
  return `确认删除提示词「${title}」？其版本历史也会被一并删除，此操作不可撤销。`;
}

export function buildRestoreVersionConfirmMessage(title: string, version: number): string {
  return `确认将「${title}」恢复到 ${formatVersionLabel(version)}？当前标题和内容将被该版本覆盖，并作为新版本记录。`;
}
