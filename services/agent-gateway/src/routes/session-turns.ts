/**
 * 会话「轮次台账」REST 入口。
 *
 * ```
 * GET /sessions/:sessionId/turns?limit=60&before=<cursor>
 * ```
 *
 * 只读、只含 user 消息的轻量索引：固定提问条与历史提问跳转列表共用它，替代
 * 「从客户端 `messages` 派生」——后者只覆盖已加载范围，更早的轮次根本列不出来，
 * 序号也只能是窗口内序号。
 *
 * 返回的 `turns` 按**旧 → 新**排列，每条带真实轮次号 `ordinal`；`total` 是该会话
 * user 消息总数，`more` 表示还有更早的页，`cursor` 传回 `before` 即可翻页。
 *
 * 归属校验与会话子域保持一致：未拥有该会话一律 404（不是 403），避免会话 id 可探测。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { sqliteGet } from '../infra/db.js';
import { ApiError } from '../infra/error-response.js';
import { parseParams, parseQuery } from '../infra/parse-request.js';
import { startRequestWorkflow } from '../runtime/request-workflow.js';
import {
  listSessionTurnSummaries,
  SESSION_TURN_PAGE_DEFAULT_LIMIT,
  SESSION_TURN_PAGE_MAX_LIMIT,
} from '../session/session-turn-index-store.js';

const sessionParamsSchema = z.object({
  sessionId: z.string().min(1).max(200),
});

const listQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(SESSION_TURN_PAGE_MAX_LIMIT)
    .default(SESSION_TURN_PAGE_DEFAULT_LIMIT),
  before: z.string().min(1).max(500).optional(),
});

/** 校验会话归属。返回 false 时调用方一律 404。 */
function assertSessionOwnership(sessionId: string, userId: string): void {
  const session = sqliteGet<{ id: string }>(
    'SELECT id FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
    [sessionId, userId],
  );
  if (!session) {
    throw ApiError.notFound('目标会话不存在。');
  }
}

export async function registerSessionTurnRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/sessions/:sessionId/turns',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);
      const query = parseQuery(
        listQuerySchema,
        (request as FastifyRequest & { query: unknown }).query,
      );
      const { step } = startRequestWorkflow(request, 'session.turns.list', undefined, {
        sessionId,
      });

      assertSessionOwnership(sessionId, user.sub);
      const result = listSessionTurnSummaries({
        sessionId,
        userId: user.sub,
        limit: query.limit,
        ...(query.before ? { before: query.before } : {}),
      });

      step.succeed(undefined, { count: result.turns.length, total: result.total });
      return reply.send({ ok: true, ...result });
    },
  );
}
