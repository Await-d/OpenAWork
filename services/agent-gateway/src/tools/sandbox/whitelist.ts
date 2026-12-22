/**
 * 工具白名单与输入归一域(261009-tool-sandbox 拆分 P1 / T-04)。
 *
 * 由 `tool-sandbox.ts` 原样搬出,行为不变:工具参数校验输出格式化、
 * workspace_* legacy 输入归一、文件 / 只读 / 安全兄弟白名单、
 * 会话工作区必备工具、默认权限规则与 `TOOL_WHITELIST` / `DEFAULT_TOOL_TIMEOUT_MS`。
 *
 * 依赖方向:`tool-sandbox.ts` → 本模块(单向)。
 */

import type { ToolCallRequest } from '@openAwork/agent-core';
import { lspDiagnosticsTool, lspTouchTool, PERMISSION_CATEGORIES } from '@openAwork/agent-core';
import { agentManageToolDefinition } from '../../agent/agent-admin-tools.js';
import { scheduleManageToolDefinition } from '../../cron/schedule-admin-tools.js';
import { mcpManageServersToolDefinition } from '../../mcp/mcp-admin-tools.js';
import type {} from '../../mcp/mcp-server-authorization.js';
import { memoryManageToolDefinition } from '../../memory/memory-admin-tools.js';
import { type PermissionRule } from '../../permission/permission-rules.js';
import { isGatewayToolEnabledForSessionMetadata } from '../../session/session-tool-visibility.js';
import { pluginManageToolDefinition } from '../../plugin/plugin-admin-tools.js';
import {
  sessionInfoToolDefinition,
  sessionListToolDefinition,
  sessionReadToolDefinition,
  sessionSearchToolDefinition,
} from '../../session/session-manager-tools.js';
import { skillManageToolDefinition } from '../../skill/skill-admin-tools.js';
import { skillMcpToolDefinition } from '../../skill/skill-mcp-tools.js';
import { TASK_TOOL_LEGACY_NAME, TASK_TOOL_NAME } from '../../task/task-tools.js';
import { teamWorkspaceManageToolDefinition } from '../../team/team-workspace-admin-tools.js';
import {
  assertSessionWorkingDirectory,
  assertSessionWorkspacePath,
  getSessionWorkspaceResolution,
} from '../../workspace/workspace-safety.js';
import { astGrepReplaceToolDefinition, astGrepSearchToolDefinition } from '../ast-grep-tools.js';
import { CHANNEL_TOOL_DEFINITIONS } from '../channel-tools.js';
import { CODEGRAPH_TOOL_DEFINITIONS } from '../codegraph-tools.js';
import { convertMediaToolDefinition } from '../convert-media-tool.js';
import { desktopAutomationToolDefinition } from '../desktop-automation.js';
import { desktopControlToolDefinition } from '../desktop-control.js';
import { extractMediaInfoToolDefinition } from '../extract-media-info-tool.js';
import { extractVideoFrameToolDefinition } from '../extract-video-frame-tool.js';
import { generateAudioToolDefinition } from '../generate-audio-tool.js';
import { computerUseToolDefinition } from '../gui/computer-use-tool.js';
import { interactiveBashToolDefinition } from '../interactive-bash-tools.js';
import { lookAtToolDefinition } from '../look-at-tools.js';
import { modelSearchToolDefinition } from '../model-search-tools.js';
import { enterPlanModeToolDefinition, exitPlanModeToolDefinition } from '../plan-mode-tools.js';
import { repoCloneToolDefinition } from '../repo-clone-tools.js';
import { repoOverviewToolDefinition } from '../repo-overview-tools.js';
import {
  bashKillToolDefinition,
  bashOutputToolDefinition,
  runBashInBackgroundToolDefinition,
} from '../run-background-bash-tools.js';
import {
  sessionMoveToolDefinition,
  sessionRenameToolDefinition,
} from '../session-management-tools.js';
import { sessionCheckpointTool } from '../session-checkpoint-tools.js';
import { botAskTool, botInboxTool, botMemoryReplaceTool, botReplyTool } from '../bot-tools.js';
import { SIDE_EFFECT_FREE_TOOL_NAMES } from '../side-effect-free-tools.js';
import { subTodoReadTool, subTodoWriteTool, todoReadTool, todoWriteTool } from '../todo-tools.js';
import { websearchTool } from '../tool-aliases.js';
import {
  resolveToolInvokeRequest,
  TOOL_INVOKE_TOOL_NAME,
  TOOL_SEARCH_TOOL_NAME,
} from '../tool-folding.js';
import { readToolPathInput } from '../tool-path-aliases.js';
import { webfetchTool } from '../web-tools.js';
import {
  globTool,
  grepTool,
  listTool,
  readTool,
  WORKSPACE_TOOL_NAMES,
} from '../workspace-tools.js';

