import { describe, expect, test } from 'vitest';
import type { ChatToolPart } from '../../conversation-runtime/messages/support.js';
import type { GroupedPart } from '../session/parts-grouping-helper.js';
import {
  groupExecutionSegments,
  groupProcessItemsIntoRuns,
  hasForcedVisibleProcessItem,
  isCompactionEventItem,
  isForcedVisibleProcessItem,
  mergeProcessSegmentsForCompactStats,
  type ExecutionSegment,
  type ExecutionProcessItem,
} from './group-execution-segments.js';

function reasoning(id: string, text = '想一下'): Extract<GroupedPart, { type: 'reasoning' }> {
  return { type: 'reasoning', part: { id, type: 'reasoning', text } };
}

function text(id: string, value: string): GroupedPart {
  return { type: 'text', part: { id, type: 'text', text: value } };
}

function tool(id: string, overrides: Partial<ChatToolPart> = {}): ChatToolPart {
  return {
    id,
    type: 'tool',
    toolCallId: `call-${id}`,
    toolName: 'bash',
    input: {},
    status: 'completed',
    ...overrides,
  };
}

function toolSingle(
  id: string,
  overrides: Partial<ChatToolPart> = {},
): Extract<GroupedPart, { type: 'tool-single' }> {
  return { type: 'tool-single', part: tool(id, overrides) };
}

function toolGroup(calls: ChatToolPart[]): Extract<GroupedPart, { type: 'tool-group' }> {
  return {
    type: 'tool-group',
    groupKey: 'read',
    toolName: 'read',
    calls,
    startIndex: 0,
  };
}

function event(id: string, payload: unknown): Extract<GroupedPart, { type: 'event' }> {
  return { type: 'event', part: { type: 'event', id, payload } };
}

/** 取出所有 process 段，测试里最常用。 */
function processSegments(parts: GroupedPart[]) {
  return groupExecutionSegments(parts).filter((segment) => segment.kind === 'process');
}

function processItemsOf(parts: GroupedPart[]): ExecutionProcessItem[][] {
  return processSegments(parts).map((segment) => (segment.kind === 'process' ? segment.items : []));
}

