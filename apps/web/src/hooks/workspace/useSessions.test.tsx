/**
 * useSessions.newSession —— 草稿会话语义回归测试
 *
 * 需求：点击「新建会话」不立即落库空会话，真正的会话在用户发出首条消息时
 * 由 ChatPage 惰性创建，因此连续点击不会堆积空对话。
 */
/**
 * useSessions —— 会话列表加载韧性回归测试
 *
 * 需求：桌面端每次页面加载都会由原生侧执行 start_gateway（可能短暂打断网关），
 * 因此本页首帧发出的 /sessions 可能收到一次「传输层失败」。这种瞬时抖动必须被
 * 重试自愈，而不是把侧边栏永久按在「会话列表加载失败」的错误态上。
 */
import type { ReactNode } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpError, SESSIONS_LIST_PAGE_LIMIT } from '@openAwork/web-client';
import { useSessions } from './useSessions.js';
import { useAuthStore } from '../../stores/auth/auth.js';
import { useUIStateStore } from '../../stores/ui/uiState.js';
import {
  publishSessionCreated,
  publishSessionRunState,
  refreshSessionListsNow,
  requestSessionListRefresh,
  subscribeSessionListRefresh,
} from '../../utils/session/session-list-events.js';

const sessionsClientMocks = vi.hoisted(() => ({
  create: vi.fn(async () => ({ id: 'created-session' })),
  // 显式标注返回值类型，否则 vi.fn(async () => []) 会被推断成 never[]，
  // 后续 mockResolvedValueOnce([...]) 无法传入真实会话对象。
  list: vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []),
  // 分页入口：默认委托给 `list`，既有用例仍可用 `list.mockResolvedValueOnce` 控制返回；
  // 需要验证「加载更多」的用例再单独 mockResolvedValueOnce 覆盖。
  listPage: vi.fn(async (token: string, options?: unknown) => ({
    sessions: (await sessionsClientMocks.list(token, options)) as unknown[],
    nextCursor: null as string | null,
  })),
  // 删除返回 `deletedSessionIds`（含级联删除出的关联会话），走真实响应形状。
  delete: vi.fn(async (_token: string, sessionId: string): Promise<unknown> => ({
    deletedSessionIds: [sessionId],
  })),
  // `GET /sessions/:id`：置顶会话补齐与父会话补齐共用。默认返回同 id 的空壳，
  // 需要精确断言的用例再单独 mockResolvedValueOnce。
  get: vi.fn(async (_token: string, sessionId: string): Promise<unknown> => ({
    id: sessionId,
    title: sessionId,
    updated_at: '2026-01-01T00:00:00.000Z',
  })),
  rename: vi.fn(async (_token: string, _sessionId: string, _title: string): Promise<unknown> => ({
    ok: true,
  })),
}));

vi.mock('@openAwork/web-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/web-client')>();
  return {
    ...actual,
    createSessionsClient: () => ({
      create: sessionsClientMocks.create,
      list: sessionsClientMocks.list,
      listPage: sessionsClientMocks.listPage,
      delete: sessionsClientMocks.delete,
      get: sessionsClientMocks.get,
      rename: sessionsClientMocks.rename,
    }),
  };
});

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-probe">{location.pathname}</div>;
}

/**
 * 把 `useNavigate()` 捕获到模块级变量，供路由切换用例触发真实导航。
 * 不用它就无法验证「navigate 引用随路由变化」这一行为本身。
 */
let capturedNavigate: ((path: string) => void) | null = null;

function NavigateCapture() {
  capturedNavigate = useNavigate();
  return null;
}

function createWrapper(initialPath = '/chat/session-1') {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <MemoryRouter initialEntries={[initialPath]}>
        {children}
        <LocationProbe />
        <NavigateCapture />
      </MemoryRouter>
    );
  };
}

function renderUseSessions(initialPath?: string) {
  return renderHook(() => useSessions(), { wrapper: createWrapper(initialPath) });
}

beforeEach(() => {
  capturedNavigate = null;
  sessionsClientMocks.create.mockClear();
  sessionsClientMocks.list.mockClear();
  // 逐用例重装默认实现：置顶补齐用例会临时覆盖 `get` / `listPage` 的返回值，
  // 而 `mockClear` 只清调用记录、不清实现队列（残留的 Once 实现会串到下一个用例）。
  sessionsClientMocks.listPage.mockReset();
  sessionsClientMocks.listPage.mockImplementation(async (token: string, options?: unknown) => ({
    sessions: (await sessionsClientMocks.list(token, options)) as unknown[],
    nextCursor: null as string | null,
  }));
  sessionsClientMocks.delete.mockClear();
  sessionsClientMocks.get.mockReset();
  sessionsClientMocks.get.mockImplementation(async (_token: string, sessionId: string) => ({
    id: sessionId,
    title: sessionId,
    updated_at: '2026-01-01T00:00:00.000Z',
  }));
  useAuthStore.setState({ accessToken: 'test-token', gatewayUrl: 'http://localhost:3000' });
  useUIStateStore.setState({
    activeSessionWorkspace: null,
    activeTabId: null,
    chatView: 'session',
    collapsedSubagentParentIds: [],
    collapsedSubagentRunListBySession: {},
    activeChildSessionIdBySession: {},
    // 置顶是纯客户端状态：不重置会让上一个用例的置顶把补齐请求带进下一个用例。
    pinnedSessions: [],
    savedWorkspaces: [],
    selectedWorkspacePath: null,
    // 草稿的 SSH 连接是独立字段，跨用例不重置会残留上一轮的远端绑定。
    selectedSshConnectionId: null,
    sessionListPathFilterEnabled: false,
    sessionListPathFilterFeatureEnabled: false,
    tabs: [],
  });
});

afterEach(() => {
  cleanup();
});

