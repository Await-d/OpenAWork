/**
 * blame 栏纯逻辑用例。
 *
 * 这一层是「作者名会不会标错行」的全部风险所在，所以边界要钉死：
 *  - 区间预取与夹取（滚到文件末尾不能只拿到上方的数据）
 *  - 覆盖集合的合并与「部分重叠仍要请求」
 *  - 连续同提交合并、未提交不合并
 *  - 相对时间的未来时间 / 解析失败
 */

import { describe, expect, it } from 'vitest';
import type { GitBlameLineView } from '@openAwork/web-client';
import {
  BLAME_MAX_LINES,
  abbreviateBlameAuthor,
  buildBlameAnnotations,
  computeBlameRequestRange,
  formatRelativeTime,
  indexAnnotationsByLine,
  isRangeCovered,
  mergeCoverage,
} from './blame-model.js';

function blameLine(overrides: Partial<GitBlameLineView> = {}): GitBlameLineView {
  return {
    authorDate: '2026-12-01T10:00:00+08:00',
    authorName: '张三',
    commit: 'a'.repeat(40),
    content: 'const x = 1;',
    line: 1,
    shortCommit: 'aaaaaaa',
    uncommitted: false,
    ...overrides,
  };
}

describe('computeBlameRequestRange', () => {
  it('两侧各扩一屏，并夹到文件范围', () => {
    expect(computeBlameRequestRange({ end: 50, start: 40 }, 100, 30)).toEqual({
      end: 80,
      start: 10,
    });
  });

  it('文件头部不越界到 0 或负数', () => {
    expect(computeBlameRequestRange({ end: 5, start: 1 }, 100, 30)).toEqual({
      end: 35,
      start: 1,
    });
  });

  it('文件尾部不越界到 totalLines 之外', () => {
    expect(computeBlameRequestRange({ end: 100, start: 90 }, 100, 30)).toEqual({
      end: 100,
      start: 60,
    });
  });

  it('可见区贴着文件末尾时，请求区间仍完整覆盖可见行且不超上限', () => {
    const range = computeBlameRequestRange({ end: 5000, start: 4990 }, 5000, 200);
    expect(range).not.toBeNull();
    // 贴边时额度全部给上方，因此区间长度可以小于上限 —— 不该断言「一定用满」。
    expect(range!.end - range!.start + 1).toBeLessThanOrEqual(BLAME_MAX_LINES);
    // 硬约束：可见行一行都不能落在请求区间之外。
    expect(range!.start).toBeLessThanOrEqual(4990);
    expect(range!.end).toBeGreaterThanOrEqual(5000);
    expect(range!.end).toBe(5000);
  });

  it('可见区落在文件中段时用满额度并居中', () => {
    const range = computeBlameRequestRange({ end: 2510, start: 2500 }, 5000, 200);
    expect(range!.end - range!.start + 1).toBe(BLAME_MAX_LINES);
    expect(range!.start).toBeLessThanOrEqual(2500);
    expect(range!.end).toBeGreaterThanOrEqual(2510);
  });

  it('可见区跨度本身超上限时以可见区起点为准', () => {
    const range = computeBlameRequestRange({ end: 900, start: 1 }, 5000, 200);
    expect(range!.start).toBe(1);
    expect(range!.end - range!.start + 1).toBe(BLAME_MAX_LINES);
  });

  it('空文件返回 null', () => {
    expect(computeBlameRequestRange({ end: 1, start: 1 }, 0, 30)).toBeNull();
  });
});

describe('mergeCoverage / isRangeCovered', () => {
  it('相邻区间合并成一段', () => {
    expect(mergeCoverage([{ end: 10, start: 1 }], { end: 20, start: 11 })).toEqual([
      { end: 20, start: 1 },
    ]);
  });

  it('重叠区间取并集', () => {
    expect(mergeCoverage([{ end: 15, start: 1 }], { end: 30, start: 10 })).toEqual([
      { end: 30, start: 1 },
    ]);
  });

  it('分离区间保持两段并按起点排序', () => {
    expect(mergeCoverage([{ end: 50, start: 40 }], { end: 10, start: 1 })).toEqual([
      { end: 10, start: 1 },
      { end: 50, start: 40 },
    ]);
  });

  it('完整包含才算已覆盖；部分重叠仍要请求', () => {
    const coverage = [{ end: 20, start: 10 }];
    expect(isRangeCovered(coverage, { end: 15, start: 12 })).toBe(true);
    expect(isRangeCovered(coverage, { end: 25, start: 15 })).toBe(false);
  });
});

