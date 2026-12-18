// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UnifiedCodeDiff } from './UnifiedCodeDiff.js';

const BEFORE = 'const a = 1;\nconst b = 2;\nconst c = 3;';
const AFTER = 'const a = 1;\nconst b = 20;\nconst c = 3;\nconst d = 4;';

afterEach(() => {
  cleanup();
});

describe('UnifiedCodeDiff 行级评论', () => {
  it('点击新侧行按钮回传 side / lineNumber / text', () => {
    const onRequestComment = vi.fn();
    render(
      <UnifiedCodeDiff
        afterText={AFTER}
        beforeText={BEFORE}
        lineComments={{ counts: {}, onRequestComment }}
        viewMode="unified"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '第 2 行（新侧）评论' }));

    expect(onRequestComment).toHaveBeenCalledWith({
      lineNumber: 2,
      side: 'new',
      text: 'const b = 20;',
    });
  });

  it('点击旧侧行按钮回传旧侧行号与原文', () => {
    const onRequestComment = vi.fn();
    render(
      <UnifiedCodeDiff
        afterText={AFTER}
        beforeText={BEFORE}
        lineComments={{ counts: {}, onRequestComment }}
        viewMode="unified"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '第 2 行（旧侧）评论' }));

    expect(onRequestComment).toHaveBeenCalledWith({
      lineNumber: 2,
      side: 'old',
      text: 'const b = 2;',
    });
  });

  it('已有评论时按钮常显并显示数量', () => {
    const onRequestComment = vi.fn();
    render(
      <UnifiedCodeDiff
        afterText={AFTER}
        beforeText={BEFORE}
        lineComments={{ counts: { 'new:2': 3 }, onRequestComment }}
        viewMode="unified"
      />,
    );

    const button = screen.getByRole('button', { name: '第 2 行（新侧）评论' });
    expect(button.textContent).toBe('3');
    expect(button.getAttribute('data-has-comments')).toBe('true');
  });

  it('disabled 时按钮禁用', () => {
    render(
      <UnifiedCodeDiff
        afterText={AFTER}
        beforeText={BEFORE}
        lineComments={{ counts: {}, disabled: true, onRequestComment: vi.fn() }}
        viewMode="unified"
      />,
    );

    const button = screen.getByRole('button', { name: '第 2 行（新侧）评论' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it('不传 lineComments 时不渲染任何行评论入口', () => {
    render(<UnifiedCodeDiff afterText={AFTER} beforeText={BEFORE} viewMode="unified" />);

    expect(screen.queryByRole('button', { name: /行（(旧|新)侧）评论/ })).toBeNull();
  });

  it('split 布局不渲染行评论入口', () => {
    render(
      <UnifiedCodeDiff
        afterText={AFTER}
        beforeText={BEFORE}
        lineComments={{ counts: {}, onRequestComment: vi.fn() }}
        viewMode="split"
      />,
    );

    expect(screen.queryByRole('button', { name: /行（(旧|新)侧）评论/ })).toBeNull();
  });
});
