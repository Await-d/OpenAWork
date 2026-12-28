import { cleanUserFacingResultSummary, cleanUserFacingTaskTitle } from '@openAwork/shared';
import { sqliteAll, sqliteGet, sqliteRun } from '../../infra/db.js';
import { buildSqlitePlaceholders, chunkSqliteBindValues } from '../../infra/sqlite-batch.js';
import { listPendingHandoffs, type HandoffRecord } from '../store/handoff-store.js';

const DEFAULT_RUNNING_TOO_LONG_MS = 6 * 60 * 60 * 1000;

/** 每 tick 有界扫描的待执行记录条数（T-21，配合游标滚动推进）。 */
const PENDING_SCAN_BATCH = 50;

export interface PendingHandoffCursor {
  createdAt: string;
  id: string;
}

/**
 * 读取本 tick 的待执行批（T-21）。
 *
 * 从游标处向后取一批；若游标已到队尾（该位置之后没有 pending），回绕到队首重新开始，
 * 使被前一批阻塞的任务在后续 tick 仍有机会被看到。一批不足 `PENDING_SCAN_BATCH`
 * 说明已扫到队尾，游标复位，下一 tick 从队首开始。
 */
export function readPendingHandoffBatch(cursor: PendingHandoffCursor | null): {
  pending: HandoffRecord[];
  nextCursor: PendingHandoffCursor | null;
} {
  let pending = listPendingHandoffs(PENDING_SCAN_BATCH, cursor ?? undefined);
  if (pending.length === 0 && cursor) {
    pending = listPendingHandoffs(PENDING_SCAN_BATCH);
  }
  const last = pending.at(-1);
  const nextCursor =
    last && pending.length === PENDING_SCAN_BATCH
      ? { createdAt: last.createdAt, id: last.id }
      : null;
  return { pending, nextCursor };
}

export function resolveRunningTooLongMs(): number {
  const raw = globalThis.process?.env['OPENAWORK_HANDOFF_RUNNING_TOO_LONG_MS'];
  if (raw === undefined || raw.trim().length === 0) return DEFAULT_RUNNING_TOO_LONG_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_RUNNING_TOO_LONG_MS;
}

export function readHandoffTaskTitle(payload: unknown): string {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return '任务';
  const record = payload as Record<string, unknown>;
  for (const key of ['goal', 'taskTitle', 'title', 'rewrittenIntent', 'sourceIntent', 'summary']) {
    const value = record[key];
    if (typeof value === 'string') {
      const title = cleanUserFacingTaskTitle(value);
      if (title) return title;
    }
  }
  return '任务';
}

/**
 * 判断被重新 claim 的 handoff 是否能沿用上次的执行会话。
 *
 * 仅当 `to_session_id` 仍指向同一用户的现存会话时复用；正常失败重试
 * （retryFailedHandoff）会把 `to_session_id` 置空，因此不会命中。
 */
export function resolveRecoveredHandoffSession(record: HandoffRecord): string | null {
  if (!record.toSessionId) return null;
  const row = sqliteGet<{ id: string; user_id: string }>(
    `SELECT id, user_id FROM sessions WHERE id = ? LIMIT 1`,
    [record.toSessionId],
  );
  if (!row || row.user_id !== record.userId) return null;
  return row.id;
}

function readCompletedHandoffSummary(handoffId: string): string | null {
  const row = sqliteGet<{ result_json: string | null }>(
    `SELECT result_json FROM handoff_records WHERE id = ? LIMIT 1`,
    [handoffId],
  );
  if (!row?.result_json) return null;
  try {
    const parsed = JSON.parse(row.result_json) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const summary = (parsed as Record<string, unknown>)['summary'];
    return cleanUserFacingResultSummary(summary);
  } catch {
    return null;
  }
}

export function formatCompletedMessage(input: {
  handoffId: string;
  toRoleLayer: string;
  payload: unknown;
}): string {
  const title = readHandoffTaskTitle(input.payload);
  const result = readCompletedHandoffSummary(input.handoffId);
  const prefix = input.toRoleLayer === 'reviewer' ? '评审已完成' : '已完成';
  if (result && result !== title && !title.includes(result)) {
    return `✅ ${prefix}：${title}\n${result}`;
  }
  return `✅ ${prefix}：${title}`;
}

export interface AssignedMemberSessionSummary {
  id?: string;
  personaKey?: string;
  displayName?: string;
}

