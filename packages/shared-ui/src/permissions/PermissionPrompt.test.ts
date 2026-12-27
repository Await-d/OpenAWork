/**
 * Locks down the decision-button layout in `PermissionPrompt` so a future
 * style refactor cannot accidentally swap the recommended action away from
 * "本会话允许" (opencode "always" semantics) or flip the destructive
 * "拒绝" away from the leftmost slot.
 *
 * We intentionally do not spin up jsdom here — shared-ui has no jsdom
 * setup and the visual / keyboard plumbing is exercised end-to-end in the
 * apps/web vitest jsdom config. This test focuses on the contract.
 */

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import {
  categorizeAlwaysPatterns,
  describeScopeLevelsUnavailable,
  formatAlwaysScopePattern,
  getPermissionDecisionOptions,
  PermissionPrompt,
  resolveAlwaysScopeSelection,
  selectAvailableScopeLevels,
} from './PermissionPrompt.js';

describe('getPermissionDecisionOptions', () => {
  it('orders buttons reject → once → session → permanent', () => {
    const options = getPermissionDecisionOptions('medium');
    expect(options.map((option) => option.decision)).toEqual([
      'reject',
      'once',
      'session',
      'permanent',
    ]);
  });

  it('flags 本会话允许 as the primary / recommended action', () => {
    const options = getPermissionDecisionOptions('medium');
    const sessionOption = options.find((option) => option.decision === 'session');
    expect(sessionOption?.tone).toBe('primary');
    expect(sessionOption?.label).toContain('本会话');
  });

  it('flags 拒绝 as danger so the destructive action reads as such', () => {
    const options = getPermissionDecisionOptions('high');
    const rejectOption = options.find((option) => option.decision === 'reject');
    expect(rejectOption?.tone).toBe('danger');
  });

  it('demotes 永久允许 to a subtle tone so it does not visually outrank session', () => {
    const options = getPermissionDecisionOptions('medium');
    const permanentOption = options.find((option) => option.decision === 'permanent');
    expect(permanentOption?.tone).toBe('subtle');
  });

  it('provides a non-empty tooltip hint for every action', () => {
    const options = getPermissionDecisionOptions('low');
    for (const option of options) {
      expect(option.hint.length).toBeGreaterThan(0);
    }
  });
});

describe('resolveAlwaysScopeSelection', () => {
  it('未指定 category 时默认取最后一个（最宽）档位', () => {
    const { levels, selectedLevel } = resolveAlwaysScopeSelection(
      '执行命令: npm run build',
      'npm run build',
      ['npm run build *', 'npm *'],
    );
    expect(levels).toHaveLength(3);
    expect(selectedLevel).toBe(levels[levels.length - 1]);
  });

  it('只有单个候选时默认落在该候选上，而不是仅本次指令', () => {
    const { levels, selectedLevel } = resolveAlwaysScopeSelection(
      '执行命令: ls -la /tmp',
      'ls -la /tmp',
      ['ls *'],
    );
    expect(levels).toHaveLength(3);
    expect(selectedLevel?.pattern).toBe('ls *');
    expect(selectedLevel?.pattern).not.toBe('ls -la /tmp');
  });

  it('没有任何更宽候选时仍是三档，只有最窄档可用', () => {
    // 非 bash 类工具且无 always：partial / base 都没有候选，结构保留但标记不可用。
    const { levels, availableLevels, selectedLevel } = resolveAlwaysScopeSelection(
      undefined,
      'src/a.ts',
      undefined,
    );
    expect(levels.map((level) => level.category)).toEqual(['full', 'partial', 'base']);
    expect(availableLevels.map((level) => level.category)).toEqual(['full']);
    expect(selectedLevel).toBe(levels[0]);
  });

  it('指定 category 时命中对应档位', () => {
    const { selectedLevel } = resolveAlwaysScopeSelection(
      '执行命令: npm run build',
      'npm run build',
      ['npm run build *', 'npm *'],
      'full',
    );
    expect(selectedLevel?.category).toBe('full');
    expect(selectedLevel?.pattern).toBe('npm run build');
  });
});

