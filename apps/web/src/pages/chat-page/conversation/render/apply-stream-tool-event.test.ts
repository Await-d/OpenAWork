import { describe, expect, it } from 'vitest';
import type { LiveToolCallState } from './chat-page-utils.js';
import { applyStreamToolProgress, applyStreamToolResult } from './apply-stream-tool-event.js';

const GUI_SNAPSHOT = {
  type: 'input_image' as const,
  artifactId: 'artifact-gui-1',
  fileName: 'computer-use-final.png',
  mimeType: 'image/png',
};

describe('applyStreamToolProgress', () => {
  it('会写入 batchProgress 到 liveToolCalls', () => {
    const liveToolCalls = new Map();
    applyStreamToolProgress({
      event: {
        completedCount: 1,
        subTools: [],
        toolCallId: 't1',
        toolName: 'tool-a',
        totalCount: 2,
      },
      liveToolCalls,
    });

    expect(liveToolCalls.get('t1')?.batchProgress?.totalCount).toBe(2);
  });

  it('已完成的工具收到迟到 progress 时保持 completed，不写入新进度', () => {
    const liveToolCalls = new Map<string, LiveToolCallState>([
      [
        't1',
        {
          createdAt: 1,
          inputText: '{}',
          output: { exitCode: 0 },
          status: 'completed',
          toolCallId: 't1',
          toolName: 'bash',
        },
      ],
    ]);

    applyStreamToolProgress({
      event: {
        completedCount: 1,
        subTools: [{ index: 0, tool: 'bash', status: 'running', partialOutput: 'late' }],
        toolCallId: 't1',
        toolName: 'bash',
        totalCount: 1,
      },
      liveToolCalls,
    });

    const state = liveToolCalls.get('t1');
    expect(state?.status).toBe('completed');
    expect(state?.output).toEqual({ exitCode: 0 });
    expect(state?.batchProgress).toBeUndefined();
  });

  it('paused（待审批）工具收到批准后的 progress 会恢复 streaming', () => {
    const liveToolCalls = new Map<string, LiveToolCallState>([
      [
        't1',
        {
          createdAt: 1,
          inputText: '{}',
          status: 'paused',
          toolCallId: 't1',
          toolName: 'bash',
        },
      ],
    ]);

    applyStreamToolProgress({
      event: {
        completedCount: 0,
        subTools: [{ index: 0, tool: 'bash', status: 'running', partialOutput: 'running' }],
        toolCallId: 't1',
        toolName: 'bash',
        totalCount: 1,
      },
      liveToolCalls,
    });

    expect(liveToolCalls.get('t1')?.status).toBe('streaming');
    expect(liveToolCalls.get('t1')?.batchProgress?.subTools).toHaveLength(1);
  });
});

