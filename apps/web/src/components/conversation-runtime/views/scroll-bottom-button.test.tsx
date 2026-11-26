// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

import { ChatScrollBottomButton } from './scroll-bottom-button.js';

afterEach(() => {
  cleanup();
});

describe('ChatScrollBottomButton', () => {
  it('无待看内容时保持原有定位文案', () => {
    render(
      <ChatScrollBottomButton
        streaming={false}
        hasPendingFollowContent={false}
        onScrollToBottom={() => undefined}
      />,
    );

    expect(screen.getByTestId('chat-scroll-bottom').textContent).toBe('定位最新对话');
  });

  it('快照并入后的新消息条数优先于流式文案，并写进 aria-label', () => {
    render(
      <ChatScrollBottomButton
        streaming
        hasPendingFollowContent
        pendingNewMessageCount={7}
        onScrollToBottom={() => undefined}
      />,
    );

    const button = screen.getByTestId('chat-scroll-bottom');
    expect(button.textContent).toBe('7 条新消息');
    expect(button.getAttribute('aria-label')).toBe('有 7 条新消息，定位到最新对话');
  });

  it('计数为 0 时退回流式语义，不渲染「0 条新消息」', () => {
    render(
      <ChatScrollBottomButton
        streaming
        hasPendingFollowContent
        pendingNewMessageCount={0}
        onScrollToBottom={() => undefined}
      />,
    );

    const button = screen.getByTestId('chat-scroll-bottom');
    expect(button.textContent).toBe('有新内容 · 恢复聚焦');
  });
});
