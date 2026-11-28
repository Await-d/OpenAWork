// @vitest-environment jsdom
/**
 * useChatRetryAndEdit v0.1 骨架测试
 *
 * 覆盖：
 * 1. trimMessagesFromSource：本地截断到源消息之前
 * 2. truncateSessionMessagesInPlace：缺 token 时返回空结果、有 token 时调用网关
 * 3. handleRetryInCurrentSession：缺 retryPrompt / sessionId / token 时安全返回
 * 4. handleRetryInCurrentSession：本地命中源消息时用本地截断 + 调 sendMessage + 清空 retryPrompt
 * 5. handleEditResendInCurrentSession：截断 + sendMessage（带 editedInputParts）
 *    并以 forcedSessionId 钉住目标会话
 * 6. truncate 期间切换会话：中止重发、不污染新会话（回归用例）
 * 7. handleRetryInNewSession：有 inputParts 走 createBranch、无 inputParts 走 createBranch + sendMessage(forcedSessionId)
 *
 * 参考：use-chat-conversation-state.test.tsx 的 fetch stub 风格。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import type { InputImageContent } from '@openAwork/shared';
import { ToastContainer } from '../../../components/common/feedback/ToastNotification.js';
import { useChatRetryAndEdit } from './use-chat-retry-and-edit.js';
import type { RetryPrompt } from './use-chat-message-actions.js';
import type { ChatMessage } from '../../../components/conversation-runtime/messages/support.js';
import {
  clearRollbackTombstones,
  useRollbackTombstoneStore,
} from '../../../stores/team/rollback-tombstones.js';

const TOKEN = 'tok-fake';
const GATEWAY = 'https://gw.test';
const SESSION_ID = 'session-test-001';

function makeMessage(id: string, role: 'user' | 'assistant' = 'user'): ChatMessage {
  return {
    id,
    role,
    content: `content-${id}`,
    createdAtMs: 1700000000000,
  } as unknown as ChatMessage;
}

function makeOptions(overrides?: Partial<Parameters<typeof useChatRetryAndEdit>[0]>) {
  return {
    gatewayUrl: GATEWAY,
    token: TOKEN,
    currentSessionId: SESSION_ID,
    messages: [makeMessage('m1'), makeMessage('m2', 'assistant'), makeMessage('m3')],
    setMessages: vi.fn() as never,
    resetStreamState: vi.fn(),
    setStreamError: vi.fn() as never,
    getActiveSessionId: vi.fn(() => SESSION_ID),
    retryPrompt: null as RetryPrompt | null,
    setRetryPrompt: vi.fn() as never,
    historyEditPrompt: null,
    sendMessage: vi.fn(async () => undefined) as never,
    createBranchSessionFromMessage: vi.fn(async () => 'branch-session-id') as never,
    ...(overrides ?? {}),
  };
}

beforeEach(() => {
  clearRollbackTombstones();
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('useChatRetryAndEdit — 工具回调', () => {
  it('trimMessagesFromSource 截断到源消息之前', () => {
    const { result } = renderHook(() => useChatRetryAndEdit(makeOptions()));

    const list = [makeMessage('a'), makeMessage('b'), makeMessage('c')];
    expect(result.current.trimMessagesFromSource(list, 'b').map((m) => m.id)).toEqual(['a']);
    // 不存在的源 → 原样返回
    expect(result.current.trimMessagesFromSource(list, 'zzz').map((m) => m.id)).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  it('truncateSessionMessagesInPlace 缺 token 时返回空结果且不发请求', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useChatRetryAndEdit(makeOptions({ token: null })));

    let out: unknown;
    await act(async () => {
      out = await result.current.truncateSessionMessagesInPlace(SESSION_ID, 'm1');
    });
    expect(out).toEqual({ messages: [], rollback: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('truncateSessionMessagesInPlace 有 token 时调用网关', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useChatRetryAndEdit(makeOptions()));

    await act(async () => {
      await result.current.truncateSessionMessagesInPlace(SESSION_ID, 'm1', 'some text');
    });
    expect(fetchMock).toHaveBeenCalled();
  });

  it('truncateSessionMessagesInPlace 登记网关回执的作废窗口', async () => {
    const rollback = {
      sessionId: SESSION_ID,
      cutoffMessageId: 'm1',
      cutoffTimeMs: 1_000,
      tombstoneAtMs: 2_000,
      removedMessageIds: ['m1'],
      invalidatedClientRequestIds: [],
      affectedSessionIds: [SESSION_ID],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ messages: [], rollback }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );

    const { result } = renderHook(() => useChatRetryAndEdit(makeOptions()));

    await act(async () => {
      await result.current.truncateSessionMessagesInPlace(SESSION_ID, 'm1');
    });

    const windows = useRollbackTombstoneStore.getState().windows;
    expect(windows).toHaveLength(1);
    expect(windows[0]?.key).toBe('m1');
  });
});

describe('useChatRetryAndEdit — handleRetryInCurrentSession', () => {
  it('缺 retryPrompt 时安全返回不调用 sendMessage', async () => {
    const sendMessage = vi.fn(async () => undefined);
    const { result } = renderHook(() =>
      useChatRetryAndEdit(makeOptions({ retryPrompt: null, sendMessage: sendMessage as never })),
    );

    await act(async () => {
      await result.current.handleRetryInCurrentSession();
    });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('本地命中源消息时本地截断 + sendMessage + 清空 retryPrompt', async () => {
    const sendMessage = vi.fn(async () => undefined);
    const setMessages = vi.fn();
    const setRetryPrompt = vi.fn();
    const retryPrompt: RetryPrompt = { sourceMessageId: 'm3', text: 'retry text' };

    const { result } = renderHook(() =>
      useChatRetryAndEdit(
        makeOptions({
          retryPrompt,
          sendMessage: sendMessage as never,
          setMessages: setMessages as never,
          setRetryPrompt: setRetryPrompt as never,
        }),
      ),
    );

    await act(async () => {
      await result.current.handleRetryInCurrentSession();
    });

    // m3 是本地第三条 → 截断到 [m1, m2]
    expect(setMessages).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'm1' }),
      expect.objectContaining({ id: 'm2' }),
    ]);
    expect(sendMessage).toHaveBeenCalledWith('retry text', { forcedSessionId: SESSION_ID });
    expect(setRetryPrompt).toHaveBeenCalledWith(null);
  });

  it('回退成功后发出带「查看文件变更」入口的 toast', async () => {
    const onOpenFileChangesPanel = vi.fn();
    const retryPrompt: RetryPrompt = { sourceMessageId: 'm3', text: 'retry text' };

    render(<ToastContainer />);
    const { result } = renderHook(() =>
      useChatRetryAndEdit(
        makeOptions({
          retryPrompt,
          onOpenFileChangesPanel,
        }),
      ),
    );

    await act(async () => {
      await result.current.handleRetryInCurrentSession();
    });

    expect(screen.getByText('已回退到所选消息，后续内容已清除')).toBeTruthy();
    const actionButton = screen.getByRole('button', { name: '查看文件变更' });
    act(() => {
      actionButton.click();
    });
    expect(onOpenFileChangesPanel).toHaveBeenCalledTimes(1);
  });

  it('空操作回执不宣称已清除：改用警示文案且不提供变更入口', async () => {
    // 网关定位不到目标消息（前端 id 与后端不一致 / 幂等重放）时返回 applied:false，
    // 此时一条消息都没删——继续提示「后续内容已清除」就是在骗用户。
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              messages: [],
              rollback: {
                sessionId: SESSION_ID,
                cutoffMessageId: 'm3',
                cutoffTimeMs: 0,
                tombstoneAtMs: 0,
                removedMessageIds: [],
                invalidatedClientRequestIds: [],
                affectedSessionIds: [SESSION_ID],
                applied: false,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    const onOpenFileChangesPanel = vi.fn();
    const onRollbackApplied = vi.fn();
    const setMessages = vi.fn();
    const sendMessage = vi.fn(async () => undefined);
    const retryPrompt: RetryPrompt = { sourceMessageId: 'm3', text: 'retry text' };

    render(<ToastContainer />);
    const { result } = renderHook(() =>
      useChatRetryAndEdit(
        makeOptions({
          retryPrompt,
          onOpenFileChangesPanel,
          onRollbackApplied,
          setMessages: setMessages as never,
          sendMessage: sendMessage as never,
        }),
      ),
    );

    await act(async () => {
      await result.current.handleRetryInCurrentSession();
    });

    expect(screen.getByText('没有可回退的内容，旧回复仍保留')).toBeTruthy();
    expect(screen.queryByText('已回退到所选消息，后续内容已清除')).toBeNull();
    // 什么都没删 → 没有文件变更可看，不该给入口
    expect(screen.queryByRole('button', { name: '查看文件变更' })).toBeNull();
    // 空操作不代表任何回合被作废，不得据此清理派生展示
    expect(onRollbackApplied).not.toHaveBeenCalled();
    // 服务端一条都没删，本地也不得假删：否则刚提示「旧回复仍保留」，界面上却已经不见了
    // （刷新后它又回来）。列表必须保持原样。
    expect(setMessages).not.toHaveBeenCalled();
    // 空操作不改变重试语义：仍然继续重发（旧回复留在原地，新回合落在末尾）。
    expect(sendMessage).toHaveBeenCalledWith('retry text', { forcedSessionId: SESSION_ID });
  });

  it('编辑重发遇到空操作回执时同样不改动本地列表', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              messages: [],
              rollback: {
                sessionId: SESSION_ID,
                cutoffMessageId: 'm3',
                cutoffTimeMs: 0,
                tombstoneAtMs: 0,
                removedMessageIds: [],
                invalidatedClientRequestIds: [],
                affectedSessionIds: [SESSION_ID],
                applied: false,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    const setMessages = vi.fn();
    const sendMessage = vi.fn(async () => undefined);

    const { result } = renderHook(() =>
      useChatRetryAndEdit(
        makeOptions({ setMessages: setMessages as never, sendMessage: sendMessage as never }),
      ),
    );

    await act(async () => {
      await result.current.handleEditResendInCurrentSession('edited text', 'm3');
    });

    expect(setMessages).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith('edited text', { forcedSessionId: SESSION_ID });
  });

  it('截断失败时中止重发、把错误送达 UI 且不产生未处理 rejection', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: '截断失败' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );
    const sendMessage = vi.fn(async () => undefined);
    const setStreamError = vi.fn();
    const retryPrompt: RetryPrompt = { sourceMessageId: 'm3', text: 'retry text' };

    const { result } = renderHook(() =>
      useChatRetryAndEdit(
        makeOptions({
          retryPrompt,
          sendMessage: sendMessage as never,
          setStreamError: setStreamError as never,
        }),
      ),
    );

    await act(async () => {
      await expect(result.current.handleRetryInCurrentSession()).resolves.toBeUndefined();
    });

    expect(sendMessage).not.toHaveBeenCalled();
    expect(setStreamError).toHaveBeenCalledWith(expect.stringContaining('回退失败'));
  });

  it('truncate 期间切换会话时中止重发且关闭重试弹窗', async () => {
    const sendMessage = vi.fn(async () => undefined);
    const setMessages = vi.fn();
    const setRetryPrompt = vi.fn();
    const getActiveSessionId = vi.fn(() => 'session-other-999');
    const retryPrompt: RetryPrompt = { sourceMessageId: 'm3', text: 'retry text' };

    const { result } = renderHook(() =>
      useChatRetryAndEdit(
        makeOptions({
          retryPrompt,
          sendMessage: sendMessage as never,
          setMessages: setMessages as never,
          setRetryPrompt: setRetryPrompt as never,
          getActiveSessionId,
        }),
      ),
    );

    await act(async () => {
      await result.current.handleRetryInCurrentSession();
    });

    expect(sendMessage).not.toHaveBeenCalled();
    expect(setMessages).not.toHaveBeenCalled();
    expect(setRetryPrompt).toHaveBeenCalledWith(null);
  });
});

describe('useChatRetryAndEdit — handleEditResendInCurrentSession', () => {
  it('截断后用 editedInputParts 调 sendMessage', async () => {
    const sendMessage = vi.fn(async () => undefined);
    const setMessages = vi.fn();

    const { result } = renderHook(() =>
      useChatRetryAndEdit(
        makeOptions({
          sendMessage: sendMessage as never,
          setMessages: setMessages as never,
        }),
      ),
    );

    const editedParts = [{ type: 'input_image', image_url: 'data:...' }] as never;
    await act(async () => {
      await result.current.handleEditResendInCurrentSession('edited text', 'm3', editedParts);
    });

    expect(setMessages).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'm1' }),
      expect.objectContaining({ id: 'm2' }),
    ]);
    expect(sendMessage).toHaveBeenCalledWith('edited text', {
      existingInputParts: editedParts,
      forcedSessionId: SESSION_ID,
    });
  });

  it('清空附件后不重发原始图片(回归:被删图片不得复活)', async () => {
    const sendMessage = vi.fn(async () => undefined);
    const originalImage: InputImageContent[] = [
      { type: 'input_image', imageUrl: 'data:image/png;base64,AAA' },
    ];

    const { result } = renderHook(() =>
      useChatRetryAndEdit(
        makeOptions({
          sendMessage: sendMessage as never,
          historyEditPrompt: {
            messageId: 'm3',
            text: 'x',
            hasCodeMarkers: false,
            inputParts: originalImage,
          },
        }),
      ),
    );

    // 编辑器清空附件后回传空数组,重发不得回退到原始附件。
    await act(async () => {
      await result.current.handleEditResendInCurrentSession('edited text', 'm3', []);
    });

    expect(sendMessage).toHaveBeenCalledWith('edited text', {
      forcedSessionId: SESSION_ID,
    });
  });

  it('truncate 期间切换会话时中止重发，不污染新会话', async () => {
    render(<ToastContainer />);
    const sendMessage = vi.fn(async () => undefined);
    const setMessages = vi.fn();
    const resetStreamState = vi.fn();
    // 活跃会话在 truncate await 期间被切换流程推进到另一个会话
    const getActiveSessionId = vi.fn(() => 'session-other-999');

    const { result } = renderHook(() =>
      useChatRetryAndEdit(
        makeOptions({
          sendMessage: sendMessage as never,
          setMessages: setMessages as never,
          resetStreamState,
          getActiveSessionId,
        }),
      ),
    );

    await act(async () => {
      await result.current.handleEditResendInCurrentSession('edited text', 'm3');
    });

    expect(sendMessage).not.toHaveBeenCalled();
    expect(setMessages).not.toHaveBeenCalled();
    expect(resetStreamState).not.toHaveBeenCalled();
    expect(screen.getByText('已回退到所选消息；因已切换会话，本次重发已取消')).toBeTruthy();
  });
});

describe('useChatRetryAndEdit — handleRetryInNewSession', () => {
  it('无 inputParts 时 createBranch + sendMessage(forcedSessionId)', async () => {
    const sendMessage = vi.fn(async () => undefined);
    const createBranch = vi.fn(async () => 'branch-1');
    const setRetryPrompt = vi.fn();
    const retryPrompt: RetryPrompt = { sourceMessageId: 'm1', text: 'branch text' };

    const { result } = renderHook(() =>
      useChatRetryAndEdit(
        makeOptions({
          retryPrompt,
          sendMessage: sendMessage as never,
          createBranchSessionFromMessage: createBranch as never,
          setRetryPrompt: setRetryPrompt as never,
        }),
      ),
    );

    await act(async () => {
      await result.current.handleRetryInNewSession();
    });

    expect(createBranch).toHaveBeenCalledWith('branch text', 'm1');
    expect(sendMessage).toHaveBeenCalledWith('branch text', { forcedSessionId: 'branch-1' });
    expect(setRetryPrompt).toHaveBeenCalledWith(null);
  });

  it('有 inputParts 时只走 createBranch（不额外 sendMessage）', async () => {
    const sendMessage = vi.fn(async () => undefined);
    const createBranch = vi.fn(async () => 'branch-2');
    const inputParts = [{ type: 'input_image', image_url: 'data:...' }] as never;
    const retryPrompt: RetryPrompt = {
      sourceMessageId: 'm1',
      text: 'branch text',
      inputParts,
    };

    const { result } = renderHook(() =>
      useChatRetryAndEdit(
        makeOptions({
          retryPrompt,
          sendMessage: sendMessage as never,
          createBranchSessionFromMessage: createBranch as never,
        }),
      ),
    );

    await act(async () => {
      await result.current.handleRetryInNewSession();
    });

    expect(createBranch).toHaveBeenCalledWith('branch text', 'm1', inputParts);
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
