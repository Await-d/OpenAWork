import { describe, expect, it, vi } from 'vitest';
import type { SessionFileDiffEntry } from '@openAwork/web-client';
import {
  collectSessionReviewTargets,
  executeSessionReviewDecision,
  groupSessionReviewFiles,
  summarizeSessionReviewGroups,
  type SessionReviewActionClient,
} from './session-review';

function entry(
  file: string,
  requestId: string | undefined,
  overrides: Partial<SessionFileDiffEntry> = {},
): SessionFileDiffEntry {
  return {
    file,
    additions: 2,
    deletions: 1,
    status: 'modified',
    ...(requestId ? { requestId } : {}),
    ...overrides,
  };
}

describe('groupSessionReviewFiles', () => {
  it('按文件聚合且保持输入中的文件顺序，组内转为时间升序', () => {
    const groups = groupSessionReviewFiles([
      entry('src/b.ts', 'req-b2', { additions: 9, deletions: 4 }),
      entry('src/a.ts', 'req-a2'),
      entry('src/b.ts', 'req-b1', { additions: 1, deletions: 0 }),
    ]);
    expect(groups.map((group) => group.file)).toEqual(['src/b.ts', 'src/a.ts']);
    expect(groups[0]?.entries.map((item) => item.requestId)).toEqual(['req-b1', 'req-b2']);
    expect(groups[0]?.editCount).toBe(2);
    expect(groups[0]?.additions).toBe(9);
    expect(groups[0]?.deletions).toBe(4);
  });

  it('保留最早 before 与最新 after 并标记文本可用性', () => {
    const groups = groupSessionReviewFiles([
      entry('src/a.ts', 'req-2', { after: 'new-2' }),
      entry('src/a.ts', 'req-1', { before: 'old-1', after: 'new-1' }),
    ]);
    expect(groups[0]).toMatchObject({
      before: 'old-1',
      after: 'new-2',
      hasText: true,
    });
    const metadataOnly = groupSessionReviewFiles([entry('src/b.ts', 'req-1')])[0]!;
    expect(metadataOnly).toMatchObject({ before: '', after: '', hasText: false });
  });

  it('排除 manual_revert 与无 requestId 的记录，并跳过无文件名的脏条目', () => {
    const groups = groupSessionReviewFiles([
      entry('src/a.ts', 'req-3', { sourceKind: 'manual_revert' }),
      entry('src/a.ts', undefined),
      entry('src/a.ts', 'req-1'),
      entry('   ', 'req-empty-file'),
    ]);
    expect(groups).toHaveLength(1);
    const group = groups[0]!;
    expect(group.editCount).toBe(2);
    expect(group.reviewableEntries.map((item) => item.requestId)).toEqual(['req-1']);
    expect(group.acceptTargets).toEqual([{ filePath: 'src/a.ts', requestId: 'req-1' }]);
    expect(group.pendingCount).toBe(1);
  });

  it('接受目标按时间升序并跳过已接受记录', () => {
    const groups = groupSessionReviewFiles([
      entry('src/a.ts', 'req-3', { reviewStatus: 'accepted' }),
      entry('src/a.ts', 'req-2', { reviewStatus: 'accepted' }),
      entry('src/a.ts', 'req-1'),
    ]);
    expect(groups[0]?.acceptTargets.map((target) => target.requestId)).toEqual(['req-1']);
    expect(groups[0]?.pendingCount).toBe(1);
    expect(groups[0]?.reviewStatus).toBeUndefined();
  });

  it('拒绝目标按时间倒序并跳过已拒绝记录', () => {
    const groups = groupSessionReviewFiles([
      entry('src/a.ts', 'req-3', { reviewStatus: 'rejected' }),
      entry('src/a.ts', 'req-2'),
      entry('src/a.ts', 'req-1'),
    ]);
    expect(groups[0]?.rejectTargets.map((target) => target.requestId)).toEqual(['req-2', 'req-1']);
  });

  it('统一决定给出 reviewStatus，混合决定标记 mixedReviewStatus', () => {
    const accepted = groupSessionReviewFiles([
      entry('a.ts', 'req-2', { reviewStatus: 'accepted' }),
      entry('a.ts', 'req-1', { reviewStatus: 'accepted' }),
    ])[0]!;
    expect(accepted.reviewStatus).toBe('accepted');
    expect(accepted.mixedReviewStatus).toBe(false);

    const mixed = groupSessionReviewFiles([
      entry('a.ts', 'req-2', { reviewStatus: 'accepted' }),
      entry('a.ts', 'req-1', { reviewStatus: 'rejected' }),
    ])[0]!;
    expect(mixed.reviewStatus).toBeUndefined();
    expect(mixed.mixedReviewStatus).toBe(true);
    expect(mixed.pendingCount).toBe(0);

    const pendingMixed = groupSessionReviewFiles([
      entry('a.ts', 'req-2', { reviewStatus: 'accepted' }),
      entry('a.ts', 'req-1'),
    ])[0]!;
    expect(pendingMixed.mixedReviewStatus).toBe(false);
    expect(pendingMixed.pendingCount).toBe(1);
  });
});

