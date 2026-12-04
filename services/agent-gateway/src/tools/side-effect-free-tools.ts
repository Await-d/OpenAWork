/**
 * 「无副作用工具」的**唯一来源**。
 *
 * 判据只有一条：**执行它不会改变任何外部状态** —— 不写文件、不发消息、不改会话元数据、
 * 不启停进程、不产出 artifact。只读查询、纯计算、外部只读 API 都算。
 *
 * ## 为什么必须收成一个来源
 *
 * 仓库里有两处消费方，问的是同一个问题，而历史实现各写了一份清单 —— 同一批工具在
 * 两处得到相反答案：
 *
 * | 消费方 | 用途 | 漏判的后果 |
 * | --- | --- | --- |
 * | `CODE_RUN_READ_ONLY_TOOLS`（`code-tools.ts`） | `run_code` 子调用的额度分档与重放策略 | 吃 50 次副作用额度；重放走**序号复用**，脚本控制流一变就判分叉中止 |
 * | `PERMISSION_SAFE_SIBLING_TOOLS`（`sandbox/whitelist.ts`） | 兄弟工具撞审批时，哪些可以继续执行 | 只读兄弟被无谓卡住，用户的批量调用被拆散 |
 *
 * 实测分叉（2026-12 复查）：`websearch` / `webfetch` / `permission_get` 在审批并行侧
 * 被认定无副作用，在 `run_code` 侧却按有副作用计。两份清单对同一问题给出不同答案时，
 * 改一处永远不知道另一处是否还成立。
 *
 * ## 两条硬约定
 *
 * 1. **未登记的一律按有副作用处理**（fail-closed）。这是「放宽」的许可名单，新增工具
 *    默认不该继承放宽 —— 两个消费方的放宽方向都是「跑更多次 / 更早执行」，放宽错了
 *    比收紧难查得多。
 * 2. **新增工具必须显式决定**。`__tests__/tools/code-run-tool-classification.test.ts`
 *    断言 `TOOL_WHITELIST` 的每个名字都在「本表」或「显式副作用快照」里，漏登记即失败。
 *
 * ## 刻意不在本表的相邻工具（每条都有理由，别顺手加）
 *
 * - `tool_invoke`：自身不写任何东西，但可以调到任意工具（含 `write` / `bash`），
 *   对调用方来说它就是有副作用的。
 * - `codegraph_index`：写索引缓存。
 * - `lsp_touch` / `lsp_rename`：前者触碰文件时间戳，后者直接改代码。
 * - `ast_grep_replace`：改文件（`ast_grep_search` 是只读，已登记）。
 * - `extract_video_frame`：产出新的 artifact。
 * - `bash_kill` / `background_cancel`：终止任务。
 * - 渠道 / 飞书的查询类工具（`PluginGetGroupMessages`、`PluginListGroups`、
 *   `FeishuBitableGetRecords`、`FeishuBitableListTables` 等）：它们的只读性取决于
 *   各渠道服务的实现（同一个工具在不同渠道上可能落到不同分支，且部分走能力探测），
 *   未经逐个核实前一律按有副作用处理。要放宽时请先核实该工具在**所有**已实现渠道
 *   上的行为，再单独加进来。
 */
export const SIDE_EFFECT_FREE_TOOL_NAMES: ReadonlySet<string> = new Set([
  // 文件与工作区读取
  'read',
  'glob',
  'grep',
  'list',
  'read_tool_output',
  'workspace_review_status',
  'workspace_review_diff',
  // 多模态读取（只读源文件，不产出新 artifact）
  'look_at',
  'extract_media_info',
  // 结构检索（`ast_grep_replace` 会改文件，不在本表）
  'ast_grep_search',
  // LSP（`lsp_prepare_rename` 只检查可行性，不落任何改动）
  'lsp_diagnostics',
  'lsp_goto_definition',
  'lsp_goto_implementation',
  'lsp_find_references',
  'lsp_symbols',
  'lsp_prepare_rename',
  'lsp_hover',
  'lsp_call_hierarchy',
  // codegraph 只读查询（`codegraph_index` 会写缓存，不在本表）
  'codegraph_status',
  'codegraph_search',
  'codegraph_node',
  'codegraph_callers',
  'codegraph_impact',
  // 网络与代码检索
  'websearch',
  'webfetch',
  'codesearch',
  // 折叠工具目录查询（纯查表；`tool_invoke` 见上文说明）
  'tool_search',
  // 会话 / 任务 / 待办 / 后台任务的读取
  'models',
  'todoread',
  'subtodoread',
  'task_list',
  'task_get',
  'session_list',
  'session_read',
  'session_search',
  'session_info',
  // 读后台任务的输出（`bash_kill` / `background_cancel` 会取消任务，不在本表）
  'bash_output',
  'background_output',
  'permission_get',
  'repo_overview',
]);
