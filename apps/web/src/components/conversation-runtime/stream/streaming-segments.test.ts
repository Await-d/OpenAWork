/**
 * Regression coverage for the wire-faithful streaming segment accumulator.
 *
 * These tests pin the contract that ChatPage relies on while consuming the
 * gateway's interleaved `text_delta` / `thinking_delta` / `tool_call_delta` /
 * `tool_result` events:
 *
 * 1. Trailing-segment extension — repeated deltas of the same kind/key
 *    coalesce in place, so we don't open a new segment for every chunk.
 * 2. Wire ordering preserved — reasoning interleaved with text/tool yields
 *    multiple reasoning segments in the original arrival order, not a
 *    single "merged" reasoning segment that jumps positions.
 * 3. Tool result ↔ tool call binding — `applyToolResultToStreamingSegment`
 *    only updates the segment whose `toolCallId` matches the event, so
 *    multi-tool rounds never cross-pollinate output / status.
 */
import { describe, expect, it } from 'vitest';
import {
  appendStreamingTextDelta,
  appendStreamingThinkingDelta,
  applyToolProgressToStreamingSegment,
  applyToolResultToStreamingSegment,
  markStreamingReasoningSegmentEnded,
  segmentsFromRecoverySnapshot,
  settleRunningToolSegments,
  upsertStreamingToolSegment,
} from './streaming-segments.js';
import type { ChatMessagePart, ChatReasoningPart, ChatToolPart } from '../messages/support.js';

const MESSAGE_ID = 'msg-1';

/** `computer_use` 最终截图的 tool result 附件形态（网关只下发 artifactId）。 */
const GUI_SNAPSHOT = {
  type: 'input_image' as const,
  artifactId: 'artifact-gui-1',
  fileName: 'computer-use-final.png',
  mimeType: 'image/png',
};

interface ReasoningMeta {
  blockKey: string;
}

function makeReasoningMetaMap(): Map<string, ReasoningMeta> {
  return new Map();
}

describe('appendStreamingTextDelta', () => {
  it('extends the trailing text segment for chained deltas', () => {
    let segments: ChatMessagePart[] = [];
    segments = appendStreamingTextDelta(segments, 'hello ', MESSAGE_ID);
    segments = appendStreamingTextDelta(segments, 'world', MESSAGE_ID);
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({ type: 'text', text: 'hello world' });
  });

  it('opens a new text segment when the trailing segment is non-text', () => {
    const meta = makeReasoningMetaMap();
    let segments: ChatMessagePart[] = [];
    segments = appendStreamingThinkingDelta(
      segments,
      meta,
      { delta: 'thinking', itemId: 'r1' },
      MESSAGE_ID,
    );
    segments = appendStreamingTextDelta(segments, 'answer', MESSAGE_ID);
    expect(segments.map((s) => s.type)).toEqual(['reasoning', 'text']);
  });

  it('returns the same array when the delta is empty', () => {
    const before: ChatMessagePart[] = [{ id: `${MESSAGE_ID}:text`, type: 'text', text: 'a' }];
    const after = appendStreamingTextDelta(before, '', MESSAGE_ID);
    expect(after).toBe(before);
  });
});