describe('categorizeAlwaysPatterns', () => {
  it('无 always 且无 fallback 时仍是三档，后两档标记不可用', () => {
    const levels = categorizeAlwaysPatterns('ls -la /tmp', 'ls -la /tmp', undefined);
    expect(levels).toEqual([
      {
        label: '仅本次指令',
        description: '只覆盖当前命令，不会扩大到其它参数或子命令。',
        pattern: 'ls -la /tmp',
        category: 'full',
      },
      {
        label: '同子命令',
        description: '当前没有可放宽的授权范围，只能按这一条命令授权。',
        pattern: 'ls -la /tmp',
        category: 'partial',
        unavailable: true,
      },
      {
        label: '同类指令',
        description: '当前没有可放宽的授权范围，只能按这一条命令授权。',
        pattern: 'ls -la /tmp',
        category: 'base',
        unavailable: true,
      },
    ]);
  });

  it('always 为空数组时同样保留三档并标记不可用', () => {
    const levels = categorizeAlwaysPatterns('ls -la /tmp', 'ls -la /tmp', []);
    expect(levels.map((level) => level.unavailable === true)).toEqual([false, true, true]);
    expect(levels[0]!.description).toContain('只覆盖当前命令');
    expect(levels[1]!.description).toContain('没有可放宽的授权范围');
  });

  it('单个候选只让 同子命令 可用，同类指令 保持不可用', () => {
    const levels = categorizeAlwaysPatterns('ls -la /tmp', 'ls -la /tmp', ['ls *']);
    expect(levels).toEqual([
      {
        label: '仅本次指令',
        description: '只覆盖当前命令，不会扩大到其它参数或子命令。',
        pattern: 'ls -la /tmp',
        category: 'full',
      },
      {
        label: '同子命令',
        description: '覆盖网关提供的相同子命令模式。',
        pattern: 'ls *',
        category: 'partial',
      },
      {
        label: '同类指令',
        description: '当前没有更宽的可用授权范围，只能按这一条命令授权。',
        pattern: 'ls -la /tmp',
        category: 'base',
        unavailable: true,
      },
    ]);
  });

  it('returns three Chinese scope levels when always has two unique patterns', () => {
    const levels = categorizeAlwaysPatterns(
      'OBSIDIAN_API_KEY="abc" OBSIDIAN_HOST="127.0.0.1" timeout 5 uvx mcp-obsidian --help',
      'OBSIDIAN_API_KEY="abc" OBSIDIAN_HOST="127.0.0.1" timeout 5 uvx mcp-obsidian --help',
      ['OBSIDIAN_API_KEY="abc" OBSIDIAN_HOST="127.0.0.1" *', 'OBSIDIAN_API_KEY="abc" *'],
    );
    expect(levels).toEqual([
      {
        label: '仅本次指令',
        description: '只覆盖当前命令，不会扩大到其它参数或子命令。',
        pattern:
          'OBSIDIAN_API_KEY="abc" OBSIDIAN_HOST="127.0.0.1" timeout 5 uvx mcp-obsidian --help',
        category: 'full',
      },
      {
        label: '同子命令',
        description: '覆盖网关提供的相同子命令模式。',
        pattern: 'OBSIDIAN_API_KEY="abc" OBSIDIAN_HOST="127.0.0.1" *',
        category: 'partial',
      },
      {
        label: '同类指令',
        description: '覆盖网关提供的同类指令模式。',
        pattern: 'OBSIDIAN_API_KEY="abc" *',
        category: 'base',
      },
    ]);
  });

  it('deduplicates patterns that match the full command or scope without removing choices', () => {
    const levels = categorizeAlwaysPatterns('git status', 'git status', ['git status', 'git *']);
    expect(levels.map((level) => level.category)).toEqual(['full', 'partial', 'base']);
    expect(levels.map((level) => level.pattern)).toEqual(['git status', 'git *', 'git status']);
    expect(levels[2]!.unavailable).toBe(true);
  });

  it('单个派生模式去重后只让 同子命令 可用', () => {
    const levels = categorizeAlwaysPatterns('git status', 'git status', ['git *', 'git *']);
    expect(levels.map((level) => level.category)).toEqual(['full', 'partial', 'base']);
    expect(levels[1]!.pattern).toBe('git *');
    expect(levels[1]!.unavailable).toBeUndefined();
    expect(levels[2]!.unavailable).toBe(true);
  });

  it('候选全部等于 scope 时三档全等于 scope，只有最窄档可用', () => {
    const levels = categorizeAlwaysPatterns('pwd', 'pwd', ['pwd', 'pwd']);
    expect(levels).toHaveLength(3);
    expect(levels.map((level) => level.pattern)).toEqual(['pwd', 'pwd', 'pwd']);
    expect(levels[0]!.unavailable).toBeUndefined();
    expect(levels[1]!.unavailable).toBe(true);
    expect(levels[2]!.unavailable).toBe(true);
    expect(levels[0]!.description).toContain('只覆盖当前命令');
  });

  it('档位恒为三档，可用档数量随候选变化', () => {
    const measure = (always: string[] | undefined) => {
      const levels = categorizeAlwaysPatterns(undefined, 'pwd', always);
      // 结构恒定：三档、标题固定、顺序固定。
      expect(levels.map((level) => level.category)).toEqual(['full', 'partial', 'base']);
      // 可用档的 pattern 才必须两两不同（不可用档的 pattern 按契约等于 scope）。
      const availablePatterns = selectAvailableScopeLevels(levels).map((level) => level.pattern);
      expect(new Set(availablePatterns).size).toBe(availablePatterns.length);
      return selectAvailableScopeLevels(levels).length;
    };

    expect(measure(undefined)).toBe(1);
    expect(measure([])).toBe(1);
    expect(measure(['pwd'])).toBe(1);
    expect(measure(['pwd', 'pwd'])).toBe(1);
    expect(measure(['p*'])).toBe(2);
    expect(measure(['p*', '*'])).toBe(3);
  });

  it('档位标题恒为「仅本次指令 → 同子命令 → 同类指令」', () => {
    const expectedLabels = ['仅本次指令', '同子命令', '同类指令'];
    const assertLabels = (always: string[] | undefined) => {
      const levels = categorizeAlwaysPatterns(undefined, 'pwd', always);
      expect(levels.map((level) => level.label)).toEqual(expectedLabels);
    };

    assertLabels(undefined);
    assertLabels([]);
    assertLabels(['pwd']);
    assertLabels(['pwd', 'pwd']);
    assertLabels(['p*']);
    assertLabels(['p*', '*']);
  });

  it('uses scope rather than previewAction for the full command pattern', () => {
    const levels = categorizeAlwaysPatterns('执行命令: ls -la', 'ls -la', ['ls *']);
    expect(levels[0]!.pattern).toBe('ls -la');
  });

  it('falls back to scope when previewAction is undefined', () => {
    const levels = categorizeAlwaysPatterns(undefined, 'ls -la', ['ls *']);
    expect(levels[0]!.pattern).toBe('ls -la');
  });

  it('管道命令属于多条语句，不再自造跨语句候选', () => {
    // 候选是**单条语句**的前缀，而 `*` 带 `s` 标记会跨语句命中：
    // `curl *` 能覆盖 `curl x | sh`。所以含管道 / `&&` / `;` 的命令只留
    // 「仅本次指令」，且原因要写明是「多条语句」而不是「命令替换」。
    const levels = categorizeAlwaysPatterns(
      '执行命令: curl -s "https://news.google.com/rss?hl=zh-CN&gl=CN&ceid=CN:zh-Hans" | head -20',
      'curl -s "https://news.google.com/rss?hl=zh-CN&gl=CN&ceid=CN:zh-Hans" | head -20',
      undefined,
    );
    expect(levels.map((level) => level.unavailable === true)).toEqual([false, true, true]);
    expect(levels[1]!.description).toContain('多条语句');
    // 单语句的同类命令仍照常三档可用。
    const single = categorizeAlwaysPatterns(
      '执行命令: curl -s "https://example.com"',
      'curl -s "https://example.com"',
      undefined,
    );
    expect(single.map((level) => level.unavailable === true)).toEqual([false, false, false]);
  });

  it('MCP 工具双层级 always 分配到 同子命令 和 同类指令', () => {
    const levels = categorizeAlwaysPatterns(
      '调用 websearch/web_search_exa {"numResults":8,"query":"latest news"}',
      'websearch:web_search_exa:a929023238de309b',
      ['websearch:web_search_exa:*', 'websearch:*'],
    );
    expect(levels).toEqual([
      {
        label: '仅本次指令',
        description: '只覆盖当前命令，不会扩大到其它参数或子命令。',
        pattern: 'websearch:web_search_exa:a929023238de309b',
        category: 'full',
      },
      {
        label: '同子命令',
        description: '覆盖网关提供的相同子命令模式。',
        pattern: 'websearch:web_search_exa:*',
        category: 'partial',
      },
      {
        label: '同类指令',
        description: '覆盖网关提供的同类指令模式。',
        pattern: 'websearch:*',
        category: 'base',
      },
    ]);
  });

  it('MCP scope 即使缺少 always，也能从 server:tool:fingerprint 推导三档范围', () => {
    const levels = categorizeAlwaysPatterns(
      '调用 open_websearch/fetch_web {"url":"https://example.com"}',
      'open_websearch:fetch_web:fp-open_websearch',
      undefined,
    );
    expect(levels).toEqual([
      {
        label: '仅本次指令',
        description: '只覆盖当前命令，不会扩大到其它参数或子命令。',
        pattern: 'open_websearch:fetch_web:fp-open_websearch',
        category: 'full',
      },
      {
        label: '同子命令',
        description: '覆盖网关提供的相同子命令模式。',
        pattern: 'open_websearch:fetch_web:*',
        category: 'partial',
      },
      {
        label: '同类指令',
        description: '覆盖网关提供的同类指令模式。',
        pattern: 'open_websearch:*',
        category: 'base',
      },
    ]);
  });

  it('skill MCP 只有全局 * 时，也会先补出更细的命名空间范围', () => {
    const levels = categorizeAlwaysPatterns(
      '调用 skill MCP context7/query_docs',
      'context7:query_docs',
      ['*'],
    );
    expect(levels).toEqual([
      {
        label: '仅本次指令',
        description: '只覆盖当前命令，不会扩大到其它参数或子命令。',
        pattern: 'context7:query_docs',
        category: 'full',
      },
      {
        label: '同子命令',
        description: '覆盖网关提供的相同子命令模式。',
        pattern: 'context7:*',
        category: 'partial',
      },
      {
        label: '同类指令',
        description: '覆盖网关提供的同类指令模式。',
        pattern: '*',
        category: 'base',
      },
    ]);
  });

  it('MCP 工具单层级 always 也会补出更细的 tool 级范围', () => {
    const levels = categorizeAlwaysPatterns(
      '调用 websearch/web_search_exa {"query":"test"}',
      'websearch:web_search_exa:abc123',
      ['websearch:*'],
    );
    expect(levels).toEqual([
      {
        label: '仅本次指令',
        description: '只覆盖当前命令，不会扩大到其它参数或子命令。',
        pattern: 'websearch:web_search_exa:abc123',
        category: 'full',
      },
      {
        label: '同子命令',
        description: '覆盖网关提供的相同子命令模式。',
        pattern: 'websearch:web_search_exa:*',
        category: 'partial',
      },
      {
        label: '同类指令',
        description: '覆盖网关提供的同类指令模式。',
        pattern: 'websearch:*',
        category: 'base',
      },
    ]);
  });
});

