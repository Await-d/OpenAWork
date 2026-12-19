import { describe, expect, it } from 'vitest';
import {
  addPermissionRule,
  buildPermissionRulesPayload,
  cyclePermissionRuleAt,
  describePermissionRuleAction,
  extractPermissionRules,
  nextPermissionRuleAction,
  PERMISSION_RULES_INITIAL_LIMIT,
  removePermissionRuleAt,
  resolvePermissionDecisionDisplay,
  selectVisiblePermissionRules,
  validatePermissionRuleInput,
  type PermissionRuleRecord,
} from './permission-rules';

const RULES: PermissionRuleRecord[] = [
  { action: 'allow', pattern: '/workspace/**', permission: 'write' },
  { action: 'ask', pattern: '*', permission: 'bash' },
  { action: 'deny', pattern: '/etc/**', permission: 'read' },
];

describe('permission rules', () => {
  it('提取规则、分类数、工作区根与回退标记', () => {
    expect(
      extractPermissionRules({
        rules: [
          ...RULES,
          { permission: 'unknown', pattern: '*', action: 'bogus' },
          { permission: '', pattern: '*', action: 'allow' },
          null,
        ],
        categories: [{ id: 'read' }, { id: 'write' }],
        workspaceRoot: '/workspace/app',
        workspaceRootFallback: true,
      }),
    ).toEqual({
      rules: RULES,
      categoriesCount: 2,
      workspaceRoot: '/workspace/app',
      workspaceRootFallback: true,
    });
  });

  it('响应缺失或字段非法时给空规则且不补造根路径', () => {
    expect(extractPermissionRules(null)).toEqual({
      rules: [],
      categoriesCount: 0,
      workspaceRoot: null,
      workspaceRootFallback: false,
    });
    expect(extractPermissionRules({ workspaceRoot: '   ' }).workspaceRoot).toBeNull();
  });

  it('action 按 允许 → 询问 → 拒绝 → 允许 循环，并给出中文标签', () => {
    expect(nextPermissionRuleAction('allow')).toBe('ask');
    expect(nextPermissionRuleAction('ask')).toBe('deny');
    expect(nextPermissionRuleAction('deny')).toBe('allow');
    expect(describePermissionRuleAction('allow')).toBe('允许');
    expect(describePermissionRuleAction('ask')).toBe('询问');
    expect(describePermissionRuleAction('deny')).toBe('拒绝');
  });

  it('切换与移除都返回新数组且不修改原规则', () => {
    const cycled = cyclePermissionRuleAt(RULES, 1);
    expect(cycled.map((rule) => rule.action)).toEqual(['allow', 'deny', 'deny']);
    expect(RULES.map((rule) => rule.action)).toEqual(['allow', 'ask', 'deny']);

    const removed = removePermissionRuleAt(RULES, 0);
    expect(removed).toEqual([RULES[1], RULES[2]]);
    expect(RULES).toHaveLength(3);

    expect(cyclePermissionRuleAt(RULES, 99)).toEqual(RULES);
    expect(removePermissionRuleAt(RULES, 99)).toHaveLength(3);
  });

  it('PUT 载荷只保留 schema 字段，并携带响应里的 workspaceRoot', () => {
    expect(
      buildPermissionRulesPayload(
        [{ ...RULES[0]!, extra: 'drop-me' } as PermissionRuleRecord],
        '/workspace/app',
      ),
    ).toEqual({
      rules: [{ action: 'allow', pattern: '/workspace/**', permission: 'write' }],
      workspaceRoot: '/workspace/app',
    });
    expect(buildPermissionRulesPayload(RULES, '  ')).toEqual({ rules: RULES });
    expect(buildPermissionRulesPayload(RULES, null)).toEqual({ rules: RULES });
  });

  it('校验新增规则：trim、拒绝空字段 / 非法动作 / 重复规则，并构造合法记录', () => {
    expect(
      validatePermissionRuleInput({
        action: 'allow',
        pattern: '  src/**  ',
        permission: '  write  ',
      }),
    ).toEqual({
      ok: true,
      rule: { action: 'allow', pattern: 'src/**', permission: 'write' },
    });

    expect(validatePermissionRuleInput({ action: 'ask', pattern: '*', permission: '   ' })).toEqual(
      {
        ok: false,
        error: '请输入权限名称（如 read / write / bash）',
      },
    );
    expect(
      validatePermissionRuleInput({ action: 'ask', pattern: '  ', permission: 'read' }),
    ).toEqual({
      ok: false,
      error: '请输入匹配模式（如 src/*.ts 或 *）',
    });
    expect(
      validatePermissionRuleInput({ action: 'bogus', pattern: '*', permission: 'read' }),
    ).toEqual({
      ok: false,
      error: '请选择允许、询问或拒绝',
    });
    expect(
      validatePermissionRuleInput(
        { action: 'deny', pattern: '/workspace/**', permission: 'write' },
        RULES,
      ),
    ).toEqual({
      ok: false,
      error: '已存在「write · /workspace/**」规则',
    });
  });

  it('追加规则返回新数组且不修改原规则', () => {
    const result = addPermissionRule(RULES, {
      action: 'deny',
      pattern: '  /secrets/**  ',
      permission: 'read',
    });
    expect(result).toEqual({
      ok: true,
      rule: { action: 'deny', pattern: '/secrets/**', permission: 'read' },
      rules: [...RULES, { action: 'deny', pattern: '/secrets/**', permission: 'read' }],
    });
    expect(RULES).toHaveLength(3);

    const duplicate = addPermissionRule(RULES, {
      action: 'allow',
      pattern: '*',
      permission: 'bash',
    });
    expect(duplicate).toEqual({ ok: false, error: '已存在「bash · *」规则' });
  });

  it('规则展示窗口默认只渲染前 12 条，展开后保留原始下标并可看到全部', () => {
    const many: PermissionRuleRecord[] = Array.from({ length: 15 }, (_, index) => ({
      action: index % 3 === 0 ? 'allow' : index % 3 === 1 ? 'ask' : 'deny',
      pattern: `/p${index}/**`,
      permission: 'read',
    }));

    const limited = selectVisiblePermissionRules(many, false);
    expect(limited.total).toBe(15);
    expect(limited.entries).toHaveLength(PERMISSION_RULES_INITIAL_LIMIT);
    expect(limited.hiddenCount).toBe(3);
    expect(limited.entries[0]).toEqual({ index: 0, rule: many[0] });
    expect(limited.entries[11]?.index).toBe(11);

    const expanded = selectVisiblePermissionRules(many, true);
    expect(expanded.entries).toHaveLength(15);
    expect(expanded.hiddenCount).toBe(0);
    expect(expanded.entries[14]?.index).toBe(14);

    expect(selectVisiblePermissionRules(RULES, false)).toEqual({
      entries: RULES.map((rule, index) => ({ index, rule })),
      hiddenCount: 0,
      total: 3,
    });
    expect(
      selectVisiblePermissionRules(many, false, 2).entries.map((entry) => entry.index),
    ).toEqual([0, 1]);
  });

  it('权限决策拒绝记录标红，三种允许方式与未知值正确映射', () => {
    expect(resolvePermissionDecisionDisplay('reject')).toEqual({ label: '拒绝', tone: 'danger' });
    expect(resolvePermissionDecisionDisplay('denied')).toEqual({ label: '拒绝', tone: 'danger' });
    expect(resolvePermissionDecisionDisplay('once')).toEqual({
      label: '允许一次',
      tone: 'success',
    });
    expect(resolvePermissionDecisionDisplay('session')).toEqual({
      label: '本会话允许',
      tone: 'success',
    });
    expect(resolvePermissionDecisionDisplay('permanent')).toEqual({
      label: '永久允许',
      tone: 'success',
    });
    expect(resolvePermissionDecisionDisplay('pending')).toEqual({
      label: '待确认',
      tone: 'warning',
    });
    expect(resolvePermissionDecisionDisplay('mystery')).toEqual({
      label: 'mystery',
      tone: 'default',
    });
    expect(resolvePermissionDecisionDisplay(undefined)).toEqual({
      label: '记录',
      tone: 'default',
    });
  });
});
