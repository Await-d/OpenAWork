import { logGatewayWarn } from '../infra/gateway-logger.js';
import { disposeParkedRunsBySession } from '../tools/sandbox/code-runtime/parked-run.js';

/**
 * Optional metadata attached to a stop call so the stream's abort
 * handler can render a precise "由父会话中断" toast instead of the
 * generic "已停止" (T-CANCEL-08, workflow 260509).
 *
 * The keys mirror `CancelDescendantReason` from
 * `cancel-descendant-streams.ts`. We deliberately keep this as a
 * loose string union on the entry side to avoid pulling that module
 * into the cancellation helper's import graph.
 */
export type StreamCancelHint = 'user_aborted' | 'parent_aborted' | 'ancestor_aborted';

export interface InFlightStreamRequestEntry {
  abortController: AbortController;
  clientRequestId: string;
  execution: Promise<{ statusCode: number }>;
  /**
   * 所属会话 id。虽然它同时是注册表的 key 前缀,但 TTL 到期回收发生在**遍历**
   * 路径里,那里只有 key 与 entry 两份信息,显式保留一份可避免再做字符串拆分,
   * 也便于告警只带标识字段。
   */
  sessionId: string;
  userId: string;
  /**
   * 登记时刻(ms 时间戳),供 TTL 回收使用。见 `STREAM_REQUEST_LOCK_TTL_MS`。
   */
  startedAt: number;
  /**
   * Set by `stop*` helpers right before `abort()` fires so the
   * stream's catch handler can read the reason synchronously and
   * forward it onto the emitted `done` chunk's cancellation summary.
   * Stays unset for ordinary user-driven stops (which still default
   * to `user_aborted`).
   */
  pendingCancelReason?: StreamCancelHint;
}

export interface InFlightStreamReservation {
  abortController: AbortController;
  execution: Promise<{ statusCode: number }>;
  owner: boolean;
  reject: (reason: unknown) => void;
  resolve: (value: { statusCode: number }) => void;
}

const NOOP_RESOLVE = (_value: { statusCode: number }): void => undefined;
const NOOP_REJECT = (_reason: unknown): void => undefined;

/**
 * 运行锁 TTL —— `execution` 永不 settle 时的最后防线。
 *
 * 锁的正常释放点是 `stream.ts` 的 `finally { clearReservation() }`。若某一轮因上游
 * stall、SSH 阻塞等原因既 resolve 也不 reject,该 entry 会永久驻留,导致该会话后续
 * 所有请求恒定返回 409 `SESSION_ALREADY_RUNNING`,直到网关重启。
 *
 * TTL 取值远大于任何合法回合时长(上游 idle 看门狗为 30 分钟),仅用于回收这类
 * 已判定死亡的 entry,正常请求永远不会被它误伤。
 */
export const STREAM_REQUEST_LOCK_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * TTL 到期回收占位时记录的固定告警文本。
 *
 * 该模块此前对这类回收是**静默**的:占位被删、旧执行却未 abort,于是同一会话出现
 * 「新旧两轮重叠」。按仓库「不允许静默降级」口径,这里补一条固定文本告警——只带
 * `sessionId` / `clientRequestId` 两个标识字段,不带任何命令或请求入参。
 */
const STREAM_REQUEST_LOCK_TTL_EXPIRED_WARN =
  'stream 运行锁 TTL 到期，回收占位（旧执行未被中断，可能与该会话新请求重叠）';

function warnExpiredStreamRequest(entry: InFlightStreamRequestEntry): void {
  logGatewayWarn(STREAM_REQUEST_LOCK_TTL_EXPIRED_WARN, {
    sessionId: entry.sessionId,
    clientRequestId: entry.clientRequestId,
  });
}

const inFlightStreamRequests = new Map<string, InFlightStreamRequestEntry>();

function getStreamRequestKey(sessionId: string, clientRequestId: string): string {
  return `${sessionId}:${clientRequestId}`;
}

/**
 * 判定 entry 是否已超过 TTL。
 *
 * 若 `startedAt` 因异常路径缺失,`now - undefined` 为 NaN,与 TTL 的比较恒为 false
 * ——即按「未过期」处理,不会把可能仍存活的锁提前回收。
 */