interface ToolInputValidationIssue {
  path: (string | number)[];
  message: string;
}

/**
 * 单条错误串最多渲染的独立分组数。数组元素成批校验失败时（例如 20 个非法元素
 * × 3 个必填字段）会产出 60+ 条 issue，逐条拼接能把错误串撑到数 KB —— 模型
 * 拿到的是一堵墙，反而看不出真正的问题。分组 + 上限后错误串稳定在百字节量级。
 */
const MAX_VALIDATION_ISSUE_GROUPS = 12;
/** 非连续索引列表最多列出的下标个数。 */
const MAX_LISTED_ISSUE_INDEXES = 6;

const ISSUE_INDEX_PLACEHOLDER = '{i}';

function normalizeIssuePathKey(issue: ToolInputValidationIssue): string {
  return issue.path.map((segment) => (typeof segment === 'number' ? '*' : segment)).join('.');
}

function issueGroupKey(issue: ToolInputValidationIssue): string {
  return `${normalizeIssuePathKey(issue)}\u0000${issue.message}`;
}

function numericSegments(path: (string | number)[]): number[] {
  return path.filter((segment): segment is number => typeof segment === 'number');
}

/**
 * 把同一字段上的一串索引压成 `9-28`（连续）或 `9,11,13`（离散）。
 * 连续区间是模型最需要的形态：它一眼就能看出「从第 10 项开始全错」。
 */
function formatIssueIndexList(indexes: readonly number[]): string {
  const first = indexes[0];
  if (first === undefined) return '';
  const last = indexes[indexes.length - 1] ?? first;
  if (indexes.length === 1) return String(first);

  const strictlyAscending = indexes.every((value, index) => {
    const previous = indexes[index - 1];
    return previous === undefined || value > previous;
  });
  if (strictlyAscending && last - first === indexes.length - 1) {
    return `${first}-${last}`;
  }

  const head = indexes.slice(0, MAX_LISTED_ISSUE_INDEXES).join(',');
  return indexes.length > MAX_LISTED_ISSUE_INDEXES ? `${head},…` : head;
}

function formatIssueLine(issue: ToolInputValidationIssue): string {
  if (issue.path.length === 0) return issue.message;
  return `${issue.path.join('.')}: ${issue.message}`;
}

/**
 * 聚合并渲染 zod 校验错误。
 *
 * 聚合只对「路径里恰好一个数字段」的组生效（`questions.9.header` →
 * `questions.9-28.header: Required（20 项）`）。多数字段的路径（如
 * `questions.9.options.0.label`）合并区间会丢语义，仍逐条渲染，由总量上限兜底。
 */
function formatValidationIssues(issues: ReadonlyArray<ToolInputValidationIssue>): string {
  if (issues.length === 0) return '';

  const groups = new Map<string, ToolInputValidationIssue[]>();
  for (const issue of issues) {
    const key = issueGroupKey(issue);
    const bucket = groups.get(key);
    if (bucket) bucket.push(issue);
    else groups.set(key, [issue]);
  }

  const lines: string[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    if (first === undefined) continue;

    const indexes = numericSegments(first.path);
    if (group.length === 1 || indexes.length !== 1) {
      for (const issue of group) lines.push(formatIssueLine(issue));
      continue;
    }

    const sortedIndexes = group
      .map((issue) => numericSegments(issue.path)[0])
      .filter((segment): segment is number => segment !== undefined)
      .sort((left, right) => left - right);
    const template = first.path
      .map((segment) => (typeof segment === 'number' ? ISSUE_INDEX_PLACEHOLDER : segment))
      .join('.');
    lines.push(
      `${template.replace(ISSUE_INDEX_PLACEHOLDER, formatIssueIndexList(sortedIndexes))}: ${
        first.message
      }（${group.length} 项）`,
    );
  }

  if (lines.length <= MAX_VALIDATION_ISSUE_GROUPS) return lines.join('; ');
  const kept = lines.slice(0, MAX_VALIDATION_ISSUE_GROUPS);
  return `${kept.join('; ')}；另有 ${lines.length - MAX_VALIDATION_ISSUE_GROUPS} 条校验错误`;
}

