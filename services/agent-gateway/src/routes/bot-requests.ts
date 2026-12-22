/**
 * Bot 间对话 REST 路由（P1 · 261221-Bot能力加强实施方案）。
 *
 * - GET  /bots/:botId/requests?direction=inbox|outbox&status=&limit=
 * - POST /bots/:botId/requests（toBotId / toBotName、kind、subject、body、parentRequestId?）
 * - POST /bots/:botId/requests/:requestId/reply（只有接收方 Bot 可以回复）
 *
 * 所有端点要求 JWT，并按 owner_user_id 隔离（非归属 404 `bot_not_found`）。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { parseBody, parseParams, parseQuery } from '../infra/parse-request.js';
import { getBotById } from '../bot/bot-store.js';
import {
  BotRequestError,
  BOT_REQUEST_DIRECTIONS,
  BOT_REQUEST_STATUSES,
  answerBotRequest,
  botRequestKindSchema,
  createBotRequest,
  listBotRequests,
  resolveBotTarget,
} from '../bot/bot-request-store.js';

const botParamsSchema = z.object({
  botId: z.string().min(1).max(200),
});

const replyParamsSchema = botParamsSchema.extend({
  requestId: z.string().min(1).max(200),
});

const listQuerySchema = z.object({
  direction: z.enum(BOT_REQUEST_DIRECTIONS).default('inbox'),
  status: z.enum(BOT_REQUEST_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(100),
});

const createRequestBodySchema = z
  .object({
    toBotId: z.string().trim().min(1).max(200).optional(),
    toBotName: z.string().trim().min(1).max(200).optional(),
    kind: botRequestKindSchema,
    subject: z.string().max(500),
    body: z.string().min(1).max(20_000),
    parentRequestId: z.string().trim().min(1).max(200).optional(),
  })
  .strict()
  .refine((value) => Boolean(value.toBotId || value.toBotName), {
    message: '必须提供 toBotId 或 toBotName。',
    path: ['toBotId'],
  });

const replyBodySchema = z
  .object({
    body: z.string().trim().min(1).max(20_000),
  })
  .strict();

function sendBotRequestError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof BotRequestError) {
    const status =
      error.code === 'bot_request_not_found'
        ? 404
        : error.code === 'bot_request_depth_exceeded'
          ? 400
          : 403;
    return reply.status(status).send({ code: error.code, error: error.message });
  }
  throw error;
}

export async function registerBotRequestRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/bots/:botId/requests',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      const query = parseQuery(listQuerySchema, request.query);
      if (!getBotById(user.sub, botId)) {
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      }
      const requests = listBotRequests({
        ownerUserId: user.sub,
        botId,
        direction: query.direction,
        ...(query.status ? { status: query.status } : {}),
        limit: query.limit,
      });
      return reply.send({ ok: true, requests });
    },
  );

  app.post(
    '/bots/:botId/requests',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      const bot = getBotById(user.sub, botId);
      if (!bot) {
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      }
      const body = parseBody(createRequestBodySchema, request.body);
      try {
        const target = resolveBotTarget({
          ownerUserId: user.sub,
          ...(body.toBotId ? { toBotId: body.toBotId } : {}),
          ...(body.toBotName ? { toBotName: body.toBotName } : {}),
        });
        const result = createBotRequest({
          ownerUserId: user.sub,
          fromBotId: bot.id,
          toBotId: target.id,
          kind: body.kind,
          subject: body.subject,
          body: body.body,
          ...(body.parentRequestId ? { parentRequestId: body.parentRequestId } : {}),
        });
        return reply
          .status(result.duplicate ? 200 : 201)
          .send({ ok: true, request: result.request, duplicate: result.duplicate });
      } catch (error) {
        return sendBotRequestError(reply, error);
      }
    },
  );

  app.post(
    '/bots/:botId/requests/:requestId/reply',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId, requestId } = parseParams(replyParamsSchema, request.params);
      const bot = getBotById(user.sub, botId);
      if (!bot) {
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      }
      const body = parseBody(replyBodySchema, request.body);
      try {
        const result = answerBotRequest({
          ownerUserId: user.sub,
          botId: bot.id,
          requestId,
          body: body.body,
        });
        return reply.send({
          ok: true,
          request: result.request,
          alreadyAnswered: result.alreadyAnswered,
        });
      } catch (error) {
        return sendBotRequestError(reply, error);
      }
    },
  );
}
