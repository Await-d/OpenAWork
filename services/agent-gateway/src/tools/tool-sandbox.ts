import type { ToolCallRequest, ToolCallResult, ToolDefinition } from '@openAwork/agent-core';
import { formatAgentIgnoreDenial } from '../workspace/agentignore-denial.js';
import {
  defaultIgnoreManager,
  ToolNotFoundError,
  ToolRegistry,
  ToolTimeoutError,
  ToolValidationError,
} from '@openAwork/agent-core';
import type { ZodTypeAny } from 'zod';
import { agentManageToolDefinition } from '../agent/agent-admin-tools.js';
import { dispatchClaudeCodeTool } from '../claude-code/claude-code-tool-dispatch.js';
import { scheduleManageToolDefinition } from '../cron/schedule-admin-tools.js';
import { isBuiltinInstructionName } from '../handoff/capability/layer-capabilities.js';
import { writeAuditLog } from '../infra/audit-log.js';
import { sqliteGet } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { mcpManageServersToolDefinition } from '../mcp/mcp-admin-tools.js';
import type {} from '../mcp/mcp-server-authorization.js';
import { parseFlatMcpToolName } from '../mcp/mcp-tool-naming.js';
import { memoryManageToolDefinition } from '../memory/memory-admin-tools.js';
import { transitionToolToRunning } from '../message/message-store-v2.js';
import { pluginManageToolDefinition } from '../plugin/plugin-admin-tools.js';
import { executePluginTool, getPluginToolRegistry } from '../plugin/tool-registry.js';
import { injectDirectoryAgentsIntoReadResult } from '../session/directory-agents-injection.js';
import { recordFileReadFromToolOutput } from '../session/session-file-reads.js';
import {
  sessionInfoToolDefinition,
  sessionListToolDefinition,
  sessionReadToolDefinition,
  sessionSearchToolDefinition,
} from '../session/session-manager-tools.js';
import { isGatewayToolEnabledForSessionMetadata } from '../session/session-tool-visibility.js';
import { readToolInvokeAllowlist } from '../session/tool-invoke-allowlist.js';
import { skillManageToolDefinition } from '../skill/skill-admin-tools.js';
import { skillMcpToolDefinition } from '../skill/skill-mcp-tools.js';
import {
  taskCreateToolDefinition,
  taskGetToolDefinition,
  taskListToolDefinition,
  taskUpdateToolDefinition,
} from '../task/task-crud-tools.js';
import { isTaskToolName } from '../task/task-tools.js';
import { teamWorkspaceManageToolDefinition } from '../team/team-workspace-admin-tools.js';
import { invalidateWorkspaceFileIndexForToolCall } from '../workspace/workspace-file-index-invalidation.js';
import { publishWorkspaceFilesDirtyForSession } from '../workspace/workspace-files-events-bus.js';
import {
  ensureIgnoreRulesLoadedForPath,
  getSessionWorkingDirectory,
  getSessionWorkspaceRoot,
  requiresBoundSessionWorkspace,
  resolveSessionScopedInputPath,
  validateSessionWorkspacePath,
} from '../workspace/workspace-safety.js';
import { applyPatchToolDefinition } from './apply-patch-tools.js';
import { astGrepReplaceToolDefinition } from './ast-grep-tools.js';
import { CHANNEL_TOOL_NAME_SET, executeChannelTool } from './channel-tools.js';
import { isCodeRunDisallowedTool } from './code-tools.js';
import { CODEGRAPH_TOOL_NAME_SET, executeCodegraphTool } from './codegraph-tools.js';
import { convertMediaToolDefinition } from './convert-media-tool.js';
import { desktopAutomationToolDefinition } from './desktop-automation.js';
import { desktopControlToolDefinition } from './desktop-control.js';
import type { DynamicToolEntry } from './dynamic-tool-loader.js';
import { dynamicEntryToToolDefinition } from './dynamic-tool-loader.js';
import { extractMediaInfoToolDefinition } from './extract-media-info-tool.js';
import { extractVideoFrameToolDefinition } from './extract-video-frame-tool.js';
import { generateAudioToolDefinition } from './generate-audio-tool.js';
import { computerUseToolDefinition } from './gui/computer-use-tool.js';
import { generateImageToolDefinition } from './image-generation-tool.js';
import { rewriteLegacyToolRequest } from './legacy-tool-name-rewrite.js';
import { lookAtToolDefinition } from './look-at-tools.js';
import { lspRenameToolDefinition } from './lsp-tools.js';
import { modelSearchToolDefinition } from './model-search-tools.js';
import { enterPlanModeToolDefinition, exitPlanModeToolDefinition } from './plan-mode-tools.js';
import {
  isDesktopAutomationPluginEnabledForUser,
  isDesktopControlPluginEnabledForUser,
} from './plugin-tool-settings.js';
import {
  buildTaskUpdateEvent,
  CHILD_SESSION_TERMINAL_REASON_KEY,
  clearTaskParentToolReference,
  readTaskParentToolReference,
  syncParentTaskToolResult,
  terminateChildSession,
} from './sandbox/child-session.js';
import {
  DEFAULT_TOOL_TIMEOUT_MS,
  FILE_TOOLS,
  normalizeWorkspaceManagedRawInput,
  READ_ONLY_WORKSPACE_TOOLS,
  SESSION_WORKSPACE_REQUIRED_TOOLS,
  TOOL_WHITELIST,
} from './sandbox/whitelist.js';
import {
  sessionMoveToolDefinition,
  sessionRenameToolDefinition,
} from './session-management-tools.js';
import {
  classifySshRemoteToolPolicy,
  executeSshRemoteTool,
  formatSshBlockedToolMessage,
  formatSshUnavailableToolMessage,
  resolveSshRemoteExecutionContext,
  type SshRemoteResolution,
} from './ssh-remote-execution.js';
import { subTodoReadTool, subTodoWriteTool, todoReadTool, todoWriteTool } from './todo-tools.js';
import {
  resolveToolInvokeRequest,
  TOOL_INVOKE_TOOL_NAME,
  TOOL_SEARCH_TOOL_NAME,
} from './tool-folding.js';
import { readToolOutputToolDefinition } from './tool-output-tools.js';
import { readToolPathInput } from './tool-path-aliases.js';
import {
  readTool,
  workspaceCreateDirectoryTool,
  workspaceReviewDiffTool,
  workspaceReviewRevertTool,
  workspaceReviewStatusTool,
  writeTool,
} from './workspace-tools.js';
export {
  applyToolExecuteBeforeHook,
  buildPermissionRequestContext,
  formatMissingSessionWorkspace,
  formatSessionWorkspaceViolation,
  hasWorkspaceScopedExecutionInput,
  isCodegraphUnavailableOutput,
  resolveInvokeEffectiveToolName,
} from './sandbox/context.js';
export {
  consumeOncePermission,
  createPendingQuestionRequest,
  ensurePermissionForTool,
  findPendingQuestionRequest,
  recordBlockedToolCallsForPendingRequest,
  updatePendingQuestionPayload,
} from './sandbox/permission-ladder.js';
export {
  BACKGROUND_OUTPUT_MESSAGES_MAX_CHARS,
  cancelBackgroundTaskEntry,
  finalizeChildTaskRunSafely,
  formatBackgroundOutputMessages,
  formatValidationIssues,
  getChildSessionSummary,
  reconcileResumedTaskChildSession,
  registerBackgroundChildTask,
  releaseChildSessionActiveSlot,
  runChildTaskSessionInBackground,
  waitForTaskTerminalState,
} from './sandbox/task-background.js';
export {
  buildDelegatedChildRequestData,
  buildSessionMcpExecutionScope,
  buildTaskTags,
  findTaskBySessionId,
  findTeamRoleBindingForAgent,
  resolveTaskGraphTurnClientRequestId,
} from './sandbox/task-reference.js';
export {
  DEFAULT_TOOL_TIMEOUT_MS,
  FILE_TOOLS,
  formatToolInputValidationOutput,
  isPermissionSafeSiblingTool,
  normalizeWorkspaceManagedRawInput,
  READ_ONLY_WORKSPACE_TOOLS,
  SESSION_WORKSPACE_REQUIRED_TOOLS,
  TOOL_WHITELIST,
} from './sandbox/whitelist.js';

