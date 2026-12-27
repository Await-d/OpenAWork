/**
 * Regression coverage for the opencode-aligned approval matcher.
 *
 * Before this fix, `findApprovedPermission` only matched on exact `scope`
 * or `'*'`. The session-level UI label "本会话允许" therefore stored
 * scope = the literal command (e.g. `ls -la`) and any subsequent variant
 * (`ls -la /tmp`, `ls foo`) re-prompted the user. opencode's
 * `permission/index.ts` instead pushes every `always` pattern computed at
 * ask time (e.g. `ls *` from `BashArity.prefix`) into the approved
 * ruleset, so identical-prefix bash commands stop re-prompting.
 *
 * These tests pin down the new `approvalCoversScope` semantics:
 *   - exact match always wins
 *   - `'*'` is the wildcard escape hatch
 *   - `once` decisions stay strictly exact (single-shot, consumed after use)
 *   - `session`/`permanent` decisions also match via the stored scope
 *     treated as a glob and via every pattern in `always_json`
 */

import { describe, expect, it } from 'vitest';
import {
  approvalCoversScope,
  approvalRowsCoverScope,
  type PermissionApprovalCandidateRow,
} from '../../permission/permission-approval-match.js';

function row(input: Partial<PermissionApprovalCandidateRow>): PermissionApprovalCandidateRow {
  return {
    id: input.id ?? 'pr-1',
    decision: input.decision ?? 'session',
    scope: input.scope ?? '*',
    always_json: input.always_json ?? null,
  };
}

describe('approvalCoversScope', () => {
  it('matches exact scope regardless of decision', () => {
    expect(approvalCoversScope(row({ decision: 'once', scope: 'ls -la' }), 'ls -la')).toBe(true);
    expect(approvalCoversScope(row({ decision: 'session', scope: 'ls -la' }), 'ls -la')).toBe(true);
    expect(approvalCoversScope(row({ decision: 'permanent', scope: 'ls -la' }), 'ls -la')).toBe(
      true,
    );
  });

  it('treats stored scope `*` as the wildcard escape hatch', () => {
    expect(approvalCoversScope(row({ decision: 'session', scope: '*' }), 'anything')).toBe(true);
    expect(approvalCoversScope(row({ decision: 'permanent', scope: '*' }), 'rm -rf /tmp')).toBe(
      true,
    );
  });

  it('uses the stored scope as a glob pattern for session/permanent', () => {
    // synthetic rows inserted on session reply store `ls *` as the scope
    expect(approvalCoversScope(row({ decision: 'session', scope: 'ls *' }), 'ls -la')).toBe(true);
    expect(approvalCoversScope(row({ decision: 'session', scope: 'ls *' }), 'ls -la /tmp')).toBe(
      true,
    );
    expect(approvalCoversScope(row({ decision: 'permanent', scope: 'git *' }), 'git status')).toBe(
      true,
    );
  });

  it('does NOT broaden once decisions via stored-scope globbing', () => {
    // once is strictly exact — opencode's "once" reply does not push
    // patterns into the approved ruleset, and OpenAWork consumes the row
    // after a single use, so the next variant must re-prompt.
    expect(approvalCoversScope(row({ decision: 'once', scope: 'ls *' }), 'ls -la')).toBe(false);
    expect(
      approvalCoversScope(
        row({ decision: 'once', scope: 'ls -la', always_json: '["ls *"]' }),
        'ls -la /tmp',
      ),
    ).toBe(false);
  });

  it('also broadens via patterns in always_json for session/permanent', () => {
    // legacy rows persisted before synthetic-row backfill: scope is the
    // literal command but always_json carries the arity prefix pattern.
    const legacy = row({
      decision: 'session',
      scope: 'ls -la',
      always_json: '["ls *"]',
    });
    expect(approvalCoversScope(legacy, 'ls -la')).toBe(true);
    expect(approvalCoversScope(legacy, 'ls /tmp')).toBe(true);
    expect(approvalCoversScope(legacy, 'cat foo')).toBe(false);
  });

  it('rejects mismatched commands', () => {
    expect(approvalCoversScope(row({ decision: 'session', scope: 'ls *' }), 'rm -rf foo')).toBe(
      false,
    );
    expect(
      approvalCoversScope(
        row({ decision: 'permanent', scope: 'git *', always_json: '["git *"]' }),
        'docker ps',
      ),
    ).toBe(false);
  });

  it('PTC 的 run_code:* 放宽档覆盖后续不同脚本的指纹 scope', () => {
    const ptc = row({
      decision: 'session',
      scope: 'run_code:aaa111',
      always_json: '["run_code:*"]',
    });
    expect(approvalCoversScope(ptc, 'run_code:bbb222')).toBe(true);
    // 旧行 scope 里仍带 JS 源码（含 `;` / 反引号）时也不能被 shell 拆段误判。
    const legacy = row({
      decision: 'session',
      scope: 'run_code:const a = `x`; const b = 1;',
      always_json: '["run_code:*"]',
    });
    expect(approvalCoversScope(legacy, 'run_code:ccc333')).toBe(true);
    // 只覆盖 run_code，不覆盖其它工具。
    expect(approvalCoversScope(ptc, 'ls -la')).toBe(false);
  });

  it('PTC 中间档 run_code:tools-a,b 只覆盖工具集为子集的脚本', () => {
    // 只放中间档（不含 run_code:*），才能验证中间档单独的集合包含语义。
    const toolset = row({
      decision: 'session',
      scope: 'run_code:tools-grep,read',
      always_json: '["run_code:tools-grep,read"]',
    });
    // 脚本 scope 携带工具集合后缀（deriver 写入）；全部工具都落在已批准集合里 → 覆盖。
    expect(approvalCoversScope(toolset, 'run_code:abc|tools-read')).toBe(true);
    expect(approvalCoversScope(toolset, 'run_code:abc|tools-grep,read')).toBe(true);
    // 出现集合外的新工具 → 不覆盖（必须重新询问）。
    expect(approvalCoversScope(toolset, 'run_code:abc|tools-read,write')).toBe(false);
    expect(approvalCoversScope(toolset, 'run_code:abc|tools-bash')).toBe(false);
    // 没有工具集合信息的（旧）精确 scope 不能被中间档覆盖。
    expect(approvalCoversScope(toolset, 'run_code:abc')).toBe(false);
    // 空工具集合的中间档不覆盖任何脚本。
    const empty = row({ decision: 'session', scope: 'run_code:tools-', always_json: null });
    expect(approvalCoversScope(empty, 'run_code:abc|tools-read')).toBe(false);
  });

  it('精确指纹档的 row.scope 也覆盖带工具后缀的同一脚本（同一次批准不丢）', () => {
    const exact = row({ decision: 'session', scope: 'run_code:abc' });
    expect(approvalCoversScope(exact, 'run_code:abc|tools-read')).toBe(true);
    expect(approvalCoversScope(exact, 'run_code:abc')).toBe(true);
  });

  it('PTC 中间档与最宽档并存：中间档不命中时最宽档仍可用', () => {
    const full = row({
      decision: 'session',
      scope: 'run_code:tools-read',
      always_json: '["run_code:tools-read","run_code:*"]',
    });
    expect(approvalCoversScope(full, 'run_code:abc|tools-write')).toBe(true);
  });

  it('does NOT silently widen on null/malformed always_json', () => {
    // Legacy rows persisted before the always_json column was added have
    // null. Earlier the parser returned ['*'] which made any stored row
    // auto-approve every command in the category — a security cliff
    // when the corruption is unintentional. The matcher now only widens
    // via real array contents.
    const legacyNull = row({ decision: 'session', scope: 'ls -la', always_json: null });
    expect(approvalCoversScope(legacyNull, 'ls -la')).toBe(true); // exact match still works
    expect(approvalCoversScope(legacyNull, 'cat foo')).toBe(false); // no silent broadening

    const corrupted = row({ decision: 'session', scope: 'ls -la', always_json: '{' });
    expect(approvalCoversScope(corrupted, 'cat foo')).toBe(false);
  });
});

