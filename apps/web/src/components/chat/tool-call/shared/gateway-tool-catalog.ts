/**
 * 网关内建工具的**前端台账**：清单 + 每个工具的可视化路由。
 *
 * ## 为什么需要一份手写台账
 *
 * web 侧不反向依赖 gateway（前端不许 import 后端服务包），所以 `tool-definitions.ts`
 * 的 `MODEL_VISIBLE_GATEWAY_TOOLS` 无法自动同步过来。历史上因此出过两次问题：
 *
 * 1. 新工具漏写折叠行中文文案，界面直接裸着 `已执行了 run_bash_in_background`；
 * 2. 新工具漏接渲染路径，落到通用字段表——**界面上不报错**，只是「看起来像一坨 JSON」，
 *    而这种缺陷没人会当成 bug 报，只会觉得界面有点糙。
 *
 * 台账把两件事都收在一处：`MODEL_VISIBLE_TOOL_NAMES` 供文案覆盖测试用，
 * `TOOL_VISUAL_ROUTES` 供可视化覆盖测试用。**新增网关工具时先在这里登记**，
 * 两处守卫会分别要求「有中文文案」与「有非通用渲染路径」。
 *
 * ## 路由的取值含义
 *
 * - `dedicated-card`：`ToolCallDisplay` 的路由层直接返回一张专属卡片
 *   （`run_code` / `batch` / 媒体族 / `computer_use` / 子代理）；
 * - `desktop-card`：`DesktopToolCard`（动作 + 目标 + 截图）；
 * - `search-card`：`WebSearchToolCallCard`（含 MCP 归一后的搜索通道）；
 * - `inline-preview`：单行 pill + 专属展开体（`ToolOutputPreview` 里有分支）；
 * - `block-preview`：通用 block 卡 + 专属展开体；
 * - `shape-based`：**按输出形状**识别，不按工具名枚举。两种落点：
 *   ① 被 `shared-ui` 的通用解析器（`resolveDiffView` / `parseFileChangeResult` /
 *      `buildFileSnapshotChangeResult`）接管，卡片在 `block-tool-call.tsx` 里就已渲染；
 *   ② 管理类信封 / 渠道读写 / MCP 信封 / `tool_invoke` 转发，在 `ToolOutputPreview` 里按形状分派。
 *   **① 类工具不要在 `ToolOutputPreview` 里写分支**——它永远不会被调到，写了也是死代码
 *   （`workspace_review_diff` 实际踩过：写完 + 加完测试 + 截图才发现从未执行）。
 * - `intentionally-plain`：输出只有一句确认，单行 pill 已承载全部信息，
 *   额外做卡片只会增加噪声。**必须写进 `INTENTIONALLY_PLAIN` 并给出理由**。
 */
export type ToolVisualRoute =
  | 'dedicated-card'
  | 'desktop-card'
  | 'search-card'
  | 'inline-preview'
  | 'block-preview'
  | 'shape-based'
  | 'intentionally-plain';

/**
 * 网关当前注册的全部内建工具名（来源：`tool-definitions.ts` 的
 * `MODEL_VISIBLE_GATEWAY_TOOLS`，含 `CHANNEL_TOOL_DEFINITIONS` /
 * `CODEGRAPH_TOOL_DEFINITIONS` / `LSP_TOOLS` 三个展开项）。
 *
 * 末尾一段是「代码里支持、但网关当前不注册」的别名，保留守卫防回归。
 */
