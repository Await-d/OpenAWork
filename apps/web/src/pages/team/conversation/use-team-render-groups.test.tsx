// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, renderHook } from '@testing-library/react';
import {
  createAssistantTraceContent,
  type ChatMessage,
} from '../../../components/conversation-runtime/messages/support.js';
import type { ChatRenderGroup } from '../../../components/chat/message/chat-message-group-list.js';
import type { ResolveInlinePermissionActionsFn } from '../../../components/chat/session/ChatPageSections.js';
import { TEAM_STREAMING_MESSAGE_ID } from './build-team-message-entries.js';
import { useTeamRenderGroups, type UseTeamRenderGroupsInput } from './use-team-render-groups.js';

afterEach(() => {
  cleanup();
});

/**
 * 取回消息组：协议已改为判别联合（`kind`），访问 `.entries` 前必须窄化。
 * 实际不是消息组时直接让测试失败（而不是静默跳过断言）。
 */
function requireMessageGroup(
  group: ChatRenderGroup | undefined,
): ChatRenderGroup & { kind: 'messages' } {
  if (group?.kind !== 'messages') {
    throw new Error(`期望消息组，实际为 ${String(group?.kind)}`);
  }
  return group;
}

function renderGroups(initialProps: UseTeamRenderGroupsInput) {
  return renderHook((props: UseTeamRenderGroupsInput) => useTeamRenderGroups(props), {
    initialProps,
  });
}

