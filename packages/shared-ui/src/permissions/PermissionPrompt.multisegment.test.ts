/**
 * 多语句命令的**逐段放宽**三档测试。
 *
 * 覆盖的是「一条命令拆成多段、每段各放宽一步」这条路径：网关下发
 * `alwaysGroups`（每段的 partial/base），前端把它整理成「整组 pattern」，
 * 提交时整组落库——少存一段就等于「批准了但下次还要重批」。
 *
 * 单语句 / 无分组信息的路径由 `PermissionPrompt.test.ts` 覆盖，这里只测多段，
 * 避免两个文件重复断言同一件事。
 */
import { describe, expect, it } from 'vitest';
import type { PermissionAlwaysGroup } from '@openAwork/shared';
import {
  categorizeAlwaysPatterns,
  resolveAlwaysScopeSelection,
  resolveScopeLevelPatterns,
  selectAvailableScopeLevels,
} from './PermissionPrompt.js';

/** `cd /a && dotnet build b` 的逐段分组（网关 `buildBashApprovalPatternGroups` 的输出形状）。 */
const TWO_SEGMENT_GROUPS: PermissionAlwaysGroup[] = [
  { statement: 'cd /a', partial: 'cd *', base: 'cd *' },
  { statement: 'dotnet build b', partial: 'dotnet build *', base: 'dotnet *' },
];

const TWO_SEGMENT_SCOPE = 'cd /a && dotnet build b';
const BASH_PREVIEW = `执行命令: ${TWO_SEGMENT_SCOPE}`;

describe('categorizeAlwaysPatterns — 多段逐段放宽', () => {
  it('同子命令档产出每一段各自的 partial，整组提交', () => {
    const levels = categorizeAlwaysPatterns(
      BASH_PREVIEW,
      TWO_SEGMENT_SCOPE,
      undefined,
      TWO_SEGMENT_GROUPS,
    );
    const partial = levels.find((level) => level.category === 'partial');

    expect(partial).toBeDefined();
    expect(partial?.patterns).toEqual(['cd *', 'dotnet build *']);
    // `pattern` 保留首条，供只看单值的消费方（高亮判定等）使用。
    expect(partial?.pattern).toBe('cd *');
    expect(partial?.unavailable).toBeUndefined();
  });

  it('同类指令档产出每一段各自的首命令名通配', () => {
    const levels = categorizeAlwaysPatterns(
      BASH_PREVIEW,
      TWO_SEGMENT_SCOPE,
      undefined,
      TWO_SEGMENT_GROUPS,
    );
    const base = levels.find((level) => level.category === 'base');

    expect(base?.patterns).toEqual(['cd *', 'dotnet *']);
    expect(base?.unavailable).toBeUndefined();
  });

  it('仅本次指令档恒为整条命令，不带 patterns', () => {
    const levels = categorizeAlwaysPatterns(
      BASH_PREVIEW,
      TWO_SEGMENT_SCOPE,
      undefined,
      TWO_SEGMENT_GROUPS,
    );
    const full = levels.find((level) => level.category === 'full');

    expect(full?.pattern).toBe(TWO_SEGMENT_SCOPE);
    expect(full?.patterns).toBeUndefined();
  });

  it('描述文案说明「每条语句各放宽一步」，而不是笼统的「同类指令」', () => {
    const levels = categorizeAlwaysPatterns(
      BASH_PREVIEW,
      TWO_SEGMENT_SCOPE,
      undefined,
      TWO_SEGMENT_GROUPS,
    );

    expect(levels.find((level) => level.category === 'partial')?.description).toContain('每条语句');
    expect(levels.find((level) => level.category === 'base')?.description).toContain('每条语句');
  });

  it('每段只有命令名（base 与 partial 相同）时，同类指令档置灰而不是渲染重复卡片', () => {
    const groups: PermissionAlwaysGroup[] = [
      { statement: 'cd /a', partial: 'cd *', base: 'cd *' },
      { statement: 'pwd', partial: 'pwd *', base: 'pwd *' },
    ];
    const levels = categorizeAlwaysPatterns(
      '执行命令: cd /a && pwd',
      'cd /a && pwd',
      undefined,
      groups,
    );
    const partial = levels.find((level) => level.category === 'partial');
    const base = levels.find((level) => level.category === 'base');

    expect(partial?.patterns).toEqual(['cd *', 'pwd *']);
    expect(base?.unavailable).toBe(true);
    // 置灰档的 pattern 按契约回填 scope，结构稳定且不会被提交。
    expect(base?.pattern).toBe('cd /a && pwd');
  });

  it('三档结构恒定：无论有没有分组信息都返回三档', () => {
    const withGroups = categorizeAlwaysPatterns(
      BASH_PREVIEW,
      TWO_SEGMENT_SCOPE,
      undefined,
      TWO_SEGMENT_GROUPS,
    );
    const withoutGroups = categorizeAlwaysPatterns(BASH_PREVIEW, 'ls -la', undefined);

    expect(withGroups.map((level) => level.category)).toEqual(['full', 'partial', 'base']);
    expect(withoutGroups.map((level) => level.category)).toEqual(['full', 'partial', 'base']);
  });

  it('分组信息为空数组时回退扁平推导（不把三档全置灰）', () => {
    const levels = categorizeAlwaysPatterns(BASH_PREVIEW, 'git status -sb', ['git status *'], []);

    expect(levels.find((level) => level.category === 'partial')?.unavailable).toBeUndefined();
  });
});

