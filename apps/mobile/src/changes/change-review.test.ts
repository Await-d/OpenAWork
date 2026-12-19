import { describe, expect, it } from 'vitest';
import {
  filterReviewChanges,
  normalizeReviewStatus,
  normalizeWorkspaceReviewChanges,
  parseUnifiedDiff,
  sliceReviewDiffLines,
  summarizeReviewChanges,
} from './change-review';

describe('normalizeWorkspaceReviewChanges', () => {
  it('读取网关真实行数字段 linesAdded/linesDeleted 并归一化状态', () => {
    const changes = normalizeWorkspaceReviewChanges([
      { path: 'a.ts', status: 'modified', linesAdded: 12, linesDeleted: 3 },
      { path: 'b.ts', status: 'untracked', staged: true },
      { path: 'c.ts', status: 'deleted', linesDeleted: 2 },
      { path: 'd.ts', status: 'renamed', oldPath: 'old-d.ts' },
      { path: 'e.ts', status: 'conflicted' },
    ]);
    expect(changes).toEqual([
      {
        id: 'a.ts',
        path: 'a.ts',
        oldPath: null,
        status: 'modified',
        additions: 12,
        deletions: 3,
        staged: false,
      },
      {
        id: 'b.ts',
        path: 'b.ts',
        oldPath: null,
        status: 'added',
        additions: 0,
        deletions: 0,
        staged: true,
      },
      {
        id: 'c.ts',
        path: 'c.ts',
        oldPath: null,
        status: 'deleted',
        additions: 0,
        deletions: 2,
        staged: false,
      },
      {
        id: 'd.ts',
        path: 'd.ts',
        oldPath: 'old-d.ts',
        status: 'renamed',
        additions: 0,
        deletions: 0,
        staged: false,
      },
      {
        id: 'e.ts',
        path: 'e.ts',
        oldPath: null,
        status: 'conflicted',
        additions: 0,
        deletions: 0,
        staged: false,
      },
    ]);
  });

  it('兼容旧字段 additions/deletions，跳过空路径与重复路径', () => {
    const changes = normalizeWorkspaceReviewChanges([
      { path: '', status: 'modified' },
      { path: 'old.ts', status: 'modified', additions: 4, deletions: 1 },
      { path: 'old.ts', status: 'added', linesAdded: 99 },
      { path: '  spaced.ts  ', status: 'weird', linesAdded: -5, linesDeleted: 1.9 },
    ]);
    expect(changes.map((change) => change.path)).toEqual(['old.ts', 'spaced.ts']);
    expect(changes[0]).toMatchObject({ additions: 4, deletions: 1 });
    expect(changes[1]).toMatchObject({
      status: 'modified',
      additions: 0,
      deletions: 1,
    });
  });

  it('空输入返回空数组', () => {
    expect(normalizeWorkspaceReviewChanges(null)).toEqual([]);
    expect(normalizeReviewStatus(undefined)).toBe('modified');
  });
});

describe('filter and summarize review changes', () => {
  const changes = normalizeWorkspaceReviewChanges([
    { path: 'a.ts', status: 'modified', linesAdded: 3, linesDeleted: 1 },
    { path: 'b.ts', status: 'untracked', linesAdded: 5, linesDeleted: 0 },
    { path: 'c.ts', status: 'deleted', linesAdded: 0, linesDeleted: 4 },
  ]);

  it('按状态筛选并返回新的数组', () => {
    const filtered = filterReviewChanges(changes, 'added');
    expect(filtered.map((change) => change.path)).toEqual(['b.ts']);
    expect(filterReviewChanges(changes, 'all')).toEqual(changes);
    expect(filterReviewChanges(changes, 'all')).not.toBe(changes);
  });

  it('汇总文件数、新增与删除行', () => {
    expect(summarizeReviewChanges(changes)).toEqual({
      files: 3,
      additions: 8,
      deletions: 5,
    });
  });
});

describe('parseUnifiedDiff', () => {
  it('解析 hunk、上下文、增加与删除行并维护新旧行号', () => {
    const diff = [
      'diff --git a/a.ts b/a.ts',
      'index 111..222 100644',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -14,4 +14,5 @@',
      ' if (retry > 2) throw error;',
      '-return request(url);',
      '+await wait(backoff(attempt));',
      '+return request(url, { signal });',
      '+// preserve last failure context',
      '\\ No newline at end of file',
    ].join('\n');

    const lines = parseUnifiedDiff(diff);
    expect(lines.map((line) => line.kind)).toEqual([
      'meta',
      'meta',
      'meta',
      'meta',
      'hunk',
      'context',
      'remove',
      'add',
      'add',
      'add',
      'meta',
    ]);
    expect(lines[5]).toMatchObject({
      text: 'if (retry > 2) throw error;',
      oldLine: 14,
      newLine: 14,
    });
    expect(lines[6]).toMatchObject({ text: 'return request(url);', oldLine: 15, newLine: null });
    expect(lines[7]).toMatchObject({
      text: 'await wait(backoff(attempt));',
      oldLine: null,
      newLine: 15,
    });
    expect(lines[9]).toMatchObject({
      text: '// preserve last failure context',
      oldLine: null,
      newLine: 17,
    });
  });

  it('空 diff 返回空数组，CRLF 与省略前导空格仍可解析', () => {
    expect(parseUnifiedDiff('')).toEqual([]);
    expect(parseUnifiedDiff('@@ -1 +1 @@\r\n-old\r\n+new\r\n\r\n')).toEqual([
      { kind: 'hunk', text: '@@ -1 +1 @@', oldLine: null, newLine: null },
      { kind: 'remove', text: 'old', oldLine: 1, newLine: null },
      { kind: 'add', text: 'new', oldLine: null, newLine: 1 },
      { kind: 'context', text: '', oldLine: 2, newLine: 2 },
    ]);
  });

  it('sliceReviewDiffLines 按上限截断并报告总数', () => {
    const lines = parseUnifiedDiff('@@ -1 +1 @@\n-a\n+b\n+c');
    expect(sliceReviewDiffLines(lines, 2)).toEqual({
      lines: lines.slice(0, 2),
      truncated: true,
      total: 4,
    });
    expect(sliceReviewDiffLines(lines, 0)).toEqual({
      lines,
      truncated: false,
      total: 4,
    });
  });
});
