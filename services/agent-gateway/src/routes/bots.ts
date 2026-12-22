/**
 * Bot / 数字同事 REST 路由（BOT-01…06）：
 *
 * - GET    /bots
 * - POST   /bots
 * - GET    /bots/:botId
 * - PATCH  /bots/:botId
 * - DELETE /bots/:botId
 * - POST   /bots/:botId/chat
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
  type BotTriggerRecord,
  type BotWhoCanAskSubjectType,
} from '../bot/bot-store.js';
import { createBotChatSession } from '../bot/bot-session.js';
import { removeBotFromBotGroups } from '../bot/bot-group-store.js';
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

const githubTriggerConfigSchema = z
  .object({
    repo: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[^/\s]+\/[^/\s]+$/, '仓库格式应为 owner/repo。'),
    events: z.array(z.string().trim().min(1).max(120)).min(1).max(30),
    promptTemplate: z.string().max(8000).optional(),
  })
  .strict();

const webhookTriggerConfigSchema = z
  .object({
    secret: z.string().trim().min(1).max(500),
    promptTemplate: z.string().max(8000).optional(),
  })
  .strict();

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
    config: githubTriggerConfigSchema,
    enabled: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('webhook'),
    config: webhookTriggerConfigSchema,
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

/** webhook 触发器的 secret 只写不读：所有响应中脱敏为固定占位符（前端据此显示「密钥已配置」）。 */
function redactTriggerForResponse(trigger: BotTriggerRecord): BotTriggerRecord {
  if (trigger.type !== 'webhook') return trigger;
  const secret = trigger.config['secret'];
  if (typeof secret !== 'string' || secret.length === 0) return trigger;
  return { ...trigger, config: { ...trigger.config, secret: '••••••' } };
}

function findInvalidWhoCanAskRule(
  rules: Array<{ subjectType: BotWhoCanAskSubjectType; subjectId?: string }>,
): { subjectType: BotWhoCanAskSubjectType; subjectId?: string } | undefined {
  return rules.find(
    (rule) =>
      (rule.subjectType === 'user' || rule.subjectType === 'role' || rule.subjectType === 'team') &&
      !(rule.subjectId ?? '').trim(),
  );
}

/**
 * 让该 Bot 的 schedule 触发器与 `bot_triggers.enabled` 保持同步。
 *
 * 生命周期不变量：
 * - Bot 处于 `paused` / `archived` 时，它名下所有 schedule cron 任务必须 `enabled=false`；
 * - Bot 恢复为 `active` 时，只重新启用「以 Bot 当前状态重新生成 prompt」的 schedule 任务，
 *   且只对触发器 `enabled=1` 的任务生效（用户单独禁用的触发器不能借 Bot 恢复复活）。
 *
 * 为什么不能只在创建时做一次：此前 PATCH status 从不碰 cronScheduler，Bot 暂停后定时任务
 * 依然按点触发、继续跑 LLM；归档/暂停语义形同虚设。
 *
 * cron 任务以「存在 + 触发器 config.cronJobId 指向它」为准；找不到的 job 直接跳过（被单独删除
 * 的任务不应该阻塞 Bot 状态切换）。
 */
function syncBotScheduleJobs(input: {
  ownerUserId: string;
  bot: BotRecord;
  reason: 'paused' | 'archived' | 'activated';
}): void {
  const { ownerUserId, bot, reason } = input;
  const shouldEnable = reason === 'activated';
  const changed: string[] = [];
  for (const trigger of listBotTriggers(bot.id)) {
    if (trigger.type !== 'schedule') continue;
    const cronJobId = trigger.config['cronJobId'];
    if (typeof cronJobId !== 'string' || cronJobId.length === 0) continue;
    const job = cronScheduler.getJob(cronJobId);
    if (!job || job.user_id !== ownerUserId) continue;
    const nextEnabled = shouldEnable ? trigger.enabled : false;
    if (job.enabled === nextEnabled && reason !== 'activated') {
      continue;
    }
    if (reason === 'activated') {
      // 恢复 / 编辑时同步重建 prompt：Bot 的职责 / 人格 / 记忆 / agentId 可能在暂停期间改过，
      // 而 cron prompt 是创建时快照，不重建就会按旧人格 / 旧记忆继续跑。
      const taskPrompt = readScheduleTriggerTaskPrompt(trigger.config);
      if (taskPrompt !== null) {
        cronScheduler.updateJob(cronJobId, {
          enabled: nextEnabled,
          prompt: composeBotCronPrompt(bot, taskPrompt),
          agent_id: bot.agentId,
          working_folder: bot.workspaceRoot,
        });
      } else {
        cronScheduler.updateJob(cronJobId, {
          enabled: nextEnabled,
          agent_id: bot.agentId,
          working_folder: bot.workspaceRoot,
        });
      }
      if (job.enabled !== nextEnabled) {
        changed.push(cronJobId);
      }
      continue;
    }
    cronScheduler.updateJob(cronJobId, { enabled: false });
    changed.push(cronJobId);
  }
  if (changed.length > 0) {
    publishCronJobsChanged({ userId: ownerUserId, reason: 'updated', jobId: changed[0]! });
  }
}

