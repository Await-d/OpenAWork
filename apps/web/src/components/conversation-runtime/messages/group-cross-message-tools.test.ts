import { describe, expect, test } from 'vitest';
import type { ChatMessage } from './support.js';
import {
  detectCrossMessageToolGroups,
  findCrossMessageToolGroup,
  isMergedTailMember,
} from './group-cross-message-tools.js';

interface ToolSpec {
  name: string;
  kind?: 'tool' | 'mcp' | 'skill';
  status?: 'running' | 'paused' | 'completed' | 'failed';
  pendingPermissionRequestId?: string;
}

interface MessageSpec {
  /** 可见正文；纯空白等价于「没有正文」。 */
  text?: string;
  /** 思考块文本数组；纯空白块在 UI 上不可见。 */
  reasoningBlocks?: string[];
  status?: ChatMessage['status'];
  role?: ChatMessage['role'];
}

function createMessage(id: string, tools: ToolSpec[], spec: MessageSpec = {}): ChatMessage {
  return {
    id,
    role: spec.role ?? 'assistant',
    content: JSON.stringify({
      type: 'assistant_trace',
      payload: {
        text: spec.text ?? '',
        ...(spec.reasoningBlocks ? { reasoningBlocks: spec.reasoningBlocks } : {}),
        toolCalls: tools.map((tool, index) => ({
          toolCallId: `${id}-tool-${index}`,
          toolName: tool.name,
          ...(tool.kind ? { kind: tool.kind } : {}),
          input: {},
          output: null,
          status: tool.status ?? 'completed',
          ...(tool.pendingPermissionRequestId
            ? { pendingPermissionRequestId: tool.pendingPermissionRequestId }
            : {}),
        })),
      },
    }),
    createdAt: Date.now(),
    toolCallCount: tools.length,
    ...(spec.status ? { status: spec.status } : {}),
  } as ChatMessage;
}

function createUserMessage(id: string): ChatMessage {
  return {
    id,
    role: 'user',
    content: '继续',
    createdAt: Date.now(),
  } as ChatMessage;
}