export function formatToolInputValidationOutput(
  toolName: string,
  issues: ReadonlyArray<ToolInputValidationIssue>,
): string {
  const details = formatValidationIssues(issues);
  return details.length > 0
    ? `工具 "${toolName}" 参数校验失败：${details}`
    : `工具 "${toolName}" 参数校验失败：参数不合法`;
}

export function normalizeWorkspaceManagedRawInput(
  sessionId: string,
  request: ToolCallRequest,
): ToolCallRequest | null {
  // `lsp_diagnostics` 默认只看当前会话工作区：`LSPManager` 是进程级单例，
  // `clients` 里同时躺着本进程见过的所有项目（不同仓库 + monorepo 各子包）的语言
  // 服务，不注入收窄条件时模型会拿到别的项目的错误并误判成自己的改动引入的。
  if (request.toolName === lspDiagnosticsTool.name) {
    const parsed = lspDiagnosticsTool.inputSchema.safeParse(request.rawInput);
    if (!parsed.success) {
      return null;
    }
    // 显式给出 workspaceRoot 时尊重调用方（例如故意查看另一个已挂载项目）。
    if (parsed.data.workspaceRoot !== undefined) {
      return null;
    }
    const resolution = getSessionWorkspaceResolution(sessionId);
    // SSH 远端工作区在本地文件系统上没有对应路径：注入它会把本地诊断整体过滤掉。
    if (!resolution || resolution.remote) {
      return null;
    }
    return { ...request, rawInput: { ...parsed.data, workspaceRoot: resolution.path } };
  }

  if (request.toolName === lspTouchTool.name) {
    const parsed = lspTouchTool.inputSchema.safeParse(request.rawInput);
    if (!parsed.success) {
      return null;
    }
    return {
      ...request,
      rawInput: {
        ...parsed.data,
        path: assertSessionWorkspacePath({ path: parsed.data.path, sessionId, access: 'write' }),
      },
    };
  }

  if (request.toolName === listTool.name) {
    const parsed = listTool.inputSchema.safeParse(request.rawInput);
    if (!parsed.success) {
      return null;
    }
    const path = readToolPathInput(parsed.data);
    if (!path) {
      return null;
    }
    return {
      ...request,
      rawInput: {
        ...parsed.data,
        path: assertSessionWorkspacePath({
          path,
          sessionId,
          allowSkillResourceRead: true,
          access: 'read',
        }),
      },
    };
  }

  if (request.toolName === readTool.name) {
    const parsed = readTool.inputSchema.safeParse(request.rawInput);
    if (!parsed.success) {
      return null;
    }
    const path = readToolPathInput(parsed.data);
    if (!path) {
      return null;
    }
    const normalizedPath = assertSessionWorkspacePath({
      path,
      sessionId,
      allowSkillResourceRead: true,
      access: 'read',
    });
    return {
      ...request,
      rawInput: {
        ...parsed.data,
        path: normalizedPath,
        ...(parsed.data.filePath !== undefined ? { filePath: normalizedPath } : {}),
      },
    };
  }

  if (request.toolName === globTool.name) {
    const parsed = globTool.inputSchema.safeParse(request.rawInput);
    if (!parsed.success) {
      return null;
    }
    return {
      ...request,
      rawInput: {
        ...parsed.data,
        ...(parsed.data.path
          ? {
              path: assertSessionWorkspacePath({
                path: parsed.data.path,
                sessionId,
                allowSkillResourceRead: true,
                access: 'read',
              }),
            }
          : { path: assertSessionWorkingDirectory(sessionId) }),
      },
    };
  }

  if (request.toolName === grepTool.name) {
    const parsed = grepTool.inputSchema.safeParse(request.rawInput);
    if (!parsed.success) {
      return null;
    }
    return {
      ...request,
      rawInput: {
        ...parsed.data,
        ...(parsed.data.path
          ? {
              path: assertSessionWorkspacePath({
                path: parsed.data.path,
                sessionId,
                allowSkillResourceRead: true,
                access: 'read',
              }),
            }
          : { path: assertSessionWorkingDirectory(sessionId) }),
      },
    };
  }

  return null;
}

