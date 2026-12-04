/**
 * `compaction-transcript` 的行为契约。
 *
 * 三条最该钉住的语义（都是「数字看起来对、其实错」的形态）：
 *   1. **两次压缩不能重复统计**——第 2 段的覆盖范围从第 1 段保留的起点开始算；
 *   2. **缺 `tailStartMessageId` 时宁可少报**——退到 marker 位置，不是「整段历史」；
 *   3. **`synthetic` 不并进 `assistant`**——否则「助手回了 N 条」虚高。
 */

import type { Message, MessageContent } from '@openAwork/shared';
import { describe, expect, it } from 'vitest';
import {
  buildCompactionMarkerContent,
  type CompactionMarkerRecord,
} from '../../compaction/compaction-marker.js';
import {
  COMPACTION_PREVIEW_CHARS,
  collectCompactionSegments,
  computeCompactionSegmentStats,
  renderCompactionSegmentMarkdown,
  renderCompactionTranscriptMarkdown,
} from '../../compaction/compaction-transcript.js';

const SOURCE = 'test-transcript';
const OPTIONS = { source: SOURCE };

function message(input: {
  content?: MessageContent[];
  createdAt?: number;
  id: string;
  role: Message['role'];
}): Message {
  return {
    content: input.content ?? [{ type: 'text', text: `${input.id} 的正文` }],
    createdAt: input.createdAt ?? 1_700_000_000_000,
    id: input.id,
    role: input.role,
  };
}

function markerMessage(input: {
  createdAt?: number;
  id: string;
  marker: Omit<CompactionMarkerRecord, 'summary'> & { summary?: string };
}): Message {
  const built = buildCompactionMarkerContent({
    ...(input.marker.omittedMessages !== undefined
      ? { omittedMessages: input.marker.omittedMessages }
      : {}),
    ...(input.marker.tailStartMessageId !== undefined
      ? { tailStartMessageId: input.marker.tailStartMessageId }
      : {}),
    source: SOURCE,
    summary: input.marker.summary ?? '这是摘要正文',
    trigger: input.marker.trigger,
  });
  return {
    content: built.content,
    createdAt: input.createdAt ?? 1_700_000_000_000,
    id: input.id,
    role: 'assistant',
  };
}

describe('computeCompactionSegmentStats', () => {
  it('按角色分别计数，synthetic 不并进 assistant', () => {
    const stats = computeCompactionSegmentStats([
      message({ id: 'u1', role: 'user' }),
      message({
        content: [
          { type: 'text', text: '先跑测试' },
          { type: 'tool_call', input: {}, toolCallId: 'tc1', toolName: 'bash' },
          { type: 'tool_call', input: {}, toolCallId: 'tc2', toolName: 'read' },
        ],
        id: 'a1',
        role: 'assistant',
      }),
      message({ id: 't1', role: 'tool' }),
      message({ id: 's1', role: 'synthetic' }),
      message({ id: 'u2', role: 'user' }),
    ]);

    expect(stats).toMatchObject({
      assistantMessages: 1,
      syntheticMessages: 1,
      toolCalls: 2,
      toolMessages: 1,
      totalMessages: 5,
      userMessages: 2,
    });
  });

  it('时间跨度取段内最早与最晚', () => {
    const stats = computeCompactionSegmentStats([
      message({ createdAt: 1_700_000_500_000, id: 'm1', role: 'user' }),
      message({ createdAt: 1_700_000_000_000, id: 'm2', role: 'assistant' }),
      message({ createdAt: 1_700_000_900_000, id: 'm3', role: 'user' }),
    ]);

    expect(stats.startedAt).toBe(1_700_000_000_000);
    expect(stats.endedAt).toBe(1_700_000_900_000);
  });

  it('空段不产生时间字段', () => {
    const stats = computeCompactionSegmentStats([]);

    expect(stats.totalMessages).toBe(0);
    expect(stats.startedAt).toBeUndefined();
    expect(stats.endedAt).toBeUndefined();
  });
});

