import { LSP_TOOLS } from '@openAwork/agent-core';
import {
  globTool,
  grepTool,
  listTool,
  readTool,
  workspaceCreateDirectoryTool,
  workspaceReviewRevertTool,
  workspaceReviewDiffTool,
  workspaceReviewStatusTool,
  writeTool,
} from './workspace-tools.js';
import { websearchTool } from './tool-aliases.js';
import { codesearchToolDefinition } from './codesearch-tools.js';
import { subTodoReadTool, subTodoWriteTool, todoReadTool, todoWriteTool } from './todo-tools.js';
import { webfetchTool } from './web-tools.js';
import { toolInvokeDefinition, toolSearchDefinition } from './tool-folding.js';
import {
  buildPluginGatewayToolDefinitions,
  getPluginToolRegistry,
} from '../plugin/tool-registry.js';
import { createEditTool } from './edit-tools.js';
import { createMultiEditTool } from './multi-edit-tool.js';
import { batchToolDefinition } from './batch-tools.js';
import { codeRunToolDefinition, isCodeRunDisabled } from './code-tools.js';
import { createSkillTool } from '../skill/skill-tools.js';
import { bashToolDefinition } from './bash-tools.js';
import { applyPatchToolDefinition } from './apply-patch-tools.js';
import { questionToolDefinition } from './question-tools.js';
import { taskToolDefinition } from '../task/task-tools.js';
import { enterPlanModeToolDefinition, exitPlanModeToolDefinition } from './plan-mode-tools.js';
import { readToolOutputToolDefinition } from './tool-output-tools.js';
import {
  backgroundCancelToolDefinition,
  backgroundOutputToolDefinition,
} from './background-task-tools.js';
import {
  bashKillToolDefinition,
  bashOutputToolDefinition,
  runBashInBackgroundToolDefinition,
} from './run-background-bash-tools.js';
import {
  sessionInfoToolDefinition,
  sessionListToolDefinition,
  sessionReadToolDefinition,
  sessionSearchToolDefinition,
} from '../session/session-manager-tools.js';
import {
  sessionMoveToolDefinition,
  sessionRenameToolDefinition,
} from './session-management-tools.js';
import { sessionCheckpointTool } from './session-checkpoint-tools.js';
import {
  ALL_BOT_TOOL_NAMES,
  botAskTool,
  botInboxTool,
  botMemoryReplaceTool,
  botReplyTool,
} from './bot-tools.js';
import { modelSearchToolDefinition } from './model-search-tools.js';
import { permissionGetToolDefinition } from '../permission/permission-get-tool.js';
import { astGrepReplaceToolDefinition, astGrepSearchToolDefinition } from './ast-grep-tools.js';
import { interactiveBashToolDefinition } from './interactive-bash-tools.js';
import { skillMcpToolDefinition } from '../skill/skill-mcp-tools.js';
import { lookAtToolDefinition } from './look-at-tools.js';
import { generateImageToolDefinition } from './image-generation-tool.js';
import { convertMediaToolDefinition } from './convert-media-tool.js';
import { extractMediaInfoToolDefinition } from './extract-media-info-tool.js';
import { extractVideoFrameToolDefinition } from './extract-video-frame-tool.js';
import { generateAudioToolDefinition } from './generate-audio-tool.js';
import { desktopAutomationToolDefinition } from './desktop-automation.js';
import { desktopControlToolDefinition } from './desktop-control.js';
import { computerUseToolDefinition } from './gui/computer-use-tool.js';
import { buildChannelToolParameters } from './channel-tool-parameters.js';
import { buildToolParameters } from './tool-parameters/index.js';
import {
  lspCallHierarchyToolDefinition,
  lspFindReferencesToolDefinition,
  lspGotoDefinitionToolDefinition,
  lspGotoImplementationToolDefinition,
  lspHoverToolDefinition,
  lspPrepareRenameToolDefinition,
  lspRenameToolDefinition,
  lspSymbolsToolDefinition,
} from './lsp-tools.js';
import { CODEGRAPH_TOOL_DEFINITIONS } from './codegraph-tools.js';
import {
  taskCreateToolDefinition,
  taskGetToolDefinition,
  taskListToolDefinition,
  taskUpdateToolDefinition,
} from '../task/task-crud-tools.js';
import { repoCloneToolDefinition } from './repo-clone-tools.js';
import { repoOverviewToolDefinition } from './repo-overview-tools.js';
import { CHANNEL_TOOL_DEFINITIONS } from './channel-tools.js';
import { mcpManageServersToolDefinition } from '../mcp/mcp-admin-tools.js';
import { memoryManageToolDefinition } from '../memory/memory-admin-tools.js';
import { skillManageToolDefinition } from '../skill/skill-admin-tools.js';
import { pluginManageToolDefinition } from '../plugin/plugin-admin-tools.js';
import { scheduleManageToolDefinition } from '../cron/schedule-admin-tools.js';
import { agentManageToolDefinition } from '../agent/agent-admin-tools.js';
import { teamWorkspaceManageToolDefinition } from '../team/team-workspace-admin-tools.js';
import type { EffectiveSkill } from '../skill/skill-selection.js';
import { getVisibleToolName } from './tool-visible-names.js';

