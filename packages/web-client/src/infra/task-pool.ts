/**
 * 任务池（只读聚合）客户端：`GET /tasks/pool`
 *
 * 契约来源：`services/agent-gateway/src/routes/task-pool.ts`。只做请求、错误归一
 * 与响应校验；业务筛选 / 排序 / 跳转留给页面。
 */

import {
  authHeader,
  extractJsonErrorMessage,
  fetchWithTimeout,
  HttpError,
  isGenericFetchErrorMessage,
  readJsonErrorData,
  withQuery,
  type JsonErrorData,
} from '../gateway/http.js';

export type TaskPoolKind = 'handoff' | 'dispatch' | 'subagent';
export type TaskPoolStatusBucket =
  'pending' | 'running' | 'blocked' | 'completed' | 'failed' | 'cancelled';

export interface TaskPoolItemView {
  id: string;
  kind: TaskPoolKind;
  title: string;
  status: TaskPoolStatusBucket;
  rawStatus: string;
  sessionId: string | null;
  parentSessionId: string | null;
  dependsOn: string[];
  ownedPaths: string[];
  updatedAt: string;
  updatedAtMs: number;
  resultPreview?: string;
}

export interface TaskPoolCountsView {
  dispatch: number;
  handoff: number;
  subagent: number;
}

export interface TaskPoolPageView {
  counts: TaskPoolCountsView;
  items: TaskPoolItemView[];
  nextCursor: string | null;
}

export interface ListTaskPoolOptions {
  cursor?: string;
  kind?: TaskPoolKind;
  limit?: number;
  status?: TaskPoolStatusBucket;
  signal?: AbortSignal;
}

export interface TaskPoolClient {
  list(token: string, options?: ListTaskPoolOptions): Promise<TaskPoolPageView>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function shapeError(message: string, httpStatus: number): HttpError {
  return new HttpError(`任务池网关响应格式异常：${message}`, httpStatus);
}

function readString(value: unknown, field: string, httpStatus: number): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw shapeError(`预期 ${field} 为非空字符串。`, httpStatus);
  }
  return value;
}

function readNullableString(value: unknown, field: string, httpStatus: number): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw shapeError(`预期 ${field} 为字符串或 null。`, httpStatus);
  }
  return value;
}

function readStringArray(value: unknown, field: string, httpStatus: number): string[] {
  if (!Array.isArray(value)) {
    throw shapeError(`预期 ${field} 为数组。`, httpStatus);
  }
  return value.map((entry, index) => readString(entry, `${field}[${index}]`, httpStatus));
}

function normalizeKind(value: unknown, httpStatus: number): TaskPoolKind {
  if (value === 'handoff' || value === 'dispatch' || value === 'subagent') {
    return value;
  }
  throw shapeError('预期 kind 为 handoff / dispatch / subagent。', httpStatus);
}

function normalizeStatus(value: unknown, httpStatus: number): TaskPoolStatusBucket {
  if (
    value === 'pending' ||
    value === 'running' ||
    value === 'blocked' ||
    value === 'completed' ||
    value === 'failed' ||
    value === 'cancelled'
  ) {
    return value;
  }
  throw shapeError('预期 status 为合法状态桶。', httpStatus);
}

function normalizeItem(value: unknown, httpStatus: number): TaskPoolItemView {
  if (!isRecord(value)) {
    throw shapeError('预期任务池条目为对象。', httpStatus);
  }
  const resultPreview = value['resultPreview'];
  if (resultPreview !== undefined && typeof resultPreview !== 'string') {
    throw shapeError('预期 resultPreview 为字符串。', httpStatus);
  }
  const updatedAtMs = value['updatedAtMs'];
  if (typeof updatedAtMs !== 'number' || !Number.isFinite(updatedAtMs)) {
    throw shapeError('预期 updatedAtMs 为数字。', httpStatus);
  }
  return {
    dependsOn: readStringArray(value['dependsOn'], 'dependsOn', httpStatus),
    id: readString(value['id'], 'id', httpStatus),
    kind: normalizeKind(value['kind'], httpStatus),
    ownedPaths: readStringArray(value['ownedPaths'], 'ownedPaths', httpStatus),
    parentSessionId: readNullableString(value['parentSessionId'], 'parentSessionId', httpStatus),
    ...(resultPreview !== undefined ? { resultPreview } : {}),
    rawStatus: readString(value['rawStatus'], 'rawStatus', httpStatus),
    sessionId: readNullableString(value['sessionId'], 'sessionId', httpStatus),
    status: normalizeStatus(value['status'], httpStatus),
    title: readString(value['title'], 'title', httpStatus),
    updatedAt: readString(value['updatedAt'], 'updatedAt', httpStatus),
    updatedAtMs,
  };
}

function normalizePage(payload: unknown, httpStatus: number): TaskPoolPageView {
  if (!isRecord(payload) || payload['ok'] !== true || !Array.isArray(payload['items'])) {
    throw shapeError('预期 { ok: true, items: [...], counts, nextCursor }。', httpStatus);
  }
  const counts = payload['counts'];
  if (!isRecord(counts)) {
    throw shapeError('预期 counts 为对象。', httpStatus);
  }
  const nextCursor = payload['nextCursor'];
  if (nextCursor !== null && nextCursor !== undefined && typeof nextCursor !== 'string') {
    throw shapeError('预期 nextCursor 为字符串或 null。', httpStatus);
  }
  const readCount = (field: string): number => {
    const value = counts[field];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw shapeError(`预期 counts.${field} 为数字。`, httpStatus);
    }
    return value;
  };
  return {
    counts: {
      dispatch: readCount('dispatch'),
      handoff: readCount('handoff'),
      subagent: readCount('subagent'),
    },
    items: payload['items'].map((item) => normalizeItem(item, httpStatus)),
    nextCursor: nextCursor ?? null,
  };
}

function buildErrorMessage(status: number, data: JsonErrorData | undefined): string {
  const extracted = extractJsonErrorMessage(data);
  if (extracted) {
    return extracted;
  }
  if (status === 401 || status === 403) {
    return '认证失效或当前账号无权读取任务池。';
  }
  if (status === 400) {
    return '任务池查询参数无效。';
  }
  return `读取任务池失败（HTTP ${status}）。`;
}

function normalizeError(error: unknown): Error {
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
  return new Error('网络异常，读取任务池失败。');
}

export function createTaskPoolClient(gatewayUrl: string): TaskPoolClient {
  return {
    async list(token, options) {
      const params = new URLSearchParams();
      if (options?.cursor) params.set('cursor', options.cursor);
      if (options?.kind) params.set('kind', options.kind);
      if (options?.limit !== undefined) params.set('limit', String(options.limit));
      if (options?.status) params.set('status', options.status);
      try {
        const response = await fetchWithTimeout(withQuery(`${gatewayUrl}/tasks/pool`, params), {
          headers: authHeader(token),
          signal: options?.signal,
        });
        if (!response.ok) {
          const data = await readJsonErrorData<JsonErrorData>(response);
          throw new HttpError(buildErrorMessage(response.status, data), response.status, data);
        }
        const payload: unknown = await response.json();
        return normalizePage(payload, response.status);
      } catch (error) {
        throw normalizeError(error);
      }
    },
  };
}
