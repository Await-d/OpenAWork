// @vitest-environment jsdom
/**
 * ChatPage 会话切换回归护栏（组装层瘦身前置 P0 tripwire）
 *
 * 组装层里最危险的一段是「会话切换 mega effect」：它必须在加载新会话快照前
 * 把 messages / rightPanel / todos / serverTotalTurnCount / 流式状态等全部重置，
 * 否则用户会看到上一个会话的残留数据。
 *
 * 本文件种下两个可区分的会话（A / B），沿真实路由切换，断言：
 *  1. 切到 B 后 B 的消息必须出现（切换链路没断）
 *  2. A 的消息必须消失（没有把 A 的消息合并/残留进来）
 *  3. A 的「已卸载轮次」计数器必须被清掉（chat-load-earlier 不再显示 A 的条数）
 *
 * 网络隔离：与 ChatPage.test.tsx 相同的部分 mock + 全局 fetch/WS/SSE 替身。
 *
 * 踩坑记录（不要删除）：recovery fixture 的 `todoLanes` 必须是
 * `{ main, temp }`——`prepareSessionRecoveryState` 会直接对 lanes 调 `.map`，
 * 缺字段会让整条 `.then` 抛错并被静默 `.catch`，表现为「页面永远空白」。
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RouterProvider, createMemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../stores/auth/auth.js';
import { useUIStateStore } from '../../stores/ui/uiState.js';
import ChatPage from './ChatPage.js';
import Layout from '../../components/Layout.js';

const { getRecoveryMock } = vi.hoisted(() => ({ getRecoveryMock: vi.fn() }));

vi.mock('@openAwork/shared-ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@openAwork/shared-ui')>()),
  ...(await import('../../../../../packages/shared-ui/src/misc/CommandPalette.js')),
  ...(await import('../../../../../packages/shared-ui/src/permissions/PermissionConfirmDialog.js')),
}));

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

const SESSION_A_MESSAGE = '会话A独有内容-ALPHA-7f3d';
const SESSION_B_MESSAGE = '会话B独有内容-BRAVO-9c1e';
const NOTICE_A_DESCRIPTION = '会话A子代理任务-ALPHA';
const NOTICE_B_DESCRIPTION = '会话B子代理任务-BRAVO';
const THINKING_DEFAULTS = {
  activeSelection: { chat: { providerId: 'test-openai', modelId: 'gpt-5' } },
  defaultThinking: { chat: { enabled: true, effort: 'high' } },
  providers: [
    {
      id: 'test-openai',
      name: 'OpenAI',
      type: 'openai',
      enabled: true,
      defaultModels: [{ id: 'gpt-5', label: 'GPT-5', enabled: true, supportsThinking: true }],
    },
  ],
};

/**
 * `/settings/message-limits` 的合法快照。
 *
 * 发送前会读它做字符上限校验，而 `createMessageLimitsClient().read()` 对响应做了
 * 严格结构校验（`parseSnapshot`）；缺字段或 `{}` 会被当作 502 直接抛错，发送在校验
 * 前就 return false——表现是「点了发送没反应，WS 帧永远不出现」。
 * 因此凡是会走到发送路径的用例都必须提供这份响应。
 */
const MESSAGE_LIMITS_SNAPSHOT = {
  maxChars: 32768,
  minChars: 1024,
  hardMaxChars: 200000,
  defaultMaxChars: 32768,
  canEdit: false,
} as const;

interface RecoveryOptions {
  readonly messages: Array<{ content: string; id: string; role: 'assistant' | 'user' }>;
  /** 子代理完成通知（`role: 'synthetic'`）；走独立通道，不进 transcript。 */
  readonly notices?: Array<{ description: string; id: string }>;
  readonly totalTurnCount?: number;
}

