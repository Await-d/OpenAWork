import { describe, expect, it } from 'vitest';
import {
  TOOL_SETTLEMENT_WATCHDOG_COOLDOWN_MS,
  shouldRunSettlementWatchdog,
} from './use-tool-settlement-watchdog.js';

/** 默认全放开的一组合法输入，各用例只覆盖自己关心的那一项。 */
function base(overrides: Partial<Parameters<typeof shouldRunSettlementWatchdog>[0]> = {}) {
  return {
    isPageActive: true,
    isSessionSnapshotReady: true,
    nextStatus: 'idle' as const,
    previousStatus: 'running' as const,
    sessionId: 's1',
    lastRunAtMs: null,
    nowMs: 1_000_000,
    streaming: false,
    ...overrides,
  };
}

describe('shouldRunSettlementWatchdog', () => {
  it('running → idle 且无残留条件时放行', () => {
    expect(shouldRunSettlementWatchdog(base())).toBe(true);
  });

  it('只在 running → idle 的边沿触发', () => {
    expect(shouldRunSettlementWatchdog(base({ previousStatus: 'idle' }))).toBe(false);
    expect(
      shouldRunSettlementWatchdog(base({ previousStatus: 'running', nextStatus: 'running' })),
    ).toBe(false);
    // paused 是「等审批 / 等回答」，会话没结束 —— 工具本来就该挂着，不是残留。
    expect(shouldRunSettlementWatchdog(base({ nextStatus: 'paused' }))).toBe(false);
    // 未知状态不构成边沿。
    expect(shouldRunSettlementWatchdog(base({ previousStatus: null }))).toBe(false);
    expect(shouldRunSettlementWatchdog(base({ nextStatus: null }))).toBe(false);
  });

  it('没有会话 id 不跑（状态可能由别的会话的刷新写回来）', () => {
    expect(shouldRunSettlementWatchdog(base({ sessionId: null }))).toBe(false);
  });

  it('本端仍在流式中不跑', () => {
    expect(shouldRunSettlementWatchdog(base({ streaming: true }))).toBe(false);
  });

  it('页面在后台或快照未就绪不跑', () => {
    expect(shouldRunSettlementWatchdog(base({ isPageActive: false }))).toBe(false);
    expect(shouldRunSettlementWatchdog(base({ isSessionSnapshotReady: false }))).toBe(false);
  });

  it('冷却窗口内不重复跑，超出后放行', () => {
    const lastRunAtMs = 1_000_000;
    expect(shouldRunSettlementWatchdog(base({ lastRunAtMs, nowMs: lastRunAtMs + 1_000 }))).toBe(
      false,
    );
    expect(shouldRunSettlementWatchdog(base({ lastRunAtMs, nowMs: lastRunAtMs + 59_999 }))).toBe(
      false,
    );
    // 边界值算在窗口内（恰好等于冷却时长 → 放行）。
    expect(shouldRunSettlementWatchdog(base({ lastRunAtMs, nowMs: lastRunAtMs + 60_000 }))).toBe(
      true,
    );
  });

  it('冷却窗口可覆盖（测试用）', () => {
    expect(
      shouldRunSettlementWatchdog(
        base({ cooldownMs: 1_000, lastRunAtMs: 1_000_000, nowMs: 1_001_000 }),
      ),
    ).toBe(true);
    expect(
      shouldRunSettlementWatchdog(
        base({ cooldownMs: 0, lastRunAtMs: 1_000_000, nowMs: 1_000_000 }),
      ),
    ).toBe(true);
  });

  it('默认冷却窗口是 60s（异常才该命中，不能把 /recovery 打成轮询）', () => {
    expect(TOOL_SETTLEMENT_WATCHDOG_COOLDOWN_MS).toBe(60_000);
  });
});
