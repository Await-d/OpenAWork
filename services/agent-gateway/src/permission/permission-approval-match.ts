/**
 * Approval-row scope matching for the permission gate.
 *
 * Mirrors opencode's `permission/index.ts` evaluate + always push semantics:
 *
 *   - Exact scope match always wins (covers the original
 *     `permission_requests` row inserted at ask time).
 *   - `'*'` stored scope is the wildcard escape hatch.
 *   - For `once` decisions we deliberately stop there. Opencode's "once"
 *     reply only satisfies the in-flight deferred without pushing patterns
 *     into the approved ruleset, and OpenAWork's `consumeOncePermission`
 *     marks the row consumed after a single use, so broad pattern matching
 *     would over-approve.
 *   - For `session` and `permanent` decisions we additionally treat the
 *     stored scope itself as a glob pattern (synthetic rows inserted on
 *     reply already store `ls *` etc. as scope) and walk through each
 *     pattern recorded in `always_json` (covers original rows that were
 *     persisted before synthetic-row backfill landed, so users on existing
 *     databases also stop seeing the same arity-prefix command re-prompt).
 */
import { wildcardMatch } from '@openAwork/agent-core';
import { collectScopeSegments, containsCommandSubstitution } from '../tools/bash-arity.js';
import { parsePermissionAlwaysJson, type PermissionDecision } from './permission-contract.js';

export interface PermissionApprovalCandidateRow {
  id: string;
  decision: PermissionDecision;
  scope: string;
  always_json: string | null;
}

export interface ApprovalScopeMatchOptions {
  /**
   * 只接受**完整 scope 精确相等**的批准，跳过 `'*'`、scope 自身作为 glob、
   * 以及 `always_json` 里的模式匹配。
   *
   * 唯一用途是命令替换（`$()` / 反引号）命令：它们的权限作用域锚定在字面命令串
   * 上，`echo *`（arity 模式）或历史遗留的 `bash: *` 永久授权会把
   * `echo $(rm -rf ~)` 一并放行，等于把「允许一个前缀」当成「允许任意子命令」。
   * 这类命令必须每一条都单独获批，因此只认「用户刚好批准了这条完整命令」。
   */
  exactOnly?: boolean;

  /**
   * 对**含命令替换**的 scope 关闭 `'*'` 这条「该工具任意调用」的逃生门。
   *
   * 那类命令的作用域锚定在字面命令串上，而 `'*'` 会把 `echo $(rm -rf ~)` 一并
   * 放行（历史上 `bash: *` 永久授权就这么放过了任意子命令）。
   *
   * **必须由调用方按工具给出**，不能在函数内部无条件自判：bash 的 scope 是命令串，
   * 只有 shell 执行类工具才传这个开关（`run_code` 不走这条分支：它的 scope 是
   * `run_code:<代码指纹>`，不会进入 shell 判据）。
   */
  denyWildcardForDynamicEvaluation?: boolean;
}

/**
 * 逐段覆盖判定：多语句命令**每一段**都要被某个 pattern 命中，整条才算覆盖。
 *
 * 为什么不能直接 `wildcardMatch(scope, pattern)`：`wildcardMatch` 的 `*` 带 `s`
 * 标记、会跨语句匹配，实测 `wildcardMatch('cd /tmp && rm -rf ~', 'cd *')` 为 `true`
 * ——「批准一个前缀」就等于「批准任意后续语句」。拆段之后，`cd *` 只能覆盖 `cd` 那段，
 * 插入 `rm -rf ~` 这种没批准过的语句会让整条重新询问。
 *
 * 单语句命令（含无法拆分的）走原来的整串匹配，行为与改动前完全一致。
 */
export function scopeCoveredByPatterns(scope: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false;
  // PTC（run_code）的 scope 是 `run_code:<整段代码指纹>`，不是 shell 命令。
  // 走 shell 拆段会被源码里的 `;` / `|` / 反引号切碎（或判定为不可拆解），
  // 导致 `run_code:*` 这条专属放宽档对大多数脚本匹配失败、批准了还重问。
  if (scope.startsWith('run_code:')) {
    return patterns.some((pattern) => wildcardMatch(scope, pattern));
  }
  // 段 = 顶层语句 + 每个命令替换的内层语句（递归）。内层段不能漏：
  // 少了它，`echo *` 会直接命中 `echo $(id)` 这一整串（单语句走整串通配），
  // 等于「批准一个前缀就批准任意子命令」。
  const segments = collectScopeSegments(scope);
  // `null` = 命令替换**结构无法拆解**（括号 / 反引号未闭合、嵌套过深）。
  // 此时任何前缀匹配都可能覆盖到未展开的内容，一律视为不覆盖——退回「只能按完整
  // 命令授权」。注意「替换全在单引号里」不在此列：当前层不展开，按普通语句处理
  // （与 `collectApprovalPatternGroups` 同一口径，否则会出现「候选给了、校验却
  // 判不覆盖」的永久重问）。
  if (segments === null) return false;
  if (segments.length <= 1) {
    return patterns.some((pattern) => wildcardMatch(scope, pattern));
  }
  return segments.every((segment) => patterns.some((pattern) => wildcardMatch(segment, pattern)));
}

export function approvalCoversScope(
  row: PermissionApprovalCandidateRow,
  scope: string,
  options: ApprovalScopeMatchOptions = {},
): boolean {
  if (row.scope === scope) return true;
  if (options.exactOnly) return false;
  if (row.scope === '*') {
    return !(
      options.denyWildcardForDynamicEvaluation === true && containsCommandSubstitution(scope)
    );
  }
  if (row.decision === 'once') return false;
  // `row.scope` 自身作为 glob：覆盖历史 synthetic 行（把 `ls *` 直接存成 scope）
  // 与用户手写的通配规则。多语句 scope 走逐段校验，因此这里不会跨段放大。
  if (scopeCoveredByPatterns(scope, [row.scope])) return true;
  const patterns = parsePermissionAlwaysJson(row.always_json);
  return scopeCoveredByPatterns(scope, patterns);
}