describe('selectAvailableScopeLevels', () => {
  it('剔除不可用档，保留可用档的相对顺序', () => {
    const levels = categorizeAlwaysPatterns('ls -la /tmp', 'ls -la /tmp', ['ls *']);
    const available = selectAvailableScopeLevels(levels);
    expect(available.map((level) => level.category)).toEqual(['full', 'partial']);
    expect(available.some((level) => level.unavailable === true)).toBe(false);
  });

  it('三档全不可用时也不会返回空异常，仍保留最窄档', () => {
    // full 按契约恒可用；这里守住「过滤后至少剩一档」这条不变量。
    const levels = categorizeAlwaysPatterns(undefined, 'src/a.ts', undefined);
    expect(selectAvailableScopeLevels(levels).length).toBeGreaterThanOrEqual(1);
  });
});

describe('describeScopeLevelsUnavailable', () => {
  it('命令替换 / 多条语句 / 无候选分别给出不同原因', () => {
    // shell 判据只在 `previewAction` 是 bash 类（`执行命令:` / `执行 tmux 命令:`）
    // 时生效，所以下面每条都必须给出 bash 前缀 —— 非 bash 工具（PTC / manage 类）
    // 的 scope 里出现反引号或 `;` 与 shell 完全无关，见下一个 describe。
    expect(
      describeScopeLevelsUnavailable({
        previewAction: '执行命令: echo $(date',
        scope: 'echo $(date',
        always: undefined,
      }),
    ).toContain('命令替换');
    // 换行与 `&&` / `;` / `|` 同属「多语句」：候选是单语句前缀，`*` 会跨语句命中。
    expect(
      describeScopeLevelsUnavailable({
        previewAction: '执行命令: echo a\nrm -rf ~',
        scope: 'echo a\nrm -rf ~',
        always: undefined,
      }),
    ).toContain('多条语句');
    expect(
      describeScopeLevelsUnavailable({
        previewAction: '执行命令: ls /tmp && rm -rf ~',
        scope: 'ls /tmp && rm -rf ~',
        always: undefined,
      }),
    ).toContain('多条语句');
    // 单引号内的 `$(` / 反引号：当前这层 shell 不展开，网关会按普通语句处理并
    // 下发逐段分组，正常路径根本走不到「不可用」。若真走到这里（旧版网关 /
    // 非 bash 工具），文案不能再声称「结构无法解析」——现场反馈里用户盯着一条
    // `node -e '…`…`…'` 读「单引号内的 $() … awk / grep 的正则语法」完全答非所问。
    const singleQuoted = describeScopeLevelsUnavailable({
      previewAction: "执行命令: awk '{print $(NF-1)}'",
      scope: "awk '{print $(NF-1)}'",
      always: ['awk *'],
    });
    expect(singleQuoted).not.toContain('结构无法解析');
    expect(singleQuoted).toContain('没有更宽的可用授权范围');
    // 引号外且**括号未闭合**才是「结构本身解析不了」；合法的 `$(date)` 不能仅凭
    // 「存在命令替换」就被报成语法错误（现场 curl + `$(docker exec ...)` 即此误报）。
    expect(
      describeScopeLevelsUnavailable({
        previewAction: '执行命令: echo "$(date"',
        scope: 'echo "$(date"',
        always: undefined,
      }),
    ).toContain('结构无法解析');
    expect(
      describeScopeLevelsUnavailable({
        previewAction: '执行命令: echo "$(date)"',
        scope: 'echo "$(date)"',
        always: undefined,
      }),
    ).not.toContain('结构无法解析');
    expect(describeScopeLevelsUnavailable({ scope: 'ls -la', always: [] })).toContain(
      '没有可放宽的授权范围',
    );
    expect(describeScopeLevelsUnavailable({ scope: 'ls -la', always: ['ls -la'] })).toContain(
      '没有更宽的可用授权范围',
    );
  });

  it('非 bash 工具不再用 shell 判据解释「为什么不能放宽」', () => {
    // 现场缺陷：PTC 审批弹窗的「同类指令」写着「命令替换（$() / 反引号）结构
    // 无法解析」，而 scope 里那个反引号只是 JavaScript 的模板字符串。
    const reason = describeScopeLevelsUnavailable({
      previewAction: '执行 run_code（含 1 类有副作用子工具）',
      scope: 'run_code:const oldString = `\n      </Block>`;',
      always: ['*'],
    });
    expect(reason).not.toContain('命令替换');
    expect(reason).not.toContain('多条语句');
    // PTC 专属文案：`*` 只表示「所有 PTC 调用」这一档。
    expect(reason).toContain('所有 PTC 调用');
  });
});