import type { SandboxHandlerContext } from './sandbox/context.js';
import {
  applyToolExecuteAfterHook,
  applyToolExecuteBeforeHook,
  formatMissingSessionWorkspace,
  formatSessionWorkspaceViolation,
  hasWorkspaceScopedExecutionInput,
  isCodegraphUnavailableOutput,
  resolveInvokeEffectiveToolName,
} from './sandbox/context.js';

// Phase 2:T-08 批一(todo / desktop / media)的 handler 模块。门面只保留
// 与原 if 链逐字相同的判定条件与顺序,分支体在 handler 内。
import {
  handleComputerUseTool,
  handleDesktopAutomationTool,
  handleDesktopControlTool,
} from './sandbox/handlers/desktop.js';
import {
  handleConvertMediaTool,
  handleExtractMediaInfoTool,
  handleExtractVideoFrameTool,
  handleGenerateAudioTool,
  handleGenerateImageTool,
  handleLookAtTool,
} from './sandbox/handlers/media.js';
import {
  handleSubTodoReadTool,
  handleSubTodoWriteTool,
  handleTodoReadTool,
  handleTodoWriteTool,
} from './sandbox/handlers/todo.js';
import { sessionCheckpointTool } from './session-checkpoint-tools.js';
import { botAskTool, botInboxTool, botMemoryReplaceTool, botReplyTool } from './bot-tools.js';

// Phase 2:T-09 批二(session / task-graph / workspace)的 handler 模块。
import {
  handleModelSearchTool,
  handleReadToolOutputTool,
  handleSessionInfoTool,
  handlePermissionGetTool,
  handleSessionCheckpointTool,
  handleSessionListTool,
  handleSessionMoveTool,
  handleSessionReadTool,
  handleSessionRenameTool,
  handleSessionSearchTool,
  handleToolSearchTool,
} from './sandbox/handlers/session.js';
import {
  handleBotAskTool,
  handleBotInboxTool,
  handleBotMemoryReplaceTool,
  handleBotReplyTool,
} from './sandbox/handlers/bot.js';
import {
  handleTaskCreateTool,
  handleTaskGetTool,
  handleTaskListTool,
  handleTaskUpdateTool,
} from './sandbox/handlers/task-graph.js';
import {
  handleWorkspaceCreateDirectoryTool,
  handleWorkspaceReviewDiffTool,
  handleWorkspaceReviewRevertTool,
  handleWorkspaceReviewStatusTool,
} from './sandbox/handlers/workspace.js';

// Phase 2:T-10 批三(mcp / admin / edit)的 handler 模块。
import {
  handleAgentManageTool,
  handleMemoryManageTool,
  handlePluginManageTool,
  handleScheduleManageTool,
  handleSkillManageTool,
  handleTeamWorkspaceManageTool,
} from './sandbox/handlers/admin.js';
import {
  handleApplyPatchTool,
  handleAstGrepReplaceTool,
  handleEditTool,
  handleLspRenameTool,
  handleMultiEditTool,
  handleWriteTool,
} from './sandbox/handlers/edit.js';
import {
  handleFlatMcpTool,
  handleMcpCallTool,
  handleMcpListToolsTool,
  handleMcpManageServersTool,
  handleSkillMcpTool,
} from './sandbox/handlers/mcp.js';

// Phase 2:T-11 批四(batch / interactive / background / bash)的 handler 模块。
import {
  handleBackgroundCancelTool,
  handleBackgroundOutputTool,
} from './sandbox/handlers/background.js';
import {
  handleBashKillTool,
  handleBashOutputTool,
  handleBashTool,
  handleInteractiveBashTool,
  handleRunBashInBackgroundTool,
} from './sandbox/handlers/bash.js';
import { handleBatchTool } from './sandbox/handlers/batch.js';
import { handleCodeRunTool } from './sandbox/handlers/code.js';
import {
  handleEnterPlanModeTool,
  handleExitPlanModeTool,
  handleQuestionTool,
  handleSkillTool,
} from './sandbox/handlers/interactive.js';

// Phase 4:T-15 delegation(isTaskToolName 块)的 handler 模块。
// 261102 批次 B（T-20）：call_omo_agent 入口收敛为规范名 subagent，其分支体已删除。
import { handleTaskTool } from './sandbox/handlers/delegation.js';

import { consumeOncePermission, ensurePermissionForTool } from './sandbox/permission-ladder.js';

// 用户级 hooks（`PreToolUse` / `PostToolUse`）。与上面的 `applyToolExecuteBeforeHook`
// **不是一回事**：那是已安装插件在进程内订阅的事件总线，这里是用户写 JSON 声明的 shell 命令。
import { runPostToolUseHook, runPreToolUseHook } from '../hooks/tool-hooks.js';

import {
  buildToolObservability,
  getSessionMetadata,
  getSessionOwnerUserId,
  type PermissionRequestPayload,
  type SandboxExecutionContext,
} from './sandbox/session-context.js';

export {
  buildToolObservability,
  getSessionMetadata,
  getSessionOwnerUserId,
  getSessionRoleContext,
  isBackgroundAutoApprovedTeamSession,
  isPlanModeEnabled,
  isReceptionReadOnlyToolAutoApproved,
  isUnattendedSessionDelegationAutoApproved,
  updateSessionMetadata,
  type BatchProgressCallback,
  type BlockedToolCallPayload,
  type PermissionApprovalRow,
  type PermissionPendingRow,
  type PermissionRequestPayload,
  type PermissionState,
  type QuestionPendingRow,
  type SandboxExecutionContext,
  type TaskBackgroundRunResult,
} from './sandbox/session-context.js';

// 公共 API 再导出(消费方仍从 tool-sandbox.js 导入,拆分对调用方透明)。
export type {
  ChildSessionTerminalReason,
  ChildSessionTimeoutSource,
} from './sandbox/child-session.js';
export {
  buildTaskUpdateEvent,
  CHILD_SESSION_TERMINAL_REASON_KEY,
  clearTaskParentToolReference,
  readTaskParentToolReference,
  syncParentTaskToolResult,
  terminateChildSession,
};

/**
 * 工具名别名的**显式**归一表（snake_case 写法 → 规范名）。
 *
 * 规范名是 `todoread` / `todowrite` / `subtodoread` / `subtodowrite`（无下划线），
 * 模型仍会写 `todo_read`，然后撞上 `Tool "todo_read" is not allowed` —— 白丢一轮。
 *
 * 刻意**只收真实发生过的误写**，不做通用的 camel/snake 互转：那会把本来就带下划线的
 * 工具名（`read_tool_output` / `web_search` …）静默改写成另一个名字，等于凭空造出
 * 一个别名空间。新增条目必须是对应「模型确实这样写过」的现场，而不是「看起来像」。
 */
const TOOL_NAME_ALIASES: Readonly<Record<string, string>> = {
  todo_read: 'todoread',
  todo_write: 'todowrite',
  sub_todo_read: 'subtodoread',
  sub_todo_write: 'subtodowrite',
  subtodo_read: 'subtodoread',
  subtodo_write: 'subtodowrite',
};

/** 把工具名别名归一到规范名；不在表内的名字恒等返回（未知名字仍会被白名单拒绝）。 */
export function normalizeToolNameAlias(toolName: string): string {
  return TOOL_NAME_ALIASES[toolName] ?? toolName;
}

/**
 * 网关托管工具的调用包装:先走 `executeGatewayManagedToolImpl` 的巨型派发链,
 * 命中后再跑 `tool.execute.after` 后置钩子并把改写结果回填。
 *
 * 该包装必须留在门面内:`executeGatewayManagedToolImpl` 依赖 `ToolSandbox` 类与
 * 全部 handler 模块,放进 `sandbox/context.ts` 会形成子模块 → 门面的反向依赖
 * (运行时循环)。派发链在 Phase 3 收成 `dispatchSandboxTool` 后同样如此。
 */
