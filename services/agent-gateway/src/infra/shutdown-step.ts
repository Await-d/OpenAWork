/**
 * 关闭阶段的有界等待。
 *
 * 网关的 `onClose` 会依次拆掉十来个子系统（调度器、消息渠道、LSP、MCP 连接池、遥测、
 * Effect 运行时）。其中任何一个只要 `await` 永不 resolve，整个退出就会挂到 systemd 的
 * `TimeoutStopSec`（默认 60s）才被 SIGKILL —— 现场表现是「每次停服都要等一分钟，停服
 * 期间执行更新的脚本被一起杀掉」。journal 里就是这个形态：
 * `Main process exited, code=killed, status=9/KILL` + `Failed with result 'timeout'`。
 *
 * 因此每一步都必须有界：超时只记 warn 并继续下一步，绝不让一个子系统阻断退出。
 * 丢掉的是「优雅」（例如没来得及发最后的协议关闭帧），不是数据 —— 落库由 `closeDb()`
 * 之前的 abort + 回合收尾保证，且 `markGatewayShuttingDown()` 已让被中止的回合不落库。
 */

/**
 * 单个关闭步骤的默认上限。
 *
 * 取值理由：正常关闭的每一步都是「关连接 / 停定时器 / flush」，实测都在几十毫秒内完成；
 * 3s 足以覆盖慢磁盘上的 WAL checkpoint 与远端 MCP 的连接拆除，又能在十来个步骤全挂住的
 * 极端情况下把总时长压在 30s 出头（仍小于 60s 的 TimeoutStopSec）。
 */
export const GATEWAY_SHUTDOWN_STEP_TIMEOUT_MS = 3_000;

/** 只依赖 `warn`，便于单测注入替身，也避免把 Fastify 类型拖进这个纯逻辑模块。 */
export interface ShutdownStepLogger {
  warn: (payload: Record<string, unknown>, message: string) => void;
}

export interface ShutdownStepOptions {
  logger?: ShutdownStepLogger;
  timeoutMs?: number;
}

export interface ShutdownStepResult {
  /** 步骤在期限内正常结束。 */
  ok: boolean;
  /** 仅当超过期限时为 true。 */
  timedOut: boolean;
  /** 实际耗时（毫秒），用于关闭日志与回归断言。 */
  elapsedMs: number;
}

type StepOutcome = { kind: 'resolved' } | { kind: 'rejected'; error: unknown };

/**
 * 在期限内等待 `run()`，超时或抛错都只记一条 warn，绝不向上抛。
 *
 * 两个实现细节不能改：
 * 1. 任务侧先转成**永不 reject** 的 `StepOutcome`。否则超时后落败的那个 Promise 没人
 *    消费它的 rejection，会变成 unhandledRejection —— 关闭过程中触发进程级 handler 反而
 *    可能让退出码变脏。
 * 2. 定时器必须 `unref()`。否则按时完成（绝大部分情况）时那个 3s 定时器仍挂在事件循环
 *    里，把已经关完的服务进程再拖住最多 3 秒。
 */
export async function runShutdownStep(
  label: string,
  // 返回值类型统一收成 `unknown`：`Promise<unknown>` 是它的子集，同步与异步步骤都能直接传。
  run: () => unknown,
  options: ShutdownStepOptions = {},
): Promise<ShutdownStepResult> {
  const timeoutMs = options.timeoutMs ?? GATEWAY_SHUTDOWN_STEP_TIMEOUT_MS;
  const startedAt = performance.now();

  const task: Promise<StepOutcome> = Promise.resolve()
    .then(run)
    .then(
      (): StepOutcome => ({ kind: 'resolved' }),
      (error: unknown): StepOutcome => ({ kind: 'rejected', error }),
    );

  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<StepOutcome>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      // 载荷不重要：胜出的是 deadline 就说明任务还没跑完，统一按超时处理。
      resolve({ kind: 'resolved' });
    }, timeoutMs);
    timer.unref();
  });

  const outcome = await Promise.race([task, deadline]);
  if (timer !== undefined) clearTimeout(timer);

  const elapsedMs = Math.round(performance.now() - startedAt);
  if (timedOut) {
    options.logger?.warn(
      { label, timeoutMs, elapsedMs },
      'gateway shutdown: 关闭步骤超时，继续关闭',
    );
    return { ok: false, timedOut: true, elapsedMs };
  }
  if (outcome.kind === 'rejected') {
    options.logger?.warn(
      { err: outcome.error, label, elapsedMs },
      'gateway shutdown: 关闭步骤抛错，继续关闭',
    );
    return { ok: false, timedOut: false, elapsedMs };
  }
  return { ok: true, timedOut: false, elapsedMs };
}
