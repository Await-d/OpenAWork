/**
 * 工具权限申请派生注册表。
 *
 * 背景：历史上所有工具的权限作用域（scope）都在 `tool-sandbox.ts` 的
 * `buildPermissionRequestContext` 巨型 switch 里集中派生，导致新增工具必须回
 * 中心文件改分支、rawInput 字段容易漂移、default 兜底退化为截断 JSON。
 *
 * 现在改为「每个工具声明自己的派生器」——本模块集中登记（注册表模式），派生器
 * 只依赖 `ToolPermissionDerivationContext`，不直接触碰 sandbox 内部状态，因此可以
 * 被单测独立驱动。
 *
 * 职责边界：本模块只负责派生 `scope / reason / riskLevel / previewAction / always`。
 * 规则求值、权限阶梯、审批落库与事件发布仍由 `tool-sandbox.ts` 的
 * `ensurePermissionForTool` 负责，本模块不参与。
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { WORKSPACE_ROOT } from '../infra/db.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { parseFlatMcpToolName } from '../mcp/mcp-tool-naming.js';
import { getConfiguredMcpServerForSession, getMcpServerFingerprint } from '../mcp/mcp-runtime.js';
import { parseMcpCallRawInput } from '../mcp/mcp-tool-input.js';
import { MCP_MANAGE_SERVERS_TOOL_NAME } from '../mcp/mcp-manage-tool-name.js';
import { MEMORY_MANAGE_TOOL_NAME } from '../memory/memory-manage-tool-name.js';
import { SKILL_MANAGE_TOOL_NAME } from '../skill/skill-manage-tool-name.js';
import { PLUGIN_MANAGE_TOOL_NAME } from '../plugin/plugin-manage-tool-name.js';
import { SCHEDULE_MANAGE_TOOL_NAME } from '../cron/schedule-manage-tool-name.js';
import { AGENT_MANAGE_TOOL_NAME } from '../agent/agent-manage-tool-name.js';
import { TEAM_WORKSPACE_MANAGE_TOOL_NAME } from '../team/team-workspace-manage-tool-name.js';
import { buildApplyPatchPermissionScope } from '../tools/apply-patch-tools.js';
import {
  buildBashApprovalPatternGroups,
  buildBashApprovalPatterns,
  tokenizeCommand,
  type BashApprovalPatternGroup,
} from '../tools/bash-arity.js';
import { readToolPathInput } from '../tools/tool-path-aliases.js';
import { resolveWorkspaceReviewFilePath } from '../tools/workspace-tools.js';
import { CODE_RUN_READ_ONLY_TOOLS } from '../tools/code-tools.js';
import { scanCodeSubCalls } from '../tools/sandbox/code-runtime/sub-call-scan.js';
import {
  formatCodeExecToolsetScope,
  normalizeCodeExecTools,
  withCodeExecToolset,
} from './permission-approval-match.js';
import { scanDestructiveCommands } from './destructive-command-scan.js';
import {
  assertSessionWorkingDirectory,
  getSessionWorkingDirectory,
  requiresBoundSessionWorkspace,
  rewriteUnboundPlaceholderPath,
  validateSessionWorkspacePath,
} from '../workspace/workspace-safety.js';
import type { PermissionRiskLevel } from './permission-contract.js';

/** 权限申请派生的产物；与旧 `tool-sandbox.ts` 内的同名结构逐字段一致。 */
export interface PermissionRequestContext {
  scope: string;
  reason: string;
  /** 派生失败必须拒绝，不能按 null 的免审批语义继续执行。 */
  denialReason?: string;
  /** 仅覆盖内置 ask；必须先评估工作区规则，再经过 permission.evaluate。 */
  approvalDefault?: 'allow';
  /** 新增专用派生器时，旧 JSON 作用域规则仍须有效（只用于规则匹配）。 */
  ruleScopeAliases?: string[];
  riskLevel: PermissionRiskLevel;
  previewAction: string;
  /**
   * 待执行内容的原文预览（目前只有 `run_code` / PTC 会填）。
   *
   * 与 `scope` 分开：scope 是权限匹配键（`run_code:<整段代码指纹>`），既不适合
   * 当展示文本也读不全；而批准一段会写文件 / 跑命令的脚本时，审批人必须能读到
   * 代码本身。不填时弹窗不渲染代码块（其它工具不适用）。
   */
  codePreview?: string;
  /** Patterns to auto-approve when user selects "always" (matches opencode ctx.ask always). */
  always: string[];
  /**
   * 逐段候选（仅 bash 类工具）。
   *
   * `always` 是扁平聚合（向后兼容旧消费方与旧匹配路径）；本字段保留「哪条模式属于
   * 哪条语句」的分组信息，供弹窗把「同子命令 / 同类指令」两档**逐段**展示，
   * 以及匹配层做逐段校验。缺省（undefined）表示该工具不区分语句（MCP 等）。
   */
  alwaysGroups?: BashApprovalPatternGroup[];
}

/** 派生器的输入。派生器不得依赖除此之外的 sandbox 状态。 */
export interface ToolPermissionDerivationContext {
  sessionId: string;
  /** 规范化后的工具名（已过 legacy / claude-code 归一）。 */
  toolName: string;
  rawInput: Record<string, unknown>;
  sshManaged: boolean;
}

/**
 * 单工具权限派生器。
 *
 * 返回 `null` 表示「本次不派生上下文」（历史上的 not-needed 语义，例如路径校验
 * 失败 / 缺少必要输入字段）——调用方会把它当作免审批处理，随后由工具自身的
 * 输入校验或执行路径给出确定性错误。不要用它来表达「拒绝」。
 */
export type ToolPermissionDeriver = (
  ctx: ToolPermissionDerivationContext,
) => PermissionRequestContext | null;

// ---------------------------------------------------------------------------
// 共享 helper（原 tool-sandbox.ts 私有函数，随派生逻辑一并下沉）
// ---------------------------------------------------------------------------

/**
 * Convert an absolute workspace path to a relative scope string.
 * Matches opencode's `path.relative(worktree, filePath)` pattern so that
 * permission rules are portable and don't depend on the host's absolute path.
 */
