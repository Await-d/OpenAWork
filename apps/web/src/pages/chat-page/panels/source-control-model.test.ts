import { describe, expect, it } from 'vitest';
import type {
  GitChangeEntryView,
  GitConflictStateView,
  GitStatusView,
} from '@openAwork/web-client';
import {
  canDiscard,
  canResolveConflictSide,
  canStage,
  canUnstage,
  describeConflictOperation,
  describeStatus,
  formatConflictSideAction,
  mergeConflictRows,
  formatAheadBehind,
  formatBranchLabel,
  formatEntryBadge,
  formatLineStats,
  groupGitEntries,
  isConflicted,
  isStaged,
  isUnstaged,
  summarizeEntries,
} from './source-control-model.js';

function entry(overrides: Partial<GitChangeEntryView> & { path: string }): GitChangeEntryView {
  return { index: null, worktree: null, ...overrides };
}

const AVAILABLE_STATUS: GitStatusView = {
  available: true,
  repo: { workTree: '/repo', gitDir: '/repo/.git', prefix: '' },
  branch: { head: 'main', oid: 'abc1234', upstream: 'origin/main', ahead: 2, behind: 1 },
  entries: [],
  etag: 'etag-1',
};

describe('groupGitEntries', () => {
  it('把 MM 文件同时放进「已暂存」和「未暂存」两段（暂存后又改是 git 真实语义）', () => {
    const groups = groupGitEntries([
      entry({ path: 'a.ts', index: 'modified', worktree: 'modified' }),
    ]);
    expect(groups.staged.map((item) => item.path)).toEqual(['a.ts']);
    expect(groups.unstaged.map((item) => item.path)).toEqual(['a.ts']);
    expect(groups.conflicted).toEqual([]);
  });

  it('冲突条目单独成段，且不计入暂存/未暂存（未解决的冲突不可提交）', () => {
    const groups = groupGitEntries([
      entry({
        path: 'c.ts',
        index: 'conflicted',
        worktree: 'conflicted',
        conflict: 'both_modified',
      }),
    ]);
    expect(groups.conflicted.map((item) => item.path)).toEqual(['c.ts']);
    expect(groups.staged).toEqual([]);
    expect(groups.unstaged).toEqual([]);
  });

  it('只暂存的条目只出现在已暂存段（`M·`），只改未暂存的只出现在未暂存段（`·M`）', () => {
    const groups = groupGitEntries([
      entry({ path: 'staged.ts', index: 'modified', worktree: null }),
      entry({ path: 'dirty.ts', index: null, worktree: 'modified' }),
    ]);
    expect(groups.staged.map((item) => item.path)).toEqual(['staged.ts']);
    expect(groups.unstaged.map((item) => item.path)).toEqual(['dirty.ts']);
  });

  it('过滤 ignored 条目（面板永远不该显示被忽略文件）', () => {
    const groups = groupGitEntries([entry({ path: 'x.log', index: null, worktree: 'ignored' })]);
    expect(groups.staged).toEqual([]);
    expect(groups.unstaged).toEqual([]);
    expect(summarizeEntries([entry({ path: 'x.log', worktree: 'ignored' })]).total).toBe(0);
  });

  it('未跟踪文件算未暂存（用户可暂存，但不可取消暂存）', () => {
    const untracked = entry({ path: 'new.ts', index: null, worktree: 'untracked' });
    expect(isUnstaged(untracked)).toBe(true);
    expect(isStaged(untracked)).toBe(false);
    expect(canStage(untracked)).toBe(true);
    expect(canUnstage(untracked)).toBe(false);
  });
});

describe('summarizeEntries', () => {
  it('total 按文件去重（MM 同时出现在两段也只算一个文件）', () => {
    const summary = summarizeEntries([
      entry({ path: 'a', index: 'modified', worktree: 'modified' }),
      entry({ path: 'b', index: 'modified', worktree: null }),
      entry({ path: 'c', index: null, worktree: 'conflicted', conflict: 'both_added' }),
      entry({ path: 'd', index: null, worktree: 'ignored' }),
    ]);
    expect(summary).toEqual({ total: 3, staged: 2, unstaged: 1, conflicted: 1 });
  });
});

describe('徽标与文案', () => {
  it('双轴徽标保留两侧字母，空位用 · 占位', () => {
    expect(formatEntryBadge(entry({ path: 'a', index: 'modified', worktree: 'modified' }))).toBe(
      'MM',
    );
    expect(formatEntryBadge(entry({ path: 'a', index: null, worktree: 'modified' }))).toBe('·M');
    expect(formatEntryBadge(entry({ path: 'a', index: 'added', worktree: null }))).toBe('A·');
    expect(formatEntryBadge(entry({ path: 'a', index: null, worktree: 'untracked' }))).toBe('·?');
  });

  it('冲突统一显示 UU（与 git status 的冲突标记一致）', () => {
    expect(
      formatEntryBadge(entry({ path: 'a', index: 'conflicted', worktree: 'conflicted' })),
    ).toBe('UU');
    expect(isConflicted(entry({ path: 'a', conflict: 'both_deleted' }))).toBe(true);
  });

  it('行数摘要只在有 numstat 时渲染', () => {
    expect(formatLineStats(entry({ path: 'a', additions: 3, deletions: 1 }))).toBe('+3 −1');
    expect(formatLineStats(entry({ path: 'a', additions: 0, deletions: 0 }))).toBe('+0 −0');
    expect(formatLineStats(entry({ path: 'a' }))).toBeNull();
  });

  it('状态中文说明覆盖全部 porcelain 字母', () => {
    expect(describeStatus('modified')).toBe('修改');
    expect(describeStatus('untracked')).toBe('未跟踪');
    expect(describeStatus('conflicted')).toBe('冲突');
    expect(describeStatus(null)).toBe('无变化');
  });
});

