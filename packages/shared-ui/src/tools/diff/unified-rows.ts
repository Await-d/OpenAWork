import type { DiffChangeBlock, DiffRow, InlineSegment, UnifiedDisplayRow } from './diff-types.js';
import { computeInlineDiff } from './inline-diff.js';

/**
 * unified（上下单栏）视图的编排。
 *
 * 这里做的是「把解析结果重新表达成变更块」，而不是照着 `diff` 输出逐行复读：
 *
 * 1. **块内先全删、再全增**。解析结果是一行一对 `(旧, 新)`，逐对展开会渲染成
 *    锯齿状的 `-` / `+` 交替。那不只是难看——它把两行本不相关的代码摆成上下相邻，
 *    读者很自然会读成「这一行被替换成了下一行」。真实语义是「这一段整体被重写」，
 *    分组后一眼可辨。
 * 2. **块头给一句话摘要**（删了几行、增了几行、落在第几行），细节往下展开。
 * 3. **块内按位置配对做词级差异**，只有真正改写的片段才强标色。
 */

/** 解析 unified diff 的 `@@ -a,b +c,d @@` 头（解析失败返回 undefined，按原文透传）。 */
function parseHunkRange(text: string): { newCount: number; newStart: number } | undefined {
  const match = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(text.trim());
  if (!match) return undefined;
  const newStart = Number.parseInt(match[1] ?? '0', 10);
  const newCount = Number.parseInt(match[2] ?? '1', 10);
  if (!Number.isFinite(newStart) || !Number.isFinite(newCount)) return undefined;
  return { newStart, newCount };
}

/**
 * 把 hunk 头折算成交付给用户的「⋯ N 行未变更 / ⋯ 第 N 行起」文案。
 *
 * unified 与 split 共用：参考实现（pierre）不会把原始 `@@ -a,b +c,d @@` 铺出来，
 * 两种布局必须给出同一句话，否则只是切换布局就会让同一次变更「说法不一致」。
 */
export function computeHunkLabels(rows: readonly DiffRow[]): Map<string, string> {
  const labels = new Map<string, string>();
  let previousNewEnd = 0;
  let hasPreviousHunk = false;

  for (const row of rows) {
    if (row.type !== 'hunk') {
      continue;
    }
    const range = parseHunkRange(row.left.text);
    let text = row.left.text;
    if (range) {
      const hidden = hasPreviousHunk
        ? Math.max(0, range.newStart - previousNewEnd)
        : Math.max(0, range.newStart - 1);
      text = hidden > 0 ? `⋯ ${hidden} 行未变更` : `⋯ 第 ${range.newStart} 行起`;
      previousNewEnd = range.newStart + range.newCount;
      hasPreviousHunk = true;
    }
    labels.set(row.key, text);
  }

  return labels;
}

/**
 * 返回第一处真实变更行的索引（无变更时返回 -1）。
 * 变更行定义为 `type === 'change'` 且左右任一侧为 removed / added 的行。
 */
export function findFirstChangedRowIndex(rows: readonly DiffRow[]): number {
  return rows.findIndex(
    (row) => row.type === 'change' && (row.left.kind === 'removed' || row.right.kind === 'added'),
  );
}

/** 为一个变更块算出块头摘要（行号取新侧，块内无新增时退回旧侧）。 */
function buildBlockHead(blockId: string, blockRows: readonly DiffRow[]): DiffChangeBlock {
  const removedRows = blockRows.filter((row) => row.left.kind === 'removed');
  const addedRows = blockRows.filter((row) => row.right.kind === 'added');
  const removedStart = removedRows[0]?.left.lineNumber;
  const removedEnd = removedRows[removedRows.length - 1]?.left.lineNumber;
  const addedStart = addedRows[0]?.right.lineNumber;
  const addedEnd = addedRows[addedRows.length - 1]?.right.lineNumber;
  return {
    id: blockId,
    removedCount: removedRows.length,
    addedCount: addedRows.length,
    startLine: addedStart ?? removedStart,
    endLine: addedEnd ?? removedEnd,
  };
}

/**
 * 块内按位置配对（第 i 行删除 ↔ 第 i 行新增）计算词级差异。
 *
 * 配对信息在行级 diff 里本就不存在——这里的取法与 GitHub 等实现一致：
 * 同向行按序对齐，差出来的部分（一侧更多）不参与词级比较。配对不成对时就不做
 * 词级高亮，让整行标色兜底，而不是硬凑出「这里改了一个字」的错觉。
 *
 * key 的后缀由调用方指定，而不是让调用方拿着统一的后缀去字符串截取：拆后缀属于
 * 「依赖上游字符串格式」的隐式契约，格式一变就会静默算出一个不存在的 key，
 * 表现为「那几行悄悄没有高亮」而不报任何错。
 */
