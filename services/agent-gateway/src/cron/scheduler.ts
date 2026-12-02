import { nextCronFireAfter } from './cron-expression.js';
import { publishCronJobsChanged } from './cron-events-bus.js';
import type {
  CronJobRecord,
  CronExecutionRecord,
  CronJobExecutionContext,
  CronJobHandler,
} from './types.js';

type TimerHandle = ReturnType<typeof setTimeout>;

/**
 * Default wall-clock ceiling for a single cron handler invocation.
 * 超时只报告失败，不代表底层 handler 已取消；其并发与同任务隔离占位
 * 必须保留到 handler 真正结束，避免超时任务仍运行时再次派发。
 * Pass a non-positive value to disable.
 *
 * **演进说明（为什么从 10 分钟提到 30 分钟）**：定时任务的 handler 不是普通
 * 函数调用，而是一整轮 agent 会话。实测本机三个启用中的任务里，两个必然撞到
 * 旧上限：`Team 页面持续优化` 四次执行全部停在 600025–600122ms，`开发日志自治
 * 修复与部署` 两次同理 —— 而它们的产出（完整简报）都已落进执行会话。也就是说
 * 10 分钟不是「任务挂了」的信号，而是「这个任务的正常工作量」被截断。
 *
 * 这类任务要做的事（读几千条日志 → 分类 → 改代码 → 跑门禁）在 30 分钟量级是
 * 合理的；真正的卡死由 handler 内部的模型超时 / 工具超时兜底，不需要调度器用
 * 一个偏紧的墙钟去猜。需要更严或更松时用 `OPENAWORK_CRON_JOB_TIMEOUT_MS` 覆盖。
 */
export const DEFAULT_CRON_JOB_TIMEOUT_MS = 1_800_000;

/**
 * Cap on the in-memory cron execution-history ring. `fireJob` pushes one
 * `CronExecutionRecord` per fire and previously never trimmed, so a
 * frequently-firing job (`every` minute, or sub-minute in tests) grew this
 * array without bound for the scheduler's lifetime. History is read-only
 * diagnostics (the `/cron/jobs/:id/history` route), so keeping the most
 * recent N records is sufficient; older rows are dropped FIFO. The newest
 * record (the one just pushed, possibly still `running`) is never trimmed as
 * long as the cap exceeds `maxConcurrent`. Pass a non-positive value to
 * disable trimming.
 */
export const DEFAULT_CRON_EXECUTION_HISTORY_MAX = 1_000;

/**
 * 单次定时器的延迟上限（2^31-1 毫秒 ≈ 24.8 天）。
 *
 * `setTimeout` 的 delay 是 32 位有符号整数：超过该值会被 Node / Bun **钳成 1ms
 * 并立即触发**（实测 3_000_000_000ms 的定时器 1ms 内就跑了，还会打印
 * `TimeoutOverflowWarning`）。因此长周期任务不能把真实剩余时间直接交给
 * `setTimeout`，必须分段等待；超过该值的 `every` 直接要求改用 cron。
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * 同一个任务「触发被跳过」的记录最小间隔。
 *
 * 跳过本身可能每隔几秒发生一次（`every` 1 分钟 + 执行 10 分钟），逐次落库会把
 * 执行历史（每任务保留 200 条）冲成清一色的 skipped。按任务每分钟最多一条，
 * 既能证明「它确实在到点触发，只是被挡住了」，又不会挤掉真正的执行记录。
 */
export const SKIP_RECORD_MIN_INTERVAL_MS = 60_000;

/**
 * 把毫秒数渲染成执行历史里人读得懂的时长（`90 分钟` / `1 小时 30 分钟`）。
 *
 * 执行历史的读者是用户，不是机器：`timed out after 600000ms` 这种原始毫秒
 * 让人只能心算，而且完全看不出「这个上限到底有多紧」。秒级以下也给出具体值
 * （测试用 5s / 0.1s 这类小值），不要四舍五入成「0 秒」。
 */
export function formatCronDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 秒';
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
  if (minutes > 0) return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
  if (totalSeconds > 0) return `${totalSeconds} 秒`;
  return `${Math.round(ms)} 毫秒`;
}

/**
 * 墙钟上限被击穿。
 *
 * 文案必须同时承载三件事，缺一条就会让用户误判：
 *   1. **哪个任务** —— 历史里只有 uuid 时，同名任务根本分不清（此前 8 条记录
 *      全是 `Cron job "<uuid>" timed out after 600000ms`，一个字的差异都没有）；
 *   2. **上限有多长** —— `600000ms` 需要心算，`30 分钟` 一眼就懂；
 *   3. **它还在跑** —— 这句话是本次修复的核心：超时只是「不再等」，不是
 *      「已经失败也不管了」。漏掉它，用户会以为任务被杀了，从而手动再点一次
 *      「立即运行」（而那一刻旧执行其实还在跑，新的一次会被 in-flight 挡回）。
 */
export class CronJobTimeoutError extends Error {
  public readonly timeoutMs: number;
  public readonly jobName: string;

