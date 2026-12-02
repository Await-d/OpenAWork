/**
 * 压缩失败原因的展示映射（纯函数，零依赖）。
 *
 * 放在 `components/conversation-runtime/messages/` 而不是 `pages/chat-page/panels/`：
 * 状态条（`views/session-run-state-bar.tsx`）与概览（pages 层的面板）都要用这份标签，
 * 而 components 层**不得反向依赖 pages 层**——那会让状态条无法独立复用 / 测试，也会在
 * pages 目录调整时静默破坏组件。
 *
 * 分类规则本身只在网关（`compaction/compaction-failure-reason.ts`）；这里只做「枚举 →
 * 中文短标签」，**不要**在这里对错误文案做正则（两份规则必然漂移）。
 */

export type CompactionFailureReason =
  'upstream_unavailable' | 'prompt_too_long' | 'empty_summary' | 'unknown';

export const COMPACTION_FAILURE_REASON_LABELS: Record<CompactionFailureReason, string> = {
  upstream_unavailable: '上游不可用',
  prompt_too_long: '压缩请求过长',
  empty_summary: '空摘要',
  unknown: '未知原因',
};

/** 失败原因的中文短标签；缺失时返回 null，让调用方保留原「压缩失败」文案。 */
export function formatCompactionFailureReason(
  reason: CompactionFailureReason | undefined,
): string | null {
  return reason ? COMPACTION_FAILURE_REASON_LABELS[reason] : null;
}