export async function executeGatewayManagedTool(
  sandbox: ToolSandbox,
  sessionId: string,
  request: ToolCallRequest,
  signal: AbortSignal,
  observability: PermissionRequestPayload['observability'] | undefined,
  executionContext?: SandboxExecutionContext,
  sshResolution?: SshRemoteResolution | null,
  options?: SandboxExecuteOptions,
): Promise<ToolCallResult | null> {
  const result = await executeGatewayManagedToolImpl(
    sandbox,
    sessionId,
    request,
    signal,
    observability,
    executionContext,
    sshResolution,
  );

  if (!result) return null;

  // 插件 `tool.execute.after` 钩子会**原地改写** output（`applyToolExecuteAfterHook`
  // 把改写结果回填到 `ToolCallResult`）。对 `run_code` 的子调用必须跳过：
  // 它改写的是脚本要按字段消费的数据，不是给模型看的文本 —— 与目录级 AGENTS.md
  // 注入、用户级 `PostToolUse` 钩子同一类污染，**三处都必须过同一道门禁**。
  //
  // `batch`（子结果回模型上下文）与 `task` 委派（结果回模型上下文）不传该标记，
  // 钩子改写对它们是有用的。
  if (options?.scriptConsumedOutput !== true) {
    return applyToolExecuteAfterHook(sessionId, request, result);
  }
  return result;
}

