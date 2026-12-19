export type PermissionRuleAction = 'allow' | 'ask' | 'deny';

export interface PermissionRuleRecord {
  permission: string;
  pattern: string;
  action: PermissionRuleAction;
}

export interface PermissionRulesOverview {
  rules: PermissionRuleRecord[];
  categoriesCount: number;
  workspaceRoot: string | null;
  workspaceRootFallback: boolean;
}

export type PermissionDecisionTone = 'success' | 'danger' | 'warning' | 'default';

export interface PermissionDecisionDisplay {
  label: string;
  tone: PermissionDecisionTone;
}

const RULE_ACTION_LABELS: Record<PermissionRuleAction, string> = {
  allow: '允许',
  ask: '询问',
  deny: '拒绝',
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isRuleAction(value: unknown): value is PermissionRuleAction {
  return value === 'allow' || value === 'ask' || value === 'deny';
}

/**
 * 归一化 GET /settings/permission-rules 的响应。
 *
 * 响应 `.rules` 里混有工作区规则与 durable grants，均统一为
 * `{ permission, pattern, action }`；PUT 必须整包回写，因此这里不保留未知字段，
 * 只留下服务端 schema 接受的三个字段。
 */
export function extractPermissionRules(payload: unknown): PermissionRulesOverview {
  const record = asRecord(payload);
  const rawRules = Array.isArray(record?.['rules']) ? record['rules'] : [];
  const rules: PermissionRuleRecord[] = [];
  for (const item of rawRules) {
    const rec = asRecord(item);
    if (!rec) continue;
    const permission = typeof rec['permission'] === 'string' ? rec['permission'].trim() : '';
    const pattern = typeof rec['pattern'] === 'string' ? rec['pattern'].trim() : '';
    const action = rec['action'];
    if (!permission || !pattern || !isRuleAction(action)) continue;
    rules.push({ action, pattern, permission });
  }
  const rawCategories = Array.isArray(record?.['categories']) ? record['categories'] : [];
  const workspaceRoot =
    typeof record?.['workspaceRoot'] === 'string' && record['workspaceRoot'].trim().length > 0
      ? record['workspaceRoot']
      : null;
  return {
    categoriesCount: rawCategories.length,
    rules,
    workspaceRoot,
    workspaceRootFallback: record?.['workspaceRootFallback'] === true,
  };
}

export function describePermissionRuleAction(action: PermissionRuleAction): string {
  return RULE_ACTION_LABELS[action];
}

export function nextPermissionRuleAction(action: PermissionRuleAction): PermissionRuleAction {
  if (action === 'allow') return 'ask';
  if (action === 'ask') return 'deny';
  return 'allow';
}

/** 循环切换某条规则的 action，返回新数组（不改动入参）。 */
export function cyclePermissionRuleAt(
  rules: PermissionRuleRecord[],
  index: number,
): PermissionRuleRecord[] {
  if (index < 0 || index >= rules.length) return rules.slice();
  return rules.map((rule, current) =>
    current === index ? { ...rule, action: nextPermissionRuleAction(rule.action) } : { ...rule },
  );
}

export function removePermissionRuleAt(
  rules: PermissionRuleRecord[],
  index: number,
): PermissionRuleRecord[] {
  return rules.filter((_, current) => current !== index);
}

export interface PermissionRuleDraft {
  permission: string;
  pattern: string;
  action: string;
}

export type PermissionRuleValidation =
  { ok: true; rule: PermissionRuleRecord } | { ok: false; error: string };

/**
 * 校验新增规则草稿：trim 后 permission / pattern 均不能为空，action 必须是网关
 * schema 接受的三种取值之一；同一 permission + pattern 已存在时拒绝重复添加。
 */
export function validatePermissionRuleInput(
  input: PermissionRuleDraft,
  existingRules: readonly PermissionRuleRecord[] = [],
): PermissionRuleValidation {
  const permission = input.permission.trim();
  const pattern = input.pattern.trim();
  if (permission.length === 0) {
    return { ok: false, error: '请输入权限名称（如 read / write / bash）' };
  }
  if (pattern.length === 0) {
    return { ok: false, error: '请输入匹配模式（如 src/*.ts 或 *）' };
  }
  if (!isRuleAction(input.action)) {
    return { ok: false, error: '请选择允许、询问或拒绝' };
  }
  if (existingRules.some((rule) => rule.permission === permission && rule.pattern === pattern)) {
    return { ok: false, error: `已存在「${permission} · ${pattern}」规则` };
  }
  return { ok: true, rule: { action: input.action, pattern, permission } };
}

/** 校验并追加一条规则，返回新数组且不修改入参。 */
export function addPermissionRule(
  existingRules: readonly PermissionRuleRecord[],
  input: PermissionRuleDraft,
):
  | { ok: true; rule: PermissionRuleRecord; rules: PermissionRuleRecord[] }
  | { ok: false; error: string } {
  const validation = validatePermissionRuleInput(input, existingRules);
  if (!validation.ok) return validation;
  return {
    ok: true,
    rule: validation.rule,
    rules: [...existingRules.map((rule) => ({ ...rule })), validation.rule],
  };
}

export const PERMISSION_RULES_INITIAL_LIMIT = 12;

export interface PermissionRuleDisplayEntry {
  index: number;
  rule: PermissionRuleRecord;
}

export interface PermissionRuleDisplayWindow {
  entries: PermissionRuleDisplayEntry[];
  hiddenCount: number;
  total: number;
}

/**
 * 按「初始仅渲染有限条、可展开全部」切分规则列表；每个条目保留原始下标，
 * 以便展开后循环切换 / 移除仍命中正确规则。
 */
export function selectVisiblePermissionRules(
  rules: readonly PermissionRuleRecord[],
  expanded: boolean,
  limit: number = PERMISSION_RULES_INITIAL_LIMIT,
): PermissionRuleDisplayWindow {
  const safeLimit = Number.isFinite(limit)
    ? Math.max(0, Math.floor(limit))
    : PERMISSION_RULES_INITIAL_LIMIT;
  const visibleCount = expanded ? rules.length : Math.min(rules.length, safeLimit);
  const entries: PermissionRuleDisplayEntry[] = [];
  for (let index = 0; index < visibleCount; index += 1) {
    const rule = rules[index];
    if (rule) entries.push({ index, rule: { ...rule } });
  }
  return {
    entries,
    hiddenCount: rules.length - entries.length,
    total: rules.length,
  };
}

/**
 * 构造 PUT /settings/permission-rules 载荷。
 *
 * GET 会宽容回退到默认工作区根；PUT 必须带上响应里的 `workspaceRoot`，
 * 否则保存会落到默认根而用户看不到变化。
 */
export function buildPermissionRulesPayload(
  rules: PermissionRuleRecord[],
  workspaceRoot: string | null,
): {
  rules: Array<{ permission: string; pattern: string; action: PermissionRuleAction }>;
  workspaceRoot?: string;
} {
  const payload: {
    rules: Array<{ permission: string; pattern: string; action: PermissionRuleAction }>;
    workspaceRoot?: string;
  } = {
    rules: rules.map((rule) => ({
      action: rule.action,
      pattern: rule.pattern,
      permission: rule.permission,
    })),
  };
  if (workspaceRoot && workspaceRoot.trim().length > 0) {
    payload.workspaceRoot = workspaceRoot;
  }
  return payload;
}

/** 把权限决策记录（once/session/permanent/reject）映射为可读文案与语气。 */
export function resolvePermissionDecisionDisplay(decision: unknown): PermissionDecisionDisplay {
  const raw = typeof decision === 'string' ? decision.trim() : '';
  const normalized = raw.toLowerCase();
  if (normalized === 'once' || normalized === 'approved' || normalized === 'approve') {
    return { label: normalized === 'once' ? '允许一次' : '已允许', tone: 'success' };
  }
  if (normalized === 'session') {
    return { label: '本会话允许', tone: 'success' };
  }
  if (normalized === 'permanent' || normalized === 'always') {
    return { label: '永久允许', tone: 'success' };
  }
  if (
    normalized === 'reject' ||
    normalized === 'rejected' ||
    normalized === 'deny' ||
    normalized === 'denied' ||
    raw.includes('拒绝')
  ) {
    return { label: '拒绝', tone: 'danger' };
  }
  if (normalized === 'pending' || normalized === 'ask') {
    return { label: '待确认', tone: 'warning' };
  }
  return { label: raw || '记录', tone: 'default' };
}
