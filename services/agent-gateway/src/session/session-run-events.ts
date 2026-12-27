import type { RunEvent, ToolCallObservabilityAnnotation } from '@openAwork/shared';
import { buildAssistantEventMessageContent } from './assistant-event-message.js';
import { deferCompactionWrite } from '../compaction/compaction-write-barrier.js';
import {
  sqliteAll,
  sqliteGet,
  sqliteRun,
  sqliteRunWithChanges,
  sqliteRunWithRowId,
  sqliteTransaction,
} from '../infra/db.js';
import { buildNotificationFromRunEvent } from './notification-store.js';
import { appendSessionMessageV2 as appendSessionMessage } from '../message/message-v2-adapter.js';
import { appendSessionEvent, translateRunEventToSessionEvent } from './session-entry-store.js';
import { isSqliteMalformedError } from '../infra/sqlite-error-utils.js';
import { getSessionOwnerUserId } from '../infra/session-owner-cache.js';
import { logGatewayError, logGatewayWarn } from '../infra/gateway-logger.js';
import { commitScopeEviction, noteScopeWrite, planScopeEviction } from './scope-recency-index.js';
import {
  buildSessionRunEventInsertStatement,
  resolveSessionRunEventColumnPresence,
} from './session-run-event-columns.js';
import { mergeAdjacentRunEventDeltas } from './run-event-delta-merge.js';

type RunEventHandler = (event: RunEvent, meta?: PublishRunEventMeta) => void;

const sessionHandlers = new Map<string, Set<RunEventHandler>>();

interface SessionRunEventRow {
  seq?: number | null;
  payload_json: string;
}

interface SessionRunEventSeqRow {
  max_seq: number | null;
}

export interface PublishRunEventMeta {
  clientRequestId?: string;
  seq?: number;
  rowId?: number;
  toolCallId?: string;
  observability?: ToolCallObservabilityAnnotation;
}

export interface PersistedRunEventMeta {
  seq: number | null;
  rowId: number | null;
}

/**
 * Per-session retention for the durable run-event replay log.
 *
 * `session_run_events` stores one row per emitted RunEvent — including every
 * `text_delta`, so a single streamed turn writes hundreds/thousands of rows.
 * Only *failed* runs clear their rows (clearRetryableFailedRequestArtifacts);
 * every successful run's deltas stay forever. Over a long-lived session that
 * is a monotonically growing, replay-critical table (the §0.36/§0.40/§0.42
 * retention family covers the other only-grows tables; this was the last one
 * on the hot streaming path without a bound).
 *
 * Rows are grouped into all-or-nothing replay scopes keyed by
 * `(session_id, client_request_id)`: the fast replay path
 * (replayPersistedAssistantResponse) reads an entire scope and replays it
 * verbatim, and when a scope is absent it transparently falls back to
 * reconstructing from `session_messages`. So pruning *whole older scopes*
 * only downgrades those turns from fast-replay to message-reconstruction —
 * no conversation data is lost — while truncating a scope's head would
 * corrupt replay. We therefore keep the N most-recently-active scopes per
 * session (ordered by each scope's max row id) and delete older complete
 * scopes wholesale. The in-flight run is always the newest scope, so it is
 * never touched as long as the cap is >= 1. NULL-`client_request_id` rows
 * (legacy / unscoped) are never pruned.
 */
const DEFAULT_SESSION_RUN_EVENT_MAX_SCOPES_PER_SESSION = 50;
/**
 * 每插入多少行才「考虑」一次 prune。
 *
 * 原值 200 对流式热路径来说太密：prune 是一条**同步** DELETE，要按会话聚合全部
 * scope 再删旧行，长会话上是数万到数十万行的扫描 + 三个索引的维护——执行期间
 * 事件循环完全停摆（实测 0.3~3.6s，正是 `event-loop-lag` 告警的来源之一）。
 * 保留策略只要求「有界」，不需要「插满 200 行立刻收缩」，故放宽到 2000 行。
 */
export const SESSION_RUN_EVENT_PRUNE_CHECK_INTERVAL = 2000;
/**
 * 两次 prune 之间的最小间隔。行数阈值之外再加一道时间闸：连续多个长回答各自
 * 攒够 2000 行时，不至于在几秒内连着做几次全量聚合删除。
 */
const SESSION_RUN_EVENT_PRUNE_MIN_INTERVAL_MS = 30_000;
let sessionRunEventPruneCheckInterval = SESSION_RUN_EVENT_PRUNE_CHECK_INTERVAL;
let sessionRunEventPruneMinIntervalMs = SESSION_RUN_EVENT_PRUNE_MIN_INTERVAL_MS;
let sessionRunEventLastPruneAtMs = 0;

let sessionRunEventRetentionOverride: number | null = null;
let sessionRunEventInsertsSincePrune = 0;
let sessionRunEventStoreDisabled = false;

