// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

import { ChatSnapshotSyncBar } from './chat-snapshot-sync-bar.js';

const TEST_ID = 'chat-snapshot-sync-bar';

/** 收起态（`data-visible=false`）不占布局、对辅助技术隐藏、live region 无内容。 */
function expectCollapsed(): void {
  const bar = screen.getByTestId(TEST_ID);
  expect(bar.dataset['visible']).toBe('false');
  expect(bar.getAttribute('aria-hidden')).toBe('true');
  expect(bar.style.height).toBe('0px');
  // live region 的初始内容不播报：收起时必须为空，展开时才写入文本，
  // 否则「展开」只是切掉 aria-hidden，屏幕阅读器会静默略过。
  expect(bar.textContent).toBe('');
}

function expectExpanded(): void {
  const bar = screen.getByTestId(TEST_ID);
  expect(bar.dataset['visible']).toBe('true');
  expect(bar.getAttribute('aria-hidden')).toBe('false');
  expect(bar.style.height).not.toBe('0px');
}

describe('ChatSnapshotSyncBar', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('pending 时先不展开，超过延迟才显形（挡住快请求的闪烁）', () => {
    render(<ChatSnapshotSyncBar pending />);

    expectCollapsed();
    act(() => {
      vi.advanceTimersByTime(199);
    });
    expectCollapsed();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expectExpanded();
  });

  it('pending 撤销后立即收起，不需要等延迟', () => {
    const { rerender } = render(<ChatSnapshotSyncBar pending />);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expectExpanded();

    rerender(<ChatSnapshotSyncBar pending={false} />);
    expectCollapsed();
  });

  it('快速就绪（延迟内撤销）不产生任何可见提示', () => {
    const { rerender } = render(<ChatSnapshotSyncBar pending />);
    act(() => {
      vi.advanceTimersByTime(120);
    });
    rerender(<ChatSnapshotSyncBar pending={false} />);

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expectCollapsed();
  });

  it('非 pending 挂载不展开', () => {
    render(<ChatSnapshotSyncBar pending={false} />);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expectCollapsed();
  });

  it('文案与状态语义稳定（展开后仍是一条 role=status 的礼貌播报）', () => {
    render(<ChatSnapshotSyncBar pending />);
    act(() => {
      vi.advanceTimersByTime(200);
    });

    const bar = screen.getByTestId(TEST_ID);
    expect(bar.getAttribute('role')).toBe('status');
    expect(bar.getAttribute('aria-live')).toBe('polite');
    expect(bar.getAttribute('aria-busy')).toBe('true');
    expect(bar.textContent).toContain('正在获取最新内容');
  });
});