  constructor(jobId: string, timeoutMs: number, jobName?: string) {
    const label = jobName ? `Cron job "${jobId}" (${jobName})` : `Cron job "${jobId}"`;
    super(
      `${label} timed out after ${timeoutMs}ms：超过墙钟上限 ${formatCronDuration(timeoutMs)} ` +
        '仍未结束。任务仍在后台继续运行，结束时会按实际结果更新本条记录。',
    );
    this.name = 'CronJobTimeoutError';
    this.timeoutMs = timeoutMs;
    this.jobName = jobName ?? '';
  }
}

function cronHandlerErrorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : 'Cron job handler failed with a non-Error rejection';
}

interface ActiveJob {
  record: CronJobRecord;
  handle: TimerHandle;
  kind: 'timeout' | 'interval';
}

/** 手动触发没跑起来的原因。 */
export type CronFireSkipReason = 'missing' | 'disabled' | 'in-flight' | 'busy';

/**
 * 一次触发是否**真的开始执行**。
 *
 * 定时器到点的跳过是静默的（下一次 tick 自然重试），但手动「立即运行」必须把
 * 跳过原因如实回给调用方——否则界面只能给出「已触发」的假成功。
 */
export type CronFireStartResult =
  | { readonly started: true; readonly executionId: string }
  | { readonly started: false; readonly reason: CronFireSkipReason };

/**
 * 调度器持久化钩子（可选）。由 `cron-store` 提供实现；缺省时不落库，
 * 既有单测（超时 / 重入 / 历史裁剪）保持无 DB 依赖。
 */
export interface CronSchedulerPersistence {
  upsertJob(job: CronJobRecord): void;
  deleteJob(id: string): void;
  recordExecution(job: CronJobRecord, exec: CronExecutionRecord): void;
}

/**
 * 计算距离该 cron 表达式下一次触发的毫秒数。
 *
 * 历史实现只校验段数、恒定返回「到下一分钟」，并 `void tz` 丢弃时区——所有
 * `cron` 任务都会变成每分钟触发一次。现在按真实表达式 + 时区计算；表达式
 * 合法但 8 年内无解（如 `0 0 30 2 *`）时抛错，由 `scheduleJob` 记录并放弃建臂，
 * 不再退化成每分钟空转。
 */
function parseCronExpression(expr: string, tz: string): number {
  const next = nextCronFireAfter(expr, tz, Date.now());
  if (next === null) {
    throw new Error(`Cron expression "${expr}" has no fire time within the search horizon`);
  }
  return Math.max(next - Date.now(), 0);
}

export class CronScheduler {
  private jobs = new Map<string, CronJobRecord>();
  private activeJobs = new Map<string, ActiveJob>();
  private executions: CronExecutionRecord[] = [];
  private maxConcurrent: number;
  private runningCount = 0;
  /**
   * Per-job reentrancy guard. The global `runningCount` cap stops the
   * scheduler as a whole from over-subscribing, but it does NOT stop a
   * single `every`/`cron` job whose handler outruns its period from
   * stacking copies of *itself*: each tick that fires while the prior
   * run is still pending consumes another concurrency slot for the same
   * job, double-firing non-idempotent work and starving every other
   * job. Tracking in-flight job ids lets us drop the overlapping fire.
   */
  private inFlightJobs = new Set<string>();
  /**
   * Per-job "arm token". The `cron` branch reschedules itself from inside the
   * previous fire's `.then`, so a bare `clearTimeout` in `cancelJob` cannot
   * stop it: the already-scheduled continuation re-arms the timer after an
   * `updateJob` / `removeJob` / `disable` and the change appears to be
   * ignored (deleted jobs come back, edited expressions keep firing).
   * Bumping the token makes those stale continuations no-op.
   */
  private armTokens = new Map<string, number>();
  private armTokenSeq = 0;
  /** 每个任务上一次「跳过记录」的时刻（见 `SKIP_RECORD_MIN_INTERVAL_MS`）。 */
  private skipRecordedAt = new Map<string, number>();
  private handler: CronJobHandler;
  private jobTimeoutMs: number;
  private executionHistoryMax: number;
  private persistence: CronSchedulerPersistence | undefined;
  /** 调度建臂失败（表达式非法 / 无解）的观测出口；缺省静默丢弃。 */
  private scheduleErrorListener: ((jobId: string, message: string) => void) | undefined;
  /** 持久化失败（见 `persistSafely`）的观测出口；缺省静默丢弃。 */
  private persistenceErrorListener: ((label: string, error: unknown) => void) | undefined;

  constructor(
    handler: CronJobHandler,
    maxConcurrent = 3,
    jobTimeoutMs = DEFAULT_CRON_JOB_TIMEOUT_MS,
    executionHistoryMax = DEFAULT_CRON_EXECUTION_HISTORY_MAX,
    persistence?: CronSchedulerPersistence,
  ) {
    this.handler = handler;
    this.maxConcurrent = maxConcurrent;
    this.jobTimeoutMs = jobTimeoutMs;
    this.executionHistoryMax = executionHistoryMax;
    this.persistence = persistence;
  }

