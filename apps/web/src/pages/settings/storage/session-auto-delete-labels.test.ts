import { describe, expect, it } from 'vitest';
import type { SessionAutoDeleteSweepResult } from '@openAwork/web-client';
import { buildSkipReasonRows, summarizeSweepResult } from './session-auto-delete-labels.js';

function result(patch: Partial<SessionAutoDeleteSweepResult> = {}): SessionAutoDeleteSweepResult {
  return {
    dryRun: false,
    scannedRoots: 0,
    deletedRoots: 0,
    deletedSessions: 0,
    skipped: {},
    exhausted: false,
    previewSessionIds: [],
    ...patch,
  };
}

describe('会话自动清理结果文案', () => {
  it('跳过原因只列出有计数的项，并按固定顺序', () => {
    const rows = buildSkipReasonRows({ treeVanished: 2, treeNotIdle: 5, treeNotExpired: 0 });
    expect(rows.map((row) => row.key)).toEqual(['treeNotIdle', 'treeVanished']);
    expect(rows.map((row) => row.count)).toEqual([5, 2]);
  });

  it('未知跳过原因照样展示（否则统计看起来像坏了）', () => {
    const rows = buildSkipReasonRows({ somethingNew: 3 });
    expect(rows).toEqual([{ key: 'somethingNew', label: 'somethingNew', count: 3 }]);
  });

  it('全为 0 时返回空数组', () => {
    expect(buildSkipReasonRows({ treeNotIdle: 0, treeNotExpired: 0 })).toEqual([]);
  });

  it('dry-run 用「将会删除」、真删用「已删除」', () => {
    expect(
      summarizeSweepResult(result({ dryRun: true, deletedRoots: 3, deletedSessions: 9 })),
    ).toMatchObject({
      headline: '将会删除 3 个会话树，共 9 个会话',
      destructive: false,
    });
    expect(summarizeSweepResult(result({ deletedRoots: 3, deletedSessions: 9 }))).toMatchObject({
      headline: '已删除 3 个会话树，共 9 个会话',
      destructive: true,
    });
  });

  it('0 棵树时两种模式文案一致，且不算破坏性', () => {
    for (const dryRun of [true, false]) {
      const summary = summarizeSweepResult(result({ dryRun, scannedRoots: 7 }));
      expect(summary.headline).toBe('没有符合条件的历史会话');
      expect(summary.destructive).toBe(false);
      expect(summary.detail).toContain('扫描了 7 个候选会话');
    }
  });

  it('exhausted 时说明还有剩余', () => {
    const summary = summarizeSweepResult(result({ scannedRoots: 100, exhausted: true }));
    expect(summary.detail).toContain('已达到单轮上限');
    expect(summarizeSweepResult(result({ scannedRoots: 100 })).detail).toContain(
      '已处理完当前候选集',
    );
  });
});