function computeBlockInlineSegments(
  blockRows: readonly DiffRow[],
  suffix: { added: string; removed: string } = { added: 'added', removed: 'removed' },
): Map<string, InlineSegment[]> {
  const segments = new Map<string, InlineSegment[]>();
  const removedRows = blockRows.filter((row) => row.left.kind === 'removed');
  const addedRows = blockRows.filter((row) => row.right.kind === 'added');
  const pairCount = Math.min(removedRows.length, addedRows.length);
  for (let index = 0; index < pairCount; index += 1) {
    const removedRow = removedRows[index];
    const addedRow = addedRows[index];
    if (!removedRow || !addedRow) continue;
    const inline = computeInlineDiff(removedRow.left.text, addedRow.right.text);
    if (!inline) continue;
    segments.set(`${removedRow.key}:${suffix.removed}`, inline.before);
    segments.set(`${addedRow.key}:${suffix.added}`, inline.after);
  }
  return segments;
}

/**
 * 把解析结果折叠成「上下文行 + 变更块」的渲染序列。
 *
 * 返回的行携带 `blockId` 与（块首行的）`blockHead`，渲染层据此画块头与块边界。
 */
export function toUnifiedDisplayRows(rows: DiffRow[]): UnifiedDisplayRow[] {
  const display: UnifiedDisplayRow[] = [];
  const hunkLabels = computeHunkLabels(rows);
  let blockRows: DiffRow[] = [];
  let blockSeq = 0;

  const flushBlock = (): void => {
    if (blockRows.length === 0) {
      return;
    }
    const blockId = `block:${blockSeq}`;
    blockSeq += 1;
    const blockHead = buildBlockHead(blockId, blockRows);
    const inlineSegments = computeBlockInlineSegments(blockRows);
    const blockDisplay: UnifiedDisplayRow[] = [];

    for (const row of blockRows) {
      if (row.left.kind === 'removed') {
        blockDisplay.push({
          key: `${row.key}:removed`,
          kind: 'removed',
          leftLine: row.left.lineNumber,
          text: row.left.text,
          blockId,
          segments: inlineSegments.get(`${row.key}:removed`),
        });
      }
    }
    for (const row of blockRows) {
      if (row.right.kind === 'added') {
        blockDisplay.push({
          key: `${row.key}:added`,
          kind: 'added',
          rightLine: row.right.lineNumber,
          text: row.right.text,
          blockId,
          segments: inlineSegments.get(`${row.key}:added`),
        });
      }
    }

    // 兜底：块里两侧都不是 removed / added（解析产物的异常形态）。保留一行占位，
    // 避免把内容整个吞掉——静默丢行比多一行空行难排查得多。
    if (blockDisplay.length === 0) {
      for (const row of blockRows) {
        blockDisplay.push({ key: `${row.key}:empty`, kind: 'empty', text: '', blockId });
      }
    }

    const firstRow = blockDisplay[0];
    if (firstRow) {
      firstRow.blockHead = blockHead;
    }
    display.push(...blockDisplay);
    blockRows = [];
  };

  for (const row of rows) {
    if (row.type === 'hunk') {
      flushBlock();
      display.push({ key: row.key, kind: 'hunk', text: hunkLabels.get(row.key) ?? row.left.text });
      continue;
    }

    if (row.left.kind === 'context' && row.right.kind === 'context') {
      flushBlock();
      display.push({
        key: row.key,
        kind: 'context',
        leftLine: row.left.lineNumber,
        rightLine: row.right.lineNumber,
        text: row.left.text,
      });
      continue;
    }

    blockRows.push(row);
  }

  flushBlock();
  return display;
}

/**
 * 供 **split（左右双栏）布局**使用的词级片段。
 *
 * `toUnifiedDisplayRows` 产出的片段只挂在 unified 的行对象上，而 split 直接消费
 * 解析结果 `DiffRow[]`。若不给它一份同口径的片段，同一个变更在窄屏有行内高亮、
 * 在宽屏（`viewMode="auto"` 走左右对比）却退回整行标色——同一个组件不该因布局
 * 切换而改变「改了哪几个字」这个结论。
 *
 * key 用 `${row.key}:left` / `:right`，与调用方读取语法 token 的 key 约定一致。
 */
export function computeRowInlineSegments(rows: readonly DiffRow[]): Map<string, InlineSegment[]> {
  const result = new Map<string, InlineSegment[]>();
  let blockRows: DiffRow[] = [];

  const flush = (): void => {
    if (blockRows.length === 0) return;
    for (const [key, segments] of computeBlockInlineSegments(blockRows, {
      added: 'right',
      removed: 'left',
    })) {
      result.set(key, segments);
    }
    blockRows = [];
  };

  for (const row of rows) {
    if (row.type === 'hunk' || (row.left.kind === 'context' && row.right.kind === 'context')) {
      flush();
      continue;
    }
    blockRows.push(row);
  }
  flush();
  return result;
}
