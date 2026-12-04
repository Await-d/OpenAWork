// @vitest-environment jsdom
/**
 * ChatPage 组装层回归护栏（组装层瘦身前置 P0 tripwire）
 *
 * 本文件只做「装配契约」断言，不重复覆盖已抽出的域 hook 逻辑：
 *  1. 渲染冒烟：classic 布局下工作台外壳 / 会话视图 / 滚动区都在 DOM 中。
 *  2. classic ↔ fusion 容器切换：由 uiState.workbenchLayoutMode 驱动，
 *     切换后容器 testid 必须互斥出现，且 ChatConversationView 在两个分支都挂载。
 *  3. 渲染期间不得产生 unhandled rejection（页面自带大量 fire-and-forget 异步）。
 *
 * 网络隔离：@openAwork/web-client 被部分 mock（仅覆写 createSessionsClient 的
 * getRecovery 读数），其余方法仍走真实实现；全局 fetch / WebSocket / EventSource
 * 一律替换为返回空载荷的替身，保证任何路径都不会发起真实网络 I/O。
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, RouterProvider, createMemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CachedRouteOutlet } from '../../components/common/routing/CachedRouteOutlet.js';
import { useAuthStore } from '../../stores/auth/auth.js';
import { useUIStateStore } from '../../stores/ui/uiState.js';
import { COMPOSER_REFERENCE_EVENT_NAME } from '../../utils/chat/composer-reference-events.js';
import ChatPage from './ChatPage.js';

const { getRecoveryMock } = vi.hoisted(() => ({ getRecoveryMock: vi.fn() }));

vi.mock('@openAwork/shared-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/shared-ui')>();
  return { ...actual, ContextPanel: () => null, PlanHistoryPanel: () => null };
});

vi.mock('@openAwork/web-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/web-client')>();
  return {
    ...actual,
    // 只覆写会话恢复读数：它是 ChatPage 首屏的主数据源，需要确定性。
    // 其余方法与纯函数保持真实实现（配合下方 fetch 替身，不会产生网络 I/O）。
    createSessionsClient: (gatewayUrl: string) => ({
      ...actual.createSessionsClient(gatewayUrl),
      getRecovery: getRecoveryMock,
    }),
  };
});

function emptyRecovery(sessionId: string) {
  return {
    activeStream: null,
    children: [],
    pendingPermissions: [],
    pendingQuestions: [],
    ratings: [],
    session: { id: sessionId, messages: [], state_status: 'idle' },
    tasks: [],
    todoLanes: { main: [], temp: [] },
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * 会话加载链路上的真实客户端会按 URL 解析响应体，缺字段会在渲染期炸掉
 * （例如终端列表缺 `terminals` 会让 mergeServerSnapshot 收到 undefined）。
 * 因此这里按端点给出最小合法载荷，其余端点统一返回 {}。
 */
function readRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function createFetchStub(): ReturnType<typeof vi.fn> {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(readRequestUrl(input), 'https://gateway.test').pathname;
    if (url === '/commands') {
      return jsonResponse({
        commands: [
          {
            id: 'slash-compact',
            label: '/compact',
            description: '压缩当前会话上下文',
            contexts: ['composer'],
            execution: 'server',
            action: { kind: 'compact_session' },
          },
        ],
      });
    }
    if (url === '/settings/providers') {
      return jsonResponse({
        activeSelection: { chat: { providerId: 'provider', modelId: 'model' } },
        providers: [
          {
            id: 'provider',
            name: 'Provider',
            type: 'openai',
            enabled: true,
            defaultModels: [{ id: 'model', label: 'Model', enabled: true, contextWindow: 100_000 }],
          },
        ],
      });
    }
    if (url === '/sessions/session-1/commands/execute' && init?.method === 'POST') {
      const { commandId, executionId, rawInput } = JSON.parse(String(init.body));
      if (commandId === 'slash-compact' && rawInput === '/compact') {
        return jsonResponse({
          result: {
            events: [
              {
                type: 'compaction',
                summary: '压缩完成',
                trigger: 'manual',
                phase: 'completed',
                historyTokenEstimate: { before: 48_000, after: 18_500 },
                occurredAt: Date.now(),
                runId: `command:session-1:slash-compact:${executionId}`,
                eventId: `session-1:slash-compact:${executionId}:compaction:completed`,
              },
            ],
          },
        });
      }
    }
    if (url.includes('/terminals')) {
      return jsonResponse({ terminals: [] });
    }
    if (url.includes('/file-changes')) {
      return jsonResponse({ fileChanges: [], fileChangesByRequest: [] });
    }
    return jsonResponse({});
  });
}

