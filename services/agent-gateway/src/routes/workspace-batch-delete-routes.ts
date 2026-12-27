import { promises as fsp } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { parseBody } from '../infra/parse-request.js';
import { startRequestWorkflow } from '../runtime/request-workflow.js';
import {
  defaultIgnoreManager,
  formatPolicyFileDenial,
  isPolicyFilePath,
} from '@openAwork/agent-core';
import { invalidateWorkspaceFileIndex } from '../workspace/workspace-file-index.js';
import { publishWorkspaceFilesDirty } from '../workspace/workspace-files-events-bus.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { resolveWorkspaceRootForPath } from '../workspace/workspace-safety.js';
import type { SshPreviewResolution } from '../workspace/ssh-workspace-preview.js';
import { SshPreviewError } from '../workspace/ssh-workspace-preview.js';
import { isSamePath } from '../workspace/workspace-paths.js';

/**
 * 文件树多选删除的批量入口。
 *
 * 单独成文件的原因：`routes/workspace.ts` 已到 2010 行（项目硬线 2000），
 * 照 `workspace-search-routes.ts` 的既有模式拆出来，依赖以参数注入，
 * 避免两个路由文件互相 import 形成环。
 */

/** 单次请求最多删除的条目数。文件树一次全选通常几十项，超出更像误用。 */
export const WORKSPACE_BATCH_DELETE_MAX_PATHS = 200;

export interface WorkspaceBatchDeletePathResolution {
  safePath: string | null;
  scopeRoot: string | null;
  missingSessionWorkspace: boolean;
  usesDefaultWorkspace: boolean;
}

export interface WorkspaceBatchDeleteRouteDeps {
  resolveScopedWorkspacePath: (input: {
    path: string;
    sessionId?: string;
    userId: string;
    workspaceRoot?: string;
  }) => WorkspaceBatchDeletePathResolution;
  /**
   * **不写响应**的 per-user allowlist 判定。
   *
   * 不能复用 `checkUserWorkspaceAccess`：它在拒绝时会直接 `reply.status(403).send()`，
   * 而批量循环里第一条被拒就把响应发出去了，后面的条目再也没机会执行、也无法
   * 汇总「哪几条成功」。单条路由的 `checkUserWorkspaceAccess` 已改为调用本判定，
   * 两者语义一致。
   */
  isUserWorkspaceAccessAllowed: (request: FastifyRequest, safePath: string) => boolean;
  ensureIgnoreRulesLoadedForPath: (path: string) => Promise<void>;
  /**
   * 判定这次请求是否落在 **SSH 远端工作区**上。
   *
   * 必须复用预览侧的同一个解析器，不能只看 body 里的 `sshConnectionId`：
   * 前端对 SSH 绑定会话**只发 `sessionId`**（`sshConnectionId` 只在草稿会话里出现），
   * 漏判的后果是远端路径被当成网关本地路径交给 `fsp.rm` —— 在 Linux 网关上
   * 会删掉本机同名文件，属于不可撤销的误删。
   */
  resolveSshPreviewContext: (input: {
    user: string;
    sessionId?: string;
    sshConnectionId?: string;
    workspaceRoot?: string;
  }) => Promise<SshPreviewResolution>;
  messages: {
    sessionWorkspaceUnavailable: string;
    forbiddenPath: string;
    workspaceRootOperationForbidden: string;
    userWorkspaceForbidden: string;
    forbiddenByIgnoreRules: string;
    pathDoesNotExist: string;
    deleteFailed: string;
  };
}

export interface WorkspaceBatchDeleteEntryResult {
  path: string;
  ok: boolean;
  /** 失败原因（已中文化，可直接展示）。成功时为 undefined。 */
  error?: string;
}