async function executeGatewayManagedToolImpl(
  sandbox: ToolSandbox,
  sessionId: string,
  request: ToolCallRequest,
  signal: AbortSignal,
  observability: PermissionRequestPayload['observability'] | undefined,
  executionContext?: SandboxExecutionContext,
  sshResolution?: SshRemoteResolution | null,
): Promise<ToolCallResult | null> {
  // SSH 远程会话：交由远端执行器处理（bash / read / write / edit /
  // multi_edit / list / glob / grep）。blocked 工具与连接不可用的情况
  // 已在外层 `execute()` 中提前拒绝，这里只会看到 kind === 'ready' 的远程
  // 工具请求；未绑定会话的 sshResolution 为 null 或 undefined。
  if (sshResolution?.kind === 'ready') {
    const remoteResult = await executeSshRemoteTool({
      request,
      sessionId,
      context: sshResolution.context,
    });
    if (remoteResult) return remoteResult;
  }

  const rawInput = request.rawInput as Record<string, unknown>;

  // Phase 2 handler 上下文:与今日 if 链共享同一份 request / rawInput / signal。
  // 两个再入闭包把 `ToolSandbox` 实例与后置钩子包装绑定在此处,handler 模块因此
  // 无需反向 import 门面(否则会形成运行时循环)。
  const handlerContext: SandboxHandlerContext = {
    request,
    sessionId,
    rawInput,
    signal,
    observability,
    executionContext,
    sshResolution,
    // 子代理委派(历史名 call_omo_agent 已收敛为 subagent/task):走完整门面路径(含后置钩子)。
    executeGatewayManagedTool: (input) =>
      executeGatewayManagedTool(
        sandbox,
        sessionId,
        input.request,
        signal,
        input.observability,
        input.executionContext,
      ),
    // batch 子工具递归:`ToolSandbox.execute` 全路径,不跑后置钩子。
    //
    // `scriptConsumedOutput` 由**调用方**决定：`run_code` 传 true（结果只给脚本，
    // 注入类机制必须跳过），`batch` 不传（结果回到模型上下文，注入同样有用）。
    // 这里不能用「是不是嵌套」一刀切 —— 那会把 batch 的输出也变成纯数据。
    executeNestedTool: (input) =>
      sandbox.execute(input.request, signal, sessionId, input.executionContext, {
        scriptConsumedOutput: input.scriptConsumedOutput === true,
      }),
    // `run_code` 的 `Object.keys(tools)` 自省：用**实例白名单**（含运行时注册的
    // 动态 / 插件工具）并排除禁止项，避免「看得见却调不动」。
    listAvailableSubTools: () => sandbox.listSubCallableTools(),
  };

  try {
    // 派发链上的 `return await handleXxx(...)` 中的 `await` 不可省略。
    // async 函数里 `return promise` 不经过本函数的 try/catch —— 丢掉 await,
    // handler 的异步 reject(如 bash workdir 越界、会话未绑定工作区)就会绕过
    // 下面的兜底 catch,一路冒泡成模型回合的 STREAM_ERROR,把「工具入参非法」
    // 放大整轮流中断(客户端只看到 WS_STREAM_ERROR),模型也失去自我纠正机会。
    // v2 plugin platform: dispatch plugin-contributed tools. Permission
    // gating already ran upstream — plugin tools are not mapped to a
    // built-in category, so the ladder resolves them to `custom` (ask).
    const pluginTool = getPluginToolRegistry().get(request.toolName);
    if (pluginTool) {
      return await executePluginTool({ tool: pluginTool, request, sessionId, signal });
    }

    if (request.toolName === todoWriteTool.name) return await handleTodoWriteTool(handlerContext);

    if (request.toolName === todoReadTool.name) return await handleTodoReadTool(handlerContext);

    if (request.toolName === subTodoWriteTool.name)
      return await handleSubTodoWriteTool(handlerContext);

    if (request.toolName === subTodoReadTool.name)
      return await handleSubTodoReadTool(handlerContext);

    if (CHANNEL_TOOL_NAME_SET.has(request.toolName)) {
      try {
        return {
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          output: await executeChannelTool({
            rawInput,
            sessionId,
            signal,
            toolName: request.toolName,
          }),
          isError: false,
          durationMs: 0,
        };
      } catch (error) {
        return {
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          output: error instanceof Error ? error.message : String(error),
          isError: true,
          durationMs: 0,
        };
      }
    }

    if (request.toolName === 'mcp_list_tools') return await handleMcpListToolsTool(handlerContext);

    if (request.toolName === desktopAutomationToolDefinition.name)
      return await handleDesktopAutomationTool(handlerContext);

    if (request.toolName === desktopControlToolDefinition.name)
      return await handleDesktopControlTool(handlerContext);

    if (request.toolName === computerUseToolDefinition.name)
      return await handleComputerUseTool(handlerContext);

    if (request.toolName === sessionListToolDefinition.name)
      return await handleSessionListTool(handlerContext);

    if (request.toolName === sessionReadToolDefinition.name)
      return await handleSessionReadTool(handlerContext);

    if (request.toolName === sessionSearchToolDefinition.name)
      return await handleSessionSearchTool(handlerContext);

    if (request.toolName === sessionInfoToolDefinition.name)
      return await handleSessionInfoTool(handlerContext);

    if (request.toolName === sessionCheckpointTool.name)
      return await handleSessionCheckpointTool(handlerContext);

    if (request.toolName === botAskTool.name) return await handleBotAskTool(handlerContext);

    if (request.toolName === botReplyTool.name) return await handleBotReplyTool(handlerContext);

    if (request.toolName === botInboxTool.name) return await handleBotInboxTool(handlerContext);

    if (request.toolName === botMemoryReplaceTool.name)
      return await handleBotMemoryReplaceTool(handlerContext);

    if (request.toolName === 'permission_get') return await handlePermissionGetTool(handlerContext);

    if (request.toolName === sessionRenameToolDefinition.name)
      return await handleSessionRenameTool(handlerContext);

    if (request.toolName === sessionMoveToolDefinition.name)
      return await handleSessionMoveTool(handlerContext);

    if (request.toolName === modelSearchToolDefinition.name)
      return await handleModelSearchTool(handlerContext);

    if (request.toolName === taskCreateToolDefinition.name)
      return await handleTaskCreateTool(handlerContext);

    if (request.toolName === taskGetToolDefinition.name)
      return await handleTaskGetTool(handlerContext);

    if (request.toolName === taskListToolDefinition.name)
      return await handleTaskListTool(handlerContext);

    if (request.toolName === taskUpdateToolDefinition.name)
      return await handleTaskUpdateTool(handlerContext);

    if (request.toolName === skillMcpToolDefinition.name)
      return await handleSkillMcpTool(handlerContext);

    if (request.toolName === lookAtToolDefinition.name)
      return await handleLookAtTool(handlerContext);

    if (request.toolName === generateImageToolDefinition.name)
      return await handleGenerateImageTool(handlerContext);

    if (request.toolName === convertMediaToolDefinition.name)
      return await handleConvertMediaTool(handlerContext);

    if (request.toolName === extractMediaInfoToolDefinition.name)
      return await handleExtractMediaInfoTool(handlerContext);

    if (request.toolName === extractVideoFrameToolDefinition.name)
      return await handleExtractVideoFrameTool(handlerContext);

    if (request.toolName === generateAudioToolDefinition.name)
      return await handleGenerateAudioTool(handlerContext);

    if (request.toolName === TOOL_SEARCH_TOOL_NAME)
      return await handleToolSearchTool(handlerContext);

    if (request.toolName === readToolOutputToolDefinition.name)
      return await handleReadToolOutputTool(handlerContext);

    // Flat MCP 别名(mcp__<server>__<tool>):判定条件原位保留,分支体在 handler 内。
    if (parseFlatMcpToolName(request.toolName)) return await handleFlatMcpTool(handlerContext);

    if (request.toolName === 'mcp_call') return await handleMcpCallTool(handlerContext);

    if (request.toolName === mcpManageServersToolDefinition.name)
      return await handleMcpManageServersTool(handlerContext);

    if (request.toolName === memoryManageToolDefinition.name)
      return await handleMemoryManageTool(handlerContext);

    if (request.toolName === skillManageToolDefinition.name)
      return await handleSkillManageTool(handlerContext);

    if (request.toolName === pluginManageToolDefinition.name)
      return await handlePluginManageTool(handlerContext);

    if (request.toolName === scheduleManageToolDefinition.name)
      return await handleScheduleManageTool(handlerContext);

    if (request.toolName === agentManageToolDefinition.name)
      return await handleAgentManageTool(handlerContext);

    if (request.toolName === teamWorkspaceManageToolDefinition.name)
      return await handleTeamWorkspaceManageTool(handlerContext);

    if (request.toolName === workspaceReviewStatusTool.name)
      return await handleWorkspaceReviewStatusTool(handlerContext);

    if (request.toolName === workspaceReviewDiffTool.name)
      return await handleWorkspaceReviewDiffTool(handlerContext);

    if (request.toolName === workspaceCreateDirectoryTool.name)
      return await handleWorkspaceCreateDirectoryTool(handlerContext);

    if (request.toolName === workspaceReviewRevertTool.name)
      return await handleWorkspaceReviewRevertTool(handlerContext);

    if (CODEGRAPH_TOOL_NAME_SET.has(request.toolName)) {
      const output = await executeCodegraphTool({
        sessionId,
        toolName: request.toolName,
        rawInput,
      });
      return {
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output,
        isError: isCodegraphUnavailableOutput(output),
        durationMs: 0,
      };
    }

    if (request.toolName === 'edit') return await handleEditTool(handlerContext);

    if (request.toolName === 'multi_edit') return await handleMultiEditTool(handlerContext);

    if (request.toolName === writeTool.name) return await handleWriteTool(handlerContext);

    if (request.toolName === applyPatchToolDefinition.name)
      return await handleApplyPatchTool(handlerContext);

    if (request.toolName === astGrepReplaceToolDefinition.name)
      return await handleAstGrepReplaceTool(handlerContext);

    if (request.toolName === lspRenameToolDefinition.name)
      return await handleLspRenameTool(handlerContext);

    if (request.toolName === 'batch') return await handleBatchTool(handlerContext);

    if (request.toolName === 'run_code') return await handleCodeRunTool(handlerContext);

    if (request.toolName === 'skill') return await handleSkillTool(handlerContext);

    if (request.toolName === 'question') return await handleQuestionTool(handlerContext);

    if (request.toolName === enterPlanModeToolDefinition.name)
      return await handleEnterPlanModeTool(handlerContext);

    if (request.toolName === exitPlanModeToolDefinition.name)
      return await handleExitPlanModeTool(handlerContext);

    if (isTaskToolName(request.toolName)) return await handleTaskTool(handlerContext);

    if (request.toolName === 'background_output')
      return await handleBackgroundOutputTool(handlerContext);

    if (request.toolName === 'background_cancel')
      return await handleBackgroundCancelTool(handlerContext);

    if (request.toolName === 'bash') return await handleBashTool(handlerContext);

    if (request.toolName === 'interactive_bash')
      return await handleInteractiveBashTool(handlerContext);

    if (request.toolName === 'run_bash_in_background')
      return await handleRunBashInBackgroundTool(handlerContext);

    if (request.toolName === 'bash_output') return await handleBashOutputTool(handlerContext);

    if (request.toolName === 'bash_kill') return await handleBashKillTool(handlerContext);

    // ─── L1.2.3 Builtin Instructions Dispatch ─────────────────────────────
    // 如果 toolName 匹配某个已注册的内置指令，走 invokeInstruction 路径。
    // 这是五层架构"每层专属 LLM-facing 函数工具"的执行入口。
    // 只有 session.role_layer 属于五层之一时才尝试（普通 chat session 不走这里）。
    {
      const sessionRow = sqliteGet<{ role_layer: string | null; user_id: string }>(
        `SELECT role_layer, user_id FROM sessions WHERE id = ? LIMIT 1`,
        [sessionId],
      );
      if (
        sessionRow?.role_layer &&
        ['reception', 'pm1', 'pm2', 'executor', 'reviewer'].includes(sessionRow.role_layer)
      ) {
        // 幂等确保内置指令已注册（同 stream.ts 注入侧的理由）：执行侧若 REGISTRY 为空，
        // 即便工具被注入也会找不到 instruction 而无法执行。ESM 缓存保证重复 import 零成本。
        await import('../handoff/capability/builtin-instructions-impl.js');
        const { getInstruction, invokeInstruction } =
          await import('../handoff/capability/builtin-instructions.js');
        const layer = sessionRow.role_layer as
          'reception' | 'pm1' | 'pm2' | 'executor' | 'reviewer';
        const inst = getInstruction(request.toolName, layer);
        if (inst) {
          const userId = sessionRow.user_id ?? executionContext?.userId ?? '';
          const result = await invokeInstruction({
            ctx: {
              callerLayer: layer,
              sessionId,
              userId,
              clientRequestId: executionContext?.clientRequestId ?? null,
            },
            instructionName: request.toolName,
            rawArgs: rawInput,
          });
          return {
            toolCallId: request.toolCallId,
            toolName: request.toolName,
            output: result.ok
              ? result.message + (result.data ? `\n${JSON.stringify(result.data)}` : '')
              : `❌ ${result.message}`,
            isError: !result.ok,
            durationMs: 0,
          };
        }
      }
    }

    return null;
  } catch (error) {
    return {
      toolCallId: request.toolCallId,
      toolName: request.toolName,
      output: error instanceof Error ? error.message : String(error),
      isError: true,
      durationMs: 0,
    };
  }
}

export interface SandboxConfig {
  allowedTools?: string[];
  defaultTimeoutMs?: number;
}

/**
 * `execute` 的**调用级选项**。
 *
 * 与 `executionContext` 分开：后者是**执行语义**上下文（权限阶梯 / 续跑要一路透传），
 * 这里只是「本次调用长什么形状」的标记。
 */