describe('formatAlwaysScopePattern', () => {
  it('`*` 摊成可读范围，中文工具名不留空格', () => {
    expect(formatAlwaysScopePattern('*', { toolName: 'PTC 模式' })).toBe('所有 PTC 模式调用');
    expect(formatAlwaysScopePattern('*', { toolName: 'bash' })).toBe('所有 bash 调用');
  });

  it('拿不到工具名时退化成「所有调用」（紧凑列表的右栏审批区即此情形）', () => {
    expect(formatAlwaysScopePattern('*')).toBe('所有调用');
    expect(formatAlwaysScopePattern('*', { toolName: '   ' })).toBe('所有调用');
  });

  it('有待执行原文时精确档不铺半截 scope', () => {
    // PTC 的 scope 是 `run_code:<整段代码指纹>`（历史上是源码前 120 字符），直接铺出来读不懂。
    expect(
      formatAlwaysScopePattern('run_code:const oldString = `', {
        isFullScope: true,
        hasCodePreview: true,
      }),
    ).toBe('本次提交的这段代码');
  });

  it('没有待执行原文时保持原样（bash 的精确档就是命令本身）', () => {
    expect(formatAlwaysScopePattern('ls -la /tmp', { isFullScope: true })).toBe('ls -la /tmp');
    expect(formatAlwaysScopePattern('ls -la /tmp')).toBe('ls -la /tmp');
    expect(formatAlwaysScopePattern('git *', { toolName: 'bash' })).toBe('git *');
  });
});

