// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../../stores/auth/auth.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import type { Session } from '../../../hooks/workspace/useSessions.js';
import type {
  WorkspaceSessionGroup,
  WorkspaceSessionTreeGroup,
} from '../../../utils/session/session-grouping.js';
import {
  getWorkspaceGroupKey,
  UNBOUND_WORKSPACE_LABEL,
} from '../../../utils/session/session-grouping.js';
import {
  getFusionSidebarMocks,
  MARKET_PATH,
  MOCK_SSH_CONNECTION_ID,
  OPENAWORK_PATH,
  prepareFusionSidebarMocks,
  renderFusionSidebar,
  resetFusionSidebarUiState,
  setFusionSidebarChatGroups,
} from './FusionSidebar.test-utils.js';

function createSession(id: string, title: string, workspacePath: string): Session {
  return {
    id,
    metadata_json: JSON.stringify({ workingDirectory: workspacePath }),
    state_status: 'idle',
    title,
    // 必须是「刚活跃过」的时间：侧栏默认只渲染昨天到今天的会话，
    // 写死的历史日期会让会话行被窗口收进「显示更早的会话」按钮后面。
    updated_at: new Date().toISOString(),
  };
}

/**
 * 单个远端工作区分组（列表与树同形）。
 *
 * SSH 连接身份统一取 mock 预置连接：分组头徽标的断言要以它的 id 为身份，
 * 否则标签表里查不到连接，徽标会退化成纯 `SSH`。
 */
function createRemoteAppGroups(): [
  WorkspaceSessionGroup<Session>[],
  WorkspaceSessionTreeGroup<Session>[],
] {
  const groupKey = getWorkspaceGroupKey('/remote/app', MOCK_SSH_CONNECTION_ID);

  return [
    [
      {
        groupKey,
        sessions: [],
        workspaceLabel: 'app',
        workspacePath: '/remote/app',
        sshConnectionId: MOCK_SSH_CONNECTION_ID,
      },
    ],
    [
      {
        groupKey,
        roots: [],
        sessions: [],
        workspaceLabel: 'app',
        workspacePath: '/remote/app',
        sshConnectionId: MOCK_SSH_CONNECTION_ID,
      },
    ],
  ];
}