describe('分支标签', () => {
  it('正常分支显示名字，ahead/behind 用箭头', () => {
    expect(formatBranchLabel(AVAILABLE_STATUS)).toBe('main');
    expect(formatAheadBehind(AVAILABLE_STATUS)).toBe('↑2 ↓1');
  });

  it('分离 HEAD 与空仓库分别给出可读标签（不能显示成空白）', () => {
    expect(
      formatBranchLabel({
        ...AVAILABLE_STATUS,
        branch: { head: null, oid: 'abc1234' },
      } as GitStatusView),
    ).toBe('（分离 HEAD）');
    expect(
      formatBranchLabel({
        ...AVAILABLE_STATUS,
        branch: { head: null, oid: null },
      } as GitStatusView),
    ).toBe('（无提交）');
  });

  it('ahead/behind 为 0 时不渲染噪声', () => {
    expect(
      formatAheadBehind({
        ...AVAILABLE_STATUS,
        branch: { head: 'main', oid: 'abc', ahead: 0, behind: 0 },
      } as GitStatusView),
    ).toBeNull();
  });

  it('仓库不可用时没有分支标签', () => {
    const unavailable: GitStatusView = {
      available: false,
      reason: 'not_a_repo',
      message: '不是仓库',
    };
    expect(formatBranchLabel(unavailable)).toBeNull();
    expect(formatAheadBehind(unavailable)).toBeNull();
  });
});

describe('动作可用性', () => {
  it('冲突条目既不可暂存也不可丢弃（必须先在编辑器里解决）', () => {
    const conflicted = entry({
      path: 'c.ts',
      index: 'conflicted',
      worktree: 'conflicted',
      conflict: 'both_modified',
    });
    expect(canStage(conflicted)).toBe(false);
    expect(canUnstage(conflicted)).toBe(false);
    expect(canDiscard(conflicted)).toBe(false);
  });

  it('子模块条目不可丢弃（需要专门操作）', () => {
    const submodule = entry({
      path: 'vendor/lib',
      index: 'submodule',
      worktree: 'submodule',
      submodule: { commitChanged: true, modified: false, untracked: false },
    });
    expect(canDiscard(submodule)).toBe(false);
  });

  it('只有索引侧变化时没有可丢弃的工作区改动', () => {
    expect(canDiscard(entry({ path: 'a', index: 'modified', worktree: null }))).toBe(false);
    expect(canDiscard(entry({ path: 'a', index: null, worktree: 'modified' }))).toBe(true);
  });
});

describe('冲突段派生', () => {
  const conflictEntry = entry({
    path: 'src/c.ts',
    index: null,
    worktree: 'conflicted',
    conflict: 'both_modified',
  });

  function conflictState(
    operation: GitConflictStateView['operation'],
    files: GitConflictStateView['files'],
  ): GitConflictStateView {
    return { files, operation };
  }

  it('操作说明按操作类型区分措辞（变基不能叫「合并」）', () => {
    expect(describeConflictOperation('merge')).toContain('合并');
    expect(describeConflictOperation('rebase')).toContain('变基');
    expect(describeConflictOperation('cherry-pick')).toContain('摘取');
    expect(describeConflictOperation('none')).toBeNull();
  });

  it('那一侧有内容时说「保留」，没有内容时说「接受删除」', () => {
    expect(formatConflictSideAction('current', true)).toBe('保留我的');
    expect(formatConflictSideAction('incoming', true)).toBe('保留对方的');
    expect(formatConflictSideAction('current', false)).toBe('接受我的删除');
    expect(formatConflictSideAction('incoming', false)).toBe('接受对方的删除');
  });

  it('冲突行按 path 与冲突清单求交集', () => {
    const rows = mergeConflictRows(
      [conflictEntry],
      conflictState('merge', [{ hasCurrent: true, hasIncoming: false, path: 'src/c.ts' }]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hasCurrent).toBe(true);
    expect(rows[0]?.hasIncoming).toBe(false);
  });

  it('冲突清单里没有的条目不产出按钮行（status 比冲突上下文新）', () => {
    expect(mergeConflictRows([conflictEntry], conflictState('merge', []))).toEqual([]);
    expect(mergeConflictRows([conflictEntry], null)).toEqual([]);
  });

  it('operation 为 none 或上下文缺失时选边不可用', () => {
    expect(canResolveConflictSide(null, false)).toBe(false);
    expect(canResolveConflictSide(conflictState('none', []), false)).toBe(false);
    expect(canResolveConflictSide(conflictState('merge', []), false)).toBe(true);
    // busy 时一律不可点（防连点两次选边）。
    expect(canResolveConflictSide(conflictState('merge', []), true)).toBe(false);
  });
});
