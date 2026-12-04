/**
 * 「僵尸回合」的网关侧自愈 —— 待发队列自动续跑的最后一道保险。
 *
 * ## 为什么需要
 *
 * 队列自动续跑的三层触发（回合收尾 drain / 入队即唤醒 / 60s 空闲兜底扫描）最后都要经过
 * `takeComposerQueueAutoRun` 的同一个判据：`getAnyInFlightStreamRequestForSession` 为空
 * 才允许消费。这个判据本身是对的（并发两轮会互相覆盖 `message_v2`），但它有一个致命的
 * 隐含假设——**注册表里的 entry 一定对应一个还活着的回合**。
 *
 * 一旦某个回合的 `execution` 卡在某个 `await` 上永不 settle（上游静默挂住 / 收尾阶段
 * 死锁 / 长事务等锁），`stream.ts` 的 `finally { clearReservation() }` 就永远不会执行，
 * entry 会一直留着，于是：
 *
 * 1. `reconcileSessionStateStatus` 的 `hasLiveSignal` 把「注册表里有 entry」当成活信号
 *    → 状态永远停在 `running`，不会收敛成 `idle`；
 * 2. `takeComposerQueueAutoRun` 看到 entry → 跳过队列；
 * 3. 60s 空闲兜底扫描走的是同一个 take，因此也跳过。
 *
 * 结果：用户排队的消息**永远不发**，直到用户打开会话点「重新同步」
 * （`use-stale-running-resync` → `POST /stream/stop-active`）或进程重启。现场表现就是
 * 「队列消息非要我打开会话看一眼才会发出去」。
 *
 * ## 判据（全部满足才动手）
 *
 * 1. 该会话存在 in-flight entry（否则不需要恢复，正常 drain 就够）；
 * 2. `sessions.state_status = 'running'`（`paused` 是在等审批 / 等回答，不碰）；
 * 3. 无 pending 的权限 / 提问（同上，等交互不是卡死）；
 * 4. 最后一条 `session_run_events` 距今超过阈值（默认 15 分钟）；
 * 5. 最后一条事件的类型**不是工具执行态**（见 {@link TOOL_IN_FLIGHT_EVENT_TYPES}）。
 *
 * ## 为什么用 run event 而不是「runtime thread 心跳」/ `updated_at`
 *
 * 心跳由 `setInterval` 驱动，**`execution` 卡在 `await` 时它照样在跳**——新鲜的心跳只能
 * 证明事件循环活着，不能证明回合在推进。`sessions.updated_at` 同理：
 * `touchRunningSessionActivity` 对 `running` 是无条件推进的（60s 阈值），它恰恰会把僵尸
 * 回合伪装成「刚刚活跃」。`session_run_events` 是唯一「这一轮真的产出了东西」的证据，
 * 且 `(session_id, id)` 索引让「取最后一条」是 O(log n)。
 *
 * ## 为什么第 5 条不可省
 *
 * 前台 `bash` 可以跑很久（现场就有 `sleep 560`），执行期间**没有任何新事件**——只看
 * 「无产出超时」会把它误判成僵尸并 abort，用户正在跑的命令连同结果一起丢掉。工具执行态
 * 有明确的事件类型（`terminal_started` / `tool_call_delta` …），把它们排除掉就能把
 * 「在跑长工具」与「真卡死」分开。
 *
 * 反过来，**这里刻意用黑名单而不是白名单**：`RunEvent` 是会新增成员的联合类型，白名单
 * 每漏一个新增的「正文 / 状态」类事件就会让自愈静默失效（而且不会有任何测试失败）。工具
 * 执行态的类型集合是封闭且有限的，用黑名单漏判的方向是「多恢复一次」，而不是「永不恢复」。
 *
 * ## 恢复动作与它的安全性
 *
 * 恢复 = `stopAnyInFlightStreamRequestForSession`（等价于用户点「停止」）→ 该回合的
 * `finally` 正常执行 `clearReservation()` + `scheduleComposerQueueAutoRun()` → 队列续跑。
 * 这是**既有能力**，不是新增的中断语义：它走的就是用户停止的同一条链路，因此
 * `stopReason: 'cancelled'`、`last_turn_status` 回填、审计日志全都与手动停止一致。
 *
 * ## 为什么这里**不**自己调一次 `scheduleComposerQueueAutoRun`
 *
 * 看上去「收敛完再补一次 drain」很安全（drain 幂等），实际上有一个真实的并发窗口：
 *
 * 1. abort 后 `execution` settle，`stream.ts` 的 `finally` 先跑（它是先注册的 awaiter）——
 *    同步出队条目 A，然后 `void (async () => { await import(...); ... })()` 异步起轮；
 * 2. 本模块的 `stop` continuation 后跑，若此时再 drain 一次，`take` 会查 in-flight；
 * 3. 而新一轮的 `reserveInFlightStreamRequest` 要等 `await import()`（模块未缓存时是
 *    真实加载，宏任务级）之后才执行——**这个窗口里注册表是空的**，第二次 take 会再
 *    出队一条并起第二轮。
 *
 * 两轮并发写 `message_v2` 是 P0，而「不自己 drain」的代价只是：
 *
 * - 正常情况：`stream.ts` 的 `finally` 已经消费了队列，无需第二遍；
 * - team-inbound 路径（`stream-runtime.ts`）的 `finally` 只清 entry、不 drain ——
 *   但 entry 一旦被清，下一轮 60s 扫描的 `getAnyInFlightStreamRequestForSession` 就是空，
 *   本模块返回 `no_in_flight`（false），调用方照常 drain。
 *
 * 即最坏延迟 60 秒，换取「绝不与正在起轮的那一轮重叠」。
 *
 * ## 与前端「重新同步」的关系
 *
 * 那是**用户主动**兜底（`use-stale-running-resync` 的按钮）；本模块是**无人值守**兜底。
 * 两者不冲突，也不重复：前端那条走 `stop-active` 的完整收敛（含 cancelPending），本模块
 * 只 abort 在途回合并复用它的 finally。
 */