describe('appendStreamingThinkingDelta', () => {
  it('extends the trailing reasoning segment for the same blockKey', () => {
    const meta = makeReasoningMetaMap();
    let segments: ChatMessagePart[] = [];
    segments = appendStreamingThinkingDelta(
      segments,
      meta,
      { delta: 'foo', itemId: 'r1', occurredAt: 100 },
      MESSAGE_ID,
    );
    segments = appendStreamingThinkingDelta(
      segments,
      meta,
      { delta: 'bar', itemId: 'r1', occurredAt: 200 },
      MESSAGE_ID,
    );
    expect(segments).toHaveLength(1);
    const reasoning = segments[0] as ChatReasoningPart;
    expect(reasoning.text).toBe('foobar');
    // startedAt sticks to the first delta's occurredAt.
    expect(reasoning.startedAt).toBe(100);
  });

  it('opens a new segment when text interrupts the reasoning run', () => {
    const meta = makeReasoningMetaMap();
    let segments: ChatMessagePart[] = [];
    segments = appendStreamingThinkingDelta(
      segments,
      meta,
      { delta: 'A1', itemId: 'r1' },
      MESSAGE_ID,
    );
    segments = appendStreamingTextDelta(segments, 'mid', MESSAGE_ID);
    segments = appendStreamingThinkingDelta(
      segments,
      meta,
      { delta: 'A2', itemId: 'r1' },
      MESSAGE_ID,
    );
    // Two reasoning segments interleaved with text — wire ordering preserved.
    expect(segments.map((s) => s.type)).toEqual(['reasoning', 'text', 'reasoning']);
    expect((segments[0] as ChatReasoningPart).text).toBe('A1');
    expect((segments[2] as ChatReasoningPart).text).toBe('A2');
  });

  it('opens a new segment when a different blockKey arrives', () => {
    const meta = makeReasoningMetaMap();
    let segments: ChatMessagePart[] = [];
    segments = appendStreamingThinkingDelta(
      segments,
      meta,
      { delta: 'A', itemId: 'r1' },
      MESSAGE_ID,
    );
    segments = appendStreamingThinkingDelta(
      segments,
      meta,
      { delta: 'B', itemId: 'r2' },
      MESSAGE_ID,
    );
    expect(segments).toHaveLength(2);
    expect((segments[0] as ChatReasoningPart).text).toBe('A');
    expect((segments[1] as ChatReasoningPart).text).toBe('B');
  });

  it('treats outputIndex/summaryIndex as identity when itemId is absent', () => {
    const meta = makeReasoningMetaMap();
    let segments: ChatMessagePart[] = [];
    segments = appendStreamingThinkingDelta(
      segments,
      meta,
      { delta: 'A', outputIndex: 0, summaryIndex: 0 },
      MESSAGE_ID,
    );
    segments = appendStreamingThinkingDelta(
      segments,
      meta,
      { delta: 'B', outputIndex: 0, summaryIndex: 0 },
      MESSAGE_ID,
    );
    expect(segments).toHaveLength(1);
    expect((segments[0] as ChatReasoningPart).text).toBe('AB');
  });

  it('returns the same array for an empty delta', () => {
    const meta = makeReasoningMetaMap();
    const before: ChatMessagePart[] = [];
    const after = appendStreamingThinkingDelta(
      before,
      meta,
      { delta: '', itemId: 'r1' },
      MESSAGE_ID,
    );
    expect(after).toBe(before);
  });
});

describe('markStreamingReasoningSegmentEnded', () => {
  it('marks every segment that shares the chunk blockKey', () => {
    const meta = makeReasoningMetaMap();
    let segments: ChatMessagePart[] = [];
    segments = appendStreamingThinkingDelta(
      segments,
      meta,
      { delta: 'A1', itemId: 'r1' },
      MESSAGE_ID,
    );
    segments = appendStreamingTextDelta(segments, 'gap', MESSAGE_ID);
    segments = appendStreamingThinkingDelta(
      segments,
      meta,
      { delta: 'A2', itemId: 'r1' },
      MESSAGE_ID,
    );
    segments = markStreamingReasoningSegmentEnded(segments, meta, {
      itemId: 'r1',
      occurredAt: 999,
    });

    const reasoning = segments.filter((s): s is ChatReasoningPart => s.type === 'reasoning');
    expect(reasoning).toHaveLength(2);
    for (const part of reasoning) {
      expect(part.endedAt).toBe(999);
    }
  });

  it('only closes the targeted block when other blockKeys exist', () => {
    const meta = makeReasoningMetaMap();
    let segments: ChatMessagePart[] = [];
    segments = appendStreamingThinkingDelta(
      segments,
      meta,
      { delta: 'A', itemId: 'r1' },
      MESSAGE_ID,
    );
    segments = appendStreamingThinkingDelta(
      segments,
      meta,
      { delta: 'B', itemId: 'r2' },
      MESSAGE_ID,
    );
    segments = markStreamingReasoningSegmentEnded(segments, meta, {
      itemId: 'r1',
      occurredAt: 555,
    });
    const [first, second] = segments as ChatReasoningPart[];
    expect(first?.endedAt).toBe(555);
    expect(second?.endedAt).toBeUndefined();
  });

  it('closes every open reasoning segment when the chunk lacks identity', () => {
    const meta = makeReasoningMetaMap();
    let segments: ChatMessagePart[] = [];
    segments = appendStreamingThinkingDelta(
      segments,
      meta,
      { delta: 'A', itemId: 'r1' },
      MESSAGE_ID,
    );
    segments = appendStreamingThinkingDelta(
      segments,
      meta,
      { delta: 'B', itemId: 'r2' },
      MESSAGE_ID,
    );
    segments = markStreamingReasoningSegmentEnded(segments, meta, { occurredAt: 100 });
    const [first, second] = segments as ChatReasoningPart[];
    expect(first?.endedAt).toBe(100);
    expect(second?.endedAt).toBe(100);
  });

  it('returns the same array when nothing changes', () => {
    const meta = makeReasoningMetaMap();
    const before: ChatMessagePart[] = [];
    const after = markStreamingReasoningSegmentEnded(before, meta, { itemId: 'r1' });
    expect(after).toBe(before);
  });
});