function isExpiredStreamRequest(entry: InFlightStreamRequestEntry, now: number): boolean {
  return now - entry.startedAt >= STREAM_REQUEST_LOCK_TTL_MS;
}

export function getInFlightStreamRequest(
  sessionId: string,
  clientRequestId: string,
): InFlightStreamRequestEntry | undefined {
  const key = getStreamRequestKey(sessionId, clientRequestId);
  const entry = inFlightStreamRequests.get(key);
  if (!entry) return undefined;
  if (isExpiredStreamRequest(entry, Date.now())) {
    warnExpiredStreamRequest(entry);
    inFlightStreamRequests.delete(key);
    return undefined;
  }
  return entry;
}

export function reserveInFlightStreamRequest(input: {
  clientRequestId: string;
  sessionId: string;
  userId: string;
}): InFlightStreamReservation {
  const key = getStreamRequestKey(input.sessionId, input.clientRequestId);
  const existing = inFlightStreamRequests.get(key);
  if (existing) {
    // 未过期的同 clientRequestId 请求:single-flight,复用其 execution。
    // 已过 TTL 的 entry 视为死亡锁:回收后由本次调用重新登记为 owner,
    // 否则同 id 的重试会在 stream.ts 的等待循环里永远挂住。
    if (!isExpiredStreamRequest(existing, Date.now())) {
      return {
        abortController: existing.abortController,
        execution: existing.execution,
        owner: false,
        reject: NOOP_REJECT,
        resolve: NOOP_RESOLVE,
      };
    }
    inFlightStreamRequests.delete(key);
  }

  let resolveExecution: (value: { statusCode: number }) => void = NOOP_RESOLVE;
  let rejectExecution: (reason: unknown) => void = NOOP_REJECT;
  const execution = new Promise<{ statusCode: number }>((resolve, reject) => {
    resolveExecution = resolve;
    rejectExecution = reject;
  });
  void execution.catch(() => undefined);
  const abortController = new AbortController();
  inFlightStreamRequests.set(key, {
    abortController,
    clientRequestId: input.clientRequestId,
    execution,
    sessionId: input.sessionId,
    startedAt: Date.now(),
    userId: input.userId,
  });

  return {
    abortController,
    execution,
    owner: true,
    reject: rejectExecution,
    resolve: resolveExecution,
  };
}

export function registerInFlightStreamRequest(input: {
  abortController: AbortController;
  clientRequestId: string;
  execution: Promise<{ statusCode: number }>;
  sessionId: string;
  userId: string;
}): void {
  inFlightStreamRequests.set(getStreamRequestKey(input.sessionId, input.clientRequestId), {
    abortController: input.abortController,
    clientRequestId: input.clientRequestId,
    execution: input.execution,
    sessionId: input.sessionId,
    startedAt: Date.now(),
    userId: input.userId,
  });
}

export function getAnyInFlightStreamRequestForSession(input: {
  excludeClientRequestId?: string;
  sessionId: string;
  userId: string;
}): InFlightStreamRequestEntry | undefined {
  const now = Date.now();
  for (const [key, entry] of inFlightStreamRequests.entries()) {
    if (!key.startsWith(`${input.sessionId}:`) || entry.userId !== input.userId) {
      continue;
    }

    // 顺手回收本会话下的死亡锁:避免它们冒充「正在运行」而让后续请求恒定 409。
    if (isExpiredStreamRequest(entry, now)) {
      warnExpiredStreamRequest(entry);
      inFlightStreamRequests.delete(key);
      continue;
    }

    if (input.excludeClientRequestId && entry.clientRequestId === input.excludeClientRequestId) {
      continue;
    }

    return entry;
  }

  return undefined;
}

export function clearInFlightStreamRequest(input: {
  clientRequestId: string;
  execution: Promise<{ statusCode: number }>;
  sessionId: string;
}): void {
  const key = getStreamRequestKey(input.sessionId, input.clientRequestId);
  const current = inFlightStreamRequests.get(key);
  if (current?.execution === input.execution) {
    inFlightStreamRequests.delete(key);
  }
}

