import { describe, expect, it } from 'vitest';

import { naturalLanguageSummary } from './natural-language-summary.js';
import { MODEL_VISIBLE_TOOL_NAMES } from './gateway-tool-catalog.js';

/**
 * 折叠行标题的覆盖守卫：**网关当前注册的全部内建工具**都必须有中文文案，
 * 一个都不许落到通用回退（回退是 `已执行了 <工具名>`，会把
 * `run_bash_in_background`、`subagent` 这样的英文名直接摊给用户）。
 *
 * 清单来源是网关的唯一事实源 `services/agent-gateway/src/tools/tool-definitions.ts`
 * 的 `MODEL_VISIBLE_GATEWAY_TOOLS`（含 `CHANNEL_TOOL_DEFINITIONS` /
 * `CODEGRAPH_TOOL_DEFINITIONS` / `LSP_TOOLS` 三个展开项）。web 侧不反向依赖
 * gateway（前端不许 import 后端服务包），所以清单无法自动同步：
 *
 * **新增网关工具时，先在这里补名字、再改 `natural-language-summary.ts`。**
 * 顺序反过来就会漏 —— 这条清单本身就是「哪些工具会出现在折叠行上」的台账。
 *
 * ⚠️ 「有专用展开卡片」不等于「标题不用管」：`subagent`（Task 卡）、
 * `generate_image` / `generate_audio` / `convert_media` / `extract_video_frame`
 * （各自媒体卡）的**折叠行摘要仍由 `naturalLanguageSummary` 产出**。早期版本
 * 误以为它们走专用卡片就绕过了这里，因此漏登记，界面上照样裸着英文工具名。
 */
const COVERED_TOOL_NAMES: readonly string[] = [
  // ── 文件与检索 ──
  'list',
  'read',
  'glob',
  'grep',
  'codesearch',
  'write',
  'edit',
  'multi_edit',
  'patch',
  'workspace_review_status',
  'workspace_review_diff',
  'workspace_create_directory',
  'workspace_review_revert',
  'read_tool_output',
  // ── shell / 终端 / 桌面 ──
  // `bash_*` 是持久终端进程（`run_bash_in_background` 起的那条链路），
  // `background_*` 是子代理任务 —— 两族文案必须可区分，见实现里的长注释。
  'bash',
  'interactive_bash',
  'run_bash_in_background',
  'bash_output',
  'bash_kill',
  'background_output',
  'background_cancel',
  'desktop_automation',
  'desktop_control',
  'computer_use',
  'look_at',
  // ── 网络 ──
  'webfetch',
  'websearch',
  // ── 计划 / 提问 / 待办 / 任务 ──
  'question',
  'EnterPlanMode',
  'ExitPlanMode',
  'todowrite',
  'todoread',
  'subtodowrite',
  'subtodoread',
  'task_create',
  'task_get',
  'task_list',
  'task_update',
  'subagent',
  // ── 会话 ──
  'session_list',
  'session_read',
  'session_search',
  'session_info',
  'session_rename',
  'session_move',
  'permission_get',
  // ── 仓库 / 技能 / MCP ──
  'repo_clone',
  'repo_overview',
  'skill',
  'skill_mcp',
  'skill_manage',
  'mcp_list_tools',
  'mcp_call',
  'mcp_manage_servers',
  // ── 折叠入口 / 批量 / 运行代码 ──
  'tool_invoke',
  'tool_search',
  'batch',
  'run_code',
  // ── 媒体 ──
  'extract_media_info',
  'generate_image',
  'generate_audio',
  'convert_media',
  'extract_video_frame',
  // ── 管理类 ──
  'memory_manage',
  'plugin_manage',
  'schedule_manage',
  'agent_manage',
  'team_workspace_manage',
  'models',
  // ── Bot / 数字同事 ──
  'bot_ask',
  'bot_reply',
  'bot_inbox',
  'bot_memory_replace',
  // ── 代码图谱 / LSP ──
  'codegraph_status',
  'codegraph_index',
  'codegraph_search',
  'codegraph_node',
  'codegraph_callers',
  'codegraph_impact',
  'lsp_diagnostics',
  'lsp_touch',
  'lsp_symbols',
  'lsp_hover',
  'lsp_goto_definition',
  'lsp_goto_implementation',
  'lsp_find_references',
  'lsp_prepare_rename',
  'lsp_rename',
  'lsp_call_hierarchy',
  // ── 渠道：发送 ──
  'PluginSendMessage',
  'PluginReplyMessage',
  'PluginSendImage',
  'PluginSendFile',
  'WeixinSendImage',
  'WeixinSendFile',
  'FeishuSendImage',
  'FeishuSendFile',
  'FeishuAtMember',
  'FeishuSendUrgent',
  // ── 渠道：读取 / 群组 / 数据表 ──
  'PluginGetGroupMessages',
  'PluginGetCurrentChatMessages',
  'PluginSummarizeGroup',
  'PluginListGroups',
  'FeishuListChatMembers',
  'FeishuBitableListApps',
  'FeishuBitableListTables',
  'FeishuBitableListFields',
  'FeishuBitableGetRecords',
  'FeishuBitableCreateRecords',
  'FeishuBitableUpdateRecords',
  'FeishuBitableDeleteRecords',
  // ── 代码里支持、但网关当前不注册的别名（保留守卫，防回归）──
  'askuserquestion',
  'google_search',
  'web_search',
  'git_bash_status',
  'lsp_status',
];