describe('useTeamRenderGroups', () => {
  it('对重复 message id 只生成一个渲染 entry，并避免覆盖流式占位 id', () => {
    const { result } = renderGroups({
      messages: [
        {
          id: 'same-id',
          role: 'user',
          content: '重复消息',
        },
        {
          id: 'same-id',
          role: 'user',
          content: '重复消息',
        },
        {
          id: TEAM_STREAMING_MESSAGE_ID,
          role: 'assistant',
          content: '旧的流式快照',
        },
      ],
      roleLayer: 'executor',
      visibleStreaming: true,
      streamBuffer: '当前流式内容',
      streamingSegments: [],
      buildEntryActions: () => [],
    });

    const entries = result.current.flatMap((group) => requireMessageGroup(group).entries);
    expect(entries.map((entry) => entry.message.id)).toEqual([
      'same-id',
      TEAM_STREAMING_MESSAGE_ID,
    ]);
    expect(
      entries.find((entry) => entry.message.id === TEAM_STREAMING_MESSAGE_ID)?.message.content,
    ).toBe('当前流式内容');
  });

  it('流式期间追加 team 风格的虚拟 assistant 消息，并按层级身份单独分组', () => {
    const { result } = renderGroups({
      messages: [
        {
          id: 'assistant-1',
          role: 'assistant',
          agentId: 'interaction-agent',
          content: '接待层已收到需求。',
        },
      ],
      roleLayer: 'pm1',
      visibleStreaming: true,
      streamBuffer: '规划层正在拆解任务。',
      streamingSegments: [{ id: 'seg-1', type: 'text', text: '规划层正在拆解任务。' }],
      buildEntryActions: () => [],
    });

    expect(result.current).toHaveLength(2);

    const streamingGroup = result.current[1];
    expect(streamingGroup?.key).toBe(TEAM_STREAMING_MESSAGE_ID);
    expect(requireMessageGroup(streamingGroup).entries).toHaveLength(1);

    const streamingEntry = requireMessageGroup(streamingGroup).entries[0];
    expect(streamingEntry?.message.id).toBe(TEAM_STREAMING_MESSAGE_ID);
    expect(streamingEntry?.message.role).toBe('assistant');
    expect(streamingEntry?.message.status).toBe('streaming');
    expect(streamingEntry?.message.agentId).toBe('pm1');
    expect(streamingEntry?.groupIdentityKey).toBe('pm1');
    expect(streamingEntry?.identityOverride?.displayName).toBe('规划层');
    expect(streamingEntry?.identityOverride?.initials).toBe('划');
    expect(streamingEntry?.actions).toEqual([]);
  });

  it('流式消息没有 streamBuffer 时，使用默认占位文案并回退到 roleLayer 身份', () => {
    const { result } = renderGroups({
      messages: [],
      roleLayer: 'executor',
      visibleStreaming: true,
      streamBuffer: '   ',
      streamingSegments: [],
      buildEntryActions: () => [],
    });

    expect(result.current).toHaveLength(1);
    const streamingEntry = requireMessageGroup(result.current[0]).entries[0];
    expect(streamingEntry?.message.content).toBe('团队正在处理中…');
    expect(streamingEntry?.message.agentId).toBe('executor');
    expect(streamingEntry?.groupIdentityKey).toBe('executor');
    expect(streamingEntry?.identityOverride?.displayName).toBe('执行层');
  });

  it('主对话流式期间按请求 id 判定历史消息 turnActive，不展开其它历史回合的过程段', () => {
    const historyMessage: ChatMessage = {
      id: 'history-turn',
      role: 'assistant',
      clientRequestId: 'req-old',
      content: '',
      parts: [
        { id: 'r1', type: 'reasoning', text: '旧回合的思考' },
        {
          id: 't1',
          type: 'tool',
          toolCallId: 'old-tool',
          toolName: 'bash',
          input: {},
          output: '旧回合输出',
          status: 'completed',
        },
      ],
    };
    const { result, rerender } = renderGroups({
      messages: [historyMessage],
      roleLayer: 'pm1',
      visibleStreaming: true,
      activeStreamClientRequestId: 'req-new',
      streamBuffer: '新回合输出',
      streamingSegments: [],
      buildEntryActions: () => [],
    });
    const oldEntry = requireMessageGroup(result.current[0]).entries[0];
    expect(oldEntry).toBeTruthy();
    const oldRender = render(<>{oldEntry?.renderContent(oldEntry.message)}</>);
    expect(oldRender.container.querySelector('.execution-trace-body')).toBeNull();
    oldRender.unmount();

    rerender({
      messages: [historyMessage],
      roleLayer: 'pm1',
      visibleStreaming: true,
      activeStreamClientRequestId: 'req-old',
      streamBuffer: '旧回合续跑输出',
      streamingSegments: [],
      buildEntryActions: () => [],
    });
    const currentEntry = requireMessageGroup(result.current[0]).entries[0];
    expect(currentEntry).toBeTruthy();
    const currentRender = render(<>{currentEntry?.renderContent(currentEntry.message)}</>);
    expect(currentRender.container.querySelector('.execution-trace-body')).not.toBeNull();
  });

  it('恢复态 assistant trace 中存在待审批工具调用时，renderContent 可正常构造', () => {
    const renderMarker: ResolveInlinePermissionActionsFn = vi.fn(() => ({
      items: [
        {
          id: 'once',
          label: '允许一次',
          onClick: () => undefined,
        },
      ],
    }));
    const { result } = renderGroups({
      messages: [
        {
          id: 'assistant-trace-permission',
          role: 'assistant',
          content: createAssistantTraceContent({
            text: '需要你确认后继续执行。',
            toolCalls: [
              {
                toolCallId: 'tool-1',
                toolName: 'bash',
                input: { command: 'pwd' },
                pendingPermissionRequestId: 'perm-1',
                status: 'paused',
              },
            ],
          }),
        },
      ],
      roleLayer: 'executor',
      resolveInlinePermissionActions: renderMarker,
      visibleStreaming: false,
      streamBuffer: '',
      streamingSegments: [],
      buildEntryActions: () => [],
    });

    const assistantEntry = requireMessageGroup(result.current[0]).entries[0];
    expect(assistantEntry).toBeTruthy();
    // renderContent 在统一 chat 风格渲染下不应抛错，并会消费审批解析器。
    expect(() => assistantEntry?.renderContent(assistantEntry.message)).not.toThrow();
  });

  it('流式帧只重建尾部组，其余组引用保持稳定', () => {
    const messages: ChatMessage[] = [
      { id: 'u1', role: 'user', content: '开始' },
      { id: 'a2', role: 'assistant', agentId: 'pm1', content: '第一轮' },
      { id: 'a3', role: 'assistant', agentId: 'pm1', content: '第二轮' },
    ];
    const buildEntryActions = () => [];
    const baseProps: UseTeamRenderGroupsInput = {
      messages,
      roleLayer: 'pm1',
      visibleStreaming: true,
      streamBuffer: '流式 A',
      streamingSegments: [],
      buildEntryActions,
    };
    const { result, rerender } = renderGroups(baseProps);
    const initialGroups = result.current;

    expect(initialGroups).toHaveLength(2);
    expect(requireMessageGroup(initialGroups[1]).entries).toHaveLength(3);
    expect(requireMessageGroup(initialGroups[1]).entries[2]?.message.content).toBe('流式 A');

    rerender({ ...baseProps, streamBuffer: '流式 AB' });

    expect(result.current[0]).toBe(initialGroups[0]);
    expect(result.current[1]).not.toBe(initialGroups[1]);
    const tailEntries = requireMessageGroup(result.current[1]).entries;
    expect(tailEntries).toHaveLength(3);
    expect(tailEntries[2]?.message.content).toBe('流式 AB');
  });

  it('流式占位始终在消息流最末尾，晚于历史消息的叠加层群组也不落到它下方', () => {
    const { result } = renderGroups({
      messages: [
        { id: 'u1', role: 'user', content: '开始', createdAt: 1_000 },
        { id: 'a1', role: 'assistant', agentId: 'executor', content: '已有回复', createdAt: 2_000 },
      ],
      roleLayer: 'executor',
      visibleStreaming: true,
      streamBuffer: '流式内容',
      streamingSegments: [],
      dispatchAnchors: [
        {
          kind: 'dispatch-card',
          key: 'dispatch:d1',
          createdAt: 3_000,
          dispatchId: 'd1',
          itemCount: 2,
        },
      ],
      buildEntryActions: () => [],
    });

    expect(result.current.map((group) => group.key)).toEqual([
      'u1',
      'a1',
      'dispatch:d1',
      TEAM_STREAMING_MESSAGE_ID,
    ]);
    expect(result.current.at(-1)?.key).toBe(TEAM_STREAMING_MESSAGE_ID);
  });

  it('实时流式消息与同层历史消息合并进同一分组，不再在下方另起一个分组', () => {
    const { result } = renderGroups({
      messages: [
        { id: 'u1', role: 'user', content: '开始', createdAt: 1_000 },
        {
          id: 'a1',
          role: 'assistant',
          agentId: 'hephaestus',
          content: '已有回复',
          createdAt: 2_000,
        },
      ],
      roleLayer: 'executor',
      visibleStreaming: true,
      streamBuffer: '流式内容',
      streamingSegments: [],
      buildEntryActions: () => [],
    });

    expect(result.current).toHaveLength(2);
    const assistantGroup = requireMessageGroup(result.current[1]);
    expect(assistantGroup.entries.map((entry) => entry.message.id)).toEqual([
      'a1',
      TEAM_STREAMING_MESSAGE_ID,
    ]);
    expect(result.current.at(-1)?.key).toBe('a1');
  });

  it('流式结束后移除占位 entry，尾部组回到历史内容', () => {
    const messages: ChatMessage[] = [
      { id: 'u1', role: 'user', content: '开始' },
      { id: 'a2', role: 'assistant', agentId: 'pm1', content: '第一轮' },
    ];
    const buildEntryActions = () => [];
    const baseProps: UseTeamRenderGroupsInput = {
      messages,
      roleLayer: 'pm1',
      visibleStreaming: true,
      streamBuffer: '流式 A',
      streamingSegments: [],
      buildEntryActions,
    };
    const { result, rerender } = renderGroups(baseProps);
    expect(requireMessageGroup(result.current[1]).entries).toHaveLength(2);

    rerender({ ...baseProps, visibleStreaming: false, streamBuffer: '' });

    expect(result.current[1]).toBeDefined();
    const entries = requireMessageGroup(result.current[1]).entries;
    expect(entries.map((entry) => entry.message.id)).toEqual(['a2']);
  });
});
