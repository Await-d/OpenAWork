// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import { ChatStreamErrorBarV2 as ChatStreamErrorBar } from './stream-error-bar-v2.js';

afterEach(() => {
  cleanup();
});

describe('ChatStreamErrorBar', () => {
  it('错误提示里附带最近上游流摘要', () => {
    render(
      <ChatStreamErrorBar
        streamError="上游模型服务暂时不可用，请稍后重试。"
        latestUpstreamSummary={{
          stopReason: 'error',
          textDeltaCount: 0,
          reasoningDeltaCount: 1,
          toolCallDeltaCount: 0,
          sawDone: false,
          sawError: true,
          stalled: true,
        }}
        onDismiss={vi.fn()}
      />,
    );

    const errorBar = screen.getByTestId('chat-stream-error-bar');
    expect(errorBar.textContent).toContain('上游模型服务暂时不可用，请稍后重试。');
    expect(errorBar.textContent).toContain('流摘要 文本 0 / 思考 1 / 工具 0 / stalled');
  });

  it('提供重试按钮并在点击时回调', () => {
    const onRetry = vi.fn();
    const onDismiss = vi.fn();
    render(
      <ChatStreamErrorBar
        streamError="上游模型服务暂时不可用，请稍后重试。"
        onDismiss={onDismiss}
        onRetry={onRetry}
      />,
    );

    fireEvent.click(screen.getByTestId('chat-stream-error-retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('提供「继续对话」按钮并在点击时回调', () => {
    const onContinue = vi.fn();
    const onDismiss = vi.fn();
    render(
      <ChatStreamErrorBar
        streamError="上游模型服务暂时不可用，请稍后重试。"
        onDismiss={onDismiss}
        onContinue={onContinue}
      />,
    );

    expect(screen.getByTestId('chat-stream-error-continue').textContent).toContain('继续对话');
    fireEvent.click(screen.getByTestId('chat-stream-error-continue'));
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('continueDisabled 时「继续对话」置灰且点击不回调', () => {
    // 忙态下发送路径会静默返回 false：置灰是唯一的「点了没作用」防线。
    const onContinue = vi.fn();
    render(
      <ChatStreamErrorBar
        streamError="流式响应中断"
        continueDisabled
        onContinue={onContinue}
        onDismiss={vi.fn()}
      />,
    );

    const button = screen.getByTestId('chat-stream-error-continue') as HTMLButtonElement;
    expect(button.disabled).toBe(true);

    fireEvent.click(button);
    expect(onContinue).not.toHaveBeenCalled();
  });

  it('不传 onContinue 时不渲染「继续对话」（team 等未接线消费方保持原样）', () => {
    render(<ChatStreamErrorBar streamError="流式响应中断" onDismiss={vi.fn()} />);

    expect(screen.queryByTestId('chat-stream-error-continue')).toBeNull();
  });

  it('只有自动重试进度、没有错误文案时不渲染「继续对话」', () => {
    // 此刻会话并没有「失败的一轮」需要接着往下做，只有后台在自动重连。
    render(
      <ChatStreamErrorBar
        streamError={null}
        retryProgress="自动重连中 · 约 1.5s 后重试…"
        onContinue={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );

    expect(screen.queryByTestId('chat-stream-error-continue')).toBeNull();
  });

  it('自动重试进度可见且无错误文案时不显示知道了', () => {
    render(
      <ChatStreamErrorBar
        streamError={null}
        retryProgress="自动重连中 · 约 1.5s 后重试…"
        onDismiss={vi.fn()}
      />,
    );

    expect(screen.getByTestId('chat-stream-error-bar').textContent).toContain(
      '自动重连中 · 约 1.5s 后重试…',
    );
    expect(screen.queryByTestId('chat-stream-error-dismiss')).toBeNull();
    expect(screen.queryByTestId('chat-stream-error-retry')).toBeNull();
  });
});
