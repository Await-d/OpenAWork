import { describe, expect, it } from 'vitest';
import type { AttachStreamEligibilityInput } from './attach-stream-eligibility.js';
import {
  isAttachStreamTerminal,
  resolveAttachEffectDisposition,
  shouldAttemptAttachToSession,
  shouldCancelAttachRetry,
  shouldReleaseStaleActiveStreamHint,
} from './attach-stream-eligibility.js';
import {
  mergeSessionRunStateIntoStatus,
  shouldPollSessionRuntime,
} from '../session/session-runtime.js';

function createEligibility(
  overrides: Partial<AttachStreamEligibilityInput> = {},
): AttachStreamEligibilityInput {
  return {
    activeGatewayStreamSessionId: null,
    currentSessionId: 'session-1',
    isPageActive: true,
    isSessionSnapshotReady: true,
    recoveryActiveStreamPresent: false,
    sessionModesHydrated: true,
    sessionStateStatus: 'running',
    streaming: false,
    ...overrides,
  };
}

describe('shouldAttemptAttachToSession', () => {
  it('本地活跃流提示指向当前会话、且状态未收敛时允许 attach（刷新后抢先续接）', () => {
    expect(
      shouldAttemptAttachToSession(
        createEligibility({
          activeGatewayStreamSessionId: 'session-1',
          sessionStateStatus: null,
        }),
      ),
    ).toBe(true);
  });

  it('会话已权威判为 idle 时忽略陈旧的本地活跃流提示', () => {
    expect(
      shouldAttemptAttachToSession(
        createEligibility({
          activeGatewayStreamSessionId: 'session-1',
          recoveryActiveStreamPresent: false,
          sessionStateStatus: 'idle',
        }),
      ),
    ).toBe(false);
  });

  it('idle 但网关仍报活跃流时仍然 attach（权威信号优先于 idle 判定）', () => {
    expect(
      shouldAttemptAttachToSession(
        createEligibility({
          activeGatewayStreamSessionId: null,
          recoveryActiveStreamPresent: true,
          sessionStateStatus: 'idle',
        }),
      ),
    ).toBe(true);
  });

  it('running 时照常 attach', () => {
    expect(
      shouldAttemptAttachToSession(
        createEligibility({ activeGatewayStreamSessionId: null, sessionStateStatus: 'running' }),
      ),
    ).toBe(true);
  });

  /**
   * 多端实时的核心链路回归：旁观端（另一个标签页 / 桌面端与 Web 端同时开着同一会话）
   * 在对方发起一轮时，唯一能让它 attach 的信号就是 `session.state.changed`。
   *
   * 修复前：该事件只喂给会话列表，聊天页的 `sessionStateStatus` 停在 `idle`，
   * 于是「无活跃流 + idle」两条判据同时为假 → 永不 attach → 完全没有流式增量。
   */
  it('旁观端：idle + 无活跃流时不 attach，收到 running 事件后必须转为可 attach', () => {
    const idleEligibility = createEligibility({
      activeGatewayStreamSessionId: null,
      recoveryActiveStreamPresent: false,
      sessionStateStatus: 'idle',
    });
    expect(shouldAttemptAttachToSession(idleEligibility)).toBe(false);

    const statusAfterEvent = mergeSessionRunStateIntoStatus({
      current: idleEligibility.sessionStateStatus,
      next: 'running',
      streaming: false,
    });
    expect(
      shouldAttemptAttachToSession({
        ...idleEligibility,
        sessionStateStatus: statusAfterEvent,
      }),
    ).toBe(true);
  });

  it('旁观端：收到 paused 事件后不 attach，但忙态轮询必须启动（审批卡靠轮询出现）', () => {
    const idleEligibility = createEligibility({
      activeGatewayStreamSessionId: null,
      recoveryActiveStreamPresent: false,
      sessionStateStatus: 'idle',
    });

    const statusAfterEvent = mergeSessionRunStateIntoStatus({
      current: idleEligibility.sessionStateStatus,
      next: 'paused',
      streaming: false,
    });
    expect(statusAfterEvent).toBe('paused');

    // `paused` 表示工具已跑完、正在等用户回复——此刻**没有**活跃流可 attach，
    // 所以 attach 判定必须保持 false（否则会反复 attach → no_active_stream 空转）。
    expect(
      shouldAttemptAttachToSession({
        ...idleEligibility,
        sessionStateStatus: statusAfterEvent,
      }),
    ).toBe(false);

    // 旁观端拿到审批卡的唯一通道是忙态轮询（`remoteSessionBusyState === 'paused'`
    // 会让 `useSessionRecoveryPolling` 以 1s 节拍拉全量快照，其中含 pendingPermissions）。
    expect(
      shouldPollSessionRuntime({
        pendingPermissions: [],
        sessionStateStatus: statusAfterEvent,
        sessionTasks: [],
        streaming: false,
      }),
    ).toBe(true);
  });
});

