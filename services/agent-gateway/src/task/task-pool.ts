/**
 * P1 任务池（只读聚合）。
 *
 * 把三处已经存在、但各自独立的执行记录投影成同一种 `TaskPoolItem`：
 * - `handoff_records`：分层交接（含 dispatch_package 的 goal / ownedPaths / dependsOn）
 * - `dispatches`：个人派工单（文档分析批处理）
 * - `task_jobs` + `sessions`：后台子代理
 *
 * **只读、不新建表、不双写**。分页游标是 `(updatedAtMs, kind, id)` 的降序
 * 复合键：三张表的 id 各自唯一但跨表可能撞车（理论上），游标必须带 kind。
 */

import { sqliteAll, sqliteGet } from '../infra/db.js';
import { resolveDispatchSummaryStatus } from '../dispatch/dispatch-store.js';

export const TASK_POOL_KINDS = ['handoff', 'dispatch', 'subagent'] as const;
export type TaskPoolKind = (typeof TASK_POOL_KINDS)[number];

export const TASK_POOL_STATUS_BUCKETS = [
  'pending',
  'running',
  'blocked',
  'completed',
  'failed',
  'cancelled',
] as const;
export type TaskPoolStatusBucket = (typeof TASK_POOL_STATUS_BUCKETS)[number];

export interface TaskPoolItem {
  /** 源记录 id（不是全局唯一，跨 kind 比较时必须带 kind）。 */
  id: string;
  kind: TaskPoolKind;
  title: string;
  status: TaskPoolStatusBucket;
  rawStatus: string;
  /** 跳转目标会话：handoff 的目标/来源、dispatch 的来源会话、subagent 的子会话。 */
  sessionId: string | null;
  /** 上级/来源会话：handoff 的 from、subagent 的父会话。 */
  parentSessionId: string | null;
  dependsOn: string[];
  ownedPaths: string[];
  updatedAt: string;
  updatedAtMs: number;
  resultPreview?: string;
}

export interface TaskPoolCursor {
  updatedAtMs: number;
  kind: TaskPoolKind;
  id: string;
}

export interface ListTaskPoolInput {
  userId: string;
  limit: number;
  cursor?: TaskPoolCursor;
  kind?: TaskPoolKind;
  status?: TaskPoolStatusBucket;
}

export interface ListTaskPoolResult {
  items: TaskPoolItem[];
  nextCursor: string | null;
}

const DEFAULT_RESULT_PREVIEW_CHARS = 240;

export function compareTaskPoolItems(
  left: Pick<TaskPoolItem, 'id' | 'kind' | 'updatedAtMs'>,
  right: Pick<TaskPoolItem, 'id' | 'kind' | 'updatedAtMs'>,
): number {
  return (
    right.updatedAtMs - left.updatedAtMs ||
    right.kind.localeCompare(left.kind) ||
    right.id.localeCompare(left.id)
  );
}

export function encodeTaskPoolCursor(cursor: TaskPoolCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeTaskPoolCursor(text: string): TaskPoolCursor | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    const updatedAtMs = record['updatedAtMs'];
    const kind = record['kind'];
    const id = record['id'];
    if (
      typeof updatedAtMs !== 'number' ||
      !Number.isFinite(updatedAtMs) ||
      updatedAtMs < 0 ||
      (kind !== 'handoff' && kind !== 'dispatch' && kind !== 'subagent') ||
      typeof id !== 'string' ||
      id.length === 0
    ) {
      return null;
    }
    return { id, kind, updatedAtMs };
  } catch {
    return null;
  }
}

export function mapHandoffStatus(state: string, paused: boolean): TaskPoolStatusBucket {
  if (paused && state !== 'completed' && state !== 'failed' && state !== 'cancelled') {
    return 'blocked';
  }
  if (state === 'claimed' || state === 'running') return 'running';
  if (state === 'completed') return 'completed';
  if (state === 'failed') return 'failed';
  if (state === 'cancelled') return 'cancelled';
  return 'pending';
}

export function mapDispatchStatus(status: string): TaskPoolStatusBucket {
  if (status === 'running' || status === 'partial') return 'running';
  if (status === 'queued' || status === 'draft') return 'pending';
  if (status === 'succeeded') return 'completed';
  if (status === 'failed' || status === 'interrupted') return 'failed';
  if (status === 'cancelled') return 'cancelled';
  return 'pending';
}

export function mapSubagentStatus(status: string): TaskPoolStatusBucket {
  if (status === 'running') return 'running';
  if (status === 'completed') return 'completed';
  if (status === 'error') return 'failed';
  if (status === 'cancelled') return 'cancelled';
  return 'pending';
}

