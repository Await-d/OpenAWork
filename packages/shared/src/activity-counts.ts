/**
 * 消息活动统计 —— 「+ 38 命令 · 62 编辑 · 40 思考」紧凑统计行。
 *
 * 纯函数、零 DOM / React 依赖：Web 端（`ExecutionTraceSection` 折叠头）与移动端
 * （消息气泡的折叠统计行）共用同一套口径——「什么算命令 / 编辑」只有一份词表，
 * 两端各写一份迟早漂移，同一段会话在两端会显示成两个数字。
 *
 * 桶的判定以**工具名优先、groupKey 兜底**：`interactive_bash` / `multi_edit`
 * 这类不在可分组名单里的拼写只看 groupKey 会被误归「其他工具」。
 */

/** 工具归入的活动大类。 */
export type ActivityCategory = 'commands' | 'edits' | 'others';

/** 一段过程的活动计数。 */
export interface ActivityCounts {
  /** 命令类调用数（bash / interactive_bash）。 */
  commands: number;
  /** 编辑 / 写入类调用数（edit / multi_edit / multiedit / write）。 */
  edits: number;
  /** 思考块数（按块计，不按时长）。 */
  thoughts: number;
  /** 其余工具调用数（读取 / 搜索 / MCP / 技能 / 未覆盖工具……）。 */
  others: number;
  /** 全部工具调用数（commands + edits + others）。 */
  totalTools: number;
}

/** 命令类工具名/分组键（与 web `naturalLanguageGroupSummary` 同桶）。 */
const COMMAND_TOOL_NAMES: ReadonlySet<string> = new Set(['bash', 'interactive_bash']);

/** 编辑 / 写入类工具名/分组键（与 `naturalLanguageGroupSummary` 的编辑桶同口径）。 */
const EDIT_TOOL_NAMES: ReadonlySet<string> = new Set(['edit', 'multi_edit', 'multiedit', 'write']);

/** 单个工具调用归入哪个大类。 */
export function classifyActivityCategory(toolName: string, groupKey?: string): ActivityCategory {
  const name = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';
  if (COMMAND_TOOL_NAMES.has(name)) return 'commands';
  if (EDIT_TOOL_NAMES.has(name)) return 'edits';
  const key = typeof groupKey === 'string' ? groupKey.trim().toLowerCase() : '';
  if (COMMAND_TOOL_NAMES.has(key)) return 'commands';
  if (EDIT_TOOL_NAMES.has(key)) return 'edits';
  return 'others';
}

/** 统计工具清单的最小形状（移动端 / 其他调用方用；web 端从 parts 里直接累加）。 */
export interface ActivityToolLike {
  toolName: string;
  /** 共享分组键（如 `bash` / `edit` / `read` / `mcp`），缺省时仅按工具名归类。 */
  groupKey?: string;
}

/** 从工具清单 + 思考数汇总活动计数。 */
export function countActivitySources(
  tools: readonly ActivityToolLike[],
  thoughts = 0,
): ActivityCounts {
  const counts: ActivityCounts = { commands: 0, edits: 0, thoughts, others: 0, totalTools: 0 };
  for (const tool of tools) {
    counts[classifyActivityCategory(tool.toolName, tool.groupKey)] += 1;
    counts.totalTools += 1;
  }
  return counts;
}

/**
 * 紧凑统计行文案。只列出非零类，固定顺序 命令 → 编辑 → 思考 → 其他工具；
 * 前缀 `+` 是「这段被折叠的过程里发生了这些」的视觉记号（对齐终端 UI 惯例）。
 *
 * 例：`+ 38 命令 · 62 编辑 · 40 思考`、`+ 3 编辑`、`+ 2 思考 · 5 工具`。
 */
export function formatActivityStatsText(counts: ActivityCounts): string {
  const parts: string[] = [];
  if (counts.commands > 0) parts.push(`${counts.commands} 命令`);
  if (counts.edits > 0) parts.push(`${counts.edits} 编辑`);
  if (counts.thoughts > 0) parts.push(`${counts.thoughts} 思考`);
  if (counts.others > 0) parts.push(`${counts.others} 工具`);
  if (parts.length === 0) return '';
  return `+ ${parts.join(' · ')}`;
}