function buildRecovery(sessionId: string, options: RecoveryOptions) {
  return {
    activeStream: null,
    children: [],
    pendingPermissions: [],
    pendingQuestions: [],
    ratings: [],
    session: {
      id: sessionId,
      messages: [
        ...options.messages.map((message, index) => ({
          content: message.content,
          createdAtMs: 1_700_000_000_000 + index,
          id: message.id,
          role: message.role,
        })),
        ...(options.notices ?? []).map((notice, index) => ({
          content: [{ text: `scout 已完成 · ${notice.description}`, type: 'text' }],
          createdAt: 1_700_000_100_000 + index,
          description: notice.description,
          id: notice.id,
          metadata: { agent: 'scout', source: 'subagent', state: 'done' },
          role: 'synthetic',
        })),
      ],
      state_status: 'idle',
    },
    tasks: [],
    todoLanes: { main: [], temp: [] },
    ...(options.totalTurnCount === undefined ? {} : { totalTurnCount: options.totalTurnCount }),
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

function createFetchStub() {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = readRequestUrl(input);
    if (url.includes('/terminals')) {
      return jsonResponse({ terminals: [] });
    }
    if (url.includes('/file-changes')) {
      return jsonResponse({ fileChanges: [], fileChangesByRequest: [] });
    }
    if (/\/sessions\/[^/?]+\/status(?:\?|$)/.test(url)) {
      return jsonResponse({
        status: {
          activeStream: null,
          children: [],
          tasks: [],
          pendingPermissions: [],
          pendingQuestions: [],
          todoLanes: { main: [], temp: [] },
          workflowRuntime: { mode: 'normal', evidence: { status: 'none', artifactRefs: [] } },
        },
      });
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

  /*
   * 入参必须是**可选**的：子类桩要按真实 WebSocket 的 `send(data)` 接收帧内容，
   * 若这里写成无参 `send()`，子类的 `send(frame: string)` 就成了「参数比基类多」，
   * TS 会按方法重写的参数兼容性报 TS2416。
   */
  send(_frame?: string): void {
    return undefined;
  }
}

class InertEventSource {
  static instances: InertEventSource[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  static readonly CLOSED = 2;
  static readonly OPEN = 1;
  readonly readyState = InertEventSource.CLOSED;
  readonly url: string;
  closed = false;

  constructor(url: string) {
    this.url = url;
    InertEventSource.instances.push(this);
  }

  addEventListener(): void {
    return undefined;
  }

  close(): void {
    this.closed = true;
  }

  removeEventListener(): void {
    return undefined;
  }
}

/**
 * 只读消息流本身的文本，不要在整页上做模糊文本匹配：
 * 同一条用户消息还会出现在 UserHistoryJumpList 的跳转标签里，
 * 全页匹配会命中两处（且无法区分「消息流残留」与「跳转列表残留」）。
 *
 * 同时排除子代理通知群组（`data-role="synthetic"`）——通知是独立时间线行，
 * 不属于消息流；本函数只统计消息群组。
 */
function readRenderedMessageGroupTexts(): string[] {
  return Array.from(
    document.querySelectorAll('[data-chat-group-root="true"]:not([data-role="synthetic"])'),
  ).map((group) => group.textContent ?? '');
}

/** 只读子代理通知行本身（`data-component="subagent-notice"`），避免整页文本模糊匹配。 */
function readRenderedNoticeTexts(): string[] {
  return Array.from(document.querySelectorAll('[data-component="subagent-notice"]')).map(
    (node) => node.textContent ?? '',
  );
}

function renderChatPageAt(initialPath: string, withLayout = false) {
  const chatRoute = { path: '/chat/:sessionId?', element: <ChatPage /> };
  const routes = withLayout ? [{ element: <Layout />, children: [chatRoute] }] : [chatRoute];
  const router = createMemoryRouter(routes, {
    initialEntries: [initialPath],
  });
  render(<RouterProvider router={router} />);
  return router;
}

async function switchToSession(router: ReturnType<typeof createMemoryRouter>, path: string) {
  await act(async () => {
    await router.navigate(path);
  });
}

interface ScrollGeometryHandle {
  readScrollToCalls: () => number[];
  readScrollTop: () => number;
  setScrollTop: (top: number) => void;
}

/**
 * jsdom 不做布局：把滚动区装配成「可控几何 + 可观测滚动原语」。
 * 三个只读几何量必须显式定义才能被滚动决策代码读到，`scrollTo` 也必须替身化
 * ——真实的 `Element.scrollTo` 在 jsdom 里是 no-op，位置永远不会变化。
 */
function installScrollGeometry(
  region: HTMLDivElement,
  geometry: { clientHeight: number; scrollHeight: number; scrollTop: number },
): ScrollGeometryHandle {
  let currentScrollTop = geometry.scrollTop;
  const scrollToCalls: number[] = [];
  Object.defineProperty(region, 'clientHeight', {
    configurable: true,
    value: geometry.clientHeight,
  });
  Object.defineProperty(region, 'scrollHeight', {
    configurable: true,
    value: geometry.scrollHeight,
  });
  Object.defineProperty(region, 'scrollTop', {
    configurable: true,
    get: () => currentScrollTop,
    set: (value: number) => {
      currentScrollTop = value;
    },
  });
  Object.defineProperty(region, 'scrollTo', {
    configurable: true,
    value: (options?: ScrollToOptions | number) => {
      const top = typeof options === 'number' ? options : options?.top;
      if (typeof top !== 'number') return;
      scrollToCalls.push(top);
      currentScrollTop = top;
    },
  });
  return {
    readScrollToCalls: () => [...scrollToCalls],
    readScrollTop: () => currentScrollTop,
    setScrollTop: (top: number) => {
      currentScrollTop = top;
    },
  };
}

/** 装配滚动几何；缺失即抛错，避免断言在无滚动区的页面上静默通过。 */
async function installScrollRegion(geometry: {
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
}): Promise<ScrollGeometryHandle> {
  const region = await waitFor(() => {
    const found = document.querySelector<HTMLDivElement>('[data-testid="chat-scroll-region"]');
    if (!found) throw new Error('chat-scroll-region 未挂载');
    return found;
  });
  return installScrollGeometry(region, geometry);
}

/**
 * 等待滚动结算完成（两层 rAF + ResizeObserver 回调）再断言。
 *
 * 不能用 `waitFor` 包住「期望值」断言：结算前的中间值可能恰好等于期望值，
 * 抢跑通过会让护栏失去判别力（实测旧实现会在第一次 poll 时假通过）。
 */
async function settleScroll(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
}

beforeEach(() => {
  InertEventSource.instances = [];
  sessionStorage.clear();
  useUIStateStore.setState({
    chatView: 'home',
    editorFullScreen: false,
    lastChatPath: null,
    reviewPanelOpened: false,
    rightOpen: false,
    sidePanelActiveTab: 'review',
    sidePanelActiveTabBySession: {},
    terminalPanelOpened: false,
    workbenchLayoutMode: 'classic',
  });
  useAuthStore.setState({
    accessToken: 'token-test',
    email: 'qa@example.com',
    gatewayUrl: 'https://gateway.test',
  });
  getRecoveryMock.mockImplementation(async (_token: string, sessionId: string) => {
    if (sessionId === 'session-a') {
      return buildRecovery(sessionId, {
        messages: [{ content: SESSION_A_MESSAGE, id: 'msg-a-1', role: 'user' }],
        notices: [{ description: NOTICE_A_DESCRIPTION, id: 'task-job:session-a-child' }],
        totalTurnCount: 9,
      });
    }
    if (sessionId === 'session-b') {
      return buildRecovery(sessionId, {
        messages: [{ content: SESSION_B_MESSAGE, id: 'msg-b-1', role: 'user' }],
        notices: [{ description: NOTICE_B_DESCRIPTION, id: 'task-job:session-b-child' }],
        totalTurnCount: 1,
      });
    }
    return buildRecovery(sessionId, { messages: [] });
  });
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
});

describe('ChatPage — 会话切换', () => {
  it('输入框的代理按钮依次切换可用代理，并在轮换结束后恢复默认', async () => {
    const defaultFetch = createFetchStub();
    const savedAgentIds: Array<string | null | undefined> = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(readRequestUrl(input));
      if (url.pathname === '/capabilities') {
        return Promise.resolve(
          jsonResponse({
            capabilities: [
              { kind: 'agent', id: 'hephaestus', label: 'Alpha' },
              { kind: 'agent', id: 'sisyphus', label: 'Beta' },
            ],
          }),
        );
      }
      if (url.pathname === '/sessions/session-a' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as { metadata?: { agentId?: string | null } };
        savedAgentIds.push(body.metadata?.agentId);
      }
      return defaultFetch(input);
    });
    renderChatPageAt('/chat/session-a');
    await waitFor(() =>
      expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_A_MESSAGE),
    );
    const agentButton = () => screen.getByRole('button', { name: /点击切换代理/ });
    await waitFor(() =>
      expect(agentButton().classList.contains('composer-agent-chip--overridden')).toBe(false),
    );
    const defaultLabel = agentButton().getAttribute('aria-label');

    fireEvent.click(agentButton());
    await waitFor(() => expect(savedAgentIds.at(-1)).toBe('hephaestus'));
    expect(agentButton().getAttribute('aria-label')).toContain('Alpha');
    fireEvent.click(agentButton());
    await waitFor(() => expect(savedAgentIds.at(-1)).toBe('sisyphus'));
    expect(agentButton().getAttribute('aria-label')).toContain('Beta');
    fireEvent.click(agentButton());
    await waitFor(() => expect(savedAgentIds.at(-1)).toBeNull());
    expect(agentButton().getAttribute('aria-label')).toBe(defaultLabel);
    expect(agentButton().classList.contains('composer-agent-chip--overridden')).toBe(false);
  });

  it('连续从旧会话进入新对话时，输入框使用已保存的默认思考等级', async () => {
    const defaultFetch = createFetchStub();
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      if (readRequestUrl(input).includes('/settings/providers?')) {
        return Promise.resolve(jsonResponse(THINKING_DEFAULTS));
      }
      return defaultFetch(input);
    });
    const router = renderChatPageAt('/chat/session-a');

    for (const [path, message] of [
      ['/chat/session-a', SESSION_A_MESSAGE],
      ['/chat/session-b', SESSION_B_MESSAGE],
    ] as const) {
      if (router.state.location.pathname !== path) await switchToSession(router, path);
      await waitFor(() => expect(readRenderedMessageGroupTexts().join('\n')).toContain(message));
      await switchToSession(router, '/chat');
      await waitFor(() => expect(screen.queryByText('思考 · 高')).not.toBeNull(), {
        onTimeout: (error) => error,
      });
    }
  });

  it('在同一会话切换模型时，按目标模型调整档位且不丢失原来的思考选择', async () => {
    const defaultFetch = createFetchStub();
    const settings = {
      ...THINKING_DEFAULTS,
      providers: [
        {
          ...THINKING_DEFAULTS.providers[0]!,
          defaultModels: [
            {
              id: 'gpt-5',
              label: 'GPT-5',
              enabled: true,
              supportsThinking: true,
              reasoningOptions: [{ type: 'effort', values: ['high', 'xhigh'] }],
            },
            {
              id: 'gpt-5-mini',
              label: 'GPT-5 Mini',
              enabled: true,
              supportsThinking: true,
              reasoningOptions: [{ type: 'effort', values: ['low'] }],
            },
            { id: 'gpt-4o', label: 'GPT-4o', enabled: true, supportsThinking: false },
          ],
        },
      ],
    };
    const sendFrame = vi.fn<(frame: string) => void>();
    vi.stubGlobal(
      'WebSocket',
      class extends InertWebSocket {
        onopen: (() => void) | null = null;
        constructor(url: string) {
          super(url);
          queueMicrotask(() => this.onopen?.());
        }
        override send(frame: string): void {
          sendFrame(frame);
        }
      },
    );
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      const url = readRequestUrl(input);
      if (url.includes('/settings/providers?')) return Promise.resolve(jsonResponse(settings));
      // 发送前会读字符上限；缺这份响应会被 `parseSnapshot` 判成 502，发送在校验前就 return。
      if (url.includes('/settings/message-limits')) {
        return Promise.resolve(jsonResponse(MESSAGE_LIMITS_SNAPSHOT));
      }
      return defaultFetch(input);
    });
    const recovery = buildRecovery('session-a', {
      messages: [{ content: SESSION_A_MESSAGE, id: 'msg-a-1', role: 'user' }],
    });
    getRecoveryMock.mockResolvedValue({
      ...recovery,
      session: {
        ...recovery.session,
        metadata_json: JSON.stringify({
          providerId: 'test-openai',
          modelId: 'gpt-5',
          modelSelectionSource: 'manual',
          thinkingEnabled: true,
          reasoningEffort: 'xhigh',
        }),
      },
    });
    renderChatPageAt('/chat/session-a');
    await screen.findByText('思考 · 超高');

    const selectModel = async (name: RegExp) => {
      fireEvent.click(screen.getByRole('button', { name: '打开模型选择' }));
      fireEvent.click(await screen.findByRole('option', { name }));
    };
    await selectModel(/^GPT-5 Mini\b/);
    expect(screen.queryByText('思考 · 低')).not.toBeNull();
    await selectModel(/^GPT-4o\b/);
    expect(screen.queryByRole('button', { name: '打开模型能力设置' })).not.toBeNull();
    await selectModel(/^GPT-5(?: 思考)?$/);
    expect(screen.queryByText('思考 · 超高')).not.toBeNull();

    fireEvent.change(screen.getByRole('textbox'), { target: { value: '切换模型后发送' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(sendFrame).toHaveBeenCalled(), { onTimeout: (error) => error });
    expect(JSON.parse(sendFrame.mock.calls[0]![0])).toMatchObject({
      message: '切换模型后发送',
      providerId: 'test-openai',
      model: 'gpt-5',
      thinkingEnabled: true,
      reasoningEffort: 'xhigh',
    });
  });

  it.each([false, true])(
    '默认设置晚到时，首条消息使用确认的配置（网关回执：%s）',
    async (hasModelConfig) => {
      let releaseInitialDefaults: (() => void) | undefined;
      const initialDefaults = new Promise<Response>((resolve) => {
        releaseInitialDefaults = () => resolve(jsonResponse(THINKING_DEFAULTS));
      });
      const defaultFetch = createFetchStub();
      const createdMetadata = vi.fn();
      const modelConfig = {
        providerId: 'test-openai',
        modelId: 'gpt-5-mini',
        modelLabel: 'GPT-5 Mini',
        thinkingEnabled: true,
        reasoningEffort: 'low',
      };
      const sendFrame = vi.fn<(frame: string) => void>();
      vi.stubGlobal(
        'WebSocket',
        class extends InertWebSocket {
          onopen: (() => void) | null = null;
          constructor(url: string) {
            super(url);
            queueMicrotask(() => this.onopen?.());
          }
          override send(frame?: string): void {
            if (frame !== undefined) sendFrame(frame);
          }
        },
      );
      let providerReads = 0;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(readRequestUrl(input));
        if (pathname === '/settings/providers') {
          if (++providerReads === 1) return initialDefaults;
          return jsonResponse(THINKING_DEFAULTS);
        }
        if (pathname === '/sessions' && init?.method === 'POST') {
          createdMetadata(JSON.parse(String(init.body)));
          return jsonResponse({
            sessionId: 'new-thinking-session',
            ...(hasModelConfig ? { modelConfig } : {}),
          });
        }
        if (pathname === '/sessions/new-thinking-session/status') {
          return jsonResponse({ status: buildRecovery('new-thinking-session', { messages: [] }) });
        }
        if (pathname === '/settings/message-limits') {
          return jsonResponse(MESSAGE_LIMITS_SNAPSHOT);
        }
        return defaultFetch(input);
      });
      try {
        renderChatPageAt('/chat');
        fireEvent.change(screen.getByRole('textbox'), { target: { value: '首条消息' } });
        fireEvent.click(screen.getByRole('button', { name: '发送' }));
        await waitFor(() => expect(sendFrame).toHaveBeenCalled(), {
          onTimeout: (error) => error,
          timeout: 3000,
        });
        expect(createdMetadata).toHaveBeenCalledWith({
          metadata: expect.objectContaining({
            modelId: 'gpt-5',
            thinkingEnabled: true,
            reasoningEffort: 'high',
          }),
          resolveModelConfig: { useDefaultModel: true, useDefaultThinking: true },
        });
        expect(JSON.parse(sendFrame.mock.calls[0]![0])).toMatchObject({
          message: '首条消息',
          model: hasModelConfig ? modelConfig.modelId : 'gpt-5',
          providerId: 'test-openai',
          thinkingEnabled: true,
          reasoningEffort: hasModelConfig ? modelConfig.reasoningEffort : 'high',
        });
        if (hasModelConfig) {
          await act(async () => releaseInitialDefaults?.());
          await waitFor(() => expect(screen.queryByText('思考 · 低')).not.toBeNull());
        }
      } finally {
        await act(async () => releaseInitialDefaults?.());
      }
    },
  );

  it.each(['classic', 'fusion'] as const)(
    '%s 布局运行中会话切换并回放工具SSE后更新收敛',
    // 该用例要真实回放 70+ 帧工具 SSE 并等待滚动收敛：单独跑约 1.4s，但在全量并行
    // 负载下实测 classic 5.2s / fusion 4.0s（约 4 倍膨胀），会撞上 5s 默认超时并被
    // 误报成「会话切换回归」。放宽到 20s 仍能拦住真实的十倍级退化。
    // 注意：Vitest 4 起 options 必须是第二个参数，不能追加在回调之后。
    { timeout: 20_000 },
    async (layoutMode) => {
      useUIStateStore.setState({ workbenchLayoutMode: layoutMode, rightTab: 'overview' });
      const active = (sessionId: string) => ({
        clientRequestId: `request-${sessionId}`,
        sessionId,
        startedAtMs: 100,
        lastSeq: 0,
      });
      getRecoveryMock.mockImplementation(async (_token: string, sessionId: string) => {
        const result = buildRecovery(sessionId, {
          messages: [{ id: `user-${sessionId}`, role: 'user', content: `input-${sessionId}` }],
        });
        return {
          ...result,
          activeStream: active(sessionId),
          session: { ...result.session, state_status: 'running' },
        };
      });
      const defaultFetch = createFetchStub();
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = readRequestUrl(input);
          const match = url.match(/\/sessions\/([^/]+)\/stream\/active/);
          if (match) return jsonResponse({ active: active(match[1]!) });
          const status = url.match(/\/sessions\/([^/?]+)\/status/);
          if (status)
            return jsonResponse({
              status: {
                activeStream: active(status[1]!),
                children: [],
                tasks: [],
                pendingPermissions: [],
                pendingQuestions: [],
                todoLanes: { main: [], temp: [] },
                state_status: 'running',
                sessionStateStatus: 'running',
              },
            });
          return defaultFetch(input);
        }),
      );
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const router = renderChatPageAt('/chat/session-a', true);
      await waitFor(() =>
        expect(
          InertEventSource.instances.some((source) =>
            source.url.includes('/session-a/stream/attach'),
          ),
        ).toBe(true),
      );
      const first = InertEventSource.instances.find((source) =>
        source.url.includes('/session-a/stream/attach'),
      )!;
      await act(async () => {
        first.onopen?.();
      });
      await switchToSession(router, '/chat/session-b');
      await waitFor(() =>
        expect(
          InertEventSource.instances.some((source) =>
            source.url.includes('/session-b/stream/attach'),
          ),
        ).toBe(true),
      );
      const second = InertEventSource.instances.find((source) =>
        source.url.includes('/session-b/stream/attach'),
      )!;
      await act(async () => {
        second.onopen?.();
        first.onmessage?.({
          data: JSON.stringify({ type: 'done', stopReason: 'end_turn' }),
        } as MessageEvent);
        first.onerror?.();
        for (let seq = 1; seq <= 6; seq += 1) {
          second.onmessage?.({
            data: JSON.stringify({
              aggregateType: 'run',
              seq,
              payload: {
                cursor: { seq },
                event: { type: 'text_delta', delta: `live-${seq}`, eventId: `B-${seq}` },
              },
            }),
          } as MessageEvent);
        }
      });
      const emitTool = (seq: number) =>
        second.onmessage?.({
          data: JSON.stringify({
            aggregateType: 'run',
            seq,
            payload: {
              cursor: { seq },
              event: {
                type: 'tool_call_delta',
                toolCallId: 'live-tool',
                toolName: 'read',
                inputTextDelta: ' ',
                eventId: `tool-${seq}`,
              },
            },
          }),
        } as MessageEvent);
      const readTab = vi.fn();
      const unsubscribe = useUIStateStore.subscribe(readTab);
      try {
        for (let seq = 7; seq <= 70; seq += 1) {
          act(() => {
            emitTool(seq);
          });
        }
        expect(useUIStateStore.getState().rightTab).toBe('tools');
        expect(readTab).toHaveBeenCalledOnce();
        act(() => {
          useUIStateStore.getState().setRightTab('overview');
        });
        await act(async () => {
          emitTool(71);
        });
        expect(useUIStateStore.getState().rightTab).toBe('overview');
      } finally {
        unsubscribe();
      }
      await settleScroll();
      expect(first.closed).toBe(true);
      expect(
        InertEventSource.instances.filter((source) =>
          source.url.includes('/session-b/stream/attach'),
        ),
      ).toHaveLength(1);
      expect(errors.mock.calls.flat().map(String).join('\n')).not.toContain('Maximum update depth');
    },
  );

  it('切到会话 B 后渲染 B 的消息，且不残留 A 的消息', async () => {
    const router = renderChatPageAt('/chat/session-a');

    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_A_MESSAGE);
      },
      { timeout: 5000 },
    );

    await switchToSession(router, '/chat/session-b');

    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_B_MESSAGE);
      },
      { timeout: 5000 },
    );

    const afterSwitch = readRenderedMessageGroupTexts();
    expect(afterSwitch.join('\n')).not.toContain(SESSION_A_MESSAGE);
    expect(afterSwitch).toHaveLength(1);
  });

  it('切到会话 B 后清掉 A 的「已卸载轮次」，不再显示 A 的分页按钮', async () => {
    const router = renderChatPageAt('/chat/session-a');

    await waitFor(
      () => {
        expect(screen.queryByTestId('chat-load-earlier')).not.toBeNull();
      },
      { timeout: 5000 },
    );

    expect(screen.getByTestId('chat-load-earlier').textContent).toContain('8');

    await switchToSession(router, '/chat/session-b');

    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_B_MESSAGE);
      },
      { timeout: 5000 },
    );

    expect(screen.queryByTestId('chat-load-earlier')).toBeNull();
  });

  it('从会话 B 切回会话 A 时同样只显示 A 的内容', async () => {
    const router = renderChatPageAt('/chat/session-b');

    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_B_MESSAGE);
      },
      { timeout: 5000 },
    );

    await switchToSession(router, '/chat/session-a');

    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_A_MESSAGE);
      },
      { timeout: 5000 },
    );

    expect(readRenderedMessageGroupTexts().join('\n')).not.toContain(SESSION_B_MESSAGE);
  });

  it('切到会话 B 后渲染 B 的子代理完成通知，且不残留 A 的通知', async () => {
    const router = renderChatPageAt('/chat/session-a');

    await waitFor(
      () => {
        expect(readRenderedNoticeTexts().join('\n')).toContain(NOTICE_A_DESCRIPTION);
      },
      { timeout: 5000 },
    );

    await switchToSession(router, '/chat/session-b');

    await waitFor(
      () => {
        expect(readRenderedNoticeTexts().join('\n')).toContain(NOTICE_B_DESCRIPTION);
      },
      { timeout: 5000 },
    );

    const noticesAfterSwitch = readRenderedNoticeTexts().join('\n');
    expect(noticesAfterSwitch).not.toContain(NOTICE_A_DESCRIPTION);
  });

  it('切到会话 B 后收起预览视图，且保留会话 A 自己的预览地址（不串给 B）', async () => {
    const router = renderChatPageAt('/chat/session-a');

    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_A_MESSAGE);
      },
      { timeout: 5000 },
    );

    // 模拟「A 会话里打开过预览」：视图状态停在 browser，一级 tab 停在预览。
    // tab 走 action 写入（与真实点击同路径），保证会话桶与镜像同步。
    useUIStateStore.setState({
      browserActive: true,
      editorMode: true,
      editorPaneTabByWorkspace: { '/home/await/project/OpenAWork': 'browser' },
      browserPreviewUrlBySession: {
        '__session__:session-a': 'http://localhost:5173',
      },
    });
    useUIStateStore.getState().setSidePanelActiveTab('preview');

    await switchToSession(router, '/chat/session-b');

    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_B_MESSAGE);
      },
      { timeout: 5000 },
    );

    const state = useUIStateStore.getState();
    // 预览视图必须被收起：否则旧会话的页面会永久停在 keep-alive 的预览宿主里。
    expect(state.editorMode).toBe(false);
    expect(state.editorPaneTabByWorkspace['/home/await/project/OpenAWork']).toBe('code');
    expect(state.sidePanelActiveTab).toBe('review');
    expect(state.browserActive).toBe(false);
    // 地址桶按会话记忆：A 的地址保留在 A 自己名下，不为 B 生成同工作区共享记录。
    expect(state.browserPreviewUrlBySession['__session__:session-a']).toBe('http://localhost:5173');
    expect(state.browserPreviewUrlBySession['__session__:session-b']).toBeUndefined();
  });

  it('会话面板一级 tab 按会话记忆：A 停在代码 → 切 B 回落审查 → 切回 A 仍是代码', async () => {
    const router = renderChatPageAt('/chat/session-a');

    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_A_MESSAGE);
      },
      { timeout: 5000 },
    );

    // 等同用户在停靠面板点「代码」：action 同时写当前会话桶。
    act(() => {
      useUIStateStore.getState().setSidePanelActiveTab('code');
    });

    await switchToSession(router, '/chat/session-b');
    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_B_MESSAGE);
      },
      { timeout: 5000 },
    );
    expect(useUIStateStore.getState().sidePanelActiveTab).toBe('review');

    await switchToSession(router, '/chat/session-a');
    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_A_MESSAGE);
      },
      { timeout: 5000 },
    );
    expect(useUIStateStore.getState().sidePanelActiveTab).toBe('code');
  });

  it('切会话只更新选中态，不把子会话写进新会话的「上次查看」记忆', async () => {
    // A 已经记住自己看过的子会话；切到 B 时若在 effect 里监听 selectedChildSessionId
    // 落库，就会把 A 的子会话 id 写成 B 的记忆（B 之后打开会指向不存在的子会话）。
    useUIStateStore.setState({
      activeChildSessionIdBySession: { 'session-a': 'child-of-a' },
    });

    const router = renderChatPageAt('/chat/session-a');
    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_A_MESSAGE);
      },
      { timeout: 5000 },
    );

    await switchToSession(router, '/chat/session-b');
    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_B_MESSAGE);
      },
      { timeout: 5000 },
    );

    const buckets = useUIStateStore.getState().activeChildSessionIdBySession;
    // A 的记忆保持原样，B 不得凭空多出一条（自动选择不回填记忆）。
    expect(buckets['session-a']).toBe('child-of-a');
    expect(buckets['session-b']).toBeUndefined();
  });

  it('首屏挂载不回收预览视图（刷新后仍停在上次预览）', async () => {
    // 刷新场景：lastChatPath 与当前路由一致（持久化恢复），因此不会触发会话换镜。
    useUIStateStore.setState({
      editorMode: true,
      editorPaneTabByWorkspace: { '/home/await/project/OpenAWork': 'browser' },
      browserPreviewUrlBySession: {
        '__session__:session-a': 'http://localhost:5173',
      },
      lastChatPath: '/chat/session-a',
      sidePanelActiveTab: 'preview',
    });

    renderChatPageAt('/chat/session-a');

    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_A_MESSAGE);
      },
      { timeout: 5000 },
    );

    const state = useUIStateStore.getState();
    expect(state.editorMode).toBe(true);
    expect(state.editorPaneTabByWorkspace['/home/await/project/OpenAWork']).toBe('browser');
    expect(state.sidePanelActiveTab).toBe('preview');
  });

  it('切回「上次停在最新处」的会话时贴底，而不是按旧布局的绝对位置恢复', async () => {
    const router = renderChatPageAt('/chat/session-a');

    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_A_MESSAGE);
      },
      { timeout: 5000 },
    );

    // 长列表 + 用户停在最新处：总高 2000 − 视口 600 − 位置 1320 = 距底 80px
    // （末条消息贴视口底，只剩底部 spacer）。
    const scroll = await installScrollRegion({
      clientHeight: 600,
      scrollHeight: 2000,
      scrollTop: 1320,
    });

    await switchToSession(router, '/chat/session-b');
    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_B_MESSAGE);
      },
      { timeout: 5000 },
    );

    // 切回 A：缓存命中，且离开时距底 80px ⇒ 必须判定为「停在最新处」。
    scroll.setScrollTop(1320);
    await switchToSession(router, '/chat/session-a');
    await settleScroll();

    // 贴底落点 = 2000 − 600 = 1400。旧实现按缓存的绝对位置恢复到 1320，并且
    // 因为该落点不在真正底部而挂起跟随，此后内容增长也不会再自动贴底——
    // 这正是「切换会话后停在第一条消息处」的成因，本断言是其回归护栏。
    expect(scroll.readScrollToCalls().at(-1)).toBe(1400);
    expect(scroll.readScrollTop()).toBe(1400);
  });

  it('切回「上次停在历史中部」的会话时保留阅读位置，不强行贴底', async () => {
    const router = renderChatPageAt('/chat/session-a');

    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_A_MESSAGE);
      },
      { timeout: 5000 },
    );

    // 总高 2000 − 视口 600 − 位置 400 = 距底 1000px：用户明确翻到了历史里。
    const scroll = await installScrollRegion({
      clientHeight: 600,
      scrollHeight: 2000,
      scrollTop: 400,
    });

    await switchToSession(router, '/chat/session-b');
    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_B_MESSAGE);
      },
      { timeout: 5000 },
    );

    scroll.setScrollTop(400);
    await switchToSession(router, '/chat/session-a');
    await settleScroll();

    // 反向护栏：贴底修复不得把「刻意停在历史里阅读」的用户也一并弹到底部。
    // 该落点不在真正底部 ⇒ 跟随被挂起，后续内容增长也不得把视口拉走。
    expect(scroll.readScrollTop()).toBe(400);
  });

  it('刷新后（重新挂载）仍能看到上一轮的错误提示条', async () => {
    // 种一条「最近 5 分钟内」的轮次失败错误（非瞬时传输错误）。
    window.sessionStorage.setItem(
      'chat_stream_error_session-a',
      JSON.stringify({ error: '上游模型服务暂时不可用，请稍后重试。', timestamp: Date.now() }),
    );

    renderChatPageAt('/chat/session-a');

    await waitFor(
      () => {
        expect(screen.queryByTestId('chat-stream-error-bar')).not.toBeNull();
      },
      { timeout: 5000 },
    );
    expect(screen.getByTestId('chat-stream-error-bar').textContent).toContain(
      '上游模型服务暂时不可用，请稍后重试。',
    );
  });

  it('会话仍被判为 running 时，attach 流程不得清掉已持久化的轮次失败提示', async () => {
    window.sessionStorage.setItem(
      'chat_stream_error_session-a',
      JSON.stringify({ error: '上游模型服务暂时不可用，请稍后重试。', timestamp: Date.now() }),
    );
    // 刚出错那一刻网关侧可能仍报 running + 有 activeStream：刷新/切回会走 attach 分支。
    getRecoveryMock.mockImplementation(async (_token: string, sessionId: string) => {
      const result = buildRecovery(sessionId, {
        messages: [{ content: SESSION_A_MESSAGE, id: 'msg-a-1', role: 'user' }],
      });
      return {
        ...result,
        activeStream: { clientRequestId: 'req-1', lastSeq: 0, sessionId, startedAtMs: 100 },
        session: { ...result.session, state_status: 'running' },
      };
    });

    renderChatPageAt('/chat/session-a');

    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_A_MESSAGE);
      },
      { timeout: 5000 },
    );
    // attach 流程（proceed → no_active_stream / attached）跑过之后再看错误条。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });

    expect(screen.queryByTestId('chat-stream-error-bar')).not.toBeNull();
  });

  it('切到别的会话再切回来，错误提示条仍在（会话级持久化）', async () => {
    window.sessionStorage.setItem(
      'chat_stream_error_session-a',
      JSON.stringify({ error: '上游模型服务暂时不可用，请稍后重试。', timestamp: Date.now() }),
    );
    const router = renderChatPageAt('/chat/session-a');

    await waitFor(
      () => {
        expect(screen.queryByTestId('chat-stream-error-bar')).not.toBeNull();
      },
      { timeout: 5000 },
    );

    await switchToSession(router, '/chat/session-b');
    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_B_MESSAGE);
      },
      { timeout: 5000 },
    );
    // B 会话没有错误：不该把 A 的错误条串过去。
    expect(screen.queryByTestId('chat-stream-error-bar')).toBeNull();

    await switchToSession(router, '/chat/session-a');
    await waitFor(
      () => {
        expect(screen.queryByTestId('chat-stream-error-bar')).not.toBeNull();
      },
      { timeout: 5000 },
    );
  });
});

