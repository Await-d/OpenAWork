/**
 * V2 Message Store — opencode-style Session → Message → Part storage.
 *
 * Key design:
 * - Message and Part are separate rows, not a single content_json blob
 * - All mutations go through SyncEvent → Projector (event sourcing)
 * - Tool state machine: pending → running → completed/error
 * - Part-level incremental updates via updatePartDelta
 * - Idempotent upsert via ON CONFLICT DO UPDATE
 */

import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { sqliteAll, sqliteGet, sqliteRun } from '../infra/db.js';
import { getSessionOwnerUserId } from '../infra/session-owner-cache.js';
import { buildSqlitePlaceholders, chunkSqliteBindValues } from '../infra/sqlite-batch.js';
import {
  type MessageID,
  type PartID,
  type MessageInfo,
  type MessagePart,
  type MessageWithParts,
  type MessageV2Row,
  type PartV2Row,
  type ToolPart,
  type ToolStatePending,
  type ToolStateRunning,
  type ToolStateCompleted,
  type ToolStateError,
  type AssistantErrorObject,
  tryMessageInfoFromRow,
  tryPartFromRow,
  type PageResult,
  type MessageCursor,
} from './message-v2-schema.js';
import { buildUiToolPartReadState } from '../tools/tool-state-read-model.js';
import {
  normalizeToolResultOutputForStorage,
  stringifyToolResultOutput,
} from '../tools/tool-result-contract.js';
import { emitEvent, MessageEvents } from '../session/sync-event.js';
import { appendSessionEvent } from '../session/session-entry-store.js';
import { makeSessionEventId } from '../session/session-event.js';
// Side-effect import: registers the message/part projectors that translate
// the events emitted below into INSERT/UPDATE/DELETE on message_v2/part_v2.
// Without this the unified SyncEvent write path would silently no-op.
import './message-v2-projectors.js';
import { COMPACTION_BOUNDARY_USER_TEXT } from '../compaction/compaction-marker.js';

// ─── Corrupt-row-tolerant row mappers ───
// Map DB rows to the read model while skipping any row whose `data` column is
// corrupt JSON, so a single bad row can't throw and make an entire page /
// session of messages unreadable. See `try*FromRow` in message-v2-schema.ts.
function mapMessageInfoRows(rows: MessageV2Row[]): MessageInfo[] {
  const out: MessageInfo[] = [];
  for (const row of rows) {
    const info = tryMessageInfoFromRow(row);
    if (info) out.push(info);
  }
  return out;
}

function mapPartRows(rows: PartV2Row[]): MessagePart[] {
  const out: MessagePart[] = [];
  for (const row of rows) {
    const part = tryPartFromRow(row);
    if (part) out.push(part);
  }
  return out;
}

// SQLite's variable cap differs by runtime/build. Keep a conservative ceiling
// so large transcripts remain readable across Bun / node:sqlite variants.
const MAX_SQLITE_BIND_PARAMS = 900;
const PART_QUERY_MESSAGE_ID_BATCH_SIZE = MAX_SQLITE_BIND_PARAMS - 1;

/**
 * 按消息 id 批量取 part 行（`message_id, id` 升序 = 每个消息内的 part 顺序）。
 *
 * 分片是为了避开 SQLite 的绑定参数上限；调用方的 id 列表可能上千。导出给适配层复用，
 * 避免「按 id 取 part」在网关里出现第二份实现（两处一旦分片策略或排序不一致，读出来的
 * 消息正文顺序就会随调用来源变化）。
 */
export function listPartRowsByMessageIds(
  sessionId: string,
  messageIds: readonly MessageID[],
): PartV2Row[] {
  if (messageIds.length === 0) return [];

  const rows: PartV2Row[] = [];
  for (let start = 0; start < messageIds.length; start += PART_QUERY_MESSAGE_ID_BATCH_SIZE) {
    const batchIds = messageIds.slice(start, start + PART_QUERY_MESSAGE_ID_BATCH_SIZE);
    const placeholders = batchIds.map(() => '?').join(',');
    rows.push(
      ...sqliteAll<PartV2Row>(
        `SELECT * FROM part_v2 WHERE session_id = ? AND message_id IN (${placeholders}) ORDER BY message_id, id ASC`,
        [sessionId, ...batchIds],
      ),
    );
  }
  return rows;
}

/**
 * 合作式读取 part 行：按 `octet_length(data)` 预算分批取正文，批间让出事件循环。
 *
 * 背景：`/recovery` 会为会话树上的每个会话读取末尾若干轮消息，工具输入/输出
 * 单条可达数百 KB（实测 22 个会话的树一次恢复要读 75 MB `part_v2.data`）。
 * 原实现一次性把整批消息的 part 全部读进内存再解析，冷页时在同步 `bun:sqlite`
 * 上直接阻塞事件循环 1 秒以上（SSE 心跳、`/status`、首 token 全部排队）。
 *
 * 先查轻量元信息（`octet_length(data)` 不读正文），再按字节预算分批按主键取
 * 正文；每批后 `setImmediate` 让出。返回顺序与 `listPartRowsByMessageIds` 完全一致。
 */
