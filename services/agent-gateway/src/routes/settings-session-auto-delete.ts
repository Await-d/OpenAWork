/**
 * 「存储与清理」设置页的后端入口：会话自动清理的配置读写 + 预览 / 立即运行。
 *
 * ## 权限口径
 *
 * **读**对所有登录用户开放（表单要能显示当前值），**写与执行**只给主管理员 ——
 * 这条能力会删除所有用户的会话，与 `/settings/message-limits` 同级。
 * 判定按 **user id**（`isPrimaryAdminUser`）而不是邮箱：登录账号可自助修改，
 * 按邮箱判定会让改过账号的管理员失去入口。
 *
 * ## 预览与立即运行的差别（不可合并）
 *
 * - `POST /preview` 强制 `dryRun: true`，**允许**带未保存的表单值：用户想「先调天数
 *   看看会删多少」是正当需求，不让传就等于逼他先保存一份可能错误的配置。
 * - `POST /run` **不接受任何覆盖**，只用已保存/生效的配置，且要求当前处于启用状态：
 *   它真的删数据。拿一份「用户改到一半、还没保存」的值去删是不可接受的 ——
 *   表单里少按一次保存就该是「什么都没发生」，而不是「删错了 300 个会话」。
 *
 * 两者都走同一条 `runSessionAutoDeleteSweepNow` → `executeSweep`，因此判定与上限
 * 完全一致，预览的结论对得上真实执行的结果。
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  acceptEmptyJsonBody,
  isPrimaryAdminUser,
  requireAuth,
  type JwtPayload,
} from '../infra/auth.js';
import { parseBody } from '../infra/parse-request.js';
import {
  applySessionAutoDeleteSchedule,
  isSessionAutoDeleteSweepRunning,
  runSessionAutoDeleteSweepNow,
} from '../session/session-auto-delete.js';
import {
  readSessionAutoDeleteSnapshot,
  resolveSessionAutoDeleteConfigWithSource,
  sessionAutoDeleteSettingsSchema,
  writeSessionAutoDeleteSettings,
} from '../session/session-auto-delete-store.js';

/**
 * 预览请求：只允许覆盖「影响候选集」的字段。
 *
 * 定时相关（`intervalHours` / `startDelayMs`）不在其中 —— 它们对一次 sweep 的结果
 * 毫无影响，放进来的唯一效果是让请求体与响应体的形状对不上。
 */
const previewSchema = z
  .object({
    idleDays: sessionAutoDeleteSettingsSchema.shape.idleDays.optional(),
    maxRootsPerSweep: sessionAutoDeleteSettingsSchema.shape.maxRootsPerSweep.optional(),
    maxSessionsPerSweep: sessionAutoDeleteSettingsSchema.shape.maxSessionsPerSweep.optional(),
    maxScannedRootsPerSweep:
      sessionAutoDeleteSettingsSchema.shape.maxScannedRootsPerSweep.optional(),
    batchSize: sessionAutoDeleteSettingsSchema.shape.batchSize.optional(),
  })
  .strict();

function isPrimaryAdmin(userId: string): boolean {
  return isPrimaryAdminUser(userId);
}

function requirePrimaryAdmin(
  request: { user?: unknown },
  reply: { status: (code: number) => { send: (body: unknown) => unknown } },
): boolean {
  const userId = (request.user as JwtPayload | undefined)?.sub;
  if (typeof userId === 'string' && isPrimaryAdmin(userId)) return true;
  reply.status(403).send({ error: '仅管理员可以修改或执行会话自动清理。' });
  return false;
}

export async function registerSettingsSessionAutoDeleteRoutes(app: FastifyInstance): Promise<void> {
  app.get('/settings/session-auto-delete', { onRequest: [requireAuth] }, async (request) => {
    const userId = (request.user as JwtPayload).sub;
    return readSessionAutoDeleteSnapshot(isPrimaryAdmin(userId));
  });

  app.put('/settings/session-auto-delete', { onRequest: [requireAuth] }, async (request, reply) => {
    if (!requirePrimaryAdmin(request, reply)) return reply;
    const settings = parseBody(sessionAutoDeleteSettingsSchema, request.body);
    writeSessionAutoDeleteSettings(settings);
    // **热生效**：按新配置重建定时器（开启 / 关闭 / 改间隔都走这一条）。
    // 漏掉这一步的后果是「页面显示已启用，实际什么都没发生」，直到下次重启网关。
    applySessionAutoDeleteSchedule();
    return readSessionAutoDeleteSnapshot(true);
  });

  app.post(
    '/settings/session-auto-delete/preview',
    { onRequest: [requireAuth] },
    async (request, reply) => {
      if (!requirePrimaryAdmin(request, reply)) return reply;
      if (isSessionAutoDeleteSweepRunning()) {
        return reply.status(409).send({ error: '已有一轮清理正在执行，请稍后再试。' });
      }
      const override = parseBody(previewSchema, request.body ?? {});
      const outcome = await runSessionAutoDeleteSweepNow({ ...override, dryRun: true });
      return { running: false, ...outcome };
    },
  );

  app.post(
    '/settings/session-auto-delete/run',
    // 该端点不读请求体；容忍客户端多带的 `Content-Type: application/json`（无 body），
    // 否则 Fastify 会在进 handler 前以 FST_ERR_CTP_EMPTY_JSON_BODY 拒绝（同 /auth/2fa/setup）。
    { onRequest: [requireAuth], preParsing: acceptEmptyJsonBody },
    async (request, reply) => {
      if (!requirePrimaryAdmin(request, reply)) return reply;
      const { config } = resolveSessionAutoDeleteConfigWithSource();
      if (config === null) {
        return reply.status(400).send({ error: '请先保存并启用会话自动清理，再执行。' });
      }
      if (isSessionAutoDeleteSweepRunning()) {
        return reply.status(409).send({ error: '已有一轮清理正在执行，请稍后再试。' });
      }
      // 不传覆盖：见文件头注释「预览与立即运行的差别」。
      const outcome = await runSessionAutoDeleteSweepNow();
      return { running: false, ...outcome };
    },
  );
}