describe('ChatPage — 页面重新激活与会话结束后的快照刷新', () => {
  it('离开 ChatPage 再切回（keep-alive）时重新拉取当前会话快照', async () => {
    let recovery = buildRecovery('session-a', {
      messages: [{ content: SESSION_A_MESSAGE, id: 'msg-a-1', role: 'user' }],
    });
    getRecoveryMock.mockImplementation(async (_token: string, sessionId: string) => {
      if (sessionId === 'session-a') return recovery;
      return buildRecovery(sessionId, { messages: [] });
    });
    const router = createMemoryRouter(
      [
        {
          element: <Layout />,
          children: [
            { path: '/chat/:sessionId?', element: <ChatPage /> },
            { path: '/other', element: <div>other-page</div> },
          ],
        },
      ],
      { initialEntries: ['/chat/session-a'] },
    );
    render(<RouterProvider router={router} />);

    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_A_MESSAGE);
      },
      { timeout: 5000 },
    );

    await switchToSession(router, '/other');
    await waitFor(() => {
      expect(screen.queryByText('other-page')).not.toBeNull();
    });

    recovery = buildRecovery('session-a', {
      messages: [
        { content: SESSION_A_MESSAGE, id: 'msg-a-1', role: 'user' },
        { content: '切回后最新内容-9f2a', id: 'msg-a-2', role: 'assistant' },
      ],
    });

    await switchToSession(router, '/chat/session-a');
    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain('切回后最新内容-9f2a');
      },
      { timeout: 5000 },
    );
  });

  it('attach 流收到事件后会话结束，最新快照仍会合入消息列表', async () => {
    const active = (sessionId: string) => ({
      clientRequestId: `request-${sessionId}`,
      sessionId,
      startedAtMs: 100,
      lastSeq: 1,
    });
    let running = true;
    getRecoveryMock.mockImplementation(async (_token: string, sessionId: string) => {
      if (sessionId !== 'session-a') {
        return buildRecovery(sessionId, { messages: [] });
      }
      const result = buildRecovery(sessionId, {
        messages: [{ content: SESSION_A_MESSAGE, id: 'msg-a-1', role: 'user' }],
      });
      if (running) {
        return {
          ...result,
          activeStream: active(sessionId),
          session: { ...result.session, state_status: 'running' },
        };
      }
      return {
        ...result,
        activeStream: null,
        session: {
          ...result.session,
          state_status: 'idle',
          messages: [
            ...result.session.messages,
            {
              content: '结束后最新内容-9f2a',
              createdAtMs: 1_700_000_500_000,
              id: 'msg-a-final',
              role: 'assistant',
            },
          ],
        },
      };
    });
    const defaultFetch = createFetchStub();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = readRequestUrl(input);
        const match = url.match(/\/sessions\/([^/]+)\/stream\/active/);
        if (match) {
          return jsonResponse({ active: running ? active(match[1]!) : null });
        }
        return defaultFetch(input);
      }),
    );

    renderChatPageAt('/chat/session-a');

    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain(SESSION_A_MESSAGE);
      },
      { timeout: 5000 },
    );
    await waitFor(
      () => {
        expect(
          InertEventSource.instances.some((source) =>
            source.url.includes('/session-a/stream/attach'),
          ),
        ).toBe(true);
      },
      { timeout: 5000 },
    );
    const source = InertEventSource.instances.find((item) =>
      item.url.includes('/session-a/stream/attach'),
    )!;

    await act(async () => {
      source.onopen?.();
      source.onmessage?.({
        data: JSON.stringify({
          aggregateType: 'run',
          seq: 1,
          payload: {
            cursor: { seq: 1 },
            event: { type: 'text_delta', delta: 'partial', eventId: 'A-1' },
          },
        }),
      } as MessageEvent);
    });
    await act(async () => {
      running = false;
      source.onerror?.();
    });

    await waitFor(
      () => {
        expect(readRenderedMessageGroupTexts().join('\n')).toContain('结束后最新内容-9f2a');
      },
      { timeout: 5000 },
    );
  });
});
