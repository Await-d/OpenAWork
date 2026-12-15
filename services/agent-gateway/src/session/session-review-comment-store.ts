import { randomUUID } from 'node:crypto';
import { sqliteAll, sqliteGet, sqliteRun, sqliteRunWithChanges } from '../infra/db.js';
import { ApiError } from '../infra/error-response.js';

export type SessionReviewCommentSide = 'old' | 'new';
export type SessionReviewCommentStatus = 'open' | 'resolved';
export type SessionReviewCommentAnchorStatus = 'ok' | 'stale';

export interface SessionReviewCommentRecord {
  id: string;
  sessionId: string;
  userId: string;
  requestId: string;
  filePath: string;
  side: SessionReviewCommentSide;
  lineStart: number;
  lineEnd: number;
  anchorHash: string;
  anchorText: string;
  body: string;
  status: SessionReviewCommentStatus;
  anchorStatus: SessionReviewCommentAnchorStatus;
  authorUserId: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  sentAt: string | null;
}

interface SessionReviewCommentRow {
  id: string;
  session_id: string;
  user_id: string;
  request_id: string;
  file_path: string;
  side: string;
  line_start: number;
  line_end: number;
  anchor_hash: string;
  anchor_text: string;
  body: string;
  status: string;
  anchor_status: string;
  author_user_id: string;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
  sent_at: string | null;
}

export interface CreateSessionReviewCommentInput {
  sessionId: string;
  userId: string;
  requestId: string;
  filePath: string;
  side: SessionReviewCommentSide;
  lineStart: number;
  lineEnd: number;
  anchorHash: string;
  anchorText: string;
  body: string;
  authorUserId?: string;
}

export interface ListSessionReviewCommentsInput {
  sessionId: string;
  userId: string;
  filePath?: string;
  status?: SessionReviewCommentStatus;
  limit?: number;
}

export interface UpdateSessionReviewCommentInput {
  sessionId: string;
  userId: string;
  commentId: string;
  body?: string;
  status?: SessionReviewCommentStatus;
  anchorStatus?: SessionReviewCommentAnchorStatus;
  lineStart?: number;
  lineEnd?: number;
  anchorHash?: string;
  anchorText?: string;
}

const MAX_BODY_CHARS = 4000;
const MAX_FILE_PATH_CHARS = 4096;
const MAX_REQUEST_ID_CHARS = 256;
const MAX_ANCHOR_HASH_CHARS = 128;
const MAX_ANCHOR_TEXT_CHARS = 2000;
const DEFAULT_LIST_LIMIT = 500;
const MAX_LIST_LIMIT = 1000;

const COMMENT_COLUMNS = `id, session_id, user_id, request_id, file_path, side, line_start, line_end,
  anchor_hash, anchor_text, body, status, anchor_status, author_user_id,
  created_at, updated_at, resolved_at, resolved_by, sent_at`;

function normalizeText(value: string, label: string, maxChars: number): string {
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw ApiError.badRequest(`${label}不能为空。`);
  }
  if (normalized.length > maxChars) {
    throw ApiError.badRequest(`${label}不能超过 ${maxChars} 字符。`);
  }
  return normalized;
}

function normalizeLineRange(
  lineStart: number,
  lineEnd: number,
): { lineEnd: number; lineStart: number } {
  if (
    !Number.isInteger(lineStart) ||
    !Number.isInteger(lineEnd) ||
    lineStart < 1 ||
    lineEnd < lineStart
  ) {
    throw ApiError.badRequest('评论行范围无效。');
  }
  return { lineStart, lineEnd };
}

function normalizeSide(value: string): SessionReviewCommentSide {
  if (value !== 'old' && value !== 'new') {
    throw ApiError.badRequest('评论必须指定 old 或 new 一侧。');
  }
  return value;
}

function normalizeStatus(value: string): SessionReviewCommentStatus {
  if (value !== 'open' && value !== 'resolved') {
    throw ApiError.badRequest('评论状态无效。');
  }
  return value;
}

function normalizeAnchorStatus(value: string): SessionReviewCommentAnchorStatus {
  if (value !== 'ok' && value !== 'stale') {
    throw ApiError.badRequest('评论锚点状态无效。');
  }
  return value;
}

function clampListLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_LIST_LIMIT;
  }
  return Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(limit)));
}

function mapRow(row: SessionReviewCommentRow): SessionReviewCommentRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    userId: row.user_id,
    requestId: row.request_id,
    filePath: row.file_path,
    side: row.side === 'old' ? 'old' : 'new',
    lineStart: row.line_start,
    lineEnd: row.line_end,
    anchorHash: row.anchor_hash,
    anchorText: row.anchor_text,
    body: row.body,
    status: row.status === 'resolved' ? 'resolved' : 'open',
    anchorStatus: row.anchor_status === 'stale' ? 'stale' : 'ok',
    authorUserId: row.author_user_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
    sentAt: row.sent_at,
  };
}

export function getSessionReviewComment(input: {
  commentId: string;
  sessionId: string;
  userId: string;
}): SessionReviewCommentRecord | null {
  const row = sqliteGet<SessionReviewCommentRow>(
    `SELECT ${COMMENT_COLUMNS}
     FROM session_review_comments
     WHERE id = ? AND session_id = ? AND user_id = ?
     LIMIT 1`,
    [input.commentId, input.sessionId, input.userId],
  );
  return row ? mapRow(row) : null;
}

