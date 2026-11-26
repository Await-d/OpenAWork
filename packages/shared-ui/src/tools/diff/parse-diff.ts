import type { DiffRow, DiffSide } from './diff-types.js';

/**
 * 解析层：把两种输入折算成统一的 `DiffRow[]`。
 *
 * - `parseSnapshotDiffRows`：旧 / 新全文两条文本（网关瘦身后的快照）；
 * - `parseUnifiedDiffRows`：标准 unified patch 文本。
 *
 * 单独成文件的原因：两个解析器都是纯函数，主组件只需消费结果；
 * 拆开后单测可以直接覆盖解析语义，不必渲染 DOM。
 */

function createEmptySide(): DiffSide {
  return { kind: 'empty', text: '' };
}

function createContextSide(lineNumber: number, text: string): DiffSide {
  return { kind: 'context', lineNumber, text };
}

function createRemovedSide(lineNumber: number, text: string): DiffSide {
  return { kind: 'removed', lineNumber, text };
}

function createAddedSide(lineNumber: number, text: string): DiffSide {
  return { kind: 'added', lineNumber, text };
}

function createHunkRow(text: string): DiffRow {
  return {
    key: `hunk:${text}`,
    type: 'hunk',
    left: { kind: 'context', text },
    right: { kind: 'context', text },
  };
}

/**
 * 把攒在同一变更块里的删除侧 / 新增行按位置配对成 `DiffRow`。
 *
 * 配对是**展示层的需要**（split 视图左右对齐、词级差异逐对比较），不代表真实的行级
 * 对应关系——真实的「哪几行属于同一个变更」在 `toUnifiedDisplayRows` 里按块处理。
 */
function flushPendingChanges(input: {
  pendingAdds: DiffSide[];
  pendingRemoves: DiffSide[];
  rows: DiffRow[];
}): void {
  const pairCount = Math.max(input.pendingAdds.length, input.pendingRemoves.length);
  for (let index = 0; index < pairCount; index += 1) {
    input.rows.push({
      key: `change:${input.pendingRemoves[index]?.lineNumber ?? 'na'}:${input.pendingAdds[index]?.lineNumber ?? 'na'}:${input.pendingRemoves[index]?.text ?? ''}:${input.pendingAdds[index]?.text ?? ''}`,
      type: 'change',
      left: input.pendingRemoves[index] ?? createEmptySide(),
      right: input.pendingAdds[index] ?? createEmptySide(),
    });
  }
  input.pendingAdds.length = 0;
  input.pendingRemoves.length = 0;
}

/** 单行级操作：`same` 表示两侧同一行内容一致，另两种分别对应删除 / 新增。 */
interface SnapshotLineOp {
  /** 新侧下标；`remove` 时为 -1。 */
  afterIndex: number;
  /** 旧侧下标；`add` 时为 -1。 */
  beforeIndex: number;
  kind: 'add' | 'remove' | 'same';
}

/**
 * 行级 LCS 的 DP 表上限（单元格数）。
 *
 * 4M cells × 4 byte ≈ 16MB，覆盖 2000×2000 的文件对比；再大就退回贪心近似——
 * 宁可牺牲最优对齐，也不能在一次渲染里吃掉几百 MB 内存。
 */
const MAX_LCS_CELLS = 4_000_000;

/**
 * 贪心近似（LCS 超预算时的兜底）。
 *
 * 只做单行前瞻：命中下一行就当作插入 / 删除，否则当作替换。它会在「连续多行被整体
 * 重写」时错配（把没变的行也算成删除），因此仅在超大文件上使用。
 */
