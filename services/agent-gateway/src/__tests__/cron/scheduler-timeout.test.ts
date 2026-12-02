/** 超时报告不等于实际取消：底层 handler 结束前必须保留并发与同任务隔离。 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CronScheduler,
  formatCronDuration,
  type CronSchedulerPersistence,
} from '../../cron/scheduler.js';
import type { CronJobRecord } from '../../cron/types.js';

function cronJob(overrides: Partial<CronJobRecord> = {}): CronJobRecord {
  return {
    id: 'job-1',
    user_id: 'cron-user',
    name: 'one-shot',
    schedule_kind: 'at',
    schedule_at: null,
    schedule_every: null,
    schedule_expr: null,
    schedule_tz: 'UTC',
    prompt: 'do something',
    agent_id: null,
    model: null,
    working_folder: null,
    session_id: null,
    delivery_mode: 'none',
    delivery_target: null,
    plugin_id: null,
    plugin_chat_id: null,
    enabled: true,
    delete_after_run: false,
    max_iterations: 1,
    last_fired_at: null,
    fire_count: 0,
    created_at: 0,
    updated_at: 0,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('CronScheduler handler 墙钟超时', () => {
  it.each(['resolve', 'reject'] as const)(
    'handler 超时后保留隔离，实际 %s 后释放并发槽位',
    async (settlement) => {
      vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });

      const hung: { settle: (() => void) | null } = { settle: null };
      let callCount = 0;
      const handler = vi.fn(() => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<void>((resolve, reject) => {
            hung.settle = () =>
              settlement === 'resolve' ? resolve() : reject(new Error('late failure'));
          });
        }
        return Promise.resolve();
      });
      const scheduler = new CronScheduler(handler, 1, 5_000);

      const start = Date.now();
      scheduler.addJob(cronJob({ id: 'hang-job', schedule_at: start + 1_000 }));

      // Fire the first (hanging) job.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(handler).toHaveBeenCalledTimes(1);
      let history = scheduler.getExecutionHistory('hang-job');
      expect(history.at(-1)?.status).toBe('running');

      // The deadline reports failure without cancelling the underlying handler.
      await vi.advanceTimersByTimeAsync(5_000);
      history = scheduler.getExecutionHistory('hang-job');
      const failed = history.at(-1);
      expect(failed?.status).toBe('failed');
      expect(failed?.error ?? '').toContain('timed out after 5000ms');
      // 文案必须自带任务身份与人类可读上限：历史里只有 uuid + 原始毫秒时，用户
      // 既分不清是哪个任务，也看不出这个上限有多紧。
      expect(failed?.error ?? '').toContain('one-shot');
      expect(failed?.error ?? '').toContain('超过墙钟上限 5 秒');
      expect(failed?.error ?? '').toContain('仍在后台继续运行');

      expect(scheduler.startJobNow('hang-job')).toEqual({ started: false, reason: 'in-flight' });
      scheduler.addJob(cronJob({ id: 'next-job', schedule_at: Date.now() + 1_000 }));
      expect(scheduler.startJobNow('next-job')).toEqual({ started: false, reason: 'busy' });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(scheduler.getExecutionHistory('next-job').at(-1)?.status).toBe('skipped');

      hung.settle?.();
      await vi.advanceTimersByTimeAsync(0);
      // 迟到结算必须按**真实结果**改判同一条记录：超时只是「不再等」，不是
      // 「任务已经失败」。实测代价——4 次 Team 任务全部撞上限记 failed，而每次
      // 的完整简报都已落进执行会话。
      if (settlement === 'resolve') {
        expect(failed?.status).toBe('completed');
        // 完成时必须清掉超时文案：执行历史行无条件渲染 `entry.error`。
        expect(failed?.error).toBeUndefined();
      } else {
        expect(failed?.status).toBe('failed');
        expect(failed?.error).toContain('超过墙钟上限 5 秒');
        expect(failed?.error).toContain('late failure');
      }
      expect(await scheduler.runJobNow('next-job')).toMatchObject({ started: true });
      expect(await scheduler.runJobNow('hang-job')).toMatchObject({ started: true });
      expect(handler).toHaveBeenCalledTimes(3);
      scheduler.stopAll();
    },
  );

  it.each([0, 5_000])(
    'stopAll/restoreJobs 不绕过仍在运行的 handler（timeout=%s）',
    async (timeout) => {
      vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
      const hung: { resolve: (() => void) | null } = { resolve: null };
      const handler = vi.fn(() => {
        if (handler.mock.calls.length === 1) {
          return new Promise<void>((resolve) => {
            hung.resolve = resolve;
          });
        }
        return Promise.resolve();
      });
      const scheduler = new CronScheduler(handler, 3, timeout);
      scheduler.addJob(cronJob({ enabled: false }));
      expect(scheduler.startJobNow('job-1')).toMatchObject({ started: true });
      await vi.advanceTimersByTimeAsync(6_000);
      scheduler.stopAll();
      scheduler.restoreJobs(scheduler.listJobs());
      expect(scheduler.startJobNow('job-1')).toEqual({ started: false, reason: 'in-flight' });
      expect(handler).toHaveBeenCalledTimes(1);
      hung.resolve?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(await scheduler.runJobNow('job-1')).toMatchObject({ started: true });
      scheduler.stopAll();
    },
  );

  it.each(['sync-throw', 'then-throw', 'double-settle'] as const)(
    '%s 不泄漏或重复释放并发占位',
    async (behavior) => {
      const hung: { resolve: (() => void) | null } = { resolve: null };
      let calls = 0;
      const scheduler = new CronScheduler(
        () => {
          calls++;
          if (calls === 1) {
            if (behavior === 'sync-throw') throw new Error('sync failure');
            return {
              then(resolve: () => void) {
                if (behavior === 'then-throw') throw new Error('then failure');
                resolve();
                resolve();
                throw new Error('failure after settlement');
              },
            } as unknown as Promise<void>;
          }
          return new Promise<void>((resolve) => {
            hung.resolve = resolve;
          });
        },
        1,
        0,
      );
      scheduler.addJob(cronJob({ id: 'first', enabled: false }));
      scheduler.addJob(cronJob({ id: 'second', enabled: false }));
      scheduler.addJob(cronJob({ id: 'third', enabled: false }));
      await scheduler.runJobNow('first');
      expect(scheduler.getExecutionHistory('first').at(-1)?.status).toBe(
        behavior === 'double-settle' ? 'completed' : 'failed',
      );
      expect(scheduler.startJobNow('second')).toMatchObject({ started: true });
      expect(scheduler.startJobNow('third')).toEqual({ started: false, reason: 'busy' });
      hung.resolve?.();
      await Promise.resolve();
      await Promise.resolve();
      scheduler.stopAll();
    },
  );

  it.each([0, 5_000])(
    '拒绝值 toString 抛错仍收敛 failed 并释放槽位（timeout=%s）',
    async (timeout) => {
      vi.useFakeTimers();
      const rejection = {
        toString() {
          throw new Error('cannot stringify rejection');
        },
      };
      const handler = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(rejection)
        .mockResolvedValue(undefined);
      const scheduler = new CronScheduler(handler, 1, timeout);
      scheduler.addJob(cronJob({ enabled: false }));
      const completion = vi.fn();
      const failure = vi.fn();
      const run = scheduler.runJobNow('job-1').then(completion, failure);
      await vi.advanceTimersByTimeAsync(0);
      expect(failure).not.toHaveBeenCalled();
      expect(completion).toHaveBeenCalledOnce();
      await run;
      expect(scheduler.getExecutionHistory('job-1').at(-1)).toMatchObject({
        status: 'failed',
        error: 'Cron job handler failed with a non-Error rejection',
      });
      expect(await scheduler.runJobNow('job-1')).toMatchObject({ started: true });
      scheduler.stopAll();
    },
  );

  it('jobTimeoutMs 非正数时禁用墙钟超时（挂起保持 running）', async () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });

    const hung: { resolve: (() => void) | null } = { resolve: null };
    const handler = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          hung.resolve = resolve;
        }),
    );

    const scheduler = new CronScheduler(handler, 3, 0);
    scheduler.addJob(cronJob({ id: 'no-timeout-job', schedule_at: Date.now() + 1_000 }));

    await vi.advanceTimersByTimeAsync(1_000);
    expect(handler).toHaveBeenCalledTimes(1);

    // Advance well beyond the default deadline; with jobTimeoutMs=0 the run
    // is never force-failed and stays 'running'.
    await vi.advanceTimersByTimeAsync(600_000 + 60_000);
    const history = scheduler.getExecutionHistory('no-timeout-job');
    expect(history.at(-1)?.status).toBe('running');

    hung.resolve?.();
    scheduler.removeJob('no-timeout-job');
  });
});

describe('formatCronDuration', () => {
  it.each([
    [5_000, '5 秒'],
    [596_000, '9 分 56 秒'],
    [600_000, '10 分钟'],
    [1_800_000, '30 分钟'],
    [5_400_000, '1 小时 30 分钟'],
    [3_600_000, '1 小时'],
    [0, '0 秒'],
    [-1, '0 秒'],
    [Number.NaN, '0 秒'],
  ])('%s ms → %s', (ms, expected) => {
    expect(formatCronDuration(ms)).toBe(expected);
  });
});

/**
 * 迟到结算的**持久化**行为。
 *
 * 上面那组用例用的调度器没有 `persistence`，所以 `recordExecution(late-settlement)`
 * 这条生产环境必走的路径在这里是零覆盖。这里用一个记录型假持久化补齐，重点锁住
 * 两件事：改判必须落到**同一个 executionId**、任务已被删除时**不得**落库。
 */
