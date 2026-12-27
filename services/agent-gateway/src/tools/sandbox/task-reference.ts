/**
 * 任务引用与委派辅助域(261009-tool-sandbox 拆分 P1 / T-06)。
 *
 * 由 `tool-sandbox.ts` 原样搬出,行为不变:任务状态映射辅助、按会话查任务、
 * 任务标签、回合键解析、团队角色绑定、委派子会话请求体、会话 MCP 作用域。
 */

import type { AgentTaskManagerImpl } from '@openAwork/agent-core';
import { sqliteGet } from '../../infra/db.js';
import { isTeamRoleLayer } from '../../handoff/capability/apply-team-layer-tools.js';
import { resolveSessionTurnClientRequestId } from '../../handoff/store/handoff-store.js';
import type { McpSessionScope } from '../../mcp/mcp-server-authorization.js';
import {
  resolveSessionMcpPolicy,
  resolveSessionMcpPolicyForSession,
} from '../../mcp/workspace-mcp-defaults.js';
import { buildDelegatedChildClientRequestId } from '../../task/delegated-child-request-id.js';
import { resolveDelegatedTaskReasoningEffort } from '../../task/task-thinking-effort.js';
import { parseSessionMetadataJson } from '../../session/session-workspace-metadata.js';
import { type SandboxExecutionContext } from './session-context.js';

export function findTaskBySessionId(
  graph: Awaited<ReturnType<AgentTaskManagerImpl['loadOrCreate']>>,
  childSessionId: string,
) {
  return Object.values(graph.tasks).find((task) => task.sessionId === childSessionId) ?? null;
}

export function buildTaskTags(input: {
  agentId: string;
  category?: string;
  requestedSkills: string[];
}): string[] {
  return [
    'task-tool',
    input.agentId,
    ...(input.category ? [`category:${input.category}`] : []),
    ...input.requestedSkills.map((skill) => `skill:${skill}`),
  ];
}

/**
 * 任务图节点归属的回合键：会话自身的真实回合键优先；子层内部运行键
 * （`handoff:` / `pm1:` / `pm2:`）继承活跃父 handoff 的回合键；普通 chat 会话
 * 无父 handoff，回退到当前 stream 请求键。两者都没有则返回 null。
 */
export function resolveTaskGraphTurnClientRequestId(
  sessionId: string,
  executionContext: SandboxExecutionContext | undefined,
): string | null {
  return resolveSessionTurnClientRequestId(sessionId, executionContext?.clientRequestId);
}

interface TeamRoleBindingEntry {
  agentId: string;
  modelId?: string;
  providerId?: string;
  variant?: string;
}

export function findTeamRoleBindingForAgent(
  sessionMetadata: Record<string, unknown>,
  agentId: string,
): TeamRoleBindingEntry | undefined {
  const teamDefinition = sessionMetadata.teamDefinition;
  if (typeof teamDefinition !== 'object' || teamDefinition === null) return undefined;
  const requiredRoleBindings = (teamDefinition as Record<string, unknown>).requiredRoleBindings;
  if (!Array.isArray(requiredRoleBindings)) return undefined;
  return requiredRoleBindings.find(
    (binding: unknown) =>
      typeof binding === 'object' &&
      binding !== null &&
      (binding as { agentId: string }).agentId === agentId,
  ) as TeamRoleBindingEntry | undefined;
}

export function buildDelegatedChildRequestData(input: {
  agentId: string;
  category?: string;
  childSessionId: string;
  executionContext?: SandboxExecutionContext;
  modelSelection?: {
    modelId: string;
    providerId?: string;
    variant?: string;
  };
  prompt: string;
  systemPrompt?: string;
  toolCallId?: string;
}): (Record<string, unknown> & { clientRequestId: string }) | null {
  const baseRequestData =
    input.executionContext?.requestData && typeof input.executionContext.requestData === 'object'
      ? input.executionContext.requestData
      : {};

  const nextRequestData: Record<string, unknown> = {
    ...baseRequestData,
    thinkingEnabled: true,
    reasoningEffort: resolveDelegatedTaskReasoningEffort(input.category),
  };
  delete nextRequestData['thinking'];

  return {
    ...nextRequestData,
    agentId: input.agentId,
    clientRequestId: buildDelegatedChildClientRequestId({
      childSessionId: input.childSessionId,
      parentClientRequestId: input.executionContext?.clientRequestId,
      toolCallId: input.toolCallId,
    }),
    displayMessage: input.prompt,
    message: input.prompt,
    ...(input.modelSelection?.modelId ? { model: input.modelSelection.modelId } : {}),
    ...(input.modelSelection?.providerId ? { providerId: input.modelSelection.providerId } : {}),
    ...(input.modelSelection?.variant ? { variant: input.modelSelection.variant } : {}),
    ...(input.systemPrompt
      ? { systemPrompt: input.systemPrompt }
      : baseRequestData.systemPrompt !== undefined
        ? { systemPrompt: baseRequestData.systemPrompt }
        : {}),
  };
}

