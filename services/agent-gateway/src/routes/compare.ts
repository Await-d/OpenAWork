/**
 * 多模型对比 / 隔离竞赛路由（COMPARE / CMP-02…05）：
 *
 * - GET  /compare/models              可选模型清单（provider / model / 价格 / 上下文）
 * - POST /compare/run                 同一 prompt 并发调用多个模型，只读返回对比结果
 * - POST /compare/runs/:runId/cancel  取消进行中的对比 run
 * - POST /compare/competitions        启动隔离竞赛（独立 worktree + 会话，后台执行）
 * - GET  /compare/competitions[/:id]  竞赛列表 / 状态与候选 diff
 * - POST /compare/competitions/:id/cancel   取消竞赛
 * - POST /compare/competitions/:id/choose   选优并合并回主仓库（可顺带清理未选中）
 * - POST /compare/competitions/:id/cleanup  一键清理未选中的 worktree
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { ApiError } from '../infra/error-response.js';
import { parseBody, parseParams, parseQuery } from '../infra/parse-request.js';
import { userHasRepositoryAccess } from '../session/session-worktree.js';
import { validateWorkspacePath } from '../workspace/workspace-paths.js';
import { isUserWorkspaceAccessAllowed } from './workspace.js';
import {
  cancelIsolatedCompetition,
  chooseIsolatedCompetitionCandidate,
  cleanupCompetitionWorktrees,
  COMPETITION_DEFAULT_TIMEOUT_MS,
  COMPETITION_MAX_CANDIDATES,
  COMPETITION_MAX_TIMEOUT_MS,
  CompetitionError,
  getCompetitionMaxActivePerUser,
  getIsolatedCompetition,
  listIsolatedCompetitions,
  startIsolatedCompetition,
  type CompetitionDeps,
  type CompetitionRecord,
} from '../compare/isolated-competition.js';
import {
  cancelCompareRun,
  COMPARE_MAX_CANDIDATES,
  COMPARE_MAX_OUTPUT_TOKENS,
  COMPARE_MAX_TIMEOUT_MS,
  CompareCostLimitError,
  CompareRunConflictError,
  executeCompareRun,
  getDefaultCompareMaxCostUsd,
  listCompareModelOptions,
  type CompareModelOption,
  type CompareRunResult,
} from '../compare/model-compare.js';

export interface CompareRouteDeps {
  listModels?: (userId: string) => Promise<CompareModelOption[]>;
  runCompare?: (input: Parameters<typeof executeCompareRun>[0]) => Promise<CompareRunResult>;
  cancelRun?: (userId: string, runId: string) => boolean;
  competitionDeps?: CompetitionDeps;
}

const runBodySchema = z
  .object({
    runId: z.string().trim().min(1).max(128).optional(),
    prompt: z.string().min(1).max(20_000),
    system: z.string().max(32_000).optional(),
    candidates: z
      .array(
        z
          .object({
            providerId: z.string().trim().min(1).max(200),
            modelId: z.string().trim().min(1).max(200),
          })
          .strict(),
      )
      .min(1)
      .max(COMPARE_MAX_CANDIDATES),
    temperature: z.number().min(0).max(2).optional(),
    maxOutputTokens: z.number().int().min(1).max(COMPARE_MAX_OUTPUT_TOKENS).optional(),
    timeoutMs: z.number().int().min(1000).max(COMPARE_MAX_TIMEOUT_MS).optional(),
    maxCostUsd: z.number().positive().max(1000).optional(),
  })
  .strict();

const runParamsSchema = z.object({
  runId: z.string().trim().min(1).max(128),
});

const competitionStartBodySchema = z
  .object({
    repoRoot: z.string().trim().min(1).max(4096),
    prompt: z.string().min(1).max(50_000),
    system: z.string().max(32_000).optional(),
    candidates: z
      .array(
        z
          .object({
            providerId: z.string().trim().min(1).max(200),
            modelId: z.string().trim().min(1).max(200),
          })
          .strict(),
      )
      .min(1)
      .max(COMPETITION_MAX_CANDIDATES),
    baseRef: z.string().trim().min(1).max(255).optional(),
    timeoutMs: z.number().int().min(1000).max(COMPETITION_MAX_TIMEOUT_MS).optional(),
    permissionMode: z.enum(['ask', 'auto-edit', 'yolo']).optional(),
    maxCostUsd: z.number().positive().max(1000).optional(),
    cleanupOnCancel: z.boolean().optional(),
  })
  .strict();

const competitionParamsSchema = z.object({
  competitionId: z.string().trim().min(1).max(128),
});

const competitionListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

const competitionChooseBodySchema = z
  .object({
    candidateId: z.string().trim().min(1).max(100),
    cleanupUnselected: z.boolean().optional(),
    commitMessage: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

const competitionCleanupBodySchema = z
  .object({
    keepCandidateId: z.string().trim().min(1).max(100).optional(),
    includeChosen: z.boolean().optional(),
  })
  .strict();

function sendCompetitionError(reply: FastifyReply, error: unknown): FastifyReply | null {
  if (error instanceof CompetitionError) {
    return reply.status(error.statusCode).send({ code: error.code, error: error.message });
  }
  return null;
}

function assertCompetitionRepoAccess(
  request: FastifyRequest,
  repoRoot: string,
  userId: string,
): void {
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
}

export function createCompareRoutes(deps: CompareRouteDeps = {}) {
  const listModels = deps.listModels ?? listCompareModelOptions;
  const runCompare = deps.runCompare ?? executeCompareRun;
  const cancelRun = deps.cancelRun ?? cancelCompareRun;

  return async function compareRoutes(app: FastifyInstance): Promise<void> {
    app.get(
      '/compare/models',
      { onRequest: [requireAuth] },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const user = request.user as JwtPayload;
        const models = await listModels(user.sub);
        return reply.send({
          ok: true,
          models,
          limits: {
            maxCandidates: COMPARE_MAX_CANDIDATES,
            maxOutputTokens: COMPARE_MAX_OUTPUT_TOKENS,
            maxTimeoutMs: COMPARE_MAX_TIMEOUT_MS,
            defaultMaxCostUsd: getDefaultCompareMaxCostUsd(),
            competitionMaxCandidates: COMPETITION_MAX_CANDIDATES,
            competitionDefaultTimeoutMs: COMPETITION_DEFAULT_TIMEOUT_MS,
            competitionMaxTimeoutMs: COMPETITION_MAX_TIMEOUT_MS,
            competitionMaxActivePerUser: getCompetitionMaxActivePerUser(),
          },
        });
      },
    );

    app.post(
      '/compare/run',
      { onRequest: [requireAuth] },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const user = request.user as JwtPayload;
        const body = parseBody(runBodySchema, request.body);
        try {
          const run = await runCompare({
            userId: user.sub,
            ...(body.runId !== undefined ? { runId: body.runId } : {}),
            prompt: body.prompt,
            ...(body.system !== undefined ? { system: body.system } : {}),
            candidates: body.candidates,
            ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
            ...(body.maxOutputTokens !== undefined
              ? { maxOutputTokens: body.maxOutputTokens }
              : {}),
            ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
            ...(body.maxCostUsd !== undefined ? { maxCostUsd: body.maxCostUsd } : {}),
          });
          return reply.send({ ok: true, run });
        } catch (error) {
          if (error instanceof CompareCostLimitError) {
            return reply.status(400).send({
              code: error.code,
              error: error.message,
              estimatedCostUsd: error.estimatedCostUsd,
              maxCostUsd: error.maxCostUsd,
            });
          }
          if (error instanceof CompareRunConflictError) {
            return reply.status(409).send({ code: error.code, error: error.message });
          }
          if (error instanceof Error) {
            return reply
              .status(400)
              .send({ code: 'compare_invalid_request', error: error.message });
          }
          throw error;
        }
      },
    );

    app.post(
      '/compare/runs/:runId/cancel',
      { onRequest: [requireAuth] },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const user = request.user as JwtPayload;
        const { runId } = parseParams(runParamsSchema, request.params);
        const cancelled = cancelRun(user.sub, runId);
        return reply.send({ ok: true, cancelled });
      },
    );

    app.get(
      '/compare/competitions',
      { onRequest: [requireAuth] },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const user = request.user as JwtPayload;
        const query = parseQuery(competitionListQuerySchema, request.query);
        return reply.send({
          ok: true,
          competitions: listIsolatedCompetitions(user.sub, query.limit),
        });
      },
    );

    app.post(
      '/compare/competitions',
      { onRequest: [requireAuth] },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const user = request.user as JwtPayload;
        const body = parseBody(competitionStartBodySchema, request.body);
        assertCompetitionRepoAccess(request, body.repoRoot, user.sub);
        try {
          const competition: CompetitionRecord = await startIsolatedCompetition({
            userId: user.sub,
            repoRoot: body.repoRoot,
            prompt: body.prompt,
            ...(body.system !== undefined ? { system: body.system } : {}),
            candidates: body.candidates,
            ...(body.baseRef !== undefined ? { baseRef: body.baseRef } : {}),
            ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
            ...(body.permissionMode !== undefined ? { permissionMode: body.permissionMode } : {}),
            ...(body.maxCostUsd !== undefined ? { maxCostUsd: body.maxCostUsd } : {}),
            ...(body.cleanupOnCancel !== undefined
              ? { cleanupOnCancel: body.cleanupOnCancel }
              : {}),
            ...(deps.competitionDeps ? { deps: deps.competitionDeps } : {}),
          });
          return reply.status(202).send({ ok: true, competition });
        } catch (error) {
          const sent = sendCompetitionError(reply, error);
          if (sent) return sent;
          throw error;
        }
      },
    );

    app.get(
      '/compare/competitions/:competitionId',
      { onRequest: [requireAuth] },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const user = request.user as JwtPayload;
        const { competitionId } = parseParams(competitionParamsSchema, request.params);
        try {
          const competition = getIsolatedCompetition(user.sub, competitionId);
          return reply.send({ ok: true, competition });
        } catch (error) {
          const sent = sendCompetitionError(reply, error);
          if (sent) return sent;
          throw error;
        }
      },
    );

    app.post(
      '/compare/competitions/:competitionId/cancel',
      { onRequest: [requireAuth] },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const user = request.user as JwtPayload;
        const { competitionId } = parseParams(competitionParamsSchema, request.params);
        try {
          const outcome = cancelIsolatedCompetition(user.sub, competitionId);
          return reply.send({ ok: true, ...outcome });
        } catch (error) {
          const sent = sendCompetitionError(reply, error);
          if (sent) return sent;
          throw error;
        }
      },
    );

    app.post(
      '/compare/competitions/:competitionId/choose',
      { onRequest: [requireAuth] },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const user = request.user as JwtPayload;
        const { competitionId } = parseParams(competitionParamsSchema, request.params);
        const body = parseBody(competitionChooseBodySchema, request.body);
        try {
          const outcome = await chooseIsolatedCompetitionCandidate({
            userId: user.sub,
            competitionId,
            candidateId: body.candidateId,
            ...(body.cleanupUnselected !== undefined
              ? { cleanupUnselected: body.cleanupUnselected }
              : {}),
            ...(body.commitMessage !== undefined ? { commitMessage: body.commitMessage } : {}),
          });
          return reply.send({ ok: true, ...outcome });
        } catch (error) {
          const sent = sendCompetitionError(reply, error);
          if (sent) return sent;
          throw error;
        }
      },
    );

    app.post(
      '/compare/competitions/:competitionId/cleanup',
      { onRequest: [requireAuth] },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const user = request.user as JwtPayload;
        const { competitionId } = parseParams(competitionParamsSchema, request.params);
        const body = parseBody(competitionCleanupBodySchema, request.body ?? {});
        try {
          const outcome = await cleanupCompetitionWorktrees({
            userId: user.sub,
            competitionId,
            ...(body.keepCandidateId !== undefined
              ? { keepCandidateId: body.keepCandidateId }
              : {}),
            ...(body.includeChosen !== undefined ? { includeChosen: body.includeChosen } : {}),
          });
          return reply.send({ ok: true, ...outcome });
        } catch (error) {
          const sent = sendCompetitionError(reply, error);
          if (sent) return sent;
          throw error;
        }
      },
    );
  };
}