import { sqliteGet } from '../infra/db.js';
import { describeError, logGatewayWarn } from '../infra/gateway-logger.js';
import { isGatewayShuttingDown } from '../infra/gateway-lifecycle.js';
import {
  getAnyInFlightStreamRequestForSession,
  stopAnyInFlightStreamRequestForSession,
} from '../routes/stream-cancellation.js';
import { hasPendingSessionInteraction } from './session-runtime-state.js';

/**
 * 默认的「无产出」阈值。
 *
 * 15 分钟是「长工具执行」与「真卡死」之间的经验分界：前台 `bash` 跑十几分钟是常态
 * （现场有 `sleep 560`），而一个回合连续 15 分钟一个事件都不产出、也没有正在执行的工具，
 * 基本只能是卡在某个 `await` 上。上游 idle 看门狗是 30 分钟，本阈值刻意比它短——
 * 队列消息不该等满半小时才发。
 */
export const DEFAULT_STALE_TURN_RECOVERY_IDLE_MS = 15 * 60 * 1000;

/** 阈值覆盖（分钟，`0` = 关闭自愈）。非法值一律回落默认值。 */
const STALE_TURN_RECOVERY_MINUTES_ENV = 'OPENAWORK_COMPOSER_QUEUE_STALE_TURN_MINUTES';

/** 总开关（排障用）。 */
const STALE_TURN_RECOVERY_DISABLE_ENV = 'OPENAWORK_DISABLE_STALE_TURN_RECOVERY';

/**
 * 「工具正在执行」的事件类型。
 *
 * 最后一条事件落在这些类型上时**一律不恢复**：此时的静默是正常的，abort 会丢掉正在执行的
 * 命令 / 正在流式产出的工具参数。
 *
 * `permission_asked` / `question_asked` 是双保险——它们本来就会被
 * `hasPendingSessionInteraction` 拦下，但事件层再拦一次可以让判据在「交互记录已落库、
 * 通知尚未生成」的瞬间也保持保守。
 */
