import type { DiffRow } from './diff-types.js';

/**
 * 快照 diff 的折叠。
 *
 * 快照对比没有 patch 自带的 hunk 信息，`parseSnapshotDiffRows` 会逐行全量输出，
 * 渲染量随文件行数线性增长。此前只靠「从第 1 行截断」兜底，带来两个问题：
 *
 * 1. **变更可能被完全截掉**：改动落在第 700 行时，前 600 行未变更内容占满窗口，
 *    用户看到的是「无改动」——比不渲染更误导。
 * 2. **渲染量与文件大小绑死**：1359 行的文件只改 3 行，仍要渲染 1359 行。
 *
 * 折叠成「变更块 + 上下文」后，渲染量只与「变更块数量 × 上下文」相关，
 * 与文件总行数解耦，变更永远可见。
 */

/**
 * 变更块前后保留的上下文行数（与 git diff 的默认 `-U3` 一致）。
 *
 * 太小会看不出改动落在哪个函数里；太大则失去「只看变更」的意义。
 */
const DEFAULT_CONTEXT_LINES = 3;

/** 该行是否代表一次真实变更（新增或删除）。 */
function isChangedRow(row: DiffRow): boolean {
  return row.type === 'change' && (row.left.kind === 'removed' || row.right.kind === 'added');
}

/**
 * 「⋯ N 行未变更」占位行。
 *
 * 复用 `hunk` 类型：unified 与 split 两种布局都已把它渲染成通栏分隔条，
 * 无需再为它新增一种行类型和两套渲染分支。
 */
function createCollapsedRow(hiddenCount: number, offset: number): DiffRow {
  const text = `⋯ ${hiddenCount} 行未变更`;
  return {
    key: `collapsed:${offset}:${hiddenCount}`,
    type: 'hunk',
    left: { kind: 'context', text },
    right: { kind: 'context', text },
  };
}

/**
 * 把快照 diff 折叠成「变更块 + 上下文」，大段未变更内容压成一条占位行。
 *
 * 保持原数组（不折叠）的两种情形：
 * - 没有任何变更（纯上下文没有折叠意义）；
 * - 折叠后行数没有减少（变更过于密集）。
 */
export function collapseSnapshotRows(
  rows: readonly DiffRow[],
  contextLines: number = DEFAULT_CONTEXT_LINES,
): DiffRow[] {
  if (rows.length === 0) return [];

  const keep = new Array<boolean>(rows.length).fill(false);
  let hasChange = false;
  for (let index = 0; index < rows.length; index += 1) {
    if (!isChangedRow(rows[index]!)) continue;
    hasChange = true;
    const start = Math.max(0, index - contextLines);
    const end = Math.min(rows.length - 1, index + contextLines);
    for (let cursor = start; cursor <= end; cursor += 1) keep[cursor] = true;
  }
  if (!hasChange) return [...rows];

  const collapsed: DiffRow[] = [];
  let index = 0;
  while (index < rows.length) {
    if (keep[index]) {
      collapsed.push(rows[index]!);
      index += 1;
      continue;
    }
    let end = index;
    while (end < rows.length && !keep[end]) end += 1;
    collapsed.push(createCollapsedRow(end - index, index));
    index = end;
  }

  // 折叠没有带来收益时保留原样：占位行本身也要占一行，不省反而更碎。
  return collapsed.length < rows.length ? collapsed : [...rows];
}