describe('useSessions.newSession — 草稿会话', () => {
  it('不创建服务端会话，只切到 /chat 草稿态', async () => {
    const { result } = renderUseSessions();

    await act(async () => {
      await result.current.newSession();
    });

    expect(sessionsClientMocks.create).not.toHaveBeenCalled();
    expect(useUIStateStore.getState().chatView).toBe('home');
    expect(window.document.querySelector('[data-testid="location-probe"]')?.textContent).toBe(
      '/chat',
    );
    expect(useUIStateStore.getState().tabs).toHaveLength(1);
    expect(useUIStateStore.getState().tabs[0]?.type).toBe('draft');
  });

  it('连续点击复用同一个草稿标签，不会无限堆积空对话', async () => {
    const { result } = renderUseSessions();

    await act(async () => {
      await result.current.newSession();
      await result.current.newSession();
      await result.current.newSession();
    });

    expect(sessionsClientMocks.create).not.toHaveBeenCalled();
    expect(useUIStateStore.getState().tabs).toHaveLength(1);
  });

  it('带工作区新建时把草稿绑定到该工作区', async () => {
    const { result } = renderUseSessions();

    await act(async () => {
      await result.current.newSession('/ws/a');
    });

    const state = useUIStateStore.getState();
    expect(sessionsClientMocks.create).not.toHaveBeenCalled();
    expect(state.selectedWorkspacePath).toBe('/ws/a');
    expect(state.savedWorkspaces).toContainEqual({
      workspacePath: '/ws/a',
      sshConnectionId: null,
    });
    expect(state.tabs[0]?.workspacePath).toBe('/ws/a');
  });

  it('无显式工作区时继承当前会话的工作区', async () => {
    sessionsClientMocks.list.mockResolvedValueOnce([
      {
        id: 'session-1',
        metadata_json: JSON.stringify({ workingDirectory: '/ws/current' }),
        title: '会话一',
        updated_at: '2026-01-02T00:00:00.000Z',
      },
    ]);
    const { result } = renderUseSessions('/chat/session-1');
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    await act(async () => {
      await result.current.newSession();
    });

    const state = useUIStateStore.getState();
    expect(state.selectedWorkspacePath).toBe('/ws/current');
    expect(state.savedWorkspaces).toContainEqual({
      workspacePath: '/ws/current',
      sshConnectionId: null,
    });
    expect(state.tabs[0]?.workspacePath).toBe('/ws/current');
  });

  /**
   * 回归锁定：草稿工作区的两个字段是分别落地的 —— `workingDirectory` 来自
   * `selectedWorkspacePath`，`sshConnectionId` 来自 `selectedSshConnectionId`。
   * 新建会话时漏掉连接，草稿就停在「远端路径 + 本地身份」，首条消息创建出来的
   * 会话没有 SSH 绑定，UI 上表现为远端工作区退化成裸本地路径。
   */
  it('远端工作区分组「+」新建时把 SSH 连接与路径成对写入草稿', async () => {
    const { result } = renderUseSessions();

    await act(async () => {
      await result.current.newSession('/remote/repo', 'ssh-a');
    });

    const state = useUIStateStore.getState();
    expect(state.selectedWorkspacePath).toBe('/remote/repo');
    expect(state.selectedSshConnectionId).toBe('ssh-a');
    expect(state.savedWorkspaces).toContainEqual({
      workspacePath: '/remote/repo',
      sshConnectionId: 'ssh-a',
    });
  });

  it('本地工作区显式传 null 时清掉上一轮残留的远端绑定', async () => {
    useUIStateStore.setState({ selectedSshConnectionId: 'ssh-stale' });
    const { result } = renderUseSessions();

    await act(async () => {
      await result.current.newSession('/local/repo', null);
    });

    const state = useUIStateStore.getState();
    expect(state.selectedWorkspacePath).toBe('/local/repo');
    expect(state.selectedSshConnectionId).toBeNull();
    expect(state.savedWorkspaces).toContainEqual({
      workspacePath: '/local/repo',
      sshConnectionId: null,
    });
  });

  it('无参新建时回落全局选中工作区，连同其 SSH 连接', async () => {
    useUIStateStore.setState({
      selectedWorkspacePath: '/remote/repo',
      selectedSshConnectionId: 'ssh-a',
    });
    const { result } = renderUseSessions('/chat');

    await act(async () => {
      await result.current.newSession();
    });

    const state = useUIStateStore.getState();
    expect(state.selectedWorkspacePath).toBe('/remote/repo');
    expect(state.selectedSshConnectionId).toBe('ssh-a');
  });

  it('从远端会话继承时新草稿仍是远端', async () => {
    sessionsClientMocks.list.mockResolvedValueOnce([
      {
        id: 'session-remote',
        metadata_json: JSON.stringify({
          workingDirectory: '/remote/repo',
          sshConnectionId: 'ssh-a',
        }),
        title: '远端会话',
        updated_at: '2026-01-02T00:00:00.000Z',
      },
    ]);
    const { result } = renderUseSessions('/chat/session-remote');
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    await act(async () => {
      await result.current.newSession();
    });

    const state = useUIStateStore.getState();
    expect(state.selectedWorkspacePath).toBe('/remote/repo');
    expect(state.selectedSshConnectionId).toBe('ssh-a');
  });

  it('实时解析缓存优先于会话列表 metadata', async () => {
    sessionsClientMocks.list.mockResolvedValueOnce([
      {
        id: 'session-1',
        metadata_json: JSON.stringify({ workingDirectory: '/ws/list' }),
        title: '会话一',
        updated_at: '2026-01-02T00:00:00.000Z',
      },
    ]);
    useUIStateStore.setState({
      activeSessionWorkspace: {
        sessionId: 'session-1',
        path: '/ws/live',
        sshConnectionId: null,
        version: 1,
      },
    });
    const { result } = renderUseSessions('/chat/session-1');
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    await act(async () => {
      await result.current.newSession();
    });

    expect(useUIStateStore.getState().selectedWorkspacePath).toBe('/ws/live');
  });

  it('当前会话未绑定工作区时新建会话同样不绑定，不沿用陈旧选中值', async () => {
    useUIStateStore.setState({ selectedWorkspacePath: '/ws/stale' });
    sessionsClientMocks.list.mockResolvedValueOnce([
      {
        id: 'session-1',
        title: '会话一',
        updated_at: '2026-01-02T00:00:00.000Z',
      },
    ]);
    const { result } = renderUseSessions('/chat/session-1');
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    await act(async () => {
      await result.current.newSession();
    });

    const state = useUIStateStore.getState();
    expect(state.selectedWorkspacePath).toBeNull();
    expect(state.tabs[0]?.workspacePath).toBeUndefined();
  });

  it('显式 null 的入口（未绑定分组）不继承当前会话工作区', async () => {
    sessionsClientMocks.list.mockResolvedValueOnce([
      {
        id: 'session-1',
        metadata_json: JSON.stringify({ workingDirectory: '/ws/current' }),
        title: '会话一',
        updated_at: '2026-01-02T00:00:00.000Z',
      },
    ]);
    const { result } = renderUseSessions('/chat/session-1');
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    await act(async () => {
      await result.current.newSession(null);
    });

    expect(useUIStateStore.getState().selectedWorkspacePath).toBeNull();
  });

  it('上下文会话不在列表时回落全局选中值', async () => {
    useUIStateStore.setState({ selectedWorkspacePath: '/ws/fallback' });
    const { result } = renderUseSessions('/chat/session-1');

    await act(async () => {
      await result.current.newSession();
    });

    expect(useUIStateStore.getState().selectedWorkspacePath).toBe('/ws/fallback');
  });

  it('非 /chat 路由（如会话页）用当前激活会话标签作为上下文', async () => {
    const tabId = useUIStateStore.getState().addSessionTab('session-tab', '标签会话');
    useUIStateStore.setState({
      activeSessionWorkspace: {
        sessionId: 'session-tab',
        path: '/ws/tab',
        sshConnectionId: null,
        version: 1,
      },
      activeTabId: tabId,
    });
    const { result } = renderUseSessions('/sessions');

    await act(async () => {
      await result.current.newSession();
    });

    const state = useUIStateStore.getState();
    expect(state.selectedWorkspacePath).toBe('/ws/tab');
    expect(state.tabs.some((tab) => tab.type === 'draft')).toBe(true);
  });

  it('继承 SSH 远端会话时远端路径与连接 id 成对带走', async () => {
    sessionsClientMocks.list.mockResolvedValueOnce([
      {
        id: 'session-1',
        metadata_json: JSON.stringify({
          sshConnectionId: 'ssh-1',
          workingDirectory: '/remote/repo',
        }),
        title: '远端会话',
        updated_at: '2026-01-02T00:00:00.000Z',
      },
    ]);
    const { result } = renderUseSessions('/chat/session-1');
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    await act(async () => {
      await result.current.newSession();
    });

    const state = useUIStateStore.getState();
    expect(state.selectedWorkspacePath).toBe('/remote/repo');
    expect(state.selectedSshConnectionId).toBe('ssh-1');
  });
});