export async function workspaceBatchDeleteRoutes(
  app: FastifyInstance,
  deps: WorkspaceBatchDeleteRouteDeps,
): Promise<void> {
  const {
    resolveScopedWorkspacePath,
    isUserWorkspaceAccessAllowed,
    ensureIgnoreRulesLoadedForPath,
    resolveSshPreviewContext,
    messages,
  } = deps;

  app.post(
    '/workspace/entries/delete',
    { preHandler: requireAuth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'workspace.entries.delete');
      const user = request.user as JwtPayload;
      const schema = z.object({
        paths: z.array(z.string().min(1)).min(1).max(WORKSPACE_BATCH_DELETE_MAX_PATHS),
        sessionId: z.string().min(1).optional(),
        workspaceRoot: z.string().min(1).optional(),
      });
      const parsed = parseBody(schema, request.body);

      // SSH 远端工作区的删除走 `handleSshWorkspaceOp`，那是 reply 级的（直接写响应），
      // 批量里无法循环调用。这里明确拒绝，让客户端回退到逐条串行——语义完全一致，
      // 只是多几次往返；比在这个文件里再实现一套远端删除安全得多。
      const sshConnectionId = (request.body as { sshConnectionId?: unknown } | undefined)
        ?.sshConnectionId;
      const sshConnectionIdValue =
        typeof sshConnectionId === 'string' && sshConnectionId.length > 0
          ? sshConnectionId
          : undefined;

      // 与单条删除同源判定：会话绑定 SSH 时前端只发 sessionId，只看
      // `sshConnectionId` 会漏判（见 deps 注释）。这里在**任何本地路径校验之前**
      // 判掉，因为远端路径可能恰好也能通过本地校验。
      let sshResolution: SshPreviewResolution;
      try {
        sshResolution = await resolveSshPreviewContext({
          user: user.sub,
          ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
          ...(sshConnectionIdValue !== undefined ? { sshConnectionId: sshConnectionIdValue } : {}),
          ...(parsed.workspaceRoot !== undefined ? { workspaceRoot: parsed.workspaceRoot } : {}),
        });
      } catch (error) {
        // 越权（404）必须原样透出，不能伪装成「不支持批量」；其余（连接不可用等）
        // 对批量删除而言结论一致：这条路径不归本地处理，一律拒绝。
        if (error instanceof SshPreviewError && error.statusCode === 404) {
          step.fail('ssh session forbidden');
          return reply.status(404).send({ error: error.message });
        }
        step.fail('batch delete not supported for ssh workspace');
        return reply.status(400).send({
          error:
            error instanceof SshPreviewError
              ? `${error.message}（批量删除不支持 SSH 远程工作区，请逐条删除。）`
              : 'SSH 远程工作区暂不支持批量删除，请逐条删除。',
          code: 'batch_not_supported_for_ssh',
        });
      }

      if (sshResolution.kind === 'ready') {
        step.fail('batch delete not supported for ssh workspace');
        return reply.status(400).send({
          error: 'SSH 远程工作区暂不支持批量删除，请逐条删除。',
          code: 'batch_not_supported_for_ssh',
        });
      }

      const loopStep = child('delete-entries');
      const results: WorkspaceBatchDeleteEntryResult[] = [];
      let deletedWorkspaceRoot = '';

      // 同一路径重复出现时只处理一次：第二次必然 stat 失败并报「目标路径不存在」，
      // 而用户看到的是「明明删成功了却还报一条错」。
      //
      // 这里**不做**「祖先目录覆盖后代」的剪枝：被祖先连带删除的子项该算成功还是
      // 跳过，语义上没有唯一正确答案（算成功会让 deleted 计数虚高，算跳过又像失败），
      // 而前端在提交前已经剪过枝（`pruneNestedFileTreePaths`），正常路径下不会出现。
      // 若第三方客户端直接传「目录 + 其子文件」，子项会逐条报「目标路径不存在」——
      // 这是刻意保留的显式行为，好过静默改变计数口径。
      const requestedPaths = [...new Set(parsed.paths)];

      for (const path of requestedPaths) {
        const resolution = resolveScopedWorkspacePath({
          path,
          ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
          userId: user.sub,
          ...(parsed.workspaceRoot ? { workspaceRoot: parsed.workspaceRoot } : {}),
        });

        if (resolution.missingSessionWorkspace) {
          results.push({ path, ok: false, error: messages.sessionWorkspaceUnavailable });
          continue;
        }
        if (!resolution.safePath) {
          results.push({ path, ok: false, error: messages.forbiddenPath });
          continue;
        }
        const safePath = resolution.safePath;
        if (resolution.scopeRoot && isSamePath(safePath, resolution.scopeRoot)) {
          results.push({ path, ok: false, error: messages.workspaceRootOperationForbidden });
          continue;
        }
        if (!resolution.usesDefaultWorkspace && !isUserWorkspaceAccessAllowed(request, safePath)) {
          results.push({ path, ok: false, error: messages.userWorkspaceForbidden });
          continue;
        }

        await ensureIgnoreRulesLoadedForPath(safePath);
        if (defaultIgnoreManager.shouldProtect(safePath)) {
          results.push({ path, ok: false, error: messages.forbiddenByIgnoreRules });
          continue;
        }
        // 策略文件自身不在 shouldProtect 的判定范围内（那是「受不受策略保护」）。
        // 批量删除走的是逐条 push 结果的模式，因此这里也 push 一条失败结果而不是
        // 直接回包 —— 否则一条被拒会把整批的汇总结果吞掉。
        if (isPolicyFilePath(safePath)) {
          results.push({ path, ok: false, error: formatPolicyFileDenial('file', safePath) });
          continue;
        }

        try {
          await fsp.stat(safePath);
        } catch {
          results.push({ path, ok: false, error: messages.pathDoesNotExist });
          continue;
        }

        try {
          await fsp.rm(safePath, { recursive: true, force: false });
          invalidateWorkspaceFileIndex(safePath);
          if (!deletedWorkspaceRoot) {
            deletedWorkspaceRoot =
              resolution.scopeRoot ?? parsed.workspaceRoot ?? resolveWorkspaceRootForPath(safePath);
          }
          results.push({ path, ok: true });
        } catch {
          results.push({ path, ok: false, error: messages.deleteFailed });
        }
      }

      const failed = results.filter((entry) => !entry.ok).length;
      const deleted = results.length - failed;
      if (deleted > 0 && deletedWorkspaceRoot) {
        try {
          publishWorkspaceFilesDirty({
            reason: 'http_write',
            sessionId: parsed.sessionId ?? null,
            userId: user.sub,
            workspaceRoot: deletedWorkspaceRoot,
          });
        } catch (error) {
          logGatewayWarn('[workspace] 批量删除变更广播失败（不影响本次写入）：', String(error));
        }
      }
      if (failed === 0) loopStep.succeed();
      else loopStep.fail(`${failed} of ${results.length} failed`);
      step.succeed(undefined, { deleted, failed });

      // 部分失败仍返回 200：`results` 逐条带原因，UI 才能精确说出「哪几个没删掉」。
      // 用 4xx/5xx 会把「1 个成功 9 个失败」压成一句笼统错误，用户无从下手。
      return reply.send({ ok: failed === 0, deleted, failed, results });
    },
  );
}