export interface PendingHandoffDependencyState {
  reason?: string;
  status: 'cancelled' | 'failed' | 'ready' | 'waiting';
}

export function readAssignedMemberSessionSummary(
  payload: unknown,
): AssignedMemberSessionSummary | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return null;
  }
  const assignedMember = (payload as Record<string, unknown>)['assignedMember'];
  if (
    typeof assignedMember !== 'object' ||
    assignedMember === null ||
    Array.isArray(assignedMember)
  ) {
    return null;
  }
  const record = assignedMember as Record<string, unknown>;
  const id = typeof record['id'] === 'string' && record['id'].trim() ? record['id'].trim() : null;
  const personaKey =
    typeof record['personaKey'] === 'string' && record['personaKey'].trim()
      ? record['personaKey'].trim()
      : null;
  const displayName =
    typeof record['displayName'] === 'string' && record['displayName'].trim()
      ? record['displayName'].trim()
      : null;
  if (!id && !personaKey && !displayName) {
    return null;
  }
  return {
    ...(id ? { id } : {}),
    ...(personaKey ? { personaKey } : {}),
    ...(displayName ? { displayName } : {}),
  };
}

function readDependencyHandoffIds(payload: unknown): string[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return [];
  }
  const raw = (payload as Record<string, unknown>)['dependencyHandoffIds'];
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  );
}

export function evaluatePendingHandoffDependencies(
  record: HandoffRecord,
): PendingHandoffDependencyState {
  const dependencyHandoffIds = readDependencyHandoffIds(record.payload);
  if (dependencyHandoffIds.length === 0) {
    return { status: 'ready' };
  }

  const byId = new Map<string, { id: string; state: string; failure_reason: string | null }>();
  for (const batchIds of chunkSqliteBindValues(dependencyHandoffIds, 1)) {
    const rows = sqliteAll<{ id: string; state: string; failure_reason: string | null }>(
      `SELECT id, state, failure_reason
         FROM handoff_records
        WHERE user_id = ?
          AND id IN (${buildSqlitePlaceholders(batchIds.length)})`,
      [record.userId, ...batchIds],
    );
    for (const row of rows) {
      if (!byId.has(row.id)) {
        byId.set(row.id, row);
      }
    }
  }

  for (const dependencyHandoffId of dependencyHandoffIds) {
    const row = byId.get(dependencyHandoffId);
    if (!row) {
      return {
        status: 'failed',
        reason: `dependency-missing:${dependencyHandoffId}`,
      };
    }
    if (row.state === 'completed') {
      continue;
    }
    if (row.state === 'cancelled') {
      return {
        status: 'cancelled',
        reason: `dependency-cancelled:${dependencyHandoffId}${
          row.failure_reason ? `:${row.failure_reason}` : ''
        }`,
      };
    }
    if (row.state === 'failed') {
      return {
        status: 'failed',
        reason: `dependency-failed:${dependencyHandoffId}${
          row.failure_reason ? `:${row.failure_reason}` : ''
        }`,
      };
    }
    return { status: 'waiting' };
  }

  return { status: 'ready' };
}

export function failPendingHandoffDueToDependency(record: HandoffRecord, reason: string): boolean {
  sqliteRun(
    `UPDATE handoff_records
        SET state = 'failed',
            failure_reason = ?,
            completed_at = datetime('now'),
            updated_at = datetime('now')
      WHERE id = ? AND state = 'pending' AND paused = 0`,
    [reason, record.id],
  );
  const updated = sqliteGet<{ state: string }>(
    `SELECT state FROM handoff_records WHERE id = ? LIMIT 1`,
    [record.id],
  );
  return updated?.state === 'failed';
}

/**
 * 上游 handoff 被主动取消时，后继 pending 也应随链接取消（而不是记为 failed）：
 * 「依赖被取消」不是执行失败，记 failed 会让旧链路失败持续污染 health / 可重试队列。
 */
export function cancelPendingHandoffDueToDependency(
  record: HandoffRecord,
  reason: string,
): boolean {
  sqliteRun(
    `UPDATE handoff_records
        SET state = 'cancelled',
            failure_reason = ?,
            completed_at = datetime('now'),
            updated_at = datetime('now')
      WHERE id = ? AND state = 'pending' AND paused = 0`,
    [reason, record.id],
  );
  const updated = sqliteGet<{ state: string }>(
    `SELECT state FROM handoff_records WHERE id = ? LIMIT 1`,
    [record.id],
  );
  return updated?.state === 'cancelled';
}
