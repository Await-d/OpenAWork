import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '../infra/auth.js';
import { requireAuth } from '../infra/auth.js';
import { parseBody, parseQuery } from '../infra/parse-request.js';
import { sqliteGet, sqliteRun, WORKSPACE_ROOT, WORKSPACE_ROOTS } from '../infra/db.js';
import { startRequestWorkflow } from '../runtime/request-workflow.js';
import {
  getMcpPoolKey,
  invalidateMcpServerConnectionForUser,
  isMcpServerConnectedForUser,
  listMcpToolsForUser,
  loadConfiguredMcpServersForUser,
  retryMcpConnectionForUser,
} from '../mcp/mcp-runtime.js';
import { BUILTIN_MCP_IDS } from '../mcp/builtin-mcps.js';
import {
  readMcpWorkspaceScopes,
  readWorkspaceMcpDefaults,
  writeMcpWorkspaceScopes,
  writeWorkspaceMcpDefaults,
} from '../mcp/workspace-mcp-defaults.js';
import { resolveExplicitWorkspaceRoot } from '../workspace/workspace-safety.js';
import {
  buildSettingsBuiltinMcpServers,
  mcpServersBodySchema,
  mcpStatusQuerySchema,
  sanitizePersistedMcpServers,
} from '../mcp/mcp-settings-schemas.js';

import { type UserSettingRow } from './settings-support.js';

