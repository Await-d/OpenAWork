// @vitest-environment jsdom

import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RetryModeDialog from './retry-mode-dialog.js';

afterEach(() => {
  // 弹窗渲染到 document.body（portal），不清理会让下个用例的 querySelector
  // 拿到上一个用例遗留的遮罩，从而误判「点击遮罩没反应」。
  cleanup();
});

describe('RetryModeDialog', () => {
  it('未传 onRetryBranch 时不显示新建会话重试入口', () => {
    render(
      <RetryModeDialog
        open
        messagePreview="上一轮回答"
        onClose={vi.fn()}
        onRetryCurrent={vi.fn()}
      />,
    );

    expect(screen.queryByRole('button', { name: '新建会话重试' })).toBeNull();
    expect(screen.getByText('你可以清空这轮回答后在当前会话重新生成。')).toBeTruthy();
  });

  it('传入 onRetryBranch 时仍显示新建会话重试入口', () => {
    render(
      <RetryModeDialog
        open
        messagePreview="上一轮回答"
        onClose={vi.fn()}
        onRetryCurrent={vi.fn()}
        onRetryBranch={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: '新建会话重试' })).toBeTruthy();
  });

  it('长消息进滚动区，按钮固定在脚部（内容再多也关得掉）', () => {
    render(
      <RetryModeDialog
        open
        messagePreview={'很长的上一轮回答。'.repeat(500)}
        onClose={vi.fn()}
        onRetryCurrent={vi.fn()}
      />,
    );

    const card = screen.getByRole('dialog');
    const body = card.querySelector('[data-modal-body]');
    const footer = card.querySelector('[data-modal-footer]');

    // 消息预览必须在滚动区里，否则它会把卡片顶到超屏。
    expect(body?.textContent).toContain('很长的上一轮回答。');
    // 动作按钮必须在固定脚里——这是「内容再长也关得掉」的直接依据。
    expect(screen.getByRole('button', { name: '取消' }).closest('[data-modal-footer]')).toBe(
      footer,
    );
    // 卡片高度上限由 ModalShell 注入的样式提供（dvh 优先，vh 兜底）。
    const injected = Array.from(document.querySelectorAll('style'))
      .map((node) => node.textContent ?? '')
      .join('\n');
    expect(injected).toContain('max-height: calc(100dvh');
  });

  it('Esc 与点击遮罩都能关闭', () => {
    const onClose = vi.fn();
    render(
      <RetryModeDialog
        open
        messagePreview="上一轮回答"
        onClose={onClose}
        onRetryCurrent={vi.fn()}
      />,
    );

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    const overlay = document.querySelector('[data-modal-overlay]') as HTMLElement;
    fireEvent.click(overlay);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