const PART_FETCH_BYTE_BUDGET = 512 * 1024;

export async function listPartRowsByMessageIdsCooperative(
  sessionId: string,
  messageIds: readonly MessageID[],
): Promise<PartV2Row[]> {
  if (messageIds.length === 0) return [];

  const rows: PartV2Row[] = [];
  for (let start = 0; start < messageIds.length; start += PART_QUERY_MESSAGE_ID_BATCH_SIZE) {
    const batchIds = messageIds.slice(start, start + PART_QUERY_MESSAGE_ID_BATCH_SIZE);
    const placeholders = batchIds.map(() => '?').join(',');
    const metas = sqliteAll<{ id: string; message_id: string; bytes: number }>(
      `SELECT id, message_id, octet_length(data) AS bytes FROM part_v2
        WHERE session_id = ? AND message_id IN (${placeholders})
        ORDER BY message_id, id ASC`,
      [sessionId, ...batchIds],
    );

    let chunkIds: string[] = [];
    let chunkBytes = 0;
    const flushChunk = async (): Promise<void> => {
      if (chunkIds.length === 0) return;
      const idPlaceholders = chunkIds.map(() => '?').join(',');
      const fetched = sqliteAll<PartV2Row>(
        `SELECT * FROM part_v2 WHERE session_id = ? AND id IN (${idPlaceholders})`,
        [sessionId, ...chunkIds],
      );
      const fetchedById = new Map(fetched.map((row) => [row.id, row] as const));
      for (const id of chunkIds) {
        const row = fetchedById.get(id);
        if (row) rows.push(row);
      }
      chunkIds = [];
      chunkBytes = 0;
      await yieldToEventLoop();
    };

    for (const meta of metas) {
      const size = Number.isFinite(meta.bytes) && meta.bytes > 0 ? meta.bytes : 0;
      if (
        chunkIds.length > 0 &&
        (chunkBytes + size > PART_FETCH_BYTE_BUDGET ||
          chunkIds.length >= PART_QUERY_MESSAGE_ID_BATCH_SIZE)
      ) {
        await flushChunk();
      }
      chunkIds.push(meta.id);
      chunkBytes += size;
    }
    await flushChunk();
  }
  return rows;
}

async function attachPartsToMessagesCooperative(
  sessionId: string,
  messages: MessageInfo[],
): Promise<MessageWithParts[]> {
  if (messages.length === 0) return [];

  const messageIds = messages.map((message) => message.id);
  const partRows = await listPartRowsByMessageIdsCooperative(sessionId, messageIds);

  const partsByMessage = new Map<string, MessagePart[]>();
  let parsedBytes = 0;
  for (let index = 0; index < partRows.length; index += 1) {
    const row = partRows[index]!;
    parsedBytes += typeof row.data === 'string' ? row.data.length : 0;
    const part = tryPartFromRow(row);
    if (part) {
      const existing = partsByMessage.get(row.message_id) ?? [];
      existing.push(part);
      partsByMessage.set(row.message_id, existing);
    }
    if (parsedBytes >= PART_FETCH_BYTE_BUDGET) {
      parsedBytes = 0;
      await yieldToEventLoop();
    }
  }

  return messages.map((info) => ({
    info,
    parts: partsByMessage.get(info.id) ?? [],
  }));
}

/**
 * `listMessagesWithParts` 的合作式版本：消息行仍按原查询读取，part 正文按字节
 * 预算分批读取并在批间让出事件循环。语义与同步版一致。
 */
export async function listMessagesWithPartsCooperative(input: {
  sessionId: string;
  userId: string;
  limit?: number;
}): Promise<MessageWithParts[]> {
  const limit = input.limit ?? -1;
  const messages = listMessages({ ...input, limit });
  return attachPartsToMessagesCooperative(input.sessionId, messages);
}

/** `listMessagesWithPartsByTurnLimit` 的合作式版本（供 `/recovery` 使用）。 */
export async function listMessagesWithPartsByTurnLimitCooperative(input: {
  sessionId: string;
  userId: string;
  turnLimit: number;
  maxMessages?: number;
}): Promise<MessageWithParts[]> {
  const messages = listMessagesByTurnLimit(input);
  return attachPartsToMessagesCooperative(input.sessionId, messages);
}

// ─── Message CRUD ───

export function insertMessage(input: {
  sessionId: string;
  userId: string;
  info: MessageInfo;
}): void {
  // Phase 2.1 — single write path: every V2 mutation flows through
  // emitEvent → projector (see message-v2-projectors.ts) so the
  // event_log captures it and downstream subscribers stay in sync.
  emitEvent({
    definition: MessageEvents.Created,
    aggregateID: input.sessionId,
    data: { sessionID: input.sessionId, info: input.info },
  });
}

export function updateMessage(input: {
  sessionId: string;
  userId: string;
  info: MessageInfo;
}): void {
  emitEvent({
    definition: MessageEvents.Updated,
    aggregateID: input.sessionId,
    data: { sessionID: input.sessionId, info: input.info },
  });
}

export function deleteMessage(input: {
  sessionId: string;
  userId: string;
  messageId: MessageID;
}): void {
  emitEvent({
    definition: MessageEvents.Removed,
    aggregateID: input.sessionId,
    data: { sessionID: input.sessionId, messageID: input.messageId },
  });
}

