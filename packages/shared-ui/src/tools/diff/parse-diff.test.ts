import { describe, expect, it } from 'vitest';

import { parseSnapshotDiffRows } from './parse-diff.js';

/**
 * `parseSnapshotDiffRows` 有两条计算路径：
 *
 * - 默认：行级 LCS（DP 表 `(n+1)×(m+1)`）；
 * - 超预算：退回单行前瞻的贪心近似（`MAX_LCS_CELLS = 4_000_000`）。
 *
 * 降级分支此前没有任何测试覆盖。它恰恰是最危险的一类代码：**只在大文件上才跑到**，
 * 而大文件正是用户最不愿意手工核对 diff 的场景——一旦它丢行或重复消费行号，
 * 界面上看不出来（每行都「像」是对的），但结论已经错了。
 *
 * 预算换算：`(n+1)² > 4_000_000` ⟺ `n >= 2000`。
 * 所以 1999 行走 LCS、2000 行走贪心，正好夹住边界。
 */

const LCS_MAX_LINES = 1999;
const GREEDY_LINES = 2000;
const CHANGED_INDEX = 900;

function buildPair(total: number): { after: string; before: string } {
  const lines = Array.from(
    { length: total },
    (_, index) => `const value${index + 1} = ${index + 1};`,
  );
  const afterLines = [...lines];
  afterLines[CHANGED_INDEX] = 'const value901 = CHANGED;';
  return { before: lines.join('\n'), after: afterLines.join('\n') };
}

function collectLineNumbers(rows: ReturnType<typeof parseSnapshotDiffRows>): {
  left: number[];
  right: number[];
} {
  const left: number[] = [];
  const right: number[] = [];
  for (const row of rows) {
    if (row.left.lineNumber !== undefined) left.push(row.left.lineNumber);
    if (row.right.lineNumber !== undefined) right.push(row.right.lineNumber);
  }
  return { left, right };
}

describe('parseSnapshotDiffRows — LCS 降级路径', () => {
  it.each([
    ['LCS（预算内）', LCS_MAX_LINES],
    ['贪心降级（超预算）', GREEDY_LINES],
  ])('%s：每一行恰好出现一次，不丢行也不重复', (_label, total) => {
    const pair = buildPair(total);
    const rows = parseSnapshotDiffRows(pair.before, pair.after);
    const { left, right } = collectLineNumbers(rows);

    expect(rows.length).toBeGreaterThan(0);
    // 旧侧 / 新侧的每个行号都必须出现且仅出现一次——这是「diff 不丢行」的硬约束。
    expect(left).toHaveLength(total);
    expect(right).toHaveLength(total);
    expect(new Set(left).size).toBe(total);
    expect(new Set(right).size).toBe(total);
    expect(Math.min(...left)).toBe(1);
    expect(Math.max(...left)).toBe(total);
  });

  it('降级路径同样把改动识别为「1 删 1 增」，与 LCS 语义一致', () => {
    const pair = buildPair(GREEDY_LINES);
    const rows = parseSnapshotDiffRows(pair.before, pair.after);

    const removed = rows.filter((row) => row.left.kind === 'removed');
    const added = rows.filter((row) => row.right.kind === 'added');

    expect(removed).toHaveLength(1);
    expect(added).toHaveLength(1);
    expect(removed[0]?.left.text).toBe('const value901 = 901;');
    expect(added[0]?.right.text).toBe('const value901 = CHANGED;');
  });

  it('降级路径不把未改动的行误判为变更', () => {
    const pair = buildPair(GREEDY_LINES);
    const rows = parseSnapshotDiffRows(pair.before, pair.after);
    const changedLeft = rows
      .filter((row) => row.left.kind === 'removed')
      .map((row) => row.left.lineNumber);

    // 只有第 901 行被改，其余 1999 行必须全部作为上下文。
    expect(changedLeft).toEqual([CHANGED_INDEX + 1]);
    expect(rows.filter((row) => row.left.kind === 'context')).toHaveLength(GREEDY_LINES - 1);
  });
});
