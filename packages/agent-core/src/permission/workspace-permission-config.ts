import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GrantedPermission } from './index.js';
import { ALLOW_BY_DEFAULT_TOOL_NAMES, TOOL_TO_PERMISSION_CATEGORY } from './tool-category-map.js';

export const WORKSPACE_PERMISSION_FILE = '.openawork.permissions.json';

export type WorkspacePermissionAction = 'allow' | 'deny' | 'ask';

export interface WorkspacePermissionRule {
  permission: string;
  pattern: string;
  action: WorkspacePermissionAction;
}

export interface WorkspacePermissionConfig {
  permanentGrants?: GrantedPermission[];
  rules?: WorkspacePermissionRule[];
}

export function wildcardMatch(str: string, pattern: string): boolean {
  const normalizedStr = (str || '').replaceAll('\\', '/');
  const normalizedPattern = (pattern || '').replaceAll('\\', '/');

  let escaped = normalizedPattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');

  if (escaped.endsWith(' .*')) {
    escaped = `${escaped.slice(0, -3)}( .*)?`;
  }

  return new RegExp(`^${escaped}$`, 's').test(normalizedStr);
}

export function evaluateWorkspacePermissionRules(
  permission: string,
  pattern: string,
  ...rulesets: WorkspacePermissionRule[][]
): WorkspacePermissionRule {
  const rules = rulesets.flat();
  let match: WorkspacePermissionRule | undefined;
  for (const rule of rules) {
    if (wildcardMatch(permission, rule.permission) && wildcardMatch(pattern, rule.pattern)) {
      match = rule;
    }
  }
  return match ?? { action: 'ask', permission, pattern: '*' };
}

export function loadWorkspacePermissionConfig(workspaceRoot: string): WorkspacePermissionConfig {
  const filePath = join(workspaceRoot, WORKSPACE_PERMISSION_FILE);
  if (!existsSync(filePath)) {
    return {};
  }
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as WorkspacePermissionConfig;
  } catch {
    return {};
  }
}

export function writeWorkspacePermissionConfig(
  workspaceRoot: string,
  value: WorkspacePermissionConfig,
): void {
  writeFileSync(
    join(workspaceRoot, WORKSPACE_PERMISSION_FILE),
    JSON.stringify(value, null, 2),
    'utf8',
  );
}

export function listEffectiveWorkspacePermissionRules(
  config: WorkspacePermissionConfig,
): WorkspacePermissionRule[] {
  const legacyRules = (config.permanentGrants ?? [])
    .filter((grant) => grant.decision === 'permanent')
    .map((grant) => ({
      permission: grant.toolName,
      pattern: grant.scope,
      action: 'allow' as const,
    }));

  return dedupeWorkspacePermissionRules([...legacyRules, ...(config.rules ?? [])]);
}

export function loadWorkspacePermissionRules(workspaceRoot: string): WorkspacePermissionRule[] {
  return listEffectiveWorkspacePermissionRules(loadWorkspacePermissionConfig(workspaceRoot));
}

export function resolveWorkspacePermissionAction(
  toolName: string,
  scope: string,
  rules: WorkspacePermissionRule[],
): WorkspacePermissionAction {
  if (rules.length === 0) {
    return 'ask';
  }
  return evaluateWorkspacePermissionRules(toolName, scope, rules).action;
}

export function hasWorkspacePersistentPermission(
  config: WorkspacePermissionConfig,
  toolName: string,
  scope: string,
): boolean {
  return (
    resolveWorkspacePermissionAction(
      toolName,
      scope,
      listEffectiveWorkspacePermissionRules(config),
    ) === 'allow'
  );
}

export function upsertWorkspacePermanentPermission(
  config: WorkspacePermissionConfig,
  input: {
    /** @deprecated Kept for backwards compat with callers; ignored. */
    grantedAt?: number;
    scope: string;
    toolName: string;
  },
): WorkspacePermissionConfig {
  // Permanent grants are stored exclusively in `rules` so the settings
  // panel (which reads/writes `rules`) is the single source of truth.
  // Legacy `permanentGrants` entries from older config files are still
  // honoured via `listEffectiveWorkspacePermissionRules`, and are
  // migrated to `rules` (and the legacy array cleared) the first time
  // the user saves the settings page — see the PUT
  // `/settings/permission-rules` handler.
  void input.grantedAt;
  const rules = [...(config.rules ?? [])];

  const hasRule = rules.some(
    (rule) =>
      rule.permission === input.toolName && rule.pattern === input.scope && rule.action === 'allow',
  );
  if (!hasRule) {
    rules.push({
      permission: input.toolName,
      pattern: input.scope,
      action: 'allow',
    });
  }

  return { ...config, rules };
}

export { PERMISSION_CATEGORIES, type PermissionCategoryMeta } from './permission-categories.js';

/** Map a tool name to its permission category (like opencode's ctx.ask permission field). */
export function resolvePermissionCategory(toolName: string): string {
  const mapped = TOOL_TO_PERMISSION_CATEGORY[toolName];
  if (mapped !== undefined) return mapped;
  if (toolName.startsWith('custom_')) return 'custom';
  // 安全不变量（fail-closed）：未映射工具一律返回 'custom'（默认 ask）。
  // 历史实现返回原始工具名，而 DEFAULT_PERMISSION_RULES 的首条通配符 allow 会
  // 匹配任意 category，导致任何漏注册的工具（如 run_bash_in_background）在
  // ask 档位下静默免审批。只有 ALLOW_BY_DEFAULT_TOOL_NAMES 显式枚举的只读/
  // 会话状态类工具保留“原始工具名”路径（它们同样只命中通配符 allow）。
  if (ALLOW_BY_DEFAULT_TOOL_NAMES.has(toolName)) return toolName;
  // 兜底改用独立值 `unclassified`，不再复用 `custom`：
  //   - `custom` 是**已登记**的「其他类工具」，用户可以对它整体 allow；
  //   - 未登记工具必须 fail-closed（默认 ask），且不该被那份 allow 顺带覆盖。
  // 两者共用一个名字时，今天为某个 custom 工具加的 allow 会在明天把新工具一起放行。
  //
  // `unclassified` 刻意**不**写进 `PERMISSION_CATEGORIES`：它不出现在规则面板里，
  // 用户无法对它整体授权 —— 这是「兜底不可被批量放行」的落点。
  return 'unclassified';
}

function dedupeWorkspacePermissionRules(
  rules: WorkspacePermissionRule[],
): WorkspacePermissionRule[] {
  const deduped = new Map<string, WorkspacePermissionRule>();
  for (const rule of rules) {
    deduped.set(`${rule.permission}\u0000${rule.pattern}\u0000${rule.action}`, rule);
  }
  return [...deduped.values()];
}