const TOOL_IN_FLIGHT_EVENT_TYPES: ReadonlySet<string> = new Set([
  'permission_asked',
  'question_asked',
  'terminal_output',
  'terminal_started',
  'tool_call_delta',
  'tool_progress',
]);

/**
 * 等待回合收敛（`stopAnyInFlightStreamRequestForSession` 内部会 `await execution`）的上限。
 *
 * **这个上限不可省**：本模块要处理的对象恰恰是「`execution` 可能永不 settle」的回合，
 * 无界 await 会让自愈自己挂住——`recoveringScopes` 里的 key 永不释放，该会话此后每轮扫描
 * 都被判成「恢复中」并跳过 drain，队列反而**永久停摆**（比不自愈更糟）。超时后释放标记，
 * 下一轮扫描重新判定（abort 幂等）；abort 若最终生效，回合自己的 `finally` 会接手消费队列。
 */
const DEFAULT_STOP_SETTLE_TIMEOUT_MS = 5_000;

/** 已发起恢复的会话（`userId:sessionId`），防止每 60s 重复 abort 同一回合。 */
const recoveringScopes = new Set<string>();

/**
 * 给 `stop` 加有界等待。
 *
 * `AbortController.abort()` 对同一个 controller 重复调用是幂等的，因此「超时后下一轮再试」
 * 不会造成重复副作用；反过来（无界等待）会让自愈自身成为新的死锁点。
 */
async function stopWithTimeout(input: {
  stop: typeof stopAnyInFlightStreamRequestForSession;
  timeoutMs: number;
  sessionId: string;
  userId: string;
}): Promise<{ stopped: boolean; timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      input.stop({ sessionId: input.sessionId, userId: input.userId }).then((stopped) => ({
        stopped,
        timedOut: false,
      })),
      new Promise<{ stopped: boolean; timedOut: boolean }>((resolve) => {
        timer = setTimeout(() => resolve({ stopped: false, timedOut: true }), input.timeoutMs);
        // 兜底路径不得阻止进程退出（同 `sweepTimer.unref`）。
        timer.unref?.();
      }),
    ]);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

function scopeKey(input: { sessionId: string; userId: string }): string {
  return `${input.userId}:${input.sessionId}`;
}

/** 读取生效的「无产出」阈值。`0` 表示关闭（由 {@link isStaleTurnRecoveryEnabled} 判定）。 */
export function resolveStaleTurnRecoveryIdleMs(): number {
  const raw = process.env[STALE_TURN_RECOVERY_MINUTES_ENV];
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_STALE_TURN_RECOVERY_IDLE_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    // 写错（`abc` / 负数）不得让自愈变成「立刻 abort」或「永不执行」。
    return DEFAULT_STALE_TURN_RECOVERY_IDLE_MS;
  }
  return Math.trunc(parsed * 60_000);
}

/** 自愈是否启用（总开关优先于阈值）。 */
export function isStaleTurnRecoveryEnabled(): boolean {
  if (process.env[STALE_TURN_RECOVERY_DISABLE_ENV] === '1') {
    return false;
  }
  return resolveStaleTurnRecoveryIdleMs() > 0;
}

export interface SessionLastRunEvent {
  eventType: string;
  /** 事件发生时刻（毫秒）。`occurred_at_ms` 缺失时回落到 `created_at`（按 UTC 解释）。 */
  occurredAtMs: number;
}

/**
 * 读取某会话最后一条 run event。
 *
 * 走 `idx_session_run_events_session_id (session_id, id)`，`ORDER BY id DESC LIMIT 1`
 * 是一次索引定位，不随表体积增长。
 *
 * 返回 `null` 表示「这个会话从没产出过事件」或时间字段全不可解析——两种情况都不该被判成
 * 僵尸（宁可不动手）。
 */
