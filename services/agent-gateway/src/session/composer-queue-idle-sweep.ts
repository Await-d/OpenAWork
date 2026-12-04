/**
 * 待发队列的**空闲兜底扫描**（周期唤醒）。
 *
 * ## 为什么需要
 *
 * 队列消费有三条触发源，全部是「事件驱动」：
 * 1. 客户端 flush effect —— 只对**当前被打开的会话**生效（`queuedComposerScope` 绑会话，
 *    切走即不再跑）；
 * 2. 网关回合收尾的 drain（`scheduleComposerQueueAutoRun`）——只消费「读队列那一刻已经在
 *    库里」的条目；
 * 3. 交互消解（审批 / 回答）与队列写路由（如 PATCH delivery）的定向唤醒。
 *
 * 于是存在一个**没有任何触发源**的空档：客户端在流式末尾按 Enter 排队时，入队是
 * `POST /composer-queue`（一次网络往返），而收尾 drain 在 `finally` 里**同步**读队列。
 * 若这一遍落库晚于那条 drain（收尾瞬间网关正忙于写 `part_v2` / 压缩 / 清理，往返被拉长到
 * 几百毫秒很常见），条目就落进「收尾已过、下一轮未起」的空档：会话随后进入 idle，此后既
 * 没有回合收尾、也没有客户端 flush（用户已切到别的会话），队列就停在那里，直到用户**重新
 * 进入**该会话才被发出。
 *
 * 同一条空档也覆盖「起轮失败」：drain 起轮若撞上 409 / 429 / 一次瞬时异常，条目会被幂等
 * 回填（消息不丢），但**没有任何重试**——同样要等用户切回来。
 *
 * 本模块补的就是这一层：每 {@link COMPOSER_QUEUE_IDLE_SWEEP_INTERVAL_MS} 扫一次「还有队列
 * 条目的会话」，逐个唤醒 drain。drain 内部自己会判「在跑 / 等审批 / 队首不可自动消费」，
 * 所以这里**不需要**重复这些判据，也不该复制一份（两套口径必然漂移）。
 *
 * ## 第四层：僵尸回合自愈（唤醒之前的一步）
 *
 * drain 的准入依赖「该会话没有在途请求」。若某个回合的 `execution` 卡在 `await` 上永不
 * settle，那个 entry 会永久占位：drain 与 `reconcileSessionStateStatus` 都会把它当成
 * 「还在跑」，于是队列停摆到用户手动点「重新同步」为止。因此唤醒之前先让
 * `stale-turn-recovery` 判一次「这一轮是不是僵尸」，命中就由它接管（abort + 收尾），
 * 本轮**跳过 drain**——否则会与 abort 竞争，还会在恢复完成的瞬间重复唤醒一次。
 *
 * 该判定有独立且严格的判据（无产出超阈值 + 最后事件不是工具执行态），本模块不复制、
 * 也不放宽它。
 *
 * ## 三条刻意不做的事
 *
 * - **不建新协议、不发通知**：唤醒是纯内部动作。真正需要用户知道的阻塞（附件缺失 /
 *   非图片附件）由 drain 自己的 `composer_queue_blocked` 提醒负责。
 * - **不读条目内容**：只取 `DISTINCT session_id`（`listComposerQueueScopes`）。扫描的用途
 *   是「找出还有队列的会话」，把正文拉出来只会在长队列上白读一遍。
 * - **不并发扇出**：`scheduleComposerQueueAutoRun` 是同步判定 + fire-and-forget 起轮，
 *   同一个 tick 里连续调用多个会话即可；它内部不会 await 整轮，因此不会把扫描卡住。
 *
 * ## 代价
 *
 * 空库时只是一条 `SELECT ... GROUP BY`（走 `session_composer_queue` 主键/索引，毫秒级），
 * 每 60s 一次。`bun:sqlite` 是同步 API，所以扫描上限（{@link COMPOSER_QUEUE_IDLE_SWEEP_MAX_SESSIONS}）
 * 是硬约束：不能让一次扫描随会话数线性变长而拖住事件循环。
 */

import { describeError, logGatewayWarn } from '../infra/gateway-logger.js';
import { isGatewayShuttingDown } from '../infra/gateway-lifecycle.js';
import { scheduleComposerQueueAutoRun } from './composer-queue-auto-run.js';
import { listComposerQueueScopes } from './composer-queue-store.js';
import { recoverStaleTurnBlockingComposerQueue } from './stale-turn-recovery.js';

/**
 * 扫描间隔。
 *
 * 60s 是「用户可接受的最坏延迟」与「扫描开销」的折中：比它更密没有意义（队列条目只由用户
 * 入队产生，且正常路径在毫秒级就被 drain 消费掉了，走到这里的都是漏网条目），比它更疏会让
 * 用户切走后感觉「一直没发」。与通知对账的 `RECONCILE_EVERY_N_HEARTBEATS` 同一量级。
 */
export const COMPOSER_QUEUE_IDLE_SWEEP_INTERVAL_MS = 60_000;

/**
 * 单轮扫描的会话数上限。
 *
 * 超出的部分留给下一轮（排序按「最早入队时间」，所以长期积压的会被优先覆盖，不会饿死）。
 * 50 个会话 × 一次同步读库，仍在毫秒级；调大没有收益，只会让一次 tick 变长。
 */
export const COMPOSER_QUEUE_IDLE_SWEEP_MAX_SESSIONS = 50;

