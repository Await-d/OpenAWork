/**
 * 行级审查评论（review comments）客户端：`/sessions/:sessionId/review-comments/*`
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * 契约来源：网关 `services/agent-gateway/src/routes/session-review-comments.ts`。
 * 本模块只做三件事——拼请求、把失败收敛成 `HttpError`、把响应体校验后归一成视图类型；
 * 业务判断（按钮能不能点、失败怎么提示、乐观更新怎么回滚）留给面板。
 *
 * 两条约定与 `infra/git.ts` 保持一致：
 *  1. `token` 只作参数，客户端实例不持有凭据；
 *  2. 不写无校验强转——评论/列表形状不符时抛带中文文案的 `HttpError`。
 */

import {
  authHeader,
  extractJsonErrorMessage,
  fetchWithTimeout,
  HttpError,
  isGenericFetchErrorMessage,
  jsonAuthHeaders,
  readJsonErrorData,
  withQuery,
  type JsonErrorData,
} from '../gateway/http.js';

export type SessionReviewCommentSide = 'old' | 'new';
export type SessionReviewCommentStatus = 'open' | 'resolved';
export type SessionReviewCommentAnchorStatus = 'ok' | 'stale';

export interface SessionReviewCommentView {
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

export interface CreateSessionReviewCommentInput {
  requestId: string;
  filePath: string;
  side: SessionReviewCommentSide;
  lineStart: number;
  lineEnd: number;
  anchorHash: string;
  anchorText: string;
  body: string;
}

export interface UpdateSessionReviewCommentInput {
  body?: string;
  status?: SessionReviewCommentStatus;
  anchorStatus?: SessionReviewCommentAnchorStatus;
  lineStart?: number;
  lineEnd?: number;
  anchorHash?: string;
  anchorText?: string;
}

export interface ListSessionReviewCommentsOptions {
  filePath?: string;
  status?: SessionReviewCommentStatus;
  limit?: number;
  signal?: AbortSignal;
}

export interface SessionReviewCommentsClient {
  list(
    token: string,
    sessionId: string,
    options?: ListSessionReviewCommentsOptions,
  ): Promise<SessionReviewCommentView[]>;
  create(
    token: string,
    sessionId: string,
    input: CreateSessionReviewCommentInput,
  ): Promise<SessionReviewCommentView>;
  update(
    token: string,
    sessionId: string,
    commentId: string,
    input: UpdateSessionReviewCommentInput,
  ): Promise<SessionReviewCommentView>;
  remove(token: string, sessionId: string, commentId: string): Promise<void>;
  markSent(token: string, sessionId: string, commentIds: readonly string[]): Promise<number>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function reviewCommentsShapeError(message: string, httpStatus: number): HttpError {
  return new HttpError(`审查评论网关响应格式异常：${message}`, httpStatus);
}

function readRequiredString(value: unknown, field: string, httpStatus: number): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw reviewCommentsShapeError(`预期 ${field} 为非空字符串。`, httpStatus);
  }
  return value;
}

function readRequiredNumber(value: unknown, field: string, httpStatus: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw reviewCommentsShapeError(`预期 ${field} 为数字。`, httpStatus);
  }
  return value;
}

function readNullableString(value: unknown, field: string, httpStatus: number): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw reviewCommentsShapeError(`预期 ${field} 为字符串或 null。`, httpStatus);
  }
  return value;
}

function normalizeSide(value: unknown, httpStatus: number): SessionReviewCommentSide {
  if (value === 'old' || value === 'new') {
    return value;
  }
  throw reviewCommentsShapeError(`预期 side 为 old 或 new。`, httpStatus);
}

function normalizeStatus(value: unknown, httpStatus: number): SessionReviewCommentStatus {
  if (value === 'open' || value === 'resolved') {
    return value;
  }
  throw reviewCommentsShapeError(`预期 status 为 open 或 resolved。`, httpStatus);
}