export async function registerSettingsMcpRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/settings/mcp-status',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'settings.mcp-status.get');
      const user = request.user as JwtPayload;
      const query = parseQuery(mcpStatusQuerySchema, request.query);

      // 走 mcp-runtime 而不是直接读 SQL，让前端展示同时包含
      // 内置 MCP（websearch / grep_app）与用户自定义项；同 id 的
      // 用户配置已在 runtime 层完成覆盖。`mcp-status` 仅用于展示，
      // PUT/GET `/settings/mcp-servers` 仍只镜像用户原始 JSON，
      // 避免内置项被错误写回 SQLite。
      const loadStep = child('load');
      const merged = loadConfiguredMcpServersForUser(user.sub);
      loadStep.succeed(undefined, { servers: merged.length });

      const builtinIds = new Set<string>(BUILTIN_MCP_IDS);
      if (query.includeTools) {
        const catalogStep = child('list-tools');
        const catalogs = await listMcpToolsForUser(user.sub);
        catalogStep.succeed(undefined, { servers: catalogs.length });

        const servers = catalogs.map((catalog) => {
          const configured = merged.find((entry) => entry.id === catalog.serverId);
          const disabledTools = configured?.disabledTools ?? [];
          return {
            id: catalog.serverId,
            name: catalog.serverName,
            type: catalog.transport,
            status: catalog.status,
            enabled: catalog.enabled,
            builtin: builtinIds.has(catalog.serverId),
            toolCount: catalog.tools.length,
            tools: catalog.tools.map((tool) => ({
              name: tool.name,
              ...(tool.description ? { description: tool.description } : {}),
            })),
            disabledTools,
            ...(catalog.error ? { error: catalog.error } : {}),
          };
        });

        step.succeed(undefined, { servers: servers.length, includeTools: true });
        return reply.send({ servers });
      }

      // Real connection status — `isMcpServerConnectedForUser` is a
      // peek-only `Map.has` against the pool, so polling this
      // endpoint never warms an idle connection. Disabled servers
      // and servers we've never tried still report `disconnected`,
      // which the frontend renders as a grey dot.
      const servers = merged.map((server) => ({
        id: server.id,
        name: server.name,
        type: server.transport,
        status: !server.enabled
          ? ('disabled' as const)
          : isMcpServerConnectedForUser(user.sub, server)
            ? ('connected' as const)
            : ('disconnected' as const),
        enabled: server.enabled,
        builtin: builtinIds.has(server.id),
        toolCount: 0,
        disabledTools: server.disabledTools ?? [],
      }));

      step.succeed(undefined, { servers: servers.length });
      return reply.send({ servers });
    },
  );

  app.post(
    '/settings/mcp-servers/:id/retry',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'settings.mcp-servers.retry');
      const user = request.user as JwtPayload;
      const params = request.params as { id?: string };
      const serverId = (params.id ?? '').trim();
      if (!serverId) {
        step.fail('serverId required');
        return reply.code(400).send({ error: '缺少 MCP 服务标识。' });
      }

      try {
        const result = await retryMcpConnectionForUser(user.sub, serverId);
        // Note: we deliberately call `succeed` even when
        // `result.status === 'error'` — the route processed
        // successfully, the *MCP* failed. We surface
        // `result.error` in the workflow fields so an operator
        // grepping logs by `status: 'error'` immediately sees the
        // SDK / transport message without having to chase across
        // request ids.
        step.succeed(undefined, {
          serverId: result.serverId,
          status: result.status,
          toolCount: result.toolCount,
          durationMs: result.durationMs,
          ...(result.error ? { mcpError: result.error } : {}),
        });
        // We deliberately return 200 even on `status: 'error'` —
        // the failure is a successful diagnostic outcome, not a
        // protocol error. The frontend uses `result.status` and
        // `result.error` to render red/green chips.
        return reply.send(result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        step.fail(msg);
        // The only path here is `getConfiguredServerByIdForUser`
        // throwing because the id genuinely doesn't exist in either
        // the user's settings or the builtin list. 404 is the
        // honest answer.
        return reply.code(404).send({ error: '目标 MCP 服务不存在。' });
      }
    },
  );
  app.get(
    '/settings/mcp-servers',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'settings.mcp-servers.get');
      const user = request.user as JwtPayload;

      const loadStep = child('load');
      const row = sqliteGet<UserSettingRow>(
        `SELECT value FROM user_settings WHERE user_id = ? AND key = 'mcp_servers'`,
        [user.sub],
      );
      loadStep.succeed(undefined, { found: row !== undefined });
      const builtinServers = buildSettingsBuiltinMcpServers();

      const parseStep = child('parse-json');
      if (row?.value) {
        try {
          const parsed: unknown = JSON.parse(row.value);
          const servers = sanitizePersistedMcpServers(parsed);
          parseStep.succeed(undefined, { servers: Array.isArray(servers) ? servers.length : 0 });
          step.succeed(undefined, { servers: Array.isArray(servers) ? servers.length : 0 });
          return reply.send({ servers, builtinServers });
        } catch {
          parseStep.fail('invalid mcp_servers JSON');
          step.succeed(undefined, { servers: 0 });
          return reply.send({ servers: [], builtinServers });
        }
      }

      parseStep.succeed(undefined, { servers: 0 });
      step.succeed(undefined, { servers: 0 });
      return reply.send({ servers: [], builtinServers });
    },
  );

  app.put(
    '/settings/mcp-servers',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step, child } = startRequestWorkflow(request, 'settings.mcp-servers.put');
      const user = request.user as JwtPayload;
      const body = parseBody(mcpServersBodySchema, request.body);

      // Snapshot the pre-save config so we can tear down the old pooled
      // connections after persisting. A session that already cached a
      // broken adapter (connect succeeded once, then auth/transport
      // started failing) would otherwise keep reusing it and stay in the
      // `error` state even after the user fixes the server here.
      const previousServers = loadConfiguredMcpServersForUser(user.sub);

      const saveStep = child('save');
      sqliteRun(
        `INSERT INTO user_settings (user_id, key, value) VALUES (?, 'mcp_servers', ?)
         ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
        [user.sub, JSON.stringify(body.servers)],
      );
      saveStep.succeed(undefined, { servers: body.servers.length });

      // Invalidate both the previous and the freshly-saved connections so
      // the next session turn reconnects from scratch. Re-reading the
      // config yields the merged `ConfiguredMCPServer[]` (builtins +
      // persisted) that the pool keys are derived from.
      const invalidateStep = child('invalidate-connections');
      const nextServers = loadConfiguredMcpServersForUser(user.sub);
      const invalidatedKeys = new Set<string>();
      for (const server of [...previousServers, ...nextServers]) {
        const poolKey = getMcpPoolKey(server);
        if (invalidatedKeys.has(poolKey)) continue;
        invalidatedKeys.add(poolKey);
        await invalidateMcpServerConnectionForUser(user.sub, server);
      }
      invalidateStep.succeed(undefined, { connections: invalidatedKeys.size });

      step.succeed(undefined, { servers: body.servers.length });

      return reply.send({ ok: true, servers: body.servers });
    },
  );

  // ── 工作区级 MCP 默认白名单 ──────────────────────────────────────────────
  //
  // 语义是**白名单**而不是**配置层**：只决定本工作区下、会话未显式声明绑定时
  // 默认能看到哪些 server，不改变 server 归属 / 凭据 / 连接池键。
  // 详见 `mcp/workspace-mcp-defaults.ts` 的文件头。
  //
  // GET / PUT 的宽容度刻意不对称（与 `/settings/permission-rules` 同口径）：
  //   - GET：显式根不在允许列表时**回退默认根**并标记 `workspaceRootFallback`。
  //     报 400 会让面板整页空掉，用户会以为配置丢了。
  //   - PUT：必须精确命中 `WORKSPACE_ROOTS`，否则 400。写错根代价大（写进别的
  //     工作区），而读错只是看到默认根的值。
  app.get(
    '/settings/mcp-workspace-defaults',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'settings.mcp-workspace-defaults.get');
      const user = request.user as JwtPayload;
      const query = parseQuery(
        z.object({ workspaceRoot: z.string().min(1).optional() }),
        request.query,
      );
      const resolvedRoot = resolveExplicitWorkspaceRoot(query.workspaceRoot);
      const workspaceRoot = resolvedRoot.ok ? resolvedRoot.root : WORKSPACE_ROOT;
      const workspaceRootFallback = !resolvedRoot.ok;
      const serverIds = readWorkspaceMcpDefaults(user.sub, workspaceRoot);
      step.succeed(undefined, { count: serverIds.length, workspaceRoot });
      return reply.send({ serverIds, workspaceRoot, workspaceRootFallback });
    },
  );

  app.put(
    '/settings/mcp-workspace-defaults',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'settings.mcp-workspace-defaults.update');
      const user = request.user as JwtPayload;
      const body = parseBody(
        z.object({
          workspaceRoot: z.string().min(1),
          serverIds: z.array(z.string().min(1)).max(100),
        }),
        request.body,
      );
      const resolvedRoot = resolveExplicitWorkspaceRoot(body.workspaceRoot);
      if (!resolvedRoot.ok) {
        return reply.status(400).send({
          error: 'INVALID_WORKSPACE_ROOT',
          message: resolvedRoot.reason,
        });
      }
      // 空数组 = 清除该工作区配置（`writeWorkspaceMcpDefaults` 会删掉该键），
      // 而不是「绑定一个空名单」——后者的语义是团队最小授权才有的。
      writeWorkspaceMcpDefaults(user.sub, resolvedRoot.root, body.serverIds);
      const serverIds = readWorkspaceMcpDefaults(user.sub, resolvedRoot.root);
      step.succeed(undefined, { count: serverIds.length, workspaceRoot: resolvedRoot.root });
      return reply.send({ ok: true, serverIds, workspaceRoot: resolvedRoot.root });
    },
  );

  // ── 每个 MCP server 的工作区可用范围 ────────────────────────────────────
  //
  // 语义是**限制层**：缺省 = 全局可用；有条目 = 仅列出的工作区可用。它只收窄
  // 可见面，不改变服务器归属 / 凭据 / 连接池键，也不会放宽会话显式绑定或团队
  // 最小授权。详见 `mcp/workspace-mcp-defaults.ts`。
  //
  // 工作区根统一返回 / 存储 `resolve` 后的规范路径：会话侧的工作目录解析结果
  // 也是绝对路径，两边直接按字符串比对才不会因尾部斜杠或相对写法错位。
  const canonicalWorkspaceRoots = Array.from(
    new Set(
      WORKSPACE_ROOTS.map((root) => {
        const resolved = resolveExplicitWorkspaceRoot(root);
        return resolved.ok ? resolved.root : root;
      }),
    ),
  );

  app.get(
    '/settings/mcp-workspace-scopes',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'settings.mcp-workspace-scopes.get');
      const user = request.user as JwtPayload;
      const scopes = readMcpWorkspaceScopes(user.sub);
      step.succeed(undefined, {
        scopes: Object.keys(scopes).length,
        workspaceRoots: canonicalWorkspaceRoots.length,
      });
      return reply.send({ scopes, workspaceRoots: canonicalWorkspaceRoots });
    },
  );

  app.put(
    '/settings/mcp-workspace-scopes',
    { onRequest: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { step } = startRequestWorkflow(request, 'settings.mcp-workspace-scopes.update');
      const user = request.user as JwtPayload;
      const body = parseBody(
        z.object({
          scopes: z
            .record(z.string(), z.array(z.string()).max(50))
            .refine((value) => Object.keys(value).length <= 200, 'too many scope entries')
            .default({}),
        }),
        request.body,
      );

      // 写错工作区根代价大（配到别的项目上），因此 PUT 必须精确命中
      // `WORKSPACE_ROOTS`；与旧白名单 PUT 同口径。
      const invalidRoots = new Set<string>();
      const normalizedScopes: Record<string, string[]> = {};
      for (const [serverId, roots] of Object.entries(body.scopes)) {
        const normalizedRoots: string[] = [];
        for (const root of roots) {
          const resolved = resolveExplicitWorkspaceRoot(root);
          if (!resolved.ok) {
            invalidRoots.add(root);
            continue;
          }
          if (!normalizedRoots.includes(resolved.root)) normalizedRoots.push(resolved.root);
        }
        if (normalizedRoots.length > 0) normalizedScopes[serverId] = normalizedRoots;
      }
      if (invalidRoots.size > 0) {
        const message = `工作区根不在网关允许列表内：${[...invalidRoots].join(', ')}`;
        step.fail(message);
        return reply.status(400).send({ error: 'INVALID_WORKSPACE_ROOT', message });
      }

      const scopes = writeMcpWorkspaceScopes(user.sub, normalizedScopes);
      step.succeed(undefined, { scopes: Object.keys(scopes).length });
      return reply.send({ ok: true, scopes, workspaceRoots: canonicalWorkspaceRoots });
    },
  );
}