export const FILE_TOOLS = new Set([
  'edit',
  'glob',
  'grep',
  'list',
  'lsp_rename',
  'lsp_touch',
  'multi_edit',
  'read',
  'write',
  'workspace_create_directory',
  'workspace_review_diff',
  'workspace_review_status',
  'workspace_review_revert',
]);

/**
 * Workspace tools that only read: these may reach app-owned skill resource
 * roots outside the session workspace. Every other FILE_TOOLS entry keeps the
 * strict session-workspace containment check for both reads and writes.
 */
export const READ_ONLY_WORKSPACE_TOOLS = new Set(['read', 'list', 'glob', 'grep']);

/**
 * Side-effect-free tools that may keep executing after a sibling pauses on a
 * permission request. Read-only siblings are order-independent, so running them
 * early is safe and preserves the user's batch instead of losing them to a
 * synthetic `[Tool execution was interrupted]` result.
 *
 * Everything else (write / edit / bash / task / MCP side effects …) is held back
 * until the pending approval resolves, preserving the model's `tool_use` order
 * semantics for anything that mutates state.
 *
 * 清单本体在 `../side-effect-free-tools.js` —— 与 `run_code` 的只读额度档**共用
 * 同一份判据**。历史实现两处各写一份，结果 `websearch` / `webfetch` /
 * `permission_get` 在审批并行侧被认定无副作用、在 `run_code` 侧却按有副作用计。
 * **不要**在这里重新展开成字面量清单：那正是分叉的起点。
 *
 * 顺带修正：旧清单里有一个裸 `'lsp'`，而 `TOOL_WHITELIST` 与 `normalizeToolNameAlias`
 * 都不会产出这个名字（只有 `lsp_diagnostics` / `lsp_touch` 等具体工具），它是永不命中
 * 的死条目。现在由单一来源派生，`lsp_*` 的只读成员（除 `lsp_touch` / `lsp_rename`）
 * 都已在表内，覆盖范围比原来更大也更准确。
 */
const PERMISSION_SAFE_SIBLING_TOOLS = SIDE_EFFECT_FREE_TOOL_NAMES;

export function isPermissionSafeSiblingTool(
  normalizedToolName: string,
  rawInput?: unknown,
  sessionMetadata: Record<string, unknown> = {},
): boolean {
  if (normalizedToolName === TOOL_INVOKE_TOOL_NAME) {
    const allowlist = sessionMetadata['toolInvokeAllowlist'];
    const decision = resolveToolInvokeRequest({
      toolName: normalizedToolName,
      rawInput,
      allowlist: Array.isArray(allowlist)
        ? allowlist.filter((entry): entry is string => typeof entry === 'string')
        : [],
      isToolEnabled: (toolName) =>
        isGatewayToolEnabledForSessionMetadata(toolName, sessionMetadata),
    });
    return decision.kind === 'rewrite' && PERMISSION_SAFE_SIBLING_TOOLS.has(decision.toolName);
  }
  return PERMISSION_SAFE_SIBLING_TOOLS.has(normalizedToolName);
}

export const SESSION_WORKSPACE_REQUIRED_TOOLS = new Set([
  'patch',
  'ast_grep_replace',
  'bash',
  'edit',
  'glob',
  'grep',
  'interactive_bash',
  'list',
  'lsp_rename',
  'lsp_touch',
  'multi_edit',
  'read',
  'run_bash_in_background',
  'workspace_create_directory',
  'workspace_review_diff',
  'workspace_review_status',
  'workspace_review_revert',
  'write',
]);