describe('upsertStreamingToolSegment', () => {
  it('appends a new tool segment at the current end of the list', () => {
    let segments: ChatMessagePart[] = [{ id: `${MESSAGE_ID}:text`, type: 'text', text: 'hi' }];
    segments = upsertStreamingToolSegment(segments, {
      toolCallId: 'tool-1',
      toolName: 'echo',
      input: { msg: 'hi' },
    });
    expect(segments.map((s) => s.type)).toEqual(['text', 'tool']);
    const tool = segments[1] as ChatToolPart;
    expect(tool.toolCallId).toBe('tool-1');
    expect(tool.input).toEqual({ msg: 'hi' });
    expect(tool.status).toBe('running');
  });

  it('updates the existing tool segment in place by toolCallId', () => {
    let segments: ChatMessagePart[] = [];
    segments = upsertStreamingToolSegment(segments, {
      toolCallId: 'tool-1',
      toolName: 'echo',
      input: { msg: 'h' },
    });
    segments = upsertStreamingToolSegment(segments, {
      toolCallId: 'tool-1',
      toolName: 'echo',
      input: { msg: 'hello' },
    });
    expect(segments).toHaveLength(1);
    const tool = segments[0] as ChatToolPart;
    expect(tool.input).toEqual({ msg: 'hello' });
  });

  it('keeps two distinct tool segments when toolCallIds differ', () => {
    let segments: ChatMessagePart[] = [];
    segments = upsertStreamingToolSegment(segments, {
      toolCallId: 'tool-1',
      toolName: 'echo',
      input: {},
    });
    segments = upsertStreamingToolSegment(segments, {
      toolCallId: 'tool-2',
      toolName: 'fetch',
      input: {},
    });
    expect(segments.map((s) => (s as ChatToolPart).toolCallId)).toEqual(['tool-1', 'tool-2']);
  });
});

