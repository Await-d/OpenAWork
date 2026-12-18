/**
 * Host 选择器 REST 路由（HOST）：
 *
 * - GET  /hosts?remoteGatewayUrl=   聚合本地 + SSH + 可选 remote-gateway HostSummary
 * - POST /sessions/:sessionId/host  空闲会话绑定 / 切换 host（本地 ↔ SSH）
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { parseBody, parseParams, parseQuery } from '../infra/parse-request.js';
import {
  bindSessionHost,
  listHostsForUser,
  SessionHostError,
} from '../session/session-host-binding.js';

const listQuerySchema = z.object({
  remoteGatewayUrl: z.string().trim().min(1).max(2048).optional(),
});

const sessionParamsSchema = z.object({
  sessionId: z.string().min(1).max(200),
});

const bindBodySchema = z
  .object({
    hostId: z.string().trim().min(1).max(2048),
    workingDirectory: z.string().max(4096).nullable().optional(),
  })
  .strict();

function sendHostError(reply: FastifyReply, error: unknown): FastifyReply | null {
  if (error instanceof SessionHostError) {
    return reply.status(error.statusCode).send({ code: error.code, error: error.message });
  }
  return null;
}

export async function registerHostsRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/hosts',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const query = parseQuery(listQuerySchema, request.query);
      const hosts = listHostsForUser({
        userId: user.sub,
        ...(query.remoteGatewayUrl !== undefined
          ? { remoteGatewayUrl: query.remoteGatewayUrl }
          : {}),
      });
      return reply.send({ ok: true, hosts });
    },
  );

  app.post(
    '/sessions/:sessionId/host',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);
      const body = parseBody(bindBodySchema, request.body);
      try {
        const result = bindSessionHost({
          userId: user.sub,
          sessionId,
          hostId: body.hostId,
          ...(body.workingDirectory !== undefined
            ? { workingDirectory: body.workingDirectory }
            : {}),
        });
        return reply.send({ ok: true, ...result });
      } catch (error) {
        const sent = sendHostError(reply, error);
        if (sent) return sent;
        throw error;
      }
    },
  );
}
