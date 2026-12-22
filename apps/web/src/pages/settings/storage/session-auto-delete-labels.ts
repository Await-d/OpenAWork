import type { SessionAutoDeleteSweepResult } from '@openAwork/web-client';

/** 跳过原因的展示顺序与中文说明（顺序 = 用户最可能关心的先后）。 */
export const SKIP_REASON_LABELS: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'treeNotExpired', label: '树内仍有会话未到期' },
  { key: 'treePinned', label: '树内有会话已置顶（固定）' },
  { key: 'treeNotIdle', label: '树内有会话仍在运行' },
  { key: 'treePendingInteraction', label: '树内有待审批或待回答' },
  { key: 'treeRuntimeThread', label: '树内有活跃运行线程' },
  { key: 'treeVanished', label: '扫描后已被手动删除' },
];

export interface SkipReasonRow {
  key: string;
  label: string;
  count: number;
}

/** 只保留有计数的跳过原因；全为 0 时返回空数组（面板据此不渲染这一节）。 */
export function buildSkipReasonRows(skipped: Record<string, number>): SkipReasonRow[] {
  const known = new Set(SKIP_REASON_LABELS.map((entry) => entry.key));
  const rows = SKIP_REASON_LABELS.map((entry) => ({
    key: entry.key,
    label: entry.label,
    count: skipped[entry.key] ?? 0,
  })).filter((row) => row.count > 0);
  // 网关新增了本端还不认识的跳过原因时照样展示，否则「扫了 200 个、删了 0 个、
  // 一个原因都不显示」会让人以为统计坏了。
  for (const [key, count] of Object.entries(skipped)) {
    if (known.has(key) || count <= 0) continue;
    rows.push({ key, label: key, count });
  }
  return rows;
}

export interface SweepSummary {
  /** 主结论：一行说清「删了多少」。 */
  headline: string;
  /** 副结论：扫描量与是否还有剩余。 */
  detail: string;
  /** 是否真的删了数据（决定用哪种语气渲染）。 */
  destructive: boolean;
}

export function summarizeSweepResult(result: SessionAutoDeleteSweepResult): SweepSummary {
  const roots = result.deletedRoots;
  const sessions = result.deletedSessions;
  const headline = result.dryRun
    ? roots === 0
      ? '没有符合条件的历史会话'
      : `将会删除 ${roots} 个会话树，共 ${sessions} 个会话`
    : roots === 0
      ? '没有符合条件的历史会话'
      : `已删除 ${roots} 个会话树，共 ${sessions} 个会话`;
  const scanned = `扫描了 ${result.scannedRoots} 个候选会话`;
  const detail = result.exhausted
    ? `${scanned}，已达到单轮上限，剩余部分留待下一轮。`
    : `${scanned}，已处理完当前候选集。`;
  return { headline, detail, destructive: !result.dryRun && roots > 0 };
}