export function getMessage(input: {
  sessionId: string;
  messageId: MessageID;
}): MessageInfo | undefined {
  const row = sqliteGet<MessageV2Row>('SELECT * FROM message_v2 WHERE id = ? AND session_id = ?', [
    input.messageId,
    input.sessionId,
  ]);
  return row ? (tryMessageInfoFromRow(row) ?? undefined) : undefined;
}

export function listMessages(input: {
  sessionId: string;
  userId: string;
  afterTime?: number;
  limit?: number;
}): MessageInfo[] {
  const limit = input.limit ?? 100;
  const limitClause = limit > 0 ? `LIMIT ${limit}` : '';

  const rows =
    input.afterTime !== undefined
      ? sqliteAll<MessageV2Row>(
          `SELECT * FROM message_v2 WHERE session_id = ? AND user_id = ? AND time_created > ? ORDER BY time_created ASC, id ASC ${limitClause}`,
          [input.sessionId, input.userId, input.afterTime],
        )
      : sqliteAll<MessageV2Row>(
          `SELECT * FROM message_v2 WHERE session_id = ? AND user_id = ? ORDER BY time_created ASC, id ASC ${limitClause}`,
          [input.sessionId, input.userId],
        );
  return mapMessageInfoRows(rows);
}

/**
 * 读取某会话最近 `maxMessages` 条原始消息（不含 parts），返回时间升序。
 *
 * 用于给 turnLimit 预览加上绝对条数上限：工具型会话（team 的 executor / reviewer）
 * 往往只有 1~5 条 user 消息却挂着 500~1000 条 assistant/tool 消息，仅靠「最近 N 轮」
 * 会在 turns 不足时退化成整段历史；先倒序 LIMIT 再升序还原可直接骑
 * `idx_message_v2_session_user_time`，不读被裁掉的旧行大 blob。
 */
function listLatestMessagesByCap(input: {
  sessionId: string;
  userId: string;
  maxMessages: number;
  sinceTimeCreated?: number;
}): MessageInfo[] {
  const sinceClause = input.sinceTimeCreated !== undefined ? 'AND time_created >= ?' : '';
  const params: Array<string | number> = [input.sessionId, input.userId];
  if (input.sinceTimeCreated !== undefined) {
    params.push(input.sinceTimeCreated);
  }
  params.push(input.maxMessages);
  const rows = sqliteAll<MessageV2Row>(
    `SELECT * FROM (
       SELECT * FROM message_v2
        WHERE session_id = ? AND user_id = ? ${sinceClause}
        ORDER BY time_created DESC, id DESC
        LIMIT ?
     ) ORDER BY time_created ASC, id ASC`,
    params,
  );
  return mapMessageInfoRows(rows);
}

/**
 * Return the last N conversation turns (measured by user-message count) and all
 * messages that follow each turn boundary.  This guarantees complete assistant
 * responses regardless of how many raw messages they span.
 *
 * Algorithm:
 *   1. Find the Nth-from-last user message (ORDER BY time_created DESC LIMIT 1 OFFSET N-1).
 *   2. Return every message whose time_created >= that boundary, in chronological order.
 */
export function listMessagesByTurnLimit(input: {
  sessionId: string;
  userId: string;
  turnLimit: number;
  /**
   * 可选绝对条数上限（取该窗口中**最新**的 N 条）。缺省保持既有「返回全部窗口内消息」
   * 语义，供主会话 / 完整读取使用；`buildSessionRecoveryReadModel` 的子会话预览用
   * 它兜住「user 回合不足 turnLimit 时退化为全历史」的爆炸。
   */
  maxMessages?: number;
}): MessageInfo[] {
  const maxMessages =
    typeof input.maxMessages === 'number' &&
    Number.isFinite(input.maxMessages) &&
    input.maxMessages > 0
      ? Math.floor(input.maxMessages)
      : undefined;
  // 边界查询走 (session_id, user_id, role, time_created, id) 索引定位第 turnLimit 个
  // user 消息，`OFFSET` 因此只扫描索引条目而不再逐行读取 `data` 大 blob 比对
  // `LIKE '%"role":"user"%'`（该模式见 `infra/db.ts` 里 role 列的落地说明）。
  const boundary = sqliteGet<Pick<MessageV2Row, 'time_created'>>(
    `SELECT time_created FROM message_v2
     WHERE session_id = ? AND user_id = ? AND role = 'user'
     ORDER BY time_created DESC, id DESC
     LIMIT 1 OFFSET ?`,
    [input.sessionId, input.userId, input.turnLimit - 1],
  );

  if (!boundary) {
    // Fewer turns than requested — return everything（有上限时只取最新 N 条）
    if (maxMessages !== undefined) {
      return listLatestMessagesByCap({
        sessionId: input.sessionId,
        userId: input.userId,
        maxMessages,
      });
    }
    return listMessages({ sessionId: input.sessionId, userId: input.userId, limit: -1 });
  }

  if (maxMessages !== undefined) {
    return listLatestMessagesByCap({
      sessionId: input.sessionId,
      userId: input.userId,
      maxMessages,
      sinceTimeCreated: boundary.time_created,
    });
  }

  const rows = sqliteAll<MessageV2Row>(
    `SELECT * FROM message_v2
     WHERE session_id = ? AND user_id = ? AND time_created >= ?
     ORDER BY time_created ASC, id ASC`,
    [input.sessionId, input.userId, boundary.time_created],
  );
  return mapMessageInfoRows(rows);
}

