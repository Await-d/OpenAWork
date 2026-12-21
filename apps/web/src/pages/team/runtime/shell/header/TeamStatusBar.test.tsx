// @vitest-environment jsdom
/**
 * TeamStatusBar · 操作按钮事件与状态条渲染测试
 */

import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useHandoffStore, useLayerStore } from '../../../../../stores/team/team-events.js';
import { TeamStatusBar } from './TeamStatusBar.js';

afterEach(() => {
  cleanup();
  useHandoffStore.setState({ handoffs: new Map() });
  useLayerStore.setState({ nodes: new Map() });
  vi.restoreAllMocks();
});

describe('TeamStatusBar', () => {
  it('已暂停时显示恢复按钮并透传点击回调', () => {
    const onResumeAll = vi.fn();
    render(
      <div className="team-v2-root">
        <TeamStatusBar paused onResumeAll={onResumeAll} />
      </div>,
    );
    expect(screen.getByText('已暂停')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '恢复全部' }));
    expect(onResumeAll).toHaveBeenCalledTimes(1);
  });

  it('操作按钮的 Enter / 空格 keydown 不冒泡到父级 role=button 触发器', () => {
    const onWrapperKeyDown = vi.fn((event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
      }
    });
    render(
      <div role="button" tabIndex={0} onKeyDown={onWrapperKeyDown}>
        <TeamStatusBar
          onPauseAll={vi.fn()}
          onRetryFailed={vi.fn()}
          onFocusFail={vi.fn()}
          onToggleFocus={vi.fn()}
        />
      </div>,
    );

    for (const name of ['暂停全部', '重试失败', '定位失败', '专注对话']) {
      const button = screen.getByRole('button', { name });
      for (const key of ['Enter', ' ']) {
        // fireEvent 返回 false 表示事件被 preventDefault，按钮激活会被取消
        expect(fireEvent.keyDown(button, { key })).toBe(true);
      }
    }
    expect(onWrapperKeyDown).not.toHaveBeenCalled();
  });

  it('操作按钮点击各自只触发对应回调一次', () => {
    const onPauseAll = vi.fn();
    const onRetryFailed = vi.fn();
    const onFocusFail = vi.fn();
    const onToggleFocus = vi.fn();
    render(
      <div className="team-v2-root">
        <TeamStatusBar
          onPauseAll={onPauseAll}
          onRetryFailed={onRetryFailed}
          onFocusFail={onFocusFail}
          onToggleFocus={onToggleFocus}
        />
      </div>,
    );
    fireEvent.click(screen.getByRole('button', { name: '暂停全部' }));
    fireEvent.click(screen.getByRole('button', { name: '重试失败' }));
    fireEvent.click(screen.getByRole('button', { name: '定位失败' }));
    fireEvent.click(screen.getByRole('button', { name: '专注对话' }));
    expect(onPauseAll).toHaveBeenCalledTimes(1);
    expect(onRetryFailed).toHaveBeenCalledTimes(1);
    expect(onFocusFail).toHaveBeenCalledTimes(1);
    expect(onToggleFocus).toHaveBeenCalledTimes(1);
  });
});
