/**
 * 行级审查评论的 REST 入口。
 *
 * ```
 * GET    /sessions/:sessionId/review-comments?filePath=&status=&limit=
 * POST   /sessions/:sessionId/review-comments
 * PATCH  /sessions/:sessionId/review-comments/:commentId
 * DELETE /sessions/:sessionId/review-comments/:commentId
 * POST   /sessions/:sessionId/review-comments/mark-sent
 * ```
 *
 * 评论按 `(session_id, user_id)` 隔离：未拥有该会话一律 404，避免会话 id 可探测。
 * 评论正文、行范围与锚点字段的最终校验在 store 层再兜一次；路由层只做
 * 类型/长度校验与归属校验。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { sqliteGet } from '../infra/db.js';
import { ApiError } from '../infra/error-response.js';
import { parseBody, parseParams, parseQuery } from '../infra/parse-request.js';
import {
  createSessionReviewComment,
  deleteSessionReviewComment,
  listSessionReviewComments,
  markSessionReviewCommentsSent,
  updateSessionReviewComment,
} from '../session/session-review-comment-store.js';

const sessionParamsSchema = z.object({
  sessionId: z.string().min(1).max(200),
});

const commentParamsSchema = sessionParamsSchema.extend({
  commentId: z.string().min(1).max(200),
});

const listQuerySchema = z.object({
  filePath: z.string().min(1).max(4096).optional(),
  status: z.enum(['open', 'resolved']).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

const createBodySchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    filePath: z.string().trim().min(1).max(4096),
    side: z.enum(['old', 'new']),
    lineStart: z.number().int().min(1),
    lineEnd: z.number().int().min(1),
    anchorHash: z.string().trim().min(1).max(128),
    anchorText: z.string().trim().min(1).max(2000),
    body: z.string().trim().min(1).max(4000),
  })
  .strict()
  .refine((value) => value.lineEnd >= value.lineStart, {
    message: '评论行范围无效。',
    path: ['lineEnd'],
  });

const updateBodySchema = z
  .object({
    body: z.string().trim().min(1).max(4000).optional(),
    status: z.enum(['open', 'resolved']).optional(),
    anchorStatus: z.enum(['ok', 'stale']).optional(),
    lineStart: z.number().int().min(1).optional(),
    lineEnd: z.number().int().min(1).optional(),
    anchorHash: z.string().trim().min(1).max(128).optional(),
    anchorText: z.string().trim().min(1).max(2000).optional(),
  })
  .strict()
  .refine((value) => Object.values(value).some((item) => item !== undefined), {
    message: '至少提供一个要更新的字段。',
  });

const markSentBodySchema = z
  .object({
    commentIds: z.array(z.string().trim().min(1).max(200)).min(1).max(200),
  })
  .strict();

/** 校验会话归属。未拥有时一律 404。 */
function assertSessionOwnership(sessionId: string, userId: string): void {
  const session = sqliteGet<{ id: string }>(
    'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [sessionId, userId],
  );
  if (!session) {
    throw ApiError.notFound('目标会话不存在。');
  }
}

export async function registerSessionReviewCommentsRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/sessions/:sessionId/review-comments',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);
      const query = parseQuery(listQuerySchema, request.query);

      assertSessionOwnership(sessionId, user.sub);
      const comments = listSessionReviewComments({
        filePath: query.filePath,
        limit: query.limit,
        sessionId,
        status: query.status,
        userId: user.sub,
      });
      return reply.send({ ok: true, comments });
    },
  );

  app.post(
    '/sessions/:sessionId/review-comments',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);
      const body = parseBody(createBodySchema, request.body);

      assertSessionOwnership(sessionId, user.sub);
      const comment = createSessionReviewComment({
        anchorHash: body.anchorHash,
        anchorText: body.anchorText,
        authorUserId: user.sub,
        body: body.body,
        filePath: body.filePath,
        lineEnd: body.lineEnd,
        lineStart: body.lineStart,
        requestId: body.requestId,
        sessionId,
        side: body.side,
        userId: user.sub,
      });
      return reply.code(201).send({ ok: true, comment });
    },
  );

  app.post(
    '/sessions/:sessionId/review-comments/mark-sent',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);
      const body = parseBody(markSentBodySchema, request.body);

      assertSessionOwnership(sessionId, user.sub);
      const updated = markSessionReviewCommentsSent({
        commentIds: body.commentIds,
        sessionId,
        userId: user.sub,
      });
      return reply.send({ ok: true, updated });
    },
  );

  app.patch(
    '/sessions/:sessionId/review-comments/:commentId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId, commentId } = parseParams(commentParamsSchema, request.params);
      const body = parseBody(updateBodySchema, request.body);

      assertSessionOwnership(sessionId, user.sub);
      const comment = updateSessionReviewComment({
        anchorHash: body.anchorHash,
        anchorStatus: body.anchorStatus,
        anchorText: body.anchorText,
        body: body.body,
        commentId,
        lineEnd: body.lineEnd,
        lineStart: body.lineStart,
        sessionId,
        status: body.status,
        userId: user.sub,
      });
      if (!comment) {
        throw ApiError.notFound('找不到该审查评论。');
      }
      return reply.send({ ok: true, comment });
    },
  );

  app.delete(
    '/sessions/:sessionId/review-comments/:commentId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId, commentId } = parseParams(commentParamsSchema, request.params);

      assertSessionOwnership(sessionId, user.sub);
      const deleted = deleteSessionReviewComment({
        commentId,
        sessionId,
        userId: user.sub,
      });
      if (!deleted) {
        throw ApiError.notFound('找不到该审查评论。');
      }
      return reply.send({ ok: true });
    },
  );
}