/**
 * 读取某 session 的 MCP 作用域原料：metadata 原值 + 归属用户 + 是否团队会话。
 *
 * 用于 `mcp_list_tools` / `mcp_call` / 扁平工具路径的按需过滤（flat 模式下包装工具
 * 通常隐藏，但 flat 关闭时仍需尊重白名单）。**这里不再自己判定白名单**——三级回落
 * （会话显式 > 工作区默认 > 不过滤）与工作区范围限制统一走
 * `resolveSessionMcpPolicyForSession`，否则 legacy 路径会与 `stream.ts` 的扁平工具
 * 注入漂移：同一会话在两种模式下拿到不同的可见面。
 */
function readSessionMcpScope(sessionId: string): {
  readonly isTeamSession: boolean;
  readonly metadataJson: string;
  readonly rawRequestedMcpServers: unknown;
  readonly userId: string | null;
} {
  const row = sqliteGet<{ metadata_json: string | null; user_id: string | null }>(
    'SELECT metadata_json, user_id FROM sessions WHERE id = ? LIMIT 1',
    [sessionId],
  );
  if (!row) {
    return {
      isTeamSession: false,
      metadataJson: '{}',
      rawRequestedMcpServers: undefined,
      userId: null,
    };
  }
  const metadataJson = row.metadata_json ?? '{}';
  const metadata = parseSessionMetadataJson(metadataJson);
  const roleInstance = metadata['teamRoleInstance'];
  const nestedRoleLayer =
    typeof roleInstance === 'object' && roleInstance !== null && 'roleLayer' in roleInstance
      ? roleInstance.roleLayer
      : undefined;
  const roleLayer = typeof metadata.roleLayer === 'string' ? metadata.roleLayer : nestedRoleLayer;
  return {
    isTeamSession: typeof roleLayer === 'string' && isTeamRoleLayer(roleLayer),
    metadataJson,
    rawRequestedMcpServers: metadata['requestedMcpServers'],
    userId: row.user_id ?? null,
  };
}

export function buildSessionMcpExecutionScope(sessionId: string): McpSessionScope | undefined {
  const mcpScope = readSessionMcpScope(sessionId);
  const userId = mcpScope.userId;
  // 无归属用户（会话行不完整 / 已删除）时无法解析工作区默认，回落到「仅会话显式
  // 声明」的既有语义。**不能直接返回 undefined**：那会把 team 会话的「空名单 =
  // 只有内置」放宽成「不过滤 = 全部可见」，是权限方向的回退。
  //
  // **不得在这里改调 `resolveSessionWorkspacePath`**：那条链会拉进
  // `session-workspace-resolution.js` → `session-workspace-metadata.js` →
  // `workspace-paths.js`，而后者在模块加载期就要 `infra/db.js` 的
  // `WORKSPACE_ROOTS`。本文件被大量 mock 了 `infra/db.js` 的测试引入（沙箱 /
  // 权限边界），新增该 import 会让它们在**加载期**崩掉，报错与它们测的东西无关。
  // 取舍：这里只读会话自己的 `workingDirectory`，不递归父链。team 子会话因此拿不到
  // 工作区默认（回落为「无默认」），而 flat 路径（`stream.ts`）用的是完整递归解析
  // ——工作区默认是可见面优化、不是安全边界，拿不到时退回既有行为是安全的。
  const policy = userId
    ? resolveSessionMcpPolicyForSession({
        explicit: mcpScope.rawRequestedMcpServers,
        isTeamSession: mcpScope.isTeamSession,
        userId,
        resolveWorkspaceRoot: () => {
          const meta = parseSessionMetadataJson(mcpScope.metadataJson);
          return typeof meta['workingDirectory'] === 'string' ? meta['workingDirectory'] : null;
        },
      })
    : resolveSessionMcpPolicy({
        explicit: mcpScope.rawRequestedMcpServers,
        isTeamSession: mcpScope.isTeamSession,
        workspaceDefaults: [],
        deniedServerIds: [],
      });
  return policy.allowedServerIds === undefined && policy.deniedServerIds === undefined
    ? undefined
    : policy;
}

export function readTaskCategory(metadata: Record<string, unknown>): string | undefined {
  return typeof metadata.taskCategory === 'string' ? metadata.taskCategory : undefined;
}