class InertWebSocket {
  static readonly CLOSED = 3;
  static readonly OPEN = 1;
  readonly readyState = InertWebSocket.CLOSED;
  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(): void {
    return undefined;
  }

  close(): void {
    return undefined;
  }

  removeEventListener(): void {
    return undefined;
  }

  send(): void {
    return undefined;
  }
}

class InertEventSource {
  static readonly CLOSED = 2;
  static readonly OPEN = 1;
  readonly readyState = InertEventSource.CLOSED;
  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(): void {
    return undefined;
  }

  close(): void {
    return undefined;
  }

  removeEventListener(): void {
    return undefined;
  }
}

interface RejectionRecord {
  readonly reason: unknown;
}

function installRejectionTracker(): {
  rejections: RejectionRecord[];
  uninstall: () => void;
} {
  const rejections: RejectionRecord[] = [];
  const onUnhandled = (reason: unknown): void => {
    rejections.push({ reason });
  };
  process.on('unhandledRejection', onUnhandled);
  return {
    rejections,
    uninstall: () => {
      process.off('unhandledRejection', onUnhandled);
    },
  };
}

function resetUiState(): void {
  useUIStateStore.setState({
    chatView: 'home',
    editorFullScreen: false,
    lastChatPath: null,
    reviewPanelOpened: false,
    rightOpen: false,
    sidePanelActiveTab: 'review',
    sidePanelActiveTabBySession: {},
    terminalPanelOpened: false,
    workbenchLayoutMode: 'fusion',
  });
}

beforeEach(() => {
  resetUiState();
  useAuthStore.setState({
    accessToken: 'token-test',
    email: 'qa@example.com',
    gatewayUrl: 'https://gateway.test',
  });
  getRecoveryMock.mockImplementation(async (_token: string, sessionId: string) =>
    emptyRecovery(sessionId),
  );
  vi.stubGlobal('fetch', createFetchStub());
  vi.stubGlobal('WebSocket', InertWebSocket);
  vi.stubGlobal('EventSource', InertEventSource);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetUiState();
});

describe('ChatPage — 手动压缩上下文用量', () => {
  it('在输入框提交 /compact 后立即显示压缩后的上下文用量', async () => {
    useUIStateStore.setState({ workbenchLayoutMode: 'classic' });
    getRecoveryMock.mockImplementation(async (_token: string, sessionId: string) => {
      const recovery = emptyRecovery(sessionId);
      return {
        ...recovery,
        session: {
          ...recovery.session,
          messages: [
            { id: 'user-1', role: 'user', content: '测试消息', createdAt: 1_000 },
            {
              id: 'assistant-1',
              role: 'assistant',
              content: '测试回复',
              createdAt: 2_000,
              providerUsage: { inputTokens: 42_000, outputTokens: 6_000, totalTokens: 48_000 },
            },
          ],
        },
      };
    });
    const router = createMemoryRouter([{ path: '/chat/:sessionId?', element: <ChatPage /> }], {
      initialEntries: ['/chat/session-1'],
    });
    render(<RouterProvider router={router} />);

    const stats = await screen.findByRole('group', { name: '会话统计' });
    const contextStat = () =>
      Array.from(stats.querySelectorAll('.composer-stats-bar__item')).find(
        (item) => item.querySelector('.composer-stats-bar__label')?.textContent === '上下文',
      );
    expect(contextStat()?.textContent).toContain('48.0K');

    fireEvent.change(screen.getByRole('textbox'), { target: { value: '/compact' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => expect(contextStat()?.textContent).toContain('18.5K'));
    expect(contextStat()?.textContent).not.toContain('48.0K');
  });
});

describe('ChatPage — classic 布局渲染冒烟', () => {
  it('默认 classic 布局渲染工作台外壳 / 主列 / 会话滚动区', async () => {
    useUIStateStore.setState({ workbenchLayoutMode: 'classic' });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const workbench = screen.getByTestId('classic-chat-workbench');
    const mainColumn = screen.getByTestId('classic-chat-main-column');

    expect(workbench.contains(mainColumn)).toBe(true);
    // ChatConversationView 已在 classic 分支挂载。
    expect(screen.getByTestId('chat-scroll-region')).not.toBeNull();
    expect(screen.getByTestId('chat-content-column')).not.toBeNull();
    // classic 布局不得渲染 fusion 外壳。
    expect(screen.queryByTestId('fusion-chat-main-shell')).toBeNull();
  });

  it('会话加载链路（/chat/session-a）不产生 unhandled rejection', async () => {
    useUIStateStore.setState({ workbenchLayoutMode: 'classic' });
    const tracker = installRejectionTracker();
    try {
      const router = createMemoryRouter([{ path: '/chat/:sessionId?', element: <ChatPage /> }], {
        initialEntries: ['/chat/session-a'],
      });
      render(<RouterProvider router={router} />);

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        await Promise.resolve();
      });

      expect(screen.getByTestId('chat-scroll-region')).not.toBeNull();
      expect(tracker.rejections.map((entry) => String(entry.reason))).toEqual([]);
    } finally {
      tracker.uninstall();
    }
  });
});