describe('shouldCancelAttachRetry', () => {
  const cases: Array<{
    name: string;
    input: {
      retryScheduledSessionId: string | null;
      currentSessionId: string | null;
      isPageActive: boolean;
    };
    expected: boolean;
  }> = [
    {
      name: '同一会话时保留重试',
      input: {
        retryScheduledSessionId: 'session-1',
        currentSessionId: 'session-1',
        isPageActive: true,
      },
      expected: false,
    },
    {
      name: '会话已切换时取消重试',
      input: {
        retryScheduledSessionId: 'session-1',
        currentSessionId: 'session-2',
        isPageActive: true,
      },
      expected: true,
    },
    {
      name: '页面失活（同一会话）时取消重试',
      input: {
        retryScheduledSessionId: 'session-1',
        currentSessionId: 'session-1',
        isPageActive: false,
      },
      expected: true,
    },
    {
      name: '没有待重试会话时永不取消（会话不同）',
      input: {
        retryScheduledSessionId: null,
        currentSessionId: 'session-2',
        isPageActive: true,
      },
      expected: false,
    },
    {
      name: '没有待重试会话时永不取消（页面失活）',
      input: {
        retryScheduledSessionId: null,
        currentSessionId: 'session-1',
        isPageActive: false,
      },
      expected: false,
    },
  ];

  for (const testCase of cases) {
    it(testCase.name, () => {
      expect(shouldCancelAttachRetry(testCase.input)).toBe(testCase.expected);
    });
  }
});

describe('isAttachStreamTerminal', () => {
  const cases: Array<{
    name: string;
    overrides: Partial<AttachStreamEligibilityInput>;
    expected: boolean;
  }> = [
    {
      name: '显式 idle + 无恢复流 + 网关无活跃流视为终态',
      overrides: {
        activeGatewayStreamSessionId: null,
        recoveryActiveStreamPresent: false,
        sessionStateStatus: 'idle',
      },
      expected: true,
    },
    {
      name: 'running 不是终态',
      overrides: { sessionStateStatus: 'running' },
      expected: false,
    },
    {
      name: 'sessionStateStatus 为 null（未收敛）不是终态',
      overrides: { sessionStateStatus: null },
      expected: false,
    },
    {
      name: '存在恢复流不是终态',
      overrides: { recoveryActiveStreamPresent: true, sessionStateStatus: 'idle' },
      expected: false,
    },
    {
      name: '网关活跃流仍指向当前会话不是终态',
      overrides: { activeGatewayStreamSessionId: 'session-1', sessionStateStatus: 'idle' },
      expected: false,
    },
    {
      name: '页面失活不是终态',
      overrides: { isPageActive: false, sessionStateStatus: 'idle' },
      expected: false,
    },
    {
      name: '无当前会话不是终态',
      overrides: { currentSessionId: null, sessionStateStatus: 'idle' },
      expected: false,
    },
  ];

  for (const testCase of cases) {
    it(testCase.name, () => {
      expect(isAttachStreamTerminal(createEligibility(testCase.overrides))).toBe(testCase.expected);
    });
  }
});

