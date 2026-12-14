/**
 * 「存储与清理」页的占用统计与历史明细裁剪入口。
 *
 * ## 权限口径（与 `settings-session-auto-delete.ts` 一致）
 *
 * - **读**：所有登录用户。概览只包含字节数与表名，不含任何会话内容。
 * - **写 / 执行**：仅主管理员（`isPrimaryAdminUser`，按 user id 判定而不是邮箱 ——
 *   账号可自助修改，按邮箱判定会让改过账号的管理员失去入口）。
 *
 * ## 为什么没有「压缩数据库」这个接口
 *
 * 10 GB 库的 `VACUUM` 是同步、不可中断的整库重写，放在这里就意味着页面上点一次
 * 按钮、全站所有会话卡住数分钟。空间回收改由独立进程的
 * `scripts/compact-gateway-db.ts` 完成（`VACUUM INTO` 一份紧凑副本，不动原库），
 * 页面只负责展示「有多少空闲页可回收」并把命令给到用户。
 */

import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { isPrimaryAdminUser, requireAuth, type JwtPayload } from '../infra/auth.js';
import { parseBody } from '../infra/parse-request.js';
import {
  MAX_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  previewStoragePrune,
  readStorageOverview,
  runStoragePrune,
} from '../session/storage-maintenance.js';

const pruneSchema = z.object({
  olderThanDays: z.number().int().min(MIN_RETENTION_DAYS).max(MAX_RETENTION_DAYS),
});

/** 同一时刻只允许一轮裁剪：两次并发点击只会互相争锁并放大阻塞。 */
let pruneRunning = false;

function requirePrimaryAdmin(request: { user?: unknown }, reply: FastifyReply): boolean {
  const userId = (request.user as JwtPayload | undefined)?.sub;
  if (typeof userId === 'string' && isPrimaryAdminUser(userId)) return true;
  reply.status(403).send({ error: '仅管理员可以执行历史明细裁剪。' });
  return false;
}

export async function registerSettingsStorageRoutes(app: FastifyInstance): Promise<void> {
  app.get('/settings/storage/overview', { onRequest: [requireAuth] }, async (request) => {
    const query = request.query as { analyze?: string } | undefined;
    return readStorageOverview({ analyzeTables: query?.analyze === '1' });
  });

  app.post(
    '/settings/storage/prune/preview',
    { onRequest: [requireAuth] },
    async (request, reply) => {
      if (!requirePrimaryAdmin(request, reply)) return reply;
      const body = parseBody(pruneSchema, request.body);
      return previewStoragePrune(body.olderThanDays);
    },
  );

  app.post('/settings/storage/prune/run', { onRequest: [requireAuth] }, async (request, reply) => {
    if (!requirePrimaryAdmin(request, reply)) return reply;
    if (pruneRunning) {
      return reply.status(409).send({ error: '已有一轮裁剪正在执行，请稍后再试。' });
    }
    const body = parseBody(pruneSchema, request.body);
    pruneRunning = true;
    try {
      return await runStoragePrune(body.olderThanDays);
    } finally {
      pruneRunning = false;
    }
  });
}