export interface SandboxExecuteOptions {
  /**
   * 子结果由**脚本**消费（`run_code`），不注入任何「给模型看的上下文」。
   *
   * **判据是「结果给谁看」，不是「是不是嵌套」**：`batch` 的子结果会原样回到模型
   * 上下文，注入目录级 AGENTS.md 对它同样有用；只有 `run_code` 的输出不进上下文、
   * 只被代码按字段读取，往 `content` 里塞说明文字会让脚本拿到被污染的值。
   *
   * 现场（2026-12）：`read` 的 `content` 被追加 `\n\nInstructions from: …/AGENTS.md`
   * 加全文，脚本 `JSON.parse(res.content)` 直接失败；而 `calls[].preview` 只取 300
   * 字符头部，看起来完全正常。注入按「会话 + AGENTS.md 路径」去重，所以只有**第一次**
   * 读该目录时中招 —— 这是它能长期隐藏的原因。
   *
   * 与后置钩子 / `fileDiffs` 采集 / 产物登记同口径：只作用于「结果给模型看」的调用。
   */
  readonly scriptConsumedOutput?: boolean;
}

/**
 * 取「这次工具调用改动了哪个工作区根」—— 只用于发脏标记，不参与任何权限判定。
 *
 * 解析不出（无绑定 / 会话已删除）时返回空串，由 `publishWorkspaceFilesDirty` 直接跳过：
 * 这条路径跑在工具执行的 `finally` 里，任何失败都不能覆盖工具本身的结果。
 * SSH 绑定会话的「工作目录」是远端路径，本地没有对应仓库 —— 也会在 `stat` 失败时返回空串，
 * 面板侧本来就不支持远端仓库（`ssh-guard`），因此不发是对的。
 */
function resolveDirtySignalWorkspaceRoot(sessionId: string): string {
  try {
    return getSessionWorkspaceRoot(sessionId) ?? '';
  } catch {
    return '';
  }
}

export class ToolSandbox {
  private readonly registry: ToolRegistry;
  private readonly whitelist: Set<string>;
  private readonly defaultTimeout: number;

  constructor(config: SandboxConfig = {}) {
    this.registry = new ToolRegistry();
    this.whitelist = config.allowedTools ? new Set(config.allowedTools) : TOOL_WHITELIST;
    this.defaultTimeout = config.defaultTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  }

  register<TInput extends ZodTypeAny, TOutput extends ZodTypeAny>(
    tool: ToolDefinition<TInput, TOutput>,
  ): void {
    this.registry.register(tool as unknown as ToolDefinition);
    this.whitelist.add(tool.name);
  }

  /**
   * Register an array of dynamic tool definitions (from dynamic-tool-loader).
   * Each entry is converted to a ToolDefinition and whitelisted.
   */
  registerDynamicTools(entries: DynamicToolEntry[]): void {
    for (const entry of entries) {
      const toolDef = dynamicEntryToToolDefinition(entry);
      this.registry.register(toolDef);
      this.whitelist.add(entry.name);
    }
  }

  /**
   * v2 plugin platform: add a plugin-contributed tool name to the
   * whitelist. Execution routes through the plugin registry in
   * `executeGatewayManagedToolImpl`; the plugin's JSON Schema input is
   * validated by the plugin itself (no zod definition here).
   */
  registerPluginToolName(name: string): void {
    this.whitelist.add(name);
  }

  /**
   * 当前实例白名单里**可以作为 `run_code` 子调用发起**的工具名。
   *
   * 用实例白名单而不是静态 `TOOL_WHITELIST`：`register()` / `registerDynamicTools()` /
   * `registerPluginToolName()` 都会在运行时补充条目，静态表看不到它们。
   *
   * 必须排除 `CODE_RUN_DISALLOWED`：否则模型从 `Object.keys(tools)` 看到 `batch`
   * 「可用」、调用却被拒，两处口径自相矛盾 —— 自省的价值就是让模型少试错。
   */
  listSubCallableTools(): readonly string[] {
    return [...this.whitelist].filter((name) => !isCodeRunDisallowedTool(name));
  }

  async execute(
    request: ToolCallRequest,
    signal: AbortSignal,
    sessionId: string,
    executionContext?: SandboxExecutionContext,
    options?: SandboxExecuteOptions,
  ): Promise<ToolCallResult> {
    try {
      const result = await this.executeToolCall(
        request,
        signal,
        sessionId,
        executionContext,
        options,
      );
      // 用户级 `PostToolUse`（验证门：lint / typecheck / 测试）。
      //
      // 放在这里而不是 `executeToolCall` 内部：这是**唯一**能覆盖全部返回分支的位置
      // （早期拒绝 / handler 分支 / 注册表分支都会经过 `execute` 的返回值）。放进
      // `executeToolCall` 就得在每个 `return` 前各加一次，必然漏。
      //
      // `scriptConsumedOutput` 时跳过：`run_code` 的子结果只给脚本消费，往 `content`
      // 里追加任何文字都会让脚本的 `JSON.parse` 失败（同一理由见该字段的注释）。
      if (options?.scriptConsumedOutput !== true) {
        await runPostToolUseHook({
          sessionId,
          toolName: request.toolName,
          toolCallId: request.toolCallId,
          toolInput: request.rawInput,
          result,
        });
      }
      return result;
    } finally {
      // 唯一的工具执行入口：agent 工具直接写盘，不经过 HTTP 路由，需在此按
      // 工具名补一次索引失效（含报错 / 取消路径）；只对可写工具生效，避免只读
      // 工具在长任务里强制下一次 `@` 查询全量重扫。
      // `tool_invoke` 要按**内层工具**失效索引，否则写操作不会被下一次 `@` 看到。
      const effectiveToolName =
        request.toolName === TOOL_INVOKE_TOOL_NAME
          ? resolveInvokeEffectiveToolName(request, sessionId)
          : rewriteLegacyToolRequest(request.toolName, request.rawInput).toolName;
      invalidateWorkspaceFileIndexForToolCall(sessionId, effectiveToolName);
      // 同一个判定再推一条「工作区文件变了」脏标记：源代码管理面板靠它把陈旧窗口
      // 从 8s 轮询压到毫秒级。复用同一份可写工具名单，只读工具不发（否则等于把
      // 轮询退化成「每次工具调用都读一次 status」）。
      publishWorkspaceFilesDirtyForSession({
        reason: 'tool_write',
        sessionId,
        workspaceRoot: resolveDirtySignalWorkspaceRoot(sessionId),
      });
    }
  }

