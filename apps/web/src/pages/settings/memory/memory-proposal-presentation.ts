/**
 * 记忆提议的纯展示逻辑：中文标签映射、版本排序、倾向判定。
 *
 * 刻意与 React 组件分离，既便于面板复用，也让「到期风险」「冲突倾向」这类判定
 * 可以在没有渲染层的条件下单独推理与测试。
 */

import type {
  MemoryProposalAction,
  MemoryProposalOrigin,
  MemoryProposalRelationKind,
  MemoryRevisionOperation,
  MemoryRevisionOrigin,
  MemoryScopeType,
} from '@openAwork/web-client';
import type { MemoryMaintenanceReport } from './memory-types.js';

/** 提议动作中文标签。 */
export const PROPOSAL_ACTION_LABELS: Record<MemoryProposalAction, string> = {
  create: '新增',
  update: '修改',
  archive: '归档',
  restore: '恢复',
  merge: '合并',
  rule: '规则',
};

/** 作用域中文标签。 */
export const SCOPE_TYPE_LABELS: Record<MemoryScopeType, string> = {
  user: '个人',
  workspace: '项目',
  team: '团队',
  channel_chat: '渠道对话',
};

/** 提议来源中文标签。 */
export const PROPOSAL_ORIGIN_LABELS: Record<MemoryProposalOrigin, string> = {
  auto_extract: '自动抽取',
  manual_extract: '手动抽取',
  tool: '工具',
  team_init: '团队初始化',
  maintenance: '周期整理',
  channel: '渠道',
  api: 'API',
};

/** 关系类型中文标签。 */
export const RELATION_KIND_LABELS: Record<MemoryProposalRelationKind, string> = {
  duplicate: '重复',
  conflict: '冲突',
  supersedes: '将被取代',
};

/** 版本操作中文标签。 */
export const REVISION_OPERATION_LABELS: Record<MemoryRevisionOperation, string> = {
  create: '新增',
  update: '修改',
  archive: '归档',
  restore: '恢复',
  merge: '合并',
  rollback: '回滚',
  rule: '规则',
};

/** 版本来源中文标签。 */
export const REVISION_ORIGIN_LABELS: Record<MemoryRevisionOrigin, string> = {
  manual: '人工',
  periodic: '周期整理',
  proposal: '提议确认',
  channel: '渠道',
};

/** 提议的汇总计数（整理报告用）。 */
export interface ProposalSummary {
  total: number;
  pending: number;
  duplicates: number;
  conflicts: number;
}

export function summarizeProposals(
  proposals: ReadonlyArray<{
    status?: string;
    relations?: ReadonlyArray<{ kind: MemoryProposalRelationKind }> | undefined;
  }>,
): ProposalSummary {
  let pending = 0;
  let duplicates = 0;
  let conflicts = 0;
  for (const proposal of proposals) {
    if (proposal.status === 'pending' || proposal.status === undefined) {
      pending += 1;
    }
    for (const relation of proposal.relations ?? []) {
      if (relation.kind === 'duplicate') {
        duplicates += 1;
      }
      if (relation.kind === 'conflict') {
        conflicts += 1;
      }
    }
  }
  return { total: proposals.length, pending, duplicates, conflicts };
}

/** 「低风险整理自动应用」的能力名（与设置页同名开关的文案保持一字不差）。 */
export const AUTO_APPLY_CAPABILITY_LABEL = '低风险整理自动应用';

