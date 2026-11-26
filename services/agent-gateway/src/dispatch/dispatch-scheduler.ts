import { logGatewayWarn } from '../infra/gateway-logger.js';
import { DispatchModelUnavailable, generateDispatchResult } from './dispatch-generation.js';
import { notifyDispatchSettled } from './dispatch-notification.js';
import {
  claimDispatchJob,
  recoverDispatchJobs,
  settleDispatchAttempt,
  type DispatchJob,
  type DispatchOutcome,
} from './dispatch-queue.js';

/**
 * 派工默认开启；需要停用时显式设 `OPENAWORK_ENABLE_DISPATCH=0`（也接受 `false` / `off`）。
 *
 * 早期版本是「默认关闭、设 `=1` 才开」，但那会让功能在页面上表现为
 * 一个只有「当前网关未启用派工」的空页——创建入口整个被隐藏，用户既用不了
 * 也不知道该改什么。开关仍然保留（运维需要能停），但默认值改为开启。
 */
export function isDispatchEnabled(): boolean {
  const raw = process.env['OPENAWORK_ENABLE_DISPATCH'];
  if (raw === undefined || raw.trim() === '') return true;
  return !['0', 'false', 'off'].includes(raw.trim().toLowerCase());
}

export class DispatchScheduler {
  private readonly running = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >();
  private readonly settlements = new Map<
    string,
    { job: DispatchJob; outcome: DispatchOutcome; warned: boolean }
  >();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopping = false;

  constructor(
    private readonly generate = generateDispatchResult,
    private readonly enabled = isDispatchEnabled,
  ) {}

  start(): void {
    if (this.timer || this.stopping) return;
    recoverDispatchJobs();
    this.timer = setInterval(() => this.wake(), 2_000);
    this.timer.unref();
    this.wake();
  }

  async stop(): Promise<void> {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
    this.stopping = true;
    try {
      const flights = [...this.running.values()];
      for (const { controller } of flights) controller.abort();
      await Promise.all(flights.map(({ done }) => done));
      this.flushSettlements();
      recoverDispatchJobs();
    } finally {
      this.settlements.clear();
      this.stopping = false;
    }
  }

  cancel(attemptId: string): void {
    this.running.get(attemptId)?.controller.abort();
  }

  wake(): void {
    if (!this.timer) return;
    this.flushSettlements();
    if (!this.enabled()) return;
    try {
      for (let job = claimDispatchJob(); job; job = claimDispatchJob()) {
        const controller = new AbortController();
        const done = this.run(job, controller.signal).finally(() => {
          this.running.delete(job.id);
          this.wake();
        });
        this.running.set(job.id, { controller, done });
      }
    } catch {
      logGatewayWarn('[dispatch] 派工队列认领失败，稍后重试。');
    }
  }

  private flushSettlements(): void {
    for (const [id, settlement] of this.settlements) {
      try {
        // 结算返回「批次是否刚进入终态」：一次 5 项派工会结算 5 次，
        // 只在最后一次翻转边沿播报，避免逐项刷屏。见 dispatch-queue.ts。
        const settled = settleDispatchAttempt(settlement.job, settlement.outcome);
        this.settlements.delete(id);
        if (settled) notifyDispatchSettled(settlement.job.owner, settlement.job.dispatchId);
      } catch {
        if (!settlement.warned) {
          settlement.warned = true;
          logGatewayWarn(`[dispatch] 无法写入结算状态，稍后补写 attempt=${id}`);
        }
      }
    }
  }

  private async run(job: DispatchJob, signal: AbortSignal): Promise<void> {
    const outcome: DispatchOutcome = await Promise.resolve()
      .then(() => this.generate(job, signal))
      .then(
        (result) => ({ result }),
        (error: unknown) => ({
          error:
            error instanceof DispatchModelUnavailable
              ? ('model-unavailable' as const)
              : ('generation-failed' as const),
        }),
      );
    // On shutdown the recovery pass decides which interrupted runs had a user stop request.
    if (!this.stopping) this.settlements.set(job.id, { job, outcome, warned: false });
  }
}

export const dispatchScheduler = new DispatchScheduler();
