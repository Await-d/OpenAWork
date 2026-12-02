import { sqliteGet, sqliteRun } from '../infra/db.js';

/**
 * 运行时线程心跳间隔。
 *
 * 为什么是 15s 而不是 5s：每一条心跳都是一次 `UPDATE session_runtime_threads`，而网关是
 * bun 单进程 + 同步 `bun:sqlite`。5s 的间隔意味着**每个运行中的会话每分钟 12 次写事务**，
 * 与 agent 回合的 run-event 写抢同一把 WAL 写锁——5 个并发会话就是每分钟 60 次纯心跳写。
 * 心跳只需要「证明进程还活着」，15s 的粒度对判定没有任何损失。
 */
export const SESSION_RUNTIME_THREAD_HEARTBEAT_MS = 15_000;

/**
 * 心跳超过该时长未更新，即视为「线程已死」（`hasFreshSessionRuntimeThread` 返回 false）。
 *
 * 与心跳的比例刻意保持 3:1 —— 容忍连续丢失 3 次心跳，比原先 5s/20s 的 4:1 略紧但绝对时长
 * 更长（45s vs 20s），因此**不会**因为一次 GC / 一次慢 SQL 就把活跃会话误判成无活跃信号
 * 而重置为 idle。代价是「进程被 SIGKILL 后卡在 running」的兜底恢复从 20s 延后到 45s
 * （`handoff/runner/watcher.ts` 与 team remediation 都读这个常量），属于可接受的兜底延迟。
 */
export const SESSION_RUNTIME_THREAD_STALE_AFTER_MS = 45_000;

interface SessionRuntimeThreadRow {
  client_request_id: string;
  heartbeat_at_ms: number;
  session_id: string;
  started_at_ms: number;
  user_id: string;
}

export interface FreshSessionRuntimeThreadInfo {
  clientRequestId: string;
  heartbeatAtMs: number;
  sessionId: string;
  startedAtMs: number;
  userId: string;
}

export function upsertSessionRuntimeThread(input: {
  clientRequestId: string;
  heartbeatAtMs?: number;
  sessionId: string;
  startedAtMs?: number;
  userId: string;
}): void {
  const startedAtMs = input.startedAtMs ?? Date.now();
  const heartbeatAtMs = input.heartbeatAtMs ?? startedAtMs;
  sqliteRun(
    `INSERT INTO session_runtime_threads
      (session_id, user_id, client_request_id, started_at_ms, heartbeat_at_ms, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))
     ON CONFLICT(session_id) DO UPDATE SET
       user_id = excluded.user_id,
       client_request_id = excluded.client_request_id,
       started_at_ms = excluded.started_at_ms,
       heartbeat_at_ms = excluded.heartbeat_at_ms,
       updated_at = datetime('now')`,
    [input.sessionId, input.userId, input.clientRequestId, startedAtMs, heartbeatAtMs],
  );
}

/**
 * 运行中会话的**活动心跳**阈值：`updated_at` 落后超过这个时长才补写一次。
 *
 * ## 为什么需要
 *
 * `sessions.updated_at` 只在「状态写入 / 元数据写入 / 标题生成」时推进。一轮里可能很长
 * 时间没有这些写入（单轮长时间流式输出、等上游首 token、长命令执行），于是**正在运行**
 * 的会话在列表里的「活跃时间」会停在起流那一刻，越走越旧——排序、最近活跃窗口、
 * 管理页 / 首页的相对时间都跟着失真。
 *
 * ## 为什么是 60s + 「落后才写」
 *
 * - 每条心跳都是一次 `UPDATE sessions`，而 `sessions` 上的触发器会给
 *   `gateway_revisions.sessions` **无条件 +1**（`infra/db.ts`）。revision 一变，
 *   侧栏的 `GET /sessions` 就拿不到 304，要重跑「读 N 行 + 逐会话 runtime reconcile +
 *   文件变更摘要 + 序列化」——这是全站最贵的读接口。**每 15s 推进一次会让 304 彻底失效**，
 *   所以这里刻意用 60s，把「运行中每拍 200」压到约 1/4。
 * - 「落后才写」用一条带 `WHERE updated_at < datetime('now', ?)` 的 UPDATE 完成，
 *   不需要先 SELECT；未命中条件时 SQLite 不更新行，触发器也就不会 bump revision。
 * - 60s 的陈旧上限对文案无感（运行中的行现在直接显示「进行中」，见
 *   `BaseSessionRow` 的 `running`），真正的收益是**排序与其它视图**不再脱节。
 */
export const SESSION_ACTIVITY_HEARTBEAT_MAX_STALE_MS = 60_000;

/**
 * 给**运行中**的会话补一次 `updated_at`（仅当它已落后超过阈值）。
 *
 * 契约：
 * - 只处理 `state_status = 'running'`：暂停 / 空闲不是活动，不该刷新时间；
 * - 幂等且廉价：未落后时 SQL 命中 0 行，不产生 revision bump；
 * - 调用方必须吞掉异常（心跳是 best-effort，失败不能影响回合）。
 */
