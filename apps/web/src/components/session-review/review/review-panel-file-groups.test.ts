import { describe, expect, it } from 'vitest';
import {
  formatReviewPanelGroupStatus,
  groupReviewPanelFiles,
  hasPendingReviewPanelFileGroup,
  selectReviewPanelAcceptEntries,
  selectReviewPanelPendingGroups,
  selectReviewPanelRejectEntries,
  summarizeReviewPanelGroups,
} from './review-panel-file-groups.js';
import { makeReviewPanelDiffEntry } from './review-panel-test-fixtures.js';

describe('groupReviewPanelFiles 按文件合并', () => {
  it('同一文件的多次修改折叠成一条，before 取最早、after 取最新', () => {
    // 网关按 created_at DESC 下发：最新的在前。
    const groups = groupReviewPanelFiles([
      makeReviewPanelDiffEntry('src/a.ts', {
        after: 'a\nb\nc\n',
        before: 'a\nB\nc\n',
        requestId: 'req:2',
      }),
      makeReviewPanelDiffEntry('src/a.ts', {
        after: 'a\nB\nc\n',
        before: 'a\nb\nc\n',
        requestId: 'req:1',
      }),
    ]);

    expect(groups).toHaveLength(1);
    const group = groups[0];
    expect(group?.file).toBe('src/a.ts');
    // 整体变化 = 最早 before → 最新 after，而不是两次增量求和。
    expect(group?.merged.before).toBe('a\nb\nc\n');
    expect(group?.merged.after).toBe('a\nb\nc\n');
    // 一来一回抵消后没有净变更。
    expect(group?.merged.additions).toBe(0);
    expect(group?.merged.deletions).toBe(0);
    expect(group?.editCount).toBe(2);
  });

  it('不同文件各自成组，且保持「最新修改在前」的次序', () => {
    const groups = groupReviewPanelFiles([
      makeReviewPanelDiffEntry('src/newer.ts', { after: 'x\n', before: '' }),
      makeReviewPanelDiffEntry('src/older.ts', { after: 'y\n', before: '' }),
    ]);

    expect(groups.map((group) => group.file)).toEqual(['src/newer.ts', 'src/older.ts']);
  });

  it('合并后的状态按「最初有没有 → 最后有没有」判定', () => {
    const added = groupReviewPanelFiles([
      makeReviewPanelDiffEntry('src/created.ts', { after: 'line\n', before: '' }),
    ]);
    expect(added[0]?.merged.status).toBe('added');

    const deleted = groupReviewPanelFiles([
      makeReviewPanelDiffEntry('src/removed.ts', { after: '', before: 'line\n' }),
    ]);
    expect(deleted[0]?.merged.status).toBe('deleted');
  });

  it('editCount 不计回滚记录，回滚记录也不进入可审查集合', () => {
    const groups = groupReviewPanelFiles([
      makeReviewPanelDiffEntry('src/a.ts', {
        requestId: 'revert:1',
        sourceKind: 'manual_revert',
      }),
      makeReviewPanelDiffEntry('src/a.ts', { requestId: 'req:1' }),
    ]);

    expect(groups[0]?.editCount).toBe(1);
    expect(groups[0]?.reviewableEntries.map((entry) => entry.requestId)).toEqual(['req:1']);
  });

  it('聚合组内所有已知记录来源，不把来源误称为 diff 块归属', () => {
    const groups = groupReviewPanelFiles([
      makeReviewPanelDiffEntry('src/a.ts', {
        sourceKind: 'workspace_reconcile',
        requestId: 'req:2',
      }),
      makeReviewPanelDiffEntry('src/a.ts', {
        sourceKind: 'structured_tool_diff',
        requestId: 'req:1',
      }),
      makeReviewPanelDiffEntry('src/a.ts', { sourceKind: 'manual_revert', requestId: 'revert:1' }),
    ]);

    expect(groups[0]?.sourceKinds).toEqual([
      'manual_revert',
      'structured_tool_diff',
      'workspace_reconcile',
    ]);
  });

  it('保证等级取组内最弱，不沿用最新一条', () => {
    const groups = groupReviewPanelFiles([
      // 最新一条是强保证，最早那条是弱保证——文件里仍有弱保证的变更。
      makeReviewPanelDiffEntry('src/a.ts', { guaranteeLevel: 'strong', requestId: 'req:2' }),
      makeReviewPanelDiffEntry('src/a.ts', { guaranteeLevel: 'weak', requestId: 'req:1' }),
    ]);

    expect(groups[0]?.merged.guaranteeLevel).toBe('weak');
  });
});

describe('groupReviewPanelFiles 审查口径', () => {
  it('全部记录都已接受时才给出「已接受」徽章', () => {
    const allAccepted = groupReviewPanelFiles([
      makeReviewPanelDiffEntry('src/a.ts', { requestId: 'req:2', reviewStatus: 'accepted' }),
      makeReviewPanelDiffEntry('src/a.ts', { requestId: 'req:1', reviewStatus: 'accepted' }),
    ]);
    expect(allAccepted[0]?.merged.reviewStatus).toBe('accepted');
    expect(hasPendingReviewPanelFileGroup(allAccepted[0]!)).toBe(false);

    const mixed = groupReviewPanelFiles([
      makeReviewPanelDiffEntry('src/a.ts', { requestId: 'req:2', reviewStatus: 'accepted' }),
      makeReviewPanelDiffEntry('src/a.ts', { requestId: 'req:1' }),
    ]);
    // 混合状态不显示单一徽章，但仍算「有待审查」。
    expect(mixed[0]?.merged.reviewStatus).toBeUndefined();
    expect(hasPendingReviewPanelFileGroup(mixed[0]!)).toBe(true);
    expect(selectReviewPanelPendingGroups(mixed)).toHaveLength(1);
  });

  it('拒绝按时间倒序提交（倒序才能一路回滚到最初内容）', () => {
    const groups = groupReviewPanelFiles([
      makeReviewPanelDiffEntry('src/a.ts', { requestId: 'req:3' }),
      makeReviewPanelDiffEntry('src/a.ts', { requestId: 'req:2' }),
      makeReviewPanelDiffEntry('src/a.ts', { requestId: 'req:1' }),
    ]);

    expect(selectReviewPanelRejectEntries(groups[0]!).map((entry) => entry.requestId)).toEqual([
      'req:3',
      'req:2',
      'req:1',
    ]);
  });

  it('接受跳过已接受的记录，只提交剩下的', () => {
    const groups = groupReviewPanelFiles([
      makeReviewPanelDiffEntry('src/a.ts', { requestId: 'req:2', reviewStatus: 'accepted' }),
      makeReviewPanelDiffEntry('src/a.ts', { requestId: 'req:1' }),
    ]);

    expect(selectReviewPanelAcceptEntries(groups[0]!).map((entry) => entry.requestId)).toEqual([
      'req:1',
    ]);
  });
});

describe('groupReviewPanelFiles 统计', () => {
  it('状态栏按文件数与重算后的增删行汇总', () => {
    const groups = groupReviewPanelFiles([
      makeReviewPanelDiffEntry('src/a.ts', {
        after: 'a\nb\n',
        before: 'a\n',
        requestId: 'req:2',
      }),
      makeReviewPanelDiffEntry('src/b.ts', {
        after: 'c',
        before: '',
        requestId: 'req:1',
      }),
    ]);

    expect(summarizeReviewPanelGroups(groups)).toEqual({
      additions: 2,
      deletions: 0,
      files: 2,
    });
    expect(formatReviewPanelGroupStatus(groups)).toBe('2 文件 · +2 / -0 · 强保证');
  });
});