// Default permission rules: auto-generated from PERMISSION_CATEGORIES metadata.
// Each category declares its built-in default action (allow/ask/deny).
// Users override via .openawork.permissions.json (last-match-wins).
// Rules use category IDs (not raw tool names); resolvePermissionCategory maps
// tool names → category IDs at evaluation time.
export const DEFAULT_PERMISSION_RULES: PermissionRule[] = [
  { permission: '*', pattern: '*', action: 'allow' },
  ...PERMISSION_CATEGORIES.filter((cat) => cat.defaultAction !== 'allow').map((cat) => ({
    permission: cat.id,
    pattern: '*',
    action: cat.defaultAction,
  })),
  // 兜底类别必须显式 ask。它**不在** PERMISSION_CATEGORIES 里（刻意不进规则面板，
  // 否则用户能对它整体授权、把未来所有新工具一起放行），因此没人替它生成规则；
  // 漏了这一条，未登记工具会直接命中首条通配符 allow —— 也就是静默免审批。
  { permission: 'unclassified', pattern: '*', action: 'ask' },
];

export const TOOL_WHITELIST = new Set<string>([
  'patch',
  'bash',
  runBashInBackgroundToolDefinition.name,
  bashOutputToolDefinition.name,
  bashKillToolDefinition.name,
  'codesearch',
  websearchTool.name,
  webfetchTool.name,
  'question',
  'background_output',
  'background_cancel',
  'permission_get',
  sessionListToolDefinition.name,
  sessionReadToolDefinition.name,
  sessionSearchToolDefinition.name,
  sessionInfoToolDefinition.name,
  sessionRenameToolDefinition.name,
  sessionMoveToolDefinition.name,
  sessionCheckpointTool.name,
  botAskTool.name,
  botReplyTool.name,
  botInboxTool.name,
  botMemoryReplaceTool.name,
  modelSearchToolDefinition.name,
  astGrepSearchToolDefinition.name,
  astGrepReplaceToolDefinition.name,
  interactiveBashToolDefinition.name,
  enterPlanModeToolDefinition.name,
  exitPlanModeToolDefinition.name,
  skillMcpToolDefinition.name,
  lookAtToolDefinition.name,
  'read_tool_output',
  TOOL_SEARCH_TOOL_NAME,
  TOOL_INVOKE_TOOL_NAME,
  'edit',
  // multi_edit 与 edit/write 同属文件编辑家族，之前漏登记（靠 register() 运行时补进
  // 实例白名单才没暴露问题）；静态表补齐，visible/whitelist/category 三者对齐。
  'multi_edit',
  'batch',
  'run_code',
  'skill',
  // 子代理工具的**规范名**(`TASK_TOOL_NAME`)。模型可见名就是 `subagent`
  // (见 `tool-definitions.ts` 的 `getVisibleToolName`),而静态白名单此前只
  // 登记了历史别名 `task`,导致 `subagent` 卡在本门禁:`Tool "subagent" is
  // not allowed`。规范名与别名同属一个工具,必须同时登记。
  TASK_TOOL_NAME,
  TASK_TOOL_LEGACY_NAME,
  'lsp_diagnostics',
  'lsp_touch',
  'lsp_goto_definition',
  'lsp_goto_implementation',
  'lsp_find_references',
  'lsp_symbols',
  'lsp_prepare_rename',
  'lsp_rename',
  'lsp_hover',
  'lsp_call_hierarchy',
  'task_create',
  'task_get',
  'task_list',
  'task_update',
  subTodoReadTool.name,
  subTodoWriteTool.name,
  todoReadTool.name,
  todoWriteTool.name,
  'mcp_list_tools',
  'mcp_call',
  mcpManageServersToolDefinition.name,
  memoryManageToolDefinition.name,
  skillManageToolDefinition.name,
  pluginManageToolDefinition.name,
  scheduleManageToolDefinition.name,
  agentManageToolDefinition.name,
  teamWorkspaceManageToolDefinition.name,
  desktopAutomationToolDefinition.name,
  desktopControlToolDefinition.name,
  computerUseToolDefinition.name,
  'generate_image',
  convertMediaToolDefinition.name,
  extractMediaInfoToolDefinition.name,
  extractVideoFrameToolDefinition.name,
  generateAudioToolDefinition.name,
  repoCloneToolDefinition.name,
  repoOverviewToolDefinition.name,
  ...CHANNEL_TOOL_DEFINITIONS.map((tool) => tool.name),
  ...CODEGRAPH_TOOL_DEFINITIONS.map((tool) => tool.name),
  ...WORKSPACE_TOOL_NAMES,
]);
export const DEFAULT_TOOL_TIMEOUT_MS = 30000;
