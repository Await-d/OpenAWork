// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { SessionReviewCommentView } from '@openAwork/web-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReviewPanelCommentDialog } from './ReviewPanelCommentDialog.js';

const TARGET = { lineNumber: 2, side: 'new' as const, text: 'const b = 20;' };

function makeComment(overrides: Partial<SessionReviewCommentView> = {}): SessionReviewCommentView {
  return {
    anchorHash: 'a'.repeat(16),
    anchorStatus: 'ok',
    anchorText: 'const b = 20;',
    authorUserId: 'u-1',
    body: '应该判空。',
    createdAt: '2026-12-14 10:00:00',
    filePath: 'src/a.ts',
    id: 'c-1',
    lineEnd: 2,
    lineStart: 2,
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

function renderDialog(overrides: Partial<Parameters<typeof ReviewPanelCommentDialog>[0]> = {}) {
  const props = {
    busy: false,
    comments: [],
    filePath: 'src/a.ts',
    onClose: vi.fn(),
    onCreate: vi.fn(),
    onDelete: vi.fn(),
    onReopen: vi.fn(),
    onResolve: vi.fn(),
    target: TARGET,
    ...overrides,
  };
  render(<ReviewPanelCommentDialog {...props} />);
  return props;
}

afterEach(() => {
  cleanup();
});

describe('ReviewPanelCommentDialog', () => {
  it('展示目标行信息，未输入时禁止保存', () => {
    renderDialog();

    expect(screen.getByText(/评论 src\/a\.ts:2/)).toBeTruthy();
    expect(screen.getByText('const b = 20;')).toBeTruthy();
    const saveButton = screen.getByRole('button', { name: '保存评论' }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);
  });

  it('输入评论后点击保存，去掉首尾空白后回调 onCreate', () => {
    const props = renderDialog();

    fireEvent.change(screen.getByLabelText('新评论'), {
      target: { value: '  这里应该加判空。  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存评论' }));

    expect(props.onCreate).toHaveBeenCalledWith('这里应该加判空。');
  });

  it('已有评论支持解决 / 重新打开 / 删除', () => {
    const openComment = makeComment();
    const resolvedComment = makeComment({
      body: '已经处理。',
      id: 'c-2',
      resolvedAt: '2026-12-14 10:05:00',
      resolvedBy: 'u-1',
      status: 'resolved',
    });
    const props = renderDialog({ comments: [openComment, resolvedComment] });

    fireEvent.click(screen.getByRole('button', { name: '解决' }));
    expect(props.onResolve).toHaveBeenCalledWith('c-1');

    fireEvent.click(screen.getByRole('button', { name: '重新打开' }));
    expect(props.onReopen).toHaveBeenCalledWith('c-2');

    const deleteButtons = screen.getAllByRole('button', { name: '删除' });
    fireEvent.click(deleteButtons[0]!);
    expect(props.onDelete).toHaveBeenCalledWith('c-1');
  });

  it('busy 时禁止保存与评论操作', () => {
    renderDialog({ busy: true, comments: [makeComment()] });

    expect((screen.getByRole('button', { name: '保存中…' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByRole('button', { name: '解决' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '删除' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