// Claude Code 兼容呈报名：`Agent` 的 canonical 收敛为 `subagent` 后由
// `claude-code/claude-code-tool-surface-profiles.ts` 的 `Agent: 'subagent'`
// 映射承担（配合输入适配层的白名单校验），此处不再登记 `call_omo_agent: 'Agent'`
// ——该工具入口已从模型可见面移除（261102 T-22）。
/**
 * 规范名 ↔ 模型可见名的映射在 `./tool-visible-names.js`（单一来源）。
 *
 * 这里只做 re-export：既有消费方（工具面构建、白名单校验、`run_code` 的禁止清单）
 * 都从这里取，但**表本身不能在这里维护** —— `code-tools.ts` 也要用它，而
 * `tool-definitions.ts` 反过来 import 了 `codeRunToolDefinition`，两边各写一份会
 * 立刻形成循环依赖。
 *
 * 注意用 `import` + `export` 两行而不是 `export ... from`：本文件内部
 * （`setReservedNames` / `buildGatewayToolDefinitions`）也要调用它，而
 * `export ... from` **不会**在当前作用域创建绑定。
 */
export { getVisibleToolName };

type GatewayToolLike = {
  name: string;
  description: string;
};

const MCP_LIST_TOOLS_DEFINITION = {
  name: 'mcp_list_tools',
  description: '列出当前用户启用的 MCP 服务器以及每个服务器上可用的工具。',
} as const;

const MCP_CALL_DEFINITION = {
  name: 'mcp_call',
  description:
    '经过权限批准后，代当前用户调用某个已配置 MCP 服务器的工具。请先调 mcp_list_tools 查找有效的 serverId / toolName 组合。',
} as const;

export interface GatewayToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<string, unknown>;
      required: string[];
      anyOf?: { type: 'object'; required: string[] }[];
      additionalProperties: boolean;
    };
    strict: boolean;
    deferLoading?: boolean;
  };
}

const editTool = createEditTool(
  '__tool-definitions__',
  '__tool-definitions__',
  '__tool-definitions__',
);
const multiEditTool = createMultiEditTool(
  '__tool-definitions__',
  '__tool-definitions__',
  '__tool-definitions__',
);
const skillTool = createSkillTool('__tool-definitions__', '__tool-definitions__');

const MODEL_VISIBLE_GATEWAY_TOOLS = [
  websearchTool,
  codesearchToolDefinition,
  webfetchTool,
  ...LSP_TOOLS,
  lspGotoDefinitionToolDefinition,
  lspGotoImplementationToolDefinition,
  lspFindReferencesToolDefinition,
  lspSymbolsToolDefinition,
  lspPrepareRenameToolDefinition,
  lspRenameToolDefinition,
  lspHoverToolDefinition,
  lspCallHierarchyToolDefinition,
  taskCreateToolDefinition,
  taskGetToolDefinition,
  taskListToolDefinition,
  taskUpdateToolDefinition,
  listTool,
  readTool,
  globTool,
  grepTool,
  editTool,
  multiEditTool,
  skillTool,
  batchToolDefinition,
  codeRunToolDefinition,
  bashToolDefinition,
  runBashInBackgroundToolDefinition,
  bashOutputToolDefinition,
  bashKillToolDefinition,
  applyPatchToolDefinition,
  questionToolDefinition,
  enterPlanModeToolDefinition,
  exitPlanModeToolDefinition,
  readToolOutputToolDefinition,
  taskToolDefinition,
  backgroundOutputToolDefinition,
  backgroundCancelToolDefinition,
  sessionListToolDefinition,
  sessionReadToolDefinition,
  sessionSearchToolDefinition,
  sessionInfoToolDefinition,
  sessionRenameToolDefinition,
  permissionGetToolDefinition,
  sessionMoveToolDefinition,
  sessionCheckpointTool,
  botAskTool,
  botReplyTool,
  botInboxTool,
  botMemoryReplaceTool,
  modelSearchToolDefinition,
  astGrepSearchToolDefinition,
  astGrepReplaceToolDefinition,
  interactiveBashToolDefinition,
  skillMcpToolDefinition,
  lookAtToolDefinition,
  desktopAutomationToolDefinition,
  desktopControlToolDefinition,
  computerUseToolDefinition,
  workspaceReviewStatusTool,
  workspaceReviewDiffTool,
  writeTool,
  workspaceCreateDirectoryTool,
  workspaceReviewRevertTool,
  todoWriteTool,
  todoReadTool,
  subTodoWriteTool,
  subTodoReadTool,
  MCP_LIST_TOOLS_DEFINITION,
  MCP_CALL_DEFINITION,
  mcpManageServersToolDefinition,
  memoryManageToolDefinition,
  skillManageToolDefinition,
  pluginManageToolDefinition,
  scheduleManageToolDefinition,
  agentManageToolDefinition,
  teamWorkspaceManageToolDefinition,
  generateImageToolDefinition,
  convertMediaToolDefinition,
  extractMediaInfoToolDefinition,
  extractVideoFrameToolDefinition,
  generateAudioToolDefinition,
  repoCloneToolDefinition,
  repoOverviewToolDefinition,
  ...CHANNEL_TOOL_DEFINITIONS,
  ...CODEGRAPH_TOOL_DEFINITIONS,
  toolInvokeDefinition,
  toolSearchDefinition,
] as const;

