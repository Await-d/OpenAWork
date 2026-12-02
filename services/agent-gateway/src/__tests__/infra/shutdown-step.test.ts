import { describe, expect, it, vi } from 'vitest';
import {
  GATEWAY_SHUTDOWN_STEP_TIMEOUT_MS,
  runShutdownStep,
  type ShutdownStepLogger,
} from '../../infra/shutdown-step.js';

function makeLogger(): { logger: ShutdownStepLogger; warns: Array<Record<string, unknown>> } {
  const warns: Array<Record<string, unknown>> = [];
  return {
    warns,
    logger: {
      warn: (payload, message) => {
        warns.push({ ...payload, message });
      },
    },
  };
}

describe('runShutdownStep', () => {
  it('步骤正常完成时不告警，并报告耗时', async () => {
    const { logger, warns } = makeLogger();
    const result = await runShutdownStep('ok.step', () => undefined, { logger });

    expect(result.ok).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(warns).toHaveLength(0);
  });

  it('步骤抛错只告警，不向上抛', async () => {
    const { logger, warns } = makeLogger();
    const boom = new Error('boom');

    const result = await runShutdownStep(
      'throwing.step',
      () => {
        throw boom;
      },
      { logger },
    );

    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(false);
    expect(warns).toHaveLength(1);
    expect(warns[0]?.['label']).toBe('throwing.step');
    expect(warns[0]?.['err']).toBe(boom);
  });

  it('异步 reject 同样只告警', async () => {
    const { logger, warns } = makeLogger();

    const result = await runShutdownStep(
      'reject.step',
      async () => {
        throw new Error('nope');
      },
      { logger },
    );

    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(false);
    expect(warns[0]?.['label']).toBe('reject.step');
  });

  it('永不完成的步骤会超时返回，而不是把关闭挂死', async () => {
    const { logger, warns } = makeLogger();
    const never = new Promise<void>(() => {
      /* 故意永不 resolve：模拟卡住的子系统 */
    });

    const result = await runShutdownStep('stuck.step', () => never, {
      logger,
      timeoutMs: 20,
    });

    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(10);
    expect(warns).toHaveLength(1);
    expect(warns[0]?.['label']).toBe('stuck.step');
    expect(warns[0]?.['timeoutMs']).toBe(20);
  });

  it('超时后仍继续执行后续步骤（关闭流程不被阻断）', async () => {
    const order: string[] = [];
    const stuck = new Promise<void>(() => {
      /* 永不完成 */
    });

    await runShutdownStep('first.stuck', () => stuck, { timeoutMs: 10 });
    order.push('second');
    await runShutdownStep('third.ok', () => undefined);

    // 第一条卡住后，后面的步骤照常执行 —— 这正是「不再撞 TimeoutStopSec」的判据。
    expect(order).toEqual(['second']);
  });

  it('超时后迟到的 rejection 不会变成 unhandledRejection', async () => {
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      await runShutdownStep(
        'late-reject.step',
        () =>
          new Promise<void>((_resolve, reject) => {
            setTimeout(() => reject(new Error('late failure')), 30);
          }),
        { timeoutMs: 5 },
      );
      // 等迟到的 rejection 真的触发
      await new Promise((resolve) => setTimeout(resolve, 80));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    expect(rejections).toHaveLength(0);
  });

  it('完成后不残留定时器（残留会把关完的进程再拖 3 秒）', async () => {
    vi.useFakeTimers();
    try {
      const pending = runShutdownStep('fast.step', () => undefined, { timeoutMs: 5_000 });
      await vi.advanceTimersByTimeAsync(0);
      const result = await pending;

      expect(result.ok).toBe(true);
      // 定时器没被 clear 的话这里会是 1：进程会因为它多活 3 秒才允许退出。
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('定时器会 unref，不阻塞进程退出', async () => {
    const unref = vi.fn();
    const fakeTimer = { unref, hasRef: () => true } as unknown as NodeJS.Timeout;
    const setTimeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementationOnce((() => fakeTimer) as unknown as typeof globalThis.setTimeout);

    try {
      await runShutdownStep('timer.step', () => undefined, { timeoutMs: 1_000 });
    } finally {
      setTimeoutSpy.mockRestore();
    }

    expect(unref).toHaveBeenCalled();
  });

  it('默认上限是 3s（远小于 systemd 的 60s TimeoutStopSec）', () => {
    expect(GATEWAY_SHUTDOWN_STEP_TIMEOUT_MS).toBe(3_000);
    expect(GATEWAY_SHUTDOWN_STEP_TIMEOUT_MS).toBeLessThan(60_000);
  });
});
