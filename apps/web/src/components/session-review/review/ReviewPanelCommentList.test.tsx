// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { SessionReviewCommentView } from '@openAwork/web-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReviewPanelCommentList } from './ReviewPanelCommentList.js';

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

function renderList(overrides: Partial<Parameters<typeof ReviewPanelCommentList>[0]> = {}) {
  const props = {
    busy: false,
    comments: [
      makeComment(),
      makeComment({
        body: '已经处理。',
        id: 'c-2',
        lineStart: 8,
        lineEnd: 9,
        resolvedAt: '2026-12-14 10:05:00',
        resolvedBy: 'u-1',
        status: 'resolved',
      }),
    ],
    onDelete: vi.fn(),
    onReopen: vi.fn(),
    onResolve: vi.fn(),
    ...overrides,
  };
  render(<ReviewPanelCommentList {...props} />);
  return props;
}

afterEach(() => {
  cleanup();
});

describe('ReviewPanelCommentList', () => {
  it('展示未解决 / 总数与每行位置、正文', () => {
    renderList();

    expect(screen.getByText('未解决 1 / 共 2')).toBeTruthy();
    expect(screen.getByText('src/a.ts:3')).toBeTruthy();
    expect(screen.getByText('src/a.ts:8–9')).toBeTruthy();
    expect(screen.getByText('这里应该判空。')).toBeTruthy();
    expect(screen.getByText('已经处理。')).toBeTruthy();
  });

  it('解决 / 重新打开 / 删除分别回调', () => {
    const props = renderList();

    fireEvent.click(screen.getByRole('button', { name: '解决' }));
    expect(props.onResolve).toHaveBeenCalledWith('c-1');

    fireEvent.click(screen.getByRole('button', { name: '重新打开' }));
    expect(props.onReopen).toHaveBeenCalledWith('c-2');

    const deleteButtons = screen.getAllByRole('button', { name: '删除' });
    fireEvent.click(deleteButtons[1]!);
    expect(props.onDelete).toHaveBeenCalledWith('c-2');
  });

  it('没有评论时不渲染', () => {
    const { container } = render(
      <ReviewPanelCommentList
        busy={false}
        comments={[]}
        onDelete={vi.fn()}
        onReopen={vi.fn()}
        onResolve={vi.fn()}
      />,
    );

    expect(container.firstChild).toBeNull();
  });

  it('busy 时按钮禁用', () => {
    renderList({ busy: true });

    for (const button of screen.getAllByRole('button')) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it('发送到会话只对未解决评论可用', () => {
    const onSend = vi.fn();
    renderList({ onSend });

    fireEvent.click(screen.getByRole('button', { name: '发送到会话（1）' }));
    expect(onSend).toHaveBeenCalledTimes(1);

    cleanup();
    render(
      <ReviewPanelCommentList
        busy={false}
        comments={[makeComment({ resolvedAt: '2026-12-14 10:05:00', status: 'resolved' })]}
        onDelete={vi.fn()}
        onReopen={vi.fn()}
        onResolve={vi.fn()}
        onSend={vi.fn()}
      />,
    );
    expect(
      (screen.getByRole('button', { name: '发送到会话（0）' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('sending 时发送按钮显示进行中并禁用', () => {
    renderList({ onSend: vi.fn(), sending: true });

    const button = screen.getByRole('button', { name: '发送中…' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
});
