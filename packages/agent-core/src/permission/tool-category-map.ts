export const CHANNEL_PERMISSION_TOOL_NAMES = [
  'PluginSendMessage',
  'PluginReplyMessage',
  'PluginSendImage',
  'PluginSendFile',
  'PluginGetGroupMessages',
  'PluginListGroups',
  'PluginSummarizeGroup',
  'PluginGetCurrentChatMessages',
  'WeixinSendImage',
  'WeixinSendFile',
  'FeishuSendImage',
  'FeishuSendFile',
  'FeishuListChatMembers',
  'FeishuAtMember',
  'FeishuSendUrgent',
  'FeishuBitableListApps',
  'FeishuBitableListTables',
  'FeishuBitableListFields',
  'FeishuBitableGetRecords',
  'FeishuBitableCreateRecords',
  'FeishuBitableUpdateRecords',
  'FeishuBitableDeleteRecords',
] as const;

const BASE_TOOL_TO_CATEGORY = {
  read: 'read',
  edit: 'edit',
  multi_edit: 'edit',
  patch: 'edit',
  write: 'write',
  workspace_create_directory: 'write',
  bash: 'bash',
  interactive_bash: 'bash',
  // 后台 bash 三件套：run_bash_in_background 能执行任意 shell 命令（与前台 bash
  // 等价），bash_output / bash_kill 操作同一批后台终端。此前未注册导致它们落到
  // “未映射 → 通配符 allow” 的静默放行路径，在 ask 档位下也能无审批拿到 shell。
  run_bash_in_background: 'bash',
  bash_output: 'bash',
  bash_kill: 'bash',
  // 保留历史 edit 类规则兼容；LSP 文件同步的默认免审批由网关按具体动作判定。
  lsp_touch: 'edit',
  // 媒体生成/转换类工具会写盘（图片、音频、视频帧、转码结果），必须审批。
  generate_image: 'custom',
  generate_audio: 'custom',
  convert_media: 'custom',
  extract_media_info: 'custom',
  extract_video_frame: 'custom',
  // 仓库取回/概览会访问网络并把内容写入本地（clone），属于外部来源写操作，必须审批。
  repo_clone: 'custom',
  repo_overview: 'custom',
  glob: 'glob',
  grep: 'grep',
  task: 'task_run',
  // 子代理工具的规范名(模型可见名 `subagent`,与历史别名 `task` 同属一个工具)。
  // 不登记会落到 `resolvePermissionCategory` 的 fail-closed 兜底 `custom`,
  // 使每次委派都被迫走审批。
  subagent: 'task_run',
  // 历史委派入口名 `call_omo_agent`：261102 批次 B 已从**模型可见面**移除
  // （呈报名收敛为 `Agent` → 规范名 `subagent`），但该 wire 名仍可能出现在
  // 旧会话 / 兼容路径的权限判定中，语义与 `task` / `subagent` 完全一致，
  // 归入 `task_run`（默认 ask；yolo 档位与 team 后台成员免审批）。
  // 不能依赖 fail-closed 兜底 `custom`：cron 会话内按类别判断「委派类免审批」
  // （见 session-context.ts）会因命中 custom 而失去豁免，且权限档位与
  // `task`/`subagent` 不一致。
  call_omo_agent: 'task_run',
  task_create: 'task',
  task_update: 'task',
  skill: 'skill',
  skill_mcp: 'skill',
  mcp_call: 'mcp_call',
  // MCP 配置管理（添加/修改/启停/移除）：默认 ask；工具内的只读 list 动作由
  // 权限派生器返回 null 免审批，变更动作走审批（见 tool-permission-derivers.ts）。
  mcp_manage_servers: 'mcp_manage',
  // 记忆管理（新增/修改/删除用户长期记忆）：默认 ask；只读 list 免审批。
  memory_manage: 'memory_manage',
  // 技能管理（安装/卸载/启停）：默认 ask；只读 list 免审批。
  skill_manage: 'skill_manage',
  // 插件管理（安装/卸载/启停/重载 + 市场来源管理）：默认 ask；只读
  // list/search/source_list 免审批（见 tool-permission-derivers.ts）。
  plugin_manage: 'plugin_manage',
  // 定时任务管理（新建/修改/启停/删除）：默认 ask；只读 list / history 免审批。
  schedule_manage: 'schedule_manage',
  // 自定义 Agent 管理（新建/修改/删除/恢复默认）：默认 ask；只读 list 免审批。
  agent_manage: 'agent_manage',
  // 团队工作区管理（新建/修改/删除）：默认 ask；只读 list 免审批。
  team_workspace_manage: 'team_manage',
  lsp_rename: 'lsp',
  websearch: 'websearch',
  webfetch: 'webfetch',
  codesearch: 'codesearch',
  workspace_review_revert: 'edit',
  ast_grep_replace: 'edit',
  desktop_automation: 'desktop_automation',
  desktop_control: 'desktop_control',
  // computer_use 与 desktop_control 同属「系统桌面控制」权限类别（默认 ask）：
  // 两者都驱动本机桌面，权限语义必须一致。
  computer_use: 'desktop_control',
  // 会话管理：重命名标题、切换/解绑工作目录。均为会话级副作用，默认 ask。
  session_rename: 'session',
  session_move: 'session',
  // 进度检查点：写当前会话 metadata（不改文件系统 / 网络 / 进程）。
  //
  // 与 `session_rename` 同档而非放进 `ALLOW_BY_DEFAULT_TOOL_NAMES`：它**会写**会话状态，
  // 不属于「只读查询」，因此不满足默认放行清单的准入标准。若只登记默认放行而不映射
  // 类别，它还会绕过 `session` 类别的 deny 规则（默认放行清单命中的是通配符 allow）。
  //
  // 注意：`tool-permission-derivers.ts` 的派生器**不得**再给
  // `approvalDefault: 'allow'` —— 权限阶梯里该字段位于类别规则之后直接放行，
  // 会让这里的 `session` 类别（默认 ask）形同虚设。
  session_checkpoint: 'session',
  // Bot 间对话：写 bot_requests 并可能唤醒其他 Bot 运行，属于会话/协作状态写入。
  // 与 session_checkpoint 同档映射到 session（默认 ask），不放进默认放行清单。
  bot_ask: 'session',
  bot_reply: 'session',
  bot_inbox: 'session',
  bot_memory_replace: 'session',
  // `run_code` 执行模型生成的代码，与 bash 同级风险，必须默认 ask。
  //
  // 不映射到 `bash`：bash 的审批规则是**命令前缀**匹配（`cd *` / `ls *`），
  // 对一段 JS 源码毫无意义；映射过去只会让用户在 bash 上放行的通配规则以一种
  // 看不懂的方式牵连到代码执行。
  //
  // 也**不再**映射到 `custom`（线上实测的教训）：`custom` 可被整体授权，
  // 一条 `custom: * -> allow` 就让 run_code 在 ask 档位下静默免审批 ——
  // 实测 174 次执行任意 JS、零审批。独立类别 `code_exec` 只能被显式授权，
  // 不会再被别的工具的授权顺带覆盖。
  run_code: 'code_exec',
} as const;