describe('summarizeSessionReviewGroups', () => {
  it('汇总文件数、编辑次数、增删与审查状态计数', () => {
    const groups = groupSessionReviewFiles([
      entry('a.ts', 'req-a2', { reviewStatus: 'accepted', additions: 5, deletions: 1 }),
      entry('a.ts', 'req-a1', { reviewStatus: 'accepted' }),
      entry('b.ts', 'req-b1', { additions: 3, deletions: 2 }),
      entry('c.ts', 'req-c1', { reviewStatus: 'rejected', additions: 0, deletions: 4 }),
    ]);
    expect(summarizeSessionReviewGroups(groups)).toEqual({
      files: 3,
      edits: 4,
      additions: 8,
      deletions: 7,
      pendingFiles: 1,
      acceptedFiles: 1,
      rejectedFiles: 1,
      actionableFiles: 3,
    });
  });
});

describe('collectSessionReviewTargets', () => {
  it('仅收集所选文件并按决定使用对应顺序', () => {
    const groups = groupSessionReviewFiles([
      entry('a.ts', 'req-a2'),
      entry('a.ts', 'req-a1'),
      entry('b.ts', 'req-b1'),
    ]);
    expect(
      collectSessionReviewTargets(groups, new Set(['a.ts']), 'accepted').map(
        (target) => target.requestId,
      ),
    ).toEqual(['req-a1', 'req-a2']);
    expect(
      collectSessionReviewTargets(groups, new Set(['a.ts', 'b.ts']), 'rejected').map(
        (target) => target.requestId,
      ),
    ).toEqual(['req-a2', 'req-a1', 'req-b1']);
  });
});

describe('executeSessionReviewDecision', () => {
  const groups = groupSessionReviewFiles([
    entry('a.ts', 'req-a2'),
    entry('a.ts', 'req-a1'),
    entry('b.ts', 'req-b1'),
  ]);

  it('顺序提交并返回全部成功项', async () => {
    const reviewFileChange = vi.fn().mockResolvedValue({});
    const client = { reviewFileChange } as unknown as SessionReviewActionClient;
    const result = await executeSessionReviewDecision({
      token: 'token-1',
      sessionId: 'session-1',
      client,
      groups,
      selectedFiles: new Set(['a.ts', 'b.ts']),
      decision: 'rejected',
    });

    expect(result.failed).toBeUndefined();
    expect(result.applied.map((target) => target.requestId)).toEqual([
      'req-a2',
      'req-a1',
      'req-b1',
    ]);
    expect(reviewFileChange.mock.calls.map((call) => call[2])).toEqual([
      { requestId: 'req-a2', filePath: 'a.ts', decision: 'rejected' },
      { requestId: 'req-a1', filePath: 'a.ts', decision: 'rejected' },
      { requestId: 'req-b1', filePath: 'b.ts', decision: 'rejected' },
    ]);
  });

  it('第一条失败时停止并返回已成功项与失败上下文', async () => {
    const failure = new Error('工作区冲突');
    const reviewFileChange = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(failure);
    const client = { reviewFileChange } as unknown as SessionReviewActionClient;
    const result = await executeSessionReviewDecision({
      token: 'token-1',
      sessionId: 'session-1',
      client,
      groups,
      selectedFiles: new Set(['a.ts']),
      decision: 'rejected',
    });

    expect(result.applied).toEqual([{ filePath: 'a.ts', requestId: 'req-a2' }]);
    expect(result.failed).toEqual({
      target: { filePath: 'a.ts', requestId: 'req-a1' },
      error: failure,
    });
    expect(reviewFileChange).toHaveBeenCalledTimes(2);
  });

  it('forceConflicts 仅在显式开启时传入', async () => {
    const reviewFileChange = vi.fn().mockResolvedValue({});
    const client = { reviewFileChange } as unknown as SessionReviewActionClient;
    await executeSessionReviewDecision({
      token: 'token-1',
      sessionId: 'session-1',
      client,
      groups,
      selectedFiles: new Set(['b.ts']),
      decision: 'accepted',
      forceConflicts: true,
    });
    expect(reviewFileChange).toHaveBeenCalledWith('token-1', 'session-1', {
      requestId: 'req-b1',
      filePath: 'b.ts',
      decision: 'accepted',
      forceConflicts: true,
    });
  });

  it('所选文件均无可提交目标时不调用客户端', async () => {
    const reviewFileChange = vi.fn();
    const client = { reviewFileChange } as unknown as SessionReviewActionClient;
    const result = await executeSessionReviewDecision({
      token: 'token-1',
      sessionId: 'session-1',
      client,
      groups,
      selectedFiles: new Set(),
      decision: 'accepted',
    });
    expect(result).toEqual({ applied: [] });
    expect(reviewFileChange).not.toHaveBeenCalled();
  });
});