export function countMessages(input: { sessionId: string; userId: string }): number {
  const row = sqliteGet<{ cnt: number }>(
    'SELECT COUNT(*) AS cnt FROM message_v2 WHERE session_id = ? AND user_id = ?',
    [input.sessionId, input.userId],
  );
  return row?.cnt ?? 0;
}

/**
 * 批量取多个会话的消息条数（一次 `GROUP BY`，按绑定参数上限分片）。
 *
 * 为什么要批量：`/recovery` 的 children 预览要为**每个子会话**带回条数，而
 * 一个会话树上可能有几十个子会话。逐个 `countMessages` 就是几十次 COUNT；
 * 在 message_v2 上百万行的库上，单次 COUNT 虽走索引但仍要扫该会话的全部索引项。
 * 缺失的 sessionId 不出现在返回 Map 里（等价于 0）。
 */
export function countMessagesBySessionIds(input: {
  sessionIds: readonly string[];
  userId: string;
}): Map<string, number> {
  const counts = new Map<string, number>();
  if (input.sessionIds.length === 0) {
    return counts;
  }
  // `fixedParamCount: 1` 不可省：SQL 里 `user_id = ?` 也占一个绑定参数，按默认 0
  // 分片会在 ids = 900 时拼出 901 个，越过 `MAX_SQLITE_BIND_PARAMS`（900）这条
  // 项目自定的保守上限——bun:sqlite 的实际上限是 32766，所以本地跑不出问题，
  // 但该上限存在的理由就是「跨 Bun / node:sqlite 变体保持可用」，越界等于把
  // 隐患留给运行时。回归：`__tests__/message/count-messages-by-session-ids.test.ts`。
  for (const batch of chunkSqliteBindValues([...input.sessionIds], 1)) {
    const placeholders = buildSqlitePlaceholders(batch.length, ', ');
    const rows = sqliteAll<{ cnt: number; session_id: string }>(
      `SELECT session_id, COUNT(*) AS cnt FROM message_v2
       WHERE user_id = ? AND session_id IN (${placeholders})
       GROUP BY session_id`,
      [input.userId, ...batch],
    );
    for (const row of rows) {
      counts.set(row.session_id, row.cnt);
    }
  }
  return counts;
}