function resolveSessionRunEventRetention(): number {
  if (sessionRunEventRetentionOverride !== null) {
    return sessionRunEventRetentionOverride;
  }
  const raw = globalThis.process?.env['OPENAWORK_SESSION_RUN_EVENT_MAX_SCOPES_PER_SESSION'];
  if (raw === undefined || raw === null || raw.trim() === '') {
    return DEFAULT_SESSION_RUN_EVENT_MAX_SCOPES_PER_SESSION;
  }
  const parsed = Number(raw);
  // Non-positive / NaN means "retention disabled", matching the env
  // dead-switch semantics of the sibling retention stores.
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 0;
  }
  return Math.floor(parsed);
}

/**
 * 该会话的 scope 列表，**由新到旧**（按各 scope 的最大行 id）。
 *
 * 仅在会话尚未被 `scope-recency-index` 播种时调用一次；命中
 * `idx_session_run_events_request_seq`，是索引有序的分组遍历，无临时 B-tree。
 */
function loadRunEventScopesNewestFirst(sessionId: string): string[] {
  const rows = sqliteAll<{ client_request_id: string }>(
    `SELECT client_request_id FROM (
       SELECT client_request_id, MAX(id) AS last_id
         FROM session_run_events
        WHERE session_id = ? AND client_request_id IS NOT NULL
        GROUP BY client_request_id
        ORDER BY last_id DESC
     )`,
    [sessionId],
  );
  return rows.map((row) => row.client_request_id);
}

function pruneSessionRunEventScopes(sessionId: string, maxScopes: number): number {
  // Keep the `maxScopes` most recently written scopes (order tracked in memory,
  // seeded from the DB on first use after a restart), delete every older
  // scope's rows wholesale. Scope = distinct non-null client_request_id.
  //
  // The old shape (`NOT IN (SELECT ... GROUP BY client_request_id)`) re-scanned
  // every row of the session on each prune — 2.3s of event-loop stall on a
  // 254k-row session. Evicting by explicit scope id keeps the cost proportional
  // to the rows actually deleted.
  const evicted = planScopeEviction(sessionId, maxScopes, () =>
    loadRunEventScopesNewestFirst(sessionId),
  );
  if (evicted.length === 0) return 0;
  let deletedRows = 0;
  sqliteTransaction(() => {
    for (const scopeId of evicted) {
      deletedRows += sqliteRunWithChanges(
        `DELETE FROM session_run_events WHERE session_id = ? AND client_request_id = ?`,
        [sessionId, scopeId],
      );
    }
  });
  commitScopeEviction(sessionId, evicted);
  return deletedRows;
}