function greedyLineOps(
  beforeLines: readonly string[],
  afterLines: readonly string[],
): SnapshotLineOp[] {
  const ops: SnapshotLineOp[] = [];
  let beforeIndex = 0;
  let afterIndex = 0;

  while (beforeIndex < beforeLines.length || afterIndex < afterLines.length) {
    const beforeLine = beforeLines[beforeIndex];
    const afterLine = afterLines[afterIndex];

    if (beforeLine === afterLine && beforeLine !== undefined) {
      ops.push({ kind: 'same', beforeIndex, afterIndex });
      beforeIndex += 1;
      afterIndex += 1;
      continue;
    }

    if (
      afterLine !== undefined &&
      beforeLine !== undefined &&
      beforeLines[beforeIndex + 1] === afterLine
    ) {
      ops.push({ kind: 'remove', beforeIndex, afterIndex: -1 });
      beforeIndex += 1;
      continue;
    }

    if (
      afterLine !== undefined &&
      beforeLine !== undefined &&
      afterLines[afterIndex + 1] === beforeLine
    ) {
      ops.push({ kind: 'add', beforeIndex: -1, afterIndex });
      afterIndex += 1;
      continue;
    }

    if (beforeLine !== undefined) {
      ops.push({ kind: 'remove', beforeIndex, afterIndex: -1 });
      beforeIndex += 1;
    }
    if (afterLine !== undefined) {
      ops.push({ kind: 'add', beforeIndex: -1, afterIndex });
      afterIndex += 1;
    }
  }

  return ops;
}

/**
 * 行级最长公共子序列。
 *
 * 为什么必须用 LCS 而不是逐行前瞻：一次「把单行 import 拆成多行」的改写里，原文件
 * 的第 3 行（`import type {...}`）**并没有变**，只是位置后移。贪心配对会把它和新增的
 * 第 3 行强行配成一对，于是界面上出现「`import type …` 被替换成 `buildX,`」——
 * 一个完全虚构的改动。LCS 能识别出该行只是位移，从而把它正确归入上下文。
 */
function computeLineOps(
  beforeLines: readonly string[],
  afterLines: readonly string[],
): SnapshotLineOp[] {
  const beforeCount = beforeLines.length;
  const afterCount = afterLines.length;
  if (beforeCount === 0) {
    return afterLines.map((_line, index) => ({ kind: 'add', beforeIndex: -1, afterIndex: index }));
  }
  if (afterCount === 0) {
    return beforeLines.map((_line, index) => ({
      kind: 'remove',
      beforeIndex: index,
      afterIndex: -1,
    }));
  }
  if ((beforeCount + 1) * (afterCount + 1) > MAX_LCS_CELLS) {
    return greedyLineOps(beforeLines, afterLines);
  }

  const stride = afterCount + 1;
  // 从后往前填 LCS 长度表，再从头回溯——避免保存完整决策路径，内存只用一张计数表。
  const table = new Uint32Array((beforeCount + 1) * stride);
  for (let i = beforeCount - 1; i >= 0; i -= 1) {
    for (let j = afterCount - 1; j >= 0; j -= 1) {
      table[i * stride + j] =
        beforeLines[i] === afterLines[j]
          ? (table[(i + 1) * stride + j + 1] ?? 0) + 1
          : Math.max(table[(i + 1) * stride + j] ?? 0, table[i * stride + j + 1] ?? 0);
    }
  }

  const ops: SnapshotLineOp[] = [];
  let beforeIndex = 0;
  let afterIndex = 0;
  while (beforeIndex < beforeCount && afterIndex < afterCount) {
    if (beforeLines[beforeIndex] === afterLines[afterIndex]) {
      ops.push({ kind: 'same', beforeIndex, afterIndex });
      beforeIndex += 1;
      afterIndex += 1;
      continue;
    }
    const skipBefore = table[(beforeIndex + 1) * stride + afterIndex] ?? 0;
    const skipAfter = table[beforeIndex * stride + afterIndex + 1] ?? 0;
    // 平局优先删除：与 git 一致，连续重写会聚成「先删后增」而不是交错。
    if (skipBefore >= skipAfter) {
      ops.push({ kind: 'remove', beforeIndex, afterIndex: -1 });
      beforeIndex += 1;
    } else {
      ops.push({ kind: 'add', beforeIndex: -1, afterIndex });
      afterIndex += 1;
    }
  }
  while (beforeIndex < beforeCount) {
    ops.push({ kind: 'remove', beforeIndex, afterIndex: -1 });
    beforeIndex += 1;
  }
  while (afterIndex < afterCount) {
    ops.push({ kind: 'add', beforeIndex: -1, afterIndex });
    afterIndex += 1;
  }
  return ops;
}

