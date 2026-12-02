/**
 * 执行过程段的一行摘要 —— 折叠头显示的那句话。
 *
 * 目标是在**一行**里说清「这段里发生了什么」，让用户不必展开就能判断
 * 要不要细看：思考了多久、跑了几次命令、读了几个文件、有没有失败。
 *
 * ## 与 `naturalLanguageGroupSummary` 的关系
 *
 * 工具桶的中文文案直接复用它（`读取了 N 个文件` / `运行了 N 次命令` / …），
 * 不另写一套词表——两处文案分叉会让折叠头与展开后的 pill 说的不是同一件事。
 *
 * ## 上限
 *
 * 最多列 3 个工具桶，其余合并成「等 N 类操作」。移动端 375px 下超过这个长度
 * 就只剩省略号了，列全也读不到。
 */

import type { AssistantTraceToolCall } from '@openAwork/shared';
import { formatReasoningDuration } from '../assistant/assistant-reasoning-block.helpers.js';
import { resolveGroupKey } from '../tool-call/shared/group-consecutive-tools.js';
import { naturalLanguageGroupSummary } from '../tool-call/shared/natural-language-summary.js';
import {
  hasForcedVisibleProcessItem,
  type ExecutionProcessItem,
} from './group-execution-segments.js';

/** 折叠头最多列出的工具桶数量。 */
const MAX_TOOL_BUCKETS = 3;

export interface ExecutionSegmentSummary {
  /** 折叠头主文案（不含失败 / 进行中标记，那些由组件独立渲染）。 */
  text: string;
  /** 段内失败的工具调用数（>0 时折叠头标红）。 */
  errorCount: number;
  /** 段内是否仍有运行中 / 待审批的过程项。 */
  active: boolean;
}

/**
 * 工具名 → 摘要桶键。
 *
 * `resolveGroupKey` 只覆盖「可分组」的工具（read / bash / mcp / lsp / …），
 * 其余（`generate_image`、`computer_use`、`agent_manage` …）统一归到 `other`：
 * 每个未覆盖工具各占一个桶会让折叠头出现一串重复的「调用了 1 次工具」。
 */
function resolveSummaryBucketKey(toolName: string, kind?: AssistantTraceToolCall['kind']): string {
  return resolveGroupKey(toolName, kind) ?? 'other';
}

/** 单个工具调用是否失败。 */
function isFailedToolCall(call: { isError?: boolean; status?: string }): boolean {
  return call.isError === true || call.status === 'failed';
}

/**
 * 汇总思考总时长（毫秒）。任一思考块缺少有效的起止时间时返回 `undefined`
 * ——此时摘要只写「思考」而不写具体秒数，避免报一个偏小的假时长。
 */
function sumReasoningDuration(items: readonly ExecutionProcessItem[]): number | undefined {
  let total = 0;
  let sawReasoning = false;
  for (const item of items) {
    if (item.type !== 'reasoning') continue;
    sawReasoning = true;
    const { startedAt, endedAt } = item.part;
    if (typeof startedAt !== 'number' || typeof endedAt !== 'number' || endedAt < startedAt) {
      return undefined;
    }
    total += endedAt - startedAt;
  }
  return sawReasoning ? total : undefined;
}

/**
 * 生成折叠头摘要。
 *
 * 例：
 * - `思考 12.3s · 运行了 5 次命令 · 读取了 3 个文件`
 * - `读取了 2 个文件`
 * - `思考`（只有思考、没有有效时长）
 * - `2 条记录`（只有事件行）
 */
export function summarizeExecutionSegment(
  items: readonly ExecutionProcessItem[],
): ExecutionSegmentSummary {
  const parts: string[] = [];

  // ── 思考 ──────────────────────────────────────────────
  const hasReasoning = items.some((item) => item.type === 'reasoning');
  if (hasReasoning) {
    const duration = formatReasoningDuration(sumReasoningDuration(items));
    parts.push(duration ? `思考 ${duration}` : '思考');
  }

  // ── 工具（按出现顺序保序计数）──────────────────────────
  const buckets = new Map<string, number>();
  let errorCount = 0;
  let toolCount = 0;

  for (const item of items) {
    if (item.type === 'tool-single') {
      const key = resolveSummaryBucketKey(item.part.toolName, item.part.kind);
      buckets.set(key, (buckets.get(key) ?? 0) + 1);
      toolCount += 1;
      if (isFailedToolCall(item.part)) errorCount += 1;
      continue;
    }
    if (item.type === 'tool-group') {
      buckets.set(item.groupKey, (buckets.get(item.groupKey) ?? 0) + item.calls.length);
      toolCount += item.calls.length;
      for (const call of item.calls) {
        if (isFailedToolCall(call)) errorCount += 1;
      }
    }
  }

  const bucketEntries = [...buckets.entries()];
  for (const [key, count] of bucketEntries.slice(0, MAX_TOOL_BUCKETS)) {
    parts.push(naturalLanguageGroupSummary(key, count));
  }
  if (bucketEntries.length > MAX_TOOL_BUCKETS) {
    parts.push(`等 ${bucketEntries.length - MAX_TOOL_BUCKETS} 类操作`);
  }

  // ── 兜底：只有事件行 ───────────────────────────────────
  if (parts.length === 0) {
    const eventCount = items.filter((item) => item.type === 'event').length;
    if (eventCount > 0) {
      parts.push(`${eventCount} 条记录`);
    } else if (toolCount === 0) {
      // 空段不应发生（聚合层不会产出），但脏数据下也别渲染出空折叠头。
      parts.push('执行过程');
    }
  }

  return {
    text: parts.join(' · '),
    errorCount,
    active: hasForcedVisibleProcessItem(items),
  };
}
