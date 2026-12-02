/**
 * 会话列表的**游标分页**编解码。
 *
 * ## 为什么不是 offset
 *
 * 侧栏按 `updated_at DESC` 展示会话，而「活跃度」本身随时在变（一轮对话、一个子代理
 * 完成、一次审批都会改 `updated_at`）。用 `LIMIT/OFFSET` 翻页时，只要翻页途中有一条
 * 会话的时间戳被推高，它就会从第 2 页跳到第 1 页——第 2 页里原本的那条被挤到第 3 页，
 * 于是这一页少一条、下一页多一条，用户看到的是「加载更多之后有会话凭空消失/重复」。
 *
 * 游标分页把「上一页最后一条的位置」写进请求：`(updated_at, id) < (cursor)`。
 * `id` 是 tiebreaker——同一秒内更新的多条会话（`datetime('now')` 只有秒级精度）必须有
 * 稳定的先后，否则同秒内的记录会在两页之间反复出现或永久漏掉。
 *
 * ## 契约
 *
 * - 游标对客户端是**不透明字符串**（base64url(JSON)），不要解析它。
 * - 解码失败必须当成**非法请求**（400），不能静默退回第一页——那会让「翻页」变成
 *   「无限重复第一页」，用户点一百次也看不到历史。
 * - 游标里不含用户维度：查询本身带 `user_id = ?`，跨用户重放不会泄露数据。
 */

export interface SessionListCursor {
  /** 上一页最后一条的 `sessions.updated_at`（SQLite 原样文本）。 */
  updatedAt: string;
  /** 上一页最后一条的 `sessions.id`（同秒内的稳定 tiebreaker）。 */
  id: string;
}

/** 游标原文长度上限：`updated_at` 最多 30 字符 + id，base64 后远低于此。 */
export const SESSION_LIST_CURSOR_MAX_LENGTH = 512;

export function encodeSessionListCursor(cursor: SessionListCursor): string {
  return Buffer.from(JSON.stringify({ u: cursor.updatedAt, i: cursor.id }), 'utf8').toString(
    'base64url',
  );
}

/**
 * 解码游标。任何形状不符都返回 `null`（调用方据此回 400）。
 *
 * 刻意不做「宽松兜底」：把坏游标当成第一页会让客户端以为分页正常，实际永远拿到同一页。
 */
export function decodeSessionListCursor(raw: string): SessionListCursor | null {
  if (raw.length === 0 || raw.length > SESSION_LIST_CURSOR_MAX_LENGTH) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  const updatedAt = record.u;
  const id = record.i;
  if (typeof updatedAt !== 'string' || updatedAt.length === 0) {
    return null;
  }
  if (typeof id !== 'string' || id.length === 0) {
    return null;
  }

  return { updatedAt, id };
}