function installPointerCaptureStubs(): void {
  Object.defineProperty(Element.prototype, 'setPointerCapture', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
  Object.defineProperty(Element.prototype, 'releasePointerCapture', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
}

function installMatchMedia(width: number): () => void {
  const originalMatchMedia = window.matchMedia;

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((query: string) => {
      const maxWidth = /max-width:\s*(\d+)px/.exec(query)?.[1];
      const matches = maxWidth ? width <= Number(maxWidth) : false;

      return {
        matches,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });

  return () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  };
}

beforeEach(() => {
  cleanup();
  prepareFusionSidebarMocks(true);
});

afterEach(() => {
  cleanup();
  resetFusionSidebarUiState(false);
  // `useSshConnectionLabels` 读的是认证 store（不是 FusionSidebar 的 props），
  // 单个用例临时注入的 token 不能泄露到后续用例。
  useAuthStore.setState({ accessToken: null });
});

describe('FusionSidebar 展开 Panel', () => {
  it('头部工作区跟随当前会话，而不是全局选中的工作区', () => {
    // 切换会话只更新 activeSessionWorkspace（useWorkspace 的权威落点），
    // selectedWorkspacePath 保持不变；头部必须显示会话绑定的工作区。
    useUIStateStore.getState().setActiveSessionWorkspace('open-session', MARKET_PATH);

    renderFusionSidebar('/chat/open-session');

    expect(screen.getByRole('button', { name: '项目名称: MarketAgent' })).not.toBeNull();
    expect(screen.getByText('/home/await/project')).not.toBeNull();
  });

  it('会话工作区尚未解析时展示解析中，且不回落全局选中值', () => {
    useUIStateStore.getState().setActiveSessionWorkspace('other-session', MARKET_PATH);

    renderFusionSidebar('/chat/open-session');

    expect(screen.getByRole('button', { name: '项目名称: 正在解析工作区…' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: '项目名称: OpenAWork' })).toBeNull();
  });

  it('草稿态无选中工作区时不再展示重复的副行提示', () => {
    useUIStateStore.setState({ selectedWorkspacePath: null });

    renderFusionSidebar('/chat');

    expect(screen.getByRole('button', { name: '项目名称: 未选择工作区' })).not.toBeNull();
  });

  it('头部 ＋ 是新建工作空间，且会话工作区解析失败时依然可用', () => {
    // activeSessionWorkspace 永远为空（网关 unavailable 分支）时，
    // 新建 / 切换工作区的入口不能失效。
    renderFusionSidebar('/chat/open-session');

    // 旧的「更多」语义按钮已移除。
    expect(screen.queryByRole('button', { name: '更多' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '新建工作空间' }));

    expect(screen.getByRole('dialog', { name: '选择工作区文件夹' })).not.toBeNull();
  });

  it('头部选择器提供与会话绑定一致的 SSH 远端入口', async () => {
    renderFusionSidebar('/chat/open-session');
    fireEvent.click(screen.getByRole('button', { name: '新建工作空间' }));

    // 本地弹窗里带「使用 SSH 远端目录」入口，点击后切到 SSH 弹窗。
    // 弹窗打开后会异步加载目录树，加载期间底部动作按钮处于 busy（disabled），
    // 因此必须等busy 解除再点，否则点击会被静默忽略。
    const sshEntry = await screen.findByRole('button', { name: '使用 SSH 远端目录' });
    await waitFor(() => expect((sshEntry as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(sshEntry);

    expect(await screen.findByRole('dialog', { name: '选择 SSH 远端工作区文件夹' })).not.toBeNull();
    expect(screen.queryByRole('dialog', { name: '选择工作区文件夹' })).toBeNull();
  });

  it('紧凑视口在头部提供「切换工作区」入口，点击打开工作区选择器', async () => {
    const restoreMatchMedia = installMatchMedia(640);
    prepareFusionSidebarMocks(true);

    try {
      renderFusionSidebar('/chat/open-session');
      act(() => {
        useUIStateStore.getState().setLeftSidebarOpen(true);
      });

      fireEvent.click(screen.getByRole('button', { name: '切换工作区' }));

      expect(await screen.findByRole('dialog', { name: '选择工作区文件夹' })).not.toBeNull();
    } finally {
      restoreMatchMedia();
    }
  });

  it('桌面视口不渲染「切换工作区」（标题与路径常驻可见，不需要额外入口）', () => {
    prepareFusionSidebarMocks(true);
    renderFusionSidebar('/chat/open-session');

    expect(screen.queryByRole('button', { name: '切换工作区' })).toBeNull();
  });

  it('紧凑视口放大分组头的「新建会话」按钮（桌面 20px 手指点不中）', () => {
    const restoreMatchMedia = installMatchMedia(640);
    prepareFusionSidebarMocks(true);

    try {
      renderFusionSidebar('/chat/open-session');
      act(() => {
        useUIStateStore.getState().setLeftSidebarOpen(true);
      });

      // 每个工作区分组各有一颗 ＋（默认 mock 有两个工作区），必须全部放大。
      const groupNewSessionButtons = screen.getAllByRole('button', { name: /中新建会话$/ });
      expect(groupNewSessionButtons.length).toBeGreaterThan(0);
      for (const button of groupNewSessionButtons) {
        expect(button.style.width).toBe('32px');
        expect(button.style.height).toBe('32px');
      }
    } finally {
      restoreMatchMedia();
    }
  });

  it('长按工作区分组头打开工作区菜单（移动端没有右键，不补就永远打不开）', async () => {
    prepareFusionSidebarMocks(true);
    renderFusionSidebar('/chat/open-session');

    const groupToggle = document.querySelector<HTMLButtonElement>('.sidebar-group-toggle');
    expect(groupToggle).not.toBeNull();

    fireEvent.pointerDown(groupToggle as HTMLButtonElement, {
      button: 0,
      clientX: 40,
      clientY: 120,
    });

    await waitFor(
      () => {
        expect(screen.getByRole('menu', { name: '工作区操作菜单' })).not.toBeNull();
      },
      { timeout: 2000 },
    );

    fireEvent.pointerUp(groupToggle as HTMLButtonElement);
  });

  it('新建会话留在面板底部，与头部新建工作空间各司其职', () => {
    renderFusionSidebar('/chat/open-session');

    expect(screen.getByRole('button', { name: '新建会话' })).not.toBeNull();
    expect(screen.getAllByRole('button', { name: '新建工作空间' })).toHaveLength(1);
  });

  it('团队路由下底部不再重复新建工作空间入口', () => {
    renderFusionSidebar('/team');

    expect(screen.getAllByRole('button', { name: '新建工作空间' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: '新建会话' })).toBeNull();
  });

  it('点击新建会话走统一 newSession 入口并回到 Chat 首页', async () => {
    const sessionsResult = setFusionSidebarChatGroups([], []);
    renderFusionSidebar('/chat/open-session');

    fireEvent.click(screen.getByRole('button', { name: '新建会话' }));

    expect(useUIStateStore.getState().chatView).toBe('home');
    expect(useUIStateStore.getState().tabs.some((tab) => tab.type === 'draft')).toBe(true);
    expect(sessionsResult.newSession).toHaveBeenCalledWith();
    expect(getFusionSidebarMocks().preloadRouteModuleByPath).toHaveBeenCalledWith('/chat');
  });

  it('未指定工作区提供快捷新建会话入口', () => {
    const sessionsResult = setFusionSidebarChatGroups(
      [
        {
          groupKey: getWorkspaceGroupKey(null),
          sessions: [],
          workspaceLabel: UNBOUND_WORKSPACE_LABEL,
          workspacePath: null,
        },
      ],
      [
        {
          groupKey: getWorkspaceGroupKey(null),
          roots: [],
          sessions: [],
          workspaceLabel: UNBOUND_WORKSPACE_LABEL,
          workspacePath: null,
        },
      ],
    );

    renderFusionSidebar('/chat/open-session');

    fireEvent.click(
      screen.getByRole('button', { name: `在 ${UNBOUND_WORKSPACE_LABEL} 中新建会话` }),
    );

    // 未绑定工作区没有 SSH 身份，第二个参数显式为 null（而不是留空让残留绑定存活）。
    expect(sessionsResult.newSession).toHaveBeenCalledWith(null, null);
  });

  it('远端工作区分组「+」把 SSH 连接与路径成对传给新建入口', () => {
    const sessionsResult = setFusionSidebarChatGroups(
      [
        {
          groupKey: getWorkspaceGroupKey('/remote/app', 'ssh-a'),
          sessions: [],
          workspaceLabel: 'app',
          workspacePath: '/remote/app',
          sshConnectionId: 'ssh-a',
        },
      ],
      [
        {
          groupKey: getWorkspaceGroupKey('/remote/app', 'ssh-a'),
          roots: [],
          sessions: [],
          workspaceLabel: 'app',
          workspacePath: '/remote/app',
          sshConnectionId: 'ssh-a',
        },
      ],
    );

    renderFusionSidebar('/chat/open-session');

    fireEvent.click(screen.getByRole('button', { name: '在 app 中新建会话' }));

    // 漏掉连接会让新会话以裸路径落库，丢掉 SSH 绑定。
    expect(sessionsResult.newSession).toHaveBeenCalledWith('/remote/app', 'ssh-a');
  });

  it('远端工作区分组头展示 SSH 连接别名，同名远端目录才分得清', async () => {
    // `useSshConnectionLabels` 只在有登录态时才拉连接列表，否则徽标退化为纯 SSH。
    useAuthStore.setState({ accessToken: 'token-ssh' });
    setFusionSidebarChatGroups(
      [
        {
          groupKey: getWorkspaceGroupKey('/remote/app', MOCK_SSH_CONNECTION_ID),
          sessions: [],
          workspaceLabel: 'app',
          workspacePath: '/remote/app',
          sshConnectionId: MOCK_SSH_CONNECTION_ID,
        },
      ],
      [
        {
          groupKey: getWorkspaceGroupKey('/remote/app', MOCK_SSH_CONNECTION_ID),
          roots: [],
          sessions: [],
          workspaceLabel: 'app',
          workspacePath: '/remote/app',
          sshConnectionId: MOCK_SSH_CONNECTION_ID,
        },
      ],
    );

    renderFusionSidebar('/chat/open-session');

    // 只写 `SSH` 时，同一主机上的多个连接 / 同名远端目录在列表里长得完全一样；
    // 分组头必须把连接名（mock 里是 dev-box）一并展示出来。
    expect(await screen.findByText('SSH · dev-box')).not.toBeNull();
  });

  it('手机档不压缩 SSH 别名（抽屉接近全宽，没有让位压力）', async () => {
    const restoreMatchMedia = installMatchMedia(640);
    useAuthStore.setState({ accessToken: 'token-ssh' });
    const [groups, trees] = createRemoteAppGroups();
    setFusionSidebarChatGroups(groups, trees);

    try {
      renderFusionSidebar('/chat/open-session');
      act(() => {
        useUIStateStore.getState().setLeftSidebarOpen(true);
      });

      const label = await screen.findByText('SSH · dev-box');
      const badge = label.closest('[data-ssh-connection-id]') as HTMLElement;

      // 桌面侧栏最窄 244px，徽标得收到 120px 给分组标题让位；手机档的分组头在
      // 近全宽抽屉里，别名没有让位压力，不该被无谓截断成「SSH · dev…」。
      expect(badge.style.maxWidth).toBe('160px');
    } finally {
      restoreMatchMedia();
    }
  });

  it('选择团队会话时保留 Team 工作台上下文', async () => {
    renderFusionSidebar('/team');

    fireEvent.click(screen.getByRole('button', { name: 'Alpha kickoff' }));

    const signal = useUIStateStore.getState().teamSelectSessionSignal;
    expect(signal?.teamWorkspaceId).toBe('workspace-alpha');
    expect(signal?.sessionId).toBe('team-session-1');
    await waitFor(() => {
      expect(screen.getByTestId('location-probe').textContent).toBe(
        '/team/workspace-alpha?sessionId=team-session-1',
      );
    });
    expect(getFusionSidebarMocks().preloadRouteModuleByPath).toHaveBeenCalledWith('/team');
  });

  it('团队会话行与 chat 会话列表同口径地显示活跃状态文案', () => {
    getFusionSidebarMocks().useTeamSidebarSessions.mockReturnValue({
      error: null,
      loading: false,
      refresh: vi.fn(),
      runtime: null,
      sessions: [],
      workspaces: [],
      workspaceGroups: [
        {
          id: 'workspace-alpha',
          label: 'Alpha Team',
          sessions: [
            {
              id: 'team-session-1',
              stateStatus: 'running',
              teamWorkspaceId: 'workspace-alpha',
              title: 'Alpha kickoff',
              updatedAt: new Date().toISOString(),
              workspacePath: OPENAWORK_PATH,
            },
            {
              id: 'team-session-2',
              stateStatus: 'paused',
              teamWorkspaceId: 'workspace-alpha',
              title: 'Alpha review',
              updatedAt: new Date().toISOString(),
              workspacePath: OPENAWORK_PATH,
            },
          ],
        },
      ],
    });

    renderFusionSidebar('/team');

    expect(screen.getByText('进行中')).not.toBeNull();
    expect(screen.getByText('等待处理')).not.toBeNull();
    expect(screen.getByLabelText('等待处理')).not.toBeNull();
  });

  it('团队没有工作区或会话时仍展示团队分区', () => {
    getFusionSidebarMocks().useTeamSidebarSessions.mockReturnValue({
      error: null,
      loading: false,
      refresh: () => undefined,
      runtime: null,
      sessions: [],
      workspaceGroups: [],
      workspaces: [],
    });

    renderFusionSidebar('/team');

    expect(screen.getByText('暂无团队工作空间')).not.toBeNull();
  });

  it('点击会话行收起 Panel 后，焦点不会残留在 aria-hidden 容器内', () => {
    renderFusionSidebar('/chat/open-session');

    // 将焦点放到 Panel 内的会话按钮上
    const sessionButton = screen.getByRole('button', { name: 'OpenAWork plan' });
    sessionButton.focus();
    expect(document.activeElement).toBe(sessionButton);

    // 通过"收起面板"按钮关闭 Panel（openChatSession 不再关闭 Panel，
    // Panel 收起必须由用户主动点击收起按钮触发）
    fireEvent.click(screen.getByRole('button', { name: '收起面板' }));

    expect(useUIStateStore.getState().leftSidebarOpen).toBe(false);
    const hiddenPanel = document.querySelector('[data-fusion-sidebar-panel="true"]');
    expect(hiddenPanel).not.toBeNull();
    expect(hiddenPanel?.getAttribute('aria-hidden')).toBe('true');
    expect(hiddenPanel?.contains(document.activeElement)).toBe(false);
  });

  it('紧凑视口下通过抽屉承载 Panel，并支持打开后关闭', () => {
    const restoreMatchMedia = installMatchMedia(640);
    prepareFusionSidebarMocks(false);

    try {
      useUIStateStore.setState({ leftSidebarOpen: true });
      renderFusionSidebar('/chat/open-session');

      // 手机端抽屉是模态的：进入紧凑视口后即使持久化值是「展开」也要先收起，
      // 否则一进页面就盖住对话区。
      expect(screen.queryByRole('dialog', { name: '会话侧栏' })).toBeNull();
      // 入口在标题栏（TitlebarTabStrip 的「展开会话侧栏」），**不在**侧栏内部：
      // 侧栏在紧凑视口下宽度为 0 + overflow: hidden，内部任何 fixed 悬浮入口
      // 都会被这个 0 宽容器裁掉，同时还会压住聊天顶栏。
      expect(screen.queryByRole('button', { name: '展开会话侧栏' })).toBeNull();

      act(() => {
        useUIStateStore.getState().setLeftSidebarOpen(true);
      });

      expect(screen.getByRole('dialog', { name: '会话侧栏' })).not.toBeNull();
      expect(screen.getByRole('button', { name: '关闭会话侧栏' })).not.toBeNull();

      fireEvent.click(screen.getByRole('button', { name: '关闭会话侧栏' }));

      expect(screen.queryByRole('dialog', { name: '会话侧栏' })).toBeNull();
    } finally {
      restoreMatchMedia();
    }
  });

  it('紧凑视口下点选会话后收起抽屉（模态不应继续盖住刚切换到的会话）', () => {
    const restoreMatchMedia = installMatchMedia(640);
    prepareFusionSidebarMocks(true);

    try {
      renderFusionSidebar('/chat/open-session');

      act(() => {
        useUIStateStore.getState().setLeftSidebarOpen(true);
      });

      expect(screen.getByRole('dialog', { name: '会话侧栏' })).not.toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Market roadmap' }));

      expect(useUIStateStore.getState().leftSidebarOpen).toBe(false);
      expect(screen.queryByRole('dialog', { name: '会话侧栏' })).toBeNull();
    } finally {
      restoreMatchMedia();
    }
  });

  it('搜索态只渲染命中分组，计数使用命中数', () => {
    const hitSession = createSession('open-session', 'OpenAWork plan', OPENAWORK_PATH);
    const missedSession = createSession('market-session', 'Market roadmap', MARKET_PATH);
    const unfilteredGroups: WorkspaceSessionGroup<Session>[] = [
      {
        groupKey: getWorkspaceGroupKey(OPENAWORK_PATH),
        sessions: [hitSession],
        workspaceLabel: 'OpenAWork',
        workspacePath: OPENAWORK_PATH,
      },
      {
        groupKey: getWorkspaceGroupKey(MARKET_PATH),
        sessions: [missedSession],
        workspaceLabel: 'MarketAgent',
        workspacePath: MARKET_PATH,
      },
    ];
    const filteredTrees: WorkspaceSessionTreeGroup<Session>[] = [
      {
        groupKey: getWorkspaceGroupKey(OPENAWORK_PATH),
        roots: [{ children: [], session: hitSession }],
        sessions: [hitSession],
        workspaceLabel: 'OpenAWork',
        workspacePath: OPENAWORK_PATH,
      },
    ];

    setFusionSidebarChatGroups(unfilteredGroups, filteredTrees, { sessionSearch: 'plan' });

    renderFusionSidebar('/chat/open-session');

    expect(
      document.getElementById(`fusion-session-group-${encodeURIComponent(OPENAWORK_PATH)}`),
    ).not.toBeNull();
    expect(
      document.getElementById(`fusion-session-group-${encodeURIComponent(MARKET_PATH)}`),
    ).toBeNull();
    expect(screen.queryByRole('button', { name: 'Market roadmap' })).toBeNull();
    expect(screen.getByTitle('匹配 1 个会话')).not.toBeNull();
  });

  it('首次加载且无数据时展示骨架行', () => {
    setFusionSidebarChatGroups([], [], { isLoadingSessions: true });

    renderFusionSidebar('/chat/open-session');

    expect(document.querySelector('.sidebar-skeleton')).not.toBeNull();
    expect(screen.queryByText('暂无会话')).toBeNull();
  });

  it('加载失败时展示错误态并可重试', () => {
    const sessionsResult = setFusionSidebarChatGroups([], [], {
      sessionsError: '会话列表加载失败',
    });

    renderFusionSidebar('/chat/open-session');

    expect(screen.getByText('会话列表加载失败')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));

    expect(sessionsResult.fetchSessions).toHaveBeenCalledTimes(1);
  });

  it('无会话时展示空态与新建入口', () => {
    setFusionSidebarChatGroups([], []);

    renderFusionSidebar('/chat/open-session');

    expect(screen.getByText('暂无会话')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '立即新建' }));

    expect(useUIStateStore.getState().chatView).toBe('home');
  });

  it('工作区分组按钮暴露 aria-expanded 与可用的 aria-controls 目标', () => {
    renderFusionSidebar('/chat/open-session');

    const bodyId = `fusion-session-group-${encodeURIComponent(OPENAWORK_PATH)}`;
    expect(document.getElementById(bodyId)).not.toBeNull();

    const toggle = document.querySelector(`[aria-controls="${bodyId}"]`);
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
  });

  it('右键工作区分组可删除工作区及其全部会话', async () => {
    const deleteSession = vi.fn(async (_sessionId: string) => true);
    const session = createSession('open-session', 'OpenAWork plan', OPENAWORK_PATH);
    const groupKey = getWorkspaceGroupKey(OPENAWORK_PATH);
    setFusionSidebarChatGroups(
      [
        {
          groupKey,
          sessions: [session],
          workspaceLabel: 'OpenAWork',
          workspacePath: OPENAWORK_PATH,
        },
      ],
      [
        {
          groupKey,
          roots: [{ children: [], session }],
          sessions: [session],
          workspaceLabel: 'OpenAWork',
          workspacePath: OPENAWORK_PATH,
        },
      ],
      {
        quickDeleteSession: deleteSession,
        workspaceSessionIdsByGroupKey: new Map([[groupKey, [session.id]]]),
      },
    );

    renderFusionSidebar('/chat/open-session');

    const bodyId = `fusion-session-group-${encodeURIComponent(groupKey)}`;
    const toggle = document.querySelector(`[aria-controls="${bodyId}"]`);
    expect(toggle).not.toBeNull();
    fireEvent.contextMenu(toggle as Element);

    // 文案必须点明「会连同会话一起删除」：只写「移除工作区」的话，用户点下去
    // 不知道会话会不会跟着没。
    fireEvent.click(screen.getByRole('button', { name: '删除工作区及 1 个会话' }));

    const dialog = screen.getByRole('dialog', { name: '确认删除工作区' });
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('受影响会话');

    fireEvent.click(screen.getByRole('button', { name: '确认删除全部' }));

    // 级联：先用静默单条删除（避免逐条 toast），全部成功后才摘工作区。
    await waitFor(() =>
      expect(deleteSession).toHaveBeenCalledWith('open-session', { suppressToast: true }),
    );
    await waitFor(() =>
      expect(
        useUIStateStore
          .getState()
          .savedWorkspaces.some((workspace) => workspace.workspacePath === OPENAWORK_PATH),
      ).toBe(false),
    );
  });

  it('默认只渲染昨天到今天的会话，更早的会话收进按钮后按批放出', () => {
    const recent = createSession('recent', 'Recent session', OPENAWORK_PATH);
    const olderSessions = Array.from({ length: 12 }, (_value, index) => ({
      ...createSession(`older-${index}`, `Older session ${index}`, OPENAWORK_PATH),
      // 3 天前起逐条更早：全部落在「昨天到今天」窗口之外。
      updated_at: new Date(Date.now() - (3 + index) * 86_400_000).toISOString(),
    }));
    const allSessions = [recent, ...olderSessions];

    setFusionSidebarChatGroups(
      [
        {
          groupKey: getWorkspaceGroupKey(OPENAWORK_PATH),
          sessions: allSessions,
          workspaceLabel: 'OpenAWork',
          workspacePath: OPENAWORK_PATH,
        },
      ],
      [
        {
          groupKey: getWorkspaceGroupKey(OPENAWORK_PATH),
          roots: allSessions.map((session) => ({ children: [], session })),
          sessions: allSessions,
          workspaceLabel: 'OpenAWork',
          workspacePath: OPENAWORK_PATH,
        },
      ],
    );

    renderFusionSidebar('/chat/open-session');

    // 默认不渲染任何历史会话。
    expect(screen.queryByRole('button', { name: 'Older session 0' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Recent session' })).not.toBeNull();

    // 点一次只放出 10 条（不是一次性铺满 12 条）。
    fireEvent.click(screen.getByRole('button', { name: /显示更早的 10 条会话/ }));
    expect(screen.getByRole('button', { name: 'Older session 0' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Older session 9' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Older session 10' })).toBeNull();

    // 再点一次放完剩余 2 条，按钮随之消失。
    fireEvent.click(screen.getByRole('button', { name: /显示更早的 2 条会话/ }));
    expect(screen.getByRole('button', { name: 'Older session 11' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: /显示更早的/ })).toBeNull();
  });

  it('搜索态不受时间窗口限制，历史会话也能被搜到', () => {
    const oldSession = {
      ...createSession('old-session', 'Ancient plan', OPENAWORK_PATH),
      updated_at: new Date(Date.now() - 40 * 86_400_000).toISOString(),
    };

    setFusionSidebarChatGroups(
      [
        {
          groupKey: getWorkspaceGroupKey(OPENAWORK_PATH),
          sessions: [oldSession],
          workspaceLabel: 'OpenAWork',
          workspacePath: OPENAWORK_PATH,
        },
      ],
      [
        {
          groupKey: getWorkspaceGroupKey(OPENAWORK_PATH),
          roots: [{ children: [], session: oldSession }],
          sessions: [oldSession],
          workspaceLabel: 'OpenAWork',
          workspacePath: OPENAWORK_PATH,
        },
      ],
      { sessionSearch: 'ancient' },
    );

    renderFusionSidebar('/chat/open-session');

    expect(screen.getByRole('button', { name: 'Ancient plan' })).not.toBeNull();
  });

  it('拖拽侧栏手柄调整宽度并持久化到 store', () => {
    installPointerCaptureStubs();
    useUIStateStore.setState({ sidebarPanelWidth: 288 });

    renderFusionSidebar('/chat/open-session');

    const handle = screen.getByRole('separator', { name: '调整会话侧栏宽度' });
    fireEvent.pointerDown(handle, { button: 0, clientX: 300, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 360, pointerId: 1 });
    fireEvent.pointerUp(handle, { clientX: 360, pointerId: 1 });

    expect(useUIStateStore.getState().sidebarPanelWidth).toBe(348);
  });
});
