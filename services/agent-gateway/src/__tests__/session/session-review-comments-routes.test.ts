/**
 * `registerSessionReviewCommentsRoutes` 的 HTTP 契约。
 *
 * 关注四条线：
 * 1. 归属校验走 404；
 * 2. 评论按会话 + 用户隔离，跨用户不可见；
 * 3. 创建 / 列表 / 更新 / 删除 / 批量标记完整的往返；
 * 4. 非法输入返回 400，未认证返回 401。
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as ErrorHandlerModule from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as ReviewCommentsRoutesModule from '../../routes/session-review-comments.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

const USER_ID = 'u-review-comments-route';
const OTHER_USER_ID = 'u-review-comments-route-other';
const SESSION_ID = 'sess-review-comments-route';
const OTHER_SESSION_ID = 'sess-review-comments-route-other';
const ANCHOR_HASH = 'a'.repeat(64);

interface ReviewCommentDto {
  id: string;
  anchorStatus: string;
  body: string;
  filePath: string;
  lineEnd: number;
  lineStart: number;
  resolvedAt: string | null;
  resolvedBy: string | null;
  sentAt: string | null;
  status: string;
}

interface CreateResponse {
  comment: ReviewCommentDto;
  ok: boolean;
}

interface ListResponse {
  comments: ReviewCommentDto[];
  ok: boolean;
}

interface UpdateResponse {
  comment: ReviewCommentDto;
  ok: boolean;
}

interface MarkSentResponse {
  ok: boolean;
  updated: number;
}

let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let dbModule: typeof DbModule;
let registerErrorHandler: typeof ErrorHandlerModule.registerErrorHandler;
let registerSessionReviewCommentsRoutes: typeof ReviewCommentsRoutesModule.registerSessionReviewCommentsRoutes;
let app: FastifyInstance;

async function buildApp(): Promise<FastifyInstance> {
  const instance = Fastify();
  await instance.register(requestWorkflowPlugin);
  await instance.register(authPlugin);
  registerErrorHandler(instance);
  await instance.register(registerSessionReviewCommentsRoutes);
  await instance.ready();
  return instance;
}

function authHeaders(userId = USER_ID): { authorization: string } {
  return {
    authorization: `Bearer ${app.jwt.sign({ sub: userId, email: `${userId}@example.com` })}`,
  };
}

function commentsUrl(sessionId = SESSION_ID): string {
  return `/sessions/${sessionId}/review-comments`;
}

function commentUrl(commentId: string, sessionId = SESSION_ID): string {
  return `/sessions/${sessionId}/review-comments/${commentId}`;
}

function createPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    anchorHash: ANCHOR_HASH,
    anchorText: 'const a = 1;\nconst b = 2;',
    body: '这里应该判空。',
    filePath: 'src/a.ts',
    lineEnd: 4,
    lineStart: 3,
    requestId: 'req-1',
    side: 'new',
    ...overrides,
  };
}

async function createComment(
  overrides: Record<string, unknown> = {},
): Promise<{ comment: ReviewCommentDto; response: { statusCode: number } }> {
  const response = await app.inject({
    headers: authHeaders(),
    method: 'POST',
    payload: createPayload(overrides),
    url: commentsUrl(),
  });
  expect(response.statusCode).toBe(201);
  return {
    comment: response.json<CreateResponse>().comment,
    response,
  };
}

async function listComments(query = ''): Promise<ReviewCommentDto[]> {
  const response = await app.inject({
    headers: authHeaders(),
    method: 'GET',
    url: `${commentsUrl()}${query}`,
  });
  expect(response.statusCode).toBe(200);
  return response.json<ListResponse>().comments;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  registerErrorHandler = (await import('../../infra/error-handler.js')).registerErrorHandler;
  registerSessionReviewCommentsRoutes = (await import('../../routes/session-review-comments.js'))
    .registerSessionReviewCommentsRoutes;
  app = await buildApp();
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM session_review_comments');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'owner@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'other@example.com',
  ]);
  dbModule.sqliteRun('INSERT INTO sessions (id, user_id) VALUES (?, ?)', [SESSION_ID, USER_ID]);
  dbModule.sqliteRun('INSERT INTO sessions (id, user_id) VALUES (?, ?)', [
    OTHER_SESSION_ID,
    OTHER_USER_ID,
  ]);
});

afterAll(async () => {
  await app.close();
  await dbModule.closeDb();
});

describe('审查评论路由', () => {
  it('创建后可按会话列出', async () => {
    const { comment } = await createComment();
    expect(comment.status).toBe('open');
    expect(comment.anchorStatus).toBe('ok');

    const comments = await listComments();
    expect(comments).toHaveLength(1);
    expect(comments[0]?.id).toBe(comment.id);
    expect(comments[0]?.body).toBe('这里应该判空。');
  });

  it('按文件与状态过滤', async () => {
    const first = await createComment();
    const second = await createComment({ filePath: 'src/b.ts', lineStart: 10, lineEnd: 10 });
    await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: { status: 'resolved' },
      url: commentUrl(first.comment.id),
    });

    const byFile = await listComments('?filePath=src%2Fb.ts');
    expect(byFile).toHaveLength(1);
    expect(byFile[0]?.filePath).toBe('src/b.ts');

    const open = await listComments('?status=open');
    expect(open).toHaveLength(1);
    expect(open[0]?.id).toBe(second.comment.id);
    expect(open.every((comment) => comment.status === 'open')).toBe(true);
  });

  it('更新正文并 resolve / reopen', async () => {
    const { comment } = await createComment();

    const updatedResponse = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: { body: '改成这里判空。', status: 'resolved' },
      url: commentUrl(comment.id),
    });
    expect(updatedResponse.statusCode).toBe(200);
    const updated = updatedResponse.json<UpdateResponse>().comment;
    expect(updated.body).toBe('改成这里判空。');
    expect(updated.status).toBe('resolved');
    expect(updated.resolvedAt).not.toBeNull();
    expect(updated.resolvedBy).toBe(USER_ID);

    const reopenedResponse = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: { status: 'open' },
      url: commentUrl(comment.id),
    });
    const reopened = reopenedResponse.json<UpdateResponse>().comment;
    expect(reopened.status).toBe('open');
    expect(reopened.resolvedAt).toBeNull();
    expect(reopened.resolvedBy).toBeNull();
  });

  it('批量标记已发送只更新指定评论', async () => {
    const first = await createComment();
    const second = await createComment({ lineStart: 9, lineEnd: 9 });
    const third = await createComment({ lineStart: 12, lineEnd: 12 });

    const response = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { commentIds: [first.comment.id, second.comment.id] },
      url: `${commentsUrl()}/mark-sent`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<MarkSentResponse>().updated).toBe(2);

    const comments = await listComments();
    expect(comments.find((comment) => comment.id === first.comment.id)?.sentAt).not.toBeNull();
    expect(comments.find((comment) => comment.id === second.comment.id)?.sentAt).not.toBeNull();
    expect(comments.find((comment) => comment.id === third.comment.id)?.sentAt).toBeNull();
  });

  it('删除后 404，且不影响其它评论', async () => {
    const first = await createComment();
    const second = await createComment({ lineStart: 9, lineEnd: 9 });

    const deleteResponse = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      url: commentUrl(first.comment.id),
    });
    expect(deleteResponse.statusCode).toBe(200);

    const again = await app.inject({
      headers: authHeaders(),
      method: 'DELETE',
      url: commentUrl(first.comment.id),
    });
    expect(again.statusCode).toBe(404);

    const comments = await listComments();
    expect(comments.map((comment) => comment.id)).toEqual([second.comment.id]);
  });

  it('未拥有会话一律 404（列表 / 创建 / 更新 / 删除）', async () => {
    const { comment } = await createComment();

    const listResponse = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'GET',
      url: commentsUrl(),
    });
    expect(listResponse.statusCode).toBe(404);

    const createResponse = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'POST',
      payload: createPayload(),
      url: commentsUrl(),
    });
    expect(createResponse.statusCode).toBe(404);

    const updateResponse = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'PATCH',
      payload: { body: '越权修改' },
      url: commentUrl(comment.id),
    });
    expect(updateResponse.statusCode).toBe(404);

    const deleteResponse = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'DELETE',
      url: commentUrl(comment.id),
    });
    expect(deleteResponse.statusCode).toBe(404);
  });

  it('其他用户自己的会话看不到这条评论', async () => {
    await createComment();

    const response = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'GET',
      url: commentsUrl(OTHER_SESSION_ID),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<ListResponse>().comments).toHaveLength(0);
  });

  it('不存在的评论返回 404', async () => {
    const response = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: { body: '不存在' },
      url: commentUrl('missing-comment'),
    });
    expect(response.statusCode).toBe(404);
  });

  it('非法请求体返回 400', async () => {
    const emptyBody = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: createPayload({ body: '   ' }),
      url: commentsUrl(),
    });
    expect(emptyBody.statusCode).toBe(400);

    const reversedRange = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: createPayload({ lineEnd: 1, lineStart: 4 }),
      url: commentsUrl(),
    });
    expect(reversedRange.statusCode).toBe(400);

    const unknownField = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      payload: { ...createPayload(), extra: true },
      url: commentsUrl(),
    });
    expect(unknownField.statusCode).toBe(400);

    const { comment } = await createComment();
    const emptyPatch = await app.inject({
      headers: authHeaders(),
      method: 'PATCH',
      payload: {},
      url: commentUrl(comment.id),
    });
    expect(emptyPatch.statusCode).toBe(400);
  });

  it('未认证返回 401', async () => {
    const response = await app.inject({
      method: 'GET',
      url: commentsUrl(),
    });
    expect(response.statusCode).toBe(401);
  });
});