function normalizeAnchorStatus(
  value: unknown,
  httpStatus: number,
): SessionReviewCommentAnchorStatus {
  if (value === 'ok' || value === 'stale') {
    return value;
  }
  throw reviewCommentsShapeError(`预期 anchorStatus 为 ok 或 stale。`, httpStatus);
}

function normalizeSessionReviewComment(
  value: unknown,
  httpStatus: number,
): SessionReviewCommentView {
  if (!isRecord(value)) {
    throw reviewCommentsShapeError('预期评论为对象。', httpStatus);
  }
  return {
    id: readRequiredString(value['id'], 'id', httpStatus),
    sessionId: readRequiredString(value['sessionId'], 'sessionId', httpStatus),
    userId: readRequiredString(value['userId'], 'userId', httpStatus),
    requestId: readRequiredString(value['requestId'], 'requestId', httpStatus),
    filePath: readRequiredString(value['filePath'], 'filePath', httpStatus),
    side: normalizeSide(value['side'], httpStatus),
    lineStart: readRequiredNumber(value['lineStart'], 'lineStart', httpStatus),
    lineEnd: readRequiredNumber(value['lineEnd'], 'lineEnd', httpStatus),
    anchorHash: readRequiredString(value['anchorHash'], 'anchorHash', httpStatus),
    anchorText: readRequiredString(value['anchorText'], 'anchorText', httpStatus),
    body: readRequiredString(value['body'], 'body', httpStatus),
    status: normalizeStatus(value['status'], httpStatus),
    anchorStatus: normalizeAnchorStatus(value['anchorStatus'], httpStatus),
    authorUserId: readRequiredString(value['authorUserId'], 'authorUserId', httpStatus),
    createdAt: readRequiredString(value['createdAt'], 'createdAt', httpStatus),
    updatedAt: readRequiredString(value['updatedAt'], 'updatedAt', httpStatus),
    resolvedAt: readNullableString(value['resolvedAt'], 'resolvedAt', httpStatus),
    resolvedBy: readNullableString(value['resolvedBy'], 'resolvedBy', httpStatus),
    sentAt: readNullableString(value['sentAt'], 'sentAt', httpStatus),
  };
}

function normalizeCommentEnvelope(payload: unknown, httpStatus: number): SessionReviewCommentView {
  if (!isRecord(payload) || payload['ok'] !== true) {
    throw reviewCommentsShapeError('预期 { ok: true, comment }。', httpStatus);
  }
  return normalizeSessionReviewComment(payload['comment'], httpStatus);
}

function normalizeCommentList(payload: unknown, httpStatus: number): SessionReviewCommentView[] {
  if (!isRecord(payload) || payload['ok'] !== true || !Array.isArray(payload['comments'])) {
    throw reviewCommentsShapeError('预期 { ok: true, comments: [...] }。', httpStatus);
  }
  return payload['comments'].map((item) => normalizeSessionReviewComment(item, httpStatus));
}

function normalizeOk(payload: unknown, httpStatus: number): void {
  if (!isRecord(payload) || payload['ok'] !== true) {
    throw reviewCommentsShapeError('预期 { ok: true }。', httpStatus);
  }
}

function normalizeMarkSent(payload: unknown, httpStatus: number): number {
  if (!isRecord(payload) || payload['ok'] !== true) {
    throw reviewCommentsShapeError('预期 { ok: true, updated }。', httpStatus);
  }
  return readRequiredNumber(payload['updated'], 'updated', httpStatus);
}

function buildReviewCommentsErrorMessage(
  actionLabel: string,
  status: number,
  data: JsonErrorData | undefined,
): string {
  const extracted = extractJsonErrorMessage(data);
  if (extracted) {
    return extracted;
  }
  if (status === 401 || status === 403) {
    return `认证失效或当前账号无权${actionLabel}。`;
  }
  if (status === 404) {
    return `目标会话或审查评论不存在，无法${actionLabel}。`;
  }
  if (status === 409) {
    return `当前状态不允许${actionLabel}。`;
  }
  return `${actionLabel}失败（HTTP ${status}）。`;
}