describe('collectCompactionSegments', () => {
  it('没有 marker 时返回空数组', () => {
    const segments = collectCompactionSegments(
      [message({ id: 'u1', role: 'user' }), message({ id: 'a1', role: 'assistant' })],
      OPTIONS,
    );

    expect(segments).toEqual([]);
  });

  it('单次压缩覆盖「历史开头到保留起点」之间的消息', () => {
    const segments = collectCompactionSegments(
      [
        message({ id: 'u1', role: 'user' }),
        message({ id: 'a1', role: 'assistant' }),
        markerMessage({
          id: 'marker-1',
          marker: { tailStartMessageId: 'u2', trigger: 'token-threshold' },
        }),
        message({ id: 'u2', role: 'user' }),
      ],
      OPTIONS,
    );

    expect(segments).toHaveLength(1);
    expect(segments[0]?.index).toBe(1);
    expect(segments[0]?.marker.trigger).toBe('token-threshold');
    expect(segments[0]?.coveredMessages.map((item) => item.id)).toEqual(['u1', 'a1']);
  });

  it('两次压缩不重复统计第一次保留的部分', () => {
    const segments = collectCompactionSegments(
      [
        message({ id: 'u1', role: 'user' }),
        message({ id: 'a1', role: 'assistant' }),
        markerMessage({
          id: 'marker-1',
          marker: { tailStartMessageId: 'u2', trigger: 'token-threshold' },
        }),
        // 第一次压缩保留的 tail —— 这一段**不得**出现在第二段的覆盖范围里。
        message({ id: 'u2', role: 'user' }),
        message({ id: 'a2', role: 'assistant' }),
        markerMessage({
          id: 'marker-2',
          marker: { tailStartMessageId: 'u3', trigger: 'manual' },
        }),
        message({ id: 'u3', role: 'user' }),
      ],
      OPTIONS,
    );

    expect(segments).toHaveLength(2);
    expect(segments[0]?.coveredMessages.map((item) => item.id)).toEqual(['u1', 'a1']);
    // 关键：只有 u2 / a2，没有重复的 u1 / a1。
    expect(segments[1]?.coveredMessages.map((item) => item.id)).toEqual(['u2', 'a2']);
    expect(segments[1]?.index).toBe(2);
    expect(segments[1]?.marker.trigger).toBe('manual');
  });

  it('缺 tailStartMessageId 时退到 marker 位置，且不把后续消息算进来', () => {
    const segments = collectCompactionSegments(
      [
        message({ id: 'u1', role: 'user' }),
        markerMessage({ id: 'marker-1', marker: { trigger: 'legacy' } }),
        message({ id: 'u2', role: 'user' }),
        message({ id: 'a2', role: 'assistant' }),
      ],
      OPTIONS,
    );

    expect(segments).toHaveLength(1);
    // 只覆盖 marker 之前那一条：宁可少报，也不要把后面的消息算成「被压缩」。
    expect(segments[0]?.coveredMessages.map((item) => item.id)).toEqual(['u1']);
  });

  it('tailStartMessageId 指向不存在的消息时同样退到 marker 位置', () => {
    const segments = collectCompactionSegments(
      [
        message({ id: 'u1', role: 'user' }),
        markerMessage({
          id: 'marker-1',
          marker: { tailStartMessageId: 'does-not-exist', trigger: 'token-threshold' },
        }),
        message({ id: 'u2', role: 'user' }),
      ],
      OPTIONS,
    );

    expect(segments[0]?.coveredMessages.map((item) => item.id)).toEqual(['u1']);
  });

  it('两次压缩之间没有新消息时该段覆盖为空', () => {
    const segments = collectCompactionSegments(
      [
        message({ id: 'u1', role: 'user' }),
        markerMessage({
          id: 'marker-1',
          marker: { tailStartMessageId: 'u2', trigger: 'token-threshold' },
        }),
        markerMessage({
          id: 'marker-2',
          marker: { tailStartMessageId: 'u2', trigger: 'token-threshold' },
        }),
        message({ id: 'u2', role: 'user' }),
      ],
      OPTIONS,
    );

    expect(segments).toHaveLength(2);
    expect(segments[0]?.coveredMessages.map((item) => item.id)).toEqual(['u1']);
    expect(segments[1]?.coveredMessages).toEqual([]);
  });

  it('source 不匹配的 marker 被忽略', () => {
    const otherSourceMarker = markerMessage({
      id: 'marker-other',
      marker: { tailStartMessageId: 'u2', trigger: 'token-threshold' },
    });

    const segments = collectCompactionSegments(
      [message({ id: 'u1', role: 'user' }), otherSourceMarker],
      {
        source: 'another-source',
      },
    );

    expect(segments).toEqual([]);
  });
});

