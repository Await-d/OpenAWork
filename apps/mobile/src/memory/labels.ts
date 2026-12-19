import type {
  MemoryEntry,
  MemoryLifecycle,
  MemoryMaintenanceReport,
  MemoryProposalAction,
  MemoryProposalOrigin,
  MemoryProposalRelationKind,
  MemoryProposalStatus,
  MemoryRevisionOperation,
  MemoryRevisionOrigin,
  MemoryScope,
  MemoryScopeType,
} from '@openAwork/web-client';

/** 与移动端 StatusBadge 的 tone 取值保持一致（纯逻辑层不反向依赖组件）。 */
export type MemoryBadgeTone =
  'running' | 'draft' | 'done' | 'success' | 'warning' | 'danger' | 'muted';

export type MemoryTypeValue =
  'preference' | 'fact' | 'instruction' | 'project_context' | 'learned_pattern';

export const MEMORY_TYPE_VALUES: readonly MemoryTypeValue[] = [
  'preference',
  'fact',
  'instruction',
  'project_context',
  'learned_pattern',
];

export const MEMORY_TYPE_LABELS: Record<MemoryTypeValue, string> = {
  preference: '偏好',
  fact: '事实',
  instruction: '指令',
  project_context: '项目上下文',
  learned_pattern: '学习模式',
};

export const MEMORY_TYPE_OPTIONS: ReadonlyArray<{ value: MemoryTypeValue; label: string }> =
  MEMORY_TYPE_VALUES.map((value) => ({ value, label: MEMORY_TYPE_LABELS[value] }));

export const MEMORY_SOURCE_LABELS: Record<string, string> = {
  manual: '手动',
  auto_extracted: '自动提取',
  api: 'API',
};

export const MEMORY_SCOPE_LABELS: Record<MemoryScopeType, string> = {
  user: '个人',
  workspace: '项目',
  team: '团队',
  channel_chat: '渠道对话',
};

export const MEMORY_SCOPE_TYPE_OPTIONS: ReadonlyArray<{ value: MemoryScopeType; label: string }> = (
  ['user', 'workspace', 'team', 'channel_chat'] as const
).map((value) => ({
  value,
  label: MEMORY_SCOPE_LABELS[value],
}));

export const MEMORY_LIFECYCLE_LABELS: Record<MemoryLifecycle, string> = {
  active: '生效中',
  archived: '已归档',
  superseded: '已被取代',
};

export const MEMORY_CONFIRMATION_LABELS: Record<'manual' | 'proposal', string> = {
  manual: '手动确认',
  proposal: '提议确认',
};

export const PROPOSAL_ACTION_LABELS: Record<MemoryProposalAction, string> = {
  create: '新增',
  update: '修改',
  archive: '归档',
  restore: '恢复',
  merge: '合并',
  rule: '规则',
};

export const PROPOSAL_STATUS_LABELS: Record<MemoryProposalStatus, string> = {
  pending: '待确认',
  deferred: '候选池',
  applied: '已应用',
  rejected: '已拒绝',
  expired: '已过期',
  conflicted: '有冲突',
  cancelled: '已取消',
};

export const PROPOSAL_ORIGIN_LABELS: Record<MemoryProposalOrigin, string> = {
  auto_extract: '自动抽取',
  manual_extract: '手动抽取',
  tool: '工具',
  team_init: '团队初始化',
  maintenance: '周期整理',
  channel: '渠道',
  api: 'API',
};

export const RELATION_KIND_LABELS: Record<MemoryProposalRelationKind, string> = {
  duplicate: '重复',
  conflict: '冲突',
  supersedes: '将被取代',
};

export const REVISION_OPERATION_LABELS: Record<MemoryRevisionOperation, string> = {
  create: '新增',
  update: '修改',
  archive: '归档',
  restore: '恢复',
  merge: '合并',
  rollback: '回滚',
  rule: '规则',
};