  /**
   * 用户操作路径（新增 / 修改 / 删除）统一约定：**先落库，成功后再改内存**。
   *
   * 反过来（先改内存再落库）在 DB 抛错时会留下永久不一致：
   *   - `removeJob` 先 `jobs.delete` 再 `deleteJob`：DB 失败 → 内存已删、库还在 →
   *     重启后任务**复活**（正是用户报的「删不掉」的变种）；
   *   - `addJob` 先 `jobs.set` 再 `upsertJob`：DB 失败 → 界面以为建好了，重启即消失。
   *
   * 与 `fireJob` 里「持久化失败一律吞掉」是**刻意的不对称**：那边的首要目标是不让
   * DB 故障破坏调度状态机（丢一条执行历史可接受）；这里的首要目标是让用户立刻
   * 知道操作没生效（失败冒泡成 HTTP 500 / 工具报错）。
   */
  addJob(job: CronJobRecord): void {
    this.persistence?.upsertJob(job);
    this.jobs.set(job.id, job);
    if (job.enabled) this.scheduleJob(job);
  }

  updateJob(id: string, patch: Partial<CronJobRecord>): void {
    const existing = this.jobs.get(id);
    if (!existing) return;
    const updated = { ...existing, ...patch, id, updated_at: Date.now() };
    this.persistence?.upsertJob(updated);
    this.jobs.set(id, updated);

    // 只改名字 / prompt / 模型不应该重装定时器：重装一次 `every` 会把间隔起点
    // 重置（用户看到「还有 3 分钟」突然变回满间隔），而已发射的一次性任务还会
    // 因为「时间已过」在重装时被记一条建臂失败——那是编辑标题带来的假故障。
    const schedulingChanged =
      patch.enabled !== undefined ||
      patch.schedule_kind !== undefined ||
      patch.schedule_at !== undefined ||
      patch.schedule_every !== undefined ||
      patch.schedule_expr !== undefined ||
      patch.schedule_tz !== undefined;
    if (!schedulingChanged) return;

    this.cancelJob(id);
    if (updated.enabled) this.scheduleJob(updated);
  }

  removeJob(id: string): void {
    // 先落库：失败时内存与定时器都不动，任务仍在正常调度，用户重试即可。
    this.persistence?.deleteJob(id);
    this.cancelJob(id);
    this.jobs.delete(id);
    this.skipRecordedAt.delete(id);
  }

  /**
   * 启动装载：把持久化的任务定义放回调度器。只对 enabled 任务建定时器。
   *
   * 一次性任务（`at`）在装载期做一次状态归并，见 `disableAtJob`；其余任务
   * **不**回写持久化（避免每次启动对全表做无意义 upsert）。
   */
  restoreJobs(jobs: readonly CronJobRecord[]): void {
    for (const job of jobs) {
      if (job.enabled && job.schedule_kind === 'at') {
        if (typeof job.schedule_at !== 'number') {
          this.disableAtJob(job, '一次性任务缺少 schedule_at，无法建臂，已自动停用。');
          continue;
        }
        if (job.schedule_at <= Date.now()) {
          // 已完成的一次性任务无法再触发：静默停用即可（它已经跑过，记 failed
          // 会让历史看起来像「这次失败了」）。真正被错过的那次才需要留一条
          // failed 说明——否则「停机错过」就退化成「静默消失」。
          //
          // 判定用 `fire_count` 而不是时间比较：手动「立即运行」会把
          // `last_fired_at` 写在计划时刻之前，按时间比较会把它误判成「错过」。
          this.disableAtJob(
            job,
            job.fire_count > 0
              ? null
              : '一次性任务在网关停机期间已过期，已自动停用（本次未执行）。',
          );
          continue;
        }
      }
      this.jobs.set(job.id, job);
      if (job.enabled) this.scheduleJob(job);
    }
  }

  /**
   * 停用一个「已经不可能再触发」的一次性任务；`failure` 非空时额外落一条 failed
   * 执行记录。
   *
   * 旧行为是 `scheduleJob` 对 `delay <= 0` 直接 return：任务保持 enabled、
   * `getNextFireAt` 为 null、执行历史空白——用户看到「已启用」却永远不会再有
   * 结果（网关停机期间错过的一次性任务就是这样静默消失的）。
   *
   * 刻意**不补跑**：一次性任务的语义是「在指定时刻执行」，过期补跑可能产生
   * 比不跑更糟的副作用（例如补发一份早已过时的日报）。
   */
  private disableAtJob(job: CronJobRecord, failure: string | null): void {
    // 刻意**不**发布 `cron.jobs.changed`：本方法只在 `restoreJobs`（网关启动装载）
    // 路径被调用，此时客户端尚未连接，首屏 REST 已能拿到 `enabled: false` 的真实
    // 状态；补发事件无人接收，纯属噪音。此处非「遗漏」。
    const disabled: CronJobRecord = { ...job, enabled: false, updated_at: Date.now() };
    this.jobs.set(job.id, disabled);
    this.persistSafely(() => this.persistence?.upsertJob(disabled), 'upsertJob(at-disabled)');
    if (failure === null) return;

    const now = Date.now();
    const exec: CronExecutionRecord = {
      id: crypto.randomUUID(),
      job_id: job.id,
      started_at: now,
      finished_at: now,
      status: 'failed',
      error: failure,
    };
    this.executions.push(exec);
    if (this.executionHistoryMax > 0 && this.executions.length > this.executionHistoryMax) {
      this.executions.splice(0, this.executions.length - this.executionHistoryMax);
    }
    this.persistSafely(
      () => this.persistence?.recordExecution(disabled, exec),
      'recordExecution(at-disabled)',
    );
  }

