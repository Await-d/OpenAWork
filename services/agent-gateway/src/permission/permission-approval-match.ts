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
/**
 * PTC（`run_code`）scope 的两种形态：
 *
 *   - 历史 / 当前精确档：`run_code:<整段代码的 sha256>`（无工具集合信息）
 *   - 中间档（按本次用到的工具集合放宽）：`run_code:tools-<排序后的工具名逗号拼接>`
 *
 * 中间档的语义是「后续脚本用到的工具**全部落在**这组工具里才自动放行」。
 * 与 bash 的 `echo *` 不同，`*` 通配会把未批准的新工具一起放进来，因此这里不用
 * 通配、而是按集合包含关系判定（`<新脚本工具集> ⊆ <已批准工具集>`）。
 */
export const CODE_EXEC_TOOLSET_PREFIX = 'run_code:tools-';

export interface CodeExecScopeParts {
  /** 精确档的代码指纹；中间档 / 未携带时为 `undefined`。 */
  codeHash?: string;
  /** 中间档批准的工具集合（已排序去重）；精确档 / 未携带时为 `undefined`。 */
  tools?: string[];
}

/**
 * 解析 PTC scope；不是 `run_code:` scope 时返回 `null`。
 *
 * scope 的三段形态（工具集合用于中间档匹配，不改变精确指纹的语义）：
 *
 *   - `run_code:<sha256>`                     — 只带代码指纹（旧行 / 旧事件）
 *   - `run_code:<sha256>|tools-a,b`            — 精确指纹 + 本次脚本用到的工具集合
 *   - `run_code:tools-a,b`                     — 中间档批准模式（没有指纹）
 *
 * 中间档工具集合为空（`run_code:tools-`）时返回 `{ tools: [] }`：匹配层据此
 * **不会**覆盖任何脚本（空集不包含任何脚本）。
 */
export function parseCodeExecScope(scope: string): CodeExecScopeParts | null {
  if (!scope.startsWith('run_code:')) return null;
  const rest = scope.slice('run_code:'.length);
  if (rest.startsWith('tools-')) {
    return { tools: splitCodeExecTools(rest.slice('tools-'.length)) };
  }
  const separator = rest.indexOf('|tools-');
  if (separator === -1) {
    return { codeHash: rest };
  }
  return {
    codeHash: rest.slice(0, separator),
    tools: splitCodeExecTools(rest.slice(separator + '|tools-'.length)),
  };
}

/** 把本次脚本的工具集合附加到精确指纹 scope 上（无工具时原样返回）。 */
export function withCodeExecToolset(scope: string, tools: readonly string[]): string {
  if (!scope.startsWith('run_code:') || scope.includes('|tools-')) return scope;
  const normalized = normalizeCodeExecTools(tools);
  if (normalized.length === 0) return scope;
  return `${scope}|tools-${normalized.join(',')}`;
}

/** 中间档的标准写法（工具名排序去重，便于匹配与幂等落库）。 */
export function formatCodeExecToolsetScope(tools: readonly string[]): string {
  const normalized = normalizeCodeExecTools(tools);
  return `${CODE_EXEC_TOOLSET_PREFIX}${normalized.join(',')}`;
}

/** 工具名归一：去空白、去重、升序（与 `scanCodeSubCalls` 的 `names` 排序同口径）。 */
export function normalizeCodeExecTools(tools: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const tool of tools) {
    const name = tool.trim();
    if (name.length === 0 || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  result.sort((left, right) => left.localeCompare(right));
  return result;
}

function splitCodeExecTools(raw: string): string[] {
  return normalizeCodeExecTools(raw.split(','));
}

/**
 * 中间档覆盖判定：待判脚本的**全部**工具都在已批准集合里才算覆盖。
 *
 * 空集合不覆盖任何脚本——宁可多问一次，也不能把「没扫到工具」当成「任意工具」。
 */
export function codeExecToolsetCovers(
  approvedTools: readonly string[],
  usedTools: readonly string[],
): boolean {
  if (approvedTools.length === 0) return false;
  const approved = new Set(approvedTools);
  return usedTools.every((tool) => approved.has(tool));
}

export function scopeCoveredByPatterns(scope: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false;
  // PTC（run_code）的 scope 是 `run_code:<整段代码指纹>`，不是 shell 命令。
  // 走 shell 拆段会被源码里的 `;` / `|` / 反引号切碎（或判定为不可拆解），
  // 导致 `run_code:*` 这条专属放宽档对大多数脚本匹配失败、批准了还重问。
  if (scope.startsWith('run_code:')) {
    const scopeParts = parseCodeExecScope(scope);
    return patterns.some((pattern) => {
      // 中间档：`run_code:tools-a,b` 只覆盖工具集为子集的脚本。
      if (pattern.startsWith(CODE_EXEC_TOOLSET_PREFIX)) {
        const patternParts = parseCodeExecScope(pattern);
        if (!patternParts?.tools || !scopeParts?.tools) return false;
        return codeExecToolsetCovers(patternParts.tools, scopeParts.tools);
      }
      // 精确指纹：允许 `run_code:<hash>` 命中带 `|tools-…` 后缀的同指纹 scope。
      if (pattern.startsWith('run_code:') && scopeParts?.codeHash !== undefined) {
        const patternParts = parseCodeExecScope(pattern);
        if (patternParts?.codeHash === scopeParts.codeHash) return true;
      }
      return wildcardMatch(scope, pattern);
    });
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

/**
 * 多条批准行（或授权）**合并**覆盖判定。
 *
 * 多语句命令（`a | b` / `a && b`）的放宽档是「每段各一条 pattern」，而
 * `scopeCoveredByPatterns` 要求**每一段**都命中某个 pattern。逐行调用
 * `approvalCoversScope` 时一行只带一条 pattern —— 任何一行都无法单独覆盖整条命令，
 * 于是「本会话允许 / 永久允许」对多语句命令永远不生效：批准过的命令下次还问
 * （`journalctl ... | grep ... | tail ...` 反复申请就是这么来的）。
 *
 * 合并判定与回复时的逐段校验同一口径：**每段各自命中「某个已批准行」的 pattern**
 * 即算覆盖。单语句 scope 走 `patterns.some(...)`，与逐行判定完全等价，不会放宽；
 * `exactOnly`（无法拆解的命令替换）与 `once` 行不参与合并。
 */
export function approvalRowsCoverScope(
  rows: readonly PermissionApprovalCandidateRow[],
  scope: string,
  options: ApprovalScopeMatchOptions = {},
): boolean {
  if (rows.length === 0) return false;
  for (const row of rows) {
    if (approvalCoversScope(row, scope, options)) return true;
  }
  // 只认逐字相等（无法拆解的命令替换）：任何合并都不得放行。
  if (options.exactOnly) return false;

  const dynamicGuard =
    options.denyWildcardForDynamicEvaluation === true && containsCommandSubstitution(scope);
  const patterns: string[] = [];
  for (const row of rows) {
    // 一次性批准只覆盖它自己那一条完整命令，不参与合并放宽。
    if (row.decision === 'once') continue;
    if (row.scope === '*') {
      if (dynamicGuard) continue;
      patterns.push('*');
      continue;
    }
    patterns.push(row.scope);
    patterns.push(...parsePermissionAlwaysJson(row.always_json));
  }
  if (patterns.length === 0) return false;
  return scopeCoveredByPatterns(scope, patterns);
}