export const REVISION_ORIGIN_LABELS: Record<MemoryRevisionOrigin, string> = {
  manual: '人工',
  periodic: '周期整理',
  proposal: '提议确认',
  channel: '渠道',
};

export const MAINTENANCE_KIND_LABELS: Record<string, string> = {
  daily_patrol: '每日巡检',
  weekly_semantic: '每周语义整理',
  monthly_review: '每月复盘',
};

const AUTO_APPLY_CAPABILITY_LABEL = '低风险整理自动应用';

function isMemoryTypeValue(value: string): value is MemoryTypeValue {
  return (MEMORY_TYPE_VALUES as readonly string[]).includes(value);
}

/** 记忆类型中文标签；未知值原样展示，避免出现空白。 */
export function memoryTypeLabel(value: string): string {
  if (isMemoryTypeValue(value)) {
    return MEMORY_TYPE_LABELS[value];
  }
  return value.trim().length > 0 ? value : '未知类型';
}

export function memorySourceLabel(value: string): string {
  return MEMORY_SOURCE_LABELS[value] ?? (value.trim().length > 0 ? value : '未知来源');
}

export function memoryLifecycleLabel(value: string | null | undefined): string | null {
  if (!value) return null;
  if (value === 'active' || value === 'archived' || value === 'superseded') {
    return MEMORY_LIFECYCLE_LABELS[value];
  }
  return value;
}

export function memoryLifecycleTone(value: string | null | undefined): MemoryBadgeTone {
  switch (value) {
    case 'active':
      return 'success';
    case 'archived':
      return 'muted';
    case 'superseded':
      return 'warning';
    default:
      return 'muted';
  }
}

export function memoryConfirmationLabel(value: string | null | undefined): string | null {
  if (value === 'manual') return MEMORY_CONFIRMATION_LABELS.manual;
  if (value === 'proposal') return MEMORY_CONFIRMATION_LABELS.proposal;
  return null;
}

export function proposalActionLabel(value: string): string {
  return PROPOSAL_ACTION_LABELS[value as MemoryProposalAction] ?? value;
}

export function proposalStatusLabel(value: string): string {
  return PROPOSAL_STATUS_LABELS[value as MemoryProposalStatus] ?? value;
}

export function proposalStatusTone(value: string): MemoryBadgeTone {
  switch (value) {
    case 'pending':
      return 'warning';
    case 'deferred':
      return 'draft';
    case 'applied':
      return 'success';
    case 'conflicted':
      return 'danger';
    case 'rejected':
      return 'danger';
    case 'expired':
    case 'cancelled':
      return 'muted';
    default:
      return 'muted';
  }
}

export function proposalOriginLabel(value: string): string {
  return PROPOSAL_ORIGIN_LABELS[value as MemoryProposalOrigin] ?? value;
}

export function relationKindLabel(value: string): string {
  return RELATION_KIND_LABELS[value as MemoryProposalRelationKind] ?? value;
}

export function revisionOperationLabel(value: string): string {
  return REVISION_OPERATION_LABELS[value as MemoryRevisionOperation] ?? value;
}

export function revisionOriginLabel(value: string): string {
  return REVISION_ORIGIN_LABELS[value as MemoryRevisionOrigin] ?? value;
}

export function maintenanceKindLabel(kind: string | null | undefined): string {
  if (!kind) return '周期整理';
  return MAINTENANCE_KIND_LABELS[kind] ?? '周期整理';
}

export function scopeTypeLabel(type: string): string {
  if (type === 'user' || type === 'workspace' || type === 'team' || type === 'channel_chat') {
    return MEMORY_SCOPE_LABELS[type];
  }
  return type;
}

