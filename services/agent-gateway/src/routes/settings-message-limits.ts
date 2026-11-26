import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { isPrimaryAdminUser, requireAuth, type JwtPayload } from '../infra/auth.js';
import { parseBody } from '../infra/parse-request.js';
import {
  messageMaxCharsSchema,
  readMessageLimitsSnapshot,
  writeMessageMaxChars,
} from '../infra/message-limits-store.js';

const updateSchema = z.object({ maxChars: messageMaxCharsSchema }).strict();

/**
 * 管理员判定按 user id，不能按 `email === ADMIN_EMAIL`：登录账号可被自助修改
 * （`/auth/change-account`），按邮箱判定会让改过账号的管理员失去这条入口。
 */
function canEditMessageLimits(userId: string): boolean {
  return isPrimaryAdminUser(userId);
}

export async function registerSettingsMessageLimitsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/settings/message-limits', { onRequest: [requireAuth] }, async (request) => {
    return readMessageLimitsSnapshot(canEditMessageLimits((request.user as JwtPayload).sub));
  });

  app.put('/settings/message-limits', { onRequest: [requireAuth] }, async (request, reply) => {
    if (!canEditMessageLimits((request.user as JwtPayload).sub)) {
      return reply.status(403).send({ error: '仅管理员可以修改消息字符上限。' });
    }
    const { maxChars } = parseBody(updateSchema, request.body);
    writeMessageMaxChars(maxChars);
    return readMessageLimitsSnapshot(true);
  });
}
