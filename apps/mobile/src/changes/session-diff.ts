import type { ReviewDiffLine } from './change-review';

/** 中段 LCS 动态规划允许的最大单元格数；超过后退化为整段删除 + 整段新增。 */
export const SESSION_DIFF_MAX_DP_CELLS = 160_000;
/** 单文件差异预览最多展示的行数。 */
export const SESSION_DIFF_PREVIEW_LIMIT = 200;
/** 连续未变化上下文保留的前后行数；超过时中间折叠成一行提示。 */
const CONTEXT_EDGE_LINES = 2;
const CONTEXT_RUN_INLINE_LIMIT = CONTEXT_EDGE_LINES * 2;

function splitLines(text: string): string[] {
  if (typeof text !== 'string' || text.length === 0) return [];
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function buildMiddleOps(
  oldLines: readonly string[],
  newLines: readonly string[],
  maxDpCells: number,
): Array<{ kind: 'context' | 'add' | 'remove'; text: string }> {
  const m = oldLines.length;
  const n = newLines.length;
  if (m === 0) return newLines.map((text) => ({ kind: 'add' as const, text }));
  if (n === 0) return oldLines.map((text) => ({ kind: 'remove' as const, text }));
  if (m * n > maxDpCells) {
    return [
      ...oldLines.map((text) => ({ kind: 'remove' as const, text })),
      ...newLines.map((text) => ({ kind: 'add' as const, text })),
    ];
  }

  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    const oldLine = oldLines[i] ?? '';
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (oldLine === newLines[j]) {
        row[j] = (nextRow[j + 1] ?? 0) + 1;
      } else {
        const skipOld = nextRow[j] ?? 0;
        const skipNew = row[j + 1] ?? 0;
        row[j] = skipOld >= skipNew ? skipOld : skipNew;
      }
    }
  }

  const ops: Array<{ kind: 'context' | 'add' | 'remove'; text: string }> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ kind: 'context', text: oldLines[i] ?? '' });
      i += 1;
      j += 1;
      continue;
    }
    const skipOld = dp[i + 1]?.[j] ?? 0;
    const skipNew = dp[i]?.[j + 1] ?? 0;
    if (skipOld >= skipNew) {
      ops.push({ kind: 'remove', text: oldLines[i] ?? '' });
      i += 1;
    } else {
      ops.push({ kind: 'add', text: newLines[j] ?? '' });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ kind: 'remove', text: oldLines[i] ?? '' });
    i += 1;
  }
  while (j < n) {
    ops.push({ kind: 'add', text: newLines[j] ?? '' });
    j += 1;
  }
  return ops;
}

/**
 * 把连续的 context 行压缩为「保留前后各 2 行 + 一行省略提示」，避免大文件里
 * 大量未变化内容把真正的修改挤出预览前 200 行。
 */
function compressContextRuns(rows: ReviewDiffLine[]): ReviewDiffLine[] {
  const result: ReviewDiffLine[] = [];
  let index = 0;
  while (index < rows.length) {
    const row = rows[index]!;
    if (row.kind !== 'context') {
      result.push(row);
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < rows.length && rows[end]?.kind === 'context') {
      end += 1;
    }
    const run = rows.slice(index, end);
    if (run.length <= CONTEXT_RUN_INLINE_LIMIT) {
      result.push(...run);
    } else {
      result.push(...run.slice(0, CONTEXT_EDGE_LINES));
      const skipped = run.length - CONTEXT_EDGE_LINES * 2;
      result.push({
        kind: 'hunk',
        text: `… 省略 ${skipped} 行未变化内容 …`,
        oldLine: null,
        newLine: null,
      });
      result.push(...run.slice(run.length - CONTEXT_EDGE_LINES));
    }
    index = end;
  }
  return result;
}

/**
 * 根据会话文件变更记录返回的 before / after 全文生成本地行级差异。
 *
 * - 行号按旧文件 / 新文件分别推进；
 * - 先提取公共前后缀，再对中间段做 LCS；超出 DP 上限时整段删除 + 整段新增；
 * - 连续未变化上下文压缩为前后各 2 行，其余以 hunk 提示行省略。
 */
export function buildSessionReviewDiff(
  before: string,
  after: string,
  options?: { maxDpCells?: number },
): ReviewDiffLine[] {
  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  if (oldLines.length === 0 && newLines.length === 0) return [];

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);
  const maxDpCells = options?.maxDpCells ?? SESSION_DIFF_MAX_DP_CELLS;
  const middleOps = buildMiddleOps(oldMid, newMid, maxDpCells);

  const rows: ReviewDiffLine[] = [];
  let oldLine = 1;
  let newLine = 1;
  for (let i = 0; i < prefix; i += 1) {
    rows.push({ kind: 'context', text: oldLines[i] ?? '', oldLine, newLine });
    oldLine += 1;
    newLine += 1;
  }
  for (const op of middleOps) {
    if (op.kind === 'context') {
      rows.push({ kind: 'context', text: op.text, oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    } else if (op.kind === 'remove') {
      rows.push({ kind: 'remove', text: op.text, oldLine, newLine: null });
      oldLine += 1;
    } else {
      rows.push({ kind: 'add', text: op.text, oldLine: null, newLine });
      newLine += 1;
    }
  }
  for (let i = oldLines.length - suffix; i < oldLines.length; i += 1) {
    rows.push({ kind: 'context', text: oldLines[i] ?? '', oldLine, newLine });
    oldLine += 1;
    newLine += 1;
  }
  return compressContextRuns(rows);
}

/** 统计差异行中的增删行数（供测试 / UI 可选使用）。 */
export function countSessionReviewDiffChanges(lines: readonly ReviewDiffLine[]): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const line of lines) {
    if (line.kind === 'add') additions += 1;
    else if (line.kind === 'remove') deletions += 1;
  }
  return { additions, deletions };
}

/** 把行数组裁到预览上限，返回截断标记与总行数。 */
export function sliceSessionReviewDiff(
  lines: readonly ReviewDiffLine[],
  limit = SESSION_DIFF_PREVIEW_LIMIT,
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