describe('PermissionPrompt', () => {
  it('渲染 MCP scope 时会展示推导出的 tool 级和 server 级审批范围', () => {
    const html = renderToStaticMarkup(
      createElement(PermissionPrompt, {
        requestId: 'perm-mcp-1',
        toolName: 'mcp_call',
        scope: 'open_websearch:fetch_web:fp-open_websearch',
        reason: '需要调用 MCP 工具',
        riskLevel: 'high',
        previewAction: '调用 open_websearch/fetch_web {"url":"https://example.com"}',
        onDecide: () => undefined,
      }),
    );

    expect(html).toContain('open_websearch:fetch_web:*');
    expect(html).toContain('open_websearch:*');
  });

  it('deciding 状态显示「正在裁决」并禁用所有操作按钮', () => {
    const html = renderToStaticMarkup(
      createElement(PermissionPrompt, {
        requestId: 'perm-deciding-1',
        toolName: 'bash',
        scope: 'ls -la',
        reason: '需要执行工作区命令',
        riskLevel: 'medium',
        previewAction: '执行命令: ls -la',
        deciding: true,
        onDecide: () => undefined,
      }),
    );

    expect(html).toContain('父代理正在自动裁决，请稍候…');
    expect(html).not.toContain('<kbd');
    const disabledButtons = html.match(/<button[^>]*disabled=""/g) ?? [];
    expect(disabledButtons.length).toBeGreaterThanOrEqual(4);
  });

  it('PTC 审批：专属三档（仅本次代码 / 所有 PTC 调用），不铺半截 scope 且解释不掺 shell 术语', () => {
    // 现场快照：scope 是 `run_code:<整段代码指纹>`（历史上是源码前 120 字符），
    // 后端下发专属放宽档 `run_code:*`。
    // 改之前三档分别渲染成 `run_code:const oldString = \``（半截代码）、`*`（无从判断）、
    // 以及「命令替换（$() / 反引号）结构无法解析」（与 JavaScript 毫无关系的原因）。
    const html = renderToStaticMarkup(
      createElement(PermissionPrompt, {
        requestId: 'perm-ptc-1',
        toolName: 'PTC 模式',
        scope: 'run_code:const oldString = `\n      </Block>`;',
        reason: '需要执行代码编排（run_code），代码将自行调用其它工具；有副作用：edit',
        riskLevel: 'high',
        previewAction: '执行 run_code（含 1 类有副作用子工具）',
        codePreview: 'const oldString = `\n      </Block>`;',
        always: ['run_code:*'],
        onDecide: () => undefined,
      }),
    );

    // 代码原文必须能读到（审批人要知道批准的是什么）。
    expect(html).toContain('待执行代码');
    // 精确档不再铺 `run_code:const oldString…`。
    expect(html).not.toContain('run_code:const oldString');
    expect(html).toContain('本次提交的这段代码');
    // PTC 专属档位：不再出现 bash 的「同子命令 / 同类指令」，最宽档是「所有 PTC 调用」。
    expect(html).toContain('仅本次代码');
    expect(html).toContain('所有 PTC 调用');
    expect(html).not.toContain('同子命令');
    expect(html).not.toContain('同类指令');
    expect(html).not.toContain('所有 PTC 模式调用');
    // 原因文案不得再引用 shell 判据。
    expect(html).not.toContain('命令替换');
    expect(html).not.toContain('多条语句');
  });
});

