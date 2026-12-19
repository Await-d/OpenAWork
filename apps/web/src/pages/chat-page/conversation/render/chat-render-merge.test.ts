import type { ChatRenderEntry } from '../../../../components/chat/message/chat-message-group-list.js';
import {
  createAssistantTraceContent,
  type ChatMessage,
} from '../../../../components/conversation-runtime/messages/support.js';
import { describe, expect, it } from 'vitest';

import { makeOrderedMessageId } from '../../../../components/conversation-runtime/messages/ordered-id.js';
import { mergeStreamingEntryIntoHistoricalEntries } from './chat-render-merge.js';

function createEntry(message: ChatMessage): ChatRenderEntry {
  return {
    message,
    renderContent: () => null,
  };
}

describe('mergeStreamingEntryIntoHistoricalEntries', () => {
  it('共享分片不能覆盖明确冲突的轮次身份', () => {
    const parts: NonNullable<ChatMessage['parts']> = [{ id: 'shared', type: 'text', text: '同文' }];
    const old = createEntry({
      id: 'old',
      role: 'assistant',
      content: '同文',
      clientRequestId: 'req:assistant:1',
      parts,
    });
    const live = createEntry({
      id: 'live',
      role: 'assistant',
      content: '同文',
      clientRequestId: 'req',
      parts,
    });
    expect(mergeStreamingEntryIntoHistoricalEntries([old], live, 'live', 'req')).toEqual([
      old,
      live,
    ]);
  });
  it('服务端已持久化同一请求而本地流继续时只渲染本地流消息', () => {
    const userEntry = createEntry({
      id: 'user-1',
      role: 'user',
      content: '请解释这个问题',
    });
    const persistedAssistantEntry = createEntry({
      id: 'server-assistant-1',
      role: 'assistant',
      content: '这是正在生成的回答',
      clientRequestId: 'request-1',
      status: 'completed',
    });
    const streamingEntry = createEntry({
      id: 'local-stream-1',
      role: 'assistant',
      content: '这是正在生成的回答，后续内容仍在继续。',
      clientRequestId: 'request-1',
      status: 'streaming',
    });

    expect(
      mergeStreamingEntryIntoHistoricalEntries(
        [userEntry, persistedAssistantEntry],
        streamingEntry,
        'local-stream-1',
        'request-1',
      ),
    ).toEqual([userEntry, streamingEntry]);
  });

  it('思考中的结构化消息按请求 ID 识别同一轮', () => {
    const persistedAssistantEntry = createEntry({
      id: 'server-assistant-1',
      role: 'assistant',
      content: createAssistantTraceContent({
        reasoningBlocks: ['先检查现有状态'],
        text: '这是正在生成的回答',
        toolCalls: [],
      }),
      clientRequestId: 'request-1',
      status: 'completed',
    });
    const streamingEntry = createEntry({
      id: 'local-stream-1',
      role: 'assistant',
      content: createAssistantTraceContent({
        reasoningBlocks: ['先检查现有状态', '再继续处理'],
        text: '这是正在生成的回答，后续内容仍在继续。',
        toolCalls: [],
      }),
      clientRequestId: 'request-1',
      status: 'streaming',
    });

    expect(
      mergeStreamingEntryIntoHistoricalEntries(
        [persistedAssistantEntry],
        streamingEntry,
        'local-stream-1',
        'request-1',
      ),
    ).toEqual([streamingEntry]);
  });

  it('同一请求且内容相同时仍保留流式消息状态', () => {
    const persistedAssistantEntry = createEntry({
      id: 'server-assistant-1',
      role: 'assistant',
      content: '这是正在生成的回答',
      clientRequestId: 'request-1',
      status: 'completed',
    });
    const streamingEntry = createEntry({
      id: 'local-stream-1',
      role: 'assistant',
      content: '这是正在生成的回答',
      clientRequestId: 'request-1',
      status: 'streaming',
    });

    expect(
      mergeStreamingEntryIntoHistoricalEntries(
        [persistedAssistantEntry],
        streamingEntry,
        'local-stream-1',
        'request-1',
      ),
    ).toEqual([streamingEntry]);
  });

  it('不同请求即使回复互为前缀也分别渲染', () => {
    const previousAssistantEntry = createEntry({
      id: 'assistant-1',
      role: 'assistant',
      content: '这是正在生成的回答',
      clientRequestId: 'request-1',
      status: 'completed',
    });
    const streamingEntry = createEntry({
      id: 'local-stream-2',
      role: 'assistant',
      content: '这是正在生成的回答，后续内容仍在继续。',
      clientRequestId: 'request-2',
      status: 'streaming',
    });

    expect(
      mergeStreamingEntryIntoHistoricalEntries(
        [previousAssistantEntry],
        streamingEntry,
        'local-stream-2',
        'request-2',
      ),
    ).toEqual([previousAssistantEntry, streamingEntry]);
  });

  it('工具轮的派生请求 ID 不合并到当前流', () => {
    const toolRoundEntry = createEntry({
      id: 'tool-round-assistant-1',
      role: 'assistant',
      content: '正在处理请求',
      clientRequestId: 'request-1:assistant:1',
      status: 'completed',
    });
    const streamingEntry = createEntry({
      id: 'local-stream-1',
      role: 'assistant',
      content: '正在处理请求',
      clientRequestId: 'request-1',
      status: 'streaming',
    });

    expect(
      mergeStreamingEntryIntoHistoricalEntries(
        [toolRoundEntry],
        streamingEntry,
        'local-stream-1',
        'request-1',
      ),
    ).toEqual([toolRoundEntry, streamingEntry]);
  });

  it('同一请求存在多个服务端副本时只保留一个实时消息并维持最早位置', () => {
    const userEntry = createEntry({
      id: 'user-1',
      role: 'user',
      content: '继续处理',
      createdAt: 1_000,
    });
    const firstPersistedEntry = createEntry({
      id: 'server-assistant-1',
      role: 'assistant',
      content: '正在处理',
      clientRequestId: 'request-1',
      createdAt: 1_100,
      status: 'completed',
    });
    const laterEventEntry = createEntry({
      id: 'assistant-event-1',
      role: 'assistant',
      content: '事件卡片',
      createdAt: 1_200,
      status: 'completed',
    });
    const duplicatePersistedEntry = createEntry({
      id: 'server-assistant-duplicate',
      role: 'assistant',
      content: '正在处理（重复快照）',
      clientRequestId: 'request-1',
      createdAt: 1_100,
      status: 'completed',
    });
    const streamingEntry = createEntry({
      id: 'local-stream-1',
      role: 'assistant',
      content: '正在处理，实时内容',
      clientRequestId: 'request-1',
      createdAt: 1_100,
      status: 'streaming',
    });

    expect(
      mergeStreamingEntryIntoHistoricalEntries(
        [userEntry, firstPersistedEntry, laterEventEntry, duplicatePersistedEntry],
        streamingEntry,
        'local-stream-1',
        'request-1',
      ),
    ).toEqual([userEntry, streamingEntry, laterEventEntry]);
  });

  it.each(['request', 'message'] as const)(
    '%s 身份副本与共享 part 副本同时存在时在最早匹配处只保留实时消息',
    (identity) => {
      const directEntry = createEntry({
        id: identity === 'message' ? 'live' : 'persisted-request',
        role: 'assistant',
        content: '请求副本',
        clientRequestId: identity === 'request' ? 'request-1' : undefined,
      });
      const partEntry = createEntry({
        id: 'persisted-part',
        role: 'assistant',
        content: 'part 副本',
        parts: [{ id: 'shared-part', type: 'text', text: '旧内容' }],
      });
      const unrelatedEntry = createEntry({ id: 'other', role: 'assistant', content: '其他轮次' });
      const streamingEntry = createEntry({
        id: 'live',
        role: 'assistant',
        content: '实时内容',
        clientRequestId: 'request-1',
        parts: [{ id: 'shared-part', type: 'text', text: '实时内容' }],
        status: 'streaming',
      });

      for (const entries of [
        [directEntry, unrelatedEntry, partEntry],
        [partEntry, unrelatedEntry, directEntry],
      ]) {
        expect(
          mergeStreamingEntryIntoHistoricalEntries(entries, streamingEntry, 'live', 'request-1'),
        ).toEqual([streamingEntry, unrelatedEntry]);
      }
    },
  );

  it('请求身份副本与仅共享 toolCallId 的副本同时存在时只保留最早位置的实时消息', () => {
    const requestEntry = createEntry({
      id: 'persisted-request',
      role: 'assistant',
      content: '请求副本',
      clientRequestId: 'request-1',
    });
    const toolEntry = createEntry({
      id: 'persisted-tool',
      role: 'assistant',
      content: '工具副本',
      parts: [
        {
          id: 'historical-tool-part',
          type: 'tool',
          toolCallId: 'shared-call',
          toolName: 'read',
          input: {},
          status: 'completed',
        },
      ],
    });
    const unrelatedEntry = createEntry({ id: 'other', role: 'assistant', content: '其他轮次' });
    const streamingEntry = createEntry({
      id: 'live',
      role: 'assistant',
      content: '实时内容',
      clientRequestId: 'request-1',
      parts: [
        {
          id: 'live-tool-part',
          type: 'tool',
          toolCallId: 'shared-call',
          toolName: 'read',
          input: {},
          status: 'running',
        },
      ],
      status: 'streaming',
    });

    for (const entries of [
      [requestEntry, unrelatedEntry, toolEntry],
      [toolEntry, unrelatedEntry, requestEntry],
    ]) {
      expect(
        mergeStreamingEntryIntoHistoricalEntries(entries, streamingEntry, 'live', 'request-1'),
      ).toEqual([streamingEntry, unrelatedEntry]);
    }
  });

  it.each([true, false])(
    '同文历史轮次不会因实时副本合并而被折叠（显式轮次请求 ID：%s）',
    (hasRequestIds) => {
      const historicalRounds = [1, 2].map((round) =>
        createEntry({
          id: `round-${round}`,
          role: 'assistant',
          content: '相同的回答',
          clientRequestId: hasRequestIds ? `request-1:assistant:${round}` : undefined,
          status: 'completed',
        }),
      );
      const requestEntry = createEntry({
        id: 'persisted-request',
        role: 'assistant',
        content: '相同的回答',
        clientRequestId: 'request-1',
      });
      const streamingEntry = createEntry({
        id: 'live',
        role: 'assistant',
        content: '相同的回答',
        clientRequestId: 'request-1',
        status: 'streaming',
      });

      expect(
        mergeStreamingEntryIntoHistoricalEntries(
          [...historicalRounds, requestEntry],
          streamingEntry,
          'live',
          'request-1',
        ),
      ).toEqual([...historicalRounds, streamingEntry]);
    },
  );

  it('消息 ID 变化但共享工具 part 时不重复渲染实时消息', () => {
    const persistedAssistantEntry = createEntry({
      id: 'server-assistant-1',
      role: 'assistant',
      content: '{}',
      parts: [
        { id: 'text-1', type: 'text', text: '开始' },
        {
          id: 'tool-1',
          type: 'tool',
          toolCallId: 'tool-1',
          toolName: 'read',
          input: {},
          status: 'running',
        },
      ],
      status: 'completed',
    });
    const streamingEntry = createEntry({
      id: 'local-stream-1',
      role: 'assistant',
      content: '{}',
      parts: [
        { id: 'text-1', type: 'text', text: '开始' },
        {
          id: 'tool-1',
          type: 'tool',
          toolCallId: 'tool-1',
          toolName: 'read',
          input: {},
          status: 'completed',
          output: '完成',
        },
      ],
      status: 'streaming',
    });

    expect(
      mergeStreamingEntryIntoHistoricalEntries(
        [persistedAssistantEntry],
        streamingEntry,
        'local-stream-1',
        null,
      ),
    ).toEqual([streamingEntry]);
  });

  it('审批已乐观续跑时不被旧的暂停 attach 快照回退', () => {
    const settledEntry = createEntry({
      id: 'settled-permission-round',
      role: 'assistant',
      content: '处理中',
      clientRequestId: 'request-1:assistant:1',
      parts: [
        {
          id: 'tool-part',
          type: 'tool',
          toolCallId: 'tool-1',
          toolName: 'bash',
          input: { command: 'bun test' },
          resumedAfterApproval: true,
          status: 'running',
        },
      ],
      status: 'completed',
    });
    const staleAttachEntry = createEntry({
      id: 'live-attach',
      role: 'assistant',
      content: '处理中',
      clientRequestId: 'request-1',
      parts: [
        {
          id: 'tool-part',
          type: 'tool',
          toolCallId: 'tool-1',
          toolName: 'bash',
          input: { command: 'bun test' },
          pendingPermissionRequestId: 'permission-1',
          status: 'paused',
        },
      ],
      status: 'streaming',
    });

    const liveEntryWithFreshContent = createEntry({
      ...staleAttachEntry.message,
      content: '处理中，任务正在继续',
    });
    const [mergedEntry] = mergeStreamingEntryIntoHistoricalEntries(
      [settledEntry],
      liveEntryWithFreshContent,
      'live-attach',
      'request-1',
    );

    expect(mergedEntry?.message.content).toBe('处理中，任务正在继续');
    expect(mergedEntry?.message.parts?.find((part) => part.type === 'tool')).toMatchObject({
      resumedAfterApproval: true,
      status: 'running',
    });
  });

  it('审批续跑后收到新工具结果时仍用已结算的实时卡片更新历史', () => {
    const settledEntry = createEntry({
      id: 'settled-permission-round',
      role: 'assistant',
      content: '处理中',
      clientRequestId: 'request-1:assistant:1',
      parts: [
        {
          id: 'tool-part',
          type: 'tool',
          toolCallId: 'tool-1',
          toolName: 'bash',
          input: { command: 'bun test' },
          resumedAfterApproval: true,
          status: 'running',
        },
      ],
      status: 'completed',
    });
    const finalizedAttachEntry = createEntry({
      id: 'live-attach',
      role: 'assistant',
      content: '完成',
      clientRequestId: 'request-1',
      parts: [
        {
          id: 'tool-part',
          type: 'tool',
          toolCallId: 'tool-1',
          toolName: 'bash',
          input: { command: 'bun test' },
          output: '通过',
          status: 'completed',
        },
      ],
      status: 'streaming',
    });

    expect(
      mergeStreamingEntryIntoHistoricalEntries(
        [settledEntry],
        finalizedAttachEntry,
        'live-attach',
        'request-1',
      ),
    ).toEqual([finalizedAttachEntry]);
  });

  it('工具轮之后的实时消息插入到同请求派生轮之后且早于后续事件', () => {
    const toolRoundEntry = createEntry({
      id: 'tool-round-assistant-1',
      role: 'assistant',
      content: '工具执行完成',
      clientRequestId: 'request-1:assistant:1',
      createdAt: 1_100,
      status: 'completed',
    });
    const laterEventEntry = createEntry({
      id: 'assistant-event-1',
      role: 'assistant',
      content: '后续事件卡片',
      createdAt: 1_300,
      status: 'completed',
    });
    const streamingEntry = createEntry({
      id: 'local-stream-1',
      role: 'assistant',
      content: '工具后的最终回答',
      clientRequestId: 'request-1',
      createdAt: 1_200,
      status: 'streaming',
    });

    expect(
      mergeStreamingEntryIntoHistoricalEntries(
        [toolRoundEntry, laterEventEntry],
        streamingEntry,
        'local-stream-1',
        'request-1',
      ),
    ).toEqual([toolRoundEntry, streamingEntry, laterEventEntry]);
  });

  it('同一请求内更早提交的轮次不会把实时轮次顶到最上面', () => {
    const userEntry = createEntry({
      id: makeOrderedMessageId(1_000),
      role: 'user',
      content: '开始吧',
      createdAt: 1_000,
    });
    const firstRoundEntry = createEntry({
      id: makeOrderedMessageId(2_000),
      role: 'assistant',
      content: '第一轮：工具执行完成',
      createdAt: 2_000,
      status: 'completed',
    });
    // 实时条目的 createdAt 是「请求开始时间」（客户端与网关都没有逐轮记录开始时刻），
    // 因此它必然早于同请求内已经提交的历史轮次——不能被当成"更旧的轮次"插到最前面。
    const streamingEntry = createEntry({
      id: makeOrderedMessageId(2_500),
      role: 'assistant',
      content: '第二轮回答',
      createdAt: 500,
      status: 'streaming',
    });

    expect(
      mergeStreamingEntryIntoHistoricalEntries(
        [userEntry, firstRoundEntry],
        streamingEntry,
        streamingEntry.message.id,
        null,
      ),
    ).toEqual([userEntry, firstRoundEntry, streamingEntry]);
  });

  it('实时占位 ID 早于用户消息时也必须排在该提问之后', () => {
    const previousAssistantEntry = createEntry({
      id: makeOrderedMessageId(1_000),
      role: 'assistant',
      content: '上一轮回答',
      createdAt: 1_000,
      status: 'completed',
    });
    // 占位 ID 先铸、用户消息 ID 后铸（历史缺陷顺序）：实时气泡不能因此被判为更旧。
    const streamingEntry = createEntry({
      id: makeOrderedMessageId(1_100),
      role: 'assistant',
      content: '',
      createdAt: 1_100,
      status: 'streaming',
    });
    const userEntry = createEntry({
      id: makeOrderedMessageId(1_101),
      role: 'user',
      content: '没有很多人吐槽这个问题吗',
      createdAt: 1_101,
    });

    expect(
      mergeStreamingEntryIntoHistoricalEntries(
        [previousAssistantEntry, userEntry],
        streamingEntry,
        streamingEntry.message.id,
        null,
      ),
    ).toEqual([previousAssistantEntry, userEntry, streamingEntry]);
  });

  it('非有序 ID 的历史消息在实时条目带本轮起点时按时间戳正确归位', () => {
    const userEntry = createEntry({
      id: 'legacy-user-1',
      role: 'user',
      content: '开始吧',
      createdAt: 1_000,
    });
    const firstRoundEntry = createEntry({
      id: 'legacy-round-1',
      role: 'assistant',
      content: '第一轮完成',
      createdAt: 2_000,
      status: 'completed',
    });
    const laterEntry = createEntry({
      id: 'legacy-event-1',
      role: 'assistant',
      content: '之后追加的事件卡片',
      createdAt: 2_600,
      status: 'completed',
    });
    // createdAt 用的是「本轮起点」而不是请求起点时，时间戳兜底也能正确归位。
    const streamingEntry = createEntry({
      id: 'legacy-live-round-2',
      role: 'assistant',
      content: '第二轮回答',
      createdAt: 2_500,
      status: 'streaming',
    });

    expect(
      mergeStreamingEntryIntoHistoricalEntries(
        [userEntry, firstRoundEntry, laterEntry],
        streamingEntry,
        streamingEntry.message.id,
        null,
      ),
    ).toEqual([userEntry, firstRoundEntry, streamingEntry, laterEntry]);
  });

  it('实时轮次仍会插到有序 ID 更晚的消息之前', () => {
    const firstRoundEntry = createEntry({
      id: makeOrderedMessageId(2_000),
      role: 'assistant',
      content: '第一轮完成',
      createdAt: 2_000,
      status: 'completed',
    });
    const laterPersistedEntry = createEntry({
      id: makeOrderedMessageId(3_000),
      role: 'assistant',
      content: '第三轮已持久化',
      createdAt: 3_000,
      status: 'completed',
    });
    const streamingEntry = createEntry({
      id: makeOrderedMessageId(2_500),
      role: 'assistant',
      content: '第二轮回答',
      createdAt: 500,
      status: 'streaming',
    });

    expect(
      mergeStreamingEntryIntoHistoricalEntries(
        [firstRoundEntry, laterPersistedEntry],
        streamingEntry,
        streamingEntry.message.id,
        null,
      ),
    ).toEqual([firstRoundEntry, streamingEntry, laterPersistedEntry]);
  });

  it('无请求 ID 的短文本完全相同时仅替换尾部消息', () => {
    const earlierEntry = createEntry({ id: 'old', role: 'assistant', content: '好' });
    const middleEntry = createEntry({ id: 'middle', role: 'assistant', content: '另一条回复' });
    const tailEntry = createEntry({ id: 'tail', role: 'assistant', content: '好' });
    const streamingEntry = createEntry({ id: 'live', role: 'assistant', content: '好' });

    expect(
      mergeStreamingEntryIntoHistoricalEntries(
        [earlierEntry, middleEntry, tailEntry],
        streamingEntry,
        'live',
        null,
      ),
    ).toEqual([earlierEntry, middleEntry, streamingEntry]);
  });

  it('无请求 ID 且尾部有事件卡片时仍替换最近助手消息', () => {
    const persistedEntry = createEntry({
      id: 'persisted',
      role: 'assistant',
      content: '最终回答内容',
      status: 'completed',
    });
    const eventEntry = createEntry({
      id: 'event',
      role: 'assistant',
      content: JSON.stringify({
        source: 'openawork_internal',
        type: 'assistant_event',
        payload: {
          kind: 'permission',
          status: 'success',
          title: '权限已响应',
          message: '已处理',
          requestId: 'permission-1',
        },
      }),
      status: 'completed',
    });
    const streamingEntry = createEntry({
      id: 'live',
      role: 'assistant',
      content: '最终回答内容',
      status: 'streaming',
    });

    expect(
      mergeStreamingEntryIntoHistoricalEntries(
        [persistedEntry, eventEntry],
        streamingEntry,
        'live',
        null,
      ),
    ).toEqual([streamingEntry, eventEntry]);
  });

  it('空文本历史消息不会吞掉实时消息', () => {
    const historicalEntry = createEntry({ id: 'empty', role: 'assistant', content: '   ' });
    const streamingEntry = createEntry({ id: 'live', role: 'assistant', content: '' });

    expect(
      mergeStreamingEntryIntoHistoricalEntries([historicalEntry], streamingEntry, 'live', null),
    ).toEqual([historicalEntry, streamingEntry]);
  });

  it('回归（hoist）：可见文本兜底不得把实时气泡提升到最后一条用户消息之前', () => {
    const firstUserEntry = createEntry({
      id: 'user-1',
      role: 'user',
      content: '第一个问题',
    });
    const olderAssistantEntry = createEntry({
      id: 'assistant-1',
      role: 'assistant',
      content: '让我先看看代码。',
      status: 'completed',
    });
    const secondUserEntry = createEntry({
      id: 'user-2',
      role: 'user',
      content: '第二个问题',
    });
    const streamingEntry = createEntry({
      id: 'local-stream-1',
      role: 'assistant',
      content: '让我先看看代码。现在运行测试。',
      clientRequestId: 'req-1',
      status: 'streaming',
    });

    const result = mergeStreamingEntryIntoHistoricalEntries(
      [firstUserEntry, olderAssistantEntry, secondUserEntry],
      streamingEntry,
      null,
      'req-1',
    );

    expect(result).toEqual([firstUserEntry, olderAssistantEntry, secondUserEntry, streamingEntry]);
    expect(result).toHaveLength(4);
    const streamingIndex = result.indexOf(streamingEntry);
    const lastUserIndex = result.map((entry) => entry.message.role).lastIndexOf('user');
    expect(streamingIndex).toBeGreaterThan(lastUserIndex);
    expect(result).toContain(olderAssistantEntry);
  });

  it('压缩卡之后的流式气泡必须插在压缩卡后面（不得把压缩卡挤到列表最底部）', () => {
    const roundEntry = createEntry({
      id: 'round-1',
      role: 'assistant',
      content: '',
      clientRequestId: 'req-1:assistant:1',
      parts: [
        {
          id: 'r1-tool',
          type: 'tool',
          toolCallId: 'r1-tool',
          toolName: 'run_code',
          input: {},
          status: 'completed',
        },
      ],
      status: 'completed',
    });
    const compactionEntry = createEntry({
      id: 'assistant_event:compaction:run-1',
      role: 'assistant',
      content: JSON.stringify({
        type: 'compaction',
        payload: {
          title: 'compact',
          summary: '已压缩 12 条',
          trigger: 'automatic',
          phase: 'completed',
        },
      }),
      status: 'completed',
    });
    const streamingEntry = createEntry({
      id: 'local-stream-1',
      role: 'assistant',
      content: '下一轮正在生成',
      clientRequestId: 'req-1',
      status: 'streaming',
      parts: [{ id: 'live-text', type: 'text', text: '下一轮正在生成' }],
    });

    const result = mergeStreamingEntryIntoHistoricalEntries(
      [roundEntry, compactionEntry],
      streamingEntry,
      null,
      'req-1',
    );

    expect(result.map((entry) => entry.message.id)).toEqual([
      'round-1',
      'assistant_event:compaction:run-1',
      'local-stream-1',
    ]);
  });

  it('请求开头就压缩（还没有派生轮）时流式气泡也排在压缩卡之后', () => {
    const userEntry = createEntry({
      id: makeOrderedMessageId(1_000),
      role: 'user',
      content: '继续',
      createdAt: 1_000,
    });
    const compactionEntry = createEntry({
      id: 'assistant_event:compaction:run-1',
      role: 'assistant',
      content: JSON.stringify({
        type: 'compaction',
        payload: {
          title: 'compact',
          summary: '已压缩 12 条',
          trigger: 'automatic',
          phase: 'completed',
        },
      }),
      createdAt: 2_000,
      status: 'completed',
    });
    const streamingEntry = createEntry({
      id: makeOrderedMessageId(1_500),
      role: 'assistant',
      content: '压缩后的回答',
      // 实时气泡的 createdAt 是请求开始时间（早于压缩卡的发生时间）。
      createdAt: 1_100,
      status: 'streaming',
    });

    const result = mergeStreamingEntryIntoHistoricalEntries(
      [userEntry, compactionEntry],
      streamingEntry,
      streamingEntry.message.id,
      null,
    );

    expect(result.map((entry) => entry.message.id)).toEqual([
      userEntry.message.id,
      compactionEntry.message.id,
      streamingEntry.message.id,
    ]);
  });
});