export function readSessionLastRunEvent(sessionId: string): SessionLastRunEvent | null {
  const row = sqliteGet<{
    created_ms: number | null;
    event_type: string;
    occurred_at_ms: number | null;
  }>(
    `SELECT event_type,
            occurred_at_ms,
            CAST(strftime('%s', created_at) AS INTEGER) * 1000 AS created_ms
       FROM session_run_events
      WHERE session_id = ?
      ORDER BY id DESC
      LIMIT 1`,
    [sessionId],
  );
  if (!row) {
    return null;
  }
  const occurredAtMs =
    typeof row.occurred_at_ms === 'number' && Number.isFinite(row.occurred_at_ms)
      ? row.occurred_at_ms
      : typeof row.created_ms === 'number' && Number.isFinite(row.created_ms)
        ? row.created_ms
        : null;
  if (occurredAtMs === null) {
    return null;
  }
  return { eventType: row.event_type, occurredAtMs };
}

/** 判定结论里「为什么不动手」的原因（日志 / 测试用）。 */
export type StaleTurnRecoverySkipReason =
  | 'disabled'
  | 'fresh'
  | 'no_in_flight'
  | 'no_run_events'
  | 'not_running'
  | 'pending_interaction'
  | 'session_missing'
  | 'shutting_down'
  | 'tool_in_flight';

export type StaleTurnRecoveryDecision =
  | { shouldRecover: true; idleMs: number; lastEventType: string }
  | { shouldRecover: false; reason: StaleTurnRecoverySkipReason };

/**
 * 纯判定：这个会话的回合是不是「僵尸」。
 *
 * 只读、无副作用，便于逐条锁定每个判据（`__tests__/session/stale-turn-recovery.test.ts`）。
 */
export function resolveStaleTurnRecovery(input: {
  nowMs?: number;
  sessionId: string;
  userId: string;
}): StaleTurnRecoveryDecision {
  if (!isStaleTurnRecoveryEnabled()) {
    return { reason: 'disabled', shouldRecover: false };
  }
  if (isGatewayShuttingDown()) {
    return { reason: 'shutting_down', shouldRecover: false };
  }
  // 没有在途请求就不需要自愈：正常 drain 会直接消费队列。
  if (
    !getAnyInFlightStreamRequestForSession({
      sessionId: input.sessionId,
      userId: input.userId,
    })
  ) {
    return { reason: 'no_in_flight', shouldRecover: false };
  }

  const stateRow = sqliteGet<{ state_status: string | null }>(
    'SELECT state_status FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [input.sessionId, input.userId],
  );
  if (!stateRow) {
    return { reason: 'session_missing', shouldRecover: false };
  }
  if (stateRow.state_status !== 'running') {
    // `paused`（等审批 / 等回答）与 `idle`（已有结论）都不属于「卡住」。
    return { reason: 'not_running', shouldRecover: false };
  }
  if (hasPendingSessionInteraction(input.sessionId)) {
    return { reason: 'pending_interaction', shouldRecover: false };
  }

  const lastEvent = readSessionLastRunEvent(input.sessionId);
  if (!lastEvent) {
    // 从没产出过事件：可能是刚起流，判据不足，宁可不动手。
    return { reason: 'no_run_events', shouldRecover: false };
  }
  if (TOOL_IN_FLIGHT_EVENT_TYPES.has(lastEvent.eventType)) {
    return { reason: 'tool_in_flight', shouldRecover: false };
  }

  const idleMs = resolveStaleTurnRecoveryIdleMs();
  const nowMs = input.nowMs ?? Date.now();
  if (nowMs - lastEvent.occurredAtMs < idleMs) {
    return { reason: 'fresh', shouldRecover: false };
  }

  return { idleMs, lastEventType: lastEvent.eventType, shouldRecover: true };
}

