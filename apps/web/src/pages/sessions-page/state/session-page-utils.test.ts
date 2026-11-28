import { describe, expect, it } from 'vitest';
import { relativeTime } from './session-page-utils.js';

/** 网关 `updated_at` 是 UTC；这里显式用 epoch 构造，断言与运行环境时区无关。 */
const BASE = Date.UTC(2026, 0, 5, 12, 0, 0);
const UPDATED_AT = new Date(BASE).toISOString();

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

describe('relativeTime', () => {
  it('按传入的 nowMs 计算各档位文案', () => {
    expect(relativeTime(UPDATED_AT, BASE + 30_000)).toBe('刚刚');
    expect(relativeTime(UPDATED_AT, BASE + 5 * MINUTE_MS)).toBe('5分钟前');
    expect(relativeTime(UPDATED_AT, BASE + 3 * HOUR_MS)).toBe('3小时前');
    expect(relativeTime(UPDATED_AT, BASE + 2 * DAY_MS)).toBe('2天前');
    expect(relativeTime(UPDATED_AT, BASE + 10 * DAY_MS)).toBe('1周前');
    expect(relativeTime(UPDATED_AT, BASE + 40 * DAY_MS)).toBe('1个月前');
  });

  it('同一份数据在两个不同 nowMs 下给出不同文案（证明文案可随本地时钟推进）', () => {
    expect(relativeTime(UPDATED_AT, BASE + 30_000)).toBe('刚刚');
    expect(relativeTime(UPDATED_AT, BASE + 2 * MINUTE_MS)).toBe('2分钟前');
  });

  it('缺省 nowMs 时退回当前时刻（一次性调用仍可用）', () => {
    const updatedAt = new Date(Date.now() - 5_000).toISOString();

    expect(relativeTime(updatedAt)).toBe('刚刚');
  });

  it('不可解析时返回占位符', () => {
    expect(relativeTime('not-a-date', BASE)).toBe('—');
  });
});
