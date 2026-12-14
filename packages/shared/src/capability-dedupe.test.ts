import { describe, expect, it } from 'vitest';

import {
  CAPABILITY_SOURCE_PRIORITY,
  dedupeCapabilities,
  dedupeCapabilitiesByLabel,
  normalizeCapabilityLabel,
  resolveCapabilitySourcePriority,
  UNKNOWN_CAPABILITY_SOURCE_PRIORITY,
} from './capability-dedupe.js';

interface Row {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly source: string;
}

function row(id: string, kind: string, label: string, source: string): Row {
  return { id, kind, label, source };
}

const bySourceThenId = {
  priorityOf: (item: Row) => resolveCapabilitySourcePriority(item.source),
  idOf: (item: Row) => item.id,
};

describe('normalizeCapabilityLabel（分组键的归一化）', () => {
  it('去掉首尾空白、统一小写', () => {
    expect(normalizeCapabilityLabel('  Agentdocs Orchestrator  ')).toBe('agentdocs-orchestrator');
  });

  it('空白与下划线等价折叠成连字符', () => {
    expect(normalizeCapabilityLabel('skills security check')).toBe('skills-security-check');
    expect(normalizeCapabilityLabel('skills_security_check')).toBe('skills-security-check');
    expect(normalizeCapabilityLabel('skills  security  check')).toBe('skills-security-check');
  });

  it('已经是规范形态的名字保持不变', () => {
    expect(normalizeCapabilityLabel('code-review')).toBe('code-review');
  });
});

describe('resolveCapabilitySourcePriority', () => {
  it('用户意图越明确优先级数值越小', () => {
    expect(resolveCapabilitySourcePriority('custom')).toBeLessThan(
      resolveCapabilitySourcePriority('installed'),
    );
    expect(resolveCapabilitySourcePriority('installed')).toBeLessThan(
      resolveCapabilitySourcePriority('builtin'),
    );
    expect(resolveCapabilitySourcePriority('builtin')).toBeLessThan(
      resolveCapabilitySourcePriority('reference'),
    );
  });

  it('未登记来源退回兜底值而不是 undefined（否则相减得 NaN，胜负退化为隐式顺序）', () => {
    expect(resolveCapabilitySourcePriority('something-new')).toBe(
      UNKNOWN_CAPABILITY_SOURCE_PRIORITY,
    );
  });

  it('优先级表覆盖全部已知来源', () => {
    expect(Object.keys(CAPABILITY_SOURCE_PRIORITY).sort()).toEqual([
      'builtin',
      'configured',
      'custom',
      'installed',
      'reference',
      'runtime',
    ]);
  });
});

