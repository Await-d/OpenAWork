/**
 * Bot / 数字同事 REST 路由（BOT-01…06）：
 *
 * - GET    /bots
 * - POST   /bots
 * - GET    /bots/:botId
 * - PATCH  /bots/:botId
 * - DELETE /bots/:botId
 * - GET    /bots/:botId/memory
 * - PUT    /bots/:botId/memory
 * - GET    /bots/:botId/home
 * - GET    /bots/:botId/audit
 * - GET    /bots/:botId/triggers
 * - POST   /bots/:botId/triggers
 * - DELETE /bots/:botId/triggers/:triggerId
 * - GET    /bots/:botId/who-can-ask
 * - PUT    /bots/:botId/who-can-ask
 *
 * 所有端点要求 JWT 且按 owner_user_id 隔离（非归属 404）。渠道 / 定时触发分别复用
 * 既有 channels autoReply 链路与 cronScheduler；不新建任务模型。
 */

import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { parseBody, parseParams, parseQuery } from '../infra/parse-request.js';
import { validateWorkspacePath } from '../workspace/workspace-paths.js';
import {
  BOT_STATUSES,
  BOT_TRIGGER_TYPES,
  BOT_WHO_CAN_ASK_SUBJECT_TYPES,
  botStatusSchema,
  botWhoCanAskSubjectTypeSchema,
  composeBotCronPrompt,
  createBot,
  createBotTrigger,
  deleteBot,
  deleteBotTrigger,
  getBotById,
  getBotHome,
  getBotTrigger,
  listBotAuditLogs,
  listBots,
  listBotTriggers,
  listBotWhoCanAsk,
  logBotAudit,
  replaceBotWhoCanAsk,
  updateBot,
  updateBotMemory,
  type BotRecord,
  type BotWhoCanAskSubjectType,
} from '../bot/bot-store.js';
import { cronScheduler, collectJobIssues } from '../cron/router.js';
import { publishCronJobsChanged } from '../cron/cron-events-bus.js';
import type { CronJobRecord } from '../cron/types.js';

const botParamsSchema = z.object({
  botId: z.string().min(1).max(200),
});

const triggerParamsSchema = botParamsSchema.extend({
  triggerId: z.string().min(1).max(200),
});

const whoCanAskRuleSchema = z.object({
  subjectType: botWhoCanAskSubjectTypeSchema,
  subjectId: z.string().trim().max(200).optional(),
});

const whoCanAskBodySchema = z.object({
  rules: z.array(whoCanAskRuleSchema).max(50),
});

const memoryBodySchema = z.object({
  memory: z.string().max(100_000),
});

const botCreateBodySchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    avatar: z.string().trim().max(2000).nullable().optional(),
    purpose: z.string().max(4000).optional(),
    persona: z.string().max(8000).optional(),
    memory: z.string().max(100_000).optional(),
    agentId: z.string().trim().min(1).max(200).nullable().optional(),
    providerId: z.string().trim().min(1).max(200).nullable().optional(),
    workspaceRoot: z.string().trim().max(4096).nullable().optional(),
    status: botStatusSchema.optional(),
    whoCanAsk: z.array(whoCanAskRuleSchema).max(50).optional(),
  })
  .strict();

const botPatchBodySchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    avatar: z.string().trim().max(2000).nullable().optional(),
    purpose: z.string().max(4000).optional(),
    persona: z.string().max(8000).optional(),
    memory: z.string().max(100_000).optional(),
    agentId: z.string().trim().min(1).max(200).nullable().optional(),
    providerId: z.string().trim().min(1).max(200).nullable().optional(),
    workspaceRoot: z.string().trim().max(4096).nullable().optional(),
    status: botStatusSchema.optional(),
  })
  .strict();

const channelTriggerConfigSchema = z.object({
  channelId: z.string().trim().min(1).max(200),
  chatId: z.string().trim().min(1).max(200).optional(),
  requireMention: z.boolean().optional(),
});

const scheduleTriggerConfigSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  prompt: z.string().min(1).max(20_000),
  scheduleKind: z.enum(['at', 'every', 'cron']),
  scheduleAt: z.number().finite().nullable().optional(),
  scheduleEvery: z.number().int().positive().nullable().optional(),
  scheduleExpr: z.string().nullable().optional(),
  scheduleTz: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
});

const triggerBodySchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('channel'),
    config: channelTriggerConfigSchema,
    enabled: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('schedule'),
    config: scheduleTriggerConfigSchema,
    enabled: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('github'),
    config: z.record(z.unknown()),
    enabled: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('webhook'),
    config: z.record(z.unknown()),
    enabled: z.boolean().optional(),
  }),
]);

const auditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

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

function normalizeWorkspaceRootInput(
  raw: string | null | undefined,
): { ok: true; value: string | null | undefined } | { ok: false } {
  if (raw === undefined || raw === null || raw.trim().length === 0) {
    return { ok: true, value: raw === null ? null : undefined };
  }
  const safe = validateWorkspacePath(raw.trim());
  if (!safe) return { ok: false };
  return { ok: true, value: safe };
}

function loadOwnedBotOr404(ownerUserId: string, botId: string): BotRecord | null {
  return getBotById(ownerUserId, botId);
}

