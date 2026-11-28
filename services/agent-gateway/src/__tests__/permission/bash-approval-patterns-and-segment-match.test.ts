/**
 * bash 审批候选的**逐段产出**与**逐段匹配**。
 *
 * 这两件事必须成对验证：只造出逐段候选而匹配仍按整串通配，等于没修
 * （`cd *` 依然命中 `cd /tmp && rm -rf ~`）；只改匹配而没有逐段候选，
 * 等于把所有多语句命令都退回「每次重批」。
 *
 * 前端侧的档位渲染与整组提交见
 * `packages/shared-ui/src/permissions/PermissionPrompt.multisegment.test.ts`。
 */
import { describe, expect, it } from 'vitest';
import {
  buildBashApprovalPatternGroups,
  buildBashApprovalPatterns,
} from '../../tools/bash-arity.js';
import {
  approvalCoversScope,
  scopeCoveredByPatterns,
} from '../../permission/permission-approval-match.js';

describe('buildBashApprovalPatternGroups — 逐段候选产出', () => {
  it('单语句只产出一组：去掉末尾参数的前缀 + 首命令名', () => {
    const groups = buildBashApprovalPatternGroups('git status -sb');

    expect(groups).toEqual([
      { statement: 'git status -sb', partial: 'git status *', base: 'git *' },
    ]);
  });

  it('多语句按控制符拆成多组，每组的前缀只覆盖自己那一段', () => {
    const groups = buildBashApprovalPatternGroups('cd /a && dotnet build b');

    expect(groups).toHaveLength(2);
    expect(groups[0]).toEqual({ statement: 'cd /a', partial: 'cd *', base: 'cd *' });
    expect(groups[1]).toEqual({
      statement: 'dotnet build b',
      partial: 'dotnet build *',
      base: 'dotnet *',
    });
  });

  it('管道与分号同样拆段', () => {
    expect(buildBashApprovalPatternGroups('ls | grep x')).toHaveLength(2);
    expect(buildBashApprovalPatternGroups('ls ; pwd')).toHaveLength(2);
  });

  it('重定向不是语句边界：`2>&1` 与 `&>file` 都只算一段', () => {
    expect(buildBashApprovalPatternGroups('ls -la 2>&1')).toHaveLength(1);
    expect(buildBashApprovalPatternGroups('cmd &>out.log')).toHaveLength(1);
  });

  it('含命令替换时把内层命令也拆成段（不再整体禁用候选）', () => {
    // `$()` 的内层会被 shell 真的执行，因此它必须作为独立段进入候选；
    // 逐段校验会要求 `echo *` 与 `rm *` 同时命中才放行。
    expect(buildBashApprovalPatternGroups('echo $(rm -rf ~)')).toEqual([
      { statement: 'echo $(rm -rf ~)', partial: 'echo *', base: 'echo *' },
      { statement: 'rm -rf ~', partial: 'rm -rf *', base: 'rm *' },
    ]);
    expect(buildBashApprovalPatternGroups('echo `id`')).toHaveLength(2);
  });

  it('管道内层也拆段：`echo "x: $(ls -1 /a | wc -l)"` 产出三段', () => {
    const groups = buildBashApprovalPatternGroups('echo "x: $(ls -1 /a | wc -l)"');
    const statements = groups.map((group) => group.statement);

    expect(statements).toContain('ls -1 /a');
    expect(statements).toContain('wc -l');
    expect(groups.length).toBeGreaterThanOrEqual(3);
  });

  it('替换全藏在单引号里时不下发候选（无法与 bash -c 重入区分）', () => {
    // 单引号内当前层不展开，但 `bash -c 'echo $(id)'` 会把整串当脚本在下一层
    // 重新解析并真的执行（实测输出 1000）。静态无法把这种重入与 `awk` 的
    // `$(NF-1)` 语法区分开，所以只能整体退回「仅本次指令」。
    //
    // 已知代价：`awk '{print $(NF-1)}'` 这类合法用法也拿不到放宽档位。这是
    // 有意的——放宽判错的后果是越权，收紧只会多要一次审批。
    expect(buildBashApprovalPatternGroups("awk '{print $(NF-1)}' file.txt")).toEqual([]);
    expect(buildBashApprovalPatternGroups("echo 'literal $(x)'")).toEqual([]);
  });

  it('单引号与双引号混用时，只提取会展开的那部分', () => {
    // 双引号内的 `$()` 当前层真的展开，因此照常拆段；
    // 单引号那部分不影响「能不能宽松」，只影响该段自己的宽度。
    const statements = buildBashApprovalPatternGroups(`echo 'a $(lit)' && ls "$(pwd)"`).map(
      (group) => group.statement,
    );

    expect(statements).toContain('pwd');
  });

  it('嵌套命令替换逐层拆开', () => {
    const statements = buildBashApprovalPatternGroups('echo $(echo $(id))').map(
      (group) => group.statement,
    );

    expect(statements).toContain('id');
  });

  it('结构无法拆解（括号未闭合）时不下发任何候选', () => {
    expect(buildBashApprovalPatternGroups('echo $(id')).toEqual([]);
    expect(buildBashApprovalPatternGroups('echo `id')).toEqual([]);
  });

  it('引号内的控制符不算边界', () => {
    expect(buildBashApprovalPatternGroups('echo "a && b"')).toHaveLength(1);
    expect(buildBashApprovalPatternGroups("echo 'a; b'")).toHaveLength(1);
  });
});

