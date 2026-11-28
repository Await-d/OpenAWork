/**
 * 会话「轮次台账」——只读的 user 消息索引。
 *
 * ## 为什么需要它
 *
 * 顶部固定提问条与历史提问跳转列表都需要「这个会话问过哪几轮」。原先它们从
 * 客户端 `messages` 派生，而 `messages` 只覆盖**已加载**的范围：服务端快照窗口
 * 之外、尚未 `loadEarlierHistory` 的更早轮次不在里面。于是
 *
 * - 条的序号退化成「窗口内序号」，加载更早后会整体前移；
 * - 更早的轮次根本列不出来。
 *
 * 台账直接查消息表，按 user 消息分页，并给出**真实轮次号**（`ordinal`），
 * 客户端不需要再自己加偏移。
 *
 * ## 为什么不用 `session_composer_input_history`
 *
 * 那张表是「输入框上下键」的文本快照：没有 messageId（无法做滚动锚点）、
 * 每会话只留 50 条、且记录的是提交过的文本而不是消息实体（重复提交会有多条）。
 * 台账必须基于消息表，才能把每一条对回 `[data-message-id]` 锚点。
 *
 * ## 摘要口径
 *
 * 只取该消息的 `text` part 拼接、压平空白、截断到 {@link TURN_PREVIEW_MAX_CHARS}。
 * 不做 Markdown 剥离 —— 客户端已有 `resolvePinnedQuestionPreview` 负责单行化，
 * 这里保持「原文摘要」语义，避免两端各维护一套剥离规则。
 */

import { sqliteAll, sqliteGet } from '../infra/db.js';
import {
  countUserMessages,
  decodeCursor,
  encodeCursor,
  listPartRowsByMessageIds,
} from '../message/message-store-v2.js';
import { tryPartFromRow, type MessageID, type MessageV2Row } from '../message/message-v2-schema.js';

/** 一页台账条目。 */
export interface SessionTurnSummary {
  /** 该轮 user 消息 id，用作 `[data-message-id]` 锚点。 */
  messageId: string;
  /** 真实轮次号（1 基，按会话内全部 user 消息计）。 */
  ordinal: number;
  /** 压平后的原文摘要（可能为空：纯图片 / 纯附件提问）。 */
  preview: string;
  /** 该消息的时间戳（epoch ms）。 */
  createdAt: number;
}

/** 单页默认条数与上限。 */
export const SESSION_TURN_PAGE_DEFAULT_LIMIT = 60;
export const SESSION_TURN_PAGE_MAX_LIMIT = 200;

/** 摘要字符上限：客户端还会再压一次单行，这里只需要「够用且不撑爆响应」。 */
export const TURN_PREVIEW_MAX_CHARS = 280;

function buildPreview(texts: readonly string[]): string {
  if (texts.length === 0) return '';
  const flat = texts.join('\n').replace(/\s+/gu, ' ').trim();
  if (flat.length <= TURN_PREVIEW_MAX_CHARS) return flat;
  return `${flat.slice(0, TURN_PREVIEW_MAX_CHARS).trimEnd()}…`;
}

/**
 * 按「从新到旧」分页读取轮次台账，返回时翻成「旧 → 新」。
 *
 * `before` 是本页更早一页的游标（与消息分页同一套 `{ time, id }` 编码），
 * 复用它而不是另造协议：两者都按 `(time_created, id)` 定序，语义天然一致。
 */
export function listSessionTurnSummaries(input: {
  sessionId: string;
  userId: string;
  limit: number;
  before?: string | undefined;
}): { turns: SessionTurnSummary[]; total: number; more: boolean; cursor?: string } {
  const total = countUserMessages({ sessionId: input.sessionId, userId: input.userId });
  const before = input.before ? decodeCursor(input.before) : undefined;

  const rows = before
    ? sqliteAll<MessageV2Row>(
        `SELECT * FROM message_v2
          WHERE session_id = ? AND user_id = ? AND role = 'user'
            AND (time_created < ? OR (time_created = ? AND id < ?))
          ORDER BY time_created DESC, id DESC
          LIMIT ?`,
        [input.sessionId, input.userId, before.time, before.time, before.id, input.limit + 1],
      )
    : sqliteAll<MessageV2Row>(
        `SELECT * FROM message_v2
          WHERE session_id = ? AND user_id = ? AND role = 'user'
          ORDER BY time_created DESC, id DESC
          LIMIT ?`,
        [input.sessionId, input.userId, input.limit + 1],
      );

  const more = rows.length > input.limit;
  const page = more ? rows.slice(0, input.limit) : rows;
  if (page.length === 0) {
    return { turns: [], total, more: false };
  }

  // 翻页时本页不是「最新的那一页」，需要用「比本页最新一条更新的 user 消息数」
  // 把 DESC 下标换算成真实轮次号；否则第 2 页会从 total 重新开始编号。
  const newest = page[0]!;
  const newerCount = before
    ? (sqliteGet<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM message_v2
          WHERE session_id = ? AND user_id = ? AND role = 'user'
            AND (time_created > ? OR (time_created = ? AND id > ?))`,
        [input.sessionId, input.userId, newest.time_created, newest.time_created, newest.id],
      )?.cnt ?? 0)
    : 0;

  const partsById = new Map<string, string[]>();
  for (const partRow of listPartRowsByMessageIds(
    input.sessionId,
    page.map((row) => row.id as MessageID),
  )) {
    const part = tryPartFromRow(partRow);
    if (!part || part.type !== 'text') continue;
    const texts = partsById.get(partRow.message_id) ?? [];
    texts.push(part.text);
    partsById.set(partRow.message_id, texts);
  }

  const turns = page.map((row, index) => ({
    messageId: row.id,
    // 数据可能被并发裁剪（会话回滚）导致 total 与页内不一致，钳到 1 免得出现 #0
    ordinal: Math.max(1, total - newerCount - index),
    preview: buildPreview(partsById.get(row.id) ?? []),
    createdAt: row.time_created,
  }));
  turns.reverse();

  const tail = page.at(-1)!;
  return {
    turns,
    total,
    more,
    ...(more
      ? { cursor: encodeCursor({ id: tail.id as MessageID, time: tail.time_created }) }
      : {}),
  };
}