describe('applyToolProgressToStreamingSegment', () => {
  it('把实时输出写进匹配工具段的 input._batchProgress，并保留原有入参', () => {
    let segments: ChatMessagePart[] = [];
    segments = upsertStreamingToolSegment(segments, {
      toolCallId: 'tool-bash',
      toolName: 'bash',
      input: { command: 'bun test' },
    });

    const after = applyToolProgressToStreamingSegment(segments, {
      toolCallId: 'tool-bash',
      subTools: [{ index: 0, tool: 'bash', status: 'running', partialOutput: 'PASS 1 test' }],
      completedCount: 0,
      totalCount: 1,
    });

    const tool = after[0] as ChatToolPart;
    expect(tool.input['command']).toBe('bun test');
    expect(tool.input['_batchProgress']).toEqual({
      subTools: [{ index: 0, tool: 'bash', status: 'running', partialOutput: 'PASS 1 test' }],
      completedCount: 0,
      totalCount: 1,
    });
    // 旧数组不被修改，React 才能识别引用变化。
    expect((segments[0] as ChatToolPart).input['_batchProgress']).toBeUndefined();
  });

  it('只更新匹配的 toolCallId，不触碰其它工具段', () => {
    let segments: ChatMessagePart[] = [];
    segments = upsertStreamingToolSegment(segments, {
      toolCallId: 'tool-1',
      toolName: 'bash',
      input: {},
    });
    segments = upsertStreamingToolSegment(segments, {
      toolCallId: 'tool-2',
      toolName: 'bash',
      input: {},
    });

    const after = applyToolProgressToStreamingSegment(segments, {
      toolCallId: 'tool-2',
      subTools: [{ index: 0, tool: 'bash', status: 'running', partialOutput: 'line' }],
      completedCount: 0,
      totalCount: 1,
    });

    expect((after[0] as ChatToolPart).input['_batchProgress']).toBeUndefined();
    expect((after[1] as ChatToolPart).input['_batchProgress']).toBeDefined();
  });

  it('paused（待审批）工具段收到批准后的 progress 会恢复 running', () => {
    let segments: ChatMessagePart[] = [];
    segments = upsertStreamingToolSegment(segments, {
      toolCallId: 'tool-bash',
      toolName: 'bash',
      input: {},
      status: 'paused',
      pendingPermissionRequestId: 'perm-1',
    });

    const after = applyToolProgressToStreamingSegment(segments, {
      toolCallId: 'tool-bash',
      subTools: [{ index: 0, tool: 'bash', status: 'running', partialOutput: 'resumed' }],
      completedCount: 0,
      totalCount: 1,
    });

    const tool = after[0] as ChatToolPart;
    expect(tool.status).toBe('running');
    expect(tool.input['_batchProgress']).toBeDefined();
    expect(tool.pendingPermissionRequestId).toBeUndefined();
  });

  it('找不到对应工具段时原样返回（progress 先于 tool_call_delta 到达）', () => {
    const before: ChatMessagePart[] = [{ id: `${MESSAGE_ID}:text`, type: 'text', text: 'hi' }];
    const after = applyToolProgressToStreamingSegment(before, {
      toolCallId: 'missing',
      subTools: [],
      completedCount: 0,
      totalCount: 1,
    });
    expect(after).toBe(before);
  });

  it('后续进度覆盖上一帧，且不把已终态的工具段改回运行中', () => {
    let segments: ChatMessagePart[] = [];
    segments = upsertStreamingToolSegment(segments, {
      toolCallId: 'tool-bash',
      toolName: 'bash',
      input: {},
      status: 'running',
    });
    segments = applyToolProgressToStreamingSegment(segments, {
      toolCallId: 'tool-bash',
      subTools: [{ index: 0, tool: 'bash', status: 'running', partialOutput: 'first' }],
      completedCount: 0,
      totalCount: 1,
    });
    segments = applyToolProgressToStreamingSegment(segments, {
      toolCallId: 'tool-bash',
      subTools: [{ index: 0, tool: 'bash', status: 'running', partialOutput: 'first\nsecond' }],
      completedCount: 0,
      totalCount: 1,
    });

    let tool = segments[0] as ChatToolPart;
    const progress = tool.input['_batchProgress'] as {
      subTools: Array<{ partialOutput?: string }>;
    };
    expect(progress.subTools[0]?.partialOutput).toBe('first\nsecond');
    expect(tool.status).toBe('running');

    // 结算时清掉实时快照；迟到的 progress 也不得把已结算的工具段改回运行中、
    // 更不能用半成品输出覆盖最终结果。
    segments = applyToolResultToStreamingSegment(segments, {
      toolCallId: 'tool-bash',
      output: { exitCode: 0 },
      status: 'completed',
    });
    segments = applyToolProgressToStreamingSegment(segments, {
      toolCallId: 'tool-bash',
      subTools: [{ index: 0, tool: 'bash', status: 'running', partialOutput: 'late' }],
      completedCount: 1,
      totalCount: 1,
    });
    tool = segments[0] as ChatToolPart;
    expect(tool.input['_batchProgress']).toBeUndefined();
    expect(tool.status).toBe('completed');
    expect(tool.output).toEqual({ exitCode: 0 });
  });
});