describe('PTC 专属授权档位', () => {
  it('网关下发 run_code:tools-* 候选时，中间档「同类脚本」可用并写明工具集合', () => {
    const { levels, availableLevels } = resolveAlwaysScopeSelection(
      '执行 run_code（只读子工具）',
      'run_code:abc123',
      ['run_code:tools-grep,read', 'run_code:*'],
    );
    expect(levels.map((level) => level.unavailable === true)).toEqual([false, false, false]);
    expect(levels[1]!.label).toBe('同类脚本');
    expect(levels[1]!.pattern).toBe('run_code:tools-grep,read');
    expect(levels[1]!.description).toContain('grep');
    expect(levels[1]!.description).toContain('read');
    expect(availableLevels.map((level) => level.label)).toEqual([
      '仅本次代码',
      '同类脚本',
      '所有 PTC 调用',
    ]);
  });

  it('没有 run_code:tools-* 候选时，中间档仍保持不可用（不凭空放宽）', () => {
    const levels = categorizeAlwaysPatterns('执行 run_code（纯计算）', 'run_code:abc123', [
      'run_code:*',
    ]);
    expect(levels[1]!.unavailable).toBe(true);
    expect(levels[1]!.pattern).toBe('run_code:abc123');
  });

  it('默认选中「所有 PTC 调用」，让本会话/永久允许真正覆盖后续脚本', () => {
    const { levels, availableLevels, selectedLevel } = resolveAlwaysScopeSelection(
      '执行 run_code（含 1 类有副作用子工具）',
      'run_code:abc123',
      ['run_code:*'],
    );
    expect(levels.map((level) => level.category)).toEqual(['full', 'partial', 'base']);
    expect(levels.map((level) => level.unavailable === true)).toEqual([false, true, false]);
    expect(availableLevels.map((level) => level.label)).toEqual(['仅本次代码', '所有 PTC 调用']);
    expect(selectedLevel?.pattern).toBe('run_code:*');
    expect(selectedLevel?.category).toBe('base');
  });

  it('旧网关未下发 always 时仍提供「所有 PTC 调用」档，不退化成只能按这一条代码授权', () => {
    const levels = categorizeAlwaysPatterns(
      '执行 run_code（只读子工具）',
      'run_code:abc123',
      undefined,
    );
    expect(levels.map((level) => level.pattern)).toEqual([
      'run_code:abc123',
      'run_code:abc123',
      'run_code:*',
    ]);
    expect(levels[2]?.unavailable).toBeUndefined();
  });

  it('档位展示文案：run_code:* 显示为所有 PTC 调用，精确档不暴露指纹', () => {
    expect(formatAlwaysScopePattern('run_code:*')).toBe('所有 PTC 调用');
    expect(formatAlwaysScopePattern('run_code:abc123', { isFullScope: true })).toBe(
      '本次提交的代码',
    );
  });
});