export async function stopInFlightStreamRequest(input: {
  clientRequestId: string;
  sessionId: string;
  userId: string;
  /** Optional reason hint so the stream's abort handler can label the
   *  emitted `done.cancellation.reason` precisely (T-CANCEL-08). */
  reason?: StreamCancelHint;
}): Promise<boolean> {
  const current = getInFlightStreamRequest(input.sessionId, input.clientRequestId);
  if (!current || current.userId !== input.userId) {
    return false;
  }

  if (input.reason) current.pendingCancelReason = input.reason;
  current.abortController.abort();
  await current.execution.catch(() => undefined);
  return true;
}

export async function stopAnyInFlightStreamRequestForSession(input: {
  sessionId: string;
  userId: string;
  reason?: StreamCancelHint;
}): Promise<boolean> {
  const current = getAnyInFlightStreamRequestForSession(input);
  if (!current) {
    return false;
  }

  if (input.reason) current.pendingCancelReason = input.reason;
  current.abortController.abort();
  await current.execution.catch(() => undefined);
  return true;
}

/**
 * 线程级执行句柄：与 `session_runtime_threads`（DB，持久、有心跳）**同生命周期**的第二份执行引用。
 *
 * 为什么需要它：`/stream/stop-active` 的判据一直只有 `inFlightStreamRequests`（进程内 Map，
 * 按 `sessionId:clientRequestId` 索引），而 `/stream/active`（前端据此显示「运行中」与停止
 * 按钮）读的是 DB 的 `session_runtime_threads`。两份真相源一旦不一致——内存表里那条 entry
 * 先被某条清理路径摘掉、或该轮由不经 `handleStreamRequest` 的路径驱动——就会出现「内容还在
 * 增长、界面显示可停止、点停止却回 `stopped:false`」，而前端**没有任何备用停止通道**
 * （「重新同步」走的也是同一个端点），用户只能等它自己跑完。
 *
 * 这张表按 `userId:sessionId` 索引（与 `session_runtime_threads` 的主键口径一致），登记 /
 * 清理点与运行线程完全对齐；因此只要 DB 里还有新鲜心跳，就一定找得到 `abortController`。
 */
interface RuntimeExecutionHandle {
  abortController: AbortController;
  clientRequestId: string;
  execution: Promise<unknown>;
  sessionId: string;
  userId: string;
}

const runtimeExecutionHandles = new Map<string, RuntimeExecutionHandle>();

function runtimeHandleKey(input: { sessionId: string; userId: string }): string {
  return `${input.userId}:${input.sessionId}`;
}

export function registerRuntimeExecutionHandle(input: RuntimeExecutionHandle): void {
  runtimeExecutionHandles.set(runtimeHandleKey(input), input);
}

export function clearRuntimeExecutionHandle(input: {
  clientRequestId: string;
  sessionId: string;
  userId: string;
}): void {
  const key = runtimeHandleKey(input);
  const current = runtimeExecutionHandles.get(key);
  // 只有「仍是本次运行」才摘：同一会话先后两轮时，先结束的那一轮不得摘掉后一轮的句柄。
  if (current?.clientRequestId === input.clientRequestId) {
    runtimeExecutionHandles.delete(key);
  }
}

/**
 * 按会话 abort 线程级执行句柄 —— `inFlightStreamRequests` miss 时的第二级判据。
 *
 * 返回 true 表示**确实找到并中断了一条运行**（已 await 其收敛）；false 表示内存里也没有
 * 任何该会话的执行引用（进程重启后的残留线程行 / 由别的进程驱动）。
 */
export async function stopRuntimeExecutionHandleForSession(input: {
  sessionId: string;
  userId: string;
}): Promise<boolean> {
  const current = runtimeExecutionHandles.get(runtimeHandleKey(input));
  if (!current) {
    return false;
  }

  current.abortController.abort();
  await current.execution.catch(() => undefined);
  return true;
}