describe('applyToolResultToStreamingSegment', () => {
  it('binds output / status only to the matching toolCallId', () => {
    let segments: ChatMessagePart[] = [];
    segments = upsertStreamingToolSegment(segments, {
      toolCallId: 'tool-1',
      toolName: 'a',
      input: {},
    });
    segments = upsertStreamingToolSegment(segments, {
      toolCallId: 'tool-2',
      toolName: 'b',
      input: {},
    });
    segments = applyToolResultToStreamingSegment(segments, {
      toolCallId: 'tool-2',
      output: { value: 42 },
      status: 'completed',
    });
    const tools = segments.filter((s): s is ChatToolPart => s.type === 'tool');
    expect(tools[0]).toMatchObject({ toolCallId: 'tool-1', status: 'running' });
    expect(tools[0]?.output).toBeUndefined();
    expect(tools[1]).toMatchObject({
      toolCallId: 'tool-2',
      status: 'completed',
      output: { value: 42 },
    });
  });

  it('tool_result 先到时按到达位置占位，不从末尾补', () => {
    // attach/断线重连场景：同一 toolCallId 的 tool_call_delta 尚未到达，
    // 结果先到。此前的实现直接 no-op，靠后续 upsert 把工具卡片补到末尾，
    // 于是它会插到更晚到达的文本之后——位置错误。现在必须在结果到达的
    // 当前末尾就地占位。
    const segments: ChatMessagePart[] = [{ id: `${MESSAGE_ID}:text`, type: 'text', text: 'hi' }];
    const after = applyToolResultToStreamingSegment(segments, {
      toolCallId: 'tool-late',
      output: { ok: true },
      status: 'completed',
    });
    expect(after.map((s) => s.type)).toEqual(['text', 'tool']);
    expect(after[1]).toMatchObject({
      id: 'tool-late',
      type: 'tool',
      toolCallId: 'tool-late',
      toolName: 'tool',
      status: 'completed',
      output: { ok: true },
    });
  });

  it('后续 tool_call_delta 原地补齐占位，不产生第二个工具段', () => {
    let segments: ChatMessagePart[] = [{ id: `${MESSAGE_ID}:text`, type: 'text', text: 'hi' }];
    segments = applyToolResultToStreamingSegment(segments, {
      toolCallId: 'tool-late',
      output: 'done',
      status: 'completed',
    });
    const placeholderIndex = segments.findIndex(
      (segment) => segment.type === 'tool' && segment.toolCallId === 'tool-late',
    );
    segments = upsertStreamingToolSegment(segments, {
      toolCallId: 'tool-late',
      toolName: 'fetch',
      input: { url: 'https://example.com' },
      status: 'running',
    });
    const tools = segments.filter((s): s is ChatToolPart => s.type === 'tool');
    expect(tools).toHaveLength(1);
    expect(segments.findIndex((segment) => segment.type === 'tool')).toBe(placeholderIndex);
    expect(tools[0]).toMatchObject({
      toolCallId: 'tool-late',
      toolName: 'fetch',
      input: { url: 'https://example.com' },
      output: 'done',
      status: 'completed',
    });
  });

  it('把 tool result 的 attachments 写入匹配的工具段（computer_use 最终截图）', () => {
    let segments: ChatMessagePart[] = [];
    segments = upsertStreamingToolSegment(segments, {
      toolCallId: 'tool-gui',
      toolName: 'computer_use',
      input: { instruction: '打开系统设置' },
    });
    segments = applyToolResultToStreamingSegment(segments, {
      toolCallId: 'tool-gui',
      output: '{"success":true}',
      status: 'completed',
      attachments: [GUI_SNAPSHOT],
    });

    const tool = segments[0] as ChatToolPart;
    expect(tool.attachments).toEqual([GUI_SNAPSHOT]);
    expect(tool.status).toBe('completed');
  });

  it('tool_result 先到占位时同样保留 attachments', () => {
    const segments = applyToolResultToStreamingSegment([], {
      toolCallId: 'tool-gui-late',
      output: '{"success":true}',
      status: 'completed',
      attachments: [GUI_SNAPSHOT],
    });

    const tool = segments[0] as ChatToolPart;
    expect(tool.toolName).toBe('tool');
    expect(tool.attachments).toEqual([GUI_SNAPSHOT]);
  });

  it('不带 attachments 的 tool_result 不写入该字段（shape 与既有实现一致）', () => {
    const segments = applyToolResultToStreamingSegment([], {
      toolCallId: 'tool-read',
      output: 'ok',
      status: 'completed',
    });

    const tool = segments[0] as ChatToolPart;
    expect(tool.attachments).toBeUndefined();
    expect('attachments' in tool).toBe(false);
  });

  it('批准后的终态结果必须清掉上一拍的 pendingPermissionRequestId（否则折叠段永久「进行中」）', () => {
    let segments: ChatMessagePart[] = [];
    segments = upsertStreamingToolSegment(segments, {
      toolCallId: 'tool-write',
      toolName: 'write',
      input: {},
    });
    // 第一拍：撞审批 → paused + pendingPermissionRequestId。
    segments = applyToolResultToStreamingSegment(segments, {
      toolCallId: 'tool-write',
      output: { error: '等待批准' },
      isError: true,
      status: 'paused',
      pendingPermissionRequestId: 'perm-1',
    });
    expect((segments[0] as ChatToolPart).pendingPermissionRequestId).toBe('perm-1');

    // 第二拍：批准后续跑的终态结果，不带 pendingPermissionRequestId。
    segments = applyToolResultToStreamingSegment(segments, {
      toolCallId: 'tool-write',
      output: { ok: true },
      isError: false,
      status: 'completed',
      resumedAfterApproval: true,
    });

    const tool = segments[0] as ChatToolPart;
    expect(tool.status).toBe('completed');
    // 只增不减会让 `requiresVisibleToolPart` 恒真 → 折叠段永远显示「进行中」且不可折叠。
    expect(tool.pendingPermissionRequestId).toBeUndefined();
  });

  it('新的 pending 结果仍然写入 pendingPermissionRequestId（不能一刀切清空）', () => {
    let segments: ChatMessagePart[] = [];
    segments = upsertStreamingToolSegment(segments, {
      toolCallId: 'tool-write',
      toolName: 'write',
      input: {},
    });
    segments = applyToolResultToStreamingSegment(segments, {
      toolCallId: 'tool-write',
      output: { error: '等待批准' },
      isError: true,
      status: 'paused',
      pendingPermissionRequestId: 'perm-2',
    });

    expect((segments[0] as ChatToolPart).pendingPermissionRequestId).toBe('perm-2');
  });
});

