import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { ApiError } from '../infra/error-response.js';
import { parseQuery } from '../infra/parse-request.js';
import {
  countTaskPoolSources,
  decodeTaskPoolCursor,
  listTaskPool,
  TASK_POOL_KINDS,
  TASK_POOL_STATUS_BUCKETS,
} from '../task/task-pool.js';

const querySchema = z.object({
  cursor: z.string().min(1).max(512).optional(),
  kind: z.enum(TASK_POOL_KINDS).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(TASK_POOL_STATUS_BUCKETS).optional(),
});

/**
 * 任务池只读聚合接口：
 * `GET /tasks/pool?limit=&cursor=&kind=&status=`
 *
 * 数据源是 `handoff_records` / `dispatches` / `task_jobs`，全部按当前用户过滤；
 * 不新建表、不双写、不改变任何底层状态机。
 */
export async function registerTaskPoolRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/tasks/pool',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user as JwtPayload;
      const query = parseQuery(querySchema, request.query);
      const cursor = query.cursor ? decodeTaskPoolCursor(query.cursor) : undefined;
      if (query.cursor && !cursor) {
        throw ApiError.badRequest('分页游标无效。');
      }

      const result = listTaskPool({
        cursor: cursor ?? undefined,
        kind: query.kind,
        limit: query.limit,
        status: query.status,
        userId: user.sub,
      });
      return reply.send({
        counts: countTaskPoolSources(user.sub),
        items: result.items,
        nextCursor: result.nextCursor,
        ok: true,
      });
    },
  );
}
