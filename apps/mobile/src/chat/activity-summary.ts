/**
 * 移动端消息的「活动统计」纯逻辑 —— 折叠行「+ N 命令 · M 编辑 · K 思考」的数据来源。
 *
 * 与 Web 端共用 `@openAwork/shared` 的 `activity-counts`（分类词表与文案格式化只有
 * 一份）；本模块只做移动端特有的取舍：
 *
 * - **`run_code` 不参与折叠**：它已经有专属 `RunCodeCard` 卡片。若统计里算它、
 *   展开列表也列它，同一件事会显示两遍（既有用例「同一件事不能显示两遍」）；
 * - 展开列表按**首次出现序**合并同名工具（`bash × 3`），与模型发出顺序一致。
 */

import { countActivitySources, type ActivityCounts } from '@openAwork/shared';
import type { MobileToolCallSummary } from './chat-message-content.js';

/** 参与折叠统计/展开列表的工具（排除 `run_code` —— 它由 `RunCodeCard` 呈现）。 */
export function selectCollapsibleToolCalls(
  tools: readonly MobileToolCallSummary[],
): MobileToolCallSummary[] {
  return tools.filter((tool) => tool.toolName.trim().length > 0 && tool.toolName !== 'run_code');
}

/** 汇总移动端消息的活动计数（命令 / 编辑 / 思考 / 其他工具）。 */
export function summarizeMobileActivity(
  tools: readonly MobileToolCallSummary[],
  thoughtCount: number,
): ActivityCounts {
  return countActivitySources(selectCollapsibleToolCalls(tools), thoughtCount);
}

/** 展开列表的一项：同名工具合并计数（保持首次出现顺序）。 */
export interface MobileToolGroupEntry {
  toolName: string;
  count: number;
}

/** 按首次出现顺序合并同名工具，供展开态逐行渲染。 */
export function groupMobileToolNames(
  tools: readonly MobileToolCallSummary[],
): MobileToolGroupEntry[] {
  const order: string[] = [];
  const counts = new Map<string, number>();
  for (const tool of selectCollapsibleToolCalls(tools)) {
    const toolName = tool.toolName.trim();
    if (!counts.has(toolName)) order.push(toolName);
    counts.set(toolName, (counts.get(toolName) ?? 0) + 1);
  }
  return order.map((toolName) => ({ toolName, count: counts.get(toolName) ?? 0 }));
}