describe('renderCompactionSegmentMarkdown', () => {
  function singleSegment(): ReturnType<typeof collectCompactionSegments>[number] {
    const segments = collectCompactionSegments(
      [
        message({ createdAt: 1_700_000_000_000, id: 'u1', role: 'user' }),
        message({
          content: [
            { type: 'text', text: '先跑测试' },
            { type: 'tool_call', input: {}, toolCallId: 'tc1', toolName: 'bash' },
          ],
          createdAt: 1_700_000_060_000,
          id: 'a1',
          role: 'assistant',
        }),
        message({ createdAt: 1_700_000_120_000, id: 't1', role: 'tool' }),
        markerMessage({
          createdAt: 1_700_000_180_000,
          id: 'marker-1',
          marker: {
            omittedMessages: 3,
            summary: '用户要求排查一个测试失败，助手跑了测试。',
            tailStartMessageId: 'u2',
            trigger: 'token-threshold',
          },
        }),
        message({ id: 'u2', role: 'user' }),
      ],
      OPTIONS,
    );
    const segment = segments[0];
    if (segment === undefined) throw new Error('fixture 应产生一个压缩段');
    return segment;
  }

  it('标题含段号与触发原因，正文含摘要与角色拆分', () => {
    const markdown = renderCompactionSegmentMarkdown(singleSegment());

    expect(markdown).toContain('### 压缩段 1 · token-threshold');
    expect(markdown).toContain('覆盖消息：3 条（用户 1 / 助手 1 / 工具 1）');
    expect(markdown).toContain('工具调用：1 次');
    expect(markdown).toContain('网关上报的省略条数：3');
    expect(markdown).toContain('保留起点：`u2`');
    // 摘要必须完整给出——导出后离开系统仍要能读懂。
    expect(markdown).toContain('用户要求排查一个测试失败，助手跑了测试。');
    expect(markdown).toContain('- **用户**：u1 的正文');
    expect(markdown).toContain('- **助手**：先跑测试 [调用 bash]');
    expect(markdown).toContain('- **工具**：t1 的正文');
  });

  it('空覆盖段给出解释而不是空白', () => {
    const segments = collectCompactionSegments(
      [
        markerMessage({ id: 'marker-1', marker: { trigger: 'token-threshold' } }),
        message({ id: 'u1', role: 'user' }),
      ],
      OPTIONS,
    );
    const segment = segments[0];
    if (segment === undefined) throw new Error('fixture 应产生一个压缩段');

    expect(renderCompactionSegmentMarkdown(segment)).toContain('没有新消息');
  });

  it('超长正文被截断并加省略号', () => {
    const longText = '很长的正文'.repeat(100);
    const segments = collectCompactionSegments(
      [
        message({ content: [{ type: 'text', text: longText }], id: 'u1', role: 'user' }),
        markerMessage({
          id: 'marker-1',
          marker: { tailStartMessageId: 'u2', trigger: 'token-threshold' },
        }),
        message({ id: 'u2', role: 'user' }),
      ],
      OPTIONS,
    );
    const segment = segments[0];
    if (segment === undefined) throw new Error('fixture 应产生一个压缩段');

    const markdown = renderCompactionSegmentMarkdown(segment);
    expect(markdown).toContain('…');
    // 预览行不该把整段正文都铺出来。
    expect(markdown.length).toBeLessThan(longText.length);
    expect(markdown).toContain(longText.slice(0, COMPACTION_PREVIEW_CHARS));
  });

  it('工具结果失败会被标注出来', () => {
    const segments = collectCompactionSegments(
      [
        message({
          content: [{ type: 'tool_result', isError: true, output: 'boom', toolCallId: 'tc1' }],
          id: 't1',
          role: 'tool',
        }),
        markerMessage({
          id: 'marker-1',
          marker: { tailStartMessageId: 'u2', trigger: 'token-threshold' },
        }),
        message({ id: 'u2', role: 'user' }),
      ],
      OPTIONS,
    );
    const segment = segments[0];
    if (segment === undefined) throw new Error('fixture 应产生一个压缩段');

    expect(renderCompactionSegmentMarkdown(segment)).toContain('[结果 · 失败]');
  });
});

describe('renderCompactionTranscriptMarkdown', () => {
  it('无压缩时给出明确提示', () => {
    const markdown = renderCompactionTranscriptMarkdown({ segments: [] });

    expect(markdown).toContain('# 上下文压缩记录');
    expect(markdown).toContain('没有发生过上下文压缩');
  });

  it('有压缩时先给索引表再给逐段正文', () => {
    const segments = collectCompactionSegments(
      [
        message({ id: 'u1', role: 'user' }),
        markerMessage({
          id: 'marker-1',
          marker: { tailStartMessageId: 'u2', trigger: 'token-threshold' },
        }),
        message({ id: 'u2', role: 'user' }),
        message({ id: 'a2', role: 'assistant' }),
        markerMessage({
          id: 'marker-2',
          marker: { tailStartMessageId: 'u3', trigger: 'manual' },
        }),
        message({ id: 'u3', role: 'user' }),
      ],
      OPTIONS,
    );

    const markdown = renderCompactionTranscriptMarkdown({
      segments,
      sessionLabel: '排查测试失败',
    });

    expect(markdown).toContain('会话：排查测试失败');
    expect(markdown).toContain('共 2 次压缩。');
    expect(markdown).toContain('| 1 | token-threshold | 1 条 | 0 次 |');
    expect(markdown).toContain('| 2 | manual | 2 条 | 0 次 |');
    // 索引在前、正文在后。
    expect(markdown.indexOf('| 段 |')).toBeLessThan(markdown.indexOf('### 压缩段 1'));
    expect(markdown).toContain('### 压缩段 2 · manual');
  });
});