describe('useSessions — 会话列表瞬时失败自愈', () => {
  it('首次传输层失败后按退避自动重试，成功后不进入错误态', async () => {
    sessionsClientMocks.list
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce([
        { id: 'session-1', title: '会话一', updated_at: '2026-01-02T00:00:00.000Z' },
      ]);

    const { result } = renderUseSessions();

    // 首次请求立即失败 → 进入 400ms 退避 → 第二次成功。
    await waitFor(() => expect(result.current.sessions).toHaveLength(1), { timeout: 3000 });

    expect(sessionsClientMocks.list).toHaveBeenCalledTimes(2);
    expect(result.current.sessionsError).toBeNull();
    expect(result.current.sessions[0]?.id).toBe('session-1');
  });

  it('服务端确定性失败（HttpError）不重试，直接进入错误态', async () => {
    sessionsClientMocks.list.mockRejectedValueOnce(new HttpError('服务端错误', 500));

    const { result } = renderUseSessions();

    await waitFor(() => expect(result.current.sessionsError).toBe('会话列表加载失败'));

    expect(sessionsClientMocks.list).toHaveBeenCalledTimes(1);
  });

  it('慢失败（墙钟超时类）不重试，避免骨架屏被拖长', async () => {
    vi.useFakeTimers();
    try {
      sessionsClientMocks.list.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            window.setTimeout(() => reject(new Error('网络异常，读取会话列表失败。')), 6_000);
          }),
      );

      const { result } = renderUseSessions();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_001);
      });

      expect(sessionsClientMocks.list).toHaveBeenCalledTimes(1);
      expect(result.current.sessionsError).toBe('会话列表加载失败');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('useSessions — 后台静默刷新失败不打断列表', () => {
  it('静默刷新失败时不写 sessionsError，列表保持不变', async () => {
    sessionsClientMocks.list.mockResolvedValueOnce([
      { id: 'session-1', title: '会话一', updated_at: '2026-01-02T00:00:00.000Z' },
    ]);

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    sessionsClientMocks.list.mockRejectedValue(new HttpError('服务端错误', 500));

    await act(async () => {
      await refreshSessionListsNow();
    });

    // 静默刷新确实打到了接口，只是失败被吞掉，不污染已有列表与错误态。
    expect(sessionsClientMocks.list).toHaveBeenCalledTimes(2);
    expect(result.current.sessionsError).toBeNull();
    expect(result.current.sessions).toHaveLength(1);
  });
});

describe('useSessions — 删除会话时注销子视图现场', () => {
  it('删除成功（含级联删除的关联会话）后清掉对应折叠态与「当前子会话」记忆', async () => {
    sessionsClientMocks.list.mockResolvedValueOnce([]);
    sessionsClientMocks.delete.mockResolvedValueOnce({
      deletedSessionIds: ['parent-a', 'child-cascade'],
    });
    useUIStateStore.setState({
      collapsedSubagentRunListBySession: { 'parent-a': true, 'parent-b': true },
      activeChildSessionIdBySession: { 'parent-a': 'child-1', 'parent-b': 'child-cascade' },
    });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current).not.toBeNull());

    await act(async () => {
      await result.current.quickDeleteSession('parent-a');
    });

    const state = useUIStateStore.getState();
    // parent-a 作为父会话被删 → 折叠桶与子会话桶都清掉。
    expect(state.collapsedSubagentRunListBySession).toEqual({ 'parent-b': true });
    // child-cascade 作为**值**被删 → parent-b 那条记忆也一并失效。
    expect(state.activeChildSessionIdBySession).toEqual({});
  });

  it('会话页删除路径（SessionsPage）同样注销', async () => {
    // 该路径在 SessionsPage 内直接调用 store，这里只验证 store 方法本身幂等可重入。
    useUIStateStore.setState({
      collapsedSubagentRunListBySession: { gone: true },
      activeChildSessionIdBySession: { gone: 'child-x' },
    });

    useUIStateStore.getState().forgetSessionSubviews(['gone']);
    useUIStateStore.getState().forgetSessionSubviews(['gone']);

    expect(useUIStateStore.getState().collapsedSubagentRunListBySession).toEqual({});
    expect(useUIStateStore.getState().activeChildSessionIdBySession).toEqual({});
  });
});