/**
 * 当前进程下模型可见的内置工具。
 *
 * 存在的唯一理由是给 `run_code` 一个整体关停开关
 * （`OPENAWORK_DISABLE_RUN_CODE=1`）：关掉后它既不出现在工具定义里，也不进入
 * 默认注册表。
 *
 * **注意 `setReservedNames` 仍用完整清单**——即便禁用，名字也要保留，否则插件
 * 可以抢占 `run_code`，在开关重新打开时静默接管这个高权能力。
 */
function visibleGatewayTools(): (typeof MODEL_VISIBLE_GATEWAY_TOOLS)[number][] {
  return MODEL_VISIBLE_GATEWAY_TOOLS.filter(
    (tool) => !(tool.name === 'run_code' && isCodeRunDisabled()),
  );
}

// v2 plugin platform: built-in tool names are reserved. A plugin tool
// must not shadow them — the sandbox would route the name to the
// built-in executor and the plugin tool would silently never run.
getPluginToolRegistry().setReservedNames(
  MODEL_VISIBLE_GATEWAY_TOOLS.flatMap((tool) => [tool.name, getVisibleToolName(tool.name)]),
);

export interface BuildGatewayToolDefinitionsContext {
  /**
   * When provided, the `skill` tool's description is rendered to enumerate
   * only the skills enabled for the current (user, workspace, session). The
   * actual tool execution is gated separately in tool-sandbox.ts; passing
   * effective here only affects what the model sees in the tool list.
   */
  effectiveSkills?: EffectiveSkill[];
  /**
   * 是否向本轮模型下发 Bot 专用工具（`bot_ask` / `bot_reply` / `bot_inbox` /
   * `bot_memory_replace`）。传 `false` 时在装配阶段直接剔除；省略或 `true`
   * 保持全量（工具目录 / 测试 / 历史调用方）。会话入口按 `metadata.botId` 传入，
   * 避免普通 / 团队会话看到用不了的 Bot 工具（handler 仍会二次校验）。
   */
  includeBotTools?: boolean;
}

export function buildGatewayToolDefinitions(
  ctx: BuildGatewayToolDefinitionsContext = {},
): GatewayToolDefinition[] {
  const builtin = visibleGatewayTools()
    .filter((tool) => ctx.includeBotTools !== false || !ALL_BOT_TOOL_NAMES.has(tool.name))
    .map((tool) => {
      let description = tool.description;
      if (tool.name === 'skill' && ctx.effectiveSkills !== undefined) {
        // Re-render description by spinning a transient skillTool with the
        // effective set. Cheap (no DB hit) since createSkillTool only computes
        // string templating from the supplied array.
        description = createSkillTool('__tool-definitions__', '__tool-definitions__', {
          effective: ctx.effectiveSkills,
        }).description;
      }
      return {
        type: 'function' as const,
        function: {
          name: getVisibleToolName(tool.name),
          description,
          parameters: buildParameters({ ...tool, name: getVisibleToolName(tool.name) }),
          strict: false,
        },
      };
    });
  // v2 plugin platform: plugin-contributed tools are appended after the
  // built-ins. Name collisions are rejected at registration time, so the
  // two lists never overlap.
  return [...builtin, ...buildPluginGatewayToolDefinitions()];
}

export function forEachDefaultGatewayTool(
  register: (tool: (typeof MODEL_VISIBLE_GATEWAY_TOOLS)[number]) => void,
): void {
  for (const tool of visibleGatewayTools()) {
    register(tool);
  }
}

function buildParameters(tool: GatewayToolLike): GatewayToolDefinition['function']['parameters'] {
  const channelParameters = buildChannelToolParameters(tool.name);
  if (channelParameters) {
    return channelParameters;
  }

  return (
    buildToolParameters(tool.name) ?? {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: true,
    }
  );
}
