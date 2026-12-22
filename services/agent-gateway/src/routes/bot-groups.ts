/**
 * Bot Group 多 bot 群聊室 REST 路由（P2 · 261221-Bot能力加强实施方案）。
 *
 * - GET    /bot-groups
 * - POST   /bot-groups
 * - GET    /bot-groups/:groupId
 * - PATCH  /bot-groups/:groupId
 * - DELETE /bot-groups/:groupId
 * - POST   /bot-groups/:groupId/members
 * - DELETE /bot-groups/:groupId/members/:botId
 * - POST   /bot-groups/:groupId/messages
 *
 * 所有端点要求 JWT 且按 owner_user_id 隔离：非归属群聊室统一返回 404
 * `{ code: 'bot_group_not_found', error: '目标群聊室不存在。' }`。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { parseBody, parseParams } from '../infra/parse-request.js';
import {
  BotGroupError,
  addBotGroupMember,
  createBotGroup,
  deleteBotGroup,
  getBotGroup,
  listBotGroups,
  removeBotGroupMember,
  sendBotGroupMessage,
  updateBotGroup,
} from '../bot/bot-group-store.js';

const groupParamsSchema = z.object({
  groupId: z.string().min(1).max(200),
});

const memberParamsSchema = groupParamsSchema.extend({
  botId: z.string().min(1).max(200),
});

const groupCreateBodySchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    avatar: z.string().trim().max(2000).nullable().optional(),
    botIds: z.array(z.string().trim().min(1).max(200)).min(1).max(50),
  })
  .strict();

const groupPatchBodySchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    avatar: z.string().trim().max(2000).nullable().optional(),
  })
  .strict();

const memberAddBodySchema = z
  .object({
    botId: z.string().trim().min(1).max(200),
  })
  .strict();

const groupMessageBodySchema = z
  .object({
    // 默认 runner 的 clientRequestId 形如 `bot-group:${groupId}:${messageId}:${botId}`，
    // streamRequestSchema 上限 128 字符；groupId / botId 为 36 位 UUID，messageId 限 40 以内。
    messageId: z.string().trim().min(1).max(40),
    expectedRevision: z.number().int().min(1).optional(),
    text: z.string().trim().min(1).max(20_000),
  })
  .strict();

function sendBotGroupNotFound(reply: FastifyReply): FastifyReply {
  return reply.status(404).send({ code: 'bot_group_not_found', error: '目标群聊室不存在。' });
}

function sendMappedBotGroupError(reply: FastifyReply, error: unknown): FastifyReply | null {
  if (!(error instanceof BotGroupError)) return null;
  return reply.status(error.statusCode).send({ code: error.code, error: error.message });
}

export async function registerBotGroupRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/bot-groups',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      return reply.send({ ok: true, groups: listBotGroups(user.sub) });
    },
  );

  app.post(
    '/bot-groups',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const body = parseBody(groupCreateBodySchema, request.body);
      try {
        const group = createBotGroup({
          ownerUserId: user.sub,
          name: body.name,
          ...(body.avatar !== undefined ? { avatar: body.avatar } : {}),
          botIds: body.botIds,
        });
        return reply.status(201).send({ ok: true, group });
      } catch (error) {
        const mapped = sendMappedBotGroupError(reply, error);
        if (mapped) return mapped;
        throw error;
      }
    },
  );

  app.get(
    '/bot-groups/:groupId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { groupId } = parseParams(groupParamsSchema, request.params);
      const group = getBotGroup(user.sub, groupId);
      if (!group) return sendBotGroupNotFound(reply);
      return reply.send({ ok: true, group });
    },
  );

  app.patch(
    '/bot-groups/:groupId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { groupId } = parseParams(groupParamsSchema, request.params);
      const body = parseBody(groupPatchBodySchema, request.body);
      try {
        const group = updateBotGroup(user.sub, groupId, {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.avatar !== undefined ? { avatar: body.avatar } : {}),
        });
        return reply.send({ ok: true, group });
      } catch (error) {
        const mapped = sendMappedBotGroupError(reply, error);
        if (mapped) return mapped;
        throw error;
      }
    },
  );

  app.delete(
    '/bot-groups/:groupId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { groupId } = parseParams(groupParamsSchema, request.params);
      const deleted = deleteBotGroup(user.sub, groupId);
      if (!deleted) return sendBotGroupNotFound(reply);
      return reply.send({ ok: true });
    },
  );

  app.post(
    '/bot-groups/:groupId/members',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { groupId } = parseParams(groupParamsSchema, request.params);
      const body = parseBody(memberAddBodySchema, request.body);
      try {
        const group = addBotGroupMember({
          ownerUserId: user.sub,
          groupId,
          botId: body.botId,
        });
        return reply.status(201).send({ ok: true, group });
      } catch (error) {
        const mapped = sendMappedBotGroupError(reply, error);
        if (mapped) return mapped;
        throw error;
      }
    },
  );

  app.delete(
    '/bot-groups/:groupId/members/:botId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { groupId, botId } = parseParams(memberParamsSchema, request.params);
      try {
        const group = removeBotGroupMember({
          ownerUserId: user.sub,
          groupId,
          botId,
        });
        return reply.send({ ok: true, group });
      } catch (error) {
        const mapped = sendMappedBotGroupError(reply, error);
        if (mapped) return mapped;
        throw error;
      }
    },
  );

  app.post(
    '/bot-groups/:groupId/messages',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { groupId } = parseParams(groupParamsSchema, request.params);
      const body = parseBody(groupMessageBodySchema, request.body);
      try {
        const result = await sendBotGroupMessage({
          ownerUserId: user.sub,
          groupId,
          messageId: body.messageId,
          ...(body.expectedRevision !== undefined
            ? { expectedRevision: body.expectedRevision }
            : {}),
          text: body.text,
        });
        return reply.send({ ok: true, ...result });
      } catch (error) {
        const mapped = sendMappedBotGroupError(reply, error);
        if (mapped) return mapped;
        throw error;
      }
    },
  );
}