export function describeScope(scope: MemoryScope | null | undefined): string {
  if (!scope) return '未指定作用域';
  const label = scopeTypeLabel(scope.type);
  const id = scope.id.trim();
  return id.length > 0 ? `${label} · ${id}` : label;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** ISO 时间 → 本地 `YYYY-MM-DD HH:mm`；空值显示占位符，非法值原样返回。 */
export function formatTimestamp(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}`;
}

const RELATIVE_UNITS: ReadonlyArray<{ limitMs: number; divisorMs: number; unit: string }> = [
  { limitMs: 60_000, divisorMs: 1_000, unit: '秒' },
  { limitMs: 3_600_000, divisorMs: 60_000, unit: '分钟' },
  { limitMs: 86_400_000, divisorMs: 3_600_000, unit: '小时' },
  { limitMs: 2_592_000_000, divisorMs: 86_400_000, unit: '天' },
  { limitMs: 31_536_000_000, divisorMs: 2_592_000_000, unit: '个月' },
];

/** 把 ISO 时间转成「3 小时后 / 2 天前」；空值返回「未设置」，非法输入原样返回。 */
export function formatRelativeTime(
  iso: string | null | undefined,
  now: number = Date.now(),
): string {
  if (!iso) return '未设置';
  const target = Date.parse(iso);
  if (Number.isNaN(target)) return iso;
  const delta = target - now;
  const suffix = delta < 0 ? '前' : '后';
  const absolute = Math.abs(delta);
  if (absolute < 45_000) return '刚刚';
  for (const entry of RELATIVE_UNITS) {
    if (absolute < entry.limitMs) {
      const value = Math.max(1, Math.round(absolute / entry.divisorMs));
      return `${String(value)}${entry.unit}${suffix}`;
    }
  }
  const years = Math.max(1, Math.round(absolute / 31_536_000_000));
  return `${String(years)}年${suffix}`;
}

export type ExpiryRisk = 'expired' | 'soon' | 'ok' | 'none';

export function getExpiryRisk(
  iso: string | null | undefined,
  now: number = Date.now(),
): ExpiryRisk {
  if (!iso) return 'none';
  const target = Date.parse(iso);
  if (Number.isNaN(target)) return 'none';
  const delta = target - now;
  if (delta <= 0) return 'expired';
  if (delta <= 86_400_000) return 'soon';
  return 'ok';
}

export function describeExpiryRisk(risk: ExpiryRisk): string {
  switch (risk) {
    case 'expired':
      return '已过期，确认时会失败';
    case 'soon':
      return '即将到期';
    case 'ok':
      return '在有效期内';
    default:
      return '无有效期限制';
  }
}

export function formatConfidence(confidence: number): string {
  if (!Number.isFinite(confidence)) return '—';
  const clamped = Math.min(1, Math.max(0, confidence));
  return `${String(Math.round(clamped * 100))}%`;
}

function toReportCount(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

/** 整理报告的「自动应用」说明；没有自动应用时返回 null（不渲染该行）。 */
export function describeAutoAppliedLine(
  report: MemoryMaintenanceReport | null | undefined,
): string | null {
  const autoApplied = toReportCount(report?.autoApplied);
  if (autoApplied === 0) return null;
  const created = toReportCount(report?.proposalsCreated);
  const shown = created > 0 ? Math.min(autoApplied, created) : autoApplied;
  const tail = `条已按「${AUTO_APPLY_CAPABILITY_LABEL}」直接生效（可在记忆历史中回滚）`;
  return created > 0
    ? `整理产出 ${String(created)} 条提议，其中 ${String(shown)} ${tail}`
    : `本次整理有 ${String(shown)} ${tail}`;
}

/** 版本快照摘要（用于历史列表，不直接倾倒整段 JSON）。 */
export function formatRevisionSnapshot(entry: MemoryEntry | null | undefined): string {
  if (!entry) return '不存在';
  const key = entry.key.trim().length > 0 ? entry.key : entry.id;
  const disabled = entry.enabled === false ? '（已停用）' : '';
  return `${key} = ${entry.value}${disabled}`;
}

/** 与后端 `isScopeOwnedByUser` 对 `channel_chat` 的校验保持一致。 */
export function isValidChannelChatScopeId(scopeId: string): boolean {
  return scopeId.startsWith('channel:') && scopeId.includes(':chat:');
}
