import type { WorkspaceReviewChange } from '@openAwork/web-client';

export type ReviewFileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'conflicted';
export type ReviewFileFilter = 'all' | ReviewFileStatus;

export interface ReviewFileChange {
  id: string;
  path: string;
  oldPath: string | null;
  status: ReviewFileStatus;
  additions: number;
  deletions: number;
  staged: boolean;
}

export interface ReviewDiffLine {
  kind: 'add' | 'remove' | 'context' | 'hunk' | 'meta';
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

function readNonNegativeInt(record: Record<string, unknown>, keys: string[]): number {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return Math.max(0, Math.floor(value));
    }
  }
  return 0;
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeReviewStatus(rawStatus: unknown): ReviewFileStatus {
  if (typeof rawStatus !== 'string') return 'modified';
  const status = rawStatus.trim().toLowerCase();
  if (status === 'added' || status === 'untracked' || status === 'new' || status === 'a') {
    return 'added';
  }
  if (status === 'deleted' || status === 'removed' || status === 'd') return 'deleted';
  if (status === 'renamed' || status === 'copied' || status === 'r' || status === 'c') {
    return 'renamed';
  }
  if (status === 'conflicted' || status === 'conflict' || status === 'unmerged' || status === 'u') {
    return 'conflicted';
  }
  return 'modified';
}

export function normalizeWorkspaceReviewChanges(
  rawChanges: readonly WorkspaceReviewChange[] | null | undefined,
): ReviewFileChange[] {
  if (!Array.isArray(rawChanges)) return [];
  const seen = new Set<string>();
  const changes: ReviewFileChange[] = [];
  for (const raw of rawChanges) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const path = readString(record, 'path');
    if (!path || seen.has(path)) continue;
    seen.add(path);
    changes.push({
      id: path,
      path,
      oldPath: readString(record, 'oldPath'),
      status: normalizeReviewStatus(record['status']),
      additions: readNonNegativeInt(record, ['linesAdded', 'additions', 'added']),
      deletions: readNonNegativeInt(record, ['linesDeleted', 'deletions', 'deleted']),
      staged: record['staged'] === true,
    });
  }
  return changes;
}

export function filterReviewChanges(
  changes: readonly ReviewFileChange[],
  filter: ReviewFileFilter,
): ReviewFileChange[] {
  if (filter === 'all') return [...changes];
  return changes.filter((change) => change.status === filter);
}

export function summarizeReviewChanges(changes: readonly ReviewFileChange[]): {
  files: number;
  additions: number;
  deletions: number;
} {
  return changes.reduce(
    (summary, change) => ({
      files: summary.files + 1,
      additions: summary.additions + change.additions,
      deletions: summary.deletions + change.deletions,
    }),
    { files: 0, additions: 0, deletions: 0 },
  );
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function isDiffMetaLine(line: string): boolean {
  return (
    line.startsWith('diff --git ') ||
    line.startsWith('index ') ||
    line.startsWith('--- ') ||
    line.startsWith('+++ ') ||
    line.startsWith('new file mode ') ||
    line.startsWith('deleted file mode ') ||
    line.startsWith('old mode ') ||
    line.startsWith('new mode ') ||
    line.startsWith('similarity index ') ||
    line.startsWith('dissimilarity index ') ||
    line.startsWith('rename from ') ||
    line.startsWith('rename to ') ||
    line.startsWith('copy from ') ||
    line.startsWith('copy to ') ||
    line.startsWith('\\')
  );
}

/**
 * 解析 unified diff，给每一行补上旧/新行号，供移动端按增删着色展示。
 *
 * `---` / `+++` 文件头必须在 `-` / `+` 内容判定之前识别，否则文件头会被误染成增删行。
 */
export function parseUnifiedDiff(diff: string): ReviewDiffLine[] {
  if (typeof diff !== 'string' || diff.length === 0) return [];
  const normalized = diff.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawLines = normalized.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();

  const result: ReviewDiffLine[] = [];
  let oldLine: number | null = null;
  let newLine: number | null = null;

  for (const line of rawLines) {
    if (isDiffMetaLine(line)) {
      result.push({ kind: 'meta', text: line, oldLine: null, newLine: null });
      continue;
    }
    const hunk = HUNK_HEADER.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[3]);
      result.push({ kind: 'hunk', text: line, oldLine: null, newLine: null });
      continue;
    }
    if (line.startsWith('+')) {
      result.push({ kind: 'add', text: line.slice(1), oldLine: null, newLine });
      if (newLine !== null) newLine += 1;
      continue;
    }
    if (line.startsWith('-')) {
      result.push({ kind: 'remove', text: line.slice(1), oldLine, newLine: null });
      if (oldLine !== null) oldLine += 1;
      continue;
    }
    if (line.startsWith(' ')) {
      result.push({ kind: 'context', text: line.slice(1), oldLine, newLine });
      if (oldLine !== null) oldLine += 1;
      if (newLine !== null) newLine += 1;
      continue;
    }
    // 有些 diff 生成器会省掉空上下文行前导空格；仍按上下文行展示并推进行号。
    result.push({ kind: 'context', text: line, oldLine, newLine });
    if (oldLine !== null) oldLine += 1;
    if (newLine !== null) newLine += 1;
  }
  return result;
}

export function sliceReviewDiffLines(
  lines: readonly ReviewDiffLine[],
  limit: number,
): { lines: ReviewDiffLine[]; truncated: boolean; total: number } {
  if (!Number.isFinite(limit) || limit <= 0) {
    return { lines: [...lines], truncated: false, total: lines.length };
  }
  const max = Math.floor(limit);
  return {
    lines: lines.slice(0, max),
    truncated: lines.length > max,
    total: lines.length,
  };
}