describe('useSessions — 剪除失效的子代理折叠 ID', () => {
  function sessionRow(id: string, parentSessionId?: string) {
    return {
      id,
      title: id,
      updated_at: '2026-01-02T00:00:00.000Z',
      metadata_json: parentSessionId ? JSON.stringify({ parentSessionId }) : undefined,
    };
  }

  it('列表完整时剪除已删除 / 不再有子代理的 ID', async () => {
    useUIStateStore.setState({ collapsedSubagentParentIds: ['parent-live', 'parent-gone'] });
    sessionsClientMocks.list.mockResolvedValueOnce([
      sessionRow('parent-live'),
      sessionRow('child-1', 'parent-live'),
    ]);

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(2));

    expect(useUIStateStore.getState().collapsedSubagentParentIds).toEqual(['parent-live']);
  });

  it('父会话仍在但已无子代理时同样剪除', async () => {
    useUIStateStore.setState({ collapsedSubagentParentIds: ['parent-childless'] });
    sessionsClientMocks.list.mockResolvedValueOnce([sessionRow('parent-childless')]);

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    expect(useUIStateStore.getState().collapsedSubagentParentIds).toEqual([]);
  });

  it('路径过滤下列表可能残缺，不剪除任何 ID', async () => {
    useUIStateStore.setState({
      collapsedSubagentParentIds: ['parent-elsewhere'],
      sessionListPathFilterEnabled: true,
      sessionListPathFilterFeatureEnabled: true,
      selectedWorkspacePath: '/ws/a',
    });
    sessionsClientMocks.list.mockResolvedValueOnce([sessionRow('session-in-ws-a')]);

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    expect(useUIStateStore.getState().collapsedSubagentParentIds).toEqual(['parent-elsewhere']);
  });

  it('触达页大小上限时列表可能被截断，不剪除任何 ID', async () => {
    useUIStateStore.setState({ collapsedSubagentParentIds: ['parent-beyond-limit'] });
    sessionsClientMocks.list.mockResolvedValueOnce(
      Array.from({ length: SESSIONS_LIST_PAGE_LIMIT }, (_element, index) =>
        sessionRow(`session-${index}`),
      ),
    );

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(SESSIONS_LIST_PAGE_LIMIT));

    expect(useUIStateStore.getState().collapsedSubagentParentIds).toEqual(['parent-beyond-limit']);
  });
});