export async function stopAllInFlightStreamRequestsForSession(input: {
  sessionId: string;
  userId: string;
  reason?: StreamCancelHint;
}): Promise<number> {
  // 停止运行同时丢弃该会话的挂起 `run_code`：用户按下「停止」的语义是「这个会话
  // 现在不要有任何动作」，而挂起执行不受 HTTP 层取消影响（它挂在注册表里等审批）。
  // 只停流不丢挂起，用户会看到「已停止」但副作用仍可能落地。
  disposeParkedRunsBySession(input.sessionId, '会话运行已停止');
  let stoppedCount = 0;

  while (await stopAnyInFlightStreamRequestForSession(input)) {
    stoppedCount += 1;
  }

  return stoppedCount;
}

/**
 * 中止**全部**在飞流并等待收敛 —— 网关关闭专用。
 *
 * 与 `stopSessionStreamsForDeletion` 的差别只在过滤口径：那个按
 * `sessionIds` + `userId` 收敛（删除一棵会话树），这里不设过滤——关闭时
 * 所有会话都必须停。
 *
 * 为什么关闭流程必须有这一步：`app.close()` 只等 Fastify 管理的 in-flight
 * **HTTP 请求**，而 `runSessionInBackground`（子代理唤醒 / cron / 待发队列续跑 /
 * task 父代理决策）是内存里的 fire-and-forget Promise，不受 `app.close()` 约束。
 * 少了这一步，`onClose` 走到 `closeDb()` 之后它们仍在写库，下一次写入必然抛
 * `Database has closed`（2026-11-27 现场：4 个会话在同一 2 秒窗口全部报该错误）。
 *
 * 有界等待：卡死的回合不能把关闭流程永远挂住。超时后由调用方决定是否继续关闭，
 * 返回值里的 `stillRunning` 就是「没收敛的数量」，用于告警。
 *
 * 不传 `reason`：`StreamCancelHint` 是与客户端共享的契约词表，为关闭流程新增取值会
 * 牵动前端文案分支；关闭期客户端连接本身也在断，`user_aborted` 的默认语义足够。
 */
export async function abortAllInFlightStreamRequests(input: {
  timeoutMs: number;
}): Promise<{ aborted: number; stillRunning: number }> {
  const now = Date.now();
  const entries = [...inFlightStreamRequests.values()].filter(
    (entry) => !isExpiredStreamRequest(entry, now),
  );
  if (entries.length === 0) return { aborted: 0, stillRunning: 0 };

  const pending = new Set(entries);
  const settled = Promise.all(
    entries.map(async (entry) => {
      entry.abortController.abort();
      await entry.execution.catch(() => undefined);
      pending.delete(entry);
    }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, input.timeoutMs);
      }),
    ]);
    return { aborted: entries.length - pending.size, stillRunning: pending.size };
  } finally {
    clearTimeout(timer);
  }
}

/** 发出整棵树的取消信号，共用一个等待预算。超时不释放仍在使用的运行锁。 */
export async function stopSessionStreamsForDeletion(input: {
  sessionIds: ReadonlySet<string>;
  userId: string;
  timeoutMs: number;
}): Promise<string | null> {
  const now = Date.now();
  const entries = [...inFlightStreamRequests.values()].filter(
    (entry) =>
      entry.userId === input.userId &&
      input.sessionIds.has(entry.sessionId) &&
      !isExpiredStreamRequest(entry, now),
  );
  if (entries.length === 0) return null;

  const pending = new Set(entries);
  const settled = Promise.all(
    entries.map(async (entry) => {
      entry.abortController.abort();
      await entry.execution.catch(() => undefined);
      pending.delete(entry);
    }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, input.timeoutMs);
      }),
    ]);
    return pending.values().next().value?.sessionId ?? null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read-only accessor used by the stream abort handler to decide
 * whether the in-flight stop was triggered by the user, by a parent
 * cascade, or by an ancestor cascade. Falls back to `'user_aborted'`
 * when no caller stamped a hint, preserving the legacy default.
 */
export function readPendingCancelReason(
  sessionId: string,
  clientRequestId: string,
): StreamCancelHint {
  const entry = getInFlightStreamRequest(sessionId, clientRequestId);
  return entry?.pendingCancelReason ?? 'user_aborted';
}