function maybePruneSessionRunEvents(sessionId: string): void {
  if (sessionRunEventStoreDisabled) {
    return;
  }
  const limit = resolveSessionRunEventRetention();
  if (limit <= 0) {
    // Retention disabled: reset the counter so re-enabling later doesn't
    // trigger one giant catch-up prune.
    sessionRunEventInsertsSincePrune = 0;
    return;
  }
  sessionRunEventInsertsSincePrune += 1;
  if (sessionRunEventInsertsSincePrune < sessionRunEventPruneCheckInterval) {
    return;
  }
  const now = Date.now();
  if (
    sessionRunEventPruneMinIntervalMs > 0 &&
    now - sessionRunEventLastPruneAtMs < sessionRunEventPruneMinIntervalMs
  ) {
    // 未复位计数：窗口结束后下一行插入就会补做，不会无限推迟。
    return;
  }
  sessionRunEventInsertsSincePrune = 0;
  sessionRunEventLastPruneAtMs = now;
  try {
    pruneSessionRunEventScopes(sessionId, limit);
  } catch (error) {
    // A prune failure must never break run-event persistence or the live
    // stream. On DB corruption disable the prune path entirely, consistent
    // with the sibling retention stores.
    if (isSqliteMalformedError(error)) {
      sessionRunEventStoreDisabled = true;
      return;
    }
    logGatewayWarn(
      `[session-run-events] retention prune failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Test-only: override the per-session scope cap (null clears the override). */
export function __setSessionRunEventRetentionForTesting(
  limit: number | null,
  checkInterval?: number,
): void {
  sessionRunEventRetentionOverride = limit;
  const explicitInterval =
    typeof checkInterval === 'number' && checkInterval > 0 ? Math.floor(checkInterval) : null;
  sessionRunEventPruneCheckInterval = explicitInterval ?? SESSION_RUN_EVENT_PRUNE_CHECK_INTERVAL;
  // 显式给了检查间隔 = 测试要逐行验证收缩效果，时间闸会把它挡住，故一并关掉。
  sessionRunEventPruneMinIntervalMs =
    explicitInterval === null ? SESSION_RUN_EVENT_PRUNE_MIN_INTERVAL_MS : 0;
  sessionRunEventInsertsSincePrune = 0;
  sessionRunEventLastPruneAtMs = 0;
  sessionRunEventStoreDisabled = false;
}

/**
 * 存量回收入口，供 `session-retention-janitor.ts` 的周期性 sweep 使用。
 *
 * 为什么不复用 `maybePruneSessionRunEvents`：那个入口挂在**写路径**上，只对「刚被
 * 写入的会话」生效，于是一个不再被发消息的会话永远不收缩（参照库里 86% 的行集中在
 * 单个会话、攒到 149 个 scope，而上限是 50，正是这个缺口）。
 *
 * 语义与写路径 prune 完全一致：整段淘汰最旧的 scope，保留最新的 N 段。差别只有两点：
 * 1. 不依赖「该会话刚被写入」，可对静默会话直接调用；
 * 2. 返回真实删除行数，供 sweep 记账（日志 + 测试断言）。
 *
 * 单次淘汰段数仍受 `planScopeEviction` 的封顶（`MAX_EVICTIONS_PER_PRUNE`）约束，
 * 因此这里天生是「跨轮收敛」而不是「一口气删几十万行」——后者会把事件循环钉住，
 * 正是 `scope-recency-index.ts` 记录过的 2.2s 阻塞事故。
 */
export function pruneSessionRunEventsForJanitor(sessionId: string): number {
  if (sessionRunEventStoreDisabled) return 0;
  const limit = resolveSessionRunEventRetention();
  if (limit <= 0) return 0;
  return pruneSessionRunEventScopes(sessionId, limit);
}

// ─── Streaming write batching ───
//
// The hot path emits one RunEvent per upstream chunk (≈ per token). Giving
// every chunk its own implicit transaction makes SQLite the throughput
// limiter of the whole stream, so "delayable" delta chunks are buffered and
// flushed as one transaction (plus one broadcast pass) every
// `RUN_EVENT_FLUSH_INTERVAL_MS` or once `RUN_EVENT_FLUSH_BATCH_SIZE` chunks
// accumulate — whichever comes first.
//
// Ordering contract:
//   - Every synchronous write entry point (`publishSessionRunEvent`,
//     `persistSessionRunEventForRequest`) flushes the session's pending deltas
//     first, so a queued delta always lands before an event that causally
//     follows it. `seq` therefore stays ordered by occurrence.
//   - `seq` is reserved from an in-memory cursor per (session, request) that is
//     initialised from the DB and advanced by *every* writer (batched or not),
//     so the cursor handed to the client at enqueue time matches the seq the
//     row later receives.
//
// Durability trade-off: a crash can drop at most the last flush window of
// delta chunks. Those rows are a replay accelerator, not conversation state —
// the transcript itself is persisted when the round completes — so a small
// best-effort window is acceptable, matching the session_entry mirror.

const DELAYABLE_RUN_EVENT_TYPES: ReadonlySet<RunEvent['type']> = new Set<RunEvent['type']>([
  'text_delta',
  'thinking_delta',
  'tool_call_delta',
  'tool_progress',
  'terminal_output',
]);

export const RUN_EVENT_FLUSH_INTERVAL_MS = 50;
export const RUN_EVENT_FLUSH_BATCH_SIZE = 200;
const RUN_EVENT_SEQ_CURSOR_TTL_MS = 10 * 60 * 1000;
const RUN_EVENT_SEQ_CURSOR_SWEEP_THRESHOLD = 64;

interface SequencedRunEvent {
  event: RunEvent;
  meta: PublishRunEventMeta;
  sessionId: string;
  seq: number;
}

interface PendingRunEventQueue {
  queue: SequencedRunEvent[];
  timer: ReturnType<typeof setTimeout> | null;
}

interface RunEventSeqCursor {
  lastSeq: number;
  touchedAt: number;
}

const pendingRunEventQueues = new Map<string, PendingRunEventQueue>();
const runEventSeqCursors = new Map<string, RunEventSeqCursor>();

function buildRunEventQueueKey(sessionId: string, clientRequestId: string): string {
  return `${sessionId}\u0000${clientRequestId}`;
}

function noteRunEventSeq(sessionId: string, clientRequestId: string, seq: number): void {
  const key = buildRunEventQueueKey(sessionId, clientRequestId);
  const existing = runEventSeqCursors.get(key);
  runEventSeqCursors.set(key, {
    // Math.max: out-of-order writers must never rewind the cursor, or the
    // next reservation would reuse a seq the client has already seen.
    lastSeq: Math.max(existing?.lastSeq ?? 0, seq),
    touchedAt: Date.now(),
  });
}

function resolveRunEventSeqCursor(sessionId: string, clientRequestId: string): number {
  const existing = runEventSeqCursors.get(buildRunEventQueueKey(sessionId, clientRequestId));
  if (existing) return existing.lastSeq;
  // Backed by `idx_session_run_events_request_seq` (infra/db.ts).
  const row = sqliteGet<SessionRunEventSeqRow>(
    `SELECT MAX(seq) AS max_seq FROM session_run_events WHERE session_id = ? AND client_request_id = ?`,
    [sessionId, clientRequestId],
  );
  return row?.max_seq ?? 0;
}

function sweepRunEventSeqCursors(now = Date.now()): void {
  if (runEventSeqCursors.size <= RUN_EVENT_SEQ_CURSOR_SWEEP_THRESHOLD) return;
  for (const [key, cursor] of runEventSeqCursors) {
    if (now - cursor.touchedAt > RUN_EVENT_SEQ_CURSOR_TTL_MS) {
      runEventSeqCursors.delete(key);
    }
  }
}

/** Test-only: drop all batching state (queues, timers, seq cursors). */
export function __resetSessionRunEventBatchingForTesting(): void {
  for (const entry of pendingRunEventQueues.values()) {
    if (entry.timer !== null) clearTimeout(entry.timer);
  }
  pendingRunEventQueues.clear();
  runEventSeqCursors.clear();
}

/**
 * Reserve `seq` for a streamed chunk and queue it for the next batched flush.
 * Delayable delta types are buffered; everything else (bookends, tool
 * results, permissions, ...) flushes the queue and persists synchronously.
 * Returns the seq the row will carry (null when the event is unscoped).
 */
export function queueSessionRunEvent(
  sessionId: string,
  event: RunEvent,
  meta?: PublishRunEventMeta,
): { seq: number | null } {
  const clientRequestId =
    typeof meta?.clientRequestId === 'string' && meta.clientRequestId.length > 0
      ? meta.clientRequestId
      : null;

  if (!clientRequestId || !DELAYABLE_RUN_EVENT_TYPES.has(event.type)) {
    const persisted = publishSessionRunEvent(sessionId, event, meta);
    return { seq: persisted.seq };
  }

  const seq = resolveRunEventSeqCursor(sessionId, clientRequestId) + 1;
  noteRunEventSeq(sessionId, clientRequestId, seq);

  const key = buildRunEventQueueKey(sessionId, clientRequestId);
  const entry = pendingRunEventQueues.get(key) ?? { queue: [], timer: null };
  entry.queue.push({ event, meta: { ...(meta ?? {}), clientRequestId }, sessionId, seq });
  pendingRunEventQueues.set(key, entry);

  if (entry.queue.length >= RUN_EVENT_FLUSH_BATCH_SIZE) {
    flushPendingRunEventQueue(key);
  } else if (entry.timer === null) {
    const timer = setTimeout(() => {
      const current = pendingRunEventQueues.get(key);
      if (current) current.timer = null;
      flushPendingRunEventQueue(key);
    }, RUN_EVENT_FLUSH_INTERVAL_MS);
    // A pending flush must never keep the process alive on its own.
    const timerHandle = timer as unknown as { unref?: () => void };
    timerHandle.unref?.();
    entry.timer = timer;
  }

  return { seq };
}

/**
 * Flush queued deltas (one session, or every session when omitted) as a
 * single transaction. Safe to call when nothing is queued.
 */
export function flushSessionRunEventQueue(sessionId?: string): void {
  if (pendingRunEventQueues.size === 0) return;
  if (sessionId === undefined) {
    for (const key of [...pendingRunEventQueues.keys()]) {
      flushPendingRunEventQueue(key);
    }
    return;
  }
  const prefix = `${sessionId}\u0000`;
  for (const key of [...pendingRunEventQueues.keys()]) {
    if (key.startsWith(prefix)) flushPendingRunEventQueue(key);
  }
}

function flushPendingRunEventQueue(key: string): void {
  const entry = pendingRunEventQueues.get(key);
  if (!entry) return;
  if (entry.timer !== null) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  const queued = entry.queue.splice(0, entry.queue.length);
  pendingRunEventQueues.delete(key);
  sweepRunEventSeqCursors();
  if (queued.length === 0) return;

  // 落库前把「相邻且同合并键」的 delta 合成一帧（`tool_call_delta` 62% +
  // `thinking_delta` 32% 的行数来源）。三条硬约束见 run-event-delta-merge.ts：
  //   - 只合并相邻同键，中间夹别的事件就断开（累加顺序不变）；
  //   - 帧占组内第一条的 seq（客户端游标按值比较，跳号安全）；
  //   - 不碰 `text_delta`（首个 token 时间观测点）。
  //
  // **写库与广播必须用同一份合并结果**：`delivered` 是广播的唯一来源，若广播
  // 仍发原始碎片，客户端实时看到的 seq 就会与回放拿到的帧 seq 对不上。
  const items = mergeAdjacentRunEventDeltas(queued);

  const delivered: SequencedRunEvent[] = [];
  try {
    sqliteTransaction(() => {
      for (const item of items) {
        // `seq` was reserved at enqueue time so the client cursor and the
        // persisted row agree; persistRunEventRow picks it up from meta.
        const persisted = persistRunEventRow(item.sessionId, item.event, {
          ...item.meta,
          seq: item.seq,
        });
        delivered.push({
          ...item,
          seq: persisted.seq ?? item.seq,
          meta: {
            ...item.meta,
            seq: persisted.seq ?? item.seq,
            ...(persisted.rowId !== null ? { rowId: persisted.rowId } : {}),
          },
        });
      }
    });
  } catch (error) {
    // A batched flush runs off the timer, so there is no caller to rethrow to:
    // log and drop this batch. The seq cursor is intentionally NOT rewound —
    // reusing a seq the client already saw would make its dedupe drop new
    // events — so a failed flush leaves a gap instead of a duplicate.
    logGatewayError('[session-run-events] batched flush failed', {
      error: error instanceof Error ? error.message : String(error),
      key,
      queued: queued.length,
      merged: items.length,
    });
    return;
  }

  // Broadcast after persistence, mirroring publishSessionRunEvent's contract.
  for (const item of delivered) {
    broadcastPersistedSessionRunEvent(item.sessionId, item.event, item.meta);
  }
}

const PERSISTED_RUN_EVENT = Symbol('persistedRunEvent');

export function getRunEventRunId(event: RunEvent): string | null {
  const runId = Reflect.get(event, 'runId');
  return typeof runId === 'string' && runId.length > 0 ? runId : null;
}

function computeNextSeq(sessionId: string, clientRequestId: string): number {
  // Runs once per streamed chunk on the hot path — the MIN/MAX index
  // optimisation is what keeps it an index seek rather than a full scan.
  // Depends on `idx_session_run_events_request_seq` (infra/db.ts); do not
  // drop that index without replacing this query.
  const row = sqliteGet<SessionRunEventSeqRow>(
    `SELECT MAX(seq) AS max_seq FROM session_run_events WHERE session_id = ? AND client_request_id = ?`,
    [sessionId, clientRequestId],
  );
  return (row?.max_seq ?? 0) + 1;
}

function markPersisted(event: RunEvent): void {
  Object.defineProperty(event, PERSISTED_RUN_EVENT, {
    value: true,
    enumerable: false,
    configurable: true,
  });
}

export function hasPersistedRunEvent(event: RunEvent): boolean {
  return Boolean((event as unknown as Record<PropertyKey, unknown>)[PERSISTED_RUN_EVENT]);
}

function isForeignKeyConstraintError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (code === 'SQLITE_CONSTRAINT_FOREIGNKEY') return true;
  const message = 'message' in error ? (error as { message?: unknown }).message : undefined;
  return typeof message === 'string' && message.includes('FOREIGN KEY constraint failed');
}

function persistRunEventRow(
  sessionId: string,
  event: RunEvent,
  meta?: PublishRunEventMeta,
): { seq: number | null; rowId: number | null } {
  const userId = getSessionOwnerUserId(sessionId);
  const occurredAt = event.occurredAt ?? Date.now();
  const runId = getRunEventRunId(event);
  const seq =
    meta?.seq ??
    (typeof meta?.clientRequestId === 'string' && meta.clientRequestId.length > 0
      ? computeNextSeq(sessionId, meta.clientRequestId)
      : null);
  if (
    seq !== null &&
    typeof meta?.clientRequestId === 'string' &&
    meta.clientRequestId.length > 0
  ) {
    // Keep the reservation cursor in lock-step with sync writers so queued
    // chunks never reserve a seq that a synchronous write already used.
    noteRunEventSeq(sessionId, meta.clientRequestId, seq);
  }
  // INSERT 的列清单按当前 schema 裁剪：`user_id` / `created_at` / `event_id` /
  // `run_id` 四列只写不读，删列后必须从 INSERT 里省掉，否则报 no column named。
  // 见 session-run-event-columns.ts（一次性探测 + 缓存）。
  const columnPresence = resolveSessionRunEventColumnPresence();
  let rowId: number;
  try {
    rowId = sqliteRunWithRowId(buildSessionRunEventInsertStatement(columnPresence), [
      sessionId,
      ...(columnPresence.user_id ? [userId] : []),
      meta?.clientRequestId ?? null,
      seq,
      event.type,
      ...(columnPresence.event_id ? [event.eventId ?? null] : []),
      ...(columnPresence.run_id ? [runId] : []),
      occurredAt,
      JSON.stringify(event),
    ]);
  } catch (error) {
    if (isForeignKeyConstraintError(error)) {
      // 会话或用户记录已被删除（例如流式执行途中删除会话 / 用户记录被重建）：
      // 这是迟到事件，父行已不在，没有回放价值。与 `appendSessionEvent`
      // （session-entry-store.ts）对已删会话迟到事件的契约保持一致：静默丢弃，
      // 不写 mirror / 通知 / session_entry（它们同样会撞 FK），也不让异常冒泡——
      // bash 实时输出等调用方没有 catch，异常会变成 unhandledRejection。
      return { seq, rowId: null };
    }
    throw error;
  }
  // Feed the in-memory scope recency index (see scope-recency-index.ts): pruning
  // then evicts by scope id instead of re-scanning the whole session.
  noteScopeWrite(sessionId, meta?.clientRequestId);
  mirrorDisplayableRunEventAsMessage({ sessionId, userId, event, meta, occurredAt, seq });
  if (userId) {
    const notificationScope = meta?.clientRequestId ?? event.eventId ?? runId ?? event.type;
    buildNotificationFromRunEvent({
      event,
      id: `notification:${sessionId}:${event.type}:${notificationScope}:${seq ?? occurredAt}`,
      sessionId,
      userId,
    });

    // Phase 2.2: dual-write into the session_entry typed event log so
    // replaySessionEntries can reconstruct the conversation in opencode's
    // SessionEntry shape. Translation is opt-in per RunEvent type and
    // never throws — failures are isolated to keep the legacy run-event
    // pipeline's invariants untouched.
    try {
      const sessionEvent = translateRunEventToSessionEvent({
        event,
        fallbackEventId: event.eventId ?? null,
        fallbackTimestamp: occurredAt,
      });
      if (sessionEvent) {
        appendSessionEvent({
          sessionId,
          userId,
          clientRequestId: meta?.clientRequestId ?? null,
          event: sessionEvent,
        });
      }
    } catch {
      // Swallow — SessionEvent persistence is a best-effort mirror.
    }
  }
  markPersisted(event);
  // Bound the per-session replay log so a long-lived session's successful
  // runs don't accumulate delta rows without limit (see retention block).
  maybePruneSessionRunEvents(sessionId);
  return { seq, rowId };
}

function mirrorDisplayableRunEventAsMessage(input: {
  sessionId: string;
  userId: string | null;
  event: RunEvent;
  meta?: PublishRunEventMeta;
  occurredAt: number;
  seq: number | null;
}): void {
  if (!input.userId) {
    return;
  }

  const content = buildAssistantEventMessageContent(input.event);
  if (!content) {
    return;
  }

  const scope = { sessionId: input.sessionId, userId: input.userId };
  const clientRequestId = buildMirroredAssistantEventClientRequestId(input);
  const writeMirror = () => {
    appendSessionMessage({
      ...scope,
      role: 'assistant',
      clientRequestId,
      content,
      createdAt: input.occurredAt,
      replaceExisting: true,
    });
  };
  // 事件本身照常落库、广播；只有写入父会话历史的任务卡等待快照释放。
  if (
    input.event.type === 'task_update' &&
    deferCompactionWrite(scope, `mirror:${clientRequestId}`, writeMirror)
  ) {
    return;
  }
  writeMirror();
}

function buildMirroredAssistantEventClientRequestId(input: {
  event: RunEvent;
  meta?: PublishRunEventMeta;
  occurredAt: number;
  seq: number | null;
}): string {
  const runId = getRunEventRunId(input.event);
  // All phases of one compaction run (started/completed/failed) must replace
  // the same persisted assistant-event mirror. Event IDs are phase-specific,
  // so using them here creates duplicate transcript cards.
  if (input.event.type === 'compaction') {
    if (runId) {
      return `assistant_event:compaction:${runId}`;
    }
    if (typeof input.meta?.clientRequestId === 'string' && input.meta.clientRequestId.length > 0) {
      return `assistant_event:compaction:${input.meta.clientRequestId}`;
    }
  }

  if (typeof input.event.eventId === 'string' && input.event.eventId.length > 0) {
    return `assistant_event:${input.event.eventId}`;
  }

  if (typeof input.meta?.clientRequestId === 'string' && input.meta.clientRequestId.length > 0) {
    const suffix =
      typeof input.seq === 'number'
        ? `seq:${input.seq}`
        : runId
          ? `run:${runId}`
          : `at:${input.occurredAt}`;
    return `assistant_event:${input.meta.clientRequestId}:${suffix}:${input.event.type}`;
  }

  if (runId) {
    return `assistant_event:${runId}:${input.event.type}:${input.occurredAt}`;
  }

  return `assistant_event:${input.event.type}:${input.occurredAt}`;
}

export function subscribeSessionRunEvents(sessionId: string, handler: RunEventHandler): () => void {
  const handlers = sessionHandlers.get(sessionId) ?? new Set<RunEventHandler>();
  handlers.add(handler);
  sessionHandlers.set(sessionId, handlers);

  return () => {
    const current = sessionHandlers.get(sessionId);
    if (!current) return;
    current.delete(handler);
    if (current.size === 0) {
      sessionHandlers.delete(sessionId);
    }
  };
}

export function publishSessionRunEvent(
  sessionId: string,
  event: RunEvent,
  meta?: PublishRunEventMeta,
): PersistedRunEventMeta {
  // Queued stream deltas must land before the event that causally follows
  // them, so occurrence order and persisted (seq) order stay identical.
  flushSessionRunEventQueue(sessionId);
  const persisted = persistRunEventRow(sessionId, event, meta);
  const handlers = sessionHandlers.get(sessionId);
  if (!handlers) return persisted;
  // Forward the DB-assigned seq and rowId into the broadcast meta so subscribers
  // (notably the /stream/attach and /stream/multi-attach endpoints) can filter
  // and order live events even when the caller didn't provide a seq.
  const broadcastMeta: PublishRunEventMeta = {
    ...(meta ?? {}),
    ...(persisted.seq !== null && meta?.seq === undefined ? { seq: persisted.seq } : {}),
    ...(persisted.rowId !== null ? { rowId: persisted.rowId } : {}),
  };
  // Snapshot the subscriber set before dispatch. A handler may unsubscribe
  // itself (attach's terminal-event cleanup runs synchronously) or trigger a
  // new subscription mid-dispatch; iterating the live Set would otherwise
  // skip survivors or leak this event to a subscriber that joined this tick.
  for (const handler of [...handlers]) {
    notifyRunEventHandler({
      event,
      handler,
      meta: broadcastMeta,
      sessionId,
    });
  }
  return persisted;
}

export function broadcastPersistedSessionRunEvent(
  sessionId: string,
  event: RunEvent,
  meta?: PublishRunEventMeta,
): void {
  const handlers = sessionHandlers.get(sessionId);
  if (!handlers) return;
  // Snapshot before dispatch — see publishSessionRunEvent for rationale.
  for (const handler of [...handlers]) {
    notifyRunEventHandler({ event, handler, meta, sessionId });
  }
}

function notifyRunEventHandler(input: {
  event: RunEvent;
  handler: RunEventHandler;
  meta?: PublishRunEventMeta;
  sessionId: string;
}): void {
  try {
    input.handler(input.event, input.meta);
  } catch (error) {
    logGatewayError('session run event handler failed', {
      error: error instanceof Error ? error.message : String(error),
      eventType: input.event.type,
      sessionId: input.sessionId,
    });
  }
}

export function persistSessionRunEventForRequest(
  sessionId: string,
  event: RunEvent,
  meta?: PublishRunEventMeta,
): { seq: number | null; rowId: number | null } {
  // Same ordering contract as publishSessionRunEvent: pending deltas first.
  flushSessionRunEventQueue(sessionId);
  return persistRunEventRow(sessionId, event, meta);
}

export function listSessionRunEvents(sessionId: string): RunEvent[] {
  // Read-your-writes: pending batched deltas must be visible to a replay that
  // runs before the next timer flush.
  flushSessionRunEventQueue(sessionId);
  return sqliteAll<SessionRunEventRow>(
    `SELECT payload_json FROM session_run_events WHERE session_id = ? ORDER BY COALESCE(seq, 2147483647) ASC, occurred_at_ms ASC, id ASC`,
    [sessionId],
  ).flatMap((row) => {
    try {
      return [JSON.parse(row.payload_json) as RunEvent];
    } catch {
      return [];
    }
  });
}

/**
 * List recent session run events WITH their row id (as seq) and client_request_id.
 * Used by the multi-attach endpoint to replay recent events before going live.
 * Unlike listSessionRunEventsByRequestAfterSeq, this spans ALL clientRequestIds
 * for the session, ordered by row id (which approximates chronological order).
 */
export function listRecentSessionRunEventsWithMeta(input: {
  sessionId: string;
  afterRowId: number;
  limit: number;
}): Array<{ event: RunEvent; seq: number; clientRequestId: string | null }> {
  // Read-your-writes: attach replay must include deltas still sitting in the
  // batch queue, otherwise the reconnect would silently skip them.
  flushSessionRunEventQueue(input.sessionId);
  return sqliteAll<SessionRunEventRow & { id: number; client_request_id: string | null }>(
    `SELECT payload_json, id, client_request_id
     FROM session_run_events
     WHERE session_id = ? AND id > ?
     ORDER BY id ASC
     LIMIT ?`,
    [input.sessionId, input.afterRowId, input.limit],
  ).flatMap((row) => {
    if (typeof row.id !== 'number') {
      return [];
    }
    try {
      return [
        {
          event: JSON.parse(row.payload_json) as RunEvent,
          seq: row.id,
          clientRequestId: row.client_request_id,
        },
      ];
    } catch {
      return [];
    }
  });
}

export function listSessionRunEventsByRequest(input: {
  sessionId: string;
  clientRequestId: string;
}): RunEvent[] {
  flushSessionRunEventQueue(input.sessionId);
  return sqliteAll<SessionRunEventRow>(
    `SELECT payload_json
     FROM session_run_events
     WHERE session_id = ? AND client_request_id = ?
     ORDER BY COALESCE(seq, 2147483647) ASC, occurred_at_ms ASC, id ASC`,
    [input.sessionId, input.clientRequestId],
  ).flatMap((row) => {
    try {
      return [JSON.parse(row.payload_json) as RunEvent];
    } catch {
      return [];
    }
  });
}

/**
 * 只回当前 scope 的**尾部** `limit` 条事件（按 seq 升序返回）。
 *
 * 存在的理由：`listSessionRunEventsByRequest` 对一个 scope 无上限，而 scope 内的行数
 * 随这一轮 run 的时长只增不减（每个 delta chunk 一行）—— retention 只按 scope 保留
 * 最近 50 个，在飞 scope 永不清理。于是 `GET /sessions/:id/recovery` 这类被 2.5s 轮询
 * 的读接口，在会话活跃期的单次成本是 O(本轮已产生事件数)，且全部同步读+parse+回传。
 *
 * `ORDER BY seq DESC, id DESC` 直接逆序走 `idx_session_run_events_request_seq` 的第三
 * 列，无需临时排序；取出后在内存里翻回升序，调用方拿到的仍是可顺序 reduce 的序列。
 *
 * 注意：**不要**用它替代需要完整序列的调用方 —— `recoverActiveAssistantStream` 与
 * `buildChatRightPanelStateFromRunEvents` 都是累加 reduce（首个 `tool_call_delta` 的
 * input、`text += delta` 的前缀、`compaction` started/completed 配对都依赖开头），
 * 截断会让它们重建出残缺状态。仅供「只看最近若干条」的消费者使用。
 *
 * 第三条通道是 `listSessionRunEventsByRequestAfterSeq` + `/recovery?runEventAfterSeq=`：
 * 调用方（chat 页远端运行中的 1s 快照轮询）自己持有前缀，每拍只取 `seq > cursor` 的增量
 * 并由客户端拼回完整序列，单拍成本与 scope 已积累的规模无关。能维护前缀的完整序列消费者
 * 走这条；维护不了前缀的仍走全量（`listSessionRunEventsByRequest`）。
 */
export function listSessionRunEventsByRequestTail(input: {
  sessionId: string;
  clientRequestId: string;
  limit: number;
}): RunEvent[] {
  const limit = Math.floor(input.limit);
  if (!(limit > 0)) {
    return [];
  }
  // Read-your-writes: 与 listSessionRunEventsByRequest 同语义，尾部窗口也必须包含
  // 仍坐在批量队列里的 deltas，否则「最新 N 条」会漏掉刚落地的内容。
  flushSessionRunEventQueue(input.sessionId);
  const rows = sqliteAll<SessionRunEventRow>(
    `SELECT payload_json
     FROM session_run_events
     WHERE session_id = ? AND client_request_id = ?
     ORDER BY seq DESC, id DESC
     LIMIT ?`,
    [input.sessionId, input.clientRequestId, limit],
  );
  const events: RunEvent[] = [];
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (!row) {
      continue;
    }
    try {
      events.push(JSON.parse(row.payload_json) as RunEvent);
    } catch {
      continue;
    }
  }
  return events;
}

export interface PersistedSessionRunEvent {
  event: RunEvent;
  seq: number;
}

export function listSessionRunEventsByRequestAfterSeq(input: {
  sessionId: string;
  clientRequestId: string;
  afterSeq: number;
}): PersistedSessionRunEvent[] {
  // Read-your-writes: a reconnecting client replays from its cursor, so the
  // in-flight batch must be flushed before the replay window is computed.
  flushSessionRunEventQueue(input.sessionId);
  return sqliteAll<SessionRunEventRow>(
    `SELECT payload_json, seq
     FROM session_run_events
     WHERE session_id = ? AND client_request_id = ? AND COALESCE(seq, 0) > ?
     ORDER BY COALESCE(seq, 2147483647) ASC, occurred_at_ms ASC, id ASC`,
    [input.sessionId, input.clientRequestId, input.afterSeq],
  ).flatMap((row) => {
    if (typeof row.seq !== 'number') {
      return [];
    }

    try {
      return [{ event: JSON.parse(row.payload_json) as RunEvent, seq: row.seq }];
    } catch {
      return [];
    }
  });
}

/**
 * 读某会话某次请求的最新 run-event seq（客户端游标同步点）。
 *
 * `flush`（默认 true）保持 read-your-writes：调用方拿到值后**立刻**用它当 attach
 * 游标，因此队列里那批延迟 delta 必须先落库并被计入，否则游标会比真相小一截。
 *
 * 传 `flush: false` 的语义是「只要一个**安全下界**」：跳过队列刷写，直接读库里已
 * durable 的 `MAX(seq)`。代价是可能少算最近一个 flush 窗口（50ms）内的 delta，
 * 于是客户端 attach 时游标偏小、**重收**几条它已经见过的 seq —— 客户端本来就按 seq
 * 去重，重收幂等；而「少算」绝不会变成「跳过还没传的事件」。收益在于整条读路径
 * 不再开写事务：`flushSessionRunEventQueue` 是这条路线上唯一的写，而网关是单进程 +
 * 同步 `bun:sqlite`，它会和正在流式输出的回合抢同一把 WAL 写锁。
 *
 * 用在纯读端点上（`GET /sessions/:id/stream/active`）；attach 重放路径自己会 flush。
 */
export function getLatestSessionRunEventSeqByRequest(input: {
  flush?: boolean;
  sessionId: string;
  clientRequestId: string;
}): number {
  if (input.flush !== false) {
    flushSessionRunEventQueue(input.sessionId);
  }
  const row = sqliteGet<SessionRunEventSeqRow>(
    `SELECT MAX(seq) AS max_seq
     FROM session_run_events
     WHERE session_id = ? AND client_request_id = ?`,
    [input.sessionId, input.clientRequestId],
  );
  return row?.max_seq ?? 0;
}

export function deleteSessionRunEventsByRequest(input: {
  sessionId: string;
  clientRequestId: string;
}): void {
  // Flush first: a later timer flush would otherwise resurrect rows this call
  // just deleted.
  flushSessionRunEventQueue(input.sessionId);
  sqliteRun('DELETE FROM session_run_events WHERE session_id = ? AND client_request_id = ?', [
    input.sessionId,
    input.clientRequestId,
  ]);
  // The cursor must re-derive from the (now truncated) table, not from a stale
  // in-memory high-water mark.
  runEventSeqCursors.delete(buildRunEventQueueKey(input.sessionId, input.clientRequestId));
  // The scope has no rows left: drop it from the recency index so it stops
  // occupying one of the retained scope slots.
  commitScopeEviction(input.sessionId, [input.clientRequestId]);
}