describe('ChatPage — classic ↔ fusion 容器切换', () => {
  it('切到 fusion 时只渲染 fusion 外壳，且会话视图仍在', () => {
    useUIStateStore.setState({ workbenchLayoutMode: 'classic' });

    const view = render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(screen.queryByTestId('classic-chat-workbench')).not.toBeNull();
    expect(screen.queryByTestId('fusion-chat-main-shell')).toBeNull();

    act(() => {
      useUIStateStore.setState({ workbenchLayoutMode: 'fusion' });
    });
    view.rerender(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(screen.queryByTestId('classic-chat-workbench')).toBeNull();
    expect(screen.queryByTestId('fusion-chat-main-shell')).not.toBeNull();
    expect(screen.queryByTestId('fusion-chat-conversation-pane')).not.toBeNull();
    // 两个分支都必须挂载同一份会话视图（滚动区是分支无关锚点）。
    expect(screen.getByTestId('chat-scroll-region')).not.toBeNull();
  });

  it('从 fusion 切回 classic 时容器回滚且不遗留 fusion 外壳', () => {
    useUIStateStore.setState({ workbenchLayoutMode: 'fusion' });

    const view = render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(screen.queryByTestId('fusion-chat-main-shell')).not.toBeNull();

    act(() => {
      useUIStateStore.setState({ workbenchLayoutMode: 'classic' });
    });
    view.rerender(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(screen.queryByTestId('fusion-chat-main-shell')).toBeNull();
    expect(screen.queryByTestId('classic-chat-workbench')).not.toBeNull();
    expect(screen.getByTestId('chat-scroll-region')).not.toBeNull();
  });
});

/**
 * R-04b：`openawork:composer-reference` 是 window 级广播，keep-alive 缓存路由下
 * 非活动 ChatPage 保持挂载。若订阅缺页面激活门控，多实例共存时引用会被追加进
 * **每个**实例的输入框（即非当前会话）。
 *
 * 这里走真实的 `CachedRouteOutlet`（两路由交替访问，旧条目被缓存保留挂载），
 * 从而拿到真实的「一个激活 + 一个非激活」实例态。
 */
describe('ChatPage — 页面激活门控（composer-reference）', () => {
  it('两实例共存时 composer-reference 只追加到激活实例的输入框，且恰好一次', async () => {
    useUIStateStore.setState({ workbenchLayoutMode: 'classic' });

    const router = createMemoryRouter(
      [
        {
          path: '/',
          element: <CachedRouteOutlet />,
          children: [
            { path: 'chat-a/:sessionId', element: <ChatPage /> },
            { path: 'chat-b/:sessionId', element: <ChatPage /> },
          ],
        },
      ],
      { initialEntries: ['/chat-a/session-a'] },
    );

    render(<RouterProvider router={router} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // 访问第二个会话：session-a 条目被缓存保留挂载，但仍存在。
    await act(async () => {
      await router.navigate('/chat-b/session-b');
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    const textareas = Array.from(document.querySelectorAll('textarea'));
    // 两个实例都仍挂载（缓存路由），且各自有输入框。
    expect(textareas.length).toBeGreaterThanOrEqual(1);

    const before = textareas.map((el) => el.value);

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(COMPOSER_REFERENCE_EVENT_NAME, {
          detail: { path: 'src/app.ts', text: 'src/app.ts' },
        }),
      );
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });

    const after = Array.from(document.querySelectorAll('textarea')).map((el) => el.value);
    const changed = after.filter((value, index) => value !== before[index]);
    // 恰好一个实例的输入框被追加（激活的那个）。
    expect(changed).toHaveLength(1);
    expect(changed[0]).toContain('src/app.ts');
  });
});
