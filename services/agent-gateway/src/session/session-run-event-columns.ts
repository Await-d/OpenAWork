/**
 * `session_run_events` 的列集合探测（一次性缓存）。
 *
 * 背景：这张表曾有四列「只写不读」的冗余列，删列（`ALTER TABLE ... DROP COLUMN`）
 * 是一次**整表重写**，必须与 `VACUUM` 合并在同一个维护窗口里做，因此代码发布与
 * DDL 执行在运维层面是两件事——中间会存在「新代码 + 老 schema」和「新代码 + 新
 * schema」两种状态。
 *
 * 若 `INSERT` 写死列清单，任一侧不同步就是启动即报 `no column named run_id`
 * （或反之，写入已删除的列）。本模块把「这四列是否还在」固化成一次进程内探测，
 * 让写入路径对两种 schema 都成立：
 *
 * - 列在 → 照旧写入（向前兼容，老库 + 新代码可直接跑）；
 * - 列已删 → 从 `INSERT` 中省略（新 schema 下不再写冗余列）。
 *
 * 语义边界（重要）：
 * - 这四列**从不被读取**，所以「省略写入」不丢任何被使用的数据。
 * - 探测在进程启动后第一次写入时发生一次，此后走缓存 —— 不要在热路径上重复
 *   `PRAGMA table_info`（它是同步调用，每 token 一次会平白增加开销）。
 * - 探测结果与 `db` 实例绑定：`connectDb()` 换库后必须失效缓存，故按 `WeakMap`
 *   挂在实例上（与本文件之外的 statement 缓存同一套约束）。
 */

import { db as defaultDb } from '../infra/db.js';

interface GatewayDbLike {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

/** 冗余列：全部只写不读，删列后仅影响 `INSERT` 的列清单。 */
export const SESSION_RUN_EVENT_REDUNDANT_COLUMNS = [
  'user_id',
  'created_at',
  'event_id',
  'run_id',
] as const;

export type SessionRunEventRedundantColumn = (typeof SESSION_RUN_EVENT_REDUNDANT_COLUMNS)[number];

export type SessionRunEventColumnPresence = Readonly<
  Record<SessionRunEventRedundantColumn, boolean>
>;

const presenceCache = new WeakMap<GatewayDbLike, SessionRunEventColumnPresence>();

/**
 * 失效当前库的探测缓存。
 *
 * 为什么需要显式失效：缓存按 `db` 实例挂在 `WeakMap` 上，而**同一个连接**在整个
 * 进程生命周期里就是同一个实例——`ALTER TABLE ... DROP COLUMN` 发生在同一连接上时
 * 缓存不会自然失效，写入会继续用旧列清单，报 `no column named user_id`。
 *
 * 真实触发场景：维护窗口后首次热重载 / 测试里模拟删列 / 运维脚本在同一进程内改
 * schema。生产上网关是停机后重启的（新进程 = 空缓存），但让缓存能显式失效
 * 成本极低、收益是「不会因为运行期 schema 变更而静默写挂」。
 */
export function invalidateSessionRunEventColumnPresence(database: GatewayDbLike = defaultDb): void {
  presenceCache.delete(database);
}

/** 探测（或取缓存）当前库的冗余列存在情况。 */
export function resolveSessionRunEventColumnPresence(
  database: GatewayDbLike = defaultDb,
): SessionRunEventColumnPresence {
  const cached = presenceCache.get(database);
  if (cached) return cached;

  const rows = database.prepare('PRAGMA table_info(session_run_events)').all() as Array<{
    name?: unknown;
  }>;
  const existing = new Set(
    rows.map((row) => (typeof row.name === 'string' ? row.name : '')).filter((name) => name !== ''),
  );
  const presence: Record<SessionRunEventRedundantColumn, boolean> = {
    user_id: existing.has('user_id'),
    created_at: existing.has('created_at'),
    event_id: existing.has('event_id'),
    run_id: existing.has('run_id'),
  };
  presenceCache.set(database, presence);
  return presence;
}

/**
 * 构造 `session_run_events` 的 INSERT 语句（按当前 schema 裁剪列清单与占位符）。
 *
 * 必写列固定为 `session_id / client_request_id / seq / event_type / occurred_at_ms /
 * payload_json` —— 这六列是全部读路径实际消费的列（见 `session-run-events.ts` 与
 * `session-run-event-replay.ts` 的 SELECT）。
 */
export function buildSessionRunEventInsertStatement(
  presence: SessionRunEventColumnPresence,
): string {
  const columns: string[] = ['session_id'];
  const placeholders: string[] = ['?'];
  if (presence.user_id) {
    columns.push('user_id');
    placeholders.push('?');
  }
  columns.push('client_request_id');
  placeholders.push('?');
  columns.push('seq');
  placeholders.push('?');
  columns.push('event_type');
  placeholders.push('?');
  if (presence.event_id) {
    columns.push('event_id');
    placeholders.push('?');
  }
  if (presence.run_id) {
    columns.push('run_id');
    placeholders.push('?');
  }
  columns.push('occurred_at_ms');
  placeholders.push('?');
  columns.push('payload_json');
  placeholders.push('?');
  if (presence.created_at) {
    columns.push('created_at');
    placeholders.push("datetime('now')");
  }
  return `INSERT INTO session_run_events (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`;
}
