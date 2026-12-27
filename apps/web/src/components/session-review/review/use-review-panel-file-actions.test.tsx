// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { HttpError } from '@openAwork/web-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resetConfirmActionResult,
  setConfirmActionResult,
} from '../../../test/mocks/shared-ui-dialogs.js';
import { makeReviewPanelDiffEntry } from './review-panel-test-fixtures.js';
import { groupReviewPanelFiles } from './review-panel-file-groups.js';
import { useReviewPanelFileActions } from './use-review-panel-file-actions.js';

const reviewFileChangeMock = vi.fn();
const toastMock = vi.hoisted(() => vi.fn());

vi.mock('@openAwork/web-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/web-client')>();
  return {
    ...actual,
    createSessionsClient: () => ({
      getFileChanges: vi.fn(),
      reviewFileChange: reviewFileChangeMock,
    }),
  };
});

vi.mock('../../../components/common/feedback/ToastNotification.js', () => ({
  toast: toastMock,
}));

const CONFLICT_BODY = {
  error: '当前工作区状态不满足恢复条件，暂不能应用恢复。',
  mode: 'file-review',
  target: { decision: 'rejected', filePath: 'src/app.ts', requestId: 'request:src/app.ts' },
  validateOnly: true,
  workspaceReview: {
    available: true,
    conflicts: [{ filePath: 'src/app.ts' }],
    dirtyCount: 1,
  },
};

function makeGroups() {
  return groupReviewPanelFiles([makeReviewPanelDiffEntry('src/app.ts')]);
}

function renderActions(revision: number) {
  return renderHook(() =>
    useReviewPanelFileActions({
      gatewayUrl: 'http://localhost:3000',
      groups: makeGroups(),
      onRefetch: () => undefined,
      revision,
      sessionId: 'session-1',
      token: 'token',
    }),
  );
}

describe('useReviewPanelFileActions 反馈状态', () => {
  beforeEach(() => {
    reviewFileChangeMock.mockReset();
    toastMock.mockReset();
    // 二次确认走应用内弹窗（confirmAction）：单测里让它返回「确认」，
    // 才能覆盖 rejectGroup 真正提交审查决定的路径。
    setConfirmActionResult(true);
  });

  afterEach(() => {
    cleanup();
    resetConfirmActionResult();
    vi.unstubAllGlobals();
  });

  it('强制覆盖成功后清空冲突反馈，即使 revision 未变化', async () => {
    reviewFileChangeMock
      .mockRejectedValueOnce(
        new HttpError('当前工作区状态不满足恢复条件，暂不能应用恢复。', 409, CONFLICT_BODY),
      )
      .mockResolvedValue({
        decision: {
          createdAt: '2026-01-01T00:00:00.000Z',
          decision: 'rejected',
          filePath: 'src/app.ts',
          requestId: 'request:src/app.ts',
        },
        revertClientRequestId: 'file-revert-1',
      });

    const { result } = renderActions(0);

    await act(async () => {
      result.current.rejectGroup(makeGroups()[0]!);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.feedback).not.toBeNull();
    });

    const feedback = result.current.feedback;
    if (!feedback) {
      throw new Error('预期存在冲突反馈');
    }
    expect(feedback.kind).toBe('conflict');

    await act(async () => {
      result.current.retryWithForce(feedback);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(reviewFileChangeMock).toHaveBeenCalledTimes(2);
    });

    expect(result.current.feedback).toBeNull();
    expect(toastMock).toHaveBeenCalledWith('已强制覆盖并拒绝：src/app.ts', 'success');
  });

  it('revision 变化时清空残留反馈', async () => {
    reviewFileChangeMock.mockRejectedValueOnce(
      new HttpError('该文件变更可信度不足，无法安全撤销。', 400, {
        error: '该文件变更可信度不足，无法安全撤销。',
      }),
    );

    const { result, rerender } = renderHook(
      (props: { readonly revision: number }) =>
        useReviewPanelFileActions({
          gatewayUrl: 'http://localhost:3000',
          groups: makeGroups(),
          onRefetch: () => undefined,
          revision: props.revision,
          sessionId: 'session-1',
          token: 'token',
        }),
      { initialProps: { revision: 0 } },
    );

    await act(async () => {
      result.current.rejectGroup(makeGroups()[0]!);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.feedback).not.toBeNull();
    });

    rerender({ revision: 1 });

    await waitFor(() => {
      expect(result.current.feedback).toBeNull();
    });
  });

  it('强制覆盖会重跑整个文件的剩余记录，而不是只补失败那一条', async () => {
    // 两条记录同属一个文件；倒序提交顺序是 req:2 → req:1。
    const groups = groupReviewPanelFiles([
      makeReviewPanelDiffEntry('src/app.ts', { requestId: 'req:2' }),
      makeReviewPanelDiffEntry('src/app.ts', { requestId: 'req:1' }),
    ]);
    reviewFileChangeMock
      .mockRejectedValueOnce(
        new HttpError('当前工作区状态不满足恢复条件，暂不能应用恢复。', 409, CONFLICT_BODY),
      )
      .mockResolvedValue({
        decision: {
          createdAt: '2026-01-01T00:00:00.000Z',
          decision: 'rejected',
          filePath: 'src/app.ts',
          requestId: 'req:2',
        },
        revertClientRequestId: 'file-revert-1',
      });

    const { result } = renderHook(() =>
      useReviewPanelFileActions({
        gatewayUrl: 'http://localhost:3000',
        groups,
        onRefetch: () => undefined,
        revision: 0,
        sessionId: 'session-1',
        token: 'token',
      }),
    );

    await act(async () => {
      result.current.rejectGroup(groups[0]!);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.feedback).not.toBeNull();
    });

    await act(async () => {
      result.current.retryWithForce(result.current.feedback!);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(result.current.feedback).toBeNull();
    });

    // 1 次失败 + 整组 2 条重跑（含失败那条）。只补 1 条会漏掉 req:1。
    expect(reviewFileChangeMock.mock.calls.map((call) => call[2].requestId)).toEqual([
      'req:2',
      'req:2',
      'req:1',
    ]);
    expect(reviewFileChangeMock).toHaveBeenCalledTimes(3);
  });
});