export function touchRunningSessionActivity(input: { sessionId: string; userId: string }): void {
  const staleSeconds = Math.floor(SESSION_ACTIVITY_HEARTBEAT_MAX_STALE_MS / 1000);
  sqliteRun(
    `UPDATE sessions
        SET updated_at = datetime('now')
      WHERE id = ? AND user_id = ? AND state_status = 'running'
        AND updated_at < datetime('now', ?)`,
    [input.sessionId, input.userId, `-${staleSeconds} seconds`],
  );
}

export function touchSessionRuntimeThread(input: {
  clientRequestId: string;
  heartbeatAtMs?: number;
  sessionId: string;
  userId: string;
}): void {
  sqliteRun(
    `UPDATE session_runtime_threads
     SET heartbeat_at_ms = ?, updated_at = datetime('now')
     WHERE session_id = ? AND user_id = ? AND client_request_id = ?`,
    [input.heartbeatAtMs ?? Date.now(), input.sessionId, input.userId, input.clientRequestId],
  );
}

export function clearSessionRuntimeThread(input: {
  clientRequestId?: string;
  sessionId: string;
  userId: string;
}): void {
  if (input.clientRequestId) {
    sqliteRun(
      'DELETE FROM session_runtime_threads WHERE session_id = ? AND user_id = ? AND client_request_id = ?',
      [input.sessionId, input.userId, input.clientRequestId],
    );
    return;
  }

  sqliteRun('DELETE FROM session_runtime_threads WHERE session_id = ? AND user_id = ?', [
    input.sessionId,
    input.userId,
  ]);
}

/**
 * 只在确有残留行时才 DELETE —— 供**高频读路径**（`reconcileSessionStateStatus`）使用。
 *
 * 为什么不能直接调 `clearSessionRuntimeThread`：reconcile 以 1–3s 的频率被
 * `/status`、`/recovery`、`/sessions` 触发，而它清理的前提恰恰是「该会话已无活跃信号」
 * ——也就是说这批 DELETE 绝大多数命中 0 行。SQLite 的 DELETE 即使影响 0 行也要开写
 * 事务抢 WAL 写锁，而网关是 bun 单进程 + 同步 `bun:sqlite`
 * （`PRAGMA busy_timeout=5000`，见 `infra/db.ts`）：撞锁期间是**同步自旋**，整个事件
 * 循环连同所有在途 HTTP 请求一起冻结，最长可达 5s。工具权限挂起时前端有 1s 与 3s
 * 两条轮询持续走这条路径，是 `/status` 偶发挂起数秒的直接来源。
 *
 * 代价与收益：`session_id` 是主键（见 `infra/db.ts` 建表语句），前置 SELECT 走主键
 * seek，与一次普通点查同级。对外语义完全不变 —— 无行时 DELETE 本就是 no-op，有行时
 * 仍执行原语句。
 *
 * `stream.ts` / `stream-runtime.ts` 的 `finally` 刻意**不**走这个变体：那里清理的是
 * 本次 run 刚写入的行，低频且确有存在。
 */
export function clearSessionRuntimeThreadIfPresent(input: {
  sessionId: string;
  userId: string;
}): void {
  const existing = sqliteGet<SessionRuntimeThreadRow>(
    `SELECT session_id, user_id, client_request_id, started_at_ms, heartbeat_at_ms
       FROM session_runtime_threads
       WHERE session_id = ? AND user_id = ?
       LIMIT 1`,
    [input.sessionId, input.userId],
  );
  if (existing === undefined) {
    return;
  }

  clearSessionRuntimeThread(input);
}

function getSessionRuntimeThread(input: {
  sessionId: string;
  userId: string;
}): SessionRuntimeThreadRow | null {
  return (
    sqliteGet<SessionRuntimeThreadRow>(
      `SELECT session_id, user_id, client_request_id, started_at_ms, heartbeat_at_ms
       FROM session_runtime_threads
       WHERE session_id = ? AND user_id = ?
       LIMIT 1`,
      [input.sessionId, input.userId],
    ) ?? null
  );
}

export function getFreshSessionRuntimeThread(input: {
  nowMs?: number;
  sessionId: string;
  userId: string;
}): FreshSessionRuntimeThreadInfo | null {
  const thread = getSessionRuntimeThread({ sessionId: input.sessionId, userId: input.userId });
  if (!thread) {
    return null;
  }

  if (
    thread.heartbeat_at_ms <
    (input.nowMs ?? Date.now()) - SESSION_RUNTIME_THREAD_STALE_AFTER_MS
  ) {
    return null;
  }

  return {
    clientRequestId: thread.client_request_id,
    heartbeatAtMs: thread.heartbeat_at_ms,
    sessionId: thread.session_id,
    startedAtMs: thread.started_at_ms,
    userId: thread.user_id,
  };
}

export function hasFreshSessionRuntimeThread(input: {
  nowMs?: number;
  sessionId: string;
  userId: string;
}): boolean {
  return getFreshSessionRuntimeThread(input) !== null;
}