/**
 * 尝试收敛僵尸回合并让队列继续。
 *
 * @returns `true` = **本次已接管**（调用方应跳过本轮的 drain，避免与 abort 竞争）；
 *          `false` = 不需要（或不能）恢复，调用方照常 drain。
 *
 * **本函数不调 drain**：abort 之后该回合的 `finally` 会自己消费队列，在这里再叫一次会
 * 撞上「新一轮尚未注册 in-flight」的窗口而重复出队（详见文件头「为什么不自己 drain」）。
 *
 * 全程不抛错：调用点是 60s 定时器回调，异常逃逸会变成进程级报错，而这里做的是兜底。
 */
export function recoverStaleTurnBlockingComposerQueue(input: {
  deps?: {
    stop?: typeof stopAnyInFlightStreamRequestForSession;
    /** 仅测试用：收敛等待预算（默认 {@link DEFAULT_STOP_SETTLE_TIMEOUT_MS}）。 */
    stopTimeoutMs?: number;
  };
  nowMs?: number;
  sessionId: string;
  userId: string;
}): boolean {
  let decision: StaleTurnRecoveryDecision;
  try {
    decision = resolveStaleTurnRecovery(input);
  } catch (error) {
    // 读库异常（关闭中 / 锁超时）不得让整轮扫描中断。
    logGatewayWarn('僵尸回合自愈：判定阶段失败，本轮跳过', {
      sessionId: input.sessionId,
      ...describeError(error),
    });
    return false;
  }
  if (!decision.shouldRecover) {
    return false;
  }

  const key = scopeKey(input);
  if (recoveringScopes.has(key)) {
    // 上一次 abort 还在等 execution settle：继续让出这一轮，不要重复 abort / drain。
    return true;
  }
  recoveringScopes.add(key);

  logGatewayWarn('僵尸回合自愈：回合长时间无产出，自动收敛以恢复待发队列', {
    idleMs: decision.idleMs,
    lastEventType: decision.lastEventType,
    sessionId: input.sessionId,
  });

  const stop = input.deps?.stop ?? stopAnyInFlightStreamRequestForSession;
  const stopTimeoutMs = input.deps?.stopTimeoutMs ?? DEFAULT_STOP_SETTLE_TIMEOUT_MS;
  void (async () => {
    try {
      const { stopped, timedOut } = await stopWithTimeout({
        sessionId: input.sessionId,
        stop,
        timeoutMs: stopTimeoutMs,
        userId: input.userId,
      });
      if (timedOut) {
        // abort 已发出但回合没在预算内收敛：释放标记让下一轮扫描再试（abort 幂等）。
        logGatewayWarn('僵尸回合自愈：收敛未在预算内完成，下一轮扫描重试', {
          sessionId: input.sessionId,
          stopTimeoutMs,
        });
      } else if (!stopped) {
        // 在途请求在判定与收敛之间自己结束了——那是正常收尾，finally 已经跑过 drain。
        logGatewayWarn('僵尸回合自愈：在途请求已自行结束，无需收敛', {
          sessionId: input.sessionId,
        });
      }
    } catch (error) {
      logGatewayWarn('僵尸回合自愈：收敛失败（回合保持原状）', {
        sessionId: input.sessionId,
        ...describeError(error),
      });
    } finally {
      // 只释放标记：队列由该回合 `finally` 里的 drain 负责（或由下一轮扫描的 drain 负责）。
      // **不要**在这里再调 `scheduleComposerQueueAutoRun`，原因见文件头。
      recoveringScopes.delete(key);
    }
  })();

  return true;
}

/** 仅测试使用：清空「恢复中」标记。 */
export function resetStaleTurnRecoveryStateForTests(): void {
  recoveringScopes.clear();
}

/** 仅测试使用：某会话是否正在恢复中。 */
export function isStaleTurnRecoveryInProgress(input: {
  sessionId: string;
  userId: string;
}): boolean {
  return recoveringScopes.has(scopeKey(input));
}