describe('heredoc 命令的三档与不可用原因', () => {
  const heredoc = [
    "python3 - <<'PY'",
    'from pathlib import Path',
    "p = Path('frontend/src/routes/_index/home/-components/item.tsx')",
    "p.write_text('hello')",
    'PY',
  ].join('\n');
  const preview = `执行命令: ${heredoc}`;

  it('网关下发 python3 * 候选时，同子命令档可用（不再整体置灰）', () => {
    const levels = categorizeAlwaysPatterns(preview, heredoc, ['python3 *']);

    expect(levels[1]!.unavailable).toBeUndefined();
    expect(levels[1]!.pattern).toBe('python3 *');
    // 只有一条候选（partial === base）时「同类指令」置灰，与单条 python3 命令一致。
    expect(levels[2]!.unavailable).toBe(true);
  });

  it('网关未下发候选时也不再自造失败：正文换行不算语句分隔符', () => {
    const levels = categorizeAlwaysPatterns(preview, heredoc, undefined);

    expect(levels[1]!.unavailable).toBeUndefined();
    expect(levels[1]!.pattern).toBe('python3 *');
    expect(levels[1]!.description).not.toContain('多条语句');
  });

  it('describeScopeLevelsUnavailable 不把 heredoc 归为「多条语句」', () => {
    const reason = describeScopeLevelsUnavailable({
      previewAction: preview,
      scope: heredoc,
      always: undefined,
    });

    expect(reason).not.toContain('多条语句');
    expect(reason).toContain('没有可放宽的授权范围');
  });

  it('正文含反引号但分隔符带引号时，不再报「命令替换结构无法解析」', () => {
    const withBacktick = [
      "python3 - <<'PY'",
      "p.write_text('''export const X = () => <div className={`a`} />''')",
      'PY',
    ].join('\n');
    const reason = describeScopeLevelsUnavailable({
      previewAction: `执行命令: ${withBacktick}`,
      scope: withBacktick,
      always: ['python3 *'],
    });

    expect(reason).not.toContain('命令替换');
    expect(reason).not.toContain('多条语句');
  });
});