/**
 * 从「旧全文 / 新全文」生成逐行 diff。
 *
 * 注意：返回的每一行是「一行旧 ↔ 一行新」的配对形态，**顺序不代表展示顺序**——
 * `toUnifiedDisplayRows` 会把连续的变更重新聚成块（先全删、再全增）后再交给渲染层。
 */
export function parseSnapshotDiffRows(beforeText: string, afterText: string): DiffRow[] {
  // 空字符串代表「没有内容」，不是「一个空行」——否则 `before=''`（新建文件）会把
  // after 的空白行错配成 context 行（表现为新建文件里混进一条未着色的正常行）。
  const beforeLines = beforeText.length === 0 ? [] : beforeText.replace(/\r\n/g, '\n').split('\n');
  const afterLines = afterText.length === 0 ? [] : afterText.replace(/\r\n/g, '\n').split('\n');

  const rows: DiffRow[] = [];
  const pendingRemoves: DiffSide[] = [];
  const pendingAdds: DiffSide[] = [];

  for (const op of computeLineOps(beforeLines, afterLines)) {
    if (op.kind === 'same') {
      flushPendingChanges({ pendingAdds, pendingRemoves, rows });
      const text = beforeLines[op.beforeIndex] ?? '';
      rows.push({
        key: `snapshot:context:${op.beforeIndex + 1}:${op.afterIndex + 1}:${text}`,
        type: 'change',
        left: createContextSide(op.beforeIndex + 1, text),
        right: createContextSide(op.afterIndex + 1, text),
      });
      continue;
    }
    if (op.kind === 'remove') {
      pendingRemoves.push(createRemovedSide(op.beforeIndex + 1, beforeLines[op.beforeIndex] ?? ''));
      continue;
    }
    pendingAdds.push(createAddedSide(op.afterIndex + 1, afterLines[op.afterIndex] ?? ''));
  }
  flushPendingChanges({ pendingAdds, pendingRemoves, rows });

  return rows;
}

/** 解析标准 unified patch 文本（`@@ -a,b +c,d @@` 分块，`-` / `+` / ` ` 行）。 */
export function parseUnifiedDiffRows(diffText: string): DiffRow[] {
  const lines = diffText.replace(/\r\n/g, '\n').split('\n');
  const rows: DiffRow[] = [];
  const pendingRemoves: DiffSide[] = [];
  const pendingAdds: DiffSide[] = [];
  let leftLine = 0;
  let rightLine = 0;
  let hasActiveHunk = false;

  for (const line of lines) {
    const headerMatch = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/);
    if (headerMatch) {
      flushPendingChanges({ pendingAdds, pendingRemoves, rows });
      leftLine = Number.parseInt(headerMatch[1] ?? '0', 10);
      rightLine = Number.parseInt(headerMatch[2] ?? '0', 10);
      // 保留原始 `@@ -a,b +c,d @@` 头：`toUnifiedDisplayRows` 需要用 new 侧区间
      // 折算「N 行未变更」分隔条（归一化会丢掉计数）。
      rows.push(createHunkRow(line.trim()));
      hasActiveHunk = true;
      continue;
    }

    if (!hasActiveHunk) {
      continue;
    }

    if (
      line.startsWith('diff --git') ||
      line.startsWith('index ') ||
      line.startsWith('---') ||
      line.startsWith('+++')
    ) {
      continue;
    }

    if (line === '\\ No newline at end of file') {
      continue;
    }

    if (line.startsWith('-')) {
      pendingRemoves.push(createRemovedSide(leftLine, line.slice(1)));
      leftLine += 1;
      continue;
    }

    if (line.startsWith('+')) {
      pendingAdds.push(createAddedSide(rightLine, line.slice(1)));
      rightLine += 1;
      continue;
    }

    flushPendingChanges({ pendingAdds, pendingRemoves, rows });
    const contextText = line.startsWith(' ') ? line.slice(1) : line;
    rows.push({
      key: `context:${leftLine}:${rightLine}:${contextText}`,
      type: 'change',
      left: createContextSide(leftLine, contextText),
      right: createContextSide(rightLine, contextText),
    });
    leftLine += 1;
    rightLine += 1;
  }

  flushPendingChanges({ pendingAdds, pendingRemoves, rows });
  return rows;
}
