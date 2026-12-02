import { describe, expect, it, vi } from 'vitest';
import type { AgentActivity } from '../components/AgentActivityPanel';
import type { ActivityEvent } from '../hooks/useGatewayClient';
import { createChatScreenGuardedStreamHandlers } from './chat-screen-stream-handlers.js';

interface TestMessage {
  content: string;
  id: string;
  streaming?: boolean;
}

function buildTaskUpdateEvent(
  status: Extract<ActivityEvent, { kind: 'task_update' }>['status'],
): ActivityEvent {
  return {
    kind: 'task_update',
    id: 't-1',
    name: '@explore · 审计会话唤醒原语',
    status,
  };
}

function buildHarness(options: { canApplyMutation?: () => boolean } = {}) {
  const refreshSubagentNotices = vi.fn();
  const setActivities = vi.fn((_updater: (prev: AgentActivity[]) => AgentActivity[]) => undefined);

  const handlers = createChatScreenGuardedStreamHandlers<TestMessage>({
    assistantId: 'a-1',
    canApplyMutation: options.canApplyMutation ?? (() => true),
    clearActiveStreamToken: vi.fn(),
    refreshSubagentNotices,
    requestSessionId: 's-1',
    scheduleScrollToBottom: vi.fn(),
    setActivities,
    setMessages: vi.fn(),
    setSending: vi.fn(),
    setStreamError: vi.fn(),
    syncTaskActivities: vi.fn(),
  });

  return { handlers, refreshSubagentNotices };
}

describe('createChatScreenGuardedStreamHandlers 的通知刷新触发点', () => {
  it('done / error 终态各触发一次刷新，并带上请求会话 id', () => {
    const { handlers, refreshSubagentNotices } = buildHarness();

    handlers.onDone?.('end_turn');
    expect(refreshSubagentNotices).toHaveBeenCalledTimes(1);
    expect(refreshSubagentNotices).toHaveBeenCalledWith('s-1');

    handlers.onError?.('WS_ERROR', '连接异常');
    expect(refreshSubagentNotices).toHaveBeenCalledTimes(2);
  });

  it('子任务终态 task_update 立即触发刷新，running 不触发', () => {
    const { handlers, refreshSubagentNotices } = buildHarness();

    handlers.onActivity?.(buildTaskUpdateEvent('running'));
    expect(refreshSubagentNotices).not.toHaveBeenCalled();

    handlers.onActivity?.(buildTaskUpdateEvent('done'));
    handlers.onActivity?.(buildTaskUpdateEvent('error'));
    expect(refreshSubagentNotices).toHaveBeenCalledTimes(2);
  });

  it('非 task_update 活动与守卫失败时不触发刷新', () => {
    const guarded = buildHarness({ canApplyMutation: () => false });
    guarded.handlers.onActivity?.(buildTaskUpdateEvent('done'));
    guarded.handlers.onDone?.('end_turn');
    expect(guarded.refreshSubagentNotices).not.toHaveBeenCalled();

    const { handlers, refreshSubagentNotices } = buildHarness();
    handlers.onActivity?.({ kind: 'tool_start', id: 'call-1', name: 'bash' });
    handlers.onActivity?.({ kind: 'tool_result', id: 'call-1', name: 'bash', isError: false });
    expect(refreshSubagentNotices).not.toHaveBeenCalled();
  });
});

/**
 * 运行途中插入的用户消息（待发队列「立刻发送」）。
 *
 * 现场缺陷：移动端 `dispatchChunk` 里没有 `user_message` 分支，这类事件被静默丢弃 ——
 * 模型开始回应一句界面上从没出现过的话。下面锁三条不变量：
 * 去重（同一 messageId 只成一条）、位置（插在助手占位气泡之前）、守卫（失活时不写）。
 */
describe('createChatScreenGuardedStreamHandlers 的用户消息落地', () => {
  /** 可捕获 `setMessages` updater 结果的 harness（默认那个是 `vi.fn()` 拿不到结果）。 */
  function buildMessagesHarness(
    initial: TestMessage[],
    options: { canApplyMutation?: () => boolean } = {},
  ) {
    let current = initial;
    const setMessages = vi.fn((updater: (prev: TestMessage[]) => TestMessage[]) => {
      current = updater(current);
    });
    const scheduleScrollToBottom = vi.fn();
    const handlers = createChatScreenGuardedStreamHandlers<TestMessage>({
      assistantId: 'a-1',
      canApplyMutation: options.canApplyMutation ?? (() => true),
      clearActiveStreamToken: vi.fn(),
      refreshSubagentNotices: vi.fn(),
      requestSessionId: 's-1',
      scheduleScrollToBottom,
      setActivities: vi.fn(),
      setMessages,
      setSending: vi.fn(),
      setStreamError: vi.fn(),
      syncTaskActivities: vi.fn(),
    });
    return {
      get messages() {
        return current;
      },
      handlers,
      scheduleScrollToBottom,
    };
  }

  it('插在助手占位气泡之前（用户先说话、助手再回应）', () => {
    const harness = buildMessagesHarness([
      { id: 'u-0', content: '第一条' },
      { id: 'a-1', content: '回复中…', streaming: true },
    ]);

    harness.handlers.onUserMessage?.({ messageId: 'msg-db-1', text: '插一句' });

    expect(harness.messages.map((message) => message.id)).toEqual(['u-0', 'msg-db-1', 'a-1']);
    expect(harness.messages[1]).toMatchObject({ role: 'user', content: '插一句' });
    expect(harness.scheduleScrollToBottom).toHaveBeenCalledTimes(1);
  });

  it('同一 messageId 重复投递只成一条（重连 / 重放幂等）', () => {
    const harness = buildMessagesHarness([{ id: 'a-1', content: '', streaming: true }]);

    harness.handlers.onUserMessage?.({ messageId: 'msg-db-1', text: '插一句' });
    harness.handlers.onUserMessage?.({ messageId: 'msg-db-1', text: '插一句' });

    expect(harness.messages.filter((message) => message.id === 'msg-db-1')).toHaveLength(1);
  });

  it('没有助手占位气泡时追加到末尾（不凭空造位置）', () => {
    const harness = buildMessagesHarness([{ id: 'u-0', content: '第一条' }]);

    harness.handlers.onUserMessage?.({ messageId: 'msg-db-1', text: '插一句' });

    expect(harness.messages.map((message) => message.id)).toEqual(['u-0', 'msg-db-1']);
  });

  it('会话失活（canApplyMutation 为 false）时不写状态、不滚动', () => {
    const harness = buildMessagesHarness([{ id: 'a-1', content: '', streaming: true }], {
      canApplyMutation: () => false,
    });

    harness.handlers.onUserMessage?.({ messageId: 'msg-db-1', text: '插一句' });

    expect(harness.messages.map((message) => message.id)).toEqual(['a-1']);
    expect(harness.scheduleScrollToBottom).not.toHaveBeenCalled();
  });
});
