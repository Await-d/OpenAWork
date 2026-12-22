/**
 * Bot 记忆与自治路由（P4 · 261221-Bot能力加强实施方案）。
 *
 * - POST /bots/:botId/memory/upkeep          触发记忆整理（单飞、后台会话）
 * - GET  /bots/:botId/memory/revisions       列出记忆历史版本
 * - POST /bots/:botId/memory/restore/:revisionId  恢复到历史版本
 * - POST /bots/:botId/look-around            触发只读巡检（单飞、后台会话）
 * - POST /bots/:botId/assign                 把通知 / 任务分配给 Bot 并唤醒
 *
 * 所有端点要求 JWT 且按 owner_user_id 隔离（非归属 404）。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { parseBody, parseParams, parseQuery } from '../infra/parse-request.js';
import {
  BotAutonomyError,
  assignItemToBot,
  runBotLookAround,
  runBotMemoryUpkeep,
} from '../bot/bot-autonomy.js';
import {
  BotAutonomySettingsError,
  getBotAutonomySettings,
  markBotAutonomyRun,
  upsertBotAutonomySettings,
} from '../bot/bot-autonomy-settings.js';
import {
  BotMemoryStoreError,
  listBotMemoryRevisions,
  restoreBotMemoryRevision,
} from '../bot/bot-memory-store.js';
import { getBotById, type BotRecord } from '../bot/bot-store.js';

const botParamsSchema = z.object({
  botId: z.string().min(1).max(200),
});

const restoreParamsSchema = botParamsSchema.extend({
  revisionId: z.string().min(1).max(200),
});

const upkeepBodySchema = z
  .object({
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

const revisionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const assignBodySchema = z
  .object({
    kind: z.enum(['notification', 'task']),
    id: z.string().trim().min(1).max(200),
  })
  .strict();

const autonomySettingsBodySchema = z
  .object({
    memoryUpkeepEnabled: z.boolean().optional(),
    memoryUpkeepIntervalMs: z.number().int().min(60_000).max(2_592_000_000).optional(),
    lookAroundEnabled: z.boolean().optional(),
    lookAroundIntervalMs: z.number().int().min(60_000).max(2_592_000_000).optional(),
  })
  .strict();

function shapeBot(bot: BotRecord) {
  return {
    id: bot.id,
    ownerUserId: bot.ownerUserId,
    name: bot.name,
    avatar: bot.avatar,
    purpose: bot.purpose,
    persona: bot.persona,
    memory: bot.memory,
    agentId: bot.agentId,
    providerId: bot.providerId,
    workspaceRoot: bot.workspaceRoot,
    status: bot.status,
    createdAt: bot.createdAt,
    updatedAt: bot.updatedAt,
  };
}

function replyBotAutonomyError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof BotAutonomyError) {
    switch (error.code) {
      case 'bot_not_found':
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      case 'bot_not_active':
        return reply.status(409).send({ code: 'bot_not_active', error: 'Bot 当前不可用。' });
      case 'bot_assign_target_not_found':
        return reply
          .status(404)
          .send({ code: 'bot_assign_target_not_found', error: '分配目标不存在。' });
      case 'bot_memory_too_long':
        return reply.status(400).send({ code: 'bot_memory_too_long', error: error.message });
    }
  }
  if (error instanceof BotMemoryStoreError) {
    if (error.code === 'bot_memory_revision_not_found') {
      return reply
        .status(404)
        .send({ code: 'bot_memory_revision_not_found', error: '记忆历史版本不存在。' });
    }
    if (error.code === 'bot_memory_too_long') {
      return reply.status(400).send({ code: 'bot_memory_too_long', error: error.message });
    }
  }
  if (error instanceof BotAutonomySettingsError) {
    if (error.code === 'bot_not_found') {
      return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
    }
    if (error.code === 'bot_autonomy_invalid_interval') {
      return reply
        .status(400)
        .send({ code: 'bot_autonomy_invalid_interval', error: error.message });
    }
  }
  throw error;
}

export async function registerBotAutonomyRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/bots/:botId/memory/upkeep',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      if (!getBotById(user.sub, botId)) {
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      }
      const body = parseBody(upkeepBodySchema, request.body ?? {});
      try {
        const result = await runBotMemoryUpkeep({
          ownerUserId: user.sub,
          botId,
          ...(body.reason ? { reason: body.reason } : {}),
        });
        if (!result.ok) {
          return reply.status(409).send({
            code: 'bot_memory_upkeep_already_running',
            error: '该 Bot 正在进行记忆整理，请稍后再试。',
          });
        }
        // 手动触发同样记一次「上次整理」：此前只有后台调度会 mark，手动跑完页面仍显示「从未」。
        markBotAutonomyRun(user.sub, botId, 'memory_upkeep');
        return reply.status(202).send({ ok: true, sessionId: result.sessionId });
      } catch (error) {
        return replyBotAutonomyError(reply, error);
      }
    },
  );

  app.get(
    '/bots/:botId/memory/revisions',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      if (!getBotById(user.sub, botId)) {
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      }
      const query = parseQuery(revisionsQuerySchema, request.query);
      return reply.send({
        ok: true,
        revisions: listBotMemoryRevisions({
          ownerUserId: user.sub,
          botId,
          limit: query.limit,
        }),
      });
    },
  );

  app.post(
    '/bots/:botId/memory/restore/:revisionId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId, revisionId } = parseParams(restoreParamsSchema, request.params);
      if (!getBotById(user.sub, botId)) {
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      }
      try {
        const updated = restoreBotMemoryRevision({
          ownerUserId: user.sub,
          botId,
          revisionId,
        });
        if (!updated) {
          return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
        }
        return reply.send({ ok: true, bot: shapeBot(updated), memory: updated.memory });
      } catch (error) {
        return replyBotAutonomyError(reply, error);
      }
    },
  );

  app.post(
    '/bots/:botId/look-around',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      if (!getBotById(user.sub, botId)) {
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      }
      try {
        const result = await runBotLookAround({ ownerUserId: user.sub, botId });
        if (!result.ok) {
          return reply.status(409).send({
            code: 'bot_look_around_already_running',
            error: '该 Bot 正在进行巡检，请稍后再试。',
          });
        }
        // 手动触发同样记一次「上次巡检」，与自动调度同口径。
        markBotAutonomyRun(user.sub, botId, 'look_around');
        return reply.status(202).send({ ok: true, sessionId: result.sessionId });
      } catch (error) {
        return replyBotAutonomyError(reply, error);
      }
    },
  );

  app.post(
    '/bots/:botId/assign',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      if (!getBotById(user.sub, botId)) {
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      }
      const body = parseBody(assignBodySchema, request.body ?? {});
      try {
        const result = await assignItemToBot({
          ownerUserId: user.sub,
          botId,
          kind: body.kind,
          id: body.id,
        });
        if (!result.ok) {
          return reply.status(409).send({
            code: 'bot_assign_already_running',
            error: '该 Bot 正在处理分配请求，请稍后再试。',
          });
        }
        return reply.status(202).send({ ok: true, sessionId: result.sessionId });
      } catch (error) {
        return replyBotAutonomyError(reply, error);
      }
    },
  );

  app.get(
    '/bots/:botId/autonomy',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      if (!getBotById(user.sub, botId)) {
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      }
      return reply.send({ ok: true, settings: getBotAutonomySettings(user.sub, botId) });
    },
  );

  app.put(
    '/bots/:botId/autonomy',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      if (!getBotById(user.sub, botId)) {
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      }
      const body = parseBody(autonomySettingsBodySchema, request.body ?? {});
      try {
        const settings = upsertBotAutonomySettings(user.sub, botId, body);
        return reply.send({ ok: true, settings });
      } catch (error) {
        return replyBotAutonomyError(reply, error);
      }
    },
  );
}
