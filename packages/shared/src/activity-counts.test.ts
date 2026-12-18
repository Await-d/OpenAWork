import { describe, expect, test } from 'vitest';
import {
  classifyActivityCategory,
  countActivitySources,
  formatActivityStatsText,
} from './activity-counts.js';

describe('classifyActivityCategory', () => {
  test('bash 族归命令、edit/write 族归编辑', () => {
    expect(classifyActivityCategory('bash')).toBe('commands');
    expect(classifyActivityCategory('interactive_bash')).toBe('commands');
    expect(classifyActivityCategory('edit')).toBe('edits');
    expect(classifyActivityCategory('multi_edit')).toBe('edits');
    expect(classifyActivityCategory('write')).toBe('edits');
  });

  test('工具名大小写 / 空白不敏感', () => {
    expect(classifyActivityCategory(' Bash ')).toBe('commands');
    expect(classifyActivityCategory('EDIT')).toBe('edits');
  });

  test('其余工具归 others（读取 / 搜索 / MCP / 未覆盖工具）', () => {
    expect(classifyActivityCategory('read')).toBe('others');
    expect(classifyActivityCategory('grep')).toBe('others');
    expect(classifyActivityCategory('mcp_call')).toBe('others');
    expect(classifyActivityCategory('generate_image')).toBe('others');
    expect(classifyActivityCategory('')).toBe('others');
  });

  test('groupKey 兜底：工具名不识别时按分组键归类', () => {
    expect(classifyActivityCategory('x', 'bash')).toBe('commands');
    expect(classifyActivityCategory('x', 'multi_edit')).toBe('edits');
    expect(classifyActivityCategory('x', 'read')).toBe('others');
  });
});

describe('countActivitySources', () => {
  test('按类累计并统计 totalTools，思考数原样带入', () => {
    const counts = countActivitySources(
      [
        { toolName: 'bash' },
        { toolName: 'bash' },
        { toolName: 'edit' },
        { toolName: 'read' },
        { toolName: 'anything', groupKey: 'bash' },
      ],
      3,
    );
    expect(counts).toEqual({
      commands: 3,
      edits: 1,
      thoughts: 3,
      others: 1,
      totalTools: 5,
    });
  });

  test('空清单 + 0 思考全零', () => {
    expect(countActivitySources([])).toEqual({
      commands: 0,
      edits: 0,
      thoughts: 0,
      others: 0,
      totalTools: 0,
    });
  });
});

describe('formatActivityStatsText', () => {
  test('全类非零时按 命令 → 编辑 → 思考 → 工具 固定顺序输出，带 + 前缀', () => {
    expect(
      formatActivityStatsText({
        commands: 38,
        edits: 62,
        thoughts: 40,
        others: 7,
        totalTools: 107,
      }),
    ).toBe('+ 38 命令 · 62 编辑 · 40 思考 · 7 工具');
  });

  test('只列非零类', () => {
    expect(
      formatActivityStatsText({ commands: 3, edits: 0, thoughts: 2, others: 0, totalTools: 3 }),
    ).toBe('+ 3 命令 · 2 思考');
    expect(
      formatActivityStatsText({ commands: 0, edits: 3, thoughts: 0, others: 0, totalTools: 3 }),
    ).toBe('+ 3 编辑');
  });

  test('全零返回空串', () => {
    expect(
      formatActivityStatsText({ commands: 0, edits: 0, thoughts: 0, others: 0, totalTools: 0 }),
    ).toBe('');
  });
});
