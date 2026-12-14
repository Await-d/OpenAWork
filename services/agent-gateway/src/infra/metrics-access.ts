import type { FastifyReply, FastifyRequest } from 'fastify';
import { requireAuth } from './auth.js';
import { isLocalRequest, type RequestOriginLike } from './request-origin.js';

/**
 * `/metrics` 的访问级别判定（纯函数，可单测）。
 *
 * ## 为什么要收紧
 *
 * 这份 exposition 原本只暴露状态码计数与全局时长直方图，泄漏面基本为零；加上
 * **按路由模板**的直方图后，它等于把「网关挂了哪些端点 + 每个端点的流量与延迟
 * 分布」整理好摊开——对未鉴权的观察者来说，这是直接可用的侦察素材（哪条路由
 * 慢、哪些存在、哪些在被高频打）。所以它不该对匿名远程保持开放。
 *
 * ## 为什么不是一律要求 JWT
 *
 * 常规 scrape 来源是本机（Prometheus / node_exporter / 桌面侧边栏进程），它们
 * 没有、也不该拿一个 15 分钟就过期的用户令牌。判定沿用仓里既有的
 * `isLocalRequest`：**纯回环**、fail-closed（拿不到可信地址即判成远程），且只有
 * 部署方显式设了 `OPENAWORK_TRUST_PROXY=1` 才采信 `X-Forwarded-For`——不会因为
 * 一个伪造头就变成「本机」。
 *
 * 远程 scrapes 只能带有效 JWT（`requireAuth`）。刻意**不**引入
 * `OPENAWORK_METRICS_TOKEN` 这类长期静态口令：多一份长期凭据就多一处需要轮换、
 * 且极易被写进 compose 文件明文的地方，而远程 scrape 不是当前的真实用法。
 */
export type MetricsAccessDecision = 'local' | 'require-auth';

export function resolveMetricsAccessDecision(request: RequestOriginLike): MetricsAccessDecision {
  return isLocalRequest(request) ? 'local' : 'require-auth';
}

/**
 * `/metrics` 的 `preHandler`：本机直接放行，远程退回 `requireAuth`。
 *
 * 远程未带 / 带了失效令牌时，`requireAuth` 会自行 `send` 401；Fastify 在 hook
 * 已发送响应后不再执行处理函数，因此这里不需要（也不能）再回一个响应。
 */
export async function requireMetricsAccess(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  if (resolveMetricsAccessDecision(request) === 'local') {
    return;
  }
  await requireAuth(request, reply);
}
