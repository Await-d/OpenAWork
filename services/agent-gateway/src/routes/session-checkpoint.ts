/**
 * 会话 checkpoint 的轻量读取端点。
 *
 * 只给会话顶栏 / 其它需要「当前进度」的界面用：它比 `GET /sessions/:id` 轻得多，
 * 不拉消息、不拉 run events，也不触发任何运行态对账。写入仍走 `PATCH /sessions/:id`
 * 或 `session_checkpoint` 工具。
 *
 * 未拥有会话一律 404（与会话子域同口径，避免会话 id 可探测）。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { sqliteGet } from '../infra/db.js';
import { ApiError } from '../infra/error-response.js';
import { parseParams } from '../infra/parse-request.js';
import {
  parseSessionMetadataJson,
  readSessionCheckpoint,
} from '../session/session-workspace-metadata.js';

const sessionParamsSchema = z.object({
  sessionId: z.string().min(1).max(200),
});

export async function registerSessionCheckpointRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/sessions/:sessionId/checkpoint',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);

      const row = sqliteGet<{ metadata_json: string | null }>(
        'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
        [sessionId, user.sub],
      );
      if (!row) {
        throw ApiError.notFound('目标会话不存在。');
      }

      return reply.send({
        checkpoint: readSessionCheckpoint(parseSessionMetadataJson(row.metadata_json ?? '')),
        ok: true,
      });
    },
  );
}
