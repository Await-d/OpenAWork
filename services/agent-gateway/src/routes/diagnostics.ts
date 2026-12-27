/**
 * 端点画像诊断路由。
 *
 * 用途：为「会话数一多就卡」这类问题提供**可比较的数字**，而不是靠体感。它输出
 * `startEndpointProfile` 采集到的分段耗时分布 + 输出体量分布（p50/p95/max）。
 *
 * 挂载在 `/sessions/` 前缀下是刻意为之：`apps/web/nginx.conf` 只把 `/api/`、
 * `/auth/`、`/sessions/` 转发给网关，裸的 `/diagnostics/...` 会被 SPA 兜底吞掉
 * （与 `routes/ports.ts` 的 `/sessions/ports/listening` 同理）。前缀只承担传输语义，
 * 本路由实际是**全局**端点画像，不按会话过滤。
 *
 * Routes:
 *   GET /sessions/diagnostics/endpoint-profile[?reset=1]
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { parseQuery } from '../infra/parse-request.js';
import {
  resetEndpointProfile,
  snapshotEndpointProfile,
  type EndpointProfileSnapshot,
} from '../infra/endpoint-profile.js';
import {
  readSessionRunConcurrencySnapshot,
  type SessionRunConcurrencySnapshot,
} from '../session/session-run-concurrency.js';
import {
  resolveSessionRunConcurrencyLimitForUser,
  resolveTeamRunConcurrencyLimitForUser,
} from '../session/session-run-concurrency-limit.js';
import { startRequestWorkflow } from '../runtime/request-workflow.js';

const endpointProfileQuerySchema = z.object({
  // `reset=1` 用于基线采集：先清零、再压一轮，读到的就是这一轮的分布。
  reset: z
    .union([z.literal('1'), z.literal('true'), z.boolean()])
    .optional()
    .transform((value) => value === '1' || value === 'true' || value === true),
});

export interface EndpointProfileResponse extends EndpointProfileSnapshot {
  readonly generatedAt: string;
  readonly reset: boolean;
  /**
   * agent 回合并发闸门的当前状态（运行中 / 已排队 / 上限）。
   *
   * 放在同一个诊断响应里，是因为「卡」的归因往往需要同时看两个维度：接口是否变慢
   * （`routes`）与并发是否拥塞（本字段）。只要 `queuedInteractive` 长期非 0，就说明
   * 用户在等槽位而不是在等模型。
   */
  readonly sessionRunConcurrency: SessionRunConcurrencySnapshot;
}

export async function diagnosticsRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/sessions/diagnostics/endpoint-profile',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'diagnostics.endpoint-profile.get');
      const user = request.user as JwtPayload | undefined;
      if (!user?.sub) {
        step.fail('unauthorized');
        return reply.code(401).send({ error: '未授权或登录已失效。' });
      }

      const query = parseQuery(
        endpointProfileQuerySchema,
        (request as FastifyRequest & { query: unknown }).query,
      );

      // 先取快照再清零：`reset=1` 的语义是「把到目前为止的样本交给我，然后从这里
      // 重新开始计数」，因此调用方拿到的永远是清零前那一批，不会拿到空数组。
      const snapshot = snapshotEndpointProfile();
      if (query.reset) {
        resetEndpointProfile();
      }

      const response: EndpointProfileResponse = {
        ...snapshot,
        generatedAt: new Date().toISOString(),
        reset: query.reset,
        sessionRunConcurrency: readSessionRunConcurrencySnapshot(
          resolveSessionRunConcurrencyLimitForUser(user.sub),
          resolveTeamRunConcurrencyLimitForUser(user.sub),
        ),
      };
      step.succeed(undefined, { routes: snapshot.routes.length, reset: query.reset });
      return reply.send(response);
    },
  );
}