describe('resolveScopeLevelPatterns — 提交口径', () => {
  it('多段档返回整组 pattern（不是只有首条）', () => {
    const levels = categorizeAlwaysPatterns(
      BASH_PREVIEW,
      TWO_SEGMENT_SCOPE,
      undefined,
      TWO_SEGMENT_GROUPS,
    );
    const base = levels.find((level) => level.category === 'base');

    expect(resolveScopeLevelPatterns(base)).toEqual(['cd *', 'dotnet *']);
  });

  it('单段档（无 patterns）回退成单元素数组', () => {
    const levels = categorizeAlwaysPatterns('执行命令: ls -la /tmp', 'ls -la /tmp', ['ls *']);
    const partial = levels.find((level) => level.category === 'partial');

    expect(partial?.patterns).toBeUndefined();
    expect(resolveScopeLevelPatterns(partial)).toEqual([partial?.pattern]);
  });

  it('undefined 档返回空数组（拒绝 / 允许一次不提交 alwaysOverride）', () => {
    expect(resolveScopeLevelPatterns(undefined)).toEqual([]);
  });
});

describe('resolveAlwaysScopeSelection — 多段默认档与紧凑列表', () => {
  it('默认选中同类指令（最宽有效档）', () => {
    const { selectedLevel } = resolveAlwaysScopeSelection(
      BASH_PREVIEW,
      TWO_SEGMENT_SCOPE,
      undefined,
      undefined,
      TWO_SEGMENT_GROUPS,
    );

    expect(selectedLevel?.category).toBe('base');
    expect(resolveScopeLevelPatterns(selectedLevel)).toEqual(['cd *', 'dotnet *']);
  });

  it('紧凑列表只给可用档，不会把置灰档渲染成可点按钮', () => {
    const groups: PermissionAlwaysGroup[] = [
      { statement: 'cd /a', partial: 'cd *', base: 'cd *' },
      { statement: 'pwd', partial: 'pwd *', base: 'pwd *' },
    ];
    const { levels, availableLevels } = resolveAlwaysScopeSelection(
      '执行命令: cd /a && pwd',
      'cd /a && pwd',
      undefined,
      undefined,
      groups,
    );

    expect(levels).toHaveLength(3);
    expect(availableLevels.map((level) => level.category)).toEqual(['full', 'partial']);
  });

  it('用户显式选中的档位优先于默认最宽档', () => {
    const { selectedLevel } = resolveAlwaysScopeSelection(
      BASH_PREVIEW,
      TWO_SEGMENT_SCOPE,
      undefined,
      'partial',
      TWO_SEGMENT_GROUPS,
    );

    expect(selectedLevel?.category).toBe('partial');
    expect(resolveScopeLevelPatterns(selectedLevel)).toEqual(['cd *', 'dotnet build *']);
  });
});

describe('selectAvailableScopeLevels — 逐段场景下的置灰剔除', () => {
  it('全可用时原样返回三档', () => {
    const levels = categorizeAlwaysPatterns(
      BASH_PREVIEW,
      TWO_SEGMENT_SCOPE,
      undefined,
      TWO_SEGMENT_GROUPS,
    );

    expect(selectAvailableScopeLevels(levels)).toHaveLength(3);
  });
});

describe('含命令替换时的放宽风险提示', () => {
  const BACKTICK_SCOPE = "cd /a && node -e 'fs.readFileSync(`x/${loc}.json`)'";
  const BACKTICK_GROUPS: PermissionAlwaysGroup[] = [
    { statement: 'cd /a', partial: 'cd *', base: 'cd *' },
    {
      statement: "node -e 'fs.readFileSync(`x/${loc}.json`)'",
      partial: 'node -e *',
      base: 'node *',
    },
  ];

  it('放宽档追加「可能把参数当代码执行」的提示', () => {
    // `node *` 覆盖的不只是 `node script.mjs`，也包括 `node -e <任意代码>`。
    // 档位卡片只写 pattern 会让人以为只是「node 相关命令」，所以两档都要带提示。
    const levels = categorizeAlwaysPatterns(
      `执行命令: ${BACKTICK_SCOPE}`,
      BACKTICK_SCOPE,
      undefined,
      BACKTICK_GROUPS,
    );

    expect(levels.find((level) => level.category === 'partial')?.description).toContain(
      '当代码执行',
    );
    expect(levels.find((level) => level.category === 'base')?.description).toContain('当代码执行');
    // 「仅本次指令」只是这一条命令，不需要提示。
    expect(levels.find((level) => level.category === 'full')?.description).not.toContain(
      '当代码执行',
    );
  });

  it('不含命令替换时不追加提示（保持原有文案）', () => {
    const levels = categorizeAlwaysPatterns(
      BASH_PREVIEW,
      TWO_SEGMENT_SCOPE,
      undefined,
      TWO_SEGMENT_GROUPS,
    );

    expect(levels.find((level) => level.category === 'base')?.description).toBe(
      '每条语句各放宽到命令名（共 2 条）。',
    );
  });
});