export function countUserMessages(input: { sessionId: string; userId: string }): number {
  const row = sqliteGet<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM message_v2 WHERE session_id = ? AND user_id = ? AND role = 'user'`,
    [input.sessionId, input.userId],
  );
  return row?.cnt ?? 0;
}

// ─── Part CRUD ───

function getPartTimeCreated(part: MessagePart): number {
  if ('time' in part && part.time && typeof part.time === 'object' && 'start' in part.time) {
    return part.time.start;
  }
  return Date.now();
}

export function insertPart(input: { sessionId: string; userId: string; part: MessagePart }): void {
  emitEvent({
    definition: MessageEvents.PartCreated,
    aggregateID: input.sessionId,
    data: {
      sessionID: input.sessionId,
      part: input.part,
      time: getPartTimeCreated(input.part),
    } as { sessionID: string; part: unknown; time?: number },
  });
}

export function updatePart(input: { sessionId: string; userId: string; part: MessagePart }): void {
  emitEvent({
    definition: MessageEvents.PartUpdated,
    aggregateID: input.sessionId,
    data: {
      sessionID: input.sessionId,
      part: input.part,
      time: getPartTimeCreated(input.part),
    },
  });
}

export function deletePart(input: { sessionId: string; partId: PartID }): void {
  // Resolve the messageId so the projector payload stays well-formed —
  // the partRemoved projector deletes by (id, message_id, session_id).
  const row = sqliteGet<{ message_id: string }>(
    'SELECT message_id FROM part_v2 WHERE id = ? AND session_id = ?',
    [input.partId, input.sessionId],
  );
  if (!row) return;
  emitEvent({
    definition: MessageEvents.PartRemoved,
    aggregateID: input.sessionId,
    data: {
      sessionID: input.sessionId,
      messageID: row.message_id,
      partID: input.partId,
    },
  });
}

export function getPart(input: {
  sessionId: string;
  messageId: MessageID;
  partId: PartID;
}): MessagePart | undefined {
  const row = sqliteGet<PartV2Row>(
    'SELECT * FROM part_v2 WHERE id = ? AND message_id = ? AND session_id = ?',
    [input.partId, input.messageId, input.sessionId],
  );
  return row ? (tryPartFromRow(row) ?? undefined) : undefined;
}

export function listPartsForMessage(input: {
  sessionId: string;
  messageId: MessageID;
}): MessagePart[] {
  const rows = sqliteAll<PartV2Row>(
    'SELECT * FROM part_v2 WHERE message_id = ? AND session_id = ? ORDER BY id ASC',
    [input.messageId, input.sessionId],
  );
  return mapPartRows(rows);
}

export function listPartsForSession(input: {
  sessionId: string;
  afterTime?: number;
}): MessagePart[] {
  const rows =
    input.afterTime !== undefined
      ? sqliteAll<PartV2Row>(
          'SELECT * FROM part_v2 WHERE session_id = ? AND time_created > ? ORDER BY time_created ASC, id ASC',
          [input.sessionId, input.afterTime],
        )
      : sqliteAll<PartV2Row>(
          'SELECT * FROM part_v2 WHERE session_id = ? ORDER BY time_created ASC, id ASC',
          [input.sessionId],
        );
  return mapPartRows(rows);
}

// ─── Incremental Part Delta ───

export function updatePartDelta(input: {
  sessionId: string;
  messageId: MessageID;
  partId: PartID;
  field: string;
  delta: string;
}): void {
  emitEvent({
    definition: MessageEvents.PartDelta,
    aggregateID: input.sessionId,
    data: {
      sessionID: input.sessionId,
      messageID: input.messageId,
      partID: input.partId,
      field: input.field,
      delta: input.delta,
    },
  });
}

// ─── Read Model: MessageWithParts ───

export function listMessagesWithParts(input: {
  sessionId: string;
  userId: string;
  limit?: number;
}): MessageWithParts[] {
  // Default to unlimited — filterCompacted() handles the actual boundary,
  // matching opencode's pattern where stream() reads all messages and
  // filterCompacted() trims pre-compaction history.
  const limit = input.limit ?? -1;
  const messages = listMessages({ ...input, limit });
  return attachPartsToMessages(input.sessionId, messages);
}

export function listMessagesWithPartsByTurnLimit(input: {
  sessionId: string;
  userId: string;
  turnLimit: number;
  maxMessages?: number;
}): MessageWithParts[] {
  const messages = listMessagesByTurnLimit(input);
  return attachPartsToMessages(input.sessionId, messages);
}

function attachPartsToMessages(sessionId: string, messages: MessageInfo[]): MessageWithParts[] {
  if (messages.length === 0) return [];

  const messageIds = messages.map((message) => message.id);
  const partRows = listPartRowsByMessageIds(sessionId, messageIds);

  const partsByMessage = new Map<string, MessagePart[]>();
  for (const row of partRows) {
    const part = tryPartFromRow(row);
    if (!part) continue;
    const existing = partsByMessage.get(row.message_id) ?? [];
    existing.push(part);
    partsByMessage.set(row.message_id, existing);
  }

  return messages.map((info) => ({
    info,
    parts: partsByMessage.get(info.id) ?? [],
  }));
}

// ─── Tool State Transitions ───

export function findToolPartByCallID(input: {
  sessionId: string;
  callID: string;
}): ToolPart | undefined {
  // Look up by the denormalised `tool_call_id` column (maintained by the part
  // projector) so the query rides `idx_part_v2_tool_call` instead of scanning
  // every part's JSON `data` with a leading-wildcard LIKE. The index is
  // `(session_id, user_id, tool_call_id)` — it only becomes a point lookup when
  // `user_id` is in the WHERE clause; without it SQLite falls back to
  // `idx_part_v2_session(session_id)` and scans every part of the session.
  const userId = getSessionOwnerUserId(input.sessionId);
  let rows = userId
    ? sqliteAll<PartV2Row>(
        'SELECT * FROM part_v2 WHERE session_id = ? AND user_id = ? AND tool_call_id = ? LIMIT 10',
        [input.sessionId, userId, input.callID],
      )
    : sqliteAll<PartV2Row>(
        'SELECT * FROM part_v2 WHERE session_id = ? AND tool_call_id = ? LIMIT 10',
        [input.sessionId, input.callID],
      );
  if (rows.length === 0) {
    // Fallback for rows written before the column existed (or by binaries
    // that predate the backfill): scan the JSON only when the indexed lookup
    // comes up empty, so the hot path stays on the index.
    rows = sqliteAll<PartV2Row>(
      'SELECT * FROM part_v2 WHERE session_id = ? AND data LIKE ? LIMIT 10',
      [input.sessionId, `%"callID":"${input.callID}"%`],
    );
  }
  for (const row of rows) {
    const part = tryPartFromRow(row);
    if (part && part.type === 'tool' && part.callID === input.callID) {
      return part;
    }
  }
  return undefined;
}

export function transitionToolToRunning(input: {
  sessionId: string;
  userId: string;
  callID: string;
  title?: string;
  metadata?: Record<string, unknown>;
}): ToolPart | undefined {
  const part = findToolPartByCallID({ sessionId: input.sessionId, callID: input.callID });
  if (!part || part.type !== 'tool') return undefined;

  const pending = part.state as ToolStatePending;
  const nextState: ToolStateRunning = {
    status: 'running',
    input: pending.input,
    title: input.title,
    metadata: input.metadata,
    time: { start: Date.now() },
  };

  const updated: ToolPart = { ...part, state: nextState };
  updatePart({ sessionId: input.sessionId, userId: input.userId, part: updated });

  // Phase 2.2 — mirror the dispatch as a typed `tool.called` SessionEvent so
  // `replaySessionEntries` can transition the aggregator's ToolPart from
  // `pending` to `running` (matches opencode's tool.called → tool.success
  // / tool.error pipeline). Failures are swallowed: the tool transition
  // itself is the source of truth.
  try {
    const ts = nextState.time.start;
    appendSessionEvent({
      sessionId: input.sessionId,
      userId: input.userId,
      event: {
        id: makeSessionEventId(ts),
        type: 'tool.called',
        timestamp: ts,
        callID: input.callID,
        tool: part.tool,
        input: pending.input,
        provider: { executed: true, ...(input.metadata ? { metadata: input.metadata } : {}) },
      },
    });
  } catch {
    // best-effort persistence; never fail the tool dispatch because of it.
  }

  return updated;
}

export function transitionToolToCompleted(input: {
  sessionId: string;
  userId: string;
  callID: string;
  output: string;
  title: string;
  metadata: Record<string, unknown>;
  startTime: number;
}): ToolPart | undefined {
  const part = findToolPartByCallID({ sessionId: input.sessionId, callID: input.callID });
  if (!part || part.type !== 'tool') return undefined;

  const running = part.state as ToolStateRunning;
  const output = stringifyToolResultOutput(normalizeToolResultOutputForStorage(input.output));
  const nextState: ToolStateCompleted = {
    status: 'completed',
    input: running.input,
    output,
    title: input.title,
    metadata: input.metadata,
    time: { start: input.startTime, end: Date.now() },
  };

  const updated: ToolPart = { ...part, state: nextState };
  updatePart({ sessionId: input.sessionId, userId: input.userId, part: updated });
  return updated;
}

export function transitionToolToError(input: {
  sessionId: string;
  userId: string;
  callID: string;
  error: string;
  startTime: number;
}): ToolPart | undefined {
  const part = findToolPartByCallID({ sessionId: input.sessionId, callID: input.callID });
  if (!part || part.type !== 'tool') return undefined;

  const running = part.state as ToolStateRunning;
  const error = stringifyToolResultOutput(normalizeToolResultOutputForStorage(input.error));
  const nextState: ToolStateError = {
    status: 'error',
    input: running.input,
    error,
    time: { start: input.startTime, end: Date.now() },
  };

  const updated: ToolPart = { ...part, state: nextState };
  updatePart({ sessionId: input.sessionId, userId: input.userId, part: updated });
  return updated;
}

// ─── Truncate (for retry / permission resume) ───

export function truncateMessagesAfter(input: {
  sessionId: string;
  userId: string;
  messageId: MessageID;
}): MessageID[] {
  const rows = sqliteAll<{ id: string }>(
    'SELECT id FROM message_v2 WHERE session_id = ? AND user_id = ? AND time_created >= (SELECT time_created FROM message_v2 WHERE id = ?) AND id >= ? ORDER BY time_created ASC, id ASC',
    [input.sessionId, input.userId, input.messageId, input.messageId],
  );

  const ids = rows.map((r) => r.id);
  // Phase 2.1 — emit a Removed event per truncated message; the projector
  // takes care of cascading the part_v2 cleanup. We keep the bulk SQL for
  // backward compatibility just below in case some message rows are not
  // covered by the projector (e.g. when sessions row is missing).
  for (const id of ids) {
    emitEvent({
      definition: MessageEvents.Removed,
      aggregateID: input.sessionId,
      data: { sessionID: input.sessionId, messageID: id },
    });
  }
  // Defensive sweep — if any rows survived projector deletion (e.g. due to
  // FK constraints during a partially-migrated session), purge them with
  // explicit SQL so the caller's invariant ``no messages after messageId
  // remain'' still holds.
  for (const id of ids) {
    sqliteRun('DELETE FROM part_v2 WHERE message_id = ? AND session_id = ?', [id, input.sessionId]);
  }
  for (const batchIds of chunkSqliteBindValues(ids, 2)) {
    sqliteRun(
      `DELETE FROM message_v2 WHERE session_id = ? AND user_id = ? AND id IN (${buildSqlitePlaceholders(batchIds.length)})`,
      [input.sessionId, input.userId, ...batchIds],
    );
  }

  return ids as MessageID[];
}

// ─── Cursor-based Pagination (opencode pattern) ───

export function encodeCursor(cursor: MessageCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

export function decodeCursor(encoded: string): MessageCursor {
  return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as MessageCursor;
}

export function pageMessagesWithParts(input: {
  sessionId: string;
  userId: string;
  limit: number;
  before?: string; // encoded cursor
}): PageResult {
  const before = input.before ? decodeCursor(input.before) : undefined;

  // Fetch limit+1 to detect if there are more pages
  const rows =
    before !== undefined
      ? sqliteAll<MessageV2Row>(
          'SELECT * FROM message_v2 WHERE session_id = ? AND user_id = ? AND (time_created < ? OR (time_created = ? AND id < ?)) ORDER BY time_created DESC, id DESC LIMIT ?',
          [input.sessionId, input.userId, before.time, before.time, before.id, input.limit + 1],
        )
      : sqliteAll<MessageV2Row>(
          'SELECT * FROM message_v2 WHERE session_id = ? AND user_id = ? ORDER BY time_created DESC, id DESC LIMIT ?',
          [input.sessionId, input.userId, input.limit + 1],
        );

  const more = rows.length > input.limit;
  const slice = more ? rows.slice(0, input.limit) : rows;

  if (slice.length === 0) {
    return { items: [], more: false };
  }

  const messages = mapMessageInfoRows(slice);
  const messageIds = messages.map((message) => message.id);
  const partRows = listPartRowsByMessageIds(input.sessionId, messageIds);

  const partsByMessage = new Map<string, MessagePart[]>();
  for (const row of partRows) {
    const part = tryPartFromRow(row);
    if (!part) continue;
    const existing = partsByMessage.get(row.message_id) ?? [];
    existing.push(part);
    partsByMessage.set(row.message_id, existing);
  }

  // Return in chronological order (oldest first)
  const items = messages.reverse().map((info) => ({
    info,
    parts: partsByMessage.get(info.id) ?? [],
  }));

  const tail = slice.at(-1);
  return {
    items,
    more,
    cursor:
      more && tail
        ? encodeCursor({ id: tail.id as MessageID, time: tail.time_created })
        : undefined,
  };
}

// ─── Streaming Iterator (opencode pattern) ───

export function* streamMessagesWithParts(input: {
  sessionId: string;
  userId: string;
  pageSize?: number;
}): Generator<MessageWithParts, void, unknown> {
  const pageSize = input.pageSize ?? 50;
  let before: string | undefined;

  while (true) {
    const page = pageMessagesWithParts({
      sessionId: input.sessionId,
      userId: input.userId,
      limit: pageSize,
      before,
    });

    if (page.items.length === 0) break;

    for (let i = page.items.length - 1; i >= 0; i--) {
      yield page.items[i]!;
    }

    if (!page.more || !page.cursor) break;
    before = page.cursor;
  }
}

// ─── Parts for a single message (opencode pattern) ───

export function partsForMessage(messageId: MessageID): MessagePart[] {
  const rows = sqliteAll<PartV2Row>('SELECT * FROM part_v2 WHERE message_id = ? ORDER BY id ASC', [
    messageId,
  ]);
  return mapPartRows(rows);
}

// ─── Get single message with parts (opencode pattern) ───

export function getMessageWithParts(input: {
  sessionID: string;
  messageID: MessageID;
}): MessageWithParts | null {
  const row = sqliteGet<MessageV2Row>('SELECT * FROM message_v2 WHERE id = ? AND session_id = ?', [
    input.messageID,
    input.sessionID,
  ]);
  if (!row) return null;
  const info = tryMessageInfoFromRow(row);
  if (!info) return null;
  return {
    info,
    parts: partsForMessage(input.messageID),
  };
}

// ─── toUIMessages (opencode pattern) ───
// Converts V2 MessageWithParts[] into the client-compatible UIMessage[] format
// for frontend UI projection. Distinct from toModelMessages() in
// message-to-model-messages.ts, which produces UnifiedMessage[] for
// upstream LLM requests.

export interface UIMessagePart {
  type: string;
  text?: string;
  toolCallId?: string;
  state?: string;
  input?: unknown;
  output?: unknown;
  errorText?: string;
  mediaType?: string;
  url?: string;
  filename?: string;
  providerMetadata?: Record<string, unknown>;
  callProviderMetadata?: Record<string, unknown>;
  providerExecuted?: boolean;
}

export interface UIMessage {
  id: string;
  role: 'user' | 'assistant';
  parts: UIMessagePart[];
}

export function toUIMessages(input: MessageWithParts[]): UIMessage[] {
  const result: UIMessage[] = [];

  for (const msg of input) {
    if (msg.parts.length === 0) continue;

    if (msg.info.role === 'user') {
      const userMessage: UIMessage = { id: msg.info.id, role: 'user', parts: [] };
      result.push(userMessage);

      for (const part of msg.parts) {
        if (part.type === 'text' && !part.ignored) {
          userMessage.parts.push({ type: 'text', text: part.text });
        }
        if (
          part.type === 'file' &&
          part.mime !== 'text/plain' &&
          part.mime !== 'application/x-directory'
        ) {
          userMessage.parts.push({
            type: 'file',
            url: part.url,
            mediaType: part.mime,
            filename: part.filename,
          });
        }
        if (part.type === 'compaction') {
          userMessage.parts.push({ type: 'text', text: COMPACTION_BOUNDARY_USER_TEXT });
        }
        if (part.type === 'subtask') {
          userMessage.parts.push({
            type: 'text',
            text: 'The following tool was executed by the user',
          });
        }
      }
    }

    if (msg.info.role === 'assistant') {
      // Skip messages with errors that have no useful parts
      if (
        msg.info.error &&
        !msg.parts.some((p) => p.type !== 'step-start' && p.type !== 'reasoning')
      ) {
        continue;
      }

      const assistantMessage: UIMessage = { id: msg.info.id, role: 'assistant', parts: [] };

      for (const part of msg.parts) {
        if (part.type === 'text') {
          assistantMessage.parts.push({
            type: 'text',
            text: part.text,
            providerMetadata: part.metadata,
          });
        }
        if (part.type === 'step-start') {
          assistantMessage.parts.push({ type: 'step-start' });
        }
        if (part.type === 'reasoning') {
          assistantMessage.parts.push({
            type: 'reasoning',
            text: part.text,
            providerMetadata: part.metadata,
          });
        }
        if (part.type === 'tool') {
          const toolType = `tool-${part.tool}` as const;
          const readState = buildUiToolPartReadState(part);
          assistantMessage.parts.push({
            type: toolType,
            state: readState.state,
            toolCallId: part.callID,
            input: part.state.input,
            ...(readState.output
              ? {
                  output:
                    'attachments' in part.state &&
                    part.state.attachments &&
                    part.state.attachments.length > 0
                      ? { text: readState.output, attachments: part.state.attachments }
                      : readState.output,
                }
              : {}),
            ...(readState.errorText ? { errorText: readState.errorText } : {}),
            ...(part.metadata?.providerExecuted ? { providerExecuted: true } : {}),
            callProviderMetadata: part.metadata,
          });
        }
      }

      if (assistantMessage.parts.length > 0) {
        result.push(assistantMessage);
      }
    }
  }

  return result;
}

// ─── fromError (opencode pattern) ───
// Converts an error into the structured AssistantMessage.error format.
// Modelled after opencode's MessageV2.fromError but expressed as a plain
// TypeScript discriminated union (no Effect-TS NamedError dependency).

const AUTH_ERROR_PATTERNS: RegExp[] = [
  /api[\s_-]?key/i,
  /unauthorized/i,
  /\b401\b/,
  /\b403\b/,
  /forbidden/i,
  /authenticat(?:ion|ed)/i,
  /invalid token/i,
];

const CONTEXT_OVERFLOW_PATTERNS: RegExp[] = [
  /context[\s_-]?length[\s_-]?exceeded/i,
  /context window/i,
  /maximum context length/i,
  /max(?:imum)?\s+(?:input|prompt)?\s*tokens?/i,
  /too many input tokens/i,
  /token limit/i,
  /prompt(?:\s+is)?\s+too long/i,
  /input(?:\s+is)?\s+too long/i,
  /exceeds.*context/i,
];

const OUTPUT_LENGTH_PATTERNS: RegExp[] = [
  /output[\s_-]+too long/i,
  /max[\s_-]?(?:completion|output)[\s_-]?tokens?/i,
  /max_tokens.*reached/i,
  /completion.*too long/i,
  /content_length_exceeded/i,
  /response.*too long/i,
];

const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

function matchesAny(value: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(value));
}

function readErrorCode(e: unknown): string | undefined {
  if (typeof e !== 'object' || e === null) return undefined;
  const code = (e as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function readErrorStatusCode(e: unknown): number | undefined {
  if (typeof e !== 'object' || e === null) return undefined;
  const candidates = ['statusCode', 'status', 'httpStatus'] as const;
  for (const key of candidates) {
    const value = (e as Record<string, unknown>)[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

export function fromError(
  e: unknown,
  ctx: { providerID?: string; aborted?: boolean },
): AssistantErrorObject {
  // 1. Aborted flows take precedence — DOM AbortError or explicit ctx.aborted
  if (e instanceof DOMException && e.name === 'AbortError') {
    return { name: 'AbortedError', message: e.message };
  }

  if (e instanceof Error) {
    const message = e.message || String(e);
    const code = readErrorCode(e);
    const statusCode = readErrorStatusCode(e);

    // 2. Network / decompression errors (always retryable)
    if (code && RETRYABLE_NETWORK_CODES.has(code)) {
      return {
        name: 'APIError',
        message: code === 'ECONNRESET' ? 'Connection reset by server' : message,
        isRetryable: true,
        code,
      };
    }

    // 3. Aborted during stream
    if (ctx.aborted) {
      return { name: 'AbortedError', message };
    }

    // 4. Auth — auth issues should not be retried
    if (matchesAny(message, AUTH_ERROR_PATTERNS)) {
      return {
        name: 'AuthError',
        message: ctx.providerID ? `Provider ${ctx.providerID}: ${message}` : message,
        ...(ctx.providerID ? { providerID: ctx.providerID } : {}),
      };
    }

    // 5. Output length
    if (matchesAny(message, OUTPUT_LENGTH_PATTERNS)) {
      return { name: 'OutputLengthError', message };
    }

    // 6. Context overflow
    if (matchesAny(message, CONTEXT_OVERFLOW_PATTERNS)) {
      return {
        name: 'ContextOverflowError',
        message,
        ...(statusCode !== undefined ? { statusCode } : {}),
      };
    }

    // 7. Generic API error — retryable when 5xx is reported on the cause
    const isRetryable =
      statusCode !== undefined && statusCode >= 500 && statusCode <= 599 ? true : undefined;
    return {
      name: 'APIError',
      message,
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(isRetryable !== undefined ? { isRetryable } : {}),
      ...(code !== undefined ? { code } : {}),
    };
  }

  return { name: 'UnknownError', message: JSON.stringify(e) };
}
