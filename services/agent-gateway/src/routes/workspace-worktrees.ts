/**
 * Worktree 导入 / 自动创建 / 列表 / 清理 REST 路由（WT）。
 *
 * - GET  /workspace/worktrees?repoRoot=          列出仓库 worktree（含已绑定会话）
 * - POST /sessions/:sessionId/workspace/import-worktree  绑定已有 worktree 到会话
 * - POST /sessions/:sessionId/workspace/worktree/cleanup 清理当前会话 worktree（保留分支）
 * - POST /workspace/worktrees/remove             清理指定 worktree（保留分支）
 * - POST /workspace/worktrees/gc                 回收过期自动创建且无工作丢失的 worktree（保留分支）
 * - POST /sessions/:sessionId/workspace/worktree/create  启动自动创建后台任务（202）
 * - GET  /sessions/:sessionId/workspace/worktree/create-jobs[/:jobId]  查询任务 / 进度
 * - POST /sessions/:sessionId/workspace/worktree/create-jobs/:jobId/cancel  取消并回滚
 *
 * 所有端点都要求登录；会话归属与路径白名单在 service 层与路由层各校验一次。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { ApiError } from '../infra/error-response.js';
import { parseBody, parseParams, parseQuery } from '../infra/parse-request.js';
import { validateWorkspacePath } from '../workspace/workspace-paths.js';
import { isUserWorkspaceAccessAllowed } from './workspace.js';
import {
  cleanupSessionWorktree,
  importSessionWorktree,
  listWorkspaceWorktrees,
  removeWorktree,
  SessionWorktreeError,
  userHasRepositoryAccess,
} from '../session/session-worktree.js';
import {
  cancelWorktreeCreateJob,
  getWorktreeCreateJob,
  listWorktreeCreateJobs,
  startWorktreeCreateJob,
} from '../session/session-worktree-create.js';
import { runWorktreeGc } from '../session/session-worktree-gc.js';

const sessionParamsSchema = z.object({
  sessionId: z.string().min(1).max(200),
});

const listQuerySchema = z.object({
  repoRoot: z.string().trim().min(1).max(4096),
});

const importBodySchema = z
  .object({
    path: z.string().trim().min(1).max(4096),
    force: z.boolean().optional(),
    baseRef: z.string().trim().min(1).max(255).optional(),
  })
  .strict();

const removeBodySchema = z
  .object({
    path: z.string().trim().min(1).max(4096),
  })
  .strict();

const createBodySchema = z
  .object({
    repoRoot: z.string().trim().min(1).max(4096).optional(),
    targetPath: z.string().trim().min(1).max(4096).optional(),
    branchName: z.string().trim().min(1).max(255).optional(),
    baseRef: z.string().trim().min(1).max(255).optional(),
    force: z.boolean().optional(),
    copyUncommitted: z.boolean().optional(),
  })
  .strict();

const gcBodySchema = z
  .object({
    repoRoot: z.string().trim().min(1).max(4096),
    maxAgeMs: z
      .number()
      .int()
      .positive()
      .max(90 * 24 * 60 * 60 * 1000)
      .optional(),
    dryRun: z.boolean().optional(),
  })
  .strict();

const createJobParamsSchema = z.object({
  sessionId: z.string().min(1).max(200),
  jobId: z.string().min(1).max(200),
});

const listJobsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

function sendWorktreeError(reply: FastifyReply, error: unknown): FastifyReply | null {
  if (error instanceof SessionWorktreeError) {
    return reply.status(error.statusCode).send({ code: error.code, error: error.message });
  }
  return null;
}

function assertRepoPathAccess(request: FastifyRequest, repoRoot: string, userId: string): string {
  const safePath = validateWorkspacePath(repoRoot);
  if (!safePath) {
    throw ApiError.badRequest('仓库路径不允许（被工作区安全策略拒绝）。');
  }
  if (
    !isUserWorkspaceAccessAllowed(request, safePath) &&
    !userHasRepositoryAccess(userId, safePath)
  ) {
    throw ApiError.badRequest('仓库路径不在当前用户的工作区范围内。');
  }
  return safePath;
}

export async function registerWorkspaceWorktreeRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/workspace/worktrees',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const query = parseQuery(listQuerySchema, request.query);
      const repoRoot = assertRepoPathAccess(request, query.repoRoot, user.sub);
      try {
        const result = await listWorkspaceWorktrees({ repoRoot, userId: user.sub });
        return reply.send({ ok: true, ...result });
      } catch (error) {
        const sent = sendWorktreeError(reply, error);
        if (sent) return sent;
        throw error;
      }
    },
  );

  app.post(
    '/sessions/:sessionId/workspace/import-worktree',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);
      const body = parseBody(importBodySchema, request.body);
      try {
        const result = await importSessionWorktree({
          sessionId,
          userId: user.sub,
          path: body.path,
          ...(body.force !== undefined ? { force: body.force } : {}),
          ...(body.baseRef !== undefined ? { baseRef: body.baseRef } : {}),
        });
        return reply.send({ ok: true, ...result });
      } catch (error) {
        const sent = sendWorktreeError(reply, error);
        if (sent) return sent;
        throw error;
      }
    },
  );

  app.post(
    '/sessions/:sessionId/workspace/worktree/cleanup',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);
      try {
        const result = await cleanupSessionWorktree({ sessionId, userId: user.sub });
        return reply.send({ ok: true, ...result });
      } catch (error) {
        const sent = sendWorktreeError(reply, error);
        if (sent) return sent;
        throw error;
      }
    },
  );

  app.post(
    '/workspace/worktrees/remove',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const body = parseBody(removeBodySchema, request.body);
      const safePath = validateWorkspacePath(body.path);
      if (!safePath) {
        return reply.status(403).send({
          code: 'path_forbidden',
          error: '目标 worktree 路径不在网关允许的工作区范围内。',
        });
      }
      if (
        !isUserWorkspaceAccessAllowed(request, safePath) &&
        !userHasRepositoryAccess(user.sub, safePath)
      ) {
        return reply.status(403).send({
          code: 'path_forbidden',
          error: '目标 worktree 路径不在当前用户的工作区范围内。',
        });
      }
      try {
        const result = await removeWorktree({ userId: user.sub, worktreePath: body.path });
        return reply.send({ ok: true, ...result });
      } catch (error) {
        const sent = sendWorktreeError(reply, error);
        if (sent) return sent;
        throw error;
      }
    },
  );

  app.post(
    '/workspace/worktrees/gc',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const body = parseBody(gcBodySchema, request.body);
      const safeRepoRoot = assertRepoPathAccess(request, body.repoRoot, user.sub);
      try {
        const result = await runWorktreeGc({
          userId: user.sub,
          repoRoot: safeRepoRoot,
          ...(body.maxAgeMs !== undefined ? { maxAgeMs: body.maxAgeMs } : {}),
          ...(body.dryRun !== undefined ? { dryRun: body.dryRun } : {}),
        });
        return reply.send({ ok: true, ...result });
      } catch (error) {
        const sent = sendWorktreeError(reply, error);
        if (sent) return sent;
        throw error;
      }
    },
  );

  app.post(
    '/sessions/:sessionId/workspace/worktree/create',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);
      const body = parseBody(createBodySchema, request.body ?? {});
      try {
        const job = await startWorktreeCreateJob({
          sessionId,
          userId: user.sub,
          ...(body.repoRoot !== undefined ? { repoRoot: body.repoRoot } : {}),
          ...(body.targetPath !== undefined ? { targetPath: body.targetPath } : {}),
          ...(body.branchName !== undefined ? { branchName: body.branchName } : {}),
          ...(body.baseRef !== undefined ? { baseRef: body.baseRef } : {}),
          ...(body.force !== undefined ? { force: body.force } : {}),
          ...(body.copyUncommitted !== undefined ? { copyUncommitted: body.copyUncommitted } : {}),
        });
        return reply.status(202).send({ ok: true, job });
      } catch (error) {
        const sent = sendWorktreeError(reply, error);
        if (sent) return sent;
        throw error;
      }
    },
  );

  app.get(
    '/sessions/:sessionId/workspace/worktree/create-jobs',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId } = parseParams(sessionParamsSchema, request.params);
      const query = parseQuery(listJobsQuerySchema, request.query);
      try {
        const jobs = listWorktreeCreateJobs({
          sessionId,
          userId: user.sub,
          limit: query.limit,
        });
        return reply.send({ ok: true, jobs });
      } catch (error) {
        const sent = sendWorktreeError(reply, error);
        if (sent) return sent;
        throw error;
      }
    },
  );

  app.get(
    '/sessions/:sessionId/workspace/worktree/create-jobs/:jobId',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId, jobId } = parseParams(createJobParamsSchema, request.params);
      try {
        const job = getWorktreeCreateJob({ sessionId, userId: user.sub, jobId });
        return reply.send({ ok: true, job });
      } catch (error) {
        const sent = sendWorktreeError(reply, error);
        if (sent) return sent;
        throw error;
      }
    },
  );

  app.post(
    '/sessions/:sessionId/workspace/worktree/create-jobs/:jobId/cancel',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const { sessionId, jobId } = parseParams(createJobParamsSchema, request.params);
      try {
        const outcome = cancelWorktreeCreateJob({ sessionId, userId: user.sub, jobId });
        return reply.send({ ok: true, ...outcome });
      } catch (error) {
        const sent = sendWorktreeError(reply, error);
        if (sent) return sent;
        throw error;
      }
    },
  );
}
