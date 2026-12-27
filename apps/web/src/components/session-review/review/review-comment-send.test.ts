import type { SessionReviewCommentView } from '@openAwork/web-client';
import { describe, expect, it, vi } from 'vitest';
import { sendReviewComments } from './review-comment-send.js';

function makeComment(overrides: Partial<SessionReviewCommentView> = {}): SessionReviewCommentView {
  return {
    anchorHash: 'a'.repeat(16),
    anchorStatus: 'ok',
    anchorText: 'const a = 1;',
    authorUserId: 'u-1',
    body: '这里应该判空。',
    createdAt: '2026-12-14 10:00:00',
    filePath: 'src/a.ts',
    id: 'c-1',
    lineEnd: 3,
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

describe('sendReviewComments', () => {
  it('没有未解决评论时不 enqueue、不 markSent', async () => {
    const enqueue = vi.fn(async () => undefined);
    const markSent = vi.fn(async () => 0);

    const sent = await sendReviewComments({
      comments: [makeComment({ status: 'resolved' })],
      enqueue,
      markSent,
    });

    expect(sent).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
    expect(markSent).not.toHaveBeenCalled();
  });

  it('先 enqueue 后 markSent，正文包含意见，stale 也发送', async () => {
    const order: string[] = [];
    const enqueue = vi.fn(async (text: string) => {
      order.push('enqueue');
      expect(text).toContain('意见：这里应该判空。');
      expect(text).toContain('原行已变化');
    });
    const markSent = vi.fn(async (ids: string[]) => {
      order.push('markSent');
      return ids.length;
    });

    const sent = await sendReviewComments({
      comments: [
        makeComment(),
        makeComment({ anchorStatus: 'stale', body: '旧行意见', id: 'c-2', lineStart: 8 }),
        makeComment({ id: 'c-3', status: 'resolved' }),
      ],
      enqueue,
      markSent,
    });

    expect(sent).toBe(2);
    expect(order).toEqual(['enqueue', 'markSent']);
    expect(markSent).toHaveBeenCalledWith(['c-1', 'c-2']);
  });

  it('enqueue 失败时不标记已发送', async () => {
    const enqueue = vi.fn(async () => {
      throw new Error('网关不可用');
    });
    const markSent = vi.fn(async () => 1);

    await expect(
      sendReviewComments({ comments: [makeComment()], enqueue, markSent }),
    ).rejects.toThrow('网关不可用');
    expect(markSent).not.toHaveBeenCalled();
  });
});
