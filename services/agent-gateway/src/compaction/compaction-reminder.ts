/**
 * 压缩后的运行时状态提醒（对齐 grok 的 `reminder.rs`）。
 *
 * **为什么需要**：压缩会把中间历史换成摘要，但下面这些**不在对话历史里**，
 * 摘要抓不到 —— 尤其在 `full_replace`（默认策略）下，只有最后一个 user turn
 * 及其后逐字保留：
 *
 * - 还在跑的后台任务（bash / 定时循环）
 * - TODO 里的 pending / in_progress 项
 * - 还在跑的子代理（模型会重复启动同样的任务，或不知道该 poll 哪个）
 *
 * 这三类是「活状态」，只能靠压缩后重新注入来传递，不能靠摘要。
 *
 * **本模块只做格式化**（纯函数、无 I/O）。数据源快照与工具名解析留在调用方 ——
 * 与 grok 的分层一致：host 负责 snapshot，core 负责 wording。
 *
 * 空 section 一律返回 `null` 而不是空字符串：拼接时整段省略，不输出空标题。
 */

export interface BackgroundTaskView {
  readonly taskId: string;
  /** 原始命令行；渲染时折叠空白并截断。 */
  readonly command: string;
  /** 括号内的状态词，通常是 `running`。 */
  readonly status: string;
  /** 发起它的工具名，可选。 */
  readonly toolName?: string;
}

export type TodoStatusView = 'pending' | 'in_progress' | 'completed' | 'cancelled';

/**
 * TODO 项。
 *
 * **没有 id 字段**：OpenAWork 的 SessionTodo 只有 content / status / priority，
 * 不像 grok 的 TodoItem { id, content, status }。所以渲染格式不能用
 * `- [status] <id>: <content>`，改为 `- [status] <content>`，高优项追加 (high)。
 */
export interface TodoItemView {
  readonly content: string;
  readonly status: TodoStatusView;
  readonly priority?: 'high' | 'medium' | 'low';
}

export interface RunningSubagentView {
  readonly subagentId: string;
  readonly status: string;
  readonly kind?: string;
  readonly description?: string;
}

/**
 * 当前 toolset 里用于 poll / cancel 子代理的工具名。
 *
 * **不要硬编码**：客户端清单可能改名。解析不到时宁可不输出整段，也不要指向
 * 一个不存在的工具名 —— 那会让模型调用失败并浪费一轮。
 */
export interface SubagentToolNamesView {
  readonly poll: string;
  readonly cancel: string;
}

/** 单行文本折叠：换行压成空格，过长截断。 */
function collapsedLine(text: string, maxChars = 120): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1)}…`;
}

function isActionable(status: TodoStatusView): boolean {
  return status === 'pending' || status === 'in_progress';
}

/** `## Running Background Tasks`，无任务时返回 `null`。 */
export function sectionRunningBackgroundTasks(tasks: readonly BackgroundTaskView[]): string | null {
  if (tasks.length === 0) return null;

  const lines = tasks.map((task) => {
    const parts = [task.status, ...(task.toolName ? [task.toolName] : [])].join(', ');
    return `- "${task.taskId}": \`${collapsedLine(task.command)}\` (${parts})`;
  });

  return ['## Running Background Tasks', 'These tasks are still running:', ...lines].join('\n');
}

/**
 * `## TODO List`，无 actionable 项时返回 `null`。
 *
 * 只列 pending / in_progress —— completed 与 cancelled 折叠成尾部计数，
 * 既不丢信息也不占预算。
 */
export function sectionTodoList(todos: readonly TodoItemView[]): string | null {
  const active = todos.filter((todo) => isActionable(todo.status));
  if (active.length === 0) return null;

  const completed = todos.filter((todo) => todo.status === 'completed').length;
  const cancelled = todos.filter((todo) => todo.status === 'cancelled').length;
  const trailer =
    completed > 0 && cancelled > 0
      ? `\n(${completed} completed, ${cancelled} cancelled)`
      : completed > 0
        ? `\n(${completed} completed)`
        : cancelled > 0
          ? `\n(${cancelled} cancelled)`
          : '';

  return (
    [
      '## TODO List',
      'This is your task list from before the conversation was compacted — it is still active. ' +
        'Keep working through the items below and update their status as you make progress:',
      ...active.map(
        (todo) =>
          `- [${todo.status}] ${collapsedLine(todo.content)}${todo.priority === 'high' ? ' (high)' : ''}`,
      ),
    ].join('\n') + trailer
  );
}

/**
 * `## Running Subagents`，无子代理或工具名缺失时返回 `null`。
 *
 * 工具名缺失时**整段省略**：指向错误工具名比不提醒更糟。
 */
export function sectionRunningSubagents(
  subagents: readonly RunningSubagentView[],
  tools: SubagentToolNamesView | null,
): string | null {
  if (subagents.length === 0) return null;
  if (!tools || tools.poll.trim().length === 0 || tools.cancel.trim().length === 0) return null;

  const lines = subagents.map((subagent) => {
    const label = subagent.description ?? subagent.kind ?? 'subagent';
    const parts = [subagent.status, ...(subagent.kind ? [subagent.kind] : [])].join(', ');
    return `- "${subagent.subagentId}": \`${collapsedLine(label)}\` (${parts})`;
  });

  return [
    '## Running Subagents',
    'These subagents were launched before this compaction and are still running. ' +
      `Use \`${tools.poll}\` with the subagent_id to check their status or retrieve results. ` +
      `Use \`${tools.cancel}\` with the subagent_id to cancel a subagent.`,
    ...lines,
  ].join('\n');
}

/**
 * 拼成压缩产物尾部的 `<system-reminder>` 块。
 *
 * 三个 section 全空时返回 `null`（调用方据此跳过追加），避免在摘要后面挂一个
 * 只有外壳、没有内容的提醒 —— 那只会白占 token。
 */
export function buildCompactionReminder(input: {
  readonly backgroundTasks?: readonly BackgroundTaskView[];
  readonly todos?: readonly TodoItemView[];
  readonly subagents?: readonly RunningSubagentView[];
  readonly subagentTools?: SubagentToolNamesView | null;
}): string | null {
  const sections = [
    sectionRunningBackgroundTasks(input.backgroundTasks ?? []),
    sectionTodoList(input.todos ?? []),
    sectionRunningSubagents(input.subagents ?? [], input.subagentTools ?? null),
  ].filter((section): section is string => section !== null);

  if (sections.length === 0) return null;
  return ['<system-reminder>', ...sections, '</system-reminder>'].join('\n');
}

/**
 * 把提醒追加到摘要尾部，中间空一行。
 *
 * 与 grok 的 `append_reminder_block` 同形：`None` 或空白原样返回摘要。
 * 放在摘要尾部而不是独立消息，是为了让 marker 的字节在落库后固定 ——
 * 前缀哈希稳定，缓存不会因为提醒而抖动。
 */
export function appendReminderBlock(summary: string, reminder: string | null): string {
  if (!reminder || reminder.trim().length === 0) return summary;
  return `${summary}\n\n${reminder}`;
}