export const MODEL_VISIBLE_TOOL_NAMES: readonly string[] = [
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
 * 允许「不做专属可视化」的工具 + 理由。
 *
 * 这三个的输出都是一句确认文本（或一个空对象），单行 pill 已经把全部信息表达完了；
 * 再加一层卡片只是把同一句话装进边框里。**新增条目必须写理由**——没有理由的白名单
 * 等于把守卫关掉。
 */
export const INTENTIONALLY_PLAIN: Readonly<Record<string, string>> = {
  EnterPlanMode: '输出是一句「已进入计划模式」的确认，单行 pill 已承载全部信息',
  ExitPlanMode: '输出是一句「已退出计划模式」的确认，同上',
  background_cancel: '输出是「任务已取消」的确认，任务本身的状态在通知中心里看',
};

/**
 * 每个工具的可视化路由。
 *
 * 分组顺序与 `MODEL_VISIBLE_TOOL_NAMES` 一致，便于对照。
 */
export const TOOL_VISUAL_ROUTES: Readonly<Record<string, ToolVisualRoute>> = {
  // ── 文件与检索 ──
  list: 'block-preview',
  read: 'inline-preview',
  glob: 'block-preview',
  grep: 'block-preview',
  codesearch: 'block-preview',
  write: 'shape-based',
  edit: 'shape-based',
  multi_edit: 'shape-based',
  patch: 'block-preview',
  workspace_review_status: 'block-preview',
  workspace_review_diff: 'shape-based',
  workspace_create_directory: 'block-preview',
  workspace_review_revert: 'block-preview',
  read_tool_output: 'block-preview',
  // ── shell / 终端 / 桌面 ──
  bash: 'block-preview',
  interactive_bash: 'block-preview',
  run_bash_in_background: 'block-preview',
  bash_output: 'block-preview',
  bash_kill: 'block-preview',
  background_output: 'block-preview',
  background_cancel: 'intentionally-plain',
  desktop_automation: 'desktop-card',
  desktop_control: 'desktop-card',
  computer_use: 'dedicated-card',
  look_at: 'block-preview',
  // ── 网络 ──
  webfetch: 'block-preview',
  websearch: 'search-card',
  // ── 计划 / 提问 / 待办 / 任务 ──
  question: 'inline-preview',
  EnterPlanMode: 'intentionally-plain',
  ExitPlanMode: 'intentionally-plain',
  todowrite: 'inline-preview',
  todoread: 'inline-preview',
  subtodowrite: 'inline-preview',
  subtodoread: 'inline-preview',
  task_create: 'block-preview',
  task_get: 'block-preview',
  task_list: 'block-preview',
  task_update: 'block-preview',
  subagent: 'dedicated-card',
  // ── 会话 ──
  session_list: 'block-preview',
  session_read: 'block-preview',
  session_search: 'block-preview',
  session_info: 'inline-preview',
  session_rename: 'block-preview',
  session_move: 'block-preview',
  permission_get: 'block-preview',
  // ── 仓库 / 技能 / MCP ──
  repo_clone: 'block-preview',
  repo_overview: 'block-preview',
  skill: 'inline-preview',
  skill_mcp: 'shape-based',
  skill_manage: 'shape-based',
  mcp_list_tools: 'block-preview',
  mcp_call: 'shape-based',
  mcp_manage_servers: 'shape-based',
  // ── 折叠入口 / 批量 / 运行代码 ──
  tool_invoke: 'shape-based',
  tool_search: 'block-preview',
  batch: 'dedicated-card',
  run_code: 'dedicated-card',
  // ── 媒体 ──
  extract_media_info: 'block-preview',
  generate_image: 'dedicated-card',
  generate_audio: 'dedicated-card',
  convert_media: 'dedicated-card',
  extract_video_frame: 'dedicated-card',
  // ── 管理类 ──
  memory_manage: 'shape-based',
  plugin_manage: 'shape-based',
  schedule_manage: 'shape-based',
  agent_manage: 'shape-based',
  team_workspace_manage: 'shape-based',
  models: 'block-preview',
  // ── Bot / 数字同事 ──
  bot_ask: 'block-preview',
  bot_reply: 'block-preview',
  bot_inbox: 'block-preview',
  bot_memory_replace: 'block-preview',
  // ── 代码图谱 / LSP ──
  codegraph_status: 'block-preview',
  codegraph_index: 'block-preview',
  codegraph_search: 'block-preview',
  codegraph_node: 'block-preview',
  codegraph_callers: 'block-preview',
  codegraph_impact: 'block-preview',
  lsp_diagnostics: 'inline-preview',
  lsp_touch: 'inline-preview',
  lsp_symbols: 'inline-preview',
  lsp_hover: 'inline-preview',
  lsp_goto_definition: 'inline-preview',
  lsp_goto_implementation: 'inline-preview',
  lsp_find_references: 'inline-preview',
  lsp_prepare_rename: 'inline-preview',
  lsp_rename: 'inline-preview',
  lsp_call_hierarchy: 'inline-preview',
  // ── 渠道：发送（`{ messageId }` → 确认行）──
  PluginSendMessage: 'shape-based',
  PluginReplyMessage: 'shape-based',
  PluginSendImage: 'shape-based',
  PluginSendFile: 'shape-based',
  WeixinSendImage: 'shape-based',
  WeixinSendFile: 'shape-based',
  FeishuSendImage: 'shape-based',
  FeishuSendFile: 'shape-based',
  FeishuAtMember: 'shape-based',
  FeishuSendUrgent: 'shape-based',
  // ── 渠道：读取 / 群组 / 数据表（按输出形状识别）──
  PluginGetGroupMessages: 'shape-based',
  PluginGetCurrentChatMessages: 'shape-based',
  PluginSummarizeGroup: 'shape-based',
  PluginListGroups: 'shape-based',
  FeishuListChatMembers: 'shape-based',
  FeishuBitableListApps: 'shape-based',
  FeishuBitableListTables: 'shape-based',
  FeishuBitableListFields: 'shape-based',
  FeishuBitableGetRecords: 'shape-based',
  FeishuBitableCreateRecords: 'shape-based',
  FeishuBitableUpdateRecords: 'shape-based',
  FeishuBitableDeleteRecords: 'shape-based',
  // ── 别名（网关不注册，但代码里支持）──
  askuserquestion: 'inline-preview',
  google_search: 'search-card',
  web_search: 'search-card',
  git_bash_status: 'block-preview',
  lsp_status: 'block-preview',
};
