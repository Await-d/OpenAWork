// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HomeRelativeTime } from './HomeRelativeTime.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('HomeRelativeTime', () => {
  it('数据不变时相对时间自己推进', () => {
    const base = new Date(2026, 0, 5, 12, 0, 0, 0).getTime();
    vi.useFakeTimers();
    vi.setSystemTime(base);

    const { container } = render(<HomeRelativeTime value={new Date(base - 5_000).toISOString()} />);
    expect(container.textContent).toContain('刚刚');

    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    expect(container.textContent).toContain('1 分钟前');
    expect(container.textContent).not.toContain('刚刚');
  });
});