export async function registerBotsRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/bots',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const bots = listBots(user.sub);
      return reply.send({ ok: true, bots: bots.map(shapeBot) });
    },
  );

  app.post(
    '/bots',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const body = parseBody(botCreateBodySchema, request.body);
      const workspace = normalizeWorkspaceRootInput(body.workspaceRoot);
      if (!workspace.ok) {
        return reply
          .status(400)
          .send({ code: 'workspace_forbidden', error: 'workspaceRoot 不在允许的工作区范围内。' });
      }
      const bot = createBot(user.sub, {
        name: body.name,
        ...(body.avatar !== undefined ? { avatar: body.avatar } : {}),
        ...(body.purpose !== undefined ? { purpose: body.purpose } : {}),
        ...(body.persona !== undefined ? { persona: body.persona } : {}),
        ...(body.memory !== undefined ? { memory: body.memory } : {}),
        ...(body.agentId !== undefined ? { agentId: body.agentId } : {}),
        ...(body.providerId !== undefined ? { providerId: body.providerId } : {}),
        ...(workspace.value !== undefined ? { workspaceRoot: workspace.value } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.whoCanAsk !== undefined ? { whoCanAsk: body.whoCanAsk } : {}),
      });
      return reply.status(201).send({ ok: true, bot: shapeBot(bot) });
    },
  );

  app.get(
    '/bots/:botId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      const bot = loadOwnedBotOr404(user.sub, botId);
      if (!bot)
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      return reply.send({
        ok: true,
        bot: shapeBot(bot),
        triggers: listBotTriggers(bot.id),
        whoCanAsk: listBotWhoCanAsk(bot.id),
      });
    },
  );

  app.patch(
    '/bots/:botId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      const body = parseBody(botPatchBodySchema, request.body);
      const workspace = normalizeWorkspaceRootInput(body.workspaceRoot);
      if (!workspace.ok) {
        return reply
          .status(400)
          .send({ code: 'workspace_forbidden', error: 'workspaceRoot 不在允许的工作区范围内。' });
      }
      const updated = updateBot(user.sub, botId, {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.avatar !== undefined ? { avatar: body.avatar } : {}),
        ...(body.purpose !== undefined ? { purpose: body.purpose } : {}),
        ...(body.persona !== undefined ? { persona: body.persona } : {}),
        ...(body.memory !== undefined ? { memory: body.memory } : {}),
        ...(body.agentId !== undefined ? { agentId: body.agentId } : {}),
        ...(body.providerId !== undefined ? { providerId: body.providerId } : {}),
        ...(workspace.value !== undefined ? { workspaceRoot: workspace.value } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
      });
      if (!updated)
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      return reply.send({ ok: true, bot: shapeBot(updated) });
    },
  );

  app.delete(
    '/bots/:botId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      const bot = loadOwnedBotOr404(user.sub, botId);
      if (!bot)
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      for (const trigger of listBotTriggers(bot.id)) {
        if (trigger.type !== 'schedule') continue;
        const cronJobId = trigger.config['cronJobId'];
        if (typeof cronJobId === 'string' && cronJobId.length > 0) {
          try {
            cronScheduler.removeJob(cronJobId);
            publishCronJobsChanged({ userId: user.sub, reason: 'deleted', jobId: cronJobId });
          } catch {
            // 绑定任务已不存在时忽略，Bot 删除本身继续。
          }
        }
      }
      deleteBot(user.sub, botId);
      return reply.send({ ok: true });
    },
  );

  app.get(
    '/bots/:botId/memory',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      const bot = loadOwnedBotOr404(user.sub, botId);
      if (!bot)
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      return reply.send({ ok: true, memory: bot.memory });
    },
  );

  app.put(
    '/bots/:botId/memory',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      const body = parseBody(memoryBodySchema, request.body);
      const updated = updateBotMemory(user.sub, botId, body.memory);
      if (!updated)
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      return reply.send({ ok: true, memory: updated.memory });
    },
  );

  app.get(
    '/bots/:botId/home',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      const bot = loadOwnedBotOr404(user.sub, botId);
      if (!bot)
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      return reply.send({
        ok: true,
        bot: shapeBot(bot),
        triggers: listBotTriggers(bot.id),
        whoCanAsk: listBotWhoCanAsk(bot.id),
        home: getBotHome(user.sub, bot),
      });
    },
  );

  app.get(
    '/bots/:botId/audit',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      const query = parseQuery(auditQuerySchema, request.query);
      if (!loadOwnedBotOr404(user.sub, botId)) {
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      }
      return reply.send({ ok: true, logs: listBotAuditLogs(user.sub, botId, query.limit) });
    },
  );

  app.get(
    '/bots/:botId/who-can-ask',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      if (!loadOwnedBotOr404(user.sub, botId)) {
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      }
      return reply.send({ ok: true, rules: listBotWhoCanAsk(botId) });
    },
  );

  app.put(
    '/bots/:botId/who-can-ask',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      const body = parseBody(whoCanAskBodySchema, request.body);
      if (!loadOwnedBotOr404(user.sub, botId)) {
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      }
      const invalid = body.rules.find(
        (rule) =>
          (rule.subjectType === 'user' ||
            rule.subjectType === 'role' ||
            rule.subjectType === 'team') &&
          !(rule.subjectId ?? '').trim(),
      );
      if (invalid) {
        return reply.status(400).send({
          code: 'invalid_who_can_ask_rule',
          error: 'user / role / team 规则必须提供 subjectId。',
        });
      }
      const rules = replaceBotWhoCanAsk(
        user.sub,
        botId,
        body.rules.map((rule) => ({
          subjectType: rule.subjectType,
          ...(rule.subjectId !== undefined ? { subjectId: rule.subjectId } : {}),
        })),
      );
      logBotAudit({
        action: 'bot_config',
        botId,
        ownerUserId: user.sub,
        summary: `更新 who-can-ask 规则（${rules.length} 条）`,
        actorUserId: user.sub,
      });
      return reply.send({ ok: true, rules });
    },
  );

  app.get(
    '/bots/:botId/triggers',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      if (!loadOwnedBotOr404(user.sub, botId)) {
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      }
      return reply.send({ ok: true, triggers: listBotTriggers(botId) });
    },
  );

  app.post(
    '/bots/:botId/triggers',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      const bot = loadOwnedBotOr404(user.sub, botId);
      if (!bot)
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      const body = parseBody(triggerBodySchema, request.body);

      if (body.type === 'schedule') {
        const config = body.config;
        const now = Date.now();
        const job: CronJobRecord = {
          id: randomUUID(),
          user_id: user.sub,
          name: config.name ?? `${bot.name} 定时任务`,
          schedule_kind: config.scheduleKind,
          schedule_at: config.scheduleAt ?? null,
          schedule_every: config.scheduleEvery ?? null,
          schedule_expr: config.scheduleExpr ?? null,
          schedule_tz: config.scheduleTz ?? 'UTC',
          prompt: composeBotCronPrompt(bot, config.prompt),
          agent_id: bot.agentId,
          model: null,
          working_folder: bot.workspaceRoot,
          session_id: null,
          delivery_mode: 'none',
          delivery_target: null,
          plugin_id: null,
          plugin_chat_id: null,
          enabled: config.enabled ?? body.enabled ?? true,
          delete_after_run: false,
          max_iterations: 10,
          last_fired_at: null,
          fire_count: 0,
          created_at: now,
          updated_at: now,
        };
        const issues = collectJobIssues(job);
        if (issues.length > 0) {
          return reply.status(400).send({
            code: 'invalid_schedule_trigger',
            error: issues.join('；'),
            issues: issues.map((message) => ({ message })),
          });
        }
        cronScheduler.addJob(job);
        publishCronJobsChanged({ userId: user.sub, reason: 'created', jobId: job.id });
        const trigger = createBotTrigger({
          botId,
          type: 'schedule',
          config: {
            cronJobId: job.id,
            prompt: config.prompt,
            scheduleKind: config.scheduleKind,
            ...(config.scheduleAt !== undefined ? { scheduleAt: config.scheduleAt } : {}),
            ...(config.scheduleEvery !== undefined ? { scheduleEvery: config.scheduleEvery } : {}),
            ...(config.scheduleExpr !== undefined ? { scheduleExpr: config.scheduleExpr } : {}),
            ...(config.scheduleTz !== undefined ? { scheduleTz: config.scheduleTz } : {}),
            ...(config.name !== undefined ? { name: config.name } : {}),
          },
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        });
        logBotAudit({
          action: 'bot_config',
          botId,
          ownerUserId: user.sub,
          summary: `绑定定时任务触发：${job.name}`,
          detail: `cronJobId=${job.id}`,
          actorUserId: user.sub,
        });
        return reply.status(201).send({ ok: true, trigger, cronJobId: job.id });
      }

      const trigger = createBotTrigger({
        botId,
        type: body.type,
        config: body.config,
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      });
      logBotAudit({
        action: 'bot_config',
        botId,
        ownerUserId: user.sub,
        summary: `新增 ${body.type} 触发器`,
        actorUserId: user.sub,
      });
      return reply.status(201).send({ ok: true, trigger });
    },
  );

  app.delete(
    '/bots/:botId/triggers/:triggerId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId, triggerId } = parseParams(triggerParamsSchema, request.params);
      if (!loadOwnedBotOr404(user.sub, botId)) {
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      }
      const trigger = getBotTrigger(botId, triggerId);
      if (!trigger)
        return reply.status(404).send({ code: 'trigger_not_found', error: '目标触发器不存在。' });
      if (trigger.type === 'schedule') {
        const cronJobId = trigger.config['cronJobId'];
        if (typeof cronJobId === 'string' && cronJobId.length > 0) {
          try {
            cronScheduler.removeJob(cronJobId);
            publishCronJobsChanged({ userId: user.sub, reason: 'deleted', jobId: cronJobId });
          } catch {
            // 任务已不存在忽略
          }
        }
      }
      deleteBotTrigger(botId, triggerId);
      return reply.send({ ok: true });
    },
  );
}

// 导出给测试 / 其它模块复用的常量类型断言
export const BOT_ROUTE_CONSTANTS = {
  statuses: BOT_STATUSES,
  triggerTypes: BOT_TRIGGER_TYPES,
  subjectTypes: BOT_WHO_CAN_ASK_SUBJECT_TYPES,
} as const;
export type { BotWhoCanAskSubjectType };