describe('detectCrossMessageToolGroups', () => {
  test('单条消息不构成合并段', () => {
    const result = detectCrossMessageToolGroups([createMessage('m1', [{ name: 'bash' }])]);
    expect(result.size).toBe(0);
  });

  test('合并连续的同类纯工具轮', () => {
    const result = detectCrossMessageToolGroups([
      createMessage('m1', [{ name: 'bash' }]),
      createMessage('m2', [{ name: 'bash' }]),
      createMessage('m3', [{ name: 'bash' }]),
    ]);
    expect(result.size).toBe(1);
    expect(result.get(0)?.indices).toEqual([0, 1, 2]);
  });

  // 回归：旧实现要求「每轮恰好 1 个工具」，而真实会话里最常见的形态恰恰是
  // 「每轮并行 2 个 bash」，导致跨消息合并永远命中不了。
  test('每轮多个工具仍然参与合并（不再要求恰好 1 个）', () => {
    const result = detectCrossMessageToolGroups([
      createMessage('m1', [{ name: 'bash' }, { name: 'bash' }]),
      createMessage('m2', [{ name: 'bash' }, { name: 'bash' }]),
    ]);
    expect(result.size).toBe(1);
    expect(result.get(0)?.indices).toEqual([0, 1]);
    expect(result.get(0)?.toolCalls).toHaveLength(4);
  });

  // 回归：实测长会话里有 30 个 reasoning 分片是纯空白字符——UI 上什么都不渲染，
  // 但按 `reasoningBlocks.length > 0` 判定会把本该合并的连续轮静默拆开。
  test('纯空白的思考块不阻断合并（UI 不可见 ≠ 有内容）', () => {
    const result = detectCrossMessageToolGroups([
      createMessage('m1', [{ name: 'bash' }], { reasoningBlocks: [' '] }),
      createMessage('m2', [{ name: 'bash' }], { reasoningBlocks: ['', '\n\t'] }),
      createMessage('m3', [{ name: 'bash' }], { reasoningBlocks: ['   '] }),
    ]);
    expect(result.size).toBe(1);
    expect(result.get(0)?.indices).toEqual([0, 1, 2]);
  });

  test('有实际内容的思考块阻断合并', () => {
    const result = detectCrossMessageToolGroups([
      createMessage('m1', [{ name: 'bash' }]),
      createMessage('m2', [{ name: 'bash' }], { reasoningBlocks: ['先确认配置'] }),
      createMessage('m3', [{ name: 'bash' }]),
    ]);
    expect(result.size).toBe(0);
  });

  test('纯空白正文不阻断合并', () => {
    const result = detectCrossMessageToolGroups([
      createMessage('m1', [{ name: 'bash' }], { text: '  \n ' }),
      createMessage('m2', [{ name: 'bash' }], { text: '' }),
    ]);
    expect(result.size).toBe(1);
  });

  test('有正文的消息阻断合并', () => {
    const result = detectCrossMessageToolGroups([
      createMessage('m1', [{ name: 'bash' }]),
      createMessage('m2', [{ name: 'bash' }], { text: '接下来验证 DNS' }),
      createMessage('m3', [{ name: 'bash' }]),
    ]);
    expect(result.size).toBe(0);
  });

  test('groupKey 不同的连续轮分成两段', () => {
    const result = detectCrossMessageToolGroups([
      createMessage('m1', [{ name: 'bash' }]),
      createMessage('m2', [{ name: 'bash' }]),
      createMessage('m3', [{ name: 'read' }]),
      createMessage('m4', [{ name: 'read' }]),
    ]);
    expect(result.size).toBe(2);
    expect(result.get(0)?.groupKey).toBe('bash');
    expect(result.get(0)?.indices).toEqual([0, 1]);
    expect(result.get(2)?.groupKey).toBe('read');
    expect(result.get(2)?.indices).toEqual([2, 3]);
  });

  test('不同 MCP 工具名归入同一桶仍可合并', () => {
    const result = detectCrossMessageToolGroups([
      createMessage('m1', [{ name: 'mcp_sequential_thinking', kind: 'mcp' }]),
      createMessage('m2', [{ name: 'mcp_filesystem_read', kind: 'mcp' }]),
    ]);
    expect(result.size).toBe(1);
    expect(result.get(0)?.groupKey).toBe('mcp');
  });

  test('同一轮内工具跨桶则不参与合并', () => {
    const result = detectCrossMessageToolGroups([
      createMessage('m1', [{ name: 'bash' }, { name: 'read' }]),
      createMessage('m2', [{ name: 'bash' }, { name: 'read' }]),
    ]);
    expect(result.size).toBe(0);
  });

  test('运行中 / 暂停中的工具阻断合并', () => {
    const running = detectCrossMessageToolGroups([
      createMessage('m1', [{ name: 'bash' }]),
      createMessage('m2', [{ name: 'bash', status: 'running' }]),
    ]);
    expect(running.size).toBe(0);

    // 待审批在渲染数据里表现为 `status: 'paused'`：`readAssistantTracePayload`
    // 默认不传 `hasActivePendingPermissionRequest`，因此
    // `pendingPermissionRequestId` 会被 trace 解析层丢弃，只剩 status。
    const paused = detectCrossMessageToolGroups([
      createMessage('m1', [{ name: 'bash' }]),
      createMessage('m2', [{ name: 'bash', status: 'paused' }]),
    ]);
    expect(paused.size).toBe(0);
  });

  test('流式中的消息不参与合并', () => {
    const result = detectCrossMessageToolGroups([
      createMessage('m1', [{ name: 'bash' }]),
      createMessage('m2', [{ name: 'bash' }], { status: 'streaming' }),
    ]);
    expect(result.size).toBe(0);
  });

  test('用户消息打断连续段', () => {
    const result = detectCrossMessageToolGroups([
      createMessage('m1', [{ name: 'bash' }]),
      createUserMessage('u1'),
      createMessage('m2', [{ name: 'bash' }]),
    ]);
    expect(result.size).toBe(0);
  });

  test('返回的工具调用按消息顺序拼接', () => {
    const result = detectCrossMessageToolGroups([
      createMessage('m1', [{ name: 'bash' }, { name: 'bash' }]),
      createMessage('m2', [{ name: 'bash' }]),
    ]);
    expect(result.get(0)?.toolCalls.map((call) => call.toolCallId)).toEqual([
      'm1-tool-0',
      'm1-tool-1',
      'm2-tool-0',
    ]);
  });

  test('多个独立合并段各自成组', () => {
    const result = detectCrossMessageToolGroups([
      createMessage('m1', [{ name: 'bash' }]),
      createMessage('m2', [{ name: 'bash' }]),
      createUserMessage('u1'),
      createMessage('m3', [{ name: 'read' }]),
      createMessage('m4', [{ name: 'read' }]),
      createMessage('m5', [{ name: 'read' }]),
    ]);
    expect(result.size).toBe(2);
    expect(result.get(0)?.indices).toEqual([0, 1]);
    expect(result.get(3)?.indices).toEqual([3, 4, 5]);
  });

  test('不修改入参消息（只读契约）', () => {
    const messages = [
      createMessage('m1', [{ name: 'bash' }]),
      createMessage('m2', [{ name: 'bash' }]),
    ];
    const before = messages.map((message) => message.content);
    detectCrossMessageToolGroups(messages);
    expect(messages.map((message) => message.content)).toEqual(before);
  });
});

describe('isMergedTailMember', () => {
  test('段首不标记，段内其余标记为 tail', () => {
    const groups = detectCrossMessageToolGroups([
      createMessage('m1', [{ name: 'bash' }]),
      createMessage('m2', [{ name: 'bash' }]),
      createMessage('m3', [{ name: 'bash' }]),
    ]);
    expect(isMergedTailMember(0, groups)).toBe(false);
    expect(isMergedTailMember(1, groups)).toBe(true);
    expect(isMergedTailMember(2, groups)).toBe(true);
    expect(isMergedTailMember(3, groups)).toBe(false);
  });
});

describe('findCrossMessageToolGroup', () => {
  test('段首与段内成员都能取到所属段', () => {
    const groups = detectCrossMessageToolGroups([
      createMessage('m1', [{ name: 'bash' }]),
      createMessage('m2', [{ name: 'bash' }]),
    ]);
    expect(findCrossMessageToolGroup(0, groups)?.indices).toEqual([0, 1]);
    expect(findCrossMessageToolGroup(1, groups)?.indices).toEqual([0, 1]);
    expect(findCrossMessageToolGroup(2, groups)).toBeUndefined();
  });
});
