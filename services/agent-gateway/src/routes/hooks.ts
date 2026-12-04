/**
 * 用户级 hooks 的信任与自检路由。
 *
 *   GET    /hooks                      → 某工作区当前生效的 hook 清单（含未信任原因）
 *   GET    /hooks/trust                → 已信任工作区列表 + 逃生门状态
 *   POST   /hooks/trust                → 信任一个工作区
 *   DELETE /hooks/trust                → 撤销信任
 *
 * ## 为什么这些端点必须存在
 *
 * `hooks/trust.ts` 的设计是「项目级 hook 默认不信任」，但如果只有服务端判定、没有 UI 入口，
 * 这条设计在实机上只有两个状态：全不生效（默认），或者靠 `OPENAWORK_TRUST_PROJECT_HOOKS=1`
 * 全开。**安全开关没有关闭方式时，用户只会绕过它**——而绕过的方式恰好是最危险的那一档。
 *
 * ## `GET /hooks` 是排障入口，不是装饰
 *
 * 它返回 `warnings`（配置写错了）与 `untrustedFiles`（配置没错，但还没授权）。这两类必须
 * 分开呈现：前者要用户改 JSON，后者要用户点「信任」。合成一条文案会让用户去翻一个完全
 * 正确的配置文件。
 *
 * ## 路径校验
 *
 * `POST /hooks/trust` 会 `statSync` 校验目标**存在且是目录**。不校验的后果是静默失败：
 * 用户打错一个字 → 信任了一个不存在的路径 → hooks 永远不生效，而列表里明明写着「已信任」。
 * 这种情况比直接 400 难排查得多。
 */

import { statSync } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../infra/auth.js';
import { ApiError } from '../infra/error-response.js';
import { parseBody, parseQuery } from '../infra/parse-request.js';
import { discoverHooks } from '../hooks/discovery.js';
import {
  isProjectHooksTrustBypassed,
  listTrustedWorkspacesForHooks,
  resolveHooksTrustFilePath,
  trustWorkspaceForHooks,
  untrustWorkspaceForHooks,
} from '../hooks/trust.js';

/** 工作区路径长度上限：留足 Windows 长路径与深层 monorepo 的余量。 */
const WORKSPACE_ROOT_MAX_LENGTH = 4096;

const workspaceQuerySchema = z.object({
  workspaceRoot: z.string().trim().min(1).max(WORKSPACE_ROOT_MAX_LENGTH).optional(),
});

const workspaceBodySchema = z.object({
  workspaceRoot: z.string().trim().min(1).max(WORKSPACE_ROOT_MAX_LENGTH),
});

/**
 * 校验目标是一个**已存在的目录**。
 *
 * 只查存在性不够：指向一个文件时 `.openawork/hooks.json` 永远拼不出来，同样是静默无效。
 */
function assertExistingDirectory(workspaceRoot: string): void {
  let stats;
  try {
    stats = statSync(workspaceRoot);
  } catch {
    throw ApiError.badRequest(`工作区不存在或不可访问：${workspaceRoot}`);
  }
  if (!stats.isDirectory()) {
    throw ApiError.badRequest(`工作区路径不是目录：${workspaceRoot}`);
  }
}

/** 信任状态的整体投影（列表 + 逃生门 + 文件位置）。 */
function buildTrustSnapshot(): {
  bypassed: boolean;
  trustFilePath: string;
  trustedWorkspaces: string[];
} {
  return {
    // 逃生门打开时信任列表**不生效**——UI 必须能说清这件事，否则用户会疑惑
    // 「我明明信任了这个仓库，为什么取消信任之后 hook 还在跑」。
    bypassed: isProjectHooksTrustBypassed(),
    trustFilePath: resolveHooksTrustFilePath(),
    trustedWorkspaces: listTrustedWorkspacesForHooks(),
  };
}

export async function hooksRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/hooks',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const query = parseQuery(
        workspaceQuerySchema,
        (request as FastifyRequest & { query: unknown }).query,
      );
      const workspaceRoot = query.workspaceRoot ?? null;
      const discovered = discoverHooks({ workspaceRoot });

      return {
        // 只暴露排障需要的字段：命令原文是用户自己写的配置，不含凭据
        //（凭据应该走 `${VAR}` 展开，而展开发生在执行前、不落在这里）。
        hooks: discovered.specs.map((spec) => ({
          command: spec.command,
          enabled: spec.enabled,
          event: spec.event,
          ...(spec.matcher !== undefined ? { matcher: spec.matcher } : {}),
          name: spec.name,
          source: spec.source,
          sourcePath: spec.sourcePath,
          timeoutMs: spec.timeoutMs,
        })),
        files: discovered.files,
        // 「配置写错了」——要用户改 JSON。
        untrustedFiles: discovered.untrustedFiles,
        // 「配置没错，但还没授权」——要用户点信任。与上面分开，文案不可混用。
        warnings: discovered.warnings,
        workspaceRoot,
      };
    },
  );

  app.get(
    '/hooks/trust',
    { onRequest: [requireAuth] },
    async (_request: FastifyRequest, _reply: FastifyReply) => buildTrustSnapshot(),
  );

  app.post(
    '/hooks/trust',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const body = parseBody(workspaceBodySchema, request.body);
      assertExistingDirectory(body.workspaceRoot);

      const result = trustWorkspaceForHooks(body.workspaceRoot);
      if (!result.ok) {
        // 写入失败是服务端状态问题（磁盘满 / 权限），不是入参问题——用 409 而不是 400，
        // 让前端能区分「你填错了」与「服务器存不下」。
        throw new ApiError(409, 'Conflict', `写入信任文件失败：${result.error ?? '未知原因'}`);
      }
      return buildTrustSnapshot();
    },
  );

  app.delete(
    '/hooks/trust',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const query = parseQuery(
        workspaceQuerySchema,
        (request as FastifyRequest & { query: unknown }).query,
      );
      if (query.workspaceRoot === undefined) {
        throw ApiError.badRequest('缺少 workspaceRoot 参数');
      }
      // **不校验目录存在**：撤销信任必须能在「目录已被删除 / 已卸载」时完成。
      // 若这里也要求目录存在，用户会陷入「想撤销但撤销不了」的死角，只能手改文件。
      const result = untrustWorkspaceForHooks(query.workspaceRoot);
      if (!result.ok) {
        throw new ApiError(409, 'Conflict', `写入信任文件失败：${result.error ?? '未知原因'}`);
      }
      return buildTrustSnapshot();
    },
  );
}
