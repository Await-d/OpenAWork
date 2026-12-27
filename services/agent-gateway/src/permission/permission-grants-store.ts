import { sqliteAll, sqliteRun } from '../infra/db.js';
import {
  approvalCoversScope,
  approvalRowsCoverScope,
  type ApprovalScopeMatchOptions,
} from './permission-approval-match.js';

export interface PermissionGrantRow {
  id: string;
  user_id: string;
  tool_name: string;
  scope: string;
  /**
   * 授权产生时所在的工作区根。
   *
   * **只用于对账归属**，不参与匹配：`findMatchingPermissionGrant` 仍按
   * `(user_id, tool_name, scope)` 跨工作区生效，因此用户的「永久允许」不会因为
   * 换工作区而失效。升级前写入的历史行为 `''`（未知来源），对账时一律跳过。
   */
  workspace_root: string;
}

export interface PermissionGrantRule {
  permission: string;
  pattern: string;
  action: 'allow' | 'deny' | 'ask';
}

/**
 * Insert (or refresh) a user-scoped permanent grant.
 *
 * Idempotent on `(user_id, tool_name, scope)` so re-approving the same pattern
 * never creates duplicates.
 *
 * `workspaceRoot` 只记录归属，不参与唯一键与匹配：同一 pattern 在另一个工作区被
 * 授予时复用同一行（`workspace_root` 保留首次来源），否则设置页在任一工作区保存
 * 规则都会把同行删掉、再让另一工作区重新申请。
 */
export function upsertPermissionGrant(input: {
  userId: string;
  toolName: string;
  scope: string;
  workspaceRoot?: string | null;
}): void {
  if (!input.userId || !input.toolName || !input.scope) return;
  const workspaceRoot = (input.workspaceRoot ?? '').trim();
  sqliteRun(
    `INSERT INTO permission_grants (id, user_id, tool_name, scope, workspace_root)
     VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?)
     ON CONFLICT(user_id, tool_name, scope) DO UPDATE SET
       updated_at = datetime('now'),
       workspace_root = CASE
         WHEN permission_grants.workspace_root = '' THEN excluded.workspace_root
         ELSE permission_grants.workspace_root
       END`,
    [input.userId, input.toolName, input.scope, workspaceRoot],
  );
}

export function listPermissionGrantsForTool(
  userId: string,
  toolName: string,
): PermissionGrantRow[] {
  return sqliteAll<PermissionGrantRow>(
    `SELECT id, user_id, tool_name, scope, workspace_root
       FROM permission_grants
      WHERE user_id = ? AND tool_name = ?`,
    [userId, toolName],
  );
}

export function listPermissionGrantsForUser(userId: string): PermissionGrantRow[] {
  return sqliteAll<PermissionGrantRow>(
    `SELECT id, user_id, tool_name, scope, workspace_root
       FROM permission_grants
      WHERE user_id = ?`,
    [userId],
  );
}

/**
 * Return the first user-scoped grant whose stored pattern covers `scope`.
 *
 * Reuses the shared `approvalCoversScope` wildcard semantics so grants behave
 * exactly like `permanent` approval rows (exact / `*` / arity globs).
 */
export function findMatchingPermissionGrant(
  userId: string,
  toolName: string,
  scope: string,
  options: ApprovalScopeMatchOptions = {},
): PermissionGrantRow | null {
  const grants = listPermissionGrantsForTool(userId, toolName);
  if (grants.length === 0) return null;
  const toRow = (grant: PermissionGrantRow) => ({
    id: grant.id,
    decision: 'permanent' as const,
    scope: grant.scope,
    always_json: null,
  });
  // 多语句命令的每段各存一条 grant（`journalctl --user *` / `grep -E *` / `tail *`），
  // 逐条判定时任何一条都覆盖不了整条命令 —— 必须合并起来按逐段口径判
  // （见 approvalRowsCoverScope 注释）。
  if (!approvalRowsCoverScope(grants.map(toRow), scope, options)) return null;
  return (
    grants.find((grant) => approvalCoversScope(toRow(grant), scope, options)) ?? grants[0] ?? null
  );
}

/**
 * Keep only the grants the user still wants **in this workspace**.
 *
 * 三条不可动口径：
 * 1. 只处理 `workspace_root` **精确等于**本次保存工作区的行——设置页的 rules 是
 *    某个工作区的文件，拿它去删别的工作区的授权，等于「保存一次就把另一边的永久
 *    授权清空」，回到那边每一条命令都要重新点一遍（本函数的原始缺陷）。
 * 2. `workspace_root = ''` 的历史行**一律跳过**：它们是升级前的数据，来源未知，
 *    删掉就是静默回收用户已批准的永久授权。
 * 3. Grants are never created here — permanent grants are only created by the
 *    permission reply flow.
 */
export function reconcilePermissionGrants(
  userId: string,
  rules: PermissionGrantRule[],
  workspaceRoot: string,
): void {
  const keep = new Set(
    rules
      .filter((rule) => rule.action === 'allow')
      .map((rule) => `${rule.permission}\u0000${rule.pattern}`),
  );
  const targetWorkspace = workspaceRoot.trim();
  for (const grant of listPermissionGrantsForUser(userId)) {
    if (grant.workspace_root === '') continue;
    if (grant.workspace_root !== targetWorkspace) continue;
    if (!keep.has(`${grant.tool_name}\u0000${grant.scope}`)) {
      sqliteRun(`DELETE FROM permission_grants WHERE id = ?`, [grant.id]);
    }
  }
}