describe('useSessions — 路由切换不应重复拉取列表', () => {
  /**
   * 回归：`navigate` 曾被列入 `fetchSessions` 依赖。
   *
   * 应用挂在 `<BrowserRouter>`（非 data router）下，react-router 的
   * `useNavigateUnstable` 把 `locationPathname` 放进了 useCallback 依赖，所以
   * 每次路由跳转 `navigate` 都是新引用 → 依赖 `fetchSessions` 的挂载 effect
   * 重跑。而本 hook 在 fusion 布局下有 3 个常驻实例（TitlebarTabStrip、
   * FusionSidebar、被无上限 CachedRouteOutlet 永久缓存的 HomePage），于是每次
   * 切会话都会发出 3 次 `/sessions`。修复方式是把 navigate 移出依赖、改用
   * navigateRef（401 跳登录仍可用）。
   */
  it('MemoryRouter 导航到新会话时不再额外请求 /sessions', async () => {
    sessionsClientMocks.list.mockResolvedValue([
      { id: 'session-a', title: 'session-a', updated_at: '2026-01-02T00:00:00.000Z' },
    ]);

    const { result } = renderUseSessions('/chat/session-a');
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    expect(sessionsClientMocks.list).toHaveBeenCalledTimes(1);

    // 切到另一个会话（等价于 /chat/session-a → /chat/session-b 的路由变化）
    await act(async () => {
      capturedNavigate?.('/chat/session-b');
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(sessionsClientMocks.list).toHaveBeenCalledTimes(1);
  });
});

describe('useSessions — 并发同参请求合并(在途单飞)', () => {
  function sessionRow(id: string) {
    return { id, title: id, updated_at: '2026-01-02T00:00:00.000Z' };
  }

  it('多个实例同时挂载时只对 /sessions 发一次请求', async () => {
    const resolvers: Array<(value: unknown[]) => void> = [];
    sessionsClientMocks.list.mockImplementation(
      () =>
        new Promise<unknown[]>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    // 融合布局:FusionSidebar + TitlebarTabStrip 在同一次提交里挂载
    const first = renderUseSessions();
    const second = renderUseSessions();

    await waitFor(() => expect(resolvers).toHaveLength(1));
    expect(sessionsClientMocks.list).toHaveBeenCalledTimes(1);

    await act(async () => {
      for (const resolve of resolvers) {
        resolve([sessionRow('session-1')]);
      }
      await Promise.resolve();
    });

    await waitFor(() => expect(first.result.current.sessions).toHaveLength(1));
    await waitFor(() => expect(second.result.current.sessions).toHaveLength(1));
    expect(sessionsClientMocks.list).toHaveBeenCalledTimes(1);
  });

  it('一次刷新广播通知多个实例时仍只发一次请求', async () => {
    sessionsClientMocks.list.mockResolvedValue([sessionRow('session-1')]);

    const first = renderUseSessions();
    const second = renderUseSessions();
    await waitFor(() => expect(first.result.current.sessions).toHaveLength(1));
    await waitFor(() => expect(second.result.current.sessions).toHaveLength(1));

    const resolvers: Array<(value: unknown[]) => void> = [];
    sessionsClientMocks.list.mockClear();
    sessionsClientMocks.list.mockImplementation(
      () =>
        new Promise<unknown[]>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    await act(async () => {
      const refreshPromise = refreshSessionListsNow();
      for (const resolve of resolvers) {
        resolve([sessionRow('session-1')]);
      }
      await refreshPromise;
    });

    expect(resolvers).toHaveLength(1);
    expect(sessionsClientMocks.list).toHaveBeenCalledTimes(1);
  });
});

/**
 * 回归：新建会话在侧栏里的可见时延。
 *
 * 旧路径只靠「创建后广播一次刷新 → 等 `GET /sessions` 回包」把会话塞进列表。
 * 在会话多、库大的环境里该往返很慢（列表要对每条会话做 runtime reconcile，
 * 加上同参在途单飞可能把刷新并进一条**创建之前**就发出的请求），用户看到的就是
 * 「发出首条消息后侧栏里没有这个会话，要等几秒」。这两条用例分别锁住
 * 「本地即时插入」与「刷新不得复用过期的在途请求」。
 */
describe('useSessions — 加载更早的会话（游标分页）', () => {
  function sessionRow(id: string) {
    return { id, title: id, updated_at: '2026-01-02T00:00:00.000Z' };
  }

  it('loadMoreSessions 按游标追加第二页，并把游标置空', async () => {
    sessionsClientMocks.listPage
      .mockResolvedValueOnce({ sessions: [sessionRow('session-new')], nextCursor: 'cursor-1' })
      .mockResolvedValueOnce({ sessions: [sessionRow('session-old')], nextCursor: null });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    expect(result.current.hasMoreSessions).toBe(true);

    await act(async () => {
      await result.current.loadMoreSessions();
    });

    // 追加而不是替换：第一页那条必须还在
    expect(result.current.sessions.map((session) => session.id)).toEqual([
      'session-new',
      'session-old',
    ]);
    expect(result.current.hasMoreSessions).toBe(false);
    expect(sessionsClientMocks.listPage).toHaveBeenLastCalledWith(
      'test-token',
      expect.objectContaining({ cursor: 'cursor-1' }),
    );
  });

  it('续页返回空页视为到底（不留下永远点不出结果的入口）', async () => {
    sessionsClientMocks.listPage
      .mockResolvedValueOnce({ sessions: [sessionRow('session-new')], nextCursor: 'cursor-1' })
      .mockResolvedValueOnce({ sessions: [], nextCursor: 'cursor-2' });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    await act(async () => {
      await result.current.loadMoreSessions();
    });

    expect(result.current.sessions.map((session) => session.id)).toEqual(['session-new']);
    expect(result.current.hasMoreSessions).toBe(false);
  });

  it('没有游标时 loadMoreSessions 不发请求', async () => {
    sessionsClientMocks.listPage.mockResolvedValueOnce({
      sessions: [sessionRow('session-new')],
      nextCursor: null,
    });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    sessionsClientMocks.listPage.mockClear();

    await act(async () => {
      await result.current.loadMoreSessions();
    });

    expect(sessionsClientMocks.listPage).not.toHaveBeenCalled();
  });
});

/**
 * 分组级续页：侧栏（经典 / 融合）把「从服务端加载更早的会话」渲染在**每个工作区分组**
 * 底部，所以续页必须跟着分组走。旧实现一律按列表级拉（不带该分组的 path），在 A 组底下
 * 点一下拉回来的是全局更早一页：A 可能一条都没多，新行全落到 B / C 分组里。
 */
describe('useSessions — 分组级「加载更早的会话」（按工作区作用域）', () => {
  function sessionRow(id: string) {
    return { id, title: id, updated_at: '2026-01-02T00:00:00.000Z' };
  }

  interface CapturedOptions {
    cursor?: string;
    path?: string;
    sshConnectionId?: string;
    includeDescendants?: boolean;
  }

  function lastListPageOptions(): CapturedOptions {
    const calls = sessionsClientMocks.listPage.mock.calls;
    const last = calls[calls.length - 1];
    return (last?.[1] ?? {}) as CapturedOptions;
  }

  it('首跳不带 cursor，并带上该分组的 path / sshConnectionId（精确匹配）', async () => {
    sessionsClientMocks.listPage
      .mockResolvedValueOnce({ sessions: [sessionRow('session-new')], nextCursor: 'global-cursor' })
      .mockResolvedValueOnce({
        sessions: [sessionRow('group-a-old')],
        nextCursor: 'group-a-cursor',
      });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    const scope = { workspacePath: '/repo/app', sshConnectionId: 'ssh-1' };
    // 未探测过的分组给出口，否则用户永远点不到服务端历史。
    expect(result.current.hasMoreSessionsFor(scope)).toBe(true);

    await act(async () => {
      await result.current.loadMoreSessions(scope);
    });

    // 首跳**不带 cursor**：该分组本地已有的会话都来自「全局最近 limit 条」，必然落在该
    // 分组自己的前 limit 条之内，拿该分组第一页一定覆盖它们并向更早延伸（不跳过任何一条）。
    expect(lastListPageOptions()).toMatchObject({
      path: '/repo/app',
      sshConnectionId: 'ssh-1',
      includeDescendants: false,
    });
    expect(lastListPageOptions().cursor).toBeUndefined();
    // 追加而不是替换
    expect(result.current.sessions.map((session) => session.id)).toEqual([
      'session-new',
      'group-a-old',
    ]);

    sessionsClientMocks.listPage.mockResolvedValueOnce({
      sessions: [sessionRow('group-a-oldest')],
      nextCursor: null,
    });
    await act(async () => {
      await result.current.loadMoreSessions(scope);
    });

    // 第二次带**该分组**的游标（不是全局游标）
    expect(lastListPageOptions()).toMatchObject({ cursor: 'group-a-cursor', path: '/repo/app' });
    // 到底后该分组的入口收起
    expect(result.current.hasMoreSessionsFor(scope)).toBe(false);
  });

  it('各分组的游标互不影响，也不污染列表级游标', async () => {
    sessionsClientMocks.listPage
      .mockResolvedValueOnce({ sessions: [sessionRow('session-new')], nextCursor: 'global-cursor' })
      .mockResolvedValueOnce({
        sessions: [sessionRow('group-a-old')],
        nextCursor: 'group-a-cursor',
      })
      .mockResolvedValueOnce({ sessions: [sessionRow('group-b-old')], nextCursor: null })
      .mockResolvedValueOnce({ sessions: [], nextCursor: null });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    const scopeA = { workspacePath: '/repo/a', sshConnectionId: null };
    const scopeB = { workspacePath: '/repo/b', sshConnectionId: null };

    await act(async () => {
      await result.current.loadMoreSessions(scopeA);
    });
    await act(async () => {
      await result.current.loadMoreSessions(scopeB);
    });

    expect(result.current.hasMoreSessionsFor(scopeA)).toBe(true);
    expect(result.current.hasMoreSessionsFor(scopeB)).toBe(false);
    // 列表级游标不受分组续页影响：手机端整列表按钮仍可继续翻。
    expect(result.current.hasMoreSessions).toBe(true);

    await act(async () => {
      await result.current.loadMoreSessions(scopeA);
    });
    expect(lastListPageOptions()).toMatchObject({ cursor: 'group-a-cursor', path: '/repo/a' });
  });

  it('整份列表已到底时，未探测过的分组也不给入口', async () => {
    sessionsClientMocks.listPage.mockResolvedValueOnce({
      sessions: [sessionRow('session-new')],
      nextCursor: null,
    });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    // 列表级游标为空 = 服务端该作用域的会话已全部返回；分组集合是它的子集，
    // 不可能还有更早的会话。
    expect(result.current.hasMoreSessions).toBe(false);
    expect(result.current.hasMoreSessionsFor({ workspacePath: '/repo/a' })).toBe(false);
  });

  it('未绑定工作区的分组不给入口，也不发请求', async () => {
    sessionsClientMocks.listPage.mockResolvedValueOnce({
      sessions: [sessionRow('session-new')],
      nextCursor: 'global-cursor',
    });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    sessionsClientMocks.listPage.mockClear();

    // 服务端的 `filterSessionsByPath` 只认得出 `workingDirectory` 非空的会话：给这个分组
    // 一个按钮，点下去只能拉到别的工作区更早的会话。
    expect(result.current.hasMoreSessionsFor({ workspacePath: null })).toBe(false);

    await act(async () => {
      await result.current.loadMoreSessions({ workspacePath: null });
    });

    expect(sessionsClientMocks.listPage).not.toHaveBeenCalled();
  });
});

describe('useSessions — 上一轮失败标识的生命周期', () => {
  function failedRow(id: string) {
    return {
      id,
      title: id,
      updated_at: '2026-01-02T00:00:00.000Z',
      last_turn_status: 'error' as const,
    };
  }

  it('反复刷新列表不会清掉标识（不存在「看过即已处理」）', async () => {
    // 两拍都显式给 Once：beforeEach 只 mockClear 不清实现，持久 mockResolvedValue
    // 会泄漏到后续用例（把它们期望的「挂起请求」变成立即返回）。
    sessionsClientMocks.listPage.mockResolvedValueOnce({
      sessions: [failedRow('s1')],
      nextCursor: null,
    });
    sessionsClientMocks.listPage.mockResolvedValueOnce({
      sessions: [failedRow('s1')],
      nextCursor: null,
    });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    expect(result.current.sessions[0]?.last_turn_status).toBe('error');

    // 用户打开会话 / 兜底轮询都会触发刷新：标识必须原样保留，直到真的重跑一轮。
    act(() => {
      refreshSessionListsNow();
    });
    await waitFor(() => expect(sessionsClientMocks.listPage).toHaveBeenCalledTimes(2));
    expect(result.current.sessions[0]?.last_turn_status).toBe('error');
  });

  it('运行态事件带 null 时即时清掉标识（重试起流）', async () => {
    sessionsClientMocks.listPage.mockResolvedValueOnce({
      sessions: [failedRow('s1')],
      nextCursor: null,
    });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions[0]?.last_turn_status).toBe('error'));

    await act(async () => {
      publishSessionRunState('s1', 'running', null);
    });
    expect(result.current.sessions[0]?.last_turn_status).toBeNull();
  });

  it('事件未携带 lastTurnStatus 时保留本地标识', async () => {
    sessionsClientMocks.listPage.mockResolvedValueOnce({
      sessions: [failedRow('s1')],
      nextCursor: null,
    });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions[0]?.last_turn_status).toBe('error'));

    // 只带状态（快照 / 旧网关）：不得把 error 静默抹成 null。
    await act(async () => {
      publishSessionRunState('s1', 'idle');
    });
    expect(result.current.sessions[0]?.last_turn_status).toBe('error');
  });

  it('只同步事件指向的那一条，其它会话的标识不受影响', async () => {
    sessionsClientMocks.listPage.mockResolvedValueOnce({
      sessions: [failedRow('s1'), failedRow('s2')],
      nextCursor: null,
    });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(2));

    await act(async () => {
      publishSessionRunState('s1', 'idle', null);
    });

    const byId = new Map(result.current.sessions.map((session) => [session.id, session]));
    expect(byId.get('s1')?.last_turn_status).toBeNull();
    expect(byId.get('s2')?.last_turn_status).toBe('error');
  });
});