describe('resolveAttachEffectDisposition', () => {
  it('会话切换优先于一切（即使满足终态条件）', () => {
    expect(
      resolveAttachEffectDisposition({
        eligibility: createEligibility({
          currentSessionId: 'session-2',
          sessionStateStatus: 'idle',
        }),
        retryScheduledSessionId: 'session-1',
        retryExhausted: false,
      }),
    ).toBe('cancel_retry');
  });

  it('页面失活优先于一切', () => {
    expect(
      resolveAttachEffectDisposition({
        eligibility: createEligibility({ isPageActive: false }),
        retryScheduledSessionId: 'session-1',
        retryExhausted: false,
      }),
    ).toBe('cancel_retry');
  });

  it('存在待触发重连且 idle 时进入终态', () => {
    expect(
      resolveAttachEffectDisposition({
        eligibility: createEligibility({ sessionStateStatus: 'idle' }),
        retryScheduledSessionId: 'session-1',
        retryExhausted: false,
      }),
    ).toBe('terminal');
  });

  it('无待触发重连的稳态 idle 回落为 skip，不触发终态收敛副作用', () => {
    expect(
      resolveAttachEffectDisposition({
        eligibility: createEligibility({
          activeGatewayStreamSessionId: null,
          recoveryActiveStreamPresent: false,
          sessionStateStatus: 'idle',
        }),
        retryScheduledSessionId: null,
        retryExhausted: false,
      }),
    ).toBe('skip');
  });

  it('重试耗尽即使仍满足 attach 条件也进入终态', () => {
    expect(
      resolveAttachEffectDisposition({
        eligibility: createEligibility({ sessionStateStatus: 'running' }),
        retryScheduledSessionId: null,
        retryExhausted: true,
      }),
    ).toBe('terminal');
  });

  it('条件未收敛且非终态时为 skip（保留待触发重试）', () => {
    expect(
      resolveAttachEffectDisposition({
        eligibility: createEligibility({
          activeGatewayStreamSessionId: null,
          recoveryActiveStreamPresent: false,
          sessionStateStatus: 'running',
          streaming: true,
        }),
        retryScheduledSessionId: 'session-1',
        retryExhausted: false,
      }),
    ).toBe('skip');
  });

  it('页面失活且无待重试时为 skip（先判终态失败再判 attach 条件）', () => {
    expect(
      resolveAttachEffectDisposition({
        eligibility: createEligibility({ isPageActive: false, sessionStateStatus: null }),
        retryScheduledSessionId: null,
        retryExhausted: false,
      }),
    ).toBe('skip');
  });

  it('满足 attach 条件且有待触发重试时为 proceed', () => {
    expect(
      resolveAttachEffectDisposition({
        eligibility: createEligibility({
          activeGatewayStreamSessionId: 'session-1',
          sessionStateStatus: 'running',
        }),
        retryScheduledSessionId: 'session-1',
        retryExhausted: false,
      }),
    ).toBe('proceed');
  });
});

describe('shouldReleaseStaleActiveStreamHint', () => {
  function createHintInput(
    overrides: Partial<Parameters<typeof shouldReleaseStaleActiveStreamHint>[0]> = {},
  ): Parameters<typeof shouldReleaseStaleActiveStreamHint>[0] {
    return {
      activeGatewayStreamSessionId: 'session-1',
      currentSessionId: 'session-1',
      recoveryActiveStreamPresent: false,
      sessionStateStatus: 'idle',
      streaming: false,
      ...overrides,
    };
  }

  it('已判 idle、无恢复流且提示指向当前会话时释放陈旧提示', () => {
    expect(shouldReleaseStaleActiveStreamHint(createHintInput())).toBe(true);
  });

  it('本端正在流式时绝不释放：快照就是精确停止的唯一句柄', () => {
    expect(shouldReleaseStaleActiveStreamHint(createHintInput({ streaming: true }))).toBe(false);
  });

  it('状态不是 idle（运行 / 暂停 / 未收敛）时保留提示', () => {
    expect(
      shouldReleaseStaleActiveStreamHint(createHintInput({ sessionStateStatus: 'running' })),
    ).toBe(false);
    expect(
      shouldReleaseStaleActiveStreamHint(createHintInput({ sessionStateStatus: 'paused' })),
    ).toBe(false);
    expect(shouldReleaseStaleActiveStreamHint(createHintInput({ sessionStateStatus: null }))).toBe(
      false,
    );
  });

  it('网关仍报活跃流 / 提示属于别的会话 / 没有提示时不释放', () => {
    expect(
      shouldReleaseStaleActiveStreamHint(createHintInput({ recoveryActiveStreamPresent: true })),
    ).toBe(false);
    expect(
      shouldReleaseStaleActiveStreamHint(
        createHintInput({ activeGatewayStreamSessionId: 'session-2' }),
      ),
    ).toBe(false);
    expect(
      shouldReleaseStaleActiveStreamHint(createHintInput({ activeGatewayStreamSessionId: null })),
    ).toBe(false);
  });
});