/**
 * 允许出现在摘要里的拉丁词。
 *
 * 产品术语而非「工具名泄漏」：`已执行了 AST 搜索` / `调用了 MCP 工具` /
 * `已同步 LSP 文件状态` / `已运行了 Git Bash 命令` / `执行了 MCP Skill`。
 */
const ALLOWED_LATIN = new Set(['AST', 'MCP', 'LSP', 'Git', 'Bash', 'Skill']);

describe('naturalLanguageSummary — 覆盖检查', () => {
  it('本地清单与 gateway-tool-catalog 的台账一致（两份清单不得漂移）', () => {
    // 台账是可视化守卫的清单源。两份清单一旦分叉，就会出现「文案有、渲染没有」
    // 或反向的静默漏接——两个守卫各看一份，谁也发现不了。
    expect([...COVERED_TOOL_NAMES].sort()).toEqual([...MODEL_VISIBLE_TOOL_NAMES].sort());
  });

  it('清单里每个工具都有专属文案，没有落回退（回退 = 英文工具名泄漏）', () => {
    const fallen = COVERED_TOOL_NAMES.filter(
      (toolName) => naturalLanguageSummary(toolName, {}) === `已执行了 ${toolName}`,
    );

    // 失败时直接列出漏掉的工具名，比断言 true 有用得多。
    expect(fallen).toEqual([]);
  });

  it('清单里每个工具的摘要都不含英文标识符（含非回退分支的写法回归）', () => {
    // 这条覆盖「没走回退、但文案自己写了英文」那一类：例如把
    // `desktop_automation` 写成「已执行了 Desktop 操作」也能通过上面的断言。
    const leaked = COVERED_TOOL_NAMES.flatMap((toolName) => {
      const summary = naturalLanguageSummary(toolName, {});
      const words = summary.match(/[A-Za-z][A-Za-z0-9_]*/g) ?? [];
      const bad = words.filter((word) => !ALLOWED_LATIN.has(word));
      return bad.length > 0 ? [`${toolName} → ${summary}`] : [];
    });

    expect(leaked).toEqual([]);
  });

  it('MCP 扁平名同样不落回退（两条通道一致）', () => {
    const flatNames = [
      'mcp__lsp__diagnostics',
      'mcp__lsp__status',
      'mcp__codegraph__codegraph_search',
      'mcp__git_bash__which_bash',
      'mcp__git_bash__run',
      'mcp__open_websearch__fetch_web',
    ];
    const fallen = flatNames.filter(
      (toolName) => naturalLanguageSummary(toolName, {}) === `已执行了 ${toolName}`,
    );

    expect(fallen).toEqual([]);
  });

  it('run_code 的折叠行标题用中文动作而不是工具名', () => {
    // 产品口径：run_code 对外叫「运行代码」，折叠行不得裸着英文工具名。
    expect(naturalLanguageSummary('run_code', {})).toBe('已执行了代码');
  });

  it('后台终端族与子代理族文案互不串味', () => {
    // `bash_output` / `bash_kill` 操作的是持久终端，`background_output` /
    // `background_cancel` 操作的是子代理任务。名字只差一个词，极易被合并。
    expect(naturalLanguageSummary('bash_output', {})).toContain('终端');
    expect(naturalLanguageSummary('bash_kill', {})).toContain('终端');
    expect(naturalLanguageSummary('background_output', {})).not.toContain('终端');
    expect(naturalLanguageSummary('background_cancel', {})).not.toContain('终端');
  });
});