describe('integration: wire ordering survives an interleaved round', () => {
  it('produces reasoning → text → reasoning → tool → text segments in order', () => {
    const meta = makeReasoningMetaMap();
    let segments: ChatMessagePart[] = [];

    // reasoning_A part 1
    segments = appendStreamingThinkingDelta(
      segments,
      meta,
      { delta: 'thinking-1 ', itemId: 'r1' },
      MESSAGE_ID,
    );
    // text "answer-A"
    segments = appendStreamingTextDelta(segments, 'answer-A', MESSAGE_ID);
    // reasoning_A part 2 (resumes the same logical block, after text)
    segments = appendStreamingThinkingDelta(
      segments,
      meta,
      { delta: 'thinking-2', itemId: 'r1' },
      MESSAGE_ID,
    );
    // tool call
    segments = upsertStreamingToolSegment(segments, {
      toolCallId: 'tool-1',
      toolName: 'fetch',
      input: { url: '...' },
    });
    // tool result
    segments = applyToolResultToStreamingSegment(segments, {
      toolCallId: 'tool-1',
      output: { ok: true },
      status: 'completed',
    });
    // follow-up text after tool
    segments = appendStreamingTextDelta(segments, ' done', MESSAGE_ID);

    expect(segments.map((s) => s.type)).toEqual(['reasoning', 'text', 'reasoning', 'tool', 'text']);
    expect((segments[0] as ChatReasoningPart).text).toBe('thinking-1 ');
    expect((segments[1] as { text: string }).text).toBe('answer-A');
    expect((segments[2] as ChatReasoningPart).text).toBe('thinking-2');
    expect((segments[3] as ChatToolPart).output).toEqual({ ok: true });
    expect((segments[4] as { text: string }).text).toBe(' done');
  });
});