export const TOOL_TO_PERMISSION_CATEGORY: Readonly<Record<string, string>> = {
  ...BASE_TOOL_TO_CATEGORY,
  ...Object.fromEntries(CHANNEL_PERMISSION_TOOL_NAMES.map((toolName) => [toolName, 'channel'])),
};

/**
 * 内置“默认放行”工具名集合（显式枚举，禁止隐式兜底）。
 *
 * 安全背景：网关的 DEFAULT_PERMISSION_RULES 首条是
 * `{ permission: '*', pattern: '*', action: 'allow' }`，而 `resolvePermissionCategory`
 * 曾把未映射工具名原样返回，于是“未注册”等价于“静默放行”——run_bash_in_background
 * 这类有副作用的工具借此在 ask 档位下绕过了审批。现在未映射工具一律回退到
 * `custom`（默认 ask），只有下方显式枚举的工具才保留“原始工具名 → 命中通配符 allow”
 * 的旧语义。
 *
 * 准入标准（必须同时满足）：
 * 1. 只读检查/检索/会话状态查询，或纯委派（子调用各自仍需过权限检查）；
 * 2. 不产生文件系统 / 网络 / 进程副作用（会话内待办与计划模式状态除外）；
 * 3. 作用范围限于当前会话/工作区；会话只读查询可读取同一所有者的会话。
 *
 * 新工具若不能确定安全，一律不要加入——让它落到 `custom`（ask），fail-closed。
 */
export const ALLOW_BY_DEFAULT_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  // 向用户提问：本身即用户交互，无副作用。
  'question',
  // 后台任务输出为只读；取消只作用于本会话自己启动的后台任务。
  'background_output',
  'background_cancel',
  // 会话历史只读查询。
  'session_list',
  'session_read',
  'session_search',
  'session_info',
  // 审批详情只读查询；目标会话与请求必须同时通过所有者校验。
  'permission_get',
  // AST 只读搜索（替换走 ast_grep_replace → edit，仍需审批）。
  'ast_grep_search',
  // plan 模式状态切换：ExitPlanMode 自带用户计划审批（question）流程。
  'EnterPlanMode',
  'ExitPlanMode',
  // 读取媒体内容 / 历史工具输出（只读）。
  'look_at',
  'read_tool_output',
  // 折叠工具目录检索（只读；结果仍受会话 visible allowlist 约束）。
  'tool_search',
  // 折叠工具调用入口：解包发生在权限阶梯之前（内层工具走完整阶梯），
  // 因此这里只做「模型可见名必须有运行期路径」的分类登记。
  'tool_invoke',
  // batch 只是复用沙箱分发器，子调用逐个走各自的权限检查。
  'batch',
  // LSP 只读查询（lsp_rename 已映射到 lsp 类，仍需审批）。
  'lsp_diagnostics',
  'lsp_goto_definition',
  'lsp_goto_implementation',
  'lsp_find_references',
  'lsp_symbols',
  'lsp_prepare_rename',
  'lsp_hover',
  'lsp_call_hierarchy',
  // 任务图只读查询（task_create / task_update 已映射到 task 类，仍需审批）。
  'task_get',
  'task_list',
  // 会话待办读/写：只改当前会话可见的清单，不触碰文件系统与网络。
  'todoread',
  'todowrite',
  'subtodoread',
  'subtodowrite',
  // MCP 工具清单只读（mcp_call 已映射到 mcp_call 类，仍需审批）。
  'mcp_list_tools',
  // codegraph 只读查询 + 缓存索引（索引只写网关数据目录下的代码图谱缓存）。
  'codegraph_status',
  'codegraph_index',
  'codegraph_search',
  'codegraph_node',
  'codegraph_callers',
  'codegraph_impact',
  // 工作区只读列表 / 评审状态与差异。
  'list',
  'workspace_review_status',
  'workspace_review_diff',
  // 模型搜索只读：只列出账号已配置 provider 的模型，无文件/网络副作用。
  'models',
]);
