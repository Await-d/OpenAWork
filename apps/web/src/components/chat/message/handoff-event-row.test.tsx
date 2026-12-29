import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatHandoffDuration, HandoffEventRow } from './handoff-event-row.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('formatHandoffDuration', () => {
  it('按秒 / 分 / 小时分段格式化耗时', () => {
    expect(formatHandoffDuration(0)).toBe('不足 1 秒');
    expect(formatHandoffDuration(999)).toBe('不足 1 秒');
    expect(formatHandoffDuration(45_000)).toBe('45 秒');
    expect(formatHandoffDuration(90_000)).toBe('1 分 30 秒');
    expect(formatHandoffDuration(120_000)).toBe('2 分');
    expect(formatHandoffDuration(3_600_000)).toBe('1 小时');
    expect(formatHandoffDuration(5_400_000)).toBe('1 小时 30 分');
  });
});

describe('HandoffEventRow', () => {
  it('已完成任务显示处理耗时与领取成员', () => {
    render(
      <HandoffEventRow
        event={{
          id: 'h-completed',
          fromLabel: '规划层',
          toLabel: '执行层',
          state: 'completed',
          summary: '实现登录页',
          failureReason: null,
          startedAt: 1_000,
          endedAt: 151_000,
          claimedByLabel: '测试验证工程师',
        }}
      />,
    );

    expect(screen.getByText('领取：测试验证工程师')).toBeTruthy();
    expect(screen.getByText('耗时 2 分 30 秒')).toBeTruthy();
  });

  it('进行中任务按当前时间实时累加处理耗时', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const now = Date.now();

    render(
      <HandoffEventRow
        event={{
          id: 'h-running',
          fromLabel: '规划层',
          toLabel: '执行层',
          state: 'running',
          summary: '执行中任务',
          failureReason: null,
          startedAt: now - 65_000,
          endedAt: null,
          claimedByLabel: '文档工程师',
        }}
      />,
    );

    expect(screen.getByText('领取：文档工程师')).toBeTruthy();
    expect(screen.getByText('已用 1 分 5 秒')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.getByText('已用 1 分 6 秒')).toBeTruthy();
  });

  it('缺少具体领取成员时不重复目标层名，待交接任务不显示领取与耗时', () => {
    const { rerender } = render(
      <HandoffEventRow
        event={{
          id: 'h-running',
          fromLabel: '规划层',
          toLabel: '执行层',
          state: 'running',
          summary: '执行中任务',
          failureReason: null,
          startedAt: 1_000,
          claimedByLabel: null,
        }}
      />,
    );
    expect(screen.queryByText(/领取：/)).toBeNull();
    expect(screen.getByText(/已用 /)).toBeTruthy();

    rerender(
      <HandoffEventRow
        event={{
          id: 'h-running-layer-name',
          fromLabel: '规划层',
          toLabel: '执行层',
          state: 'running',
          summary: '执行中任务',
          failureReason: null,
          startedAt: 1_000,
          claimedByLabel: '执行层',
        }}
      />,
    );
    expect(screen.queryByText(/领取：/)).toBeNull();

    rerender(
      <HandoffEventRow
        event={{
          id: 'h-pending',
          fromLabel: '规划层',
          toLabel: '执行层',
          state: 'pending',
          summary: '等待领取的任务',
          failureReason: null,
          startedAt: 1_000,
          claimedByLabel: null,
        }}
      />,
    );
    expect(screen.queryByText(/领取：/)).toBeNull();
    expect(screen.queryByText(/已用|耗时/)).toBeNull();
  });
});
