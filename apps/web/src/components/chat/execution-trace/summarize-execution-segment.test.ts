import { describe, expect, test } from 'vitest';
import type { ChatToolPart } from '../../conversation-runtime/messages/support.js';
import type { GroupedPart } from '../session/parts-grouping-helper.js';
import type { ExecutionProcessItem } from './group-execution-segments.js';
import { summarizeExecutionSegment } from './summarize-execution-segment.js';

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

describe('summarizeExecutionSegment', () => {
  test('思考时长取起止差，与工具桶拼成一行', () => {
    const items: ExecutionProcessItem[] = [
      reasoning('r1', { startedAt: 1_000, endedAt: 4_000 }),
      toolSingle('bash'),
      toolSingle('bash'),
    ];

    const summary = summarizeExecutionSegment(items);
    expect(summary.text).toBe('思考 3.00s · 运行了 2 次命令');
    expect(summary.errorCount).toBe(0);
    expect(summary.active).toBe(false);
  });

  test('多个思考块时长累加', () => {
    const items: ExecutionProcessItem[] = [
      reasoning('r1', { startedAt: 0, endedAt: 1_000 }),
      reasoning('r2', { startedAt: 5_000, endedAt: 7_500 }),
    ];

    expect(summarizeExecutionSegment(items).text).toBe('思考 3.50s');
  });

  test('缺有效起止时间时只写「思考」，不报假时长', () => {
    const items: ExecutionProcessItem[] = [reasoning('r1'), toolSingle('read')];
    expect(summarizeExecutionSegment(items).text).toBe('思考 · 读取了 1 个文件');
  });

  test('只有一个思考块显示累计时长而非分块', () => {
    const items: ExecutionProcessItem[] = [reasoning('r1', { startedAt: 0, endedAt: 12_345 })];
    expect(summarizeExecutionSegment(items).text).toBe('思考 12.3s');
  });

  test('工具桶按首次出现顺序排列', () => {
    const items: ExecutionProcessItem[] = [
      toolSingle('bash'),
      toolSingle('read'),
      toolSingle('bash'),
    ];

    expect(summarizeExecutionSegment(items).text).toBe('运行了 2 次命令 · 读取了 1 个文件');
  });

  test('工具组按组内调用数计入对应桶', () => {
    const items: ExecutionProcessItem[] = [
      toolGroup('read', [tool('read'), tool('read'), tool('read')]),
    ];

    expect(summarizeExecutionSegment(items).text).toBe('读取了 3 个文件');
  });

  test('未覆盖工具统一归到「工具」桶，不重复同一句话', () => {
    const items: ExecutionProcessItem[] = [
      toolSingle('generate_image'),
      toolSingle('agent_manage'),
    ];

    expect(summarizeExecutionSegment(items).text).toBe('调用了 2 次工具');
  });

  test('超过三个桶时折叠为「等 N 类操作」', () => {
    const items: ExecutionProcessItem[] = [
      toolSingle('bash'),
      toolSingle('read'),
      toolSingle('grep'),
      toolSingle('write'),
      toolSingle('glob'),
    ];

    const summary = summarizeExecutionSegment(items);
    expect(summary.text.endsWith('等 2 类操作')).toBe(true);
    expect(summary.text.startsWith('运行了 1 次命令')).toBe(true);
  });

  test('失败调用单独计数（含工具组内的子调用）', () => {
    const items: ExecutionProcessItem[] = [
      toolSingle('bash', { isError: true, status: 'failed' }),
      toolGroup('read', [tool('read'), tool('read', { isError: true })]),
    ];

    const summary = summarizeExecutionSegment(items);
    expect(summary.errorCount).toBe(2);
  });

  test('运行中的工具让摘要标记为 active', () => {
    const items: ExecutionProcessItem[] = [
      toolSingle('bash', { status: 'running' }),
      toolSingle('read'),
    ];

    expect(summarizeExecutionSegment(items).active).toBe(true);
  });

  test('失败的工具是终态，不得让摘要一直显示「进行中」', () => {
    const items: ExecutionProcessItem[] = [
      toolSingle('bash', { status: 'failed', isError: true }),
      toolSingle('read'),
    ];

    const summary = summarizeExecutionSegment(items);
    // 失败计数单独给（errorCount），但 active 只表示「还在跑 / 等审批」。
    expect(summary.errorCount).toBe(1);
    expect(summary.active).toBe(false);
  });

  test('待审批（paused）的工具仍算 active', () => {
    const items: ExecutionProcessItem[] = [toolSingle('bash', { status: 'paused' })];
    expect(summarizeExecutionSegment(items).active).toBe(true);
  });

  test('只有事件行时给出「N 条记录」兜底', () => {
    const items: ExecutionProcessItem[] = [
      eventItem('e1', { kind: 'permission', status: 'success' }),
      eventItem('e2', { kind: 'question', status: 'success' }),
    ];

    expect(summarizeExecutionSegment(items).text).toBe('2 条记录');
  });

  test('空段给出非空兜底文案', () => {
    expect(summarizeExecutionSegment([]).text).toBe('执行过程');
  });

  test('思考与工具同时存在时思考在前', () => {
    const items: ExecutionProcessItem[] = [
      toolSingle('bash'),
      reasoning('r1', { startedAt: 0, endedAt: 500 }),
    ];

    expect(summarizeExecutionSegment(items).text).toBe('思考 500ms · 运行了 1 次命令');
  });
});
