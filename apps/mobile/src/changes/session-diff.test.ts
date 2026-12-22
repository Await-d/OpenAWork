import { describe, expect, it } from 'vitest';
import {
  buildSessionReviewDiff,
  countSessionReviewDiffChanges,
  SESSION_DIFF_PREVIEW_LIMIT,
  sliceSessionReviewDiff,
} from './session-diff';

function compact(
  lines: ReturnType<typeof buildSessionReviewDiff>,
): Array<[string, string | null, number | null, number | null]> {
  return lines.map((line) => [line.kind, line.text, line.oldLine, line.newLine]);
}

describe('buildSessionReviewDiff', () => {
  it('新增文件全部为 add 行并按新文件行号递增', () => {
    expect(compact(buildSessionReviewDiff('', 'a\nb\n'))).toEqual([
      ['add', 'a', null, 1],
      ['add', 'b', null, 2],
    ]);
  });

  it('删除文件全部为 remove 行并按旧文件行号递增', () => {
    expect(compact(buildSessionReviewDiff('a\nb\n', ''))).toEqual([
      ['remove', 'a', 1, null],
      ['remove', 'b', 2, null],
    ]);
  });

  it('修改一行时输出前后上下文并分别推进旧/新行号', () => {
    expect(compact(buildSessionReviewDiff('a\nb\nc\n', 'a\nB\nc\n'))).toEqual([
      ['context', 'a', 1, 1],
      ['remove', 'b', 2, null],
      ['add', 'B', null, 2],
      ['context', 'c', 3, 3],
    ]);
  });

  it('统一 CRLF / CR 换行并忽略末尾换行产生的空行', () => {
    expect(compact(buildSessionReviewDiff('a\r\nb\r\n', 'a\rb\r'))).toEqual([
      ['context', 'a', 1, 1],
      ['context', 'b', 2, 2],
    ]);
  });

  it('大段未变化上下文折叠为 hunk 行且保留前后各 2 行', () => {
    const before = Array.from({ length: 10 }, (_, index) => `line-${index + 1}`).join('\n');
    const lines = compact(buildSessionReviewDiff(before, before + '\n'));
    expect(lines).toEqual([
      ['context', 'line-1', 1, 1],
      ['context', 'line-2', 2, 2],
      ['hunk', '… 省略 6 行未变化内容 …', null, null],
      ['context', 'line-9', 9, 9],
      ['context', 'line-10', 10, 10],
    ]);
  });

  it('中间插入内容不会上下文折叠一起吞掉', () => {
    const before = 'l1\nl2\nl3\nl4\nl5\nchanged\nl7\nl8\nl9\nl10';
    const after = 'l1\nl2\nl3\nl4\nl5\nNEW\nl7\nl8\nl9\nl10';
    const lines = compact(buildSessionReviewDiff(before, after));
    expect(lines).toContainEqual(['hunk', '… 省略 1 行未变化内容 …', null, null]);
    expect(lines).toContainEqual(['remove', 'changed', 6, null]);
    expect(lines).toContainEqual(['add', 'NEW', null, 6]);
    expect(lines).toContainEqual(['context', 'l7', 7, 7]);
  });

  it('中段超过 LCS 单元格上限时退化为整段删除加整段新增', () => {
    const lines = compact(buildSessionReviewDiff('a\nb\nc\nd', 'a\nx\ny\nd', { maxDpCells: 1 }));
    expect(lines).toEqual([
      ['context', 'a', 1, 1],
      ['remove', 'b', 2, null],
      ['remove', 'c', 3, null],
      ['add', 'x', null, 2],
      ['add', 'y', null, 3],
      ['context', 'd', 4, 4],
    ]);
  });

  it('空内容返回空差异', () => {
    expect(buildSessionReviewDiff('', '')).toEqual([]);
  });
});

describe('差异计数与预览裁剪', () => {
  it('统计增删行数', () => {
    const lines = buildSessionReviewDiff('a\nb\nc\n', 'a\nB\nc\nd\n');
    expect(countSessionReviewDiffChanges(lines)).toEqual({ additions: 2, deletions: 1 });
  });

  it('超过上限时截断并返回总行数', () => {
    const before = Array.from({ length: 30 }, (_, index) => `old-${index}`).join('\n');
    const after = Array.from({ length: 30 }, (_, index) => `new-${index}`).join('\n');
    const lines = buildSessionReviewDiff(before, after);
    expect(lines).toHaveLength(60);
    const sliced = sliceSessionReviewDiff(lines, 10);
    expect(sliced.lines).toHaveLength(10);
    expect(sliced.truncated).toBe(true);
    expect(sliced.total).toBe(60);
    expect(SESSION_DIFF_PREVIEW_LIMIT).toBe(200);
  });

  it('上限非正数时不截断', () => {
    const lines = buildSessionReviewDiff('', 'a\nb');
    expect(sliceSessionReviewDiff(lines, 0)).toEqual({
      lines,
      truncated: false,
      total: 2,
    });
  });
});