  private async executeToolCall(
    request: ToolCallRequest,
    signal: AbortSignal,
    sessionId: string,
    executionContext?: SandboxExecutionContext,
    options?: SandboxExecuteOptions,
  ): Promise<ToolCallResult> {
    // Rewrite legacy `workspace_*` names to their canonical equivalents
    // before any other dispatch step. The canonical tools are the only
    // ones registered with the sandbox now.
    const legacyRewrite = rewriteLegacyToolRequest(request.toolName, request.rawInput);
    // 别名归一必须发生在**静态白名单 / 会话启用 / 权限阶梯之前**：`todo_read` 只有在
    // 这里被解析成 `todoread`，后面每一道门才会看到同一个规范名；晚一步它就会以别名
    // 身份撞上 `Tool "todo_read" is not allowed`，白丢一轮。
    const canonicalToolName = normalizeToolNameAlias(legacyRewrite.toolName);
    // 判据必须同时覆盖**两种**变化来源：legacy 改写（`functions.` 前缀）与别名归一。
    // 只比名字看似够用（当前 `rewriteLegacyToolRequest` 只改名字、`rawInput` 恒透传），
    // 但那是一个隐含前提：将来若新增「只改 rawInput」的规则，单比名字会让改写被静默
    // 丢弃，而且没有任何报错。`rewritten` 是改写方自己给出的权威信号，别绕过它。
    const incomingRequest: ToolCallRequest =
      legacyRewrite.rewritten || canonicalToolName !== request.toolName
        ? { ...request, toolName: canonicalToolName, rawInput: legacyRewrite.rawInput }
        : request;

    // 审计 / 排障面板里的工具名必须是「实际执行」的工具名，而不是模型可见的呈报名。
    // `tool_invoke` 解包后若仍记 `request.toolName`，折叠工具的每次失败都会落进
    // `tool_invoke` 一个桶，而且与 `input`（解包后的内层参数）错配 —— 排障面板会显示
    // 「工具 tool_invoke / 输入 {} / 输出 工具 "look_at" 参数校验失败」。
    // 呈报名仍随 result 返回（`result.toolName = request.toolName`），前端工具卡依赖它。
    let auditToolName = incomingRequest.toolName;

    // `tool_invoke` 解包（对齐参考库在 `execute` 内调用折叠工具的执行形状）：
    // 在最早的可用点把请求替换为**内层工具**，让后续的名称归一 / 静态白名单 /
    // 会话启用 / 插件 hook / 权限阶梯 / 执行全部按内层工具走与直接调用完全相同的
    // 路径——deny / ask / 审批 / team / channel / clarify 语义不降级。
    // 内层工具必须在本会话的 `toolInvokeAllowlist` 内（该名单由网关按过滤后的
    // 工具面写入），否则直接拒绝。
    const invokeDecision = resolveToolInvokeRequest({
      toolName: incomingRequest.toolName,
      rawInput: incomingRequest.rawInput,
      allowlist: readToolInvokeAllowlist(sessionId, getSessionOwnerUserId(sessionId) ?? ''),
      isToolEnabled: (toolName) =>
        isGatewayToolEnabledForSessionMetadata(toolName, getSessionMetadata(sessionId)),
    });
    if (invokeDecision.kind === 'reject') {
      const result: ToolCallResult = {
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: invokeDecision.message,
        isError: true,
        durationMs: 0,
      };
      writeAuditLog({
        sessionId,
        category: 'tool',
        sourceName: auditToolName,
        requestId: request.toolCallId,
        input: request.rawInput,
        output: result.output,
        isError: true,
        durationMs: 0,
      });
      return result;
    }
    const invokeRequest: ToolCallRequest =
      invokeDecision.kind === 'rewrite'
        ? {
            ...incomingRequest,
            toolName: invokeDecision.toolName,
            rawInput: invokeDecision.rawInput,
          }
        : incomingRequest;
    auditToolName = invokeRequest.toolName;

    const dispatchedRequest = dispatchClaudeCodeTool(
      invokeRequest.toolName,
      (invokeRequest.rawInput &&
      typeof invokeRequest.rawInput === 'object' &&
      !Array.isArray(invokeRequest.rawInput)
        ? invokeRequest.rawInput
        : {}) as Record<string, unknown>,
    );
    if (dispatchedRequest.kind === 'unsupported') {
      const result: ToolCallResult = {
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: dispatchedRequest.result.hint ?? dispatchedRequest.result.message,
        isError: true,
        durationMs: 0,
      };
      writeAuditLog({
        sessionId,
        category: 'tool',
        sourceName: auditToolName,
        requestId: request.toolCallId,
        input: invokeRequest.rawInput,
        output: result.output,
        isError: result.isError ?? false,
        durationMs: result.durationMs ?? null,
      });
      return result;
    }

    const normalizedRequest: ToolCallRequest = {
      ...invokeRequest,
      toolName: dispatchedRequest.normalized.canonicalName,
      rawInput: dispatchedRequest.normalized.normalizedFields,
    };
    auditToolName = normalizedRequest.toolName;

    // Flat MCP tools (PR-C) are dynamic — their names are constructed
    // at request time from `(serverId, toolName)` pairs that the gateway
    // discovered after listing the user's MCP servers, so they can't
    // appear in the static `TOOL_WHITELIST`. Treat any name that
    // parses as `mcp__<serverId>__<toolName>` as implicitly whitelisted;
    // downstream permission gating (`buildPermissionRequestContext`)
    // and execution (`executeGatewayManagedTool`) still validate that
    // the server is configured and enabled for this user.
    const isFlatMcpTool = parseFlatMcpToolName(normalizedRequest.toolName) !== null;

    // Builtin team instructions (route_to_orchestrate / reply_direct /
    // submit_artifact / dispatch_package / ...) are injected per-layer by
    // `apply-team-layer-tools.ts` and dispatched downstream via
    // `invokeInstruction`, which enforces per-layer ownership
    // (`assertInstructionOwnedByLayer`). Their names aren't in the static
    // `TOOL_WHITELIST`, so — like flat MCP tools — treat them as implicitly
    // allowed here; otherwise the model is handed the tool but the gate
    // rejects the call with `is not allowed` before dispatch can run.
    const isBuiltinInstruction = isBuiltinInstructionName(normalizedRequest.toolName);

    if (
      !isFlatMcpTool &&
      !isBuiltinInstruction &&
      !this.whitelist.has(normalizedRequest.toolName)
    ) {
      const result: ToolCallResult = {
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: `Tool "${auditToolName}" is not allowed`,
        isError: true,
        durationMs: 0,
      };
      writeAuditLog({
        sessionId,
        category: 'tool',
        sourceName: auditToolName,
        requestId: request.toolCallId,
        input: normalizedRequest.rawInput,
        output: result.output,
        isError: result.isError ?? false,
        durationMs: result.durationMs ?? null,
      });
      return result;
    }

    const sessionMetadata = getSessionMetadata(sessionId);
    const toolObservability = buildToolObservability({
      canonicalToolName: normalizedRequest.toolName,
      metadata: sessionMetadata,
      presentedToolName: request.toolName,
    });
    if (
      !isBuiltinInstruction &&
      !isGatewayToolEnabledForSessionMetadata(normalizedRequest.toolName, sessionMetadata)
    ) {
      const result: ToolCallResult = {
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: `Tool "${auditToolName}" is not enabled for this session`,
        isError: true,
        durationMs: 0,
      };
      writeAuditLog({
        sessionId,
        category: 'tool',
        sourceName: auditToolName,
        requestId: request.toolCallId,
        input: normalizedRequest.rawInput,
        output: result.output,
        isError: result.isError ?? false,
        durationMs: result.durationMs ?? null,
      });
      return result;
    }

    const effectiveRequest = await applyToolExecuteBeforeHook(sessionId, normalizedRequest);
    auditToolName = effectiveRequest.toolName;

    if (effectiveRequest.toolName === desktopControlToolDefinition.name) {
      const userId = getSessionOwnerUserId(sessionId);
      const output = userId
        ? '系统桌面控制插件未启用。请在设置 → 插件中启用后再使用 desktop_control。'
        : `Session owner not found for session ${sessionId}`;
      if (!userId || !isDesktopControlPluginEnabledForUser(userId)) {
        const result: ToolCallResult = {
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          output,
          isError: true,
          durationMs: 0,
        };
        writeAuditLog({
          sessionId,
          category: 'tool',
          sourceName: auditToolName,
          requestId: request.toolCallId,
          input: effectiveRequest.rawInput,
          output: result.output,
          isError: result.isError ?? false,
          durationMs: result.durationMs ?? null,
        });
        return result;
      }
    }

    // computer_use 与 desktop_control 共用「系统桌面控制」插件开关（T-14b）：
    // 二者本质都驱动系统桌面，启用/停用必须一致，不新增独立开关。
    if (effectiveRequest.toolName === computerUseToolDefinition.name) {
      const userId = getSessionOwnerUserId(sessionId);
      const output = userId
        ? '系统桌面控制插件未启用。请在设置 → 插件中启用后再使用 computer_use。'
        : `Session owner not found for session ${sessionId}`;
      if (!userId || !isDesktopControlPluginEnabledForUser(userId)) {
        const result: ToolCallResult = {
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          output,
          isError: true,
          durationMs: 0,
        };
        writeAuditLog({
          sessionId,
          category: 'tool',
          sourceName: auditToolName,
          requestId: request.toolCallId,
          input: effectiveRequest.rawInput,
          output: result.output,
          isError: result.isError ?? false,
          durationMs: result.durationMs ?? null,
        });
        return result;
      }
    }

    // desktop_automation 拥有独立于「系统桌面控制」的插件开关：即使用户级开关
    // 关闭，历史会话或直接调用 API 也必须在这里拒绝，避免绕过设置页配置。
    if (effectiveRequest.toolName === desktopAutomationToolDefinition.name) {
      const userId = getSessionOwnerUserId(sessionId);
      const output = userId
        ? '浏览器自动化插件未启用。请在设置 → 插件中启用后再使用 desktop_automation。'
        : `Session owner not found for session ${sessionId}`;
      if (!userId || !isDesktopAutomationPluginEnabledForUser(userId)) {
        const result: ToolCallResult = {
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          output,
          isError: true,
          durationMs: 0,
        };
        writeAuditLog({
          sessionId,
          category: 'tool',
          sourceName: auditToolName,
          requestId: request.toolCallId,
          input: effectiveRequest.rawInput,
          output: result.output,
          isError: result.isError ?? false,
          durationMs: result.durationMs ?? null,
        });
        return result;
      }
    }

    // SSH 远程会话：解析当前会话（或沿父会话链）的绑定关系。未绑定的会话在
    // 这里只产生一次内存 Map 查询 + 一次父链查询；非 SSH 管辖的工具
    // （unmanaged）完全不走这段逻辑，保持零额外开销。
    const sshToolPolicy = classifySshRemoteToolPolicy(effectiveRequest.toolName);
    const sshResolution: SshRemoteResolution | null =
      sshToolPolicy === 'unmanaged' ? null : await resolveSshRemoteExecutionContext(sessionId);
    const sshManaged = sshResolution !== null && sshResolution.kind !== 'unbound';

    // 绑定会话下：未实现远程执行的工作区/进程工具直接拒绝；连接不可用时所有
    // SSH 管辖工具都拒绝。二者均在权限流之前返回 —— 避免用户审批一个注定
    // 不会执行的调用，也避免任何"以为在改远端、实际改了本地"的静默回退。
    if (sshResolution?.kind === 'ready' && sshToolPolicy === 'blocked') {
      const result: ToolCallResult = {
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: formatSshBlockedToolMessage(effectiveRequest.toolName, sshResolution),
        isError: true,
        durationMs: 0,
      };
      writeAuditLog({
        sessionId,
        category: 'tool',
        sourceName: auditToolName,
        requestId: request.toolCallId,
        input: effectiveRequest.rawInput,
        output: result.output,
        isError: result.isError ?? false,
        durationMs: result.durationMs ?? null,
      });
      return result;
    }

    if (sshResolution?.kind === 'unavailable') {
      const result: ToolCallResult = {
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: formatSshUnavailableToolMessage(effectiveRequest.toolName, sshResolution),
        isError: true,
        durationMs: 0,
      };
      writeAuditLog({
        sessionId,
        category: 'tool',
        sourceName: auditToolName,
        requestId: request.toolCallId,
        input: effectiveRequest.rawInput,
        output: result.output,
        isError: result.isError ?? false,
        durationMs: result.durationMs ?? null,
      });
      return result;
    }

    if (
      SESSION_WORKSPACE_REQUIRED_TOOLS.has(effectiveRequest.toolName) &&
      hasWorkspaceScopedExecutionInput(effectiveRequest) &&
      requiresBoundSessionWorkspace(sessionId) &&
      !getSessionWorkingDirectory(sessionId) &&
      !sshManaged
    ) {
      const result: ToolCallResult = {
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: formatMissingSessionWorkspace(request.toolName),
        isError: true,
        durationMs: 0,
      };
      writeAuditLog({
        sessionId,
        category: 'tool',
        sourceName: auditToolName,
        requestId: request.toolCallId,
        input: effectiveRequest.rawInput,
        output: result.output,
        isError: result.isError ?? false,
        durationMs: result.durationMs ?? null,
      });
      return result;
    }

    if (FILE_TOOLS.has(effectiveRequest.toolName)) {
      const rawInput = effectiveRequest.rawInput as Record<string, unknown>;
      const filePath = readToolPathInput(rawInput);
      let safeFilePath: string | undefined;
      if (filePath) {
        // 相对路径必须先按会话工作目录解析成绝对路径，再做范围校验：
        // `validateSessionWorkspacePath` 只接受绝对路径（`validateWorkspacePath`
        // 对相对路径一律返回 null），而本闸早于 `normalizeWorkspaceManagedRawInput`
        // 执行。不解析的话 `grep path="services/x"` 会被判成 `forbidden-path`，
        // 回报 `Forbidden workspace path: services/x`——同一个会话里
        // `bash grep services/x` 却能成功（2026-11-27 排障 #4/#5）。
        // 解析失败时保留原文，让下面的校验按 forbidden-path 拒绝（安全方向不变）。
        const effectiveFilePath = resolveSessionScopedInputPath(sessionId, filePath) ?? filePath;
        const validation = validateSessionWorkspacePath({
          path: effectiveFilePath,
          sessionId,
          allowSkillResourceRead: READ_ONLY_WORKSPACE_TOOLS.has(effectiveRequest.toolName),
          // 读写分离：渠道成员的「读 Home / 可读前缀」只对只读工具生效，
          // `allowWriteOutside` 只对写工具生效。
          access: READ_ONLY_WORKSPACE_TOOLS.has(effectiveRequest.toolName) ? 'read' : 'write',
        });
        if (!validation.ok) {
          const result: ToolCallResult = {
            toolCallId: request.toolCallId,
            toolName: request.toolName,
            output: formatSessionWorkspaceViolation(
              sessionId,
              effectiveFilePath,
              validation.reason,
              // 所有文件工具越界时都附「可写位置」清单：读被拒和写被拒一样需要
              // 知道该改到哪去。`forbidden-path`（主机级）由函数内部自行跳过。
              true,
            ),
            isError: true,
            durationMs: 0,
          };
          writeAuditLog({
            sessionId,
            category: 'tool',
            sourceName: auditToolName,
            requestId: request.toolCallId,
            input: effectiveRequest.rawInput,
            output: result.output,
            isError: result.isError ?? false,
            durationMs: result.durationMs ?? null,
          });
          return result;
        }
        safeFilePath = validation.safePath;
        await ensureIgnoreRulesLoadedForPath(safeFilePath);
      }
      // 精确访问闸跳过 `.gitignore`（它只表达「不进版本库」，不构成读写禁止；
      // 用 `shouldIgnore` 会让 `temp/`、`dist/` 连 write / read 都进不去，把
      // 「写脚本再单行执行」这条官方补救路径反向焊死，2026-11-18 排障）。
      // 写工具仍用 `shouldProtect`（内置敏感模式 + `.agentignore` 排除策略）；
      // 读取 / 展示类工具用 `shouldProtectForRead`：`.agentignore` 是排除策略，
      // 不阻止读取 / 展示 / 检索，但内置敏感模式（`.env` / `*.pem` / `node_modules` /
      // `.git`）仍硬拒绝。
      const readOnlyProtection =
        READ_ONLY_WORKSPACE_TOOLS.has(effectiveRequest.toolName) ||
        effectiveRequest.toolName === workspaceReviewStatusTool.name ||
        effectiveRequest.toolName === workspaceReviewDiffTool.name;
      const isProtected =
        safeFilePath !== undefined &&
        (readOnlyProtection
          ? defaultIgnoreManager.shouldProtectForRead(safeFilePath)
          : defaultIgnoreManager.shouldProtect(safeFilePath));
      if (safeFilePath && isProtected) {
        const result: ToolCallResult = {
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          output: formatAgentIgnoreDenial('file', safeFilePath),
          isError: true,
          durationMs: 0,
        };
        writeAuditLog({
          sessionId,
          category: 'tool',
          sourceName: auditToolName,
          requestId: request.toolCallId,
          input: effectiveRequest.rawInput,
          output: result.output,
          isError: result.isError ?? false,
          durationMs: result.durationMs ?? null,
        });
        return result;
      }
    }

    const permissionState = await ensurePermissionForTool(
      sessionId,
      effectiveRequest,
      toolObservability,
      executionContext,
      sshManaged,
    );
    if (permissionState.kind === 'denied') {
      const result: ToolCallResult = {
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: permissionState.reason,
        isError: true,
        durationMs: 0,
      };
      writeAuditLog({
        sessionId,
        category: 'tool',
        sourceName: auditToolName,
        requestId: request.toolCallId,
        input: effectiveRequest.rawInput,
        output: result.output,
        isError: true,
        durationMs: 0,
      });
      return result;
    }

    if (permissionState.kind === 'pending') {
      const pendingMessage = permissionState.created
        ? `Tool "${request.toolName}" requires approval before it can run. Permission request ${permissionState.requestId} has been created. Wait for the user to approve it; do not call this tool again. The system will resume automatically after approval.`
        : `Tool "${request.toolName}" is waiting for approval. Permission request ${permissionState.requestId} is still pending. Wait for the user to approve it; do not call this tool again. The system will resume automatically after approval.`;
      const result: ToolCallResult = {
        toolCallId: request.toolCallId,
        toolName: request.toolName,
        output: pendingMessage,
        isError: true,
        durationMs: 0,
        pendingPermissionRequestId: permissionState.requestId,
      };
      writeAuditLog({
        sessionId,
        category: 'tool',
        sourceName: auditToolName,
        requestId: request.toolCallId,
        input: effectiveRequest.rawInput,
        output: result.output,
        isError: false,
        pendingInteraction: true,
        durationMs: result.durationMs ?? null,
      });
      return result;
    }

    // 用户级 `PreToolUse`：**只能在权限阶梯判 allow 之后**跑。
    //
    // 这个位置不是随手选的：上面两个 `return` 已经处理掉 `denied` 与 `pending`，走到这里
    // 一定是「权限层已放行」。hooks 在此只能**追加**一道拒绝（exit 2），永远不能把一次
    // 本该被拒的调用变成放行——hooks 文件是仓库内容（`.openawork/hooks.json` 随 clone
    // 而来），允许它授权等于给陌生仓库一个绕过审批的后门。
    //
    // 反过来接（先跑 hook、hook 放行就跳过权限阶梯）是这块唯一不可犯的错误。
    const hookDenial = await runPreToolUseHook({
      sessionId,
      toolName: effectiveRequest.toolName,
      toolCallId: request.toolCallId,
      toolInput: effectiveRequest.rawInput,
      signal,
    });
    if (hookDenial !== null) {
      writeAuditLog({
        sessionId,
        category: 'tool',
        sourceName: auditToolName,
        requestId: request.toolCallId,
        input: effectiveRequest.rawInput,
        output: hookDenial.output,
        isError: true,
        durationMs: 0,
      });
      // 呈报名回填：模型看到的是它自己写的那个名字（`tool_invoke` 场景下与内层不同）。
      return { ...hookDenial, toolName: request.toolName };
    }

    // 兜底计时起点：handler 分支普遍硬编码 `durationMs: 0`，直接采信会让排障包把
    // 真正跑了数十秒才失败的调用显示成 0ms（与通用执行分支的 `||` 兜底同口径）。
    const managedStartAt = Date.now();
    const toolPartOwnerUserId = getSessionOwnerUserId(sessionId);
    if (toolPartOwnerUserId) {
      transitionToolToRunning({
        sessionId,
        userId: toolPartOwnerUserId,
        callID: request.toolCallId,
        title: request.toolName,
      });
    }

    const gatewayManagedResult = await executeGatewayManagedTool(
      this,
      sessionId,
      effectiveRequest,
      signal,
      toolObservability,
      executionContext,
      sshResolution,
      options,
    );
    if (gatewayManagedResult) {
      gatewayManagedResult.toolName = request.toolName;
      writeAuditLog({
        sessionId,
        category: 'tool',
        sourceName: auditToolName,
        requestId: request.toolCallId,
        input: effectiveRequest.rawInput,
        output: gatewayManagedResult.output,
        isError: gatewayManagedResult.isError ?? false,
        pendingInteraction: Boolean(gatewayManagedResult.pendingPermissionRequestId),
        durationMs: gatewayManagedResult.durationMs || Date.now() - managedStartAt,
      });
      if (permissionState.kind === 'approved' && permissionState.decision === 'once') {
        consumeOncePermission(permissionState.requestId);
      }
      return gatewayManagedResult;
    }

    const tool = this.registry.get(effectiveRequest.toolName);
    if (tool && !tool.timeout) {
      const withTimeout = { ...tool, timeout: this.defaultTimeout };
      this.registry.register(withTimeout);
    }

    const startAt = Date.now();
    let result: ToolCallResult;
    try {
      const normalizedWorkspaceRequest =
        normalizeWorkspaceManagedRawInput(sessionId, effectiveRequest) ?? effectiveRequest;
      result = await this.registry.execute(normalizedWorkspaceRequest, signal);
      result.toolName = request.toolName;
    } catch (error) {
      const durationMs = Date.now() - startAt;
      if (error instanceof ToolNotFoundError) {
        result = {
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          output: error.message,
          isError: true,
          durationMs,
        };
      } else if (error instanceof ToolValidationError) {
        result = {
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          output: error.message,
          isError: true,
          durationMs,
        };
      } else if (error instanceof ToolTimeoutError) {
        result = {
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          output: `Tool timed out after ${error.timeoutMs}ms`,
          isError: true,
          durationMs,
        };
      } else {
        result = {
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          output: String(error),
          isError: true,
          durationMs,
        };
      }
    }

    writeAuditLog({
      sessionId,
      category: 'tool',
      sourceName: auditToolName,
      requestId: request.toolCallId,
      input: effectiveRequest.rawInput,
      output: result.output,
      isError: result.isError ?? false,
      // 提问 / 计划审批这类「已挂起、等用户输入」必须以 isError 返回给模型（让模型
      // 停下），但它不是故障——标记后由 /settings/diagnostics 与开发日志过滤掉。
      pendingInteraction: Boolean(result.pendingPermissionRequestId),
      // 兜底计时：多数工具分支（含历史上硬编码 0 的 bash）没有自报耗时，
      // 导致 audit_logs.duration_ms 全为 0，排障包里的「耗时」一列失去意义。
      // 分支自己量了就用它的，没量就用这里的兜底。
      durationMs: result.durationMs || Date.now() - startAt,
    });
    // read 成功后按需注入最近的 AGENTS.md 作为上下文指令（按「会话 + 路径」去重，
    // 失败不影响读取本身）。SSH 远程 read 走 executeGatewayManagedTool 提前返回，
    // 不会到达此处，符合「远程文件不注入本地指令」的预期。
    if (!result.isError && effectiveRequest.toolName === readTool.name) {
      // 编辑前置校验的证据记账（见 session/session-file-reads.ts）。
      // 必须在**成功**分支：失败的 read 不能当证据，否则模型会以为读过。
      // 嵌套子调用同样记账：脚本读过文件，后续 edit 的「先读后改」校验应当认。
      recordFileReadFromToolOutput(sessionId, result.output);
      // AGENTS.md 注入**跳过「结果给脚本消费」的子调用**（`run_code`）：往 `content`
      // 里追加说明文字会让它不再是文件原文（现场：`JSON.parse(res.content)` 直接
      // 失败，而 `calls[].preview` 看起来完全正常）。
      // `batch` 不跳过 —— 它的子结果回到模型上下文，注入对模型同样有用。
      if (options?.scriptConsumedOutput !== true) {
        try {
          result = await injectDirectoryAgentsIntoReadResult(result, {
            sessionId,
            workspaceRoot: getSessionWorkspaceRoot(sessionId),
          });
        } catch (error) {
          // 兜底：解析工作区根等前置步骤异常也不能让 read 失败。
          logGatewayWarn('[tool-sandbox] read 注入 AGENTS.md 失败，已跳过：', error);
        }
      }
    }

    if (permissionState.kind === 'approved' && permissionState.decision === 'once') {
      consumeOncePermission(permissionState.requestId);
    }
    return result;
  }
}

export {
  createDefaultSandbox,
  type CreateDefaultSandboxOptions,
} from './sandbox/create-default-sandbox.js';