function normalizeReviewCommentsError(actionLabel: string, error: unknown): Error {
  if (error instanceof HttpError) {
    const extracted = extractJsonErrorMessage(
      (error.data ?? undefined) as JsonErrorData | undefined,
    );
    if (extracted) {
      return new HttpError(extracted, error.status, error.data);
    }
    return error;
  }
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message.length > 0 && !isGenericFetchErrorMessage(message)) {
      return error;
    }
  }
  return new Error(`网络异常，${actionLabel}失败。`);
}

async function performReviewCommentsRequest<T>(input: {
  actionLabel: string;
  request: () => Promise<Response>;
  normalize: (payload: unknown, httpStatus: number) => T;
}): Promise<T> {
  try {
    const response = await input.request();
    if (!response.ok) {
      const data = await readJsonErrorData<JsonErrorData>(response);
      throw new HttpError(
        buildReviewCommentsErrorMessage(input.actionLabel, response.status, data),
        response.status,
        data,
      );
    }
    const payload: unknown = await response.json();
    return input.normalize(payload, response.status);
  } catch (error) {
    throw normalizeReviewCommentsError(input.actionLabel, error);
  }
}

export function createReviewCommentsClient(gatewayUrl: string): SessionReviewCommentsClient {
  const commentsUrl = (sessionId: string): string =>
    `${gatewayUrl}/sessions/${encodeURIComponent(sessionId)}/review-comments`;
  const commentUrl = (sessionId: string, commentId: string): string =>
    `${commentsUrl(sessionId)}/${encodeURIComponent(commentId)}`;

  return {
    async list(token, sessionId, options) {
      const params = new URLSearchParams();
      if (options?.filePath !== undefined) {
        params.set('filePath', options.filePath);
      }
      if (options?.status !== undefined) {
        params.set('status', options.status);
      }
      if (options?.limit !== undefined) {
        params.set('limit', String(options.limit));
      }
      return performReviewCommentsRequest<SessionReviewCommentView[]>({
        actionLabel: '读取审查评论',
        normalize: normalizeCommentList,
        request: () =>
          fetchWithTimeout(withQuery(commentsUrl(sessionId), params), {
            headers: authHeader(token),
            signal: options?.signal,
          }),
      });
    },

    async create(token, sessionId, input) {
      return performReviewCommentsRequest<SessionReviewCommentView>({
        actionLabel: '创建审查评论',
        normalize: normalizeCommentEnvelope,
        request: () =>
          fetchWithTimeout(commentsUrl(sessionId), {
            body: JSON.stringify(input),
            headers: jsonAuthHeaders(token),
            method: 'POST',
          }),
      });
    },

    async update(token, sessionId, commentId, input) {
      return performReviewCommentsRequest<SessionReviewCommentView>({
        actionLabel: '更新审查评论',
        normalize: normalizeCommentEnvelope,
        request: () =>
          fetchWithTimeout(commentUrl(sessionId, commentId), {
            body: JSON.stringify(input),
            headers: jsonAuthHeaders(token),
            method: 'PATCH',
          }),
      });
    },

    async remove(token, sessionId, commentId) {
      return performReviewCommentsRequest<void>({
        actionLabel: '删除审查评论',
        normalize: normalizeOk,
        request: () =>
          fetchWithTimeout(commentUrl(sessionId, commentId), {
            headers: authHeader(token),
            method: 'DELETE',
          }),
      });
    },

    async markSent(token, sessionId, commentIds) {
      return performReviewCommentsRequest<number>({
        actionLabel: '标记审查评论已发送',
        normalize: normalizeMarkSent,
        request: () =>
          fetchWithTimeout(`${commentsUrl(sessionId)}/mark-sent`, {
            body: JSON.stringify({ commentIds }),
            headers: jsonAuthHeaders(token),
            method: 'POST',
          }),
      });
    },
  };
}
