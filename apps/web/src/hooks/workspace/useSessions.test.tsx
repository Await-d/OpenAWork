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
  sessionsClientMocks.listPage.mockClear();
  sessionsClientMocks.delete.mockClear();
  useAuthStore.setState({ accessToken: 'test-token', gatewayUrl: 'http://localhost:3000' });
  useUIStateStore.setState({
    activeSessionWorkspace: null,
    activeTabId: null,
    chatView: 'session',
    collapsedSubagentParentIds: [],
    collapsedSubagentRunListBySession: {},
    activeChildSessionIdBySession: {},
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
