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
 * 用于 `mcp_list_tools` / `mcp_call` / 扁平 MCP 调用的执行作用域。Team 会话已在
 * 初始化阶段把所有启用 MCP 绑定到各层，因此不再按 requestedMcpServers 或工作区默认值
 * 做第二次筛选；普通会话仍保留会话显式声明、工作区默认与工作区范围策略。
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
  // Team 会话的 MCP 工具面已由 Team 绑定步骤决定，返回 undefined 允许所有当前会话
  // 已配置且 enabled 的 MCP；这与普通会话的工作区策略隔离。普通会话仍按会话显式声明、
  // 工作区默认和工作区范围计算执行过滤。
  const policy = mcpScope.isTeamSession
    ? undefined
    : userId
      ? resolveSessionMcpPolicyForSession({
          explicit: mcpScope.rawRequestedMcpServers,
          isTeamSession: false,
          userId,
          resolveWorkspaceRoot: () => {
            const meta = parseSessionMetadataJson(mcpScope.metadataJson);
            return typeof meta['workingDirectory'] === 'string' ? meta['workingDirectory'] : null;
          },
        })
      : resolveSessionMcpPolicy({
          explicit: mcpScope.rawRequestedMcpServers,
          isTeamSession: false,
          workspaceDefaults: [],
          deniedServerIds: [],
        });
  if (!policy) return undefined;
  return policy.allowedServerIds === undefined && policy.deniedServerIds === undefined
    ? undefined
    : policy;
}

export function readTaskCategory(metadata: Record<string, unknown>): string | undefined {
  return typeof metadata.taskCategory === 'string' ? metadata.taskCategory : undefined;
}