describe('算术展开与复合语句的三档与不可用原因', () => {
  const loop =
    'for n in 63 82 583; do echo "---$n---"; sed -n "$((n+1))p" rattle/src/server/services.rt; done';
  const preview = `执行命令: ${loop}`;

  it('for 循环：后两档置灰，原因说明复合语句而非命令替换', () => {
    const levels = categorizeAlwaysPatterns(preview, loop, undefined);

    expect(levels[1]!.unavailable).toBe(true);
    expect(levels[2]!.unavailable).toBe(true);
    expect(levels[1]!.description).toContain('复合语句');
    expect(levels[1]!.description).not.toContain('命令替换');
    expect(levels[1]!.description).toContain('相同命令会直接放行');
  });

  it('即使网关漏发候选，前端也不为复合语句自造 for * 候选', () => {
    const levels = categorizeAlwaysPatterns(preview, loop, undefined);

    expect(levels.map((level) => level.pattern)).toEqual([loop, loop, loop]);
  });

  it('describeScopeLevelsUnavailable 对 if / while / case 同样给出复合语句原因', () => {
    for (const scope of [
      'if true; then echo a; fi',
      'while true; do sleep 1; done',
      'case $x in a) echo a;; esac',
    ]) {
      const reason = describeScopeLevelsUnavailable({
        previewAction: `执行命令: ${scope}`,
        scope,
        always: [],
      });
      expect(reason).toContain('复合语句');
      expect(reason).not.toContain('命令替换');
      expect(reason).not.toContain('多条语句');
    }
  });

  it('纯算术展开不算命令替换，也不显示命令替换风险提示', () => {
    const scope = 'echo $((1+2))';
    const levels = categorizeAlwaysPatterns(`执行命令: ${scope}`, scope, ['echo *']);

    expect(levels[1]!.unavailable).toBeUndefined();
    expect(levels[1]!.pattern).toBe('echo *');
    expect(levels[1]!.description).not.toContain('含 $() / 反引号');
    expect(
      describeScopeLevelsUnavailable({
        previewAction: `执行命令: ${scope}`,
        scope,
        always: undefined,
      }),
    ).not.toContain('命令替换');
  });

  it('sed -n "$((n+1))p" 走普通语句候选，不报命令替换结构无法解析', () => {
    const scope = 'sed -n "$((n+1))p" rattle/src/server/services.rt';
    const reason = describeScopeLevelsUnavailable({
      previewAction: `执行命令: ${scope}`,
      scope,
      always: undefined,
    });
    expect(reason).not.toContain('命令替换');
    expect(reason).not.toContain('复合语句');

    const levels = categorizeAlwaysPatterns(`执行命令: ${scope}`, scope, ['sed -n *', 'sed *']);
    expect(levels[1]!.pattern).toBe('sed -n *');
    expect(levels[2]!.pattern).toBe('sed *');
  });

  it('算术内部嵌套真正的命令替换时仍提示风险', () => {
    const scope = 'echo $(( $(id) + 1 ))';
    const levels = categorizeAlwaysPatterns(`执行命令: ${scope}`, scope, ['echo *']);

    expect(levels[1]!.description).toContain('含 $() / 反引号');
  });
});
