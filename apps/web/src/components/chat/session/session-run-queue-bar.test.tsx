// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { SessionRunQueueState } from '@openAwork/web-client';

import { SessionRunQueueBar } from './session-run-queue-bar.js';

const TEST_ID = 'session-run-queue-bar';
const SHOW_DELAY_MS = 350;

function buildQueue(overrides: Partial<SessionRunQueueState> = {}): SessionRunQueueState {
  return {
    selfQueued: true,
    active: 4,
    limit: 4,
    queuedInteractive: 1,
    queuedBackground: 0,
    ...overrides,
  };
}

/** 收起态：不占布局、对辅助技术隐藏、live region 无内容（初始内容不播报）。 */
function expectCollapsed(): void {
  const bar = screen.getByTestId(TEST_ID);
  expect(bar.dataset['visible']).toBe('false');
  expect(bar.getAttribute('aria-hidden')).toBe('true');
  expect(bar.style.height).toBe('0px');
  expect(bar.textContent).toBe('');
}

function expectExpanded(): HTMLElement {
  const bar = screen.getByTestId(TEST_ID);
  expect(bar.dataset['visible']).toBe('true');
  expect(bar.getAttribute('aria-hidden')).toBe('false');
  expect(bar.style.height).not.toBe('0px');
  return bar;
}

describe('SessionRunQueueBar', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('selfQueued 时先不展开，超过延迟才显形（挡住立刻让出槽位的闪烁）', () => {
    render(<SessionRunQueueBar runQueue={buildQueue()} />);

    expectCollapsed();
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS - 1);
    });
    expectCollapsed();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expectExpanded();
  });

  it('展开后文案说明「在等槽位」与全局水位', () => {
    render(<SessionRunQueueBar runQueue={buildQueue({ queuedInteractive: 2 })} />);

    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });

    const bar = expectExpanded();
    expect(bar.textContent).toContain('排队中');
    expect(bar.textContent).toContain('等待执行槽位');
    // 前面还有 1 个（总排队 2 - 自己）。
    expect(bar.textContent).toContain('前面还有 1 个');
    expect(bar.textContent).toContain('运行中 4/4');
  });

  it('只有自己排队时不显示「前面还有」', () => {
    render(<SessionRunQueueBar runQueue={buildQueue({ queuedInteractive: 1 })} />);

    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });

    expect(expectExpanded().textContent).not.toContain('前面还有');
  });

  it('selfQueued 为假时不显形（别人的排队不能显示成自己的）', () => {
    render(
      <SessionRunQueueBar
        runQueue={buildQueue({ selfQueued: false, queuedInteractive: 3, queuedBackground: 2 })}
      />,
    );

    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS * 2);
    });
    expectCollapsed();
  });

  it('旧网关不返回 runQueue 时不崩且保持收起', () => {
    render(<SessionRunQueueBar runQueue={null} />);

    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS * 2);
    });
    expectCollapsed();
  });

  it('排队结束后立刻收起（不等延迟）', () => {
    const { rerender } = render(<SessionRunQueueBar runQueue={buildQueue()} />);
    act(() => {
      vi.advanceTimersByTime(SHOW_DELAY_MS);
    });
    expectExpanded();

    rerender(<SessionRunQueueBar runQueue={buildQueue({ selfQueued: false })} />);
    expectCollapsed();
  });
});