/** 扫描间隔的环境变量覆盖（毫秒，便于排障时调小）。非法值一律回落默认值。 */
const COMPOSER_QUEUE_IDLE_SWEEP_INTERVAL_ENV = 'OPENAWORK_COMPOSER_QUEUE_SWEEP_INTERVAL_MS';

let sweepTimer: ReturnType<typeof setInterval> | null = null;

/**
 * 总开关。默认开启，`OPENAWORK_DISABLE_COMPOSER_QUEUE_IDLE_SWEEP=1` 关闭。
 *
 * 关闭后回到「纯事件驱动」的既有行为——注意那正是本缺陷的成因，所以只在排障时用。
 */
export function isComposerQueueIdleSweepEnabled(): boolean {
  return process.env['OPENAWORK_DISABLE_COMPOSER_QUEUE_IDLE_SWEEP'] !== '1';
}

/** 读取生效的扫描间隔（含环境变量覆盖与非法值回落）。 */
export function resolveComposerQueueIdleSweepIntervalMs(): number {
  const raw = process.env[COMPOSER_QUEUE_IDLE_SWEEP_INTERVAL_ENV];
  if (!raw) {
    return COMPOSER_QUEUE_IDLE_SWEEP_INTERVAL_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1_000) {
    // 下限 1s：写错成 `100`（毫秒）不该把网关变成忙轮询。
    return COMPOSER_QUEUE_IDLE_SWEEP_INTERVAL_MS;
  }
  return Math.trunc(parsed);
}

/**
 * 执行一轮扫描，返回本轮扫描到的会话数。
 *
 * 返回值含「被僵尸回合自愈接管」的会话——它们本轮**没有** drain（由 abort 后回合自己的
 * `finally` 或下一轮扫描负责），因此不能读成「唤醒了几条」。
 *
 * 同步、绝不抛错：调用点是定时器回调与启动路径，异常逃逸会变成 unhandled rejection /
 * 进程级报错，而这里做的事情本身是「兜底」，失败只应记日志等下轮。
 *
 * @param deps 仅测试注入用；生产不传。
 */
export function runComposerQueueIdleSweepOnce(
  deps: {
    drain?: typeof scheduleComposerQueueAutoRun;
    recover?: typeof recoverStaleTurnBlockingComposerQueue;
  } = {},
): number {
  // 关闭中：不起新的一轮（与 `scheduleComposerQueueAutoRun` 同一口径，这里提前短路是
  // 为了连「读库」都省掉——关闭期数据库可能已被 `closeDb()`）。
  if (isGatewayShuttingDown()) {
    return 0;
  }
  if (!isComposerQueueIdleSweepEnabled()) {
    return 0;
  }

  let scopes: Array<{ sessionId: string; userId: string }>;
  try {
    scopes = listComposerQueueScopes({ limit: COMPOSER_QUEUE_IDLE_SWEEP_MAX_SESSIONS });
  } catch (error) {
    logGatewayWarn('待发队列兜底扫描：读取待唤醒会话失败，本轮跳过', {
      ...describeError(error),
    });
    return 0;
  }

  const drain = deps.drain ?? scheduleComposerQueueAutoRun;
  const recover = deps.recover ?? recoverStaleTurnBlockingComposerQueue;
  for (const scope of scopes) {
    // 先判僵尸：命中说明这一轮的 entry 是死锁残留，本轮由自愈接管（abort 后它的 finally
    // 会自己 drain）。此时**必须**跳过 drain —— drain 一定会因为同一个 entry 返回 null，
    // 而 abort 与 drain 同时进行只会让恢复完成的瞬间多一次无意义的唤醒。
    if (recover({ sessionId: scope.sessionId, userId: scope.userId })) {
      continue;
    }
    // fire-and-forget：drain 内部自己判在跑 / 等审批 / 附件不可自动发，
    // 并把起轮失败幂等回填。这里逐条调用即可，不 await、不收集结果。
    drain({ sessionId: scope.sessionId, userId: scope.userId });
  }
  return scopes.length;
}

/**
 * 启动周期扫描（幂等）。
 *
 * 刻意**不在启动时立即跑一轮**：`app.listen` 之后紧邻的是数据目录清理、cron / task-job
 * 恢复等一连串启动动作，此刻插一次全表扫描只会与它们抢同步 SQLite 的写锁；而漏网条目
 * 已经等了很久，再等一个 interval 没有实质差别。关闭中 / 开关关闭时不注册定时器。
 */
export function startComposerQueueIdleSweep(): void {
  if (sweepTimer !== null) {
    return;
  }
  if (!isComposerQueueIdleSweepEnabled()) {
    return;
  }
  const intervalMs = resolveComposerQueueIdleSweepIntervalMs();
  sweepTimer = setInterval(() => {
    runComposerQueueIdleSweepOnce();
  }, intervalMs);
  // 纯兜底任务，不得阻止进程退出（与 `pruneStaleSpilledToolOutputs` 的取舍一致）。
  sweepTimer.unref?.();
}

/** 停止周期扫描（关闭 / 测试用；幂等）。 */
export function stopComposerQueueIdleSweep(): void {
  if (sweepTimer === null) {
    return;
  }
  clearInterval(sweepTimer);
  sweepTimer = null;
}

/** 仅测试使用：当前是否有活跃定时器。 */
export function isComposerQueueIdleSweepRunning(): boolean {
  return sweepTimer !== null;
}