function truncate(text: string, maxChars = DEFAULT_RESULT_PREVIEW_CHARS): string {
  const trimmed = text.trim();
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars - 1)}…` : trimmed;
}

function parseRecord(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    : [];
}

function pickHandoffTitle(payload: Record<string, unknown> | null, fallback: string): string {
  if (payload) {
    for (const key of [
      'goal',
      'taskTitle',
      'title',
      'sourceIntent',
      'rewrittenIntent',
      'description',
    ]) {
      const value = payload[key];
      if (typeof value === 'string' && value.trim().length > 0) {
        return truncate(value, 200);
      }
    }
  }
  return fallback;
}

interface HandoffPoolRow {
  id: string;
  from_session_id: string;
  from_role_layer: string;
  to_role_layer: string;
  to_session_id: string | null;
  payload_json: string;
  state: string;
  paused: number;
  failure_reason: string | null;
  updated_at_ms: number;
}

function cursorFilterFor(
  msExpression: string,
  kind: TaskPoolKind,
  cursor: TaskPoolCursor | undefined,
): { params: Array<number | string>; sql: string } {
  if (!cursor) {
    return { params: [], sql: '' };
  }
  if (kind < cursor.kind) {
    return { params: [cursor.updatedAtMs], sql: ` AND ${msExpression} <= ?` };
  }
  if (kind > cursor.kind) {
    return { params: [cursor.updatedAtMs], sql: ` AND ${msExpression} < ?` };
  }
  return {
    params: [cursor.updatedAtMs, cursor.updatedAtMs, cursor.id],
    sql: ` AND (${msExpression} < ? OR (${msExpression} = ? AND id < ?))`,
  };
}

function listHandoffItems(input: {
  userId: string;
  limit: number;
  cursor?: TaskPoolCursor;
}): TaskPoolItem[] {
  const cursor = cursorFilterFor(
    "CAST(strftime('%s', updated_at) AS INTEGER) * 1000",
    'handoff',
    input.cursor,
  );
  const rows = sqliteAll<HandoffPoolRow>(
    `SELECT id, from_session_id, from_role_layer, to_role_layer, to_session_id, payload_json,
            state, paused, failure_reason,
            CAST(strftime('%s', updated_at) AS INTEGER) * 1000 AS updated_at_ms
     FROM handoff_records
     WHERE user_id = ?${cursor.sql}
     ORDER BY updated_at DESC, id DESC
     LIMIT ?`,
    [input.userId, ...cursor.params, input.limit],
  );
  return rows.map((row) => {
    const payload = parseRecord(row.payload_json);
    const paused = Boolean(row.paused);
    const updatedAtMs = Number(row.updated_at_ms) || 0;
    return {
      dependsOn: [
        ...readStringArray(payload?.['dependsOn']),
        ...readStringArray(payload?.['dependencyHandoffIds']),
      ],
      id: row.id,
      kind: 'handoff',
      ownedPaths: readStringArray(payload?.['ownedPaths']),
      parentSessionId: row.from_session_id,
      ...(row.failure_reason ? { resultPreview: truncate(row.failure_reason) } : {}),
      rawStatus: paused ? 'paused' : row.state,
      sessionId: row.to_session_id ?? row.from_session_id,
      status: mapHandoffStatus(row.state, paused),
      title: pickHandoffTitle(payload, `${row.from_role_layer} → ${row.to_role_layer}`),
      updatedAt: new Date(updatedAtMs).toISOString(),
      updatedAtMs,
    };
  });
}

interface DispatchPoolRow {
  id: string;
  title: string;
  request: string;
  excerpt: string;
  origin_session_id: string | null;
  confirmed_at: number | null;
  updated_at: number;
}

function listDispatchItems(input: {
  userId: string;
  limit: number;
  cursor?: TaskPoolCursor;
}): TaskPoolItem[] {
  const cursor = cursorFilterFor('updated_at', 'dispatch', input.cursor);
  const rows = sqliteAll<DispatchPoolRow>(
    `SELECT id, title, request, excerpt, origin_session_id, confirmed_at, updated_at
     FROM dispatches
     WHERE owner_user_id = ?${cursor.sql}
     ORDER BY updated_at DESC, id DESC
     LIMIT ?`,
    [input.userId, ...cursor.params, input.limit],
  );
  if (rows.length === 0) {
    return [];
  }
  const placeholders = rows.map(() => '?').join(', ');
  const attemptRows = sqliteAll<{ dispatchId: string; status: string }>(
    `SELECT i.dispatch_id AS dispatchId, a.status AS status
     FROM dispatch_items i
     JOIN dispatch_attempts a ON a.id = (
       SELECT id FROM dispatch_attempts WHERE item_id = i.id ORDER BY number DESC LIMIT 1
     )
     WHERE i.dispatch_id IN (${placeholders})`,
    rows.map((row) => row.id),
  );
  const statusesByDispatch = new Map<string, string[]>();
  for (const attempt of attemptRows) {
    const list = statusesByDispatch.get(attempt.dispatchId) ?? [];
    list.push(attempt.status);
    statusesByDispatch.set(attempt.dispatchId, list);
  }
  return rows.map((row) => {
    const summary = resolveDispatchSummaryStatus({
      confirmedAt: row.confirmed_at,
      statuses: statusesByDispatch.get(row.id) ?? [],
    });
    const updatedAtMs = Number(row.updated_at) || 0;
    const preview = row.excerpt.trim() || row.request.trim();
    return {
      dependsOn: [],
      id: row.id,
      kind: 'dispatch',
      ownedPaths: [],
      parentSessionId: null,
      ...(preview ? { resultPreview: truncate(preview) } : {}),
      rawStatus: summary.status,
      sessionId: row.origin_session_id,
      status: mapDispatchStatus(summary.status),
      title: row.title,
      updatedAt: new Date(updatedAtMs).toISOString(),
      updatedAtMs,
    };
  });
}

interface SubagentPoolRow {
  id: string;
  status: string;
  output: string | null;
  error: string | null;
  recovery_json: string;
  session_title: string | null;
  updated_at_ms: number;
}

function listSubagentItems(input: {
  userId: string;
  limit: number;
  cursor?: TaskPoolCursor;
}): TaskPoolItem[] {
  const cursor = cursorFilterFor(
    "CAST(strftime('%s', t.updated_at) AS INTEGER) * 1000",
    'subagent',
    input.cursor,
  );
  const rows = sqliteAll<SubagentPoolRow>(
    `SELECT t.id, t.status, t.output, t.error, t.recovery_json,
            s.title AS session_title,
            CAST(strftime('%s', t.updated_at) AS INTEGER) * 1000 AS updated_at_ms
     FROM task_jobs t
     JOIN sessions s ON s.id = t.id
     WHERE s.user_id = ?${cursor.sql}
     ORDER BY t.updated_at DESC, t.id DESC
     LIMIT ?`,
    [input.userId, ...cursor.params, input.limit],
  );
  return rows.map((row) => {
    const recovery = parseRecord(row.recovery_json);
    const description =
      typeof recovery?.['description'] === 'string' ? recovery['description'].trim() : '';
    const sessionTitle = row.session_title?.trim() ?? '';
    const agent = typeof recovery?.['agent'] === 'string' ? recovery['agent'] : null;
    const title =
      description ||
      sessionTitle ||
      (agent ? `子代理（${agent}）${row.id.slice(0, 8)}` : `子代理 ${row.id.slice(0, 8)}`);
    const parentSessionId =
      typeof recovery?.['parentSessionId'] === 'string' ? recovery['parentSessionId'] : null;
    const childSessionId =
      typeof recovery?.['childSessionId'] === 'string' ? recovery['childSessionId'] : row.id;
    const updatedAtMs = Number(row.updated_at_ms) || 0;
    const preview = row.error?.trim() || row.output?.trim() || '';
    return {
      dependsOn: [],
      id: row.id,
      kind: 'subagent',
      ownedPaths: [],
      parentSessionId,
      ...(preview ? { resultPreview: truncate(preview) } : {}),
      rawStatus: row.status,
      sessionId: childSessionId,
      status: mapSubagentStatus(row.status),
      title: truncate(title, 200),
      updatedAt: new Date(updatedAtMs).toISOString(),
      updatedAtMs,
    };
  });
}

export function listTaskPool(input: ListTaskPoolInput): ListTaskPoolResult {
  const limit = Math.min(100, Math.max(1, Math.floor(input.limit)));
  // 过滤（kind/status）发生在合并后：每个来源多取一些，避免过滤后页面过短。
  const fetchLimit = (limit + 1) * 3;
  const items: TaskPoolItem[] = [];
  if (input.kind === undefined || input.kind === 'handoff') {
    items.push(
      ...listHandoffItems({ cursor: input.cursor, limit: fetchLimit, userId: input.userId }),
    );
  }
  if (input.kind === undefined || input.kind === 'dispatch') {
    items.push(
      ...listDispatchItems({ cursor: input.cursor, limit: fetchLimit, userId: input.userId }),
    );
  }
  if (input.kind === undefined || input.kind === 'subagent') {
    items.push(
      ...listSubagentItems({ cursor: input.cursor, limit: fetchLimit, userId: input.userId }),
    );
  }

  const filtered = items
    .filter((item) => input.status === undefined || item.status === input.status)
    .sort(compareTaskPoolItems);
  const page = filtered.slice(0, limit);
  const hasMore = filtered.length > limit;
  const last = page.at(-1);
  return {
    items: page,
    nextCursor:
      hasMore && last
        ? encodeTaskPoolCursor({
            id: last.id,
            kind: last.kind,
            updatedAtMs: last.updatedAtMs,
          })
        : null,
  };
}

/**
 * 仅供测试 / 诊断：按用户统计任务池各来源的数量（不拉明细）。
 */
export function countTaskPoolSources(userId: string): Record<TaskPoolKind, number> {
  const handoff = sqliteGet<{ count: number }>(
    'SELECT COUNT(*) AS count FROM handoff_records WHERE user_id = ?',
    [userId],
  );
  const dispatch = sqliteGet<{ count: number }>(
    'SELECT COUNT(*) AS count FROM dispatches WHERE owner_user_id = ?',
    [userId],
  );
  const subagent = sqliteGet<{ count: number }>(
    `SELECT COUNT(*) AS count FROM task_jobs t JOIN sessions s ON s.id = t.id WHERE s.user_id = ?`,
    [userId],
  );
  return {
    dispatch: Number(dispatch?.count ?? 0),
    handoff: Number(handoff?.count ?? 0),
    subagent: Number(subagent?.count ?? 0),
  };
}
