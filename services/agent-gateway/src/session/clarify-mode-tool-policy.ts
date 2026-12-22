const CLARIFY_MODE_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  'list',
  'read',
  'glob',
  'grep',
  'read_tool_output',
  'workspace_review_status',
  'workspace_review_diff',
  'lsp_diagnostics',
  'lsp_touch',
  'lsp_goto_definition',
  'lsp_goto_implementation',
  'lsp_find_references',
  'lsp_symbols',
  'lsp_hover',
  'lsp_call_hierarchy',
  'codesearch',
  'websearch',
  'webfetch',
  'question',
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'session_list',
  'session_read',
  'session_search',
  'session_info',
  'permission_get',
  // 只读的模型检索：澄清模式下也应允许（不产生文件/网络副作用）。
  'models',
  'todoread',
  'subtodoread',
  // 进度检查点：只写**当前会话** metadata（handler 不接受模型传 sessionId），
  // 无文件 / 网络副作用，与 todoread / task_list 同属「进度记录类」只读收敛范围。
  // 不加进来时 reception（默认 dialogueMode='clarify'）会被这层白名单挡掉，
  // 即便 toolset-gate 的 ALWAYS_ALLOWED_INTERNAL_TOOLS 已放行也拿不到。
  'session_checkpoint',
  'task_list',
  'task_get',
  'look_at',
  // 委派工具：历史别名 `task`、规范名 `subagent`（`TASK_TOOL_NAME`）与兼容呈报名 `Agent`
  // 同属一个工具。只登记 `task`/`Agent` 会让规范名在澄清模式被判不可见（与 `task` 不一致）。
  'task',
  'subagent',
  'Agent',
  // 工具折叠入口：只读检索 + 经解包后按内层工具走完整权限阶梯。
  'tool_search',
  'tool_invoke',
]);

export function isClarifyModeToolAllowed(toolName: string): boolean {
  return CLARIFY_MODE_ALLOWED_TOOLS.has(toolName);
}