describe('applyStreamToolResult', () => {
  it('会更新 liveToolCalls 并返回新的 segments', () => {
    const liveToolCalls = new Map([
      [
        't1',
        {
          createdAt: 1,
          inputText: '{}',
          status: 'streaming' as const,
          toolCallId: 't1',
          toolName: 'tool-a',
        },
      ],
    ]);
    const result = applyStreamToolResult({
      accumulatedSegments: [],
      event: {
        output: { ok: true },
        toolCallId: 't1',
        toolName: 'tool-a',
      },
      committedToolCallIds: new Set(),
      hasPendingPermission: false,
      liveToolCalls,
    });

    expect(liveToolCalls.get('t1')?.status).toBe('completed');
    expect(Array.isArray(result.accumulatedSegments)).toBe(true);
  });

  it('把 tool_result 的 attachments 同时写入 liveToolCalls 与 segments', () => {
    const liveToolCalls = new Map<string, LiveToolCallState>([
      [
        'gui-1',
        {
          createdAt: 1,
          inputText: '{"instruction":"打开系统设置"}',
          status: 'streaming' as const,
          toolCallId: 'gui-1',
          toolName: 'computer_use',
        },
      ],
    ]);

    const result = applyStreamToolResult({
      accumulatedSegments: [],
      event: {
        output: '{"success":true}',
        toolCallId: 'gui-1',
        toolName: 'computer_use',
        attachments: [GUI_SNAPSHOT],
      },
      committedToolCallIds: new Set(),
      hasPendingPermission: false,
      liveToolCalls,
    });

    expect(liveToolCalls.get('gui-1')?.attachments).toEqual([GUI_SNAPSHOT]);
    expect(result.accumulatedSegments[0]).toMatchObject({
      type: 'tool',
      toolCallId: 'gui-1',
      attachments: [GUI_SNAPSHOT],
    });
  });

  it('不带 attachments 时不写入字段，且保留上一次已写入的附件', () => {
    const liveToolCalls = new Map<string, LiveToolCallState>([
      [
        'gui-1',
        {
          createdAt: 1,
          inputText: '{}',
          status: 'streaming' as const,
          toolCallId: 'gui-1',
          toolName: 'computer_use',
        },
      ],
    ]);

    const first = applyStreamToolResult({
      accumulatedSegments: [],
      event: {
        output: '{"success":true}',
        toolCallId: 'gui-1',
        toolName: 'computer_use',
        attachments: [GUI_SNAPSHOT],
      },
      committedToolCallIds: new Set(),
      hasPendingPermission: false,
      liveToolCalls,
    });
    const second = applyStreamToolResult({
      accumulatedSegments: first.accumulatedSegments,
      event: {
        output: 'ok',
        toolCallId: 'gui-1',
        toolName: 'computer_use',
      },
      committedToolCallIds: new Set(),
      hasPendingPermission: false,
      liveToolCalls,
    });

    expect(liveToolCalls.get('gui-1')?.attachments).toEqual([GUI_SNAPSHOT]);
    expect(second.accumulatedSegments[0]).toMatchObject({
      type: 'tool',
      attachments: [GUI_SNAPSHOT],
    });
  });

  /**
   * 幽灵消息的防线。
   *
   * 场景：`done(tool_permission)` 把某一轮提交进 messages（`liveToolCalls.clear()`），
   * 紧接着同一个 `toolCallId` 的 `tool_result` 又到了一次。若这里继续走
   * `applyToolResultToStreamingSegment`，在当前 segments（已属于**下一轮**）里匹配
   * 不到它，就会 push 一个 `toolName='tool'` 的占位段 —— 界面上多出一条只有工具卡、
   * 服务端并不存在的消息，且位置落在后续正文之后；刷新走服务端快照所以看不到。
   *
   * 正确行为：整段跳过（segments 原样返回、不写 liveToolCalls），结果由调用方的
   * `applyToolResultToLocalAssistantMessages` 回写到那条已提交消息。
   */
  it('toolCallId 已随某轮提交时完全不改 segments 与 liveToolCalls', () => {
    const liveToolCalls = new Map<string, LiveToolCallState>();
    const segments = [{ id: 'msg:text', type: 'text' as const, text: '新一轮正文' }];

    const result = applyStreamToolResult({
      accumulatedSegments: segments,
      event: { output: 'ok', toolCallId: 'call-committed', toolName: 'bash' },
      committedToolCallIds: new Set(['call-committed']),
      hasPendingPermission: false,
      liveToolCalls,
    });

    // 原样返回（引用相等 ⇒ 没有产生任何占位段）
    expect(result.accumulatedSegments).toBe(segments);
    expect(result.accumulatedSegments.filter((part) => part.type === 'tool')).toHaveLength(0);
    // 不写 liveToolCalls：否则 `shouldStartNewRound` 的异常工具表会污染切轮判定
    expect(liveToolCalls.size).toBe(0);
  });

  it('未提交的 toolCallId 仍走原路径（attach / 重连的占位段不能被误伤）', () => {
    const liveToolCalls = new Map<string, LiveToolCallState>();

    const result = applyStreamToolResult({
      accumulatedSegments: [],
      event: { output: 'ok', toolCallId: 'call-live', toolName: 'bash' },
      committedToolCallIds: new Set(['call-other']),
      hasPendingPermission: false,
      liveToolCalls,
    });

    expect(result.accumulatedSegments).toHaveLength(1);
    expect(result.accumulatedSegments[0]).toMatchObject({
      type: 'tool',
      toolCallId: 'call-live',
      toolName: 'bash',
    });
    expect(liveToolCalls.get('call-live')?.status).toBe('completed');
  });

  /**
   * 已提交工具仍在当前实时视图里（attach 把恢复快照的 parts 播种成 segments，
   * 历史消息里同一 `toolCallId` 也已在快照中）：`tool_result` 必须收口当前分段，
   * 否则实时气泡里的卡片会永久停在 running + `_batchProgress`，并顶掉历史消息里
   * 已更新的结果（`run_code` 子调用全部完成却一直卡在运行中的现场）。
   */
  it('已提交但当前 segments 仍含该工具时，tool_result 必须收口分段并清掉实时进度', () => {
    const liveToolCalls = new Map<string, LiveToolCallState>([
      [
        'rc1',
        {
          createdAt: 1,
          inputText: '{"code":"return 1;"}',
          status: 'streaming',
          toolCallId: 'rc1',
          toolName: 'run_code',
          batchProgress: {
            subTools: [{ index: 0, tool: 'grep', status: 'completed', durationMs: 64 }],
            completedCount: 1,
            totalCount: 1,
          },
        },
      ],
    ]);
    const segments = [
      {
        id: 'rc1',
        type: 'tool' as const,
        toolCallId: 'rc1',
        toolName: 'run_code',
        input: {
          code: 'return 1;',
          _batchProgress: {
            subTools: [{ index: 0, tool: 'grep', status: 'completed', durationMs: 64 }],
            completedCount: 1,
            totalCount: 1,
          },
        },
        status: 'running' as const,
      },
    ];

    const result = applyStreamToolResult({
      accumulatedSegments: segments,
      event: {
        output: '{"ok":true,"result":{"a":1}}',
        toolCallId: 'rc1',
        toolName: 'run_code',
      },
      committedToolCallIds: new Set(['rc1']),
      hasPendingPermission: false,
      liveToolCalls,
    });

    const toolPart = result.accumulatedSegments.find((part) => part.type === 'tool');
    expect(toolPart).toMatchObject({
      toolCallId: 'rc1',
      status: 'completed',
      output: '{"ok":true,"result":{"a":1}}',
    });
    expect(
      toolPart && toolPart.type === 'tool' ? toolPart.input['_batchProgress'] : undefined,
    ).toBe(undefined);
    expect(liveToolCalls.get('rc1')?.status).toBe('completed');
    expect(liveToolCalls.get('rc1')?.batchProgress).toBeUndefined();
  });

  /**
   * 审批续跑：已提交轮的 `tool_progress` 会为旧 `toolCallId` 重建 `liveToolCalls`
   * 条目（segments 里没有它）。`tool_result` 必须把该条目收口，但**不能**往当前
   * segments 里插占位段（那是下一轮，会变成幽灵工具卡）。
   */
  it('已提交且仅 liveToolCalls 有条目时收口 liveToolCalls 但不插占位段', () => {
    const liveToolCalls = new Map<string, LiveToolCallState>([
      [
        'rc1',
        {
          createdAt: 1,
          inputText: '{"code":"return 1;"}',
          status: 'streaming',
          toolCallId: 'rc1',
          toolName: 'run_code',
          batchProgress: {
            subTools: [{ index: 0, tool: 'grep', status: 'completed', durationMs: 64 }],
            completedCount: 1,
            totalCount: 1,
          },
        },
      ],
    ]);
    const segments = [{ id: 'msg:text', type: 'text' as const, text: '下一轮正文' }];

    const result = applyStreamToolResult({
      accumulatedSegments: segments,
      event: { output: '{"ok":true}', toolCallId: 'rc1', toolName: 'run_code' },
      committedToolCallIds: new Set(['rc1']),
      hasPendingPermission: false,
      liveToolCalls,
    });

    expect(result.accumulatedSegments).toBe(segments);
    expect(result.accumulatedSegments.filter((part) => part.type === 'tool')).toHaveLength(0);
    expect(liveToolCalls.get('rc1')?.status).toBe('completed');
    expect(liveToolCalls.get('rc1')?.output).toBe('{"ok":true}');
  });
});