/**
 * 回归：主会话历史列表的**范围**（子代理会话不得冒充主会话）与**置顶会话的默认加载**。
 *
 * 两个现场缺陷：
 *  ① 点「加载更早的会话」后，侧栏里冒出几条以子代理任务标题命名的会话——它们是
 *     `createdByTool: 'task'` 的子代理会话，父会话被 `excludeTeam` / 游标窗口 / 删除
 *     挡在集合外，渲染层把子节点提升成了根节点。
 *  ② 置顶一条更早的历史会话后，列表里根本看不到它：置顶 id 只在客户端，而列表只拉第一页
 *     （100 条最近活跃），`trimSessionRecencyRoots` 的「置顶恒在窗口内」没有数据可作用。
 */
describe('useSessions — 子代理会话不得冒充主会话', () => {
  function mainRow(id: string, updatedAt = '2026-01-02T00:00:00.000Z') {
    return {
      id,
      title: id,
      updated_at: updatedAt,
      metadata_json: JSON.stringify({ workingDirectory: '/repo' }),
    };
  }

  function subagentRow(id: string, parentSessionId: string) {
    return {
      id,
      title: id,
      updated_at: '2026-01-02T00:00:00.000Z',
      metadata_json: JSON.stringify({
        parentSessionId,
        subagentType: 'explore',
        createdByTool: 'task',
      }),
    };
  }

  it('续页里父会话不存在的子代理会话不进入主列表，且分页入口不因过滤提前收掉', async () => {
    sessionsClientMocks.listPage
      .mockResolvedValueOnce({ sessions: [mainRow('session-new')], nextCursor: 'cursor-1' })
      .mockResolvedValueOnce({
        sessions: [subagentRow('orphan-child', 'team-parent-filtered-out'), mainRow('session-old')],
        nextCursor: 'cursor-2',
      });
    // 父会话确实取不到（team 会话被列表过滤 / 已删除）。
    sessionsClientMocks.get.mockRejectedValueOnce(new HttpError('会话不存在', 404));

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    await act(async () => {
      await result.current.loadMoreSessions();
    });

    // 续页里的普通会话照常追加，挂不上的子代理会话被剔除。
    expect(result.current.sessions.map((session) => session.id)).toEqual([
      'session-new',
      'session-old',
    ]);
    // 过滤不影响服务端游标：还有下一页，入口不能被收掉。
    expect(result.current.hasMoreSessions).toBe(true);
  });

  it('续页里的子代理会话在父会话已加载时保留（作为嵌套子节点）', async () => {
    sessionsClientMocks.listPage
      .mockResolvedValueOnce({ sessions: [mainRow('parent-1')], nextCursor: 'cursor-1' })
      .mockResolvedValueOnce({ sessions: [subagentRow('child-1', 'parent-1')], nextCursor: null });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    await act(async () => {
      await result.current.loadMoreSessions();
    });

    expect(result.current.sessions.map((session) => session.id)).toEqual(['parent-1', 'child-1']);
    // 仍是「父行 + 一个子节点」的树，而不是两条并列的主会话行。
    const group = result.current.groupedSessionTrees[0];
    expect(group?.roots).toHaveLength(1);
    expect(group?.roots[0]?.children.map((node) => node.session.id)).toEqual(['child-1']);
  });

  it('第一页里父会话被过滤掉的子代理会话同样不出现在主列表', async () => {
    sessionsClientMocks.listPage.mockResolvedValueOnce({
      sessions: [mainRow('session-new'), subagentRow('orphan-child', 'gone-parent')],
      nextCursor: null,
    });
    sessionsClientMocks.get.mockRejectedValueOnce(new HttpError('会话不存在', 404));

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    expect(result.current.sessions.map((session) => session.id)).toEqual(['session-new']);
  });
});

