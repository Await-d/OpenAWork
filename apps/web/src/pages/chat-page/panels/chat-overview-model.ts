/**
 * 会话面板（概览 / 历史）共用的纯数据模型与格式化函数。
 *
 * 这里只放无副作用、无 React 依赖的纯函数：概览组件（`chat-overview-tab-content.tsx`）
 * 与历史组件（`right-panel-sections.tsx` 的 `ChatHistoryTabContent`）共享同一份压缩 /
 * 流式诊断 / 待办分栏规则，避免两处措辞与判定漂移。
 */

import type { CompactionTokenEstimate, UpstreamStreamSummary } from '@openAwork/shared';
// 失败原因的标签表在 components 层（状态条也要用）；这里 import 后原样 re-export，
// 保持既有导入面不变，同时避免 components → pages 的反向依赖。
import {
  formatCompactionFailureReason,
  type CompactionFailureReason,
} from '../../../components/conversation-runtime/messages/compaction-failure.js';
export { formatCompactionFailureReason, type CompactionFailureReason };

/** 待办条目：会话待办本身 + 分栏标记（主待办 / 临时待办）。 */
export interface SessionTodoItem {
  content: string;
  lane?: 'main' | 'temp';
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
  priority: 'high' | 'medium' | 'low';
}

export interface CompactionItem {
  id: string;
  summary: string;
  trigger: 'manual' | 'automatic';
  phase?: 'started' | 'completed' | 'failed';
  occurredAt: number;
  compactedMessages?: number;
  representedMessages?: number;
  historyTokenEstimate?: CompactionTokenEstimate;
  cause?: 'manual' | 'usage_overflow' | 'provider_overflow' | 'proactive_near_overflow';
  strategy?: 'runtime_replace' | 'summary_only' | 'replay' | 'synthetic_continue';
  /**
   * 失败原因分类（仅 `phase === 'failed'` 时由网关下发）。
   * 标签表与网关 `compaction-failure-reason.ts` 同口径；客户端只负责展示，
   * **不要**在这里重新对 `summary` 做正则分类（两份规则会漂移）。
   */
  failureReason?: CompactionFailureReason;
}

export interface UpstreamSummaryItem {
  id: string;
  occurredAt: number;
  requestId?: string;
  runId?: string;
  summary: UpstreamStreamSummary;
}

export interface UpstreamSummaryRequestGroup {
  key: string;
  label: string;
  items: UpstreamSummaryItem[];
}

export interface UpstreamSummaryGroupCounts {
  errorCount: number;
  stalledCount: number;
  toolCount: number;
}

export function splitSessionTodosByLane(sessionTodos: SessionTodoItem[]): {
  mainTodos: SessionTodoItem[];
  tempTodos: SessionTodoItem[];
} {
  return {
    mainTodos: sessionTodos.filter((todo) => todo.lane !== 'temp'),
    tempTodos: sessionTodos.filter((todo) => todo.lane === 'temp'),
  };
}

export function formatCompactionShortLabel(item: CompactionItem): string {
  const triggerLabel = item.trigger === 'manual' ? '手动' : '自动';
  if (item.phase === 'failed') {
    const reasonLabel = formatCompactionFailureReason(item.failureReason);
    // 有原因就带上（「自动 · 压缩失败 · 上游不可用」）：用户不用点开铃铛也知道该等还是该换。
    return reasonLabel
      ? `${triggerLabel} · 压缩失败 · ${reasonLabel}`
      : `${triggerLabel} · 压缩失败`;
  }
  if (item.phase === 'started') {
    return `${triggerLabel} · 压缩中`;
  }
  if (typeof item.representedMessages === 'number' && item.representedMessages > 0) {
    return `${triggerLabel} · 摘要覆盖 ${item.representedMessages} 条`;
  }
  if (typeof item.compactedMessages === 'number' && item.compactedMessages > 0) {
    return `${triggerLabel} · 压缩 ${item.compactedMessages} 条`;
  }
  return `${triggerLabel} · 已压缩历史`;
}

export function formatCompactionHistoryEstimate(item: CompactionItem): string | null {
  if (item.phase !== 'completed' || !item.historyTokenEstimate) return null;
  const { before, after } = item.historyTokenEstimate;
  if (!Number.isSafeInteger(before) || before < 0 || !Number.isSafeInteger(after) || after < 0) {
    return null;
  }
  const transition = `会话历史估算：${before.toLocaleString()} → ${after.toLocaleString()} token`;
  const saved = before - after;
  if (saved === 0) return `${transition} · 无变化`;
  if (saved < 0) return `${transition} · 增加 ${(-saved).toLocaleString()} token`;
  const percent = (saved / before) * 100;
  const label = percent < 1 ? '不到 1%' : `约 ${Math.round(percent)}%`;
  return `${transition} · 释放 ${saved.toLocaleString()} token（${label}）`;
}