describe('dedupeCapabilities（折叠算法）', () => {
  it('同 kind + 同归一化名折叠为一条，保留来源优先级更高者', () => {
    const input = [
      row('com.openAwork.resource.skill-creator', 'skill', 'skill-creator', 'builtin'),
      row(
        'local-system:/home/dev/.claude/skills/skill-creator',
        'skill',
        'skill-creator',
        'installed',
      ),
    ];

    const { items, dropped } = dedupeCapabilities(input, bySourceThenId);

    expect(items).toHaveLength(1);
    // installed(2) < builtin(4) → 保留用户装的那份
    expect(items[0]?.id).toBe('local-system:/home/dev/.claude/skills/skill-creator');
    expect(dropped).toHaveLength(1);
    expect(dropped[0]?.kept.id).toBe('local-system:/home/dev/.claude/skills/skill-creator');
    expect(dropped[0]?.dropped.id).toBe('com.openAwork.resource.skill-creator');
  });

  it('label 仅大小写/空格差异也算同名（真实案例：默认播种 vs 磁盘扫描）', () => {
    const input = [
      row(
        'github:Await-d/agentdocs-orchestrator/agentdocs-orchestrator',
        'skill',
        'Agentdocs Orchestrator',
        'installed',
      ),
      row(
        'local-system:/home/dev/.claude/skills/agentdocs-orchestrator',
        'skill',
        'agentdocs-orchestrator',
        'installed',
      ),
    ];

    const { items } = dedupeCapabilities(input, bySourceThenId);

    expect(items).toHaveLength(1);
    // 同来源时由 id 字典序裁决：'g' < 'l' → 显式市场安装优先于磁盘扫描
    expect(items[0]?.id).toBe('github:Await-d/agentdocs-orchestrator/agentdocs-orchestrator');
  });

  it('同 kind + 同名 + 同来源时由 id 字典序裁决，结果与输入顺序无关', () => {
    const forward = [
      row('local-system:/root/.agents/skills/tdd', 'skill', 'tdd', 'installed'),
      row('local-system:/root/.claude/skills/tdd', 'skill', 'tdd', 'installed'),
    ];
    const backward = [...forward].reverse();

    expect(dedupeCapabilities(forward, bySourceThenId).items[0]?.id).toBe(
      'local-system:/root/.agents/skills/tdd',
    );
    expect(dedupeCapabilities(backward, bySourceThenId).items[0]?.id).toBe(
      'local-system:/root/.agents/skills/tdd',
    );
  });

  it('同名但 kind 不同不折叠（技能与工具是不同实体）', () => {
    const input = [
      row('skill:subagent', 'skill', 'subagent', 'installed'),
      row('tool:subagent', 'tool', 'subagent', 'runtime'),
    ];

    const { items, dropped } = dedupeCapabilities(input, bySourceThenId);

    expect(items).toHaveLength(2);
    expect(dropped).toEqual([]);
  });

  it('不传 priorityOf / idOf 时退化为「保留先出现者」', () => {
    const input = [row('a', 'skill', 'dup', 'builtin'), row('b', 'skill', 'dup', 'installed')];

    expect(dedupeCapabilities(input).items[0]?.id).toBe('a');
    expect(dedupeCapabilitiesByLabel(input)[0]?.id).toBe('a');
  });

  it('折叠不重排：其余条目保持输入相对顺序', () => {
    const input = [
      row('1', 'skill', 'alpha', 'installed'),
      row('2', 'skill', 'beta', 'installed'),
      row('3', 'skill', 'ALPHA', 'builtin'),
      row('4', 'skill', 'gamma', 'installed'),
    ];

    expect(dedupeCapabilities(input, bySourceThenId).items.map((item) => item.id)).toEqual([
      '1',
      '2',
      '4',
    ]);
  });

  it('三副本同名时只留一条，dropped 记录两条', () => {
    const input = [
      row('c', 'skill', 'dup', 'builtin'),
      row('a', 'skill', 'dup', 'installed'),
      row('b', 'skill', 'dup', 'installed'),
    ];

    const { items, dropped } = dedupeCapabilities(input, bySourceThenId);

    expect(items.map((item) => item.id)).toEqual(['a']);
    expect(dropped.map((entry) => entry.dropped.id).sort()).toEqual(['b', 'c']);
  });

  it('空输入与无重复输入都原样返回', () => {
    expect(dedupeCapabilities([]).items).toEqual([]);
    expect(dedupeCapabilities([], bySourceThenId).dropped).toEqual([]);

    const unique = [
      row('1', 'skill', 'alpha', 'installed'),
      row('2', 'skill', 'beta', 'installed'),
    ];
    const { items, dropped } = dedupeCapabilities(unique, bySourceThenId);
    expect(items).toEqual(unique);
    expect(dropped).toEqual([]);
  });

  it('不修改输入数组', () => {
    const input = [row('a', 'skill', 'dup', 'installed'), row('b', 'skill', 'dup', 'builtin')];
    const snapshot = input.map((item) => item.id);

    dedupeCapabilities(input, bySourceThenId);

    expect(input.map((item) => item.id)).toEqual(snapshot);
  });
});
