// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { SessionReviewCommentView } from '@openAwork/web-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useReviewComments } from './use-review-comments.js';

const listMock = vi.fn();
const createMock = vi.fn();
const updateMock = vi.fn();
const removeMock = vi.fn();
const markSentMock = vi.fn();

vi.mock('@openAwork/web-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/web-client')>();
  return {
    ...actual,
    createReviewCommentsClient: () => ({
      list: listMock,
      create: createMock,
      update: updateMock,
      remove: removeMock,
      markSent: markSentMock,
    }),
  };
});

function makeComment(overrides: Partial<SessionReviewCommentView> = {}): SessionReviewCommentView {
  return {
    anchorHash: 'a'.repeat(64),
    anchorStatus: 'ok',
    anchorText: 'const a = 1;',
    authorUserId: 'u-1',
    body: '这里应该判空。',
    createdAt: '2026-12-14 10:00:00',
    filePath: 'src/a.ts',
    id: 'c-1',
    lineEnd: 4,
    lineStart: 3,
    requestId: 'req-1',
    resolvedAt: null,
    resolvedBy: null,
    sentAt: null,
    sessionId: 's-1',
    side: 'new',
    status: 'open',
    updatedAt: '2026-12-14 10:00:00',
    userId: 'u-1',
    ...overrides,
  };
}

function renderUseReviewComments(sessionId = 's-1') {
  return renderHook(
    (props: { sessionId: string }) =>
      useReviewComments({
        enabled: true,
        gatewayUrl: 'http://localhost:3000',
        sessionId: props.sessionId,
        token: 'token-1',
      }),
    { initialProps: { sessionId } },
  );
}

beforeEach(() => {
  listMock.mockReset();
  createMock.mockReset();
  updateMock.mockReset();
  removeMock.mockReset();
  markSentMock.mockReset();
  listMock.mockResolvedValue([makeComment()]);
});

afterEach(() => {
  cleanup();
});

describe('useReviewComments', () => {
  it('加载列表并在 loading 结束后返回评论', async () => {
    const { result } = renderUseReviewComments();

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.comments).toHaveLength(1);
    expect(result.current.comments[0]?.id).toBe('c-1');
    expect(result.current.error).toBeNull();
    expect(listMock).toHaveBeenCalledWith(
      'token-1',
      's-1',
      expect.objectContaining({ signal: expect.anything() }),
    );
  });

  it('会话切换后重新拉取并替换旧评论', async () => {
    const { result, rerender } = renderUseReviewComments('s-1');
    await waitFor(() => {
      expect(result.current.comments[0]?.id).toBe('c-1');
    });

    listMock.mockResolvedValue([makeComment({ id: 'c-2', sessionId: 's-2' })]);
    await act(async () => {
      rerender({ sessionId: 's-2' });
    });

    await waitFor(() => {
      expect(result.current.comments[0]?.id).toBe('c-2');
    });
    expect(result.current.comments).toHaveLength(1);
  });

  it('createComment 追加到列表', async () => {
    const { result } = renderUseReviewComments();
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    createMock.mockResolvedValue(makeComment({ id: 'c-2', body: '新增评论' }));
    await act(async () => {
      await result.current.createComment({
        anchorHash: 'a'.repeat(64),
        anchorText: 'const a = 1;',
        body: '新增评论',
        filePath: 'src/a.ts',
        lineEnd: 4,
        lineStart: 3,
        requestId: 'req-1',
        side: 'new',
      });
    });

    expect(result.current.comments.map((comment) => comment.id)).toEqual(['c-1', 'c-2']);
  });

  it('updateComment 替换列表项', async () => {
    const { result } = renderUseReviewComments();
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    updateMock.mockResolvedValue(
      makeComment({
        id: 'c-1',
        resolvedAt: '2026-12-14 10:05:00',
        resolvedBy: 'u-1',
        status: 'resolved',
      }),
    );
    await act(async () => {
      await result.current.updateComment('c-1', { status: 'resolved' });
    });

    expect(result.current.comments[0]?.status).toBe('resolved');
    expect(result.current.comments[0]?.resolvedBy).toBe('u-1');
  });

  it('deleteComment 移除列表项', async () => {
    const { result } = renderUseReviewComments();
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    removeMock.mockResolvedValue(undefined);
    await act(async () => {
      await result.current.deleteComment('c-1');
    });

    expect(result.current.comments).toHaveLength(0);
    expect(removeMock).toHaveBeenCalledWith('token-1', 's-1', 'c-1');
  });

  it('markSent 更新对应评论的 sentAt 并返回数量', async () => {
    const { result } = renderUseReviewComments();
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    markSentMock.mockResolvedValue(1);
    await act(async () => {
      const updated = await result.current.markSent(['c-1']);
      expect(updated).toBe(1);
    });

    expect(result.current.comments[0]?.sentAt).not.toBeNull();
    expect(markSentMock).toHaveBeenCalledWith('token-1', 's-1', ['c-1']);
  });

  it('列表加载失败时返回错误文案', async () => {
    listMock.mockRejectedValue(new Error('读取审查评论失败'));
    const { result } = renderUseReviewComments();

    await waitFor(() => {
      expect(result.current.error).toBe('读取审查评论失败');
    });
    expect(result.current.comments).toHaveLength(0);
  });

  it('会话上下文缺失时不发请求', async () => {
    const { result } = renderHook(() =>
      useReviewComments({
        enabled: true,
        gatewayUrl: 'http://localhost:3000',
        sessionId: null,
        token: null,
      }),
    );

    expect(result.current.comments).toHaveLength(0);
    expect(result.current.loading).toBe(false);
    expect(listMock).not.toHaveBeenCalled();
  });
});
