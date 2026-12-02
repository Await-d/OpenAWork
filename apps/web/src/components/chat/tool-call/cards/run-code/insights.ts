/**
 * `run_code` 的**执行概览**：把「101 行子调用」压成几条可扫读的指标与一条分布条。
 *
 * ## 为什么需要这一层
 *
 * 一次 PTC 调用可能有上百次子调用。逐行平铺时用户既看不出「这批调用是什么构成」，
 * 也看不出「读多还是写多」——而这两件事恰恰决定「这次执行有多危险 / 有多慢」。
 * 100 次 `read` 和 3 次 `write` 的风险完全不同，但在列表里长得一模一样。
 *
 * 本模块是纯函数、零 React：分组 / 筛选 / 归类都在这里，渲染层只负责画。
 *
 * ## 归类是「粗分」，不是权限判定
 *
 * 按**工具名**分读 / 写 / 命令三类，只用于可视化。同一工具名的不同动作
 * （`skill_manage` 的 list 与 install）不区分——精确判定属于权限层，不该在展示层
 * 重造一遍。认不出的工具一律 `other`，而不是硬塞进某一类。
 */

/** 子调用的语义类别（只用于可视化分组）。 */
export type RunCodeCallKind = 'read' | 'write' | 'bash' | 'other';

/** 分组 / 筛选需要的最小字段集（`RunCodeCallRow` 结构上满足它）。 */
export interface RunCodeCallInsightInput {
  tool: string;
  status: string;
  isError: boolean;
  durationMs?: number;
}

const READ_TOOL_NAMES = new Set([
  'glob',
  'grep',
  'read',
  'list',
  'codesearch',
  'webfetch',
  'websearch',
  'look_at',
  'extract_media_info',
  'repo_overview',
  'permission_get',
  'session_info',
  'session_list',
  'session_read',
  'session_search',
  'tool_search',
  'tool_invoke',
  'mcp_call',
  'mcp_list_tools',
  'skill_mcp',
]);

const WRITE_TOOL_NAMES = new Set([
  'write',
  'edit',
  'patch',
  'multi_edit',
  'workspace_create_directory',
  'workspace_review_revert',
  'session_move',
  'session_rename',
  'memory_manage',
  'agent_manage',
  'schedule_manage',
  'mcp_manage_servers',
  'skill_manage',
  'plugin_manage',
  'team_workspace_manage',
]);

const BASH_TOOL_NAMES = new Set([
  'bash',
  'run_bash_in_background',
  'bash_output',
  'bash_kill',
  'interactive_bash',
]);

/**
 * 工具名 → 语义类别。
 *
 * 带前缀的工具（`codegraph_*` / `lsp_*`）统一按只读处理：这两族当前全部是查询类。
 * 未知工具返回 `other`——把它归到 read 会让「读了多少」这个数字失去意义。
 */
export function classifyCallKind(tool: string): RunCodeCallKind {
  const normalized = tool.trim().toLowerCase();
  if (normalized.length === 0) return 'other';
  if (BASH_TOOL_NAMES.has(normalized)) return 'bash';
  if (READ_TOOL_NAMES.has(normalized)) return 'read';
  if (WRITE_TOOL_NAMES.has(normalized)) return 'write';
  if (normalized.startsWith('codegraph_') || normalized.startsWith('lsp_')) return 'read';
  return 'other';
}

export const RUN_CODE_KIND_LABELS: Record<RunCodeCallKind, string> = {
  read: '读',
  write: '写',
  bash: '命令',
  other: '其它',
};

/** 按工具聚合后的一行。 */
export interface RunCodeToolGroup {
  tool: string;
  kind: RunCodeCallKind;
  count: number;
  errorCount: number;
  durationMs: number;
}

/**
 * 子调用是否**真的失败**。
 *
 * 判据不能只看 `isError`：网关把「撞审批、在等用户批准」也标成 `isError: true`
 * （`handlers/code.ts` 的 `settle({ status: 'pending', isError: true })`），那是
 * 控制流信号而不是失败。把 pending 算进失败会让头部写成「N 失败」，而同一行
 * 的状态标签却写着「待审批」——用户据此以为脚本挂了。
 *
 * 这个判据是**唯一入口**：头部计数、工具聚合的失败数、「只看失败」筛选都走它。
 */
