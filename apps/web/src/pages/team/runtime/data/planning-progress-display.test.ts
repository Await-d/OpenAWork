import { describe, expect, it } from 'vitest';
import type { TeamPlanningProgressEntry } from '../../../../stores/team/team-events.js';
import {
  formatPlanningProgressDuration,
  formatPlanningProgressHeartbeat,
  formatPlanningProgressSummary,
} from './planning-progress-display.js';

function makeEntry(overrides: Partial<TeamPlanningProgressEntry> = {}): TeamPlanningProgressEntry {
  return {
    handoffId: 'h1',
    fromSessionId: 'reception',
    sessionId: 'pm1',
    layer: 'pm1',
    stage: 'plan',
    stageLabel: '生成方案 Plan',
    status: 'calling',
    attempt: 1,
    stageStartedAt: 1_000,
    attemptStartedAt: 1_000,
    heartbeatAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

describe('planning-progress-display', () => {
  it('格式化耗时与心跳时间', () => {
    expect(formatPlanningProgressDuration(0)).toBe('0 秒');
    expect(formatPlanningProgressDuration(59_999)).toBe('59 秒');
    expect(formatPlanningProgressDuration(60_000)).toBe('1 分钟');
    expect(formatPlanningProgressDuration(133_000)).toBe('2 分 13 秒');
    expect(formatPlanningProgressDuration(3_660_000)).toBe('1 小时 1 分');
    expect(formatPlanningProgressHeartbeat(1_000, 1_000)).toBe('刚刚');
    expect(formatPlanningProgressHeartbeat(1_000, 6_000)).toBe('5 秒前');
    expect(formatPlanningProgressHeartbeat(1_000, 121_000)).toBe('2 分钟前');
  });

  it('调用中摘要包含阶段、模型调用次数、阶段耗时与最近心跳', () => {
    const summary = formatPlanningProgressSummary(makeEntry(), 11_000);
    expect(summary).toContain('正在调用规划模型「生成方案 Plan」');
    expect(summary).toContain('模型请求中');
    expect(summary).toContain('第 1 次模型调用');
    expect(summary).toContain('阶段耗时 10 秒');
    expect(summary).toContain('最近心跳 10 秒前');
  });

  it('重试等待摘要包含倒计时、下一次模型调用、原因与阶段耗时', () => {
    const summary = formatPlanningProgressSummary(
      makeEntry({
        status: 'retrying',
        attempt: 1,
        retryAt: 21_000,
        retryDelayMs: 10_000,
        reason: 'Provider is overloaded',
      }),
      11_000,
    );
    expect(summary).toContain('模型重试等待中（10 秒后开始第 2 次模型调用）');
    expect(summary).toContain('「生成方案 Plan」阶段耗时 10 秒');
    expect(summary).toContain('原因：Provider is overloaded');
    expect(summary).toContain('最近心跳 10 秒前');
  });
});
