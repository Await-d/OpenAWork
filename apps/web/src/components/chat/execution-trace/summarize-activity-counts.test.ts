import { describe, expect, test } from 'vitest';
import type { ChatToolPart } from '../../conversation-runtime/messages/support.js';
import type { GroupedPart } from '../session/parts-grouping-helper.js';
import type { ExecutionProcessItem } from './group-execution-segments.js';
import { formatActivityStatsText, summarizeActivityCounts } from './summarize-activity-counts.js';

function reasoning(id: string, options: { startedAt?: number; endedAt?: number } = {}) {
  return {
    type: 'reasoning' as const,
    part: { id, type: 'reasoning' as const, text: '想一下', ...options },
  };
}

function tool(name: string, overrides: Partial<ChatToolPart> = {}): ChatToolPart {
  return {
    id: `part-${name}-${overrides.id ?? ''}`,
    type: 'tool',
    toolCallId: `call-${name}`,
    toolName: name,
    input: {},
    status: 'completed',
    ...overrides,
  };
}

function toolSingle(
  name: string,
  overrides: Partial<ChatToolPart> = {},
): Extract<GroupedPart, { type: 'tool-single' }> {
  return { type: 'tool-single', part: tool(name, overrides) };
}

function toolGroup(
  groupKey: string,
  calls: ChatToolPart[],
): Extract<GroupedPart, { type: 'tool-group' }> {
  return {
    type: 'tool-group',
    groupKey,
    toolName: calls[0]?.toolName ?? groupKey,
    calls,
    startIndex: 0,
  };
}

function eventItem(id: string, payload: unknown): Extract<GroupedPart, { type: 'event' }> {
  return { type: 'event', part: { type: 'event', id, payload } };
}

describe('summarizeActivityCounts', () => {
  test('bash 计入命令、edit/write 计入编辑、思考块按块计', () => {
    const items: ExecutionProcessItem[] = [
      reasoning('r1'),
      reasoning('r2'),
      toolSingle('bash'),
      toolSingle('bash'),
      toolSingle('bash'),
      toolSingle('edit'),
      toolSingle('write'),
      toolSingle('read'),
    ];

    const counts = summarizeActivityCounts(items);
    expect(counts).toEqual({
      commands: 3,
      edits: 2,
      thoughts: 2,
      others: 1,
      totalTools: 6,
    });
  });

  test('工具组按组内调用数计入对应大类（与展开后的卡片数一致）', () => {
    const items: ExecutionProcessItem[] = [
      toolGroup('bash', [tool('bash'), tool('bash'), tool('bash'), tool('bash')]),
      toolGroup('edit', [tool('edit'), tool('edit')]),
    ];

    const counts = summarizeActivityCounts(items);
    expect(counts.commands).toBe(4);
    expect(counts.edits).toBe(2);
    expect(counts.totalTools).toBe(6);
  });

  test('读取 / 搜索 / MCP 等全部归入 others', () => {
    const items: ExecutionProcessItem[] = [
      toolSingle('read'),
      toolSingle('grep'),
      toolSingle('mcp_call'),
      toolSingle('skill'),
      toolSingle('generate_image'),
    ];

    const counts = summarizeActivityCounts(items);
    expect(counts.commands).toBe(0);
    expect(counts.edits).toBe(0);
    expect(counts.others).toBe(5);
    expect(counts.totalTools).toBe(5);
  });

  test('事件行不参与计数', () => {
    const items: ExecutionProcessItem[] = [
      eventItem('e1', { kind: 'permission', status: 'success' }),
      toolSingle('bash'),
    ];

    const counts = summarizeActivityCounts(items);
    expect(counts.commands).toBe(1);
    expect(counts.thoughts).toBe(0);
    expect(counts.others).toBe(0);
  });

  test('空段全部为零', () => {
    expect(summarizeActivityCounts([])).toEqual({
      commands: 0,
      edits: 0,
      thoughts: 0,
      others: 0,
      totalTools: 0,
    });
  });

  test('interactive_bash 与 multi_edit 拼写也命中对应大类', () => {
    const items: ExecutionProcessItem[] = [
      toolSingle('interactive_bash'),
      toolSingle('multi_edit'),
    ];

    const counts = summarizeActivityCounts(items);
    expect(counts.commands).toBe(1);
    expect(counts.edits).toBe(1);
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

  test('全零返回空串（折叠头据此回退文字摘要）', () => {
    expect(
      formatActivityStatsText({ commands: 0, edits: 0, thoughts: 0, others: 0, totalTools: 0 }),
    ).toBe('');
  });
});