export function listSessionReviewComments(
  input: ListSessionReviewCommentsInput,
): SessionReviewCommentRecord[] {
  const where = ['session_id = ?', 'user_id = ?'];
  const params: Array<string | number | null> = [input.sessionId, input.userId];
  if (input.filePath !== undefined && input.filePath.trim().length > 0) {
    where.push('file_path = ?');
    params.push(input.filePath.trim());
  }
  if (input.status !== undefined) {
    where.push('status = ?');
    params.push(normalizeStatus(input.status));
  }
  params.push(clampListLimit(input.limit));

  return sqliteAll<SessionReviewCommentRow>(
    `SELECT ${COMMENT_COLUMNS}
     FROM session_review_comments
     WHERE ${where.join(' AND ')}
     ORDER BY file_path ASC, line_start ASC, created_at ASC, id ASC
     LIMIT ?`,
    params,
  ).map(mapRow);
}

export function createSessionReviewComment(
  input: CreateSessionReviewCommentInput,
): SessionReviewCommentRecord {
  const body = normalizeText(input.body, '评论内容', MAX_BODY_CHARS);
  const requestId = normalizeText(input.requestId, '请求 ID', MAX_REQUEST_ID_CHARS);
  const filePath = normalizeText(input.filePath, '文件路径', MAX_FILE_PATH_CHARS);
  const anchorHash = normalizeText(input.anchorHash, '锚点哈希', MAX_ANCHOR_HASH_CHARS);
  const anchorText = normalizeText(input.anchorText, '锚点文本', MAX_ANCHOR_TEXT_CHARS);
  const side = normalizeSide(input.side);
  const { lineStart, lineEnd } = normalizeLineRange(input.lineStart, input.lineEnd);
  const authorUserId = input.authorUserId?.trim() || input.userId;
  const id = randomUUID();

  sqliteRun(
    `INSERT INTO session_review_comments
       (id, session_id, user_id, request_id, file_path, side, line_start, line_end,
        anchor_hash, anchor_text, body, status, anchor_status, author_user_id,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'ok', ?, datetime('now'), datetime('now'))`,
    [
      id,
      input.sessionId,
      input.userId,
      requestId,
      filePath,
      side,
      lineStart,
      lineEnd,
      anchorHash,
      anchorText,
      body,
      authorUserId,
    ],
  );

  const created = getSessionReviewComment({
    commentId: id,
    sessionId: input.sessionId,
    userId: input.userId,
  });
  if (!created) {
    throw ApiError.internal('审查评论写入后读取失败。');
  }
  return created;
}

export function updateSessionReviewComment(
  input: UpdateSessionReviewCommentInput,
): SessionReviewCommentRecord | null {
  const existing = getSessionReviewComment({
    commentId: input.commentId,
    sessionId: input.sessionId,
    userId: input.userId,
  });
  if (!existing) {
    return null;
  }

  const assignments: string[] = [];
  const params: Array<string | number | null> = [];

  if (input.body !== undefined) {
    assignments.push('body = ?');
    params.push(normalizeText(input.body, '评论内容', MAX_BODY_CHARS));
  }
  if (input.status !== undefined) {
    const status = normalizeStatus(input.status);
    assignments.push('status = ?');
    params.push(status);
    if (status === 'resolved') {
      assignments.push("resolved_at = datetime('now')", 'resolved_by = ?');
      params.push(input.userId);
    } else {
      assignments.push('resolved_at = NULL', 'resolved_by = NULL');
    }
  }
  if (input.anchorStatus !== undefined) {
    assignments.push('anchor_status = ?');
    params.push(normalizeAnchorStatus(input.anchorStatus));
  }
  if (input.lineStart !== undefined || input.lineEnd !== undefined) {
    const range = normalizeLineRange(
      input.lineStart ?? existing.lineStart,
      input.lineEnd ?? existing.lineEnd,
    );
    assignments.push('line_start = ?', 'line_end = ?');
    params.push(range.lineStart, range.lineEnd);
  }
  if (input.anchorHash !== undefined) {
    assignments.push('anchor_hash = ?');
    params.push(normalizeText(input.anchorHash, '锚点哈希', MAX_ANCHOR_HASH_CHARS));
  }
  if (input.anchorText !== undefined) {
    assignments.push('anchor_text = ?');
    params.push(normalizeText(input.anchorText, '锚点文本', MAX_ANCHOR_TEXT_CHARS));
  }

  if (assignments.length === 0) {
    return existing;
  }

  assignments.push("updated_at = datetime('now')");
  params.push(input.commentId, input.sessionId, input.userId);
  sqliteRun(
    `UPDATE session_review_comments
     SET ${assignments.join(', ')}
     WHERE id = ? AND session_id = ? AND user_id = ?`,
    params,
  );

  return getSessionReviewComment({
    commentId: input.commentId,
    sessionId: input.sessionId,
    userId: input.userId,
  });
}

export function deleteSessionReviewComment(input: {
  commentId: string;
  sessionId: string;
  userId: string;
}): boolean {
  const changes = sqliteRunWithChanges(
    'DELETE FROM session_review_comments WHERE id = ? AND session_id = ? AND user_id = ?',
    [input.commentId, input.sessionId, input.userId],
  );
  return changes > 0;
}

export function markSessionReviewCommentsSent(input: {
  commentIds: string[];
  sessionId: string;
  userId: string;
}): number {
  const ids = [...new Set(input.commentIds.map((id) => id.trim()).filter((id) => id.length > 0))];
  if (ids.length === 0) {
    return 0;
  }
  const placeholders = ids.map(() => '?').join(', ');
  return sqliteRunWithChanges(
    `UPDATE session_review_comments
     SET sent_at = datetime('now'), updated_at = datetime('now')
     WHERE session_id = ? AND user_id = ? AND id IN (${placeholders})`,
    [input.sessionId, input.userId, ...ids],
  );
}