export function isCallFailure(call: RunCodeCallInsightInput): boolean {
  return call.isError && call.status !== 'pending';
}

/**
 * 按工具名聚合。
 *
 * 排序：**失败数降序 → 数量降序 → 名称升序**。失败优先是因为「哪一步在报错」比
 * 「哪个工具调用最多」更常被追问；名称兜底保证同一份数据每次渲染顺序一致。
 */
export function groupCallsByTool<T extends RunCodeCallInsightInput>(
  calls: readonly T[],
): RunCodeToolGroup[] {
  const groups = new Map<string, RunCodeToolGroup>();
  for (const call of calls) {
    const tool = call.tool.trim().length > 0 ? call.tool.trim() : 'unknown';
    const existing = groups.get(tool);
    const durationMs = call.durationMs ?? 0;
    const failed = isCallFailure(call);
    if (existing) {
      existing.count += 1;
      existing.durationMs += durationMs;
      if (failed) existing.errorCount += 1;
      continue;
    }
    groups.set(tool, {
      tool,
      kind: classifyCallKind(tool),
      count: 1,
      errorCount: failed ? 1 : 0,
      durationMs,
    });
  }
  return [...groups.values()].sort(
    (left, right) =>
      right.errorCount - left.errorCount ||
      right.count - left.count ||
      left.tool.localeCompare(right.tool),
  );
}

/** 按类别统计（用于概览 chips）。顺序固定，避免每次渲染抖动。 */
export function summarizeCallKinds<T extends RunCodeCallInsightInput>(
  calls: readonly T[],
): Array<{ kind: RunCodeCallKind; count: number }> {
  const counts: Record<RunCodeCallKind, number> = { read: 0, write: 0, bash: 0, other: 0 };
  for (const call of calls) counts[classifyCallKind(call.tool)] += 1;
  return (['read', 'write', 'bash', 'other'] as const)
    .filter((kind) => counts[kind] > 0)
    .map((kind) => ({ kind, count: counts[kind] }));
}

/** 子调用列表的筛选条件。 */
export interface RunCodeCallFilter {
  /** 只显示该工具；`null` 表示全部工具。 */
  tool: string | null;
  /** 只显示失败的行。 */
  onlyErrors: boolean;
}

export const DEFAULT_RUN_CODE_CALL_FILTER: RunCodeCallFilter = { tool: null, onlyErrors: false };

export function isDefaultCallFilter(filter: RunCodeCallFilter): boolean {
  return filter.tool === null && !filter.onlyErrors;
}

/**
 * 应用筛选。
 *
 * 两个条件**取交集**：先按工具收窄，再按失败收窄——用户点「bash」后又点「只看失败」，
 * 期望的是「bash 里的失败」，而不是「所有失败」。
 */
export function filterCalls<T extends RunCodeCallInsightInput>(
  calls: readonly T[],
  filter: RunCodeCallFilter,
): T[] {
  if (isDefaultCallFilter(filter)) return [...calls];
  return calls.filter((call) => {
    if (filter.tool !== null && call.tool.trim() !== filter.tool) return false;
    // 「只看失败」不含「在等批准」：后者还没有结论，把它筛进失败列表会让用户
    // 以为这条已经出错了（见 `isCallFailure`）。
    if (filter.onlyErrors && !isCallFailure(call)) return false;
    return true;
  });
}

/**
 * 结论体量文案。
 *
 * 用「字符」而不是字节：结论是给人读的，字符数才是「要读多久」的度量；而且
 * `content.length` 是 UTF-16 长度，换算成字节还要猜编码，反而更容易误导。
 */
export function formatResultSize(text: string): string {
  const chars = text.length;
  if (chars === 0) return '';
  if (chars < 1000) return `${chars} 字符`;
  return `${(chars / 1000).toFixed(1)}k 字符`;
}

/**
 * 子调用明细的展示分页上限。
 *
 * 40 行足够覆盖「一次正常的 PTC 调用」，又不会把详情区撑成一面墙。超过时先显示前
 * 40 行 + 明确的「显示全部」入口——直接渲染 200 行会让展开详情变成一次长滚动。
 */
export const DEFAULT_VISIBLE_CALLS = 40;