describe('useSessions — 置顶会话的默认加载与首屏可见', () => {
  function sessionRow(id: string, updatedAt: string) {
    return {
      id,
      title: id,
      updated_at: updatedAt,
      metadata_json: JSON.stringify({ workingDirectory: '/repo' }),
    };
  }

  it('置顶但不在第一页的会话在默认加载时按 id 补齐，并排在组内最前', async () => {
    sessionsClientMocks.listPage.mockResolvedValueOnce({
      sessions: [sessionRow('session-new', '2026-02-01T00:00:00.000Z')],
      nextCursor: 'cursor-1',
    });
    sessionsClientMocks.get.mockResolvedValueOnce({
      id: 'session-pinned',
      title: '置顶的历史会话',
      updated_at: '2025-06-01T00:00:00.000Z',
      metadata_json: JSON.stringify({ workingDirectory: '/repo' }),
    });
    useUIStateStore.setState({ pinnedSessions: ['session-pinned'] });

    const { result } = renderUseSessions();

    await waitFor(() =>
      expect(result.current.sessions.map((session) => session.id)).toEqual([
        'session-new',
        'session-pinned',
      ]),
    );
    // 默认加载阶段就发起了补齐请求（不是等用户点「加载更早」）。
    expect(sessionsClientMocks.get).toHaveBeenCalledWith('test-token', 'session-pinned', {
      includeMessages: false,
    });
    // 置顶排序：组内最前，即便它的 updated_at 更早。
    expect(result.current.groupedSessions[0]?.sessions[0]?.id).toBe('session-pinned');
    // 置顶补齐不参与服务端分页：游标仍来自第一页。
    expect(result.current.hasMoreSessions).toBe(true);
  });

  it('置顶会话已不存在（404）时列表照常渲染，不进入错误态', async () => {
    sessionsClientMocks.listPage.mockResolvedValueOnce({
      sessions: [sessionRow('session-new', '2026-02-01T00:00:00.000Z')],
      nextCursor: null,
    });
    sessionsClientMocks.get.mockRejectedValue(new HttpError('会话不存在', 404));
    useUIStateStore.setState({ pinnedSessions: ['deleted-pinned'] });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    expect(result.current.sessions.map((session) => session.id)).toEqual(['session-new']);
    expect(result.current.sessionsError).toBeNull();
    // 确认不存在就摘掉置顶：否则每拍刷新都会再补一次 404。只靠 5 分钟负缓存挡不住——
    // 那是进程内 ref，组件重挂载（移动端切面板 / 路由缓存淘汰）就清空，线上实测单个
    // id 76 分钟打了 788 次。摘除后补齐目标里不再有它，请求只发一次。
    expect(useUIStateStore.getState().pinnedSessions).toEqual([]);
    expect(sessionsClientMocks.get).toHaveBeenCalledTimes(1);
  });

  it('周期刷新覆盖第一页时，置顶补齐的会话不会被收回', async () => {
    sessionsClientMocks.listPage.mockResolvedValue({
      sessions: [sessionRow('session-new', '2026-02-01T00:00:00.000Z')],
      nextCursor: null,
    });
    sessionsClientMocks.get.mockResolvedValueOnce({
      id: 'session-pinned',
      title: '置顶的历史会话',
      updated_at: '2025-06-01T00:00:00.000Z',
      metadata_json: JSON.stringify({ workingDirectory: '/repo' }),
    });
    useUIStateStore.setState({ pinnedSessions: ['session-pinned'] });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(2));

    await act(async () => {
      requestSessionListRefresh();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(result.current.sessions.map((session) => session.id)).toContain('session-pinned');
  });

  it('取消置顶后补齐的那条立刻从列表消失（不等下一次刷新）', async () => {
    sessionsClientMocks.listPage.mockResolvedValueOnce({
      sessions: [sessionRow('session-new', '2026-02-01T00:00:00.000Z')],
      nextCursor: null,
    });
    sessionsClientMocks.get.mockResolvedValueOnce({
      id: 'session-pinned',
      title: '置顶的历史会话',
      updated_at: '2025-06-01T00:00:00.000Z',
      metadata_json: JSON.stringify({ workingDirectory: '/repo' }),
    });
    useUIStateStore.setState({ pinnedSessions: ['session-pinned'] });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(2));

    act(() => {
      useUIStateStore.getState().togglePinSession('session-pinned');
    });

    await waitFor(() =>
      expect(result.current.sessions.map((session) => session.id)).toEqual(['session-new']),
    );
  });

  /**
   * 删除一条「置顶补齐」的会话：行必须立刻消失。
   *
   * 现场缺陷：删除只剪第一页（`sessions`），而这条会话根本不在第一页——它在
   * `pinnedExtraSessions`（按 id 补齐的那份）。于是行还在列表里（而且因为置顶排在组内
   * 最前），要刷新页面把这份内存态丢掉才消失。
   */
  it('删除置顶补齐的会话后立刻从列表消失，并摘掉已失效的置顶 id', async () => {
    sessionsClientMocks.listPage.mockResolvedValue({
      sessions: [sessionRow('session-new', '2026-02-01T00:00:00.000Z')],
      nextCursor: null,
    });
    sessionsClientMocks.get.mockResolvedValueOnce({
      id: 'session-pinned',
      title: '置顶的历史会话',
      updated_at: '2025-06-01T00:00:00.000Z',
      metadata_json: JSON.stringify({ workingDirectory: '/repo' }),
    });
    useUIStateStore.setState({ pinnedSessions: ['session-pinned'] });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(2));

    await act(async () => {
      await result.current.quickDeleteSession('session-pinned');
    });

    expect(result.current.sessions.map((session) => session.id)).toEqual(['session-new']);
    // 置顶 id 指向已不存在的会话：留着只会在其它设备 / 下一拍补齐里继续打 404。
    expect(useUIStateStore.getState().pinnedSessions).toEqual([]);
  });

  it('删除「加载更早」页里的会话后立刻从列表消失（自定义字段页段同样要剪）', async () => {
    sessionsClientMocks.listPage
      .mockResolvedValueOnce({
        sessions: [sessionRow('session-new', '2026-02-01T00:00:00.000Z')],
        nextCursor: 'cursor-1',
      })
      .mockResolvedValueOnce({
        sessions: [sessionRow('session-old', '2025-01-01T00:00:00.000Z')],
        nextCursor: null,
      })
      .mockResolvedValue({
        sessions: [sessionRow('session-new', '2026-02-01T00:00:00.000Z')],
        nextCursor: null,
      });

    const { result } = renderUseSessions();
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    await act(async () => {
      await result.current.loadMoreSessions();
    });
    expect(result.current.sessions.map((session) => session.id)).toEqual([
      'session-new',
      'session-old',
    ]);

    await act(async () => {
      await result.current.quickDeleteSession('session-old');
    });

    expect(result.current.sessions.map((session) => session.id)).toEqual(['session-new']);
  });
});