describe('CronScheduler 迟到结算的持久化', () => {
  interface RecordedWrite {
    readonly kind: 'upsertJob' | 'deleteJob' | 'recordExecution';
    readonly id?: string;
    readonly status?: string;
    readonly error?: string;
  }

  function fakePersistence(): { writes: RecordedWrite[]; persistence: CronSchedulerPersistence } {
    const writes: RecordedWrite[] = [];
    const persistence: CronSchedulerPersistence = {
      upsertJob: (job) => writes.push({ kind: 'upsertJob', id: job.id }),
      deleteJob: (id) => writes.push({ kind: 'deleteJob', id }),
      // 必须**快照当次的值**：`exec` 是同一个对象引用，后续改判会就地 mutate，
      // 记录引用等于把所有历史写入都读成最后一次的状态。
      recordExecution: (_job, exec) =>
        writes.push({
          kind: 'recordExecution',
          id: exec.id,
          status: exec.status,
          ...(exec.error === undefined ? {} : { error: exec.error }),
        }),
    };
    return { writes, persistence };
  }

  const executions = (writes: readonly RecordedWrite[]): RecordedWrite[] =>
    writes.filter((entry) => entry.kind === 'recordExecution');

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('超时后 handler 迟到成功：同一 executionId 改判 completed 且 error 清空', async () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    const { writes, persistence } = fakePersistence();
    const hung: { resolve: (() => void) | null } = { resolve: null };
    const scheduler = new CronScheduler(
      () =>
        new Promise<void>((resolve) => {
          hung.resolve = resolve;
        }),
      3,
      5_000,
      undefined,
      persistence,
    );
    scheduler.addJob(cronJob({ id: 'late-ok', enabled: false }));
    expect(scheduler.startJobNow('late-ok')).toMatchObject({ started: true });

    await vi.advanceTimersByTimeAsync(5_000);
    // 超时那一刻：记录是 failed，但 handler 仍在跑 —— `isJobInFlight` 必须为 true，
    // 否则 `GET /cron/jobs` 会报「空闲」，前端把「立即运行」重新变成可点。
    expect(scheduler.getExecutionHistory('late-ok').at(-1)?.status).toBe('failed');
    expect(scheduler.isJobInFlight('late-ok')).toBe(true);
    const timeoutWrite = executions(writes).at(-1);
    expect(timeoutWrite?.status).toBe('failed');

    hung.resolve?.();
    await vi.advanceTimersByTimeAsync(0);

    const lateWrite = executions(writes).at(-1);
    expect(lateWrite?.status).toBe('completed');
    expect(lateWrite?.error).toBeUndefined();
    // **同一个** executionId：改判是 upsert 同一条，不是新开一条。
    expect(lateWrite?.id).toBe(timeoutWrite?.id);
    expect(scheduler.isJobInFlight('late-ok')).toBe(false);
    expect(scheduler.getExecutionHistory('late-ok').at(-1)?.status).toBe('completed');
    scheduler.stopAll();
  });

  it('任务在超时后被删除（delete_after_run）时，迟到结算不得写出孤儿执行行', async () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    const { writes, persistence } = fakePersistence();
    const hung: { resolve: (() => void) | null } = { resolve: null };
    const scheduler = new CronScheduler(
      () =>
        new Promise<void>((resolve) => {
          hung.resolve = resolve;
        }),
      3,
      5_000,
      undefined,
      persistence,
    );
    scheduler.addJob(
      cronJob({
        id: 'at-once',
        schedule_kind: 'at',
        schedule_at: Date.now() + 1_000,
        delete_after_run: true,
      }),
    );

    await vi.advanceTimersByTimeAsync(1_000); // 到点触发
    await vi.advanceTimersByTimeAsync(5_000); // 超时 → failed → finally 删除任务
    expect(scheduler.getJob('at-once')).toBeUndefined();
    expect(writes.some((entry) => entry.kind === 'deleteJob')).toBe(true);

    const beforeLate = executions(writes).length;
    hung.resolve?.();
    await vi.advanceTimersByTimeAsync(0);

    // `deleteCronJob` 已把执行历史一并清掉；`cron_job_executions` 只有 user_id 外键，
    // 此时 upsert 会成功写出一条查不到、也不会被裁剪的孤儿行 —— 必须一条都不写。
    expect(executions(writes).length).toBe(beforeLate);
    scheduler.stopAll();
  });
});