describe('groupExecutionSegments', () => {
  test('连续的过程项聚成一段，单项段不标记可折叠', () => {
    const segments = groupExecutionSegments([reasoning('r1'), toolSingle('t1')]);

    expect(segments).toHaveLength(1);
    const first = segments[0];
    expect(first?.kind).toBe('process');
    if (first?.kind !== 'process') throw new Error('unreachable');
    expect(first.items).toHaveLength(2);
    expect(first.collapsible).toBe(true);
  });

  test('单个过程项 collapsible=false（避免折叠头套折叠头）', () => {
    const [segment] = processSegments([toolSingle('t1')]);
    expect(segment?.kind).toBe('process');
    if (segment?.kind !== 'process') throw new Error('unreachable');
    expect(segment.items).toHaveLength(1);
    expect(segment.collapsible).toBe(false);
  });

  test('非空正文切断过程段', () => {
    const items = processItemsOf([reasoning('r1'), text('x1', '先看一眼现状。'), toolSingle('t1')]);

    expect(items).toHaveLength(2);
    expect(items[0]).toHaveLength(1);
    expect(items[1]).toHaveLength(1);

    const segments = groupExecutionSegments([
      reasoning('r1'),
      text('x1', '先看一眼现状。'),
      toolSingle('t1'),
    ]);
    expect(segments.map((segment) => segment.kind)).toEqual(['process', 'text', 'process']);
  });

  test('纯空白正文既不产出段落也不切断过程段', () => {
    const segments = groupExecutionSegments([
      reasoning('r1'),
      text('blank', '   \n  '),
      toolSingle('t1'),
    ]);

    expect(segments).toHaveLength(1);
    expect(segments[0]?.kind).toBe('process');
  });

  test('只有正文时只产出正文段', () => {
    const segments = groupExecutionSegments([text('x1', '完成。')]);
    expect(segments).toHaveLength(1);
    expect(segments[0]?.kind).toBe('text');
  });

  test('过程 → 正文的收尾轮按真实顺序输出段', () => {
    const segments = groupExecutionSegments([
      toolSingle('t1'),
      reasoning('r2'),
      text('x1', '总结'),
    ]);
    expect(segments.map((segment) => segment.kind)).toEqual(['process', 'text']);
  });

  test('空输入返回空数组', () => {
    expect(groupExecutionSegments([])).toEqual([]);
  });

  test('段 key 稳定且不重复', () => {
    const segments = groupExecutionSegments([
      reasoning('r1'),
      toolSingle('t1'),
      text('x1', '中间'),
      toolGroup([tool('g1-a'), tool('g1-b')]),
    ]);

    const keys = segments.map((segment) => segment.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test('不修改入参数组', () => {
    const input: GroupedPart[] = [reasoning('r1'), text('x1', 'a'), toolSingle('t1')];
    const snapshot = [...input];
    groupExecutionSegments(input);
    expect(input).toEqual(snapshot);
  });
});

describe('isCompactionEventItem', () => {
  test('识别 compaction 事件', () => {
    const item = event('e1', { kind: 'compaction', message: '已压缩', status: 'success' });
    if (item.type !== 'event') throw new Error('unreachable');
    expect(isCompactionEventItem(item)).toBe(true);
  });

  test('普通事件与脏 payload 都不算 compaction', () => {
    const permission = event('e1', { kind: 'permission', message: '允许', status: 'success' });
    const broken = event('e2', 'not-an-object');
    const nullish = event('e3', null);
    if (permission.type !== 'event' || broken.type !== 'event' || nullish.type !== 'event') {
      throw new Error('unreachable');
    }
    expect(isCompactionEventItem(permission)).toBe(false);
    expect(isCompactionEventItem(broken)).toBe(false);
    expect(isCompactionEventItem(nullish)).toBe(false);
  });
});

describe('isForcedVisibleProcessItem', () => {
  test('运行中 / 等待审批 / 失败的工具项必须可见', () => {
    const running = toolSingle('t1', { status: 'running' });
    const paused = toolSingle('t2', { status: 'paused' });
    const pending = toolSingle('t3', { pendingPermissionRequestId: 'req-1' });
    const failed = toolSingle('t4', { isError: true, status: 'failed' });
    for (const part of [running, paused, pending, failed]) {
      if (part.type !== 'tool-single') throw new Error('unreachable');
      expect(isForcedVisibleProcessItem(part)).toBe(true);
    }
  });

  test('已完结的工具项不强制可见', () => {
    const item = toolSingle('t1', { status: 'completed' });
    if (item.type !== 'tool-single') throw new Error('unreachable');
    expect(isForcedVisibleProcessItem(item)).toBe(false);
  });

  test('includeFailures: false 时失败工具不算强制可见（「简洁」档据此可折叠）', () => {
    const failed = toolSingle('t1', { isError: true, status: 'failed' });
    if (failed.type !== 'tool-single') throw new Error('unreachable');
    expect(isForcedVisibleProcessItem(failed)).toBe(true);
    expect(isForcedVisibleProcessItem(failed, { includeFailures: false })).toBe(false);

    // 其余必须可见项（运行中 / 待审批 / 提问 / compaction）不受影响。
    const running = toolSingle('t2', { status: 'running' });
    const pending = toolSingle('t3', { pendingPermissionRequestId: 'req-1' });
    const question = toolSingle('q1', { toolName: 'question', status: 'completed' });
    for (const item of [running, pending, question]) {
      expect(isForcedVisibleProcessItem(item, { includeFailures: false })).toBe(true);
    }
  });

  test('includeRunning: false 时普通运行中工具不算强制可见（「简洁」档不再撑开）', () => {
    const running = toolSingle('t1', { status: 'running' });
    if (running.type !== 'tool-single') throw new Error('unreachable');
    expect(isForcedVisibleProcessItem(running)).toBe(true);
    expect(isForcedVisibleProcessItem(running, { includeRunning: false })).toBe(false);

    // 阻塞态与对话记录不受影响：待审批 / 提问 / compaction 仍强制可见。
    const paused = toolSingle('t2', { status: 'paused' });
    const pending = toolSingle('t3', { pendingPermissionRequestId: 'req-1' });
    const question = toolSingle('q1', { toolName: 'question', status: 'completed' });
    const compaction = event('e1', { kind: 'compaction', status: 'success' });
    for (const item of [paused, pending, question, compaction]) {
      expect(isForcedVisibleProcessItem(item, { includeRunning: false })).toBe(true);
    }
  });

  test('includeRunning: false 时工具组与运行中事件同样不强制可见', () => {
    const group = toolGroup([tool('a'), tool('b', { status: 'running' })]);
    if (group.type !== 'tool-group') throw new Error('unreachable');
    expect(isForcedVisibleProcessItem(group)).toBe(true);
    expect(isForcedVisibleProcessItem(group, { includeRunning: false })).toBe(false);

    const runningEvent = event('e1', { kind: 'task', status: 'running' });
    if (runningEvent.type !== 'event') throw new Error('unreachable');
    expect(isForcedVisibleProcessItem(runningEvent, { includeRunning: false })).toBe(false);

    const pausedEvent = event('e2', { kind: 'task', status: 'paused' });
    if (pausedEvent.type !== 'event') throw new Error('unreachable');
    expect(isForcedVisibleProcessItem(pausedEvent, { includeRunning: false })).toBe(true);
  });

  /**
   * `isError` 与 `status` 是两个独立信号：前者来自工具结果的错误信封，后者来自调用生命周期。
   * 设置页对「简洁」档承诺「待审批 / 失败的工具仍会显示」，只认 `isError` 会让
   * 「有 status='failed' 但没有 isError」的那批失败卡片在简洁档里静默消失
   * —— 用户既看不到失败原因，也不知道那一轮为什么没有结果。
   */
  test('只有 status=failed、没有 isError 的工具项同样必须可见', () => {
    const item = toolSingle('t1', { status: 'failed' });
    if (item.type !== 'tool-single') throw new Error('unreachable');
    expect(isForcedVisibleProcessItem(item)).toBe(true);
  });

  test('工具组里只有 failed（无 isError）的子调用时整组仍强制可见', () => {
    const item = toolGroup([tool('a'), tool('b', { status: 'failed' })]);
    if (item.type !== 'tool-group') throw new Error('unreachable');
    expect(isForcedVisibleProcessItem(item)).toBe(true);
  });

  /**
   * 提问不是「执行过程」而是**对话记录**：历史会话重载时没有 pending 面板，
   * 那条只读问答摘要（`question-answer-preview`）是回看「当时问了什么、答了什么」
   * 的唯一依据。按 `status: 'completed'` 判它不可见，等于让「简洁」档把历史提问抹掉。
   */
  test('已结算的提问工具任何档位都必须可见', () => {
    for (const toolName of ['question', 'AskUserQuestion']) {
      const item = toolSingle('q1', { toolName, status: 'completed' });
      if (item.type !== 'tool-single') throw new Error('unreachable');
      expect(isForcedVisibleProcessItem(item)).toBe(true);
    }
  });

  test('普通工具结算后仍不强制可见（提问是唯一例外）', () => {
    const item = toolSingle('t1', { toolName: 'bash', status: 'completed' });
    if (item.type !== 'tool-single') throw new Error('unreachable');
    expect(isForcedVisibleProcessItem(item)).toBe(false);
  });

  test('工具组里任一子调用阻塞则整组强制可见', () => {
    const item = toolGroup([tool('a'), tool('b', { status: 'running' })]);
    if (item.type !== 'tool-group') throw new Error('unreachable');
    expect(isForcedVisibleProcessItem(item)).toBe(true);
  });

  test('思考块永不强制可见', () => {
    const item = reasoning('r1');
    if (item.type !== 'reasoning') throw new Error('unreachable');
    expect(isForcedVisibleProcessItem(item)).toBe(false);
  });

  test('compaction 事件强制可见', () => {
    const item = event('e1', { kind: 'compaction', status: 'success' });
    if (item.type !== 'event') throw new Error('unreachable');
    expect(isForcedVisibleProcessItem(item)).toBe(true);
  });

  test('running 事件强制可见', () => {
    const item = event('e1', { kind: 'task', status: 'running' });
    if (item.type !== 'event') throw new Error('unreachable');
    expect(isForcedVisibleProcessItem(item)).toBe(true);
  });

  test('hasForcedVisibleProcessItem 汇总段内判定', () => {
    const idle: ExecutionProcessItem[] = [reasoning('r1'), toolSingle('t1')];
    const busy: ExecutionProcessItem[] = [reasoning('r1'), toolSingle('t1', { status: 'running' })];

    expect(hasForcedVisibleProcessItem(idle)).toBe(false);
    expect(hasForcedVisibleProcessItem(busy)).toBe(true);
  });
});

describe('mergeProcessSegmentsForCompactStats', () => {
  test('多个过程段合并到首个过程段位置，正文段位置不变', () => {
    const raw = groupExecutionSegments([
      toolSingle('t1'),
      toolSingle('t2'),
      text('tx1', '过渡语'),
      toolSingle('t3'),
    ]);
    expect(raw.map((s) => s.kind)).toEqual(['process', 'text', 'process']);

    const merged = mergeProcessSegmentsForCompactStats(raw);
    // 段数变少：第二个过程段被吸收，正文段保留在原来的相对次序。
    expect(merged.map((s) => s.kind)).toEqual(['process', 'text']);
    const first = merged[0];
    if (first?.kind !== 'process') throw new Error('unreachable');
    expect(first.items).toHaveLength(3);
    expect(first.collapsible).toBe(true);
    expect(merged[1]?.kind === 'text' && merged[1].part.text).toBe('过渡语');
  });

  test('过程段 <= 1 时返回同一数组引用（不触发无谓重渲）', () => {
    const none = groupExecutionSegments([text('tx1', '仅正文')]);
    expect(mergeProcessSegmentsForCompactStats(none)).toBe(none);

    const single = groupExecutionSegments([toolSingle('t1'), text('tx1', '总结')]);
    expect(mergeProcessSegmentsForCompactStats(single)).toBe(single);
  });

  test('合并后 collapsible 按总项数重算（两段各 1 项也能折叠）', () => {
    const raw = groupExecutionSegments([toolSingle('t1'), text('tx1', '过渡'), toolSingle('t2')]);
    // 两段各自单项（collapsible=false），合并后总项数 2 必可折叠。
    expect(
      raw.filter((s) => s.kind === 'process').every((s) => s.kind === 'process' && !s.collapsible),
    ).toBe(true);

    const merged = mergeProcessSegmentsForCompactStats(raw);
    const processSegments = merged.filter((s) => s.kind === 'process');
    expect(processSegments).toHaveLength(1);
    expect(processSegments[0]?.kind === 'process' && processSegments[0].collapsible).toBe(true);
  });

  test('不修改入参（只读派生）', () => {
    const raw = groupExecutionSegments([toolSingle('t1'), text('tx1', '过渡'), toolSingle('t2')]);
    const snapshot: ExecutionSegment[] = JSON.parse(JSON.stringify(raw)) as ExecutionSegment[];
    mergeProcessSegmentsForCompactStats(raw);
    expect(JSON.parse(JSON.stringify(raw))).toEqual(snapshot);
  });
});

// ── 「连续同类」run 聚合（「简洁」档展开体）──────────────────────
//
// 段是**正文**切出来的边界；段内部还要再按「连续同类」聚一次，否则一个跑了十几项
// 的段展开后仍是一串同级条目，思考与工具彼此没有分界。

describe('groupProcessItemsIntoRuns', () => {
  test('类型变化即切 run：思考 / 工具 / 思考 → 三个 run', () => {
    const runs = groupProcessItemsIntoRuns([
      reasoning('r1'),
      reasoning('r2'),
      toolSingle('t1'),
      reasoning('r3'),
    ]);

    expect(runs.map((run) => run.kind)).toEqual(['thought', 'tool', 'thought']);
    expect(runs[0]?.items.map((item) => item.type)).toEqual(['reasoning', 'reasoning']);
    expect(runs[1]?.items).toHaveLength(1);
    expect(runs[2]?.items).toHaveLength(1);
  });

  test('工具组与单个工具同类：read → tool-group(read) 不切 run', () => {
    const runs = groupProcessItemsIntoRuns([
      toolSingle('t1'),
      toolGroup([tool('g1'), tool('g2')]),
      toolSingle('t2'),
    ]);

    expect(runs).toHaveLength(1);
    expect(runs[0]?.kind).toBe('tool');
    expect(runs[0]?.items).toHaveLength(3);
  });

  test('事件自成一类：工具 → 事件 → 工具 → 三个 run', () => {
    const runs = groupProcessItemsIntoRuns([
      toolSingle('t1'),
      event('e1', { kind: 'task', status: 'completed' }),
      toolSingle('t2'),
    ]);

    expect(runs.map((run) => run.kind)).toEqual(['tool', 'event', 'tool']);
  });

  test('run key 取 run 内首项的稳定标识（展开 / 收起不重建子树）', () => {
    const runs = groupProcessItemsIntoRuns([reasoning('r1'), reasoning('r2'), toolSingle('t1')]);

    expect(runs[0]?.key).toBe('run:thought:r1');
    expect(runs[1]?.key).toBe('run:tool:t1');
  });

  test('空入参返回空数组（不凭空造 run）', () => {
    expect(groupProcessItemsIntoRuns([])).toEqual([]);
  });

  test('空思考块不产出 run，也不切断两侧的同类 run', () => {
    // 12 轮工具的常态：每轮一个空思考块 + 一个工具。空思考若自成一 run，
    // 展开体里就是一串只有「思考」二字、点开什么都没有的空行。
    const runs = groupProcessItemsIntoRuns([
      reasoning('r1', ''),
      toolSingle('t1'),
      reasoning('r2', '   '),
      toolSingle('t2'),
    ]);

    expect(runs.map((run) => run.kind)).toEqual(['tool']);
    expect(runs[0]?.items.map((item) => item.type)).toEqual(['tool-single', 'tool-single']);
  });

  test('全是空思考块时返回空数组（不渲染任何 run）', () => {
    expect(groupProcessItemsIntoRuns([reasoning('r1', ''), reasoning('r2', '  ')])).toEqual([]);
  });

  test('不修改入参（run 内是原元素引用，只读派生）', () => {
    const items: ExecutionProcessItem[] = [reasoning('r1'), reasoning('r2'), toolSingle('t1')];
    const snapshot = JSON.parse(JSON.stringify(items)) as unknown[];
    const runs = groupProcessItemsIntoRuns(items);

    expect(runs[0]?.items[0]).toBe(items[0]);
    expect(JSON.parse(JSON.stringify(items))).toEqual(snapshot);
  });
});