describe('buildBlameAnnotations', () => {
  const NOW = Date.parse('2026-12-05T10:00:00+08:00');

  it('连续同提交合并：只有首行 isBlockStart', () => {
    const lines = [blameLine({ line: 1 }), blameLine({ line: 2 }), blameLine({ line: 3 })];
    const result = buildBlameAnnotations(lines, NOW);
    expect(result.map((item) => item.isBlockStart)).toEqual([true, false, false]);
  });

  it('换提交就断开（同一作者两次提交也是两段）', () => {
    const lines = [
      blameLine({ commit: 'a'.repeat(40), line: 1 }),
      blameLine({ commit: 'b'.repeat(40), line: 2 }),
    ];
    const result = buildBlameAnnotations(lines, NOW);
    expect(result.map((item) => item.isBlockStart)).toEqual([true, true]);
  });

  it('未提交行永不合并（全零 hash 相同也不合并）', () => {
    const zero = '0'.repeat(40);
    const lines = [
      blameLine({ commit: zero, line: 1, uncommitted: true }),
      blameLine({ commit: zero, line: 2, uncommitted: true }),
    ];
    const result = buildBlameAnnotations(lines, NOW);
    expect(result.map((item) => item.isBlockStart)).toEqual([true, true]);
    expect(result[0]?.author).toBe('未提交');
  });

  it('未提交行不带时间，title 说明是未提交', () => {
    const [annotation] = buildBlameAnnotations(
      [blameLine({ commit: '0'.repeat(40), uncommitted: true })],
      NOW,
    );
    expect(annotation?.when).toBe('');
    expect(annotation?.title).toBe('这一行还没有提交');
  });

  it('已提交行的 title 含短 hash、作者与时间', () => {
    const [annotation] = buildBlameAnnotations([blameLine()], NOW);
    expect(annotation?.title).toContain('aaaaaaa');
    expect(annotation?.title).toContain('张三');
  });
});

describe('formatRelativeTime', () => {
  const now = Date.parse('2026-12-05T10:00:00+08:00');

  it.each([
    ['2026-12-05T09:59:40+08:00', '刚刚'],
    ['2026-12-05T09:30:00+08:00', '30 分钟前'],
    ['2026-12-05T07:00:00+08:00', '3 小时前'],
    ['2026-12-02T10:00:00+08:00', '3 天前'],
  ])('%s → %s', (iso, expected) => {
    expect(formatRelativeTime(iso, now)).toBe(expected);
  });

  it('未来时间显示「刚刚」，不显示负数', () => {
    expect(formatRelativeTime('2026-12-06T10:00:00+08:00', now)).toBe('刚刚');
  });

  it('无法解析的时间返回空串（不显示 NaN）', () => {
    expect(formatRelativeTime('not-a-date', now)).toBe('');
  });
});

describe('abbreviateBlameAuthor', () => {
  it('中文取前 2 字', () => {
    expect(abbreviateBlameAuthor(blameLine({ authorName: '欧阳修文' }))).toBe('欧阳');
  });

  it('英文取前 8 字符', () => {
    expect(abbreviateBlameAuthor(blameLine({ authorName: 'Christopher Nolan' }))).toBe('Christop');
  });

  it('空名回落到短 hash', () => {
    expect(abbreviateBlameAuthor(blameLine({ authorName: '  ', shortCommit: 'abc1234' }))).toBe(
      'abc1234',
    );
  });
});

describe('indexAnnotationsByLine', () => {
  it('按行号建索引，片段不从 1 开始也能查到', () => {
    const annotations = buildBlameAnnotations([
      blameLine({ line: 100 }),
      blameLine({ commit: 'b'.repeat(40), line: 101 }),
    ]);
    const map = indexAnnotationsByLine(annotations);
    expect(map.get(100)?.isBlockStart).toBe(true);
    expect(map.get(101)?.isBlockStart).toBe(true);
    expect(map.get(1)).toBeUndefined();
  });
});