  /**
   * 上报建臂失败。listener 由外部注入（路由层写一条 failed 执行记录），它自身
   * 抛错绝不能扩散——否则一条坏任务能让 `restoreJobs` 整体失败、拖垮网关启动。
   */
  private reportScheduleError(jobId: string, message: string): void {
    try {
      this.scheduleErrorListener?.(jobId, message);
    } catch {
      // listener 自身故障：吞掉，建臂失败本身已由调用方 return 处理。
    }
    // 路由层 listener 会往执行历史写一条 `failed`（「调度建臂失败：…」），该记录
    // 在 `/history` 用户可见——不推事件时历史面板会停留在旧内容（旧轮询靠全量重拉
    // 自愈）。userId 取自调度器内存态；任务未知（如 removeJob 后残留的续臂）时无法
    // 定向投递，跳过即可。
    const job = this.jobs.get(jobId);
    if (job) {
      publishCronJobsChanged({ userId: job.user_id, reason: 'schedule_error', jobId });
    }
  }

  cancelJob(id: string): void {
    // 先作废「重排令牌」：cron 分支在 fire 结束后会自行续臂，只清当前 handle
    // 挡不住旧闭包把定时器重新装回来（任务改不掉 / 删了又复活）。
    this.armTokens.delete(id);
    const active = this.activeJobs.get(id);
    if (!active) return;
    if (active.kind === 'interval') clearInterval(active.handle);
    else clearTimeout(active.handle);
    this.activeJobs.delete(id);
  }

  /** 注册建臂失败观测回调（路由层用于把坏表达式写进执行历史）。 */
  setScheduleErrorListener(listener: (jobId: string, message: string) => void): void {
    this.scheduleErrorListener = listener;
  }

  private scheduleJob(job: CronJobRecord): void {
    const token = (this.armTokenSeq += 1);
    this.armTokens.set(job.id, token);
    switch (job.schedule_kind) {
      case 'at': {
        if (typeof job.schedule_at !== 'number') {
          // 静默 return 会让任务永远停在「已启用但不会触发」——记录一条建臂失败，
          // 用户至少能在执行历史里看到原因（重启装载的过期任务由 restoreJobs 处理，
          // 不会走到这里，故不会重复记录）。
          this.reportScheduleError(job.id, '一次性任务缺少 schedule_at，未建立触发臂。');
          return;
        }
        const delay = job.schedule_at - Date.now();
        if (delay <= 0) {
          this.reportScheduleError(job.id, '一次性任务的触发时间已过，未建立触发臂。');
          return;
        }
        // 分段等待：超过 32 位上限的 delay 会被运行时钳成 1ms（见 MAX_TIMER_DELAY_MS）。
        const arm = (): void => {
          if (this.armTokens.get(job.id) !== token) return;
          const remaining = job.schedule_at! - Date.now();
          if (remaining <= 0) {
            void this.fireJob(job.id);
            return;
          }
          const handle = setTimeout(arm, Math.min(remaining, MAX_TIMER_DELAY_MS));
          this.activeJobs.set(job.id, { record: job, handle, kind: 'timeout' });
        };
        arm();
        break;
      }
      case 'every': {
        // 非正数/非法间隔必须显式拦下：`setInterval(fn, -1)` 会被运行时钳成 1ms，
        // 直接变成高频空转（历史实现只判了 falsy，负数照样能建臂）。
        if (
          typeof job.schedule_every !== 'number' ||
          !Number.isFinite(job.schedule_every) ||
          job.schedule_every <= 0
        ) {
          this.reportScheduleError(job.id, '固定间隔任务缺少有效的 schedule_every，未建立触发臂。');
          return;
        }
        if (job.schedule_every > MAX_TIMER_DELAY_MS) {
          // `setInterval` 同样受 32 位上限约束：超长间隔会被钳成 1ms 空转。
          // 这类「每月 / 每年」语义请用 cron 表达式表达（如 `0 0 1 * *`）。
          this.reportScheduleError(
            job.id,
            '固定间隔任务的间隔超过单次定时器上限（约 24.8 天），请改用 cron 表达式。',
          );
          return;
        }
        const handle = setInterval(() => void this.fireJob(job.id), job.schedule_every);
        this.activeJobs.set(job.id, { record: job, handle, kind: 'interval' });
        break;
      }
      case 'cron': {
        if (!job.schedule_expr) return;
        const scheduleNext = () => {
          // 令牌已被 cancelJob 作废（改 / 删 / 停用）→ 不再续臂。
          if (this.armTokens.get(job.id) !== token) return;
          let delay: number;
          try {
            delay = parseCronExpression(job.schedule_expr!, job.schedule_tz);
          } catch (err) {
            // 表达式非法或搜索窗口内无解：记录后放弃建臂，不退化成每分钟空转。
            // listener 自身抛错不能扩散，否则 `restoreJobs` 会被一条坏任务拖垮。
            this.reportScheduleError(job.id, err instanceof Error ? err.message : String(err));
            return;
          }
          const handle = setTimeout(
            () => {
              // 超过 32 位上限的等待（如每年 / 闰日）先睡一段再重算，不能直接
              // 交给 setTimeout——它会被钳成 1ms 立刻触发，形成执行风暴。
              if (delay > MAX_TIMER_DELAY_MS) {
                scheduleNext();
                return;
              }
              // Always reschedule the next cron tick, whether the fire
              // resolved or (defensively) rejected — otherwise a single
              // unexpected rejection would permanently stop this cron job
              // and surface as an unhandled rejection.
              void this.fireJob(job.id).then(
                () => scheduleNext(),
                () => scheduleNext(),
              );
            },
            Math.min(delay, MAX_TIMER_DELAY_MS),
          );
          this.activeJobs.set(job.id, { record: job, handle, kind: 'timeout' });
        };
        scheduleNext();
        break;
      }
    }
  }