/**
 * 从 schedule 触发器的 config 里取回「原始任务 prompt」。
 *
 * `bot_triggers.config.prompt` 存用户写的任务正文；若该键缺失（历史 / 手工迁移），
 * 返回 null —— 调用方仅更新 enabled / agent_id / working_folder，不覆盖现有 prompt。
 */
function readScheduleTriggerTaskPrompt(config: Record<string, unknown>): string | null {
  const prompt = config['prompt'];
  if (typeof prompt === 'string' && prompt.trim().length > 0) {
    return prompt.trim();
  }
  return null;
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
      if (body.whoCanAsk && findInvalidWhoCanAskRule(body.whoCanAsk)) {
        return reply.status(400).send({
          code: 'invalid_who_can_ask_rule',
          error: 'user / role / team 规则必须提供 subjectId。',
        });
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
        triggers: listBotTriggers(bot.id).map(redactTriggerForResponse),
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
      const previousBot = loadOwnedBotOr404(user.sub, botId);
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
      // 状态迁移时的 cron 联动：
      // - paused / archived → 停用该 Bot 名下所有 schedule cron 任务；
      // - 重新激活（active）→ 按当前 Bot 状态重建 prompt 并只重新启用「触发器 enabled」的任务。
      if (updated.status !== 'active') {
        syncBotScheduleJobs({
          ownerUserId: user.sub,
          bot: updated,
          reason: updated.status === 'archived' ? 'archived' : 'paused',
        });
      } else if (previousBot && previousBot.status !== 'active') {
        syncBotScheduleJobs({
          ownerUserId: user.sub,
          bot: updated,
          reason: 'activated',
        });
      } else if (previousBot) {
        // 改名 / 改人格 / 改记忆等：仍处于 active，cron 任务是创建时快照，需要重建 prompt，
        // 但不动 enabled 状态。
        syncBotScheduleJobs({ ownerUserId: user.sub, bot: updated, reason: 'activated' });
      }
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
      // 先清理群聊室成员关系（空群自动删除，非空群递增 revision 并刷新群会话人设）。
      removeBotFromBotGroups(user.sub, botId);
      deleteBot(user.sub, botId);
      return reply.send({ ok: true });
    },
  );

  app.post(
    '/bots/:botId/chat',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { botId } = parseParams(botParamsSchema, request.params);
      const bot = loadOwnedBotOr404(user.sub, botId);
      if (!bot)
        return reply.status(404).send({ code: 'bot_not_found', error: '目标 Bot 不存在。' });
      if (bot.status !== 'active') {
        return reply.status(409).send({ code: 'bot_not_active', error: 'Bot 当前不可用。' });
      }
      // Home Chat：每次新建一条绑定 Bot 身份的会话（人设 / 记忆 / agentId 随 metadata 写入）。
      const sessionId = createBotChatSession({
        ownerUserId: user.sub,
        bot,
        source: 'web-home',
      });
      return reply.status(201).send({ ok: true, sessionId });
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
      // MEMORY.md 也是 cron prompt 快照的一部分：记忆更新后按最新内容重建 task prompt，
      // 但保留原 enabled 状态（用原有 trigger.enabled 决定，不无条件重启已停用任务）。
      if (updated.status === 'active') {
        syncBotScheduleJobs({ ownerUserId: user.sub, bot: updated, reason: 'activated' });
      }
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
        triggers: listBotTriggers(bot.id).map(redactTriggerForResponse),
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
      if (findInvalidWhoCanAskRule(body.rules)) {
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
      return reply.send({
        ok: true,
        triggers: listBotTriggers(botId).map(redactTriggerForResponse),
      });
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
        // 用户意图与运行态分离：trigger.enabled 记录用户是否启用；cron job 只有在 Bot
        // active 时才真正启用（paused / archived 期间创建的任务保持停用，恢复时由
        // syncBotScheduleJobs 按 trigger.enabled 重新启用）。
        const requestedEnabled = body.enabled ?? config.enabled ?? true;
        const effectiveEnabled = bot.status === 'active' && requestedEnabled;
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
          bot_id: bot.id,
          enabled: effectiveEnabled,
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
          enabled: requestedEnabled,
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
      return reply.status(201).send({ ok: true, trigger: redactTriggerForResponse(trigger) });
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