function toRelativeScope(absolutePath: string): string {
  if (absolutePath.startsWith(WORKSPACE_ROOT)) {
    const rel = absolutePath.slice(WORKSPACE_ROOT.length).replace(/^\//, '');
    return rel || '.';
  }
  return absolutePath;
}

/**
 * Threshold (in characters) beyond which a bash command is considered "long"
 * and should be summarised in the permission prompt instead of shown verbatim.
 */
const BASH_COMMAND_SUMMARY_THRESHOLD = 120;

/**
 * Produce a human-friendly summary of a bash command for use in the permission
 * prompt's `previewAction` field.
 *
 * The `scope` field is kept as the full original command (needed for correct
 * permission matching on the gateway side), but `previewAction` only shows a
 * summary so the permission popup stays compact.
 */
function summarizeBashCommand(command: string): string {
  const trimmed = command.trim();
  const lines = trimmed.split('\n');

  if (lines.length <= 1 && trimmed.length <= BASH_COMMAND_SUMMARY_THRESHOLD) {
    return trimmed;
  }

  const firstLine = (lines[0] ?? '').trim();
  const firstLineClipped =
    firstLine.length > BASH_COMMAND_SUMMARY_THRESHOLD
      ? `${firstLine.slice(0, BASH_COMMAND_SUMMARY_THRESHOLD)}…`
      : firstLine;

  if (lines.length > 1) {
    return `${firstLineClipped} …(共 ${lines.length} 行)`;
  }

  return `${firstLineClipped}…`;
}

function parseReadOnlyGitBashCatCommand(command: string): string | null {
  if (/[;&|<>`$()]/.test(command)) {
    return null;
  }
  const tokens = tokenizeCommand(command.trim());
  if (tokens.length === 2 && tokens[0] === 'cat') {
    return tokens[1] ?? null;
  }
  if (tokens.length === 3 && tokens[0] === 'cat' && tokens[1] === '--') {
    return tokens[2] ?? null;
  }
  return null;
}

function isAutoAllowedGitBashRead(input: {
  rawInput: Record<string, unknown>;
  sessionId: string;
}): boolean {
  const command = typeof input.rawInput.command === 'string' ? input.rawInput.command.trim() : '';
  const filePath = command ? parseReadOnlyGitBashCatCommand(command) : null;
  if (!filePath) {
    return false;
  }
  return validateSessionWorkspacePath({
    path: rewriteUnboundPlaceholderPath(input.sessionId, filePath),
    sessionId: input.sessionId,
  }).ok;
}

/**
 * 文件类工具（write / edit / multi_edit）的权限作用域构造。
 *
 * 本地路径校验失败时：若会话运行在 SSH 远程模式，则用远端路径原文作为作用域，
 * 保证远端编辑同样受可配置的 'ask' 规则管辖；否则返回 null（与既有行为一致 ——
 * 无有效路径时不要求审批）。
 */
function buildFileToolPermissionContext(input: {
  sessionId: string;
  pathValue: string | undefined;
  sshManaged: boolean;
  reason: string;
  remoteReason: string;
  previewVerb: string;
}): PermissionRequestContext | null {
  const effectivePath = input.pathValue
    ? rewriteUnboundPlaceholderPath(input.sessionId, input.pathValue)
    : null;
  const validation = effectivePath
    ? validateSessionWorkspacePath({ path: effectivePath, sessionId: input.sessionId })
    : null;
  const safePath = validation?.ok ? validation.safePath : null;

  if (!safePath) {
    const remotePath = input.pathValue?.trim();
    if (input.sshManaged && remotePath && remotePath.length > 0) {
      return {
        scope: remotePath,
        reason: input.remoteReason,
        riskLevel: 'medium',
        previewAction: `${input.previewVerb} SSH 远端 ${remotePath}`,
        always: ['*'],
      };
    }
    return null;
  }

  return {
    scope: toRelativeScope(safePath),
    reason: input.reason,
    riskLevel: 'medium',
    previewAction: `${input.previewVerb} ${safePath}`,
    always: ['*'],
  };
}

// ---------------------------------------------------------------------------
// 逐工具派生器
// ---------------------------------------------------------------------------

function flatMcpPermissionDeriver(
  ctx: ToolPermissionDerivationContext,
): PermissionRequestContext | null {
  // Flat MCP tools (PR-C): `mcp__<serverId>__<toolName>` is dynamic and
  // cannot be matched by the static table below, so we intercept it up
  // front. The permission scope mirrors the legacy `mcp_call` path
  // (`serverId:toolName:fingerprint`) so users who already granted
  // "always allow serverId:*" in the legacy UI don't see a second
  // prompt after the flattening rollout.
  const flatMcp = parseFlatMcpToolName(ctx.toolName);
  if (!flatMcp) {
    return null;
  }
  if (
    flatMcp.serverId === 'git_bash' &&
    flatMcp.toolName === 'run' &&
    isAutoAllowedGitBashRead({ rawInput: ctx.rawInput, sessionId: ctx.sessionId })
  ) {
    return null;
  }
  try {
    const server = getConfiguredMcpServerForSession(ctx.sessionId, flatMcp.serverId);
    const serverFingerprint = getMcpServerFingerprint(server);
    const previewArguments = JSON.stringify(ctx.rawInput).slice(0, 240);
    return {
      scope: `${flatMcp.serverId}:${flatMcp.toolName}:${serverFingerprint}`,
      reason: '需要调用 MCP 工具',
      riskLevel: 'high',
      previewAction: `调用 ${flatMcp.serverId}/${flatMcp.toolName} ${previewArguments}`,
      always: [`${flatMcp.serverId}:${flatMcp.toolName}:*`, `${flatMcp.serverId}:*`],
    };
  } catch (error) {
    logDeriverResolutionFailure(ctx, flatMcp.serverId, error);
    return failedMcpPermissionContext(flatMcp.serverId, flatMcp.toolName);
  }
}

const writePermissionDeriver: ToolPermissionDeriver = (ctx) =>
  buildFileToolPermissionContext({
    sessionId: ctx.sessionId,
    pathValue: readToolPathInput(ctx.rawInput),
    sshManaged: ctx.sshManaged,
    reason: '需要写入工作区文件',
    remoteReason: '需要写入 SSH 远端文件',
    previewVerb: '写入',
  });

const editPermissionDeriver: ToolPermissionDeriver = (ctx) =>
  buildFileToolPermissionContext({
    sessionId: ctx.sessionId,
    pathValue: readToolPathInput(ctx.rawInput),
    sshManaged: ctx.sshManaged,
    reason: '需要编辑工作区文件',
    remoteReason: '需要编辑 SSH 远端文件',
    previewVerb: '编辑',
  });

const multiEditPermissionDeriver: ToolPermissionDeriver = (ctx) =>
  buildFileToolPermissionContext({
    sessionId: ctx.sessionId,
    pathValue: readToolPathInput(ctx.rawInput),
    sshManaged: ctx.sshManaged,
    reason: '需要批量编辑工作区文件',
    remoteReason: '需要批量编辑 SSH 远端文件',
    previewVerb: '批量编辑',
  });

const taskCreatePermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const subject = typeof ctx.rawInput.subject === 'string' ? ctx.rawInput.subject.trim() : '';
  return {
    scope: subject ? `task:${subject}` : 'task:*',
    reason: '需要创建子任务',
    riskLevel: 'medium',
    previewAction: subject ? `创建子任务: ${subject}` : '创建子任务',
    always: ['*'],
  };
};

const taskUpdatePermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const id = typeof ctx.rawInput.id === 'string' ? ctx.rawInput.id.trim() : '';
  return {
    scope: id ? `task:${id}` : 'task:*',
    reason: '需要更新子任务',
    riskLevel: 'low',
    previewAction: id ? `更新子任务 ${id}` : '更新子任务',
    always: ['*'],
  };
};

const channelSendPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const pluginId = typeof ctx.rawInput.plugin_id === 'string' ? ctx.rawInput.plugin_id.trim() : '';
  const chatId = typeof ctx.rawInput.chat_id === 'string' ? ctx.rawInput.chat_id.trim() : '';
  return {
    scope: `channel:${pluginId || '*'}:${chatId || '*'}:send`,
    reason: '需要向消息渠道发送内容',
    riskLevel: 'high',
    previewAction: `向消息渠道发送 ${ctx.toolName}`,
    always: ['*'],
  };
};

const channelReplyPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const pluginId = typeof ctx.rawInput.plugin_id === 'string' ? ctx.rawInput.plugin_id.trim() : '';
  const messageId =
    typeof ctx.rawInput.message_id === 'string' ? ctx.rawInput.message_id.trim() : '';
  return {
    scope: `channel:${pluginId || '*'}:reply:${messageId || '*'}`,
    reason: '需要回复消息渠道中的指定消息',
    riskLevel: 'high',
    previewAction: `回复消息渠道消息 ${messageId || '*'}`,
    always: ['*'],
  };
};

const channelReadPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const pluginId = typeof ctx.rawInput.plugin_id === 'string' ? ctx.rawInput.plugin_id.trim() : '';
  const chatId = typeof ctx.rawInput.chat_id === 'string' ? ctx.rawInput.chat_id.trim() : '';
  return {
    scope: `channel:${pluginId || '*'}:${chatId || '*'}:read`,
    reason: '需要读取消息渠道会话信息',
    riskLevel: 'medium',
    previewAction: `读取消息渠道 ${ctx.toolName}`,
    always: ['*'],
  };
};

const skillPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const rawName =
    typeof ctx.rawInput.name === 'string' && ctx.rawInput.name.trim()
      ? ctx.rawInput.name
      : ctx.rawInput.skill;
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!name) return null;
  return {
    scope: name,
    approvalDefault: 'allow',
    reason: '需要加载技能内容并注入会话上下文',
    riskLevel: 'medium',
    previewAction: `加载技能 ${name}`,
    always: [name],
  };
};

const skillMcpPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const mcpName = typeof ctx.rawInput.mcp_name === 'string' ? ctx.rawInput.mcp_name.trim() : '';
  const operation =
    typeof ctx.rawInput.tool_name === 'string'
      ? ctx.rawInput.tool_name.trim()
      : typeof ctx.rawInput.resource_name === 'string'
        ? ctx.rawInput.resource_name.trim()
        : typeof ctx.rawInput.prompt_name === 'string'
          ? ctx.rawInput.prompt_name.trim()
          : '';
  if (!mcpName || !operation) return null;
  return {
    scope: `${mcpName}:${operation}`,
    reason: '需要调用技能内嵌的 MCP 能力',
    riskLevel: 'high',
    previewAction: `调用 skill MCP ${mcpName}/${operation}`,
    always: ['*'],
  };
};

/**
 * bash 类工具的公共派生：命令即作用域，always 为 arity 通配模式。
 *
 * 同时用于前台 `bash`、交互式 `interactive_bash` 与后台
 * `run_bash_in_background`（三者都执行任意 shell，权限语义必须一致）。
 */
function buildBashLikePermissionContext(input: {
  ctx: ToolPermissionDerivationContext;
  command: string;
  reason: string;
  previewPrefix: string;
}): PermissionRequestContext | null {
  const { ctx, command, reason, previewPrefix } = input;
  const sessionWorkingDirectory = getSessionWorkingDirectory(ctx.sessionId);
  if (!sessionWorkingDirectory && requiresBoundSessionWorkspace(ctx.sessionId)) return null;
  // 未绑定：回退桌面端默认目录；已绑定：只用会话路径。禁止静默落到盘符根。
  const rawWorkdir =
    typeof ctx.rawInput.workdir === 'string'
      ? ctx.rawInput.workdir
      : (sessionWorkingDirectory ?? assertSessionWorkingDirectory(ctx.sessionId));
  const workdirValue = rewriteUnboundPlaceholderPath(ctx.sessionId, rawWorkdir);
  const validation = validateSessionWorkspacePath({ path: workdirValue, sessionId: ctx.sessionId });
  const safeWorkdir = validation.ok ? validation.safePath : null;
  if (!command || !safeWorkdir) return null;
  return {
    scope: command,
    reason,
    riskLevel: 'high',
    previewAction: `${previewPrefix}: ${summarizeBashCommand(command)}`,
    always: buildBashApprovalPatterns(command),
    // 逐段候选：让弹窗能把「同子命令 / 同类指令」按语句分别展示，
    // 也为匹配层的逐段校验提供分组依据。无候选时省略（避免下发空数组）。
    ...((): { alwaysGroups?: BashApprovalPatternGroup[] } => {
      const groups = buildBashApprovalPatternGroups(command);
      return groups.length > 0 ? { alwaysGroups: groups } : {};
    })(),
  };
}

const bashPermissionDeriver: ToolPermissionDeriver = (ctx) =>
  buildBashLikePermissionContext({
    ctx,
    command: typeof ctx.rawInput.command === 'string' ? ctx.rawInput.command.trim() : '',
    reason: '需要执行工作区命令',
    previewPrefix: '执行命令',
  });

const interactiveBashPermissionDeriver: ToolPermissionDeriver = (ctx) =>
  buildBashLikePermissionContext({
    ctx,
    command: typeof ctx.rawInput.tmux_command === 'string' ? ctx.rawInput.tmux_command.trim() : '',
    reason: '需要执行 tmux 交互式命令',
    previewPrefix: '执行 tmux 命令',
  });

const runBashInBackgroundPermissionDeriver: ToolPermissionDeriver = (ctx) =>
  buildBashLikePermissionContext({
    ctx,
    command: typeof ctx.rawInput.command === 'string' ? ctx.rawInput.command.trim() : '',
    reason: '需要在后台执行工作区命令',
    previewPrefix: '后台执行命令',
  });

const bashOutputPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const terminalId =
    typeof ctx.rawInput.terminal_id === 'string' ? ctx.rawInput.terminal_id.trim() : '';
  return {
    scope: terminalId || 'terminal:*',
    // 执行层 dispatchBashOutput 强制校验用户和当前会话归属。
    approvalDefault: 'allow',
    reason: '需要读取后台命令输出',
    riskLevel: 'low',
    previewAction: terminalId ? `读取后台命令输出 ${terminalId}` : '读取后台命令输出',
    always: ['*'],
  };
};

const bashKillPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const terminalId =
    typeof ctx.rawInput.terminal_id === 'string' ? ctx.rawInput.terminal_id.trim() : '';
  return {
    scope: terminalId || 'terminal:*',
    // 执行层 dispatchBashKill 在 killTerminal 前强制校验会话归属。
    approvalDefault: 'allow',
    reason: '需要终止后台命令',
    riskLevel: 'medium',
    previewAction: terminalId ? `终止后台命令 ${terminalId}` : '终止后台命令',
    always: ['*'],
  };
};

const astGrepReplacePermissionDeriver: ToolPermissionDeriver = (ctx) => {
  if (!getSessionWorkingDirectory(ctx.sessionId) && requiresBoundSessionWorkspace(ctx.sessionId)) {
    return null;
  }
  const pattern = typeof ctx.rawInput.pattern === 'string' ? ctx.rawInput.pattern.trim() : '';
  const lang = typeof ctx.rawInput.lang === 'string' ? ctx.rawInput.lang.trim() : '';
  if (!pattern) return null;
  return {
    scope: `ast:${lang}:${pattern}`.slice(0, 200),
    ...(ctx.rawInput.dryRun === undefined || ctx.rawInput.dryRun === true
      ? { approvalDefault: 'allow' as const }
      : {}),
    reason: '需要执行 AST 级代码重写',
    riskLevel: 'high',
    previewAction: `AST 替换 ${lang} "${pattern}"`,
    always: ['*'],
  };
};

const applyPatchPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  if (!getSessionWorkingDirectory(ctx.sessionId) && requiresBoundSessionWorkspace(ctx.sessionId)) {
    return null;
  }
  const patchText = typeof ctx.rawInput.patchText === 'string' ? ctx.rawInput.patchText : '';
  if (!patchText.trim()) return null;
  return {
    scope: buildApplyPatchPermissionScope(patchText),
    reason: '需要批量修改工作区文件',
    riskLevel: 'high',
    previewAction: '应用结构化补丁到工作区文件',
    always: ['*'],
  };
};

const taskPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const description =
    typeof ctx.rawInput.description === 'string' ? ctx.rawInput.description.trim() : '';
  if (!description) return null;
  return {
    scope: `task:${description}`,
    reason: '需要创建子任务和子会话',
    riskLevel: 'high',
    previewAction: `创建子任务 ${description}`,
    always: ['*'],
  };
};

const workspaceCreateDirectoryPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const pathValue = readToolPathInput(ctx.rawInput);
  const effectivePath = pathValue ? rewriteUnboundPlaceholderPath(ctx.sessionId, pathValue) : null;
  const validation = effectivePath
    ? validateSessionWorkspacePath({ path: effectivePath, sessionId: ctx.sessionId })
    : null;
  const safePath = validation?.ok ? validation.safePath : null;
  if (!safePath) return null;
  return {
    scope: toRelativeScope(safePath),
    reason: '需要在工作区中新建目录',
    riskLevel: 'medium',
    previewAction: `创建目录 ${safePath}`,
    always: ['*'],
  };
};

const workspaceReviewRevertPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const pathValue = readToolPathInput(ctx.rawInput);
  const effectivePath = pathValue ? rewriteUnboundPlaceholderPath(ctx.sessionId, pathValue) : null;
  const validation = effectivePath
    ? validateSessionWorkspacePath({ path: effectivePath, sessionId: ctx.sessionId })
    : null;
  const safeWorkspacePath = validation?.ok ? validation.safePath : null;
  const filePath = typeof ctx.rawInput.filePath === 'string' ? ctx.rawInput.filePath : null;
  if (!safeWorkspacePath || !filePath) return null;
  const relativeFilePath = resolveWorkspaceReviewFilePath(safeWorkspacePath, filePath);
  const absoluteFilePath = join(safeWorkspacePath, relativeFilePath);
  return {
    scope: toRelativeScope(absoluteFilePath),
    reason: '需要回滚工作区文件改动',
    riskLevel: 'high',
    previewAction: `回滚 ${absoluteFilePath}`,
    always: ['*'],
  };
};

const lspRenamePermissionDeriver: ToolPermissionDeriver = (ctx) => {
  if (!getSessionWorkingDirectory(ctx.sessionId) && requiresBoundSessionWorkspace(ctx.sessionId)) {
    return null;
  }
  const pathValue = readToolPathInput(ctx.rawInput);
  const effectivePath = pathValue ? rewriteUnboundPlaceholderPath(ctx.sessionId, pathValue) : null;
  const validation = effectivePath
    ? validateSessionWorkspacePath({ path: effectivePath, sessionId: ctx.sessionId })
    : null;
  const safePath = validation?.ok ? validation.safePath : null;
  const newName = typeof ctx.rawInput.newName === 'string' ? ctx.rawInput.newName.trim() : '';
  if (!safePath || !newName) return null;
  return {
    scope: `${toRelativeScope(safePath)}:${newName}`,
    reason: '需要通过 LSP 跨文件重命名符号',
    riskLevel: 'high',
    previewAction: `LSP 重命名 ${safePath} → ${newName}`,
    always: ['*'],
  };
};

const lspTouchPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const pathValue = readToolPathInput(ctx.rawInput);
  if (!pathValue) return null;
  return {
    scope: toRelativeScope(rewriteUnboundPlaceholderPath(ctx.sessionId, pathValue)),
    ruleScopeAliases: [defaultPermissionDeriver(ctx).scope],
    approvalDefault: 'allow',
    reason: '需要通知 LSP 重新读取文件',
    riskLevel: 'low',
    previewAction: `通知 LSP ${pathValue}`,
    always: ['*'],
  };
};

const sessionRenamePermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const rawTarget = ctx.rawInput.sessionID ?? ctx.sessionId;
  if (typeof rawTarget !== 'string') return defaultPermissionDeriver(ctx);
  const target = rawTarget;
  return {
    scope: `session:${target}`,
    ruleScopeAliases: [defaultPermissionDeriver(ctx).scope],
    ...(target === ctx.sessionId ? { approvalDefault: 'allow' as const } : {}),
    reason: '需要重命名会话',
    riskLevel: 'low',
    previewAction: `重命名会话 ${target}`,
    always: ['*'],
  };
};

/**
 * 会话 checkpoint：只写当前会话的 metadata。
 *
 * 与 `session_rename` 同档：它不产生外部副作用，也不接受模型传 session id，
 * 但**会写**会话状态，因此在 `tool-category-map.ts` 里映射到 `session` 类别
 * （默认 ask），**不能**给 `approvalDefault: 'allow'`。
 *
 * 为什么删掉了原来的 allow：权限阶梯里 `approvalDefault === 'allow'` 位于
 * 类别规则**之后**直接放行，会让 `session` 类别的默认 ask（以及用户的
 * `session` 级 deny / ask 规则）形同虚设。这里仍保留派生器本身，是为了让
 * 审批面板 / 审计拿到 `session:<id>:checkpoint` 这个精确 scope 与可读文案，
 * 而不是走 default 的 medium + 通用文案。
 */
const sessionCheckpointPermissionDeriver: ToolPermissionDeriver = (ctx) => ({
  scope: `session:${ctx.sessionId}:checkpoint`,
  reason: '更新当前会话的进度检查点',
  riskLevel: 'low',
  previewAction: '更新会话检查点',
  always: ['*'],
});

/**
 * Bot 间对话工具（bot_ask / bot_reply / bot_inbox）：
 * 会写 bot_requests 并可能唤醒其他 Bot 运行，按写工具默认 ask；
 * 不设置 `approvalDefault: 'allow'`，避免绕过 `session` 类别的 deny / ask 规则。
 */
const botAskPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const target = typeof ctx.rawInput['toBot'] === 'string' ? ctx.rawInput['toBot'] : 'unknown';
  return {
    scope: `bot_request:ask:${target}`,
    reason: '向其他 Bot 发送请求',
    riskLevel: 'medium',
    previewAction: `向 Bot ${target} 发送请求`,
    always: ['*'],
  };
};

const botReplyPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const requestId =
    typeof ctx.rawInput['requestId'] === 'string' ? ctx.rawInput['requestId'] : 'unknown';
  return {
    scope: `bot_request:reply:${requestId}`,
    reason: '回复 Bot 请求',
    riskLevel: 'medium',
    previewAction: `回复 Bot 请求 ${requestId}`,
    always: ['*'],
  };
};

const botInboxPermissionDeriver: ToolPermissionDeriver = (ctx) => ({
  scope: `bot:${ctx.sessionId}:inbox`,
  reason: '查看 Bot 请求收件箱',
  riskLevel: 'low',
  previewAction: '查看 Bot 请求收件箱',
  always: ['*'],
});

/**
 * Bot 记忆写回工具（bot_memory_replace）：会覆写 Bot 的 MEMORY.md（自动留存历史版本），
 * 按写工具默认 ask。
 */
const botMemoryReplacePermissionDeriver: ToolPermissionDeriver = (ctx) => ({
  scope: `bot:${ctx.sessionId}:memory`,
  reason: '替换 Bot 长期记忆',
  riskLevel: 'medium',
  previewAction: '替换 Bot 长期记忆（MEMORY.md）',
  always: ['*'],
});

const mcpCallPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const parsed = parseMcpCallRawInput(ctx.rawInput);
  if (!parsed.ok) {
    return null;
  }
  try {
    const server = getConfiguredMcpServerForSession(ctx.sessionId, parsed.serverId);
    const serverFingerprint = getMcpServerFingerprint(server);
    const previewArguments = JSON.stringify(parsed.arguments).slice(0, 240);
    return {
      scope: `${parsed.serverId}:${parsed.toolName}:${serverFingerprint}`,
      reason: '需要调用 MCP 工具',
      riskLevel: 'high',
      previewAction: `调用 ${parsed.serverId}/${parsed.toolName} ${previewArguments}`,
      always: [`${parsed.serverId}:${parsed.toolName}:*`, `${parsed.serverId}:*`],
    };
  } catch (error) {
    logDeriverResolutionFailure(ctx, parsed.serverId, error);
    return failedMcpPermissionContext(parsed.serverId, parsed.toolName);
  }
};

/**
 * `mcp_manage_servers` 的权限派生。
 *
 * - `list` 是只读列举（与 `mcp_list_tools` 同类），返回 `null` 免审批；
 * - 变更动作（add/update/remove/enable/disable）默认 ask，scope 精确到
 *   `action:serverId`，永久允许只覆盖同一动作类型（`action:*`），避免一次
 *   「永久允许」把添加 / 移除 / 启停全部放行。
 * - 审批预览：stdio 展示 command + args，sse 只展示 origin + pathname
 *   （剥离 query，防止模型把 API Key 写进 URL 后在审批记录里回显）。
 */
const mcpManageServersPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const action =
    typeof ctx.rawInput['action'] === 'string' ? ctx.rawInput['action'].trim().toLowerCase() : '';
  if (action === 'list') {
    return null;
  }
  const serverRecord =
    ctx.rawInput['server'] && typeof ctx.rawInput['server'] === 'object'
      ? (ctx.rawInput['server'] as Record<string, unknown>)
      : null;
  const explicitServerId =
    typeof ctx.rawInput['serverId'] === 'string' ? ctx.rawInput['serverId'].trim() : '';
  const draftServerId =
    serverRecord && typeof serverRecord['id'] === 'string' ? serverRecord['id'].trim() : '';
  const serverId = explicitServerId || draftServerId;
  const scope = `${action}:${serverId || 'new'}`;
  return {
    scope,
    // 会话级 add/update 只创建提案，连接仍由管理员确认路由授权。
    ...(ctx.rawInput.scope === 'session' && (action === 'add' || action === 'update')
      ? { approvalDefault: 'allow' as const }
      : {}),
    reason: '需要修改 MCP 服务器配置',
    riskLevel: 'high',
    previewAction: buildMcpManagePreviewAction(action, serverId, serverRecord),
    always: [`${action}:*`],
  };
};

/**
 * `memory_manage` 的权限派生。
 *
 * 261101 起该工具**已只读化 + 提议化**：add / update / delete 只创建待确认的
 * `MemoryProposal`，不再直接改数据；真正的写入门是 `POST /memories/proposals/:id/decision`
 * 的确认路由（用户显式批准）。因此这里对**所有 action 一律返回 `null`（免审批）**——
 * 在工具层再弹一次 ask 是重复且误导的（批准了也还没写入，写入仍要确认一次）。
 */
const memoryManagePermissionDeriver: ToolPermissionDeriver = (_ctx) => {
  return null;
};

/**
 * `skill_manage` 的权限派生。
 *
 * - `list` 只读免审批；
 * - `resync` 重新扫描本机系统技能目录，默认 ask（会启用新发现的技能）；
 * - 变更动作（install/uninstall/enable/disable）默认 ask，scope 精确到
 *   `action:skillId`，永久允许按动作隔离；预览展示 skillId 与来源。
 */
const skillManagePermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const action =
    typeof ctx.rawInput['action'] === 'string' ? ctx.rawInput['action'].trim().toLowerCase() : '';
  if (action === 'list') {
    return null;
  }
  if (action === 'resync') {
    return {
      scope: 'resync:system',
      reason: '需要重新扫描本机系统技能目录并同步已安装技能',
      riskLevel: 'medium',
      previewAction: '重新扫描本机系统技能目录并同步已安装技能',
      always: ['resync:*'],
    };
  }
  const skillId = typeof ctx.rawInput['skillId'] === 'string' ? ctx.rawInput['skillId'].trim() : '';
  const sourceId =
    typeof ctx.rawInput['sourceId'] === 'string' ? ctx.rawInput['sourceId'].trim() : '';
  const verb =
    action === 'install'
      ? '安装'
      : action === 'uninstall'
        ? '卸载'
        : action === 'enable'
          ? '启用'
          : action === 'disable'
            ? '停用'
            : action;
  const previewAction = `${verb}技能 ${skillId || '(未知 id)'}${
    action === 'install' && sourceId ? `（来源 ${sourceId}）` : ''
  }`;
  return {
    scope: `${action}:${skillId || 'new'}`,
    // search 只读；会话级 install 只创建提案，不修改安装集合。
    ...(action === 'search' || (ctx.rawInput.scope === 'session' && action === 'install')
      ? { approvalDefault: 'allow' as const }
      : {}),
    reason: '需要修改已安装技能',
    riskLevel: 'high',
    previewAction: previewAction.slice(0, 200),
    always: [`${action}:*`],
  };
};

/**
 * `plugin_manage` 的权限派生。
 *
 * - 只读动作（list / search / source_list）返回 null 免审批；
 * - 变更动作默认 ask，scope 精确到 `action:target`（target = repo /
 *   installId / pluginId / sourceId），永久允许按动作隔离；
 * - 审批预览：install 展示来源仓库/ref/路径并明示「插件将以网关权限执行
 *   任意代码（无沙箱）」；uninstall 展示目录与数据删除；其余展示目标。
 */
const pluginManagePermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const action =
    typeof ctx.rawInput['action'] === 'string' ? ctx.rawInput['action'].trim().toLowerCase() : '';
  if (action === 'list' || action === 'search' || action === 'source_list') {
    return null;
  }

  const readText = (field: string): string =>
    typeof ctx.rawInput[field] === 'string' ? ctx.rawInput[field].trim() : '';
  const installId = readText('installId');
  const pluginId = readText('pluginId');
  const sourceId = readText('sourceId');
  const name = readText('name');
  const repo = readText('repo');
  const ref = readText('ref');
  const path = readText('path');

  const target =
    action === 'install'
      ? repo || (sourceId && name ? `${sourceId}/${name}` : '') || 'new'
      : action === 'uninstall' || action === 'reload'
        ? installId || 'new'
        : action === 'enable' || action === 'disable'
          ? pluginId || 'new'
          : action === 'source_add'
            ? repo || 'new'
            : sourceId || 'new';

  const sourceLabel = [
    repo.length > 0 ? repo : sourceId.length > 0 ? sourceId : '(来源未知)',
    ref.length > 0 ? `@${ref}` : '',
    path.length > 0 ? ` 路径 ${path}` : '',
  ].join('');
  const previewAction =
    action === 'install'
      ? `安装插件 ${name || repo || '(未知)'}（${sourceLabel}）——插件将以网关权限执行任意代码（无沙箱）`
      : action === 'uninstall'
        ? `卸载插件 ${installId || '(未知)'}（目录与存储数据将删除）`
        : action === 'reload'
          ? `重载插件 ${installId || '(未知)'}`
          : action === 'enable'
            ? `启用插件 ${pluginId || '(未知)'}`
            : action === 'disable'
              ? `停用插件 ${pluginId || '(未知)'}`
              : action === 'source_add'
                ? `添加插件市场来源 ${repo || '(未知)'}${ref ? `@${ref}` : ''}`
                : action === 'source_remove'
                  ? `移除插件市场来源 ${sourceId || '(未知)'}`
                  : action;

  return {
    scope: `${action}:${target}`,
    reason: '需要修改插件安装或市场配置',
    riskLevel: 'high',
    previewAction: previewAction.slice(0, 200),
    always: [`${action}:*`],
  };
};

/**
 * `schedule_manage` 的权限派生。
 *
 * - `list` / `history` 只读免审批；
 * - 变更动作（add/update/remove/enable/disable）默认 ask，scope 精确到
 *   `action:jobId|new`，永久允许按动作隔离；预览展示调度表达式 / 时区 /
 *   prompt 片段（用户批准前看到要定时执行的内容）。
 */
const scheduleManagePermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const action =
    typeof ctx.rawInput['action'] === 'string' ? ctx.rawInput['action'].trim().toLowerCase() : '';
  if (action === 'list' || action === 'history') {
    return null;
  }
  const jobId = typeof ctx.rawInput['jobId'] === 'string' ? ctx.rawInput['jobId'].trim() : '';
  const jobRecord =
    ctx.rawInput['job'] && typeof ctx.rawInput['job'] === 'object'
      ? (ctx.rawInput['job'] as Record<string, unknown>)
      : null;
  const kind =
    jobRecord && typeof jobRecord['schedule_kind'] === 'string'
      ? jobRecord['schedule_kind'].trim()
      : '';
  const scheduleDetail =
    kind === 'cron' && typeof jobRecord?.['schedule_expr'] === 'string'
      ? jobRecord['schedule_expr']
      : kind === 'every' && typeof jobRecord?.['schedule_every'] === 'number'
        ? `每 ${jobRecord['schedule_every']}ms`
        : kind === 'at' && typeof jobRecord?.['schedule_at'] === 'number'
          ? `at ${new Date(jobRecord['schedule_at']).toISOString()}`
          : '';
  const tz =
    jobRecord && typeof jobRecord['schedule_tz'] === 'string'
      ? jobRecord['schedule_tz'].trim()
      : '';
  const promptSnippet =
    jobRecord && typeof jobRecord['prompt'] === 'string'
      ? jobRecord['prompt'].trim().slice(0, 80)
      : '';
  // 执行环境也必须进预览：working_folder 决定 cron 会话的可访问路径范围，
  // agent/model 决定以什么身份跑——用户批准前必须看得到（否则可被任务名掩护）。
  const readDraftText = (field: string): string =>
    jobRecord && typeof jobRecord[field] === 'string' ? jobRecord[field].trim() : '';
  const environmentSnippet = [
    readDraftText('working_folder') ? `工作区 ${readDraftText('working_folder')}` : '',
    readDraftText('session_id') ? `会话 ${readDraftText('session_id')}` : '',
    readDraftText('agent_id') ? `agent ${readDraftText('agent_id')}` : '',
    readDraftText('model') ? `模型 ${readDraftText('model')}` : '',
    readDraftText('delivery_mode') && readDraftText('delivery_mode') !== 'none'
      ? `投递 ${readDraftText('delivery_mode')}${
          readDraftText('delivery_target') ? `:${readDraftText('delivery_target')}` : ''
        }`
      : '',
  ]
    .filter((part) => part.length > 0)
    .join('，');
  const verb =
    action === 'add'
      ? '新建'
      : action === 'update'
        ? '修改'
        : action === 'remove'
          ? '删除'
          : action === 'enable'
            ? '启用'
            : action === 'disable'
              ? '停用'
              : action === 'run'
                ? '立即执行'
                : action;
  const previewAction = `${verb}定时任务 ${jobId || '(新建)'}${
    kind ? ` [${kind}${scheduleDetail ? ` ${scheduleDetail}` : ''}${tz ? ` ${tz}` : ''}]` : ''
  }${promptSnippet ? `：${promptSnippet}` : ''}${
    environmentSnippet ? `（${environmentSnippet}）` : ''
  }`;
  return {
    scope: `${action}:${jobId || 'new'}`,
    reason: '需要修改定时任务',
    riskLevel: 'high',
    previewAction: previewAction.slice(0, 240),
    always: [`${action}:*`],
  };
};

/**
 * `agent_manage` 的权限派生。
 *
 * - `list` 只读免审批；
 * - 变更动作（create/update/delete/reset）默认 ask，scope 精确到
 *   `action:agentId|new`，永久允许按动作隔离；预览展示 Agent 标识与动作。
 */
const agentManagePermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const action =
    typeof ctx.rawInput['action'] === 'string' ? ctx.rawInput['action'].trim().toLowerCase() : '';
  if (action === 'list') {
    return null;
  }
  const agentId = typeof ctx.rawInput['agentId'] === 'string' ? ctx.rawInput['agentId'].trim() : '';
  const agentRecord =
    ctx.rawInput['agent'] && typeof ctx.rawInput['agent'] === 'object'
      ? (ctx.rawInput['agent'] as Record<string, unknown>)
      : null;
  const label =
    agentRecord && typeof agentRecord['label'] === 'string' ? agentRecord['label'].trim() : '';
  const verb =
    action === 'create'
      ? '新建'
      : action === 'update'
        ? '修改'
        : action === 'delete'
          ? '删除'
          : action === 'reset'
            ? '恢复默认'
            : action;
  const previewAction = `${verb}自定义 Agent ${agentId || label || '(新建)'}`;
  return {
    scope: `${action}:${agentId || 'new'}`,
    reason: '需要修改自定义 Agent',
    riskLevel: 'high',
    previewAction: previewAction.slice(0, 200),
    always: [`${action}:*`],
  };
};

/**
 * `team_workspace_manage` 的权限派生。
 *
 * - `list` 只读免审批；
 * - 变更动作（create/update/delete）默认 ask，scope 精确到 `action:workspaceId|new`，
 *   永久允许按动作隔离；预览展示名称 / 可见性 / 成员数 / defaultWorkingRoot
 *   （工作根路径是执行环境的一部分，必须让用户在批准前看到）。
 */
const teamWorkspaceManagePermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const action =
    typeof ctx.rawInput['action'] === 'string' ? ctx.rawInput['action'].trim().toLowerCase() : '';
  if (action === 'list') {
    return null;
  }
  const workspaceId =
    typeof ctx.rawInput['workspaceId'] === 'string' ? ctx.rawInput['workspaceId'].trim() : '';
  const workspaceRecord =
    ctx.rawInput['workspace'] && typeof ctx.rawInput['workspace'] === 'object'
      ? (ctx.rawInput['workspace'] as Record<string, unknown>)
      : null;
  const name =
    workspaceRecord && typeof workspaceRecord['name'] === 'string'
      ? workspaceRecord['name'].trim()
      : '';
  const visibility =
    workspaceRecord && typeof workspaceRecord['visibility'] === 'string'
      ? workspaceRecord['visibility'].trim()
      : '';
  const workingRoot =
    workspaceRecord && typeof workspaceRecord['defaultWorkingRoot'] === 'string'
      ? workspaceRecord['defaultWorkingRoot'].trim()
      : '';
  const roster = Array.isArray(workspaceRecord?.['defaultTeamRoster'])
    ? (workspaceRecord['defaultTeamRoster'] as unknown[])
    : null;
  const verb =
    action === 'create'
      ? '新建'
      : action === 'update'
        ? '修改'
        : action === 'delete'
          ? '删除'
          : action;
  const details = [
    visibility ? `可见性 ${visibility}` : '',
    roster !== null ? `成员 ${roster.length} 个` : '',
    workingRoot ? `工作根 ${workingRoot}` : '',
  ]
    .filter((part) => part.length > 0)
    .join('，');
  const previewAction = `${verb}团队工作区 ${workspaceId || name || '(新建)'}${
    details ? `（${details}）` : ''
  }`;
  return {
    scope: `${action}:${workspaceId || 'new'}`,
    reason: '需要修改团队工作区',
    riskLevel: 'high',
    previewAction: previewAction.slice(0, 240),
    always: [`${action}:*`],
  };
};

function buildMcpManagePreviewAction(
  action: string,
  serverId: string,
  serverRecord: Record<string, unknown> | null,
): string {
  const target = serverId || '(新 server)';
  if (!serverRecord) {
    return `MCP 管理 ${action} ${target}`;
  }
  const transport =
    typeof serverRecord['transport'] === 'string' ? serverRecord['transport'].trim() : '';
  if (transport === 'stdio') {
    const command =
      typeof serverRecord['command'] === 'string' ? serverRecord['command'].trim() : '';
    const args = Array.isArray(serverRecord['args'])
      ? serverRecord['args'].filter((value): value is string => typeof value === 'string')
      : [];
    const commandLine = [command, ...args].join(' ').trim().slice(0, 160);
    return `MCP 管理 ${action} ${target} (stdio): ${commandLine}`.trim();
  }
  if (transport === 'sse') {
    const url = typeof serverRecord['url'] === 'string' ? serverRecord['url'].trim() : '';
    let safeUrl = url;
    try {
      const parsed = new URL(url);
      safeUrl = `${parsed.origin}${parsed.pathname}`;
    } catch {
      // 非法 URL 原样展示，由执行层 schema 拒绝；预览降级不记日志，避免用户输入泄露。
    }
    return `MCP 管理 ${action} ${target} (sse): ${safeUrl}`.slice(0, 200);
  }
  return `MCP 管理 ${action} ${target}`;
}

const desktopAutomationPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const action =
    typeof ctx.rawInput.action === 'string' ? ctx.rawInput.action.trim().toLowerCase() : '';
  if (!action) {
    return null;
  }
  const target =
    typeof ctx.rawInput.url === 'string'
      ? ctx.rawInput.url.trim()
      : typeof ctx.rawInput.selector === 'string'
        ? ctx.rawInput.selector.trim()
        : '';
  return {
    scope: target ? `${action}:${target}` : action,
    reason: '需要操作桌面 sidecar 的浏览器自动化能力',
    riskLevel: 'high',
    previewAction: target ? `桌面自动化 ${action}: ${target}` : `桌面自动化 ${action}`,
    always: ['*'],
  };
};

const desktopControlPermissionDeriver: ToolPermissionDeriver = (ctx) => {
  const action =
    typeof ctx.rawInput.action === 'string' ? ctx.rawInput.action.trim().toLowerCase() : '';
  if (!action) {
    return null;
  }
  const target =
    typeof ctx.rawInput.x === 'number' && typeof ctx.rawInput.y === 'number'
      ? `${ctx.rawInput.x},${ctx.rawInput.y}`
      : typeof ctx.rawInput.key === 'string'
        ? ctx.rawInput.key.trim()
        : Array.isArray(ctx.rawInput.keys)
          ? ctx.rawInput.keys.join('+')
          : '';
  return {
    scope: target ? `${action}:${target}` : action,
    reason: '需要控制本机系统桌面',
    riskLevel: 'high',
    previewAction: target ? `系统桌面控制 ${action}: ${target}` : `系统桌面控制 ${action}`,
    always: ['*'],
  };
};

/**
 * 未登记工具的兜底派生：保持历史行为，永远走 ask（而不是静默放行）。
 *
 * 注意：工具是否需要审批由 `ensurePermissionForTool` 的规则引擎决定，本兜底只
 * 提供「一旦需要审批时展示什么」。历史上未映射工具会在类别层落到 `custom`（ask），
 * 因此这里不会成为绕过审批的通道。
 */
/** 审批弹窗里最多列出几个子工具名，再多折叠成「等 N 类」。 */
const RUN_CODE_SUMMARY_NAME_LIMIT = 6;

/**
 * 弹窗里代码预览的字符上限。
 *
 * 比 `scope` 的 120 字符宽得多（足够读完一段真实的 PTC 脚本），又比
 * `CODE_RUN_MAX_CODE_CHARS` 小得多（不把弹窗撑成一份完整源文件）。超出时
 * **显式标出截断**并给出总长，而不是静默切掉——审批人必须知道自己没看到全部。
 */
const RUN_CODE_PREVIEW_MAX_CHARS = 4000;

function formatRunCodeSubCallNames(names: readonly string[]): string {
  const shown = names.slice(0, RUN_CODE_SUMMARY_NAME_LIMIT).join('、');
  return names.length > RUN_CODE_SUMMARY_NAME_LIMIT ? `${shown} 等 ${names.length} 类` : shown;
}

/**
 * `run_code` 的审批上下文：把「这段代码将调用什么」摆到审批人眼前。
 *
 * 没有这个派生器时，弹窗只说「需要执行工具 run_code」，而代码可能紧接着写文件、
 * 跑命令 —— 审批人等于在盲签。这里按副作用把子工具分成两组列出，并把风险等级
 * 抬到 high（只要出现一个非只读子工具）。
 *
 * **只改文案与风险等级，不改放行行为**：子调用仍各自走完整权限阶梯。
 */
function runCodePermissionDeriver(ctx: ToolPermissionDerivationContext): PermissionRequestContext {
  const rawCode = ctx.rawInput['code'];
  const code = typeof rawCode === 'string' ? rawCode : '';
  const scan = scanCodeSubCalls(code);

  const readOnlyNames = scan.names.filter((name) => CODE_RUN_READ_ONLY_TOOLS.has(name));
  const sideEffectNames = scan.names.filter((name) => !CODE_RUN_READ_ONLY_TOOLS.has(name));

  const reasonParts: string[] = ['需要执行代码编排（run_code），代码将自行调用其它工具'];
  if (readOnlyNames.length > 0) {
    reasonParts.push(`只读：${formatRunCodeSubCallNames(readOnlyNames)}`);
  }
  if (sideEffectNames.length > 0) {
    reasonParts.push(`有副作用：${formatRunCodeSubCallNames(sideEffectNames)}`);
  }
  // 破坏性操作必须点名：`bash` / `run_bash_in_background` / `interactive_bash` 都在
  // 委派清单里，脚本里的 `rm -rf` **不会**再单独弹窗，而原本的 reason 只说「有副作用」，
  // 要看出「要删东西」只能逐行读代码（`codePreview` 还有 4000 字符上限）。
  // 只加文案：不抬 riskLevel、不改 always、不影响委派（见 `destructive-command-scan.ts`）。
  const destructiveLabels = scanDestructiveCommands(code);
  if (destructiveLabels.length > 0) {
    reasonParts.push(`⚠ 含破坏性操作：${destructiveLabels.join('、')}`);
  }
  if (scan.hasDynamic) {
    reasonParts.push('另有运行时才能确定的调用（不会随本次批准放行，仍需单独批准）');
  }
  if (scan.names.length === 0 && !scan.hasDynamic) {
    reasonParts.push('未静态发现子调用（纯计算）');
  }

  const previewAction =
    sideEffectNames.length > 0
      ? `执行 run_code（含 ${sideEffectNames.length} 类有副作用子工具）`
      : scan.names.length === 0 && !scan.hasDynamic
        ? '执行 run_code（纯计算）'
        : '执行 run_code（只读子工具）';

  // 本次脚本用到的工具集合（去重排序）。它是 PTC「中间档」的授权粒度：
  // 批准中间档 = 后续脚本用到的工具**全部落在这组工具里**才自动放行。
  // 空集合（纯计算脚本 / 动态调用）不下发中间档候选——空集不覆盖任何脚本。
  const usedTools = normalizeCodeExecTools(scan.names);

  return {
    // PTC 专属作用域：用整段代码的 sha256 而不是源码前 120 字符。
    // 前缀截断有两个问题：① 两段开头相同的不同脚本会共享 scope（批准 A 等于
    // 批准 B）；② 源码里的 `;` / `|` / 反引号会被 `scopeCoveredByPatterns` 当成
    // shell 语句拆段，导致 `run_code:*` 授权对大多数脚本匹配失败。
    scope: withCodeExecToolset(
      `run_code:${createHash('sha256').update(code).digest('hex')}`,
      usedTools,
    ),
    reason: reasonParts.join('；'),
    riskLevel: sideEffectNames.length > 0 ? 'high' : 'medium',
    previewAction,
    // 代码原文：`previewAction` 只说「含 N 类有副作用子工具」，审批人看不到要批准的
    // 到底是什么；`scope` 是权限匹配键（指纹），两者都不能代替它。
    ...(code.length > 0
      ? {
          codePreview:
            code.length > RUN_CODE_PREVIEW_MAX_CHARS
              ? `${code.slice(0, RUN_CODE_PREVIEW_MAX_CHARS)}\n…（代码已截断，共 ${code.length} 字符）`
              : code,
        }
      : {}),
    // PTC 放宽档，两档都是 `run_code` 专属（不是任意工具的 `*`）：
    //
    //   - 中间档 `run_code:tools-a,b`：覆盖「后续脚本用到的工具全部落在这组工具里」；
    //   - 最宽档 `run_code:*`：所有 PTC 调用。
    //
    // 之前只有 `run_code:*` 一档，弹窗里「同类脚本」只能置灰。现在按本次脚本静态
    // 扫描到的工具集合下发中间档候选；纯计算 / 含动态调用的脚本扫不到工具集合，
    // 保持只提供 `run_code:*`（宁可少一档，也不能把「没扫到」当成「任意工具」）。
    always:
      usedTools.length > 0 ? [formatCodeExecToolsetScope(usedTools), 'run_code:*'] : ['run_code:*'],
  };
}

function defaultPermissionDeriver(ctx: ToolPermissionDerivationContext): PermissionRequestContext {
  const genericScope = `${ctx.toolName}:${JSON.stringify(ctx.rawInput).slice(0, 200)}`;
  return {
    scope: genericScope,
    reason: `需要执行工具 "${ctx.toolName}"`,
    riskLevel: 'medium',
    previewAction: `执行 ${ctx.toolName}`,
    always: ['*'],
  };
}

/** 渠道发送类工具（渠道 + 飞书 / 微信 + plugin 系列）。 */
const CHANNEL_SEND_TOOL_NAMES = [
  'PluginSendMessage',
  'PluginSendImage',
  'PluginSendFile',
  'WeixinSendImage',
  'WeixinSendFile',
  'FeishuSendImage',
  'FeishuSendFile',
  'FeishuAtMember',
  'FeishuSendUrgent',
  'FeishuBitableCreateRecords',
  'FeishuBitableUpdateRecords',
  'FeishuBitableDeleteRecords',
] as const;

/** 渠道读取类工具。 */
const CHANNEL_READ_TOOL_NAMES = [
  'PluginGetGroupMessages',
  'PluginListGroups',
  'PluginSummarizeGroup',
  'PluginGetCurrentChatMessages',
  'FeishuListChatMembers',
  'FeishuBitableListApps',
  'FeishuBitableListTables',
  'FeishuBitableListFields',
  'FeishuBitableGetRecords',
] as const;

const TOOL_PERMISSION_DERIVERS: Readonly<Record<string, ToolPermissionDeriver>> = {
  write: writePermissionDeriver,
  edit: editPermissionDeriver,
  multi_edit: multiEditPermissionDeriver,
  task_create: taskCreatePermissionDeriver,
  task_update: taskUpdatePermissionDeriver,
  PluginReplyMessage: channelReplyPermissionDeriver,
  ...Object.fromEntries(
    CHANNEL_SEND_TOOL_NAMES.map((name) => [name, channelSendPermissionDeriver]),
  ),
  ...Object.fromEntries(
    CHANNEL_READ_TOOL_NAMES.map((name) => [name, channelReadPermissionDeriver]),
  ),
  skill: skillPermissionDeriver,
  skill_mcp: skillMcpPermissionDeriver,
  bash: bashPermissionDeriver,
  interactive_bash: interactiveBashPermissionDeriver,
  run_bash_in_background: runBashInBackgroundPermissionDeriver,
  run_code: runCodePermissionDeriver,
  bash_output: bashOutputPermissionDeriver,
  bash_kill: bashKillPermissionDeriver,
  ast_grep_replace: astGrepReplacePermissionDeriver,
  patch: applyPatchPermissionDeriver,
  // 委派工具的两个名字同属一个工具：历史别名 `task` 与规范名 `subagent`
  // （261102 批次 B 收敛后服务端实际产出的是 `subagent`）。派生器按工具名**精确**
  // 查表，只登记别名会让规范名落到 `defaultPermissionDeriver`（scope 变成
  // `subagent:{...json}`、reason 变成通用文案），审批弹窗信息退化。两个名字必须都登记。
  task: taskPermissionDeriver,
  subagent: taskPermissionDeriver,
  workspace_create_directory: workspaceCreateDirectoryPermissionDeriver,
  workspace_review_revert: workspaceReviewRevertPermissionDeriver,
  lsp_rename: lspRenamePermissionDeriver,
  lsp_touch: lspTouchPermissionDeriver,
  session_rename: sessionRenamePermissionDeriver,
  session_checkpoint: sessionCheckpointPermissionDeriver,
  bot_ask: botAskPermissionDeriver,
  bot_reply: botReplyPermissionDeriver,
  bot_inbox: botInboxPermissionDeriver,
  bot_memory_replace: botMemoryReplacePermissionDeriver,
  mcp_call: mcpCallPermissionDeriver,
  [MCP_MANAGE_SERVERS_TOOL_NAME]: mcpManageServersPermissionDeriver,
  [MEMORY_MANAGE_TOOL_NAME]: memoryManagePermissionDeriver,
  [SKILL_MANAGE_TOOL_NAME]: skillManagePermissionDeriver,
  [PLUGIN_MANAGE_TOOL_NAME]: pluginManagePermissionDeriver,
  [SCHEDULE_MANAGE_TOOL_NAME]: scheduleManagePermissionDeriver,
  [AGENT_MANAGE_TOOL_NAME]: agentManagePermissionDeriver,
  [TEAM_WORKSPACE_MANAGE_TOOL_NAME]: teamWorkspaceManagePermissionDeriver,
  desktop_automation: desktopAutomationPermissionDeriver,
  desktop_control: desktopControlPermissionDeriver,
};

/**
 * 权限上下文派生的唯一入口。
 *
 * 顺序与历史实现保持一致：flat MCP 优先拦截（动态工具名无法查表），随后按工具名
 * 查注册表，未登记则走 default 兜底。
 */
export function buildToolPermissionRequestContext(
  ctx: ToolPermissionDerivationContext,
): PermissionRequestContext | null {
  if (parseFlatMcpToolName(ctx.toolName)) {
    return flatMcpPermissionDeriver(ctx);
  }
  const deriver = TOOL_PERMISSION_DERIVERS[ctx.toolName];
  return deriver ? deriver(ctx) : defaultPermissionDeriver(ctx);
}

/** 供测试与诊断使用：列出已登记派生器的工具名。 */
export function listToolPermissionDeriverNames(): string[] {
  return Object.keys(TOOL_PERMISSION_DERIVERS);
}

function failedMcpPermissionContext(serverId: string, toolName: string): PermissionRequestContext {
  const reason = '无法验证 MCP 配置或调用参数，已阻止调用。请检查服务器是否存在且已启用后重试。';
  return {
    scope: `${serverId}:${toolName}:unresolved`,
    reason,
    denialReason: reason,
    riskLevel: 'high',
    previewAction: 'MCP 权限验证失败',
    always: [],
  };
}

/**
 * 内部 helper：记录派生器解析失败。
 * 用于 MCP 服务器配置查询失败等可预期的错误。
 */
function logDeriverResolutionFailure(
  ctx: ToolPermissionDerivationContext,
  serverId: string,
  error: unknown,
): void {
  // 异常可能携带服务器凭据或工具参数，不输出 message/stack，也不转换未知值。
  logGatewayWarn('[tool-permission-derivers] MCP permission derivation failed', {
    sessionId: ctx.sessionId,
    serverId,
    entrypoint: ctx.toolName === 'mcp_call' ? 'legacy' : 'flat',
    errorType: error instanceof Error ? 'error' : 'non-error',
  });
}
