// @vitest-environment jsdom
/**
 * use-team-current-state · 会话作用域与停滞刷新回归测试
 *
 * 覆盖两类曾出问题的行为：
 * 1. 其它团队会话的失败 / 活跃 handoff 不得影响当前会话顶部卡点；
 * 2. `lastActivityAgoMs` 基于 Date.now() 计算，必须随 `useTeamRunState` 的 5s tick
 *    刷新，否则「长时间没有新进展」卡永远不会出现；暂停态则不应误报停滞。
 */

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  useClarificationStore,
  useHandoffStore,
  useLayerStore,
  useTeamEventsConnectionStore,
  useTeamNotificationStore,
  type HandoffEntry,
} from '../../../../stores/team/team-events.js';
import { useTeamCurrentState } from './use-team-current-state.js';

function entry(overrides: Partial<HandoffEntry>): HandoffEntry {
  return {
    id: overrides.id ?? 'h1',
    state: overrides.state ?? 'running',
    fromRoleLayer: overrides.fromRoleLayer ?? 'reception',
    toRoleLayer: overrides.toRoleLayer ?? 'pm1',
    updatedAt: overrides.updatedAt ?? Date.now(),
    ...overrides,
  } as HandoffEntry;
}

function setHandoffs(entries: HandoffEntry[]): void {
  useHandoffStore.setState({ handoffs: new Map(entries.map((item) => [item.id, item])) });
}

const input = {
  sessionId: 'session-root',
  roleLayer: 'reception',
  sessionStateStatus: 'running' as const,
  pendingPermissionCount: 0,
  pendingQuestionCount: 0,
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setHandoffs([]);
  useTeamEventsConnectionStore.setState({ state: 'connected' as never });
  useTeamNotificationStore.setState({ events: [] });
  useLayerStore.setState({ nodes: new Map() });
  useClarificationStore.setState({ items: [], pendingCount: 0 });
  vi.restoreAllMocks();
});

describe('useTeamCurrentState', () => {
  it('忽略其它会话作用域内的失败 handoff', () => {
    setHandoffs([
      entry({
        id: 'other-failed',
        state: 'failed',
        fromSessionId: 'other-root',
        toSessionId: 'other-child',
        failureReason: 'boom',
      }),
    ]);

    const { result } = renderHook(() => useTeamCurrentState(input));
    expect(result.current).toBeNull();
  });

  it('仅有一条已确认处置的失败 handoff 时不显示卡点', () => {
    setHandoffs([
      entry({
        id: 'handled-failed',
        state: 'failed',
        fromSessionId: 'session-root',
        toSessionId: 'session-child',
        failureReason: 'boom',
        reviewDispositionHandled: true,
      }),
    ]);

    const { result } = renderHook(() => useTeamCurrentState(input));
    expect(result.current).toBeNull();
  });

  it('活跃 handoff 长时间无进展后，随 5s tick 进入 stalled', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T00:00:00.000Z'));
    setHandoffs([
      entry({
        id: 'active',
        fromSessionId: 'session-root',
        toSessionId: 'session-child',
        state: 'running',
        updatedAt: Date.now(),
      }),
    ]);

    const { result } = renderHook(() => useTeamCurrentState(input));
    expect(result.current).toBeNull();

    act(() => {
      vi.advanceTimersByTime(6 * 60_000);
    });

    expect(result.current?.tone).toBe('stalled');
    expect(result.current?.headline).toContain('长时间没有新进展');
  });

  it('handoff 时间戳旧但运行中会话有心跳 updatedAt 时，不误报停滞', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T00:00:00.000Z'));
    setHandoffs([
      entry({
        id: 'active-long-task',
        fromSessionId: 'session-root',
        toSessionId: 'session-executor',
        state: 'running',
        updatedAt: Date.now() - 30 * 60_000,
      }),
    ]);
    useLayerStore.setState({
      nodes: new Map([
        [
          'session-executor',
          {
            sessionId: 'session-executor',
            roleLayer: 'executor',
            parentSessionId: 'session-root',
            state: 'running',
            updatedAt: Date.now() - 15_000,
          },
        ],
      ]),
    });

    const { result } = renderHook(() => useTeamCurrentState(input));
    expect(result.current).toBeNull();

    act(() => {
      vi.advanceTimersByTime(4 * 60_000);
    });
    // 仍在 5 分钟窗口内（心跳 updatedAt 距今 4m15s），不应误报「可能卡住了」
    expect(result.current).toBeNull();
  });

  it('暂停态不展示停滞卡', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T00:00:00.000Z'));
    setHandoffs([
      entry({
        id: 'paused',
        fromSessionId: 'session-root',
        toSessionId: 'session-child',
        state: 'running',
        paused: true,
        updatedAt: Date.now() - 10 * 60_000,
      }),
    ]);

    const { result } = renderHook(() => useTeamCurrentState(input));
    expect(result.current).toBeNull();

    act(() => {
      vi.advanceTimersByTime(6 * 60_000);
    });

    expect(result.current).toBeNull();
  });

  it('等待澄清时把问题预览与发起层传给等待卡（pm1 提问不再误标接待层）', () => {
    setHandoffs([
      entry({
        id: 'pm1-clarify',
        fromSessionId: 'session-root',
        toSessionId: 'session-pm1',
        toRoleLayer: 'pm1',
        state: 'running',
        updatedAt: Date.now(),
      }),
    ]);
    useLayerStore.setState({
      nodes: new Map([
        [
          'session-pm1',
          {
            sessionId: 'session-pm1',
            roleLayer: 'pm1',
            parentSessionId: 'session-root',
            state: 'running',
            updatedAt: Date.now(),
          },
        ],
      ]),
    });

    const { result } = renderHook(() =>
      useTeamCurrentState({
        ...input,
        pendingQuestionCount: 1,
        pendingClarification: {
          question: '导出格式选哪个？',
          sourceLayer: 'pm1',
          awaitingConfirmation: false,
        },
      }),
    );

    expect(result.current?.tone).toBe('waiting');
    expect(result.current?.headline).toBe('等待你回答澄清');
    expect(result.current?.note).toBe('规划层需要你的补充信息');
    expect(result.current?.reason).toBe('「导出格式选哪个？」');
    expect(result.current?.stageIndex).toBe(2);
  });
});
