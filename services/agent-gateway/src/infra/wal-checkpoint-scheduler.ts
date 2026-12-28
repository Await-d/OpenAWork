/**
 * 周期性（小步）WAL checkpoint 调度器。
 *
 * 背景：SQLite 的 `wal_autocheckpoint` 在 WAL 累积到阈值页数时，会在**触发它的
 * 那次 COMMIT 内**同步执行 checkpoint（回写脏页 + fsync）。流式写入一快，整理成
 * 一次性 16MB 级别的 checkpoint，就会把事件循环停摆几十到几百毫秒——`event-loop-lag`
 * 与「慢语句」日志里的 `DELETE` / `UPDATE` 往往其实是它们的 COMMIT 撞上了 checkpoint。
 *
 * 这里以固定小间隔只做 **PASSIVE** checkpoint：它不等待读写者、不会因 busy 失败，
 * 每次只回写自上次以来新增的少量帧，把「一次大停顿」摊成「多次几毫秒的小停顿」。
 * 自动 checkpoint 仍保留为突发大事务的兜底。
 *
 * 为什么每一拍都跑、不靠写路径打脏标记：网关里有不少写入直接走 `db.prepare().run()`
 * / `db.exec()`（prompt snippets、SSH 连接、技能缓存等），只给 `sqliteRun*` 打标记
 * 会漏掉这些路径。空闲（无新帧）时 PASSIVE checkpoint 只是一次无写入的快速返回
 * （实测 500 次约 2ms），不需要额外的脏标记判断。
 *
 * 依赖注入便于单测（同 `event-loop-lag-monitor.ts` 的独立设计），不依赖 DB 单例。
 */
export interface WalCheckpointSchedulerDeps {
  /** 调度间隔（毫秒）；<= 0 时不启动（返回空句柄）。 */
  intervalMs: number;
  /** 执行一次 checkpoint。 */
  runCheckpoint: () => void;
  /** checkpoint 抛错时只告警、不中断调度。 */
  logWarn?: (message: string, detail?: Record<string, unknown>) => void;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
}

export interface WalCheckpointScheduler {
  stop: () => void;
}

export function startWalCheckpointScheduler(
  deps: WalCheckpointSchedulerDeps,
): WalCheckpointScheduler {
  const intervalMs = Number.isFinite(deps.intervalMs) ? Math.floor(deps.intervalMs) : 0;
  if (intervalMs <= 0) {
    return { stop: () => undefined };
  }

  const setIntervalFn = deps.setIntervalFn ?? setInterval;
  const clearIntervalFn = deps.clearIntervalFn ?? clearInterval;
  let stopped = false;
  const timer = setIntervalFn(() => {
    if (stopped) return;
    try {
      deps.runCheckpoint();
    } catch (error) {
      deps.logWarn?.('[sqlite] 周期性 WAL checkpoint 失败（忽略，等待下次重试）', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, intervalMs);
  // 纯观测定时器，不应阻止进程退出。
  (timer as unknown as { unref?: () => void }).unref?.();

  return {
    stop: () => {
      stopped = true;
      clearIntervalFn(timer);
    },
  };
}
