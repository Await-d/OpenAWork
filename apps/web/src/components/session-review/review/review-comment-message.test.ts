import type { SessionReviewCommentView } from '@openAwork/web-client';
import { describe, expect, it } from 'vitest';
import { buildReviewCommentMessage } from './review-comment-message.js';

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

describe('buildReviewCommentMessage', () => {
  it('没有未解决评论时返回空串', () => {
    expect(buildReviewCommentMessage([])).toBe('');
    expect(
      buildReviewCommentMessage([
        makeComment({ status: 'resolved', resolvedAt: '2026-12-14 10:05:00' }),
      ]),
    ).toBe('');
  });

  it('按文件分组、按行号排序，并包含原文与意见', () => {
    const message = buildReviewCommentMessage([
      makeComment({
        body: '第二条',
        createdAt: '2026-12-14 10:02:00',
        filePath: 'src/b.ts',
        id: 'c-2',
        lineEnd: 4,
        lineStart: 4,
      }),
      makeComment({
        anchorStatus: 'stale',
        body: '第一条',
        id: 'c-1',
        lineEnd: 5,
        lineStart: 3,
      }),
      makeComment({
        body: '已处理',
        id: 'c-3',
        status: 'resolved',
      }),
    ]);

    expect(message).toContain('文件：src/a.ts');
    expect(message).toContain('文件：src/b.ts');
    expect(message).toContain('- 第 3–5 行（新侧，原行已变化）');
    expect(message).toContain('  原文：const a = 1;');
    expect(message).toContain('  意见：第一条');
    expect(message).toContain('- 第 4 行（新侧）');
    expect(message).toContain('  意见：第二条');
    expect(message).not.toContain('已处理');
    expect(message.indexOf('src/a.ts')).toBeLessThan(message.indexOf('src/b.ts'));
    expect(message.indexOf('第一条')).toBeLessThan(message.indexOf('第二条'));
  });

  it('旧侧评论标注旧侧', () => {
    const message = buildReviewCommentMessage([
      makeComment({ anchorText: 'const a = 0;', side: 'old' }),
    ]);
    expect(message).toContain('- 第 3 行（旧侧）');
  });
});
