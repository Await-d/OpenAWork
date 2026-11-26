import type { RunEvent } from '@openAwork/shared';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { sqliteAll, sqliteGet } from '../infra/db.js';
import { flushSessionRunEventQueue } from './session-run-events.js';
import { RUN_EVENT_MAX_BYTES, RUN_EVENT_PAGE_MAX_BYTES } from './run-event-size-budget.js';

export const RUN_EVENT_REPLAY_PAGE_SIZE = 128;

interface ReplayRow {
  id: number;
  seq: number | null;
  client_request_id: string | null;
  occurred: number;
  bytes: number;
}

export interface ReplayEvent {
  event: RunEvent;
  cursor: number;
  clientRequestId: string | undefined;
}

export interface RunEventReplayPage {
  events: ReplayEvent[];
  nextCursor: number;
  more: boolean;
}

export type RunEventReplayReader = (after: number) => RunEventReplayPage;
const METADATA =
  'id, seq, client_request_id, COALESCE(occurred_at_ms, 0) AS occurred, octet_length(payload_json) AS bytes';

/**
 * 解析一行事件；**不可传输的行一律返回 `undefined`（跳过）**，绝不抛错。
 *
 * 历史行为是抛 `RunEventSizeError`，于是单条超过 `RUN_EVENT_MAX_BYTES`（1MB）的
 * 事件会让整条 attach 流结束（`ATTACH_EVENT_TOO_LARGE`），而且因为它永久留在
 * `session_run_events` 里，**之后每次重连都会在同一条上失败**——该轮剩下的所有输出
 * 都再也接不上，用户只能整页刷新（走 message_v2 快照）。跳过它才能让同一轮后续的
 * 事件继续到达；被跳过的那条由调用方记日志，原始内容仍在 message_v2 / 消息历史里。
 *
 * 典型超限来源：带截图 base64 附件的 `tool_result`（一张 1MB 的图就足以超过预算）。
 */
function parseRow(row: ReplayRow): RunEvent | undefined {
  if (row.bytes > RUN_EVENT_MAX_BYTES) return undefined;
  const payload = sqliteGet<{ payload: string | null }>(
    'SELECT CASE WHEN octet_length(payload_json) <= ? THEN payload_json ELSE NULL END AS payload FROM session_run_events WHERE id = ?',
    [RUN_EVENT_MAX_BYTES, row.id],
  )?.payload;
  if (payload === null) return undefined;
  if (payload === undefined) return undefined;
  if (Buffer.byteLength(payload) > RUN_EVENT_MAX_BYTES) return undefined;
  try {
    return JSON.parse(payload) as RunEvent;
  } catch {
    return undefined;
  }
}

/** 旧 NULL seq 保留末尾排序语义；坏行跨窗口时让出执行权，不使用 OFFSET。 */
export async function getLatestRequestRunEvent(
  sessionId: string,
  clientRequestId: string,
): Promise<RunEvent | undefined> {
  flushSessionRunEventQueue(sessionId);
  for (const nullSeq of [true, false]) {
    let before: ReplayRow | undefined;
    while (true) {
      // `seq IS NOT NULL` 分支的排序键只有 (seq, id)：`seq` 在 scope 内由
      // `MAX(seq)+1` 保证基本唯一，第三键 `occurred_at_ms` 对取值没有任何选择作用。
      // 去掉它之后，`idx_session_run_events_request_seq(session_id,
      // client_request_id, seq, id)` 才能**完全**满足排序（无临时 B-tree）；
      // 保留它则永远需要一次排序，等于把那张 232 MB 的表达式索引留着。
      // `seq IS NULL` 的 legacy 行（参照库 273 行 / 占比 0.02%）仍按
      // (occurred_at_ms, id) 走，范围扫描可接受。
      const cursorTuple = nullSeq ? '(COALESCE(occurred_at_ms, 0), id)' : '(seq, id)';
      const orderBy = nullSeq ? 'COALESCE(occurred_at_ms, 0) DESC, id DESC' : 'seq DESC, id DESC';
      const cursorParams: readonly number[] = before
        ? nullSeq
          ? [before.occurred, before.id]
          : [before.seq!, before.id]
        : [];
      const rows = sqliteAll<ReplayRow>(
        `SELECT ${METADATA} FROM session_run_events
         WHERE session_id = ? AND client_request_id = ? AND seq IS ${nullSeq ? '' : 'NOT '}NULL
         ${before ? `AND ${cursorTuple} < (?, ?)` : ''}
         ORDER BY ${orderBy} LIMIT ?`,
        [sessionId, clientRequestId, ...cursorParams, RUN_EVENT_REPLAY_PAGE_SIZE],
      );
      let bytes = 0;
      for (const row of rows) {
        if (bytes + row.bytes > RUN_EVENT_PAGE_MAX_BYTES) {
          await yieldToLoop();
          bytes = 0;
        }
        const event = parseRow(row);
        bytes += row.bytes;
        if (event) return event;
      }
      if (rows.length < RUN_EVENT_REPLAY_PAGE_SIZE) break;
      before = rows.at(-1);
      await yieldToLoop();
    }
  }
  return undefined;
}

/** 固定高水位；先读轻量元信息，再按页字节预算读取正文。 */
export function createRunEventReplayReader(input: {
  sessionId: string;
  clientRequestId?: string;
}): RunEventReplayReader {
  flushSessionRunEventQueue(input.sessionId);
  const scoped = input.clientRequestId !== undefined;
  const column = scoped ? 'seq' : 'id';
  const scope = scoped ? ' AND client_request_id = ?' : '';
  const parameters = scoped ? [input.sessionId, input.clientRequestId!] : [input.sessionId];
  const upper =
    sqliteGet<{ cursor: number | null }>(
      `SELECT MAX(${column}) AS cursor FROM session_run_events WHERE session_id = ?${scope}`,
      parameters,
    )?.cursor ?? 0;

  return (after) => {
    const rows = sqliteAll<ReplayRow>(
      `SELECT ${METADATA} FROM session_run_events
       WHERE session_id = ?${scope} AND ${column} > ? AND ${column} <= ?
       ORDER BY ${column} ASC, id ASC LIMIT ?`,
      [...parameters, after, upper, RUN_EVENT_REPLAY_PAGE_SIZE],
    );
    const events: ReplayEvent[] = [];
    let nextCursor = after;
    let bytes = 0;
    for (const row of rows) {
      const rowCursor = scoped ? row.seq! : row.id;
      // 单条超预算 / 本页预算已满：**推进游标后跳过**。
      //
      // 推进游标是死循环的唯一防线：不推进的话下一次 `readPage(cursor)` 会读到
      // 同一行、再次判定预算不足，`/stream/attach` 就在原地打转。
      if (row.bytes > RUN_EVENT_MAX_BYTES || bytes + row.bytes > RUN_EVENT_PAGE_MAX_BYTES) {
        if (nextCursor > after) return { events, nextCursor, more: true };
        nextCursor = rowCursor;
        continue;
      }
      const event = parseRow(row);
      bytes += row.bytes;
      nextCursor = rowCursor;
      if (event)
        events.push({
          event,
          cursor: nextCursor,
          clientRequestId: row.client_request_id ?? undefined,
        });
    }
    return {
      events,
      nextCursor: rows.length === 0 ? upper : nextCursor,
      more: rows.length === RUN_EVENT_REPLAY_PAGE_SIZE && nextCursor < upper,
    };
  };
}