describe('approvalRowsCoverScope（多条批准行合并覆盖）', () => {
  const multi = "journalctl --user -u svc | grep -E 'Started' | tail -40";

  it('多语句命令按「每段各命中某条已批准行」合并覆盖', () => {
    const rows = [
      row({ id: 'a', decision: 'permanent', scope: 'journalctl --user *' }),
      row({ id: 'b', decision: 'permanent', scope: 'grep -E *' }),
      row({ id: 'c', decision: 'permanent', scope: 'tail *' }),
    ];
    // 逐行判定任何一行都覆盖不了整条命令……
    expect(approvalCoversScope(rows[0]!, multi)).toBe(false);
    // ……但合并起来按逐段口径应当命中（否则批准过的多语句命令每次都重新申请）。
    expect(approvalRowsCoverScope(rows, multi)).toBe(true);
  });

  it('缺一段的 pattern 时不覆盖', () => {
    const rows = [
      row({ id: 'a', decision: 'permanent', scope: 'journalctl --user *' }),
      row({ id: 'b', decision: 'permanent', scope: 'grep -E *' }),
    ];
    expect(approvalRowsCoverScope(rows, multi)).toBe(false);
  });

  it('once 行不参与合并放宽', () => {
    const rows = [
      row({ id: 'a', decision: 'once', scope: 'journalctl --user *' }),
      row({ id: 'b', decision: 'once', scope: 'grep -E *' }),
      row({ id: 'c', decision: 'once', scope: 'tail *' }),
    ];
    expect(approvalRowsCoverScope(rows, multi)).toBe(false);
  });

  it('exactOnly 下不做合并（无法拆解的命令替换只认逐字相等）', () => {
    const rows = [
      row({ id: 'a', decision: 'session', scope: 'echo *' }),
      row({ id: 'b', decision: 'session', scope: 'id' }),
    ];
    expect(approvalRowsCoverScope(rows, 'echo $(id)', { exactOnly: true })).toBe(false);
    expect(approvalRowsCoverScope(rows, 'echo hi', { exactOnly: true })).toBe(false);
  });

  it('denyWildcardForDynamicEvaluation 下合并跳过 * 逃生门', () => {
    const rows = [
      row({ id: 'a', decision: 'permanent', scope: '*' }),
      row({ id: 'b', decision: 'permanent', scope: 'rm *' }),
    ];
    expect(
      approvalRowsCoverScope(rows, 'echo $(rm -rf /tmp/x)', {
        denyWildcardForDynamicEvaluation: true,
      }),
    ).toBe(false);
    // 普通命令仍可被 * 覆盖。
    expect(
      approvalRowsCoverScope(rows, 'echo hi', { denyWildcardForDynamicEvaluation: true }),
    ).toBe(true);
  });

  it('单语句 scope 与逐行判定等价（不额外放宽）', () => {
    const rows = [row({ id: 'a', decision: 'session', scope: 'ls *' })];
    expect(approvalRowsCoverScope(rows, 'ls -la')).toBe(true);
    expect(approvalRowsCoverScope(rows, 'cat foo')).toBe(false);
  });
});