describe('segmentsFromRecoverySnapshot', () => {
  it('builds reasoning parts with startedAt and endedAt from thinking blocks', () => {
    const segments = segmentsFromRecoverySnapshot(
      'recovery-1',
      [
        { key: 'indexed:0:summary:-1', text: 'plan A', startedAt: 100, endedAt: 200 },
        { key: 'indexed:1:summary:-1', text: 'plan B', startedAt: 300 },
      ],
      'Hello world',
    );
    expect(segments).toHaveLength(3);
    const [r0, r1, t0] = segments as [
      ChatReasoningPart,
      ChatReasoningPart,
      { type: string; text: string },
    ];
    expect(r0.type).toBe('reasoning');
    expect(r0.text).toBe('plan A');
    expect(r0.startedAt).toBe(100);
    expect(r0.endedAt).toBe(200);
    expect(r1.type).toBe('reasoning');
    expect(r1.text).toBe('plan B');
    expect(r1.startedAt).toBe(300);
    expect(r1.endedAt).toBeUndefined();
    expect(t0.type).toBe('text');
    expect(t0.text).toBe('Hello world');
  });

  it('skips empty thinking blocks', () => {
    const segments = segmentsFromRecoverySnapshot(
      'recovery-2',
      [
        { key: 'legacy:0', text: '   ', startedAt: 100 },
        { key: 'legacy:1', text: 'real content', startedAt: 200, endedAt: 300 },
      ],
      '',
    );
    expect(segments).toHaveLength(1);
    expect((segments[0] as ChatReasoningPart).text).toBe('real content');
    expect((segments[0] as ChatReasoningPart).endedAt).toBe(300);
  });

  it('returns empty array when no blocks and no text', () => {
    const segments = segmentsFromRecoverySnapshot('recovery-3', [], '');
    expect(segments).toHaveLength(0);
  });

  it('returns only text part when no thinking blocks', () => {
    const segments = segmentsFromRecoverySnapshot('recovery-4', [], 'just text');
    expect(segments).toHaveLength(1);
    expect(segments[0]!.type).toBe('text');
  });
});

describe('applyToolResultToStreamingSegment · 占位段的工具名', () => {
  it('占位段使用事件携带的真实工具名（续跑场景不会再有 tool_call_delta 补齐）', () => {
    const segments = applyToolResultToStreamingSegment([], {
      toolCallId: 'call-resume-1',
      toolName: 'AskUserQuestion',
      isError: false,
      output: 'question text="方案 A"',
      status: 'completed',
    });
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({
      type: 'tool',
      toolCallId: 'call-resume-1',
      toolName: 'AskUserQuestion',
    });
  });

  it('未携带 toolName 时保持既有回退值 tool', () => {
    const segments = applyToolResultToStreamingSegment([], { toolCallId: 'call-plain-1' });
    expect(segments[0]).toMatchObject({ type: 'tool', toolName: 'tool' });
  });
});

describe('settleRunningToolSegments', () => {
  it('把仍停在 running 的工具分片收口为 completed，保留实时进度且不动 paused / 终态', () => {
    const segments: ChatMessagePart[] = [
      { id: 'r1', type: 'reasoning', text: 'thinking' },
      {
        id: 'rc-running',
        type: 'tool',
        toolCallId: 'rc-running',
        toolName: 'run_code',
        input: {
          code: 'return 1;',
          _batchProgress: {
            subTools: [{ index: 0, tool: 'grep', status: 'completed', durationMs: 64 }],
            completedCount: 1,
            totalCount: 1,
          },
        },
        status: 'running',
      },
      {
        id: 'rc-paused',
        type: 'tool',
        toolCallId: 'rc-paused',
        toolName: 'bash',
        input: {},
        status: 'paused',
        pendingPermissionRequestId: 'perm-1',
      },
      {
        id: 'rc-done',
        type: 'tool',
        toolCallId: 'rc-done',
        toolName: 'read',
        input: {},
        status: 'completed',
        output: 'ok',
      },
    ];

    const settled = settleRunningToolSegments(segments);

    expect(settled).not.toBe(segments);
    expect(
      settled.find((part) => part.type === 'tool' && part.toolCallId === 'rc-running'),
    ).toMatchObject({
      status: 'completed',
      input: { _batchProgress: { completedCount: 1, totalCount: 1 } },
    });
    expect(
      settled.find((part) => part.type === 'tool' && part.toolCallId === 'rc-paused'),
    ).toMatchObject({
      status: 'paused',
    });
    expect(
      settled.find((part) => part.type === 'tool' && part.toolCallId === 'rc-done'),
    ).toMatchObject({
      status: 'completed',
      output: 'ok',
    });
  });

  it('没有 running 工具分片时原样返回（不产生新数组）', () => {
    const segments: ChatMessagePart[] = [{ id: 'r1', type: 'reasoning', text: 'thinking' }];
    expect(settleRunningToolSegments(segments)).toBe(segments);
  });
});