describe('useSessions — 新建会话的列表可见性', () => {
  it('创建通告到达即插入列表顶部，不等 /sessions 回包', async () => {
    sessionsClientMocks.list.mockResolvedValue([
      { id: 'session-old', title: '旧会话', updated_at: '2026-01-01T00:00:00.000Z' },
    ]);

    const { result } = renderUseSessions('/chat/session-old');
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    // 之后的列表请求永远挂起：证明插入不依赖这次网络往返。
    sessionsClientMocks.list.mockImplementation(() => new Promise<unknown[]>(() => undefined));

    act(() => {
      publishSessionCreated({
        id: 'session-new',
        metadata_json: JSON.stringify({ workingDirectory: '/ws/new' }),
        title: null,
        updated_at: '2026-02-01T00:00:00.000Z',
      });
    });

    expect(result.current.sessions.map((session) => session.id)).toEqual([
      'session-new',
      'session-old',
    ]);
    // 新会话还没有标题，由服务端后续补；这里必须保留 null（而不是空串）。
    expect(result.current.sessions[0]?.title).toBeNull();
    expect(result.current.sessions[0]?.metadata_json).toContain('/ws/new');
  });

  it('同一会话的重复通告不产生重复条目', async () => {
    sessionsClientMocks.list.mockResolvedValue([]);

    const { result } = renderUseSessions('/chat');
    await waitFor(() => expect(result.current.isLoadingSessions).toBe(false));

    act(() => {
      publishSessionCreated({ id: 'session-new', title: null });
      publishSessionCreated({ id: 'session-new', title: null });
    });

    expect(result.current.sessions.map((session) => session.id)).toEqual(['session-new']);
  });

  it('创建后的刷新不复用创建前发出的在途 /sessions 请求', async () => {
    const resolvers: Array<(value: unknown[]) => void> = [];
    sessionsClientMocks.list.mockImplementation(
      () =>
        new Promise<unknown[]>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const { result } = renderUseSessions('/chat/session-old');
    // 首次请求（发起于「创建」之前）仍在途。
    await waitFor(() => expect(resolvers).toHaveLength(1));

    // 会话已落库 → 广播刷新：必须另起一次请求，而不是复用上面那条旧快照。
    act(() => {
      requestSessionListRefresh();
    });
    await waitFor(() => expect(resolvers).toHaveLength(2));

    await act(async () => {
      resolvers[1]?.([
        { id: 'session-new', title: '新会话', updated_at: '2026-02-01T00:00:00.000Z' },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() =>
      expect(result.current.sessions.map((session) => session.id)).toEqual(['session-new']),
    );

    // 创建前那条请求晚到，返回的是不含新会话的旧快照：不得覆盖权威结果。
    await act(async () => {
      resolvers[0]?.([
        { id: 'session-old', title: '旧会话', updated_at: '2026-01-01T00:00:00.000Z' },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(result.current.sessions.map((session) => session.id)).toEqual(['session-new']);
  });
});

describe('useSessions — 重命名后两侧列表一起对齐', () => {
  it('改名成功会广播刷新，并同步第一页 / 置顶补齐 / 历史页三段列表', async () => {
    // 第一页没有这条会话：它只存在于「置顶补齐」段（按 id 补回来的）。
    sessionsClientMocks.listPage.mockResolvedValueOnce({
      sessions: [{ id: 'session-new', title: '新会话', updated_at: '2026-02-01T00:00:00.000Z' }],
      nextCursor: null,
    });
    sessionsClientMocks.get.mockResolvedValueOnce({
      id: 'session-pinned',
      title: '旧标题',
      updated_at: '2025-06-01T00:00:00.000Z',
      metadata_json: JSON.stringify({ workingDirectory: '/repo' }),
    });
    useUIStateStore.setState({ pinnedSessions: ['session-pinned'] });

    const refreshListener = vi.fn();
    const unsubscribe = subscribeSessionListRefresh(refreshListener);

    try {
      const { result } = renderUseSessions();
      await waitFor(() => expect(result.current.sessions).toHaveLength(2));

      act(() => {
        result.current.startRename(
          result.current.sessions.find((session) => session.id === 'session-pinned')!,
        );
      });
      act(() => {
        result.current.setRenameValue('新标题');
      });
      await act(async () => {
        await result.current.commitRename('session-pinned');
      });

      expect(sessionsClientMocks.rename).toHaveBeenCalledWith(
        'test-token',
        'session-pinned',
        '新标题',
      );
      // 置顶补齐段里那一行也必须换名（旧实现只 setSessions，这一行会留在旧标题）。
      expect(
        result.current.sessions.find((session) => session.id === 'session-pinned')?.title,
      ).toBe('新标题');
      // 顶栏标签栏 / 会话管理页各有自己的 useSessions 实例，只能靠广播对齐。
      await waitFor(() => expect(refreshListener).toHaveBeenCalled());
    } finally {
      unsubscribe();
    }
  });
});
