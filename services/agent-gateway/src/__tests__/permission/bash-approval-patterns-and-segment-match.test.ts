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
  containsShellCompoundStatement,
  extractCommandSubstitutionContents,
  hasDecomposableApprovalScope,
  splitShellStatements,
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

  it('替换全藏在单引号里时按普通语句下发候选（不再连坐整条命令）', () => {
    // 单引号内当前层不展开：`awk '{print $(NF-1)}'` 的 `$(` 只是 awk 语法，
    // `node -e '…`…`…'` 的反引号只是 JS 模板串。把它们当成「结构无法拆解」会让
    // **整条命令**（含完全无关的 `cd /a` 段）一起退回精确授权——现场就是
    // `cd … && node -e '…`…`…'` 三档全灰，而 cd 段本来完全可放宽。
    //
    // 重入风险（`bash -c 'echo $(id)'`）由**外层命令名**承担：`bash *` 本来就是
    // 「任意 bash 调用」，不会因为多了一对引号而变宽；逐段校验则保证真存在的内层
    // 命令各自被批准过的 pattern 命中。
    expect(buildBashApprovalPatternGroups("awk '{print $(NF-1)}' file.txt")).toEqual([
      {
        statement: "awk '{print $(NF-1)}' file.txt",
        partial: 'awk {print $(NF-1)} *',
        base: 'awk *',
      },
    ]);
    expect(buildBashApprovalPatternGroups("echo 'literal $(x)'")).toEqual([
      { statement: "echo 'literal $(x)'", partial: 'echo *', base: 'echo *' },
    ]);
  });

  it('node -e 里的模板字符串反引号不再作废整条命令的候选（现场回归）', () => {
    const nodeSegment =
      'node -e \'const fs=require("fs");fs.readFileSync(`src/i18n/${loc}.json`)\'';
    const command = `cd /home/await/project/AILinkMarket && ${nodeSegment}`;
    const groups = buildBashApprovalPatternGroups(command);

    expect(groups).toEqual([
      { statement: 'cd /home/await/project/AILinkMarket', partial: 'cd *', base: 'cd *' },
      { statement: nodeSegment, partial: 'node -e *', base: 'node *' },
    ]);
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

  it('单引号内反引号的命令按普通语句逐段匹配', () => {
    // 与候选产出同一口径：不把引号内的反引号当内层命令，所以不额外拆段。
    // 两边判据一旦分叉，就会变成「候选给了、校验却判不覆盖」的永久重问。
    const command = "cd /a && node -e 'fs.readFileSync(`x/${loc}.json`)'";

    expect(scopeCoveredByPatterns(command, ['cd *', 'node -e *'])).toBe(true);
    expect(scopeCoveredByPatterns(command, ['cd *'])).toBe(false);
    expect(scopeCoveredByPatterns(command, ['cd *', 'node *'])).toBe(true);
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

  it('denyWildcardForDynamicEvaluation 挡住 `*` 逃生门（含命令替换时启用）', () => {
    const row = { id: 'r1', decision: 'permanent' as const, scope: '*', always_json: null };
    const options = { denyWildcardForDynamicEvaluation: true };

    // 含替换：`*` 不得覆盖（历史 `bash: *` 永久授权曾把 `echo $(rm -rf ~)` 放行）。
    expect(approvalCoversScope(row, 'echo $(rm -rf ~)', options)).toBe(false);
    // 不含替换：行为与改动前一致，`*` 照常覆盖。
    expect(approvalCoversScope(row, 'ls -la', options)).toBe(true);
    // 不传该选项时（非 bash 类工具，例如 run_code 的 scope 里带反引号）保持原语义。
    expect(approvalCoversScope(row, 'echo $(rm -rf ~)')).toBe(true);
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

describe('heredoc — 正文不是独立语句', () => {
  const pythonHeredoc = [
    "python3 - <<'PY'",
    'from pathlib import Path',
    "p = Path('frontend/src/routes/_index/home/-components/item.tsx')",
    "p.write_text('hello')",
    'PY',
  ].join('\n');

  it('heredoc 整条命令按单条语句产出候选（python3 *）', () => {
    expect(buildBashApprovalPatternGroups(pythonHeredoc)).toEqual([
      { statement: "python3 - <<'PY'", partial: 'python3 *', base: 'python3 *' },
    ]);
    expect(buildBashApprovalPatterns(pythonHeredoc)).toEqual(['python3 *']);
  });

  it('正文里的分号 / && / 引号 / 反引号都不被当成语句边界', () => {
    const command = [
      "python3 - <<'PY'",
      'a = "x; y && z | w"',
      'b = `id`',
      "c = '''unbalanced ' quote'''",
      'PY',
    ].join('\n');

    expect(buildBashApprovalPatternGroups(command)).toHaveLength(1);
    // 单引号分隔符的 heredoc 正文不展开：正文里的反引号不是命令替换，不应阻断候选。
    expect(buildBashApprovalPatterns(command)).toEqual(['python3 *']);
  });

  it('heredoc 之后的下一行仍是独立语句', () => {
    const command = `${pythonHeredoc}\nrm -rf ~`;
    const groups = buildBashApprovalPatternGroups(command);

    expect(groups).toHaveLength(2);
    expect(groups[1]).toEqual({ statement: 'rm -rf ~', partial: 'rm -rf *', base: 'rm *' });
    // 只批准 python3 * 不能覆盖后面新插入的 rm 段。
    expect(scopeCoveredByPatterns(command, ['python3 *'])).toBe(false);
    expect(scopeCoveredByPatterns(command, ['python3 *', 'rm *'])).toBe(true);
  });

  it('同一行多个 heredoc 按顺序跳过正文', () => {
    const command = ['cat <<A <<B', 'body-a', 'A', 'body-b', 'B'].join('\n');
    expect(buildBashApprovalPatternGroups(command)).toEqual([
      { statement: 'cat <<A <<B', partial: 'cat *', base: 'cat *' },
    ]);
  });

  it('<<- 会忽略正文与分隔符行的前导 Tab', () => {
    const command = ['cat <<-EOF', '\tbody', '\tEOF'].join('\n');
    expect(buildBashApprovalPatternGroups(command)).toEqual([
      { statement: 'cat <<-EOF', partial: 'cat *', base: 'cat *' },
    ]);
  });

  it('未加引号的分隔符：正文里的 $() 仍会展开，内层命令必须单独成段', () => {
    const command = ['bash <<EOF', '$(rm -rf ~)', 'EOF'].join('\n');
    const statements = buildBashApprovalPatternGroups(command).map((group) => group.statement);

    expect(statements).toContain('bash <<EOF');
    expect(statements).toContain('rm -rf ~');
    expect(scopeCoveredByPatterns(command, ['bash *'])).toBe(false);
    expect(scopeCoveredByPatterns(command, ['bash *', 'rm *'])).toBe(true);
  });

  it('heredoc 头部的管道仍拆成多段，正文只归属其分隔符', () => {
    const command = ["cat <<'EOF' | grep x", 'body', 'EOF'].join('\n');
    expect(buildBashApprovalPatternGroups(command).map((group) => group.statement)).toEqual([
      "cat <<'EOF'",
      'grep x',
    ]);
  });

  it('算术位移 $(( 1 << 2 )) 不被误判为 heredoc', () => {
    const command = 'echo $((1 << 2))\nrm -rf ~';
    expect(splitShellStatements(command)).toEqual(['echo $((1 << 2))', 'rm -rf ~']);
  });
});

describe('算术展开与复合语句', () => {
  const screenshotLoop =
    'for n in 63 82 583; do echo "---$n---"; sed -n "$((n+1))p" rattle/src/server/services.rt; done';

  it('for 循环整体是一条复合语句：不产出假语句候选，走精确授权', () => {
    expect(containsShellCompoundStatement(screenshotLoop)).toBe(true);
    expect(splitShellStatements(screenshotLoop)).toEqual([screenshotLoop]);
    expect(buildBashApprovalPatternGroups(screenshotLoop)).toEqual([]);
    expect(buildBashApprovalPatterns(screenshotLoop)).toEqual([]);
    expect(hasDecomposableApprovalScope(screenshotLoop)).toBe(false);
  });

  it('算术展开 $((n+1)) 不被当成命令替换内容（现场回归）', () => {
    expect(extractCommandSubstitutionContents('sed -n "$((n+1))p" file')).toEqual([]);
    expect(buildBashApprovalPatternGroups('sed -n "$((n+1))p" file')).toEqual([
      {
        statement: 'sed -n "$((n+1))p" file',
        partial: 'sed -n *',
        base: 'sed *',
      },
    ]);
  });

  it('纯算术展开仍是单条普通语句，给出候选', () => {
    expect(buildBashApprovalPatterns('echo $((1+2))')).toEqual(['echo *']);
    expect(hasDecomposableApprovalScope('echo $((1+2))')).toBe(true);
  });

  it('算术展开内部嵌套的真正 $() 仍被提取出来单独成段', () => {
    expect(extractCommandSubstitutionContents('echo $(( $(id) + 1 ))')).toEqual(['id']);
    const groups = buildBashApprovalPatternGroups('echo $(( $(id) + 1 ))');
    expect(groups.map((group) => group.statement)).toEqual(['echo $(( $(id) + 1 ))', 'id']);
  });

  it('if / while / case / 函数 / 花括号分组都按复合语句整体处理', () => {
    const commands = [
      'if true; then echo a; fi',
      'while true; do sleep 1; done',
      'case $x in a) echo a;; b) echo b;; esac',
      'foo() { echo hi; }',
      '{ echo a; echo b; }',
      'for i in 1 2; do if [ $i = 1 ]; then echo one; fi; done',
    ];
    for (const command of commands) {
      expect(containsShellCompoundStatement(command)).toBe(true);
      expect(splitShellStatements(command)).toEqual([command]);
      expect(buildBashApprovalPatternGroups(command)).toEqual([]);
      expect(hasDecomposableApprovalScope(command)).toBe(false);
    }
  });

  it('复合语句之后的顶层语句仍正常分割', () => {
    const command = 'if [ -f a ]; then echo a; else echo b; fi && ls -la';
    expect(splitShellStatements(command)).toEqual([
      'if [ -f a ]; then echo a; else echo b; fi',
      'ls -la',
    ]);
  });

  it('命令替换里嵌套复合语句同样无法放宽', () => {
    const command = 'echo "$(for i in 1 2; do echo $i; done)"';
    expect(containsShellCompoundStatement(command)).toBe(false);
    expect(extractCommandSubstitutionContents(command)).toEqual(['for i in 1 2; do echo $i; done']);
    expect(buildBashApprovalPatternGroups(command)).toEqual([]);
    expect(hasDecomposableApprovalScope(command)).toBe(false);
  });

  it('普通参数里的关键字不误判为复合语句', () => {
    expect(containsShellCompoundStatement('echo for while done')).toBe(false);
    expect(buildBashApprovalPatterns('echo for while done')).toEqual(['echo for *', 'echo *']);
  });
});

describe('重定向不参与命令词前缀推导（对齐 opencode words 口径）', () => {
  it('现场命令：2>&1 保留在原文但不污染 tsc / tail 的前缀', () => {
    const command = './node_modules/.bin/tsc -p tsconfig.app.json --noEmit 2>&1 | tail -20';

    expect(buildBashApprovalPatternGroups(command)).toEqual([
      {
        statement: './node_modules/.bin/tsc -p tsconfig.app.json --noEmit 2>&1',
        partial: './node_modules/.bin/tsc -p *',
        base: './node_modules/.bin/tsc *',
      },
      { statement: 'tail -20', partial: 'tail *', base: 'tail *' },
    ]);
  });

  it('末尾重定向去掉后不再把 fd 当末尾参数：cat file 2>&1 与 cat file 同档', () => {
    expect(buildBashApprovalPatternGroups('cat file 2>&1')).toEqual([
      { statement: 'cat file 2>&1', partial: 'cat *', base: 'cat *' },
    ]);
    expect(buildBashApprovalPatternGroups('cat file')).toEqual([
      { statement: 'cat file', partial: 'cat *', base: 'cat *' },
    ]);
    expect(scopeCoveredByPatterns('cat file 2>&1', ['cat *'])).toBe(true);
  });

  it('夹在命令词之间的重定向截断前缀，不产出匹配不到原文的 git status *', () => {
    expect(buildBashApprovalPatternGroups('git 2>/dev/null status')).toEqual([
      { statement: 'git 2>/dev/null status', partial: 'git *', base: 'git *' },
    ]);
    expect(scopeCoveredByPatterns('git 2>/dev/null status', ['git *'])).toBe(true);
    expect(scopeCoveredByPatterns('git 2>/dev/null status', ['git status *'])).toBe(false);
  });

  it('前置重定向没有可用命令前缀：退回精确授权而不是把 fd 2 当命令名', () => {
    expect(buildBashApprovalPatternGroups('2>&1 echo hi')).toEqual([]);
    expect(buildBashApprovalPatterns('2>&1 echo hi')).toEqual([]);
    expect(buildBashApprovalPatternGroups('>out echo hi')).toEqual([]);
  });

  it('引号 / 进程替换 / heredoc 里的尖括号不误判为重定向', () => {
    expect(buildBashApprovalPatternGroups('echo "a > b"')).toEqual([
      { statement: 'echo "a > b"', partial: 'echo *', base: 'echo *' },
    ]);
    expect(buildBashApprovalPatternGroups('diff <(a) <(b)')).toEqual([
      { statement: 'diff <(a) <(b)', partial: 'diff *', base: 'diff *' },
    ]);
    expect(buildBashApprovalPatternGroups("python3 - <<'PY'\nprint(1)\nPY")).toEqual([
      { statement: "python3 - <<'PY'", partial: 'python3 *', base: 'python3 *' },
    ]);
  });

  it('管道内 2>&1 不影响各段候选', () => {
    expect(buildBashApprovalPatternGroups('echo hi 2>&1 | cat')).toEqual([
      { statement: 'echo hi 2>&1', partial: 'echo *', base: 'echo *' },
      { statement: 'cat', partial: 'cat *', base: 'cat *' },
    ]);
  });
});
