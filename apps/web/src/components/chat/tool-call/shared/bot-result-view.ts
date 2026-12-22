/**
 * Bot / 数字同事工具的结果视图（`bot_ask` / `bot_reply` / `bot_inbox`）。
 *
 * 输出统一是 `{ ok, request }` 或 `{ ok, requests }`，字段为 camelCase 的
 * `BotRequestRecord`。这里只做 view-model 构造，渲染交给 `ResultViewPreview`，
 * 与 `admin-result-view.ts` / `channel-result-view.ts` 保持同一套行卡形态。
 */

import type { ResultBadge, ResultRow, ResultView } from './result-view.js';
import { formatShortDateTime, pickNumber, pickText } from './result-view.js';

const REQUEST_KIND_LABELS: Record<string, string> = {
  question: '提问',
  handoff: '交接',
  status: '状态',
};

const REQUEST_STATUS_BADGES: Record<string, ResultBadge> = {
  pending: { label: '待处理', tone: 'warn' },
  answered: { label: '已回复', tone: 'ok' },
  expired: { label: '已过期', tone: 'off' },
  denied: { label: '已拒绝', tone: 'error' },
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function buildRequestRow(record: Record<string, unknown>): ResultRow {
  const subject = pickText(record, ['subject']) ?? '（无主题）';
  const body = pickText(record, ['body']);
  const kind = pickText(record, ['kind']);
  const status = pickText(record, ['status']);
  const fromName = pickText(record, ['fromBotName', 'fromBotId']);
  const toName = pickText(record, ['toBotName', 'toBotId']);
  const chainDepth = pickNumber(record, ['chainDepth']);
  const createdAt = formatShortDateTime(record['createdAt']);
  const badges: ResultBadge[] = [];
  if (kind && REQUEST_KIND_LABELS[kind]) {
    badges.push({ label: REQUEST_KIND_LABELS[kind], tone: 'soft' });
  }
  if (status && REQUEST_STATUS_BADGES[status]) {
    badges.push(REQUEST_STATUS_BADGES[status]);
  }
  const meta: string[] = [];
  if (fromName) meta.push(`来自 ${fromName}`);
  if (toName) meta.push(`→ ${toName}`);
  if (chainDepth !== undefined && chainDepth > 1) meta.push(`链深 ${chainDepth}`);
  const answer = pickText(record, ['answer']);
  return {
    title: subject,
    ...(badges.length > 0 ? { badges } : {}),
    ...(answer ? { description: `回复：${answer}` } : body ? { description: body } : {}),
    ...(meta.length > 0 ? { meta } : {}),
    ...(createdAt ? { trailing: createdAt } : {}),
  };
}

/** `bot_ask` / `bot_reply` 的单请求结果视图；`bot_inbox` 的列表视图。 */
export function buildBotResultView(toolName: string, output: unknown): ResultView | null {
  const record = asRecord(output);
  if (!record || record['ok'] !== true) return null;

  if (toolName === 'bot_ask' || toolName === 'bot_reply') {
    const request = asRecord(record['request']);
    if (!request) return null;
    const noteParts: string[] = [];
    if (toolName === 'bot_ask' && record['duplicate'] === true) {
      noteParts.push('重复请求：已复用待处理的同内容请求，未重复唤醒接收方。');
    }
    if (toolName === 'bot_reply' && record['alreadyAnswered'] === true) {
      noteParts.push('该请求此前已回复，本次未覆盖已有答案。');
    }
    const requestId = pickText(request, ['id']);
    return {
      groups: [{ rows: [buildRequestRow(request)] }],
      ...(noteParts.length > 0 ? { note: noteParts.join(' ') } : {}),
      ...(requestId ? { footnote: `请求 ID：${requestId}` } : {}),
    };
  }

  if (toolName === 'bot_inbox') {
    const rawRequests = record['requests'];
    if (!Array.isArray(rawRequests)) return null;
    const rows: ResultRow[] = [];
    for (const item of rawRequests) {
      const request = asRecord(item);
      if (request) rows.push(buildRequestRow(request));
    }
    if (rows.length === 0) {
      return { groups: [{ label: '收件请求', count: 0, rows: [] }], note: '收件箱为空。' };
    }
    return {
      groups: [{ label: '收件请求', count: rows.length, rows }],
      note: `共 ${rows.length} 条收件请求`,
    };
  }

  return null;
}