export function formatCompactionCauseLabel(
  cause: CompactionItem['cause'],
  strategy: CompactionItem['strategy'],
): string | null {
  const causeLabel =
    cause === 'usage_overflow'
      ? '达到上下文上限'
      : cause === 'provider_overflow'
        ? '上游窗口溢出'
        : cause === 'proactive_near_overflow'
          ? '接近上限提前压缩'
          : cause === 'manual'
            ? '手动触发'
            : null;
  const strategyLabel =
    strategy === 'summary_only'
      ? '仅保留摘要'
      : strategy === 'replay'
        ? '按回放尾部保留'
        : strategy === 'synthetic_continue'
          ? '续写模式'
          : strategy === 'runtime_replace'
            ? '运行态替换'
            : null;
  if (causeLabel && strategyLabel) {
    return `${causeLabel} · ${strategyLabel}`;
  }
  return causeLabel ?? strategyLabel;
}

export function formatContextCompactionHint(
  latestCompaction: CompactionItem | null,
  estimated: boolean,
): string {
  if (!latestCompaction) {
    return estimated
      ? '当前值基于前端窗口估算；本轮尚未发生上下文压缩。'
      : '当前会话尚未发生上下文压缩，历史会按原始顺序参与发送。';
  }

  if (latestCompaction.phase === 'failed') {
    const reasonLabel = formatCompactionFailureReason(latestCompaction.failureReason);
    return reasonLabel
      ? `最近一次压缩未完成（${reasonLabel}）；当前上下文仍可能接近上限。`
      : '最近一次压缩未完成；当前上下文仍可能接近上限。';
  }

  if (latestCompaction.phase === 'started') {
    return '最近一次压缩仍在进行中，发送窗口会在完成后更新。';
  }

  return (
    formatCompactionCauseLabel(latestCompaction.cause, latestCompaction.strategy) ??
    formatCompactionShortLabel(latestCompaction)
  );
}

export function formatUpstreamSummaryStatusLabel(summary: UpstreamStreamSummary): string {
  if (summary.stopReason === 'end_turn') return '正常结束';
  if (summary.stopReason === 'tool_use') return '等待工具';
  if (summary.stopReason === 'max_tokens') return '达到上限';
  if (summary.stopReason === 'cancelled') return '已停止';
  if (summary.stopReason === 'tool_permission') return '等待权限';
  return '上游错误';
}

export function formatUpstreamSummaryMetricLine(summary: UpstreamStreamSummary): string {
  const suffix = summary.stalled
    ? ' · stalled'
    : summary.sawError
      ? ' · error'
      : summary.sawDone
        ? ' · done'
        : '';
  return `文本 ${summary.textDeltaCount} / 思考 ${summary.reasoningDeltaCount} / 工具 ${summary.toolCallDeltaCount}${suffix}`;
}

export function groupUpstreamSummariesByRequest(
  items: UpstreamSummaryItem[],
): UpstreamSummaryRequestGroup[] {
  const groups = new Map<string, UpstreamSummaryRequestGroup>();
  for (const item of items) {
    const requestId = item.requestId?.trim();
    const runId = item.runId?.trim();
    const key = requestId ? `request:${requestId}` : runId ? `run:${runId}` : `orphan:${item.id}`;
    const label = requestId ? `请求 ${requestId}` : runId ? `运行 ${runId}` : '未绑定请求';
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(item);
      continue;
    }
    groups.set(key, { key, label, items: [item] });
  }
  return Array.from(groups.values());
}

export function findUpstreamSummaryGroupByKey(
  items: UpstreamSummaryItem[],
  key: string,
): UpstreamSummaryRequestGroup | null {
  return groupUpstreamSummariesByRequest(items).find((group) => group.key === key) ?? null;
}

export function summarizeUpstreamSummaryGroupCounts(
  group: UpstreamSummaryRequestGroup,
): UpstreamSummaryGroupCounts {
  return group.items.reduce<UpstreamSummaryGroupCounts>(
    (acc, item) => ({
      errorCount:
        acc.errorCount + (item.summary.sawError || item.summary.stopReason === 'error' ? 1 : 0),
      stalledCount: acc.stalledCount + (item.summary.stalled ? 1 : 0),
      toolCount:
        acc.toolCount +
        (item.summary.stopReason === 'tool_use' || item.summary.toolCallDeltaCount > 0 ? 1 : 0),
    }),
    { errorCount: 0, stalledCount: 0, toolCount: 0 },
  );
}

export function formatUpstreamSummaryGroupHeadline(group: UpstreamSummaryRequestGroup): string {
  const counts = summarizeUpstreamSummaryGroupCounts(group);
  return `${group.items.length} 条 · 错误 ${counts.errorCount} / 卡住 ${counts.stalledCount} / 工具 ${counts.toolCount}`;
}

export function buildUpstreamSummaryGroupContextText(
  group: UpstreamSummaryRequestGroup,
  limit = 3,
): string {
  const recentItems = group.items.slice(0, Math.max(0, limit));
  const lines = [group.label, formatUpstreamSummaryGroupHeadline(group)];

  if (recentItems.length > 0) {
    lines.push('最近诊断');
    lines.push(
      ...recentItems.map((item, index) => {
        const timeLabel = new Date(item.occurredAt).toLocaleTimeString('zh-CN', {
          hour12: false,
        });
        return `${index + 1}. ${formatUpstreamSummaryStatusLabel(item.summary)} · ${formatUpstreamSummaryMetricLine(item.summary)} · ${timeLabel}${item.runId ? ` · ${item.runId}` : ''}`;
      }),
    );
  }

  return lines.join('\n');
}