/** 报告里的计数：非数字 / 负数 / NaN 一律按 0 处理，避免旧报告缺字段时渲染出 `undefined`。 */
function toReportCount(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

/**
 * 「自动应用条数」那一行的文案；`null` 表示不该渲染这一行。
 *
 * 三条判定：
 * ① `autoApplied` 缺失（历史报告没有这个字段）或为 0 时不渲染——为 0 时不打扰；
 * ② 文案必须说清 `autoApplied` 是 `proposalsCreated` 的**子集**（提议确实被创建了，
 *    只是随后立即被自动提交），所以优先用「整理产出 N 条提议，其中 M 条…」的句式，
 *    禁止写成「另外 M 条」（那会让人以为是待确认之外的额外产出，与事实相反）；
 * ③ 拿不到 `proposalsCreated`（老报告可能有 `autoApplied` 却没这个字段）时退化成
 *    自洽的单句，不留悬空的「其中」。
 */
export function describeAutoAppliedLine(
  report: MemoryMaintenanceReport | null | undefined,
): string | null {
  const autoApplied = toReportCount(report?.autoApplied);
  if (autoApplied === 0) {
    return null;
  }
  const created = toReportCount(report?.proposalsCreated);
  // 脏数据兜底：自动应用条数不可能超过本次创建的提议数，否则句子自相矛盾。
  const shown = created > 0 ? Math.min(autoApplied, created) : autoApplied;
  const tail = `条已按「${AUTO_APPLY_CAPABILITY_LABEL}」直接生效（可在记忆历史中回滚）`;
  return created > 0
    ? `整理产出 ${String(created)} 条提议，其中 ${String(shown)} ${tail}`
    : `本次整理有 ${String(shown)} ${tail}`;
}

const RELATIVE_UNITS: ReadonlyArray<{ limitMs: number; divisorMs: number; unit: string }> = [
  { limitMs: 60_000, divisorMs: 1_000, unit: '秒' },
  { limitMs: 3_600_000, divisorMs: 60_000, unit: '分钟' },
  { limitMs: 86_400_000, divisorMs: 3_600_000, unit: '小时' },
  { limitMs: 2_592_000_000, divisorMs: 86_400_000, unit: '天' },
  { limitMs: 31_536_000_000, divisorMs: 2_592_000_000, unit: '个月' },
];

/** 把 ISO 时间转成「剩 3 小时 / 2 天前」的相对时间。非法输入原样返回。 */
export function formatRelativeTime(iso: string | null, now: number = Date.now()): string {
  if (!iso) {
    return '未设置';
  }
  const target = Date.parse(iso);
  if (Number.isNaN(target)) {
    return iso;
  }
  const delta = target - now;
  const suffix = delta < 0 ? '前' : '后';
  const absolute = Math.abs(delta);
  if (absolute < 45_000) {
    return '刚刚';
  }
  for (const entry of RELATIVE_UNITS) {
    if (absolute < entry.limitMs) {
      const value = Math.max(1, Math.round(absolute / entry.divisorMs));
      return `${String(value)}${entry.unit}${suffix}`;
    }
  }
  const years = Math.max(1, Math.round(absolute / 31_536_000_000));
  return `${String(years)}年${suffix}`;
}

/** 到期风险档位：已过期 / 即将到期（24h 内）/ 安全 / 无期限。 */
export type ExpiryRisk = 'expired' | 'soon' | 'ok' | 'none';

export function getExpiryRisk(iso: string | null, now: number = Date.now()): ExpiryRisk {
  if (!iso) {
    return 'none';
  }
  const target = Date.parse(iso);
  if (Number.isNaN(target)) {
    return 'none';
  }
  const delta = target - now;
  if (delta <= 0) {
    return 'expired';
  }
  if (delta <= 86_400_000) {
    return 'soon';
  }
  return 'ok';
}

export function describeExpiry(risk: ExpiryRisk): string {
  switch (risk) {
    case 'expired':
      return '该提议已过期，确认时会失败，需重新发起。';
    case 'soon':
      return '该提议即将到期，请尽快确认。';
    case 'ok':
      return '在有效期内。';
    default:
      return '该提议无有效期限制。';
  }
}

/** 版本列表按变更序号降序（最新在前）。 */
export function sortRevisionsDescending<T extends { changeSeq: number; revision: number }>(
  revisions: readonly T[],
): T[] {
  return revisions.toSorted((a, b) => b.changeSeq - a.changeSeq || b.revision - a.revision);
}

/** 提议载荷摘要（key + value），用于列表与折叠展示。 */
export function describeProposalPayload(payload: {
  key?: string | undefined;
  value?: string | undefined;
  name?: string | undefined;
  body?: string | undefined;
}): { key: string; value: string } {
  return {
    key: payload.key ?? payload.name ?? '（未提供键）',
    value: payload.value ?? payload.body ?? '（未提供内容）',
  };
}
