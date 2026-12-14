import { describe, expect, it } from 'vitest';
import {
  clearRuntimeExecutionHandle,
  registerRuntimeExecutionHandle,
  stopRuntimeExecutionHandleForSession,
} from '../../routes/stream-cancellation.js';

/**
 * 线程级执行句柄：/stream/stop-active 的第二级判据。
 *
 * 现场缺陷（2026-12-07）：会话内容仍在持续增长、/stream/active 也报活跃运行，
 * 但 stop-active 只查内存里的 inFlightStreamRequests，miss 后回 stopped:false，
 * 前端于是提示「当前会话没有可停止的活动运行」，而运行并未停止。这里的用例钉死
 * 第二级判据的三条语义：能找到就真 abort、找不到必须如实 false、清理不得误摘别人。
 */

const USER = 'user-1';

function register(input: { clientRequestId: string; sessionId: string; userId?: string }): {
  abortController: AbortController;
} {
  const abortController = new AbortController();
  let settle: (() => void) | undefined;
  const execution = new Promise<void>((resolve) => {
    settle = resolve;
  });
  abortController.signal.addEventListener('abort', () => settle?.(), { once: true });
  registerRuntimeExecutionHandle({
    abortController,
    clientRequestId: input.clientRequestId,
    execution,
    sessionId: input.sessionId,
    userId: input.userId ?? USER,
  });
  return { abortController };
}

describe('runtime execution handle', () => {
  it('未登记时返回 false —— 不得谎报「停住了」', async () => {
    await expect(
      stopRuntimeExecutionHandleForSession({ sessionId: 'sess-unknown', userId: USER }),
    ).resolves.toBe(false);
  });

  it('登记后按会话 abort，并等待执行收敛', async () => {
    const { abortController } = register({ clientRequestId: 'req-1', sessionId: 'sess-2' });

    await expect(
      stopRuntimeExecutionHandleForSession({ sessionId: 'sess-2', userId: USER }),
    ).resolves.toBe(true);
    expect(abortController.signal.aborted).toBe(true);
  });

  it('清理只摘同 clientRequestId 的句柄：先结束的一轮不得摘掉后一轮', async () => {
    const first = register({ clientRequestId: 'req-old', sessionId: 'sess-3' });
    const second = register({ clientRequestId: 'req-new', sessionId: 'sess-3' });

    clearRuntimeExecutionHandle({
      clientRequestId: 'req-old',
      sessionId: 'sess-3',
      userId: USER,
    });

    await expect(
      stopRuntimeExecutionHandleForSession({ sessionId: 'sess-3', userId: USER }),
    ).resolves.toBe(true);
    expect(second.abortController.signal.aborted).toBe(true);
    // 已经结束的那一轮不该被后续停止波及。
    expect(first.abortController.signal.aborted).toBe(false);
  });

  it('按 userId 隔离：别的用户不会误停本用户的运行', async () => {
    register({ clientRequestId: 'req-1', sessionId: 'sess-4' });

    await expect(
      stopRuntimeExecutionHandleForSession({ sessionId: 'sess-4', userId: 'other-user' }),
    ).resolves.toBe(false);
  });
});