  /**
   * Race the handler against a wall-clock deadline. On timeout the returned
   * promise rejects with `CronJobTimeoutError` so `fireJob` records the
   * failure. Concurrency slots are released by the underlying handler's
   * settlement, not by this deadline. Its eventual rejection stays handled.
   */
  private runHandlerWithTimeout(job: CronJobRecord, handlerPromise: Promise<void>): Promise<void> {
    if (!Number.isFinite(this.jobTimeoutMs) || this.jobTimeoutMs <= 0) {
      return handlerPromise;
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new CronJobTimeoutError(job.id, this.jobTimeoutMs, job.name));
      }, this.jobTimeoutMs);
      timer.unref?.();
      handlerPromise.then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        (err: unknown) => {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(cronHandlerErrorMessage(err)));
        },
      );
    });
  }

  /**
   * Fire a job by id, always reading the **latest** stored record.
   *
   * Timers are armed with a captured record, but that snapshot goes stale the
   * moment the job is updated (`fire_count`, `last_fired_at`, prompt, …). The
   * old `fire_count: job.fire_count + 1` therefore always computed `0 + 1`
   * for `every` jobs (the `setInterval` closure never saw a newer record), so
   * the execution counter stayed pinned at 1 in both the API and the UI.
   * Resolving the record through the map at fire time keeps it monotonic, and
   * also skips jobs that were removed or disabled between arm and fire.
   */
  private async fireJob(jobId: string): Promise<void> {
    // 定时触发：被跳过时要落一条 skipped 记录（手动触发由调用方处理，不落）。
    const started = this.beginFire(jobId, { recordSkip: true });
    if (started.started) await started.completion;
  }

  /**
   * 守卫判定 + 建执行记录 + 起跑（同步返回是否真的开始）。
   *
   * 拆出来的原因：手动「立即运行」要立刻返回 202/409，不能等 handler 跑完；
   * 而定时器分支需要等本次执行结束再续臂（见 `fireJob`），否则 `cron` 的
   * 下一次触发会按「开始时间」而不是「结束时间」计算。
   */
  private beginFire(
    jobId: string,
    options: { readonly ignoreEnabled?: boolean; readonly recordSkip?: boolean } = {},
  ):
    | { readonly started: false; readonly reason: CronFireSkipReason }
    | { readonly started: true; readonly executionId: string; readonly completion: Promise<void> } {
    const job = this.jobs.get(jobId);
    if (!job) return { started: false, reason: 'missing' };
    if (!job.enabled && options.ignoreEnabled !== true) {
      return { started: false, reason: 'disabled' };
    }
    // Drop the overlapping fire if the previous run of THIS job is still
    // in flight — the next tick re-fires naturally once it settles.
    if (this.inFlightJobs.has(jobId)) {
      // 定时触发（`recordSkip`）必须留下痕迹：否则界面只能看到「一直没跑」，
      // 分不清是没到点、被跳过还是失败。手动触发由调用方拿到 reason，不记录。
      if (options.recordSkip === true) this.recordSkippedFire(job, 'in-flight');
      return { started: false, reason: 'in-flight' };
    }
    if (this.runningCount >= this.maxConcurrent) {
      if (options.recordSkip === true) this.recordSkippedFire(job, 'busy');
      return { started: false, reason: 'busy' };
    }

    this.inFlightJobs.add(jobId);
    this.runningCount++;
    const execId = crypto.randomUUID();
    const exec: CronExecutionRecord = {
      id: execId,
      job_id: jobId,
      started_at: Date.now(),
      finished_at: null,
      status: 'running',
    };
    this.executions.push(exec);
    // Bound the history ring: drop oldest records once over the cap. The
    // record just pushed is the newest, so a cap > maxConcurrent guarantees a
    // still-`running` execution is never trimmed before its finally mutates it.
    if (this.executionHistoryMax > 0 && this.executions.length > this.executionHistoryMax) {
      this.executions.splice(0, this.executions.length - this.executionHistoryMax);
    }
    // 持久化一律「尽力而为」（见 `persistSafely`）。**这两行在 try 之前**：
    // 若让它们抛错，`inFlightJobs` / `runningCount` 就再也不会被释放——
    // 该任务此后永久不再触发（`inFlightJobs.has(jobId)` 恒真），并且每泄漏一次
    // 就永久占用一个并发位，累计到 `maxConcurrent` 后**整个调度器停摆**。
    this.persistSafely(
      () => this.persistence?.recordExecution(job, exec),
      'recordExecution(start)',
    );

    const updated = { ...job, last_fired_at: Date.now(), fire_count: job.fire_count + 1 };
    this.jobs.set(jobId, updated);
    this.persistSafely(() => this.persistence?.upsertJob(updated), 'upsertJob(fire)');

    // 发布 `run_started`：执行记录与任务态（last_fired_at / fire_count）均已登记
    // （持久化是 best-effort，见 `persistSafely`；内存态即运行期权威）。放在
    // `executeJob` 之前，保证订阅者先看到「已开始」再看到「已结束」。
    publishCronJobsChanged({ userId: job.user_id, reason: 'run_started', jobId });

    return { started: true, executionId: execId, completion: this.executeJob(exec, updated) };
  }

  /**
   * 记录一次「到点但没跑成」的触发（按任务每分钟最多一条，见
   * `SKIP_RECORD_MIN_INTERVAL_MS`）。
   *
   * 不写 `last_fired_at` / `fire_count`：它确实没有执行，计数不该被跳过污染。
   */
  private recordSkippedFire(job: CronJobRecord, reason: 'in-flight' | 'busy'): void {
    const now = Date.now();
    const last = this.skipRecordedAt.get(job.id) ?? 0;
    if (now - last < SKIP_RECORD_MIN_INTERVAL_MS) return;
    this.skipRecordedAt.set(job.id, now);

    const exec: CronExecutionRecord = {
      id: crypto.randomUUID(),
      job_id: job.id,
      started_at: now,
      finished_at: now,
      status: 'skipped',
      error:
        reason === 'in-flight'
          ? '上一次执行尚未结束，本次触发已跳过。'
          : '网关并发上限已满，本次触发已跳过。',
    };
    this.executions.push(exec);
    if (this.executionHistoryMax > 0 && this.executions.length > this.executionHistoryMax) {
      this.executions.splice(0, this.executions.length - this.executionHistoryMax);
    }
    this.persistSafely(
      () => this.persistence?.recordExecution(job, exec),
      'recordExecution(skipped)',
    );

    // 发布 `run_skipped`：这条 `skipped` 执行记录会出现在 `/history` 里（用户可见），
    // 不推事件的话历史面板会一直停在旧内容——旧轮询实现靠每 15s 全量重拉自愈，
    // 改成 SSE 后必须显式通知。放在持久化之后，与其余发布点同一约束。
    publishCronJobsChanged({ userId: job.user_id, reason: 'run_skipped', jobId: job.id });
  }

  /**
   * 执行一次已登记的执行记录。**不会 reject**：handler 的异常被收敛为
   * `exec.status = 'failed'`，因此调用方可以安全地 `void` 它。
   */
  private async executeJob(exec: CronExecutionRecord, job: CronJobRecord): Promise<void> {
    const jobId = job.id;
    // 让 handler 在真正开跑前把执行会话 id 报回来，写进执行历史。
    // `exec.session_id` 此前永远为空，导致「执行成功但产出找不到」。
    const handlerContext: CronJobExecutionContext = {
      reportSession: (sessionId: string) => {
        exec.session_id = sessionId;
      },
    };

    const releaseSlot = () => {
      this.runningCount--;
      this.inFlightJobs.delete(jobId);
    };
    // 两个 promise 提到 try 之外：超时分支之后要拿 `trackedHandler` 挂「迟到结算」
    // 监听（见 `watchLateSettlement`），否则拿不到它。
    const handlerPromise = new Promise<void>((resolve) => {
      resolve(this.handler(job, handlerContext));
    });
    const trackedHandler = handlerPromise.then(
      () => releaseSlot(),
      (error: unknown) => {
        releaseSlot();
        throw error;
      },
    );

    try {
      await this.runHandlerWithTimeout(job, trackedHandler);
      exec.status = 'completed';
    } catch (err) {
      exec.status = 'failed';
      exec.error = cronHandlerErrorMessage(err);
      if (err instanceof CronJobTimeoutError) {
        // 墙钟超时只是「不再等」，不是「任务已经没了」——`trackedHandler` 仍在跑
        // （这正是 `releaseSlot` 也挂在它上面的原因）。在它真正结算时把执行记录
        // 改判成实际结果；否则历史会永久留着一条假的 failed。实测代价：
        // `Team 页面持续优化` 四次执行全部停在 600025–600122ms 被记 failed，而
        // 每次的完整简报都已写进执行会话——用户看到的是「连续四天失败」。
        //
        // **注册点必须在 `catch` 内，不能挪到 `finally` 之后**：`finally` 里的
        // `publishCronJobsChanged` 一旦抛错，控制流会直接跳出 `executeJob`，放在
        // 它后面的注册永不执行——纠正被静默跳过，假的 failed 就成了永久结论。
        // `catch` 与 `finally` 是同步连续的，注册的 `.then` 仍排在 `finally`
        // 之后，语义完全等价。
        //
        // 刻意**不 await**：`executeJob` 必须如期返回，否则一个卡死任务的 handler
        // 会把 `cron` 分支的续臂（`fireJob().then(scheduleNext)`）永久挂住。
        this.watchLateSettlement(exec, job, trackedHandler, err);
      }
    } finally {
      exec.finished_at = Date.now();
      // 执行记录以「最新任务态」的 user_id 落库（任务可能已被改归属）。
      const latest = this.jobs.get(jobId) ?? job;
      this.persistSafely(
        () => this.persistence?.recordExecution(latest, exec),
        'recordExecution(end)',
      );

      // 发布 `run_finished`：终态（completed / failed）已写入执行记录。放在 `finally`
      // 的收尾持久化之后，是本次执行的**真实 settle 点**（`runHandlerWithTimeout`
      // 只是墙钟超时包装，其 reject 也最终汇聚到这里统一收尾）。
      publishCronJobsChanged({ userId: latest.user_id, reason: 'run_finished', jobId });

      if (job.delete_after_run && job.schedule_kind === 'at') {
        // 同理：删除失败只记日志，不能把 finally 抛出去（否则 fireJob 变成
        // rejected promise，而调用方是 `void this.fireJob(...)` → unhandled rejection）。
        //
        // 发布 `deleted` 必须**与删除同处一个 safe 块**：`scheduler.removeJob()` 内部
        // 不 publish（它只是持久化 + 清内存），而上一条 `run_finished` 在删除**之前**
        // 已发出——客户端被它触发重拉时任务还在，之后若不再发事件，一次性任务会永久
        // 滞留在列表里。放进同一个回调即「仅当删除未抛错才发」。`delete_after_run`
        // 不会与 router 的显式 DELETE 并发（router 只处理显式删除），故不会重复发。
        this.persistSafely(() => {
          this.removeJob(jobId);
          publishCronJobsChanged({ userId: latest.user_id, reason: 'deleted', jobId });
        }, 'removeJob(delete_after_run)');
      }
    }
  }

  /**
   * 超时之后继续盯着 handler 的真实结算，按实际结果改判执行记录。
   *
   * 三条约束：
   *   1. **不改并发占位**——`trackedHandler` 自己的 `.then` 已经在管 `releaseSlot`；
   *      这里只改记录，重复释放会让 `runningCount` 变负、并发上限随即失效。
   *   2. **成功时必须清掉 `error`**——前端执行历史无条件渲染 `entry.error`
   *      （`schedules-shared-ui.tsx`），留着超时文案会让一条「已完成」记录下面
   *      挂一段红字。失败时则换成「超时 + 真实错误」，比纯超时文案更有信息量。
   *   3. **必须重新 publish `run_finished`**——客户端靠这个事件重拉历史；不发的话
   *      界面会停在超时那一刻的 failed，直到用户手动刷新。
   *
   * 记录已被历史环形数组裁掉时也照常 upsert：数据真实性优先于「内存里有没有
   * 这一条」，落库后下次查询即可看到。
   */
  private watchLateSettlement(
    exec: CronExecutionRecord,
    job: CronJobRecord,
    trackedHandler: Promise<void>,
    timeoutError: CronJobTimeoutError,
  ): void {
    const apply = (status: 'completed' | 'failed', failure: string | undefined): void => {
      exec.status = status;
      exec.finished_at = Date.now();
      if (failure === undefined) {
        delete exec.error;
      } else {
        exec.error = failure;
      }
      // 任务已在超时之后被删除（`delete_after_run` 的 `finally` 分支，或用户在
      // 超时窗口里手动 DELETE）：`deleteCronJob` 已把它的执行历史一并清掉，此时
      // 再 upsert 只会写出一条**查不到、也不会被裁剪**的孤儿行——
      // `cron_job_executions` 只有 `user_id` 外键，没有 `job_id` 外键。
      // 内存对象照常改判（它就是本次执行的真相），但不落库、不广播。
      const latest = this.jobs.get(job.id);
      if (!latest) return;

      this.persistSafely(
        () => this.persistence?.recordExecution(latest, exec),
        'recordExecution(late-settlement)',
      );
      publishCronJobsChanged({ userId: latest.user_id, reason: 'run_finished', jobId: job.id });
    };

    // 尾部 `.catch` 是防御性的：`apply` 会调 `publishCronJobsChanged`（它已逐订阅者
    // 隔离，但 catch 里仍会走 `logGatewayWarn`）。这里把 promise `void` 掉，若它
    // 真的抛出就是一个进程级 unhandled rejection，兜一层成本为零。
    void trackedHandler
      .then(
        () => apply('completed', undefined),
        (error: unknown) =>
          apply(
            'failed',
            `本次执行超过墙钟上限 ${formatCronDuration(timeoutError.timeoutMs)} 后才结束，` +
              `且最终仍然失败：${cronHandlerErrorMessage(error)}`,
          ),
      )
      .catch(() => undefined);
  }

  /**
   * 执行一次持久化动作，失败只记日志。
   *
   * `CronSchedulerPersistence` 是可选钩子（`cron-store` 用 SQLite 实现）。SQLite
   * 会因锁等待超时、磁盘满、表结构漂移等原因抛错，而调度状态机（`inFlightJobs` /
   * `runningCount` / 定时器）**绝不能被持久化失败带崩**：那会让任务永久静默停摆，
   * 比丢一条执行历史严重得多。执行历史本身可丢（它是诊断数据）。
   */
  private persistSafely(action: () => void, label: string): void {
    try {
      action();
    } catch (error) {
      // listener 同样是外部注入，可能写日志/落库；它抛错也不能扩散。
      try {
        this.persistenceErrorListener?.(label, error);
      } catch {
        // 观测链路故障：吞掉，调度状态机不受影响。
      }
    }
  }

  /** 注册持久化失败观测回调（路由层用于接管日志）。 */
  setPersistenceErrorListener(listener: (label: string, error: unknown) => void): void {
    this.persistenceErrorListener = listener;
  }

  /**
   * 计算某任务的「下次触发时间」（epoch 毫秒）；`at` / 已过期 / 无法解析时返回 `null`。
   *
   * 只读派生，不影响调度臂；供 HTTP 列表与 `schedule_manage` 展示，
   * 让用户能在界面上看到任务究竟什么时候跑（此前该字段前端恒为空）。
   *
   * **绝不允许抛错**：调用方是列表映射（`GET /cron/jobs` 逐条 `toView`），
   * 单条任务抛错会让整个列表 500、管理页白屏。表达式校验是本轮才加上的，
   * 库里的存量行（以及任何绕过 schema 的写入）都可能是坏表达式，因此这里
   * 把「算不出下次触发」一律降级为 `null`。
   */
  getNextFireAt(id: string): number | null {
    const job = this.jobs.get(id);
    if (!job || !job.enabled) return null;
    if (job.schedule_kind === 'at') {
      return typeof job.schedule_at === 'number' && job.schedule_at > Date.now()
        ? job.schedule_at
        : null;
    }
    if (job.schedule_kind === 'every') {
      if (typeof job.schedule_every !== 'number' || job.schedule_every <= 0) return null;
      const base = job.last_fired_at ?? job.created_at;
      let next = base + job.schedule_every;
      const now = Date.now();
      if (next <= now) {
        const missed = Math.ceil((now - next) / job.schedule_every);
        next += missed * job.schedule_every;
      }
      return next;
    }
    if (!job.schedule_expr) return null;
    try {
      return nextCronFireAfter(job.schedule_expr, job.schedule_tz, Date.now());
    } catch {
      // 坏表达式 / 搜索窗口内无解：只影响「下次触发」这一展示字段。
      return null;
    }
  }

  /**
   * 手动触发一次（「立即运行」）：走与定时触发完全相同的路径与并发约束。
   *
   * 返回「是否真的开始」而不是恒真布尔：任务在途 / 并发已满时旧实现仍返回
   * true（它只看历史里有没有记录），调用方只能给出假成功。
   * 手动触发**忽略 `enabled`**：用户点「立即运行」是明确要现在跑一次。
   */
  async runJobNow(id: string): Promise<CronFireStartResult> {
    const result = this.beginFire(id, { ignoreEnabled: true });
    if (!result.started) return { started: false, reason: result.reason };
    await result.completion;
    return { started: true, executionId: result.executionId };
  }

  /** 同 `runJobNow`，但不等执行结束（HTTP / 工具需要立即返回）。 */
  startJobNow(id: string): CronFireStartResult {
    const result = this.beginFire(id, { ignoreEnabled: true });
    if (!result.started) return { started: false, reason: result.reason };
    void result.completion.catch(() => undefined);
    return { started: true, executionId: result.executionId };
  }

  stopAll(): void {
    for (const id of [...this.activeJobs.keys()]) this.cancelJob(id);
    this.armTokens.clear();
    // 停止定时器不取消在途 handler；占位由其实际结束释放，重装任务也不能绕过。
    this.skipRecordedAt.clear();
  }

  listJobs(): CronJobRecord[] {
    return [...this.jobs.values()];
  }

  getExecutionHistory(jobId?: string): CronExecutionRecord[] {
    if (jobId) return this.executions.filter((e) => e.job_id === jobId);
    return [...this.executions];
  }

  /**
   * 该任务当前是否**还有 handler 在跑**。
   *
   * 这是「运行中」的唯一真相，`toView` 的 `running` 字段必须用它——**不要**再扫
   * 执行历史里有没有 `status === 'running'` 的记录：
   *   1. 墙钟超时会把记录改成 `failed`，而 handler 仍在继续（见 `watchLateSettlement`），
   *      那一刻扫记录得到的结论是「空闲」——界面会把「立即运行」重新变成可点，
   *      用户点下去必然撞 `inFlightJobs` 拿到 409「上一次执行尚未结束」，前后矛盾；
   *      上限提到 30 分钟后，这个假空闲窗口对长任务来说是**常态**而非边缘。
   *   2. 执行历史 ring 是按条数裁剪的，记录被裁掉后同样会误判成「没在跑」。
   *
   * `inFlightJobs` 的写入只有 `beginFire`（加）与 `releaseSlot`（删），后者挂在
   * handler 真实 settle 上，因此它精确表达「这一轮是否还在占着」。
   */
  isJobInFlight(id: string): boolean {
    return this.inFlightJobs.has(id);
  }

  getJob(id: string): CronJobRecord | undefined {
    return this.jobs.get(id);
  }
}