describe('buildBashApprovalPatterns — 扁平聚合', () => {
  it('单语句给出两条候选（partial + base）', () => {
    const patterns = buildBashApprovalPatterns('git status -sb');

    expect(patterns).toContain('git status *');
    expect(patterns).toContain('git *');
    expect(patterns).not.toContain('git status -sb');
  });

  it('多语句**不给**扁平候选：只保留逐段分组，避免整组被压成单值', () => {
    // 这是「批准了同类指令，下次还问」的防线：扁平数组在前端会被压成
    // 「最具体一条 + 最宽一条」两条单值，落库后只覆盖某一段。
    expect(buildBashApprovalPatterns('cd /a && dotnet build b')).toEqual([]);
    // 但分组信息照常可用。
    expect(buildBashApprovalPatternGroups('cd /a && dotnet build b')).toHaveLength(2);
  });

  it('含命令替换时扁平候选也为空', () => {
    expect(buildBashApprovalPatterns('echo $(id)')).toEqual([]);
  });
});

describe('scopeCoveredByPatterns — 逐段匹配', () => {
  it('`cd *` 不再跨语句命中 `cd /tmp && rm -rf ~`（越权防线）', () => {
    expect(scopeCoveredByPatterns('cd /tmp && rm -rf ~', ['cd *'])).toBe(false);
  });

  it('每一段都被命中时整条放行', () => {
    expect(scopeCoveredByPatterns('cd /x && dotnet build y', ['cd *', 'dotnet build *'])).toBe(
      true,
    );
  });

  it('少一段 pattern 就整条不放行', () => {
    expect(scopeCoveredByPatterns('cd /x && dotnet build y', ['cd *'])).toBe(false);
    expect(scopeCoveredByPatterns('cd /x && dotnet build y', ['dotnet build *'])).toBe(false);
  });

  it('单语句仍然走整串通配（行为与改动前一致）', () => {
    expect(scopeCoveredByPatterns('ls -la /tmp', ['ls *'])).toBe(true);
    expect(scopeCoveredByPatterns('ls -la /tmp', ['git *'])).toBe(false);
  });

  it('空 pattern 列表不放行任何东西', () => {
    expect(scopeCoveredByPatterns('ls -la', [])).toBe(false);
  });

  it('插入未批准过的语句会让整条重新询问', () => {
    const approved = ['cd *', 'dotnet build *'];
    expect(scopeCoveredByPatterns('cd /x && dotnet build y', approved)).toBe(true);
    // 多了一段 `rm -rf ~`，它没有被任何 pattern 覆盖。
    expect(scopeCoveredByPatterns('cd /x && dotnet build y && rm -rf ~', approved)).toBe(false);
  });
});

describe('approvalCoversScope — 逐段校验接入后仍保持原有阶梯', () => {
  it('精确 scope 相等直接命中（先于任何通配判定）', () => {
    expect(
      approvalCoversScope(
        { id: 'r1', decision: 'once', scope: 'cd /a && dotnet build b', always_json: null },
        'cd /a && dotnet build b',
      ),
    ).toBe(true);
  });

  it('once 决策不走通配（用后即被消费，放宽会过度授权）', () => {
    expect(
      approvalCoversScope(
        { id: 'r1', decision: 'once', scope: 'ls *', always_json: null },
        'ls -la /tmp',
      ),
    ).toBe(false);
  });

  it('session / permanent 决策按 always 逐段放行', () => {
    const always_json = JSON.stringify({ flat: ['cd *', 'dotnet build *'], groups: [] });
    expect(
      approvalCoversScope(
        { id: 'r1', decision: 'session', scope: 'seed', always_json },
        'cd /x && dotnet build y',
      ),
    ).toBe(true);
    // 同一行授权不能覆盖没批准过的段。
    expect(
      approvalCoversScope(
        { id: 'r1', decision: 'session', scope: 'seed', always_json },
        'cd /x && rm -rf ~',
      ),
    ).toBe(false);
  });

  it('exactOnly 只认完整命令相等，通配与 always 一律跳过', () => {
    const always_json = JSON.stringify(['echo *']);
    const options = { exactOnly: true };
    expect(
      approvalCoversScope(
        { id: 'r1', decision: 'permanent', scope: 'echo *', always_json },
        'echo $(rm -rf ~)',
        options,
      ),
    ).toBe(false);
    expect(
      approvalCoversScope(
        { id: 'r1', decision: 'permanent', scope: 'echo $(id)', always_json },
        'echo $(id)',
        options,
      ),
    ).toBe(true);
  });

  it('历史裸数组格式的 always_json 仍可解析（零迁移）', () => {
    expect(
      approvalCoversScope(
        {
          id: 'r1',
          decision: 'permanent',
          scope: 'seed',
          always_json: JSON.stringify(['git status *']),
        },
        'git status -sb',
      ),
    ).toBe(true);
  });
});
