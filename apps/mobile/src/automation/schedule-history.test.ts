import { describe, expect, it } from 'vitest';
import {
  describeCronExecutionStatus,
  formatExecutionDuration,
  formatScheduleTimestamp,
} from './schedule-history';

describe('schedule-history helpers', () => {
  it('映射执行状态文案与语义色', () => {
    expect(describeCronExecutionStatus('completed')).toEqual({ label: '成功', tone: 'success' });
    expect(describeCronExecutionStatus('failed')).toEqual({ label: '失败', tone: 'danger' });
    expect(describeCronExecutionStatus('running')).toEqual({ label: '运行中', tone: 'running' });
    expect(describeCronExecutionStatus('skipped')).toEqual({ label: '跳过', tone: 'muted' });
    expect(describeCronExecutionStatus('expired')).toEqual({ label: '已过期', tone: 'muted' });
  });

  it('格式化本地触发时间并兜底非法值', () => {
    const local = new Date(2026, 11, 20, 9, 5, 7).getTime();
    expect(formatScheduleTimestamp(local)).toBe('2026-12-20 09:05:07');
    expect(formatScheduleTimestamp(null)).toBe('—');
    expect(formatScheduleTimestamp(undefined)).toBe('—');
    expect(formatScheduleTimestamp(Number.NaN)).toBe('—');
  });

  it('格式化耗时并处理在途 / 倒挂时间', () => {
    expect(formatExecutionDuration(1_000, 1_500)).toBe('500 ms');
    expect(formatExecutionDuration(1_000, 2_500)).toBe('1.5 s');
    expect(formatExecutionDuration(0, 125_000)).toBe('2 分 5 秒');
    expect(formatExecutionDuration(1_000, null)).toBe('—');
    expect(formatExecutionDuration(2_000, 1_000)).toBe('—');
  });
});
