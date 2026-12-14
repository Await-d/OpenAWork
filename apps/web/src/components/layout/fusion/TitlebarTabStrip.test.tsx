// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router';
import { TitlebarTabStrip } from './TitlebarTabStrip.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { writeWorkspaceAlias } from '../../../utils/workspace-alias.js';
import { ACTIVE_TAB_SCROLL_MARGIN_PX } from './use-scroll-active-titlebar-tab.js';
import {
  installTabScrollLayout,
  installTrackedScrollLeft,
} from './titlebar-tab-scroll.test-utils.js';

const OPENAWORK_PATH = '/home/await/project/OpenAWork';

const tauriWindowControls = vi.hoisted(() => ({
  close: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  minimize: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  toggleMaximize: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));

const sessionFixtures = vi.hoisted(() => ({
  firstTitle: 'Chat 会话一',
  secondTitle: 'Chat 会话二',
  firstTurnStatus: null as 'completed' | 'cancelled' | 'error' | null,
  firstStateStatus: 'idle' as 'idle' | 'running' | 'paused',
}));

const newSessionMock = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => tauriWindowControls,
}));

vi.mock('../../../hooks/workspace/useSessions.js', () => ({
  useSessions: () => ({
    sessions: [
      {
        id: 'chat-session-1',
        title: sessionFixtures.firstTitle,
        workspacePath: null,
        state_status: sessionFixtures.firstStateStatus,
        last_turn_status: sessionFixtures.firstTurnStatus,
      },
      { id: 'chat-session-2', title: sessionFixtures.secondTitle, workspacePath: null },
    ],
    groupedSessions: [],
    groupedSessionTrees: [],
    sessionCountByWorkspace: new Map(),
    collapsedGroups: new Set(),
    toggleGroupCollapsed: vi.fn(),
    renamingSessionId: null,
    renameValue: '',
    setRenameValue: vi.fn(),
    hoveredSessionId: null,
    setHoveredSessionId: vi.fn(),
    isDeletingSession: () => false,
    sessionSearch: '',
    setSessionSearch: vi.fn(),
    startRename: vi.fn(),
    commitRename: vi.fn(),
    newSession: newSessionMock,
    quickDeleteSession: vi.fn(),
    quickExportSession: vi.fn(),
  }),
}));

function resetUiState(): void {
  localStorage.clear();
  useUIStateStore.setState({
    activeTabId: null,
    closedSessionTabIds: [],
    lastChatPath: null,
    selectedWorkspacePath: OPENAWORK_PATH,
    tabs: [],
    workbenchLayoutMode: 'fusion',
  });
}

describe('TitlebarTabStrip — 手机档会话侧栏入口', () => {
  it('紧凑视口在标题栏渲染侧栏开关，点击切换 leftSidebarOpen', () => {
    const restoreMatchMedia = installMatchMedia(640);

    try {
      resetUiState();
      useUIStateStore.setState({ leftSidebarOpen: true });
      renderTitlebar('/chat/chat-session-1');

      const collapseButton = screen.getByRole('button', { name: '收起会话侧栏' });
      expect(collapseButton.getAttribute('aria-pressed')).toBe('true');
      expect(collapseButton.closest('.titlebar-tab-strip')).not.toBeNull();

      fireEvent.click(collapseButton);

      expect(useUIStateStore.getState().leftSidebarOpen).toBe(false);
      expect(screen.getByRole('button', { name: '展开会话侧栏' })).not.toBeNull();
    } finally {
      restoreMatchMedia();
    }
  });

  it('桌面视口不渲染侧栏开关（Rail 常驻，不需要抽屉入口）', () => {
    const restoreMatchMedia = installMatchMedia(1280);

    try {
      resetUiState();
      renderTitlebar('/chat/chat-session-1');

      expect(screen.queryByRole('button', { name: /会话侧栏/ })).toBeNull();
    } finally {
      restoreMatchMedia();
    }
  });
});

describe('TitlebarTabStrip — 标签区与右侧工具簇分组', () => {
  it('有标签时在标签区与齿轮之间渲染分组线', () => {
    resetUiState();
    useUIStateStore.getState().addSessionTab('chat-session-1', 'Chat 会话一');

    const { container } = renderTitlebar('/chat/chat-session-1');

    const toolsMenu = screen
      .getByRole('button', { name: '工具菜单' })
      .closest('.titlebar-tab-strip__global-actions');

    expect(toolsMenu).not.toBeNull();
    // 标签列表是横向滚动的裁剪容器：宽度不够时最后一个标签会被硬切在容器边缘，
    // 与齿轮只隔 8px，读起来就是「齿轮压住了标签」。齿轮左边必须有一条分组线。
    expect(toolsMenu?.previousElementSibling?.className).toContain('titlebar-tab-strip__divider');
    expect(toolsMenu?.previousElementSibling?.getAttribute('aria-hidden')).toBe('true');

    // 左侧「首页 | 标签」+ 右侧「标签 | 工具」共两条，缺一条就说明分组被拆掉了。
    expect(container.querySelectorAll('.titlebar-tab-strip__divider').length).toBe(2);
  });
});

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-probe">{`${location.pathname}${location.search}`}</div>;
}

function titlebarTree(initialPath: string) {
  return (
    <MemoryRouter initialEntries={[initialPath]}>
      <TitlebarTabStrip />
      <LocationProbe />
    </MemoryRouter>
  );
}

function renderTitlebar(initialPath: string) {
  return render(titlebarTree(initialPath));
}

function installDesktopRuntime(platform: string, userAgent: string): () => void {
  const isTauriDescriptor = Object.getOwnPropertyDescriptor(window, 'isTauri');
  const platformDescriptor = Object.getOwnPropertyDescriptor(navigator, 'platform');
  const userAgentDescriptor = Object.getOwnPropertyDescriptor(navigator, 'userAgent');

  Object.defineProperty(window, 'isTauri', {
    configurable: true,
    writable: true,
    value: true,
  });
  Object.defineProperty(navigator, 'platform', {
    configurable: true,
    value: platform,
  });
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: userAgent,
  });

  return () => {
    if (isTauriDescriptor) {
      Object.defineProperty(window, 'isTauri', isTauriDescriptor);
    } else {
      delete (window as Window & { isTauri?: boolean }).isTauri;
    }

    if (platformDescriptor) {
      Object.defineProperty(navigator, 'platform', platformDescriptor);
    }

    if (userAgentDescriptor) {
      Object.defineProperty(navigator, 'userAgent', userAgentDescriptor);
    }
  };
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
  resetUiState();
  sessionFixtures.firstTitle = 'Chat 会话一';
  sessionFixtures.secondTitle = 'Chat 会话二';
  sessionFixtures.firstTurnStatus = null;
  sessionFixtures.firstStateStatus = 'idle';
  newSessionMock.mockClear();
  tauriWindowControls.close.mockClear();
  tauriWindowControls.minimize.mockClear();
  tauriWindowControls.toggleMaximize.mockClear();
});

afterEach(() => {
  cleanup();
  resetUiState();
});

describe('TitlebarTabStrip', () => {
  it('在 Team workspace 路由下展示 Team 层级摘要并隐藏 Chat 会话标签', () => {
    useUIStateStore.getState().addSessionTab('chat-session-1', 'Chat 会话一');

    renderTitlebar('/team/workspace-alpha?sessionId=team-session-1');

    expect(screen.getByLabelText('Team 工作台层级').textContent).toContain('workspace-alpha');
    expect(screen.getByLabelText('Team 页面内导航提示').textContent).toContain(
      '会话与文件在页内切换',
    );
    expect(screen.queryByLabelText('Team 工作区分区')).toBeNull();
    expect(screen.queryByText('文件树')).toBeNull();
    expect(screen.queryByText('治理')).toBeNull();
    expect(screen.queryByRole('tablist', { name: 'Chat 会话标签' })).toBeNull();
    expect(screen.queryByText('Chat 会话一')).toBeNull();
    expect(screen.getByRole('button', { name: '首页' })).not.toBeNull();
    expect(screen.getByRole('button', { name: '工具菜单' })).not.toBeNull();
  });

  it('在窄屏 Team 路由下把全局模式与 Team 上下文拆成两层', () => {
    const restoreMatchMedia = installMatchMedia(375);
    try {
      useUIStateStore.getState().addSessionTab('chat-session-1', 'Chat 会话一');

      renderTitlebar('/team/workspace-alpha');

      expect(screen.getByLabelText('全局工作台控制')).not.toBeNull();
      expect(screen.getByLabelText('Team 工作台上下文')).not.toBeNull();
      expect(screen.getByLabelText('Team 工作台层级').textContent).toContain('worksp…');
      expect(screen.getByRole('button', { name: '首页' })).not.toBeNull();
      expect(screen.queryByRole('tablist', { name: 'Chat 会话标签' })).toBeNull();
      expect(screen.queryByRole('button', { name: '工具菜单' })).not.toBeNull();
    } finally {
      restoreMatchMedia();
    }
  });

  it('从 Team 顶部首页按钮回到 Chat 首页', () => {
    useUIStateStore.setState({ lastChatPath: '/chat/chat-session-2' });

    renderTitlebar('/team/workspace-alpha');

    fireEvent.click(screen.getByRole('button', { name: '首页' }));

    expect(screen.getByTestId('location-probe').textContent).toBe('/chat');
  });

  it('标题栏首页位展示系统品牌 Logo', () => {
    renderTitlebar('/chat');

    const homeSlot = document.querySelector('.titlebar-tab-strip__home-slot');
    const homeButton = screen.getByRole('button', { name: '首页' });

    expect(homeSlot?.contains(homeButton)).toBe(true);
    expect(homeButton.getAttribute('title')).toBe('OpenAWork · 返回首页');
    expect(homeButton.querySelector('[data-testid="brand-logo"]')).not.toBeNull();
  });

  it('标题栏左侧展示当前项目名，重命名别名后实时刷新', () => {
    renderTitlebar('/chat');

    const projectLabel = () => document.querySelector('.titlebar-tab-strip__project-name');

    expect(projectLabel()?.textContent).toBe('OpenAWork');
    expect(projectLabel()?.getAttribute('title')).toBe(OPENAWORK_PATH);

    act(() => {
      writeWorkspaceAlias(OPENAWORK_PATH, '我的项目');
    });

    expect(projectLabel()?.textContent).toBe('我的项目');
  });

  it('未选择项目时不渲染项目名占位', () => {
    useUIStateStore.setState({ selectedWorkspacePath: null });

    renderTitlebar('/chat');

    expect(document.querySelector('.titlebar-tab-strip__project-name')).toBeNull();
  });

  it('在 Chat 路由下保留会话标签，并常驻展示当前布局入口', () => {
    useUIStateStore.getState().addSessionTab('chat-session-1', 'Chat 会话一');

    renderTitlebar('/chat/chat-session-1');

    expect(screen.getByRole('tablist', { name: 'Chat 会话标签' })).not.toBeNull();
    expect(screen.getByText('Chat 会话一')).not.toBeNull();
    expect(screen.getByRole('button', { name: '工具菜单' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: '新建会话' })).toBeNull();
  });

  it('Ctrl+T 新建会话走统一 newSession 入口', () => {
    renderTitlebar('/chat/chat-session-1');

    fireEvent.keyDown(window, { ctrlKey: true, key: 't' });

    expect(newSessionMock).toHaveBeenCalledTimes(1);
  });

  it('会规范化会话标题首尾空白且不会触发循环更新', () => {
    sessionFixtures.firstTitle = ' Chat 会话一 ';
    useUIStateStore.getState().addSessionTab('chat-session-1', 'Chat 会话一');

    expect(() => renderTitlebar('/chat/chat-session-1')).not.toThrow();

    const sessionTab = useUIStateStore
      .getState()
      .tabs.find((tab) => tab.sessionId === 'chat-session-1');
    expect(sessionTab?.title).toBe('Chat 会话一');
  });

  it('关闭当前激活的会话标签后不会被路由同步 effect 重新加回', async () => {
    useUIStateStore.getState().addSessionTab('chat-session-1', 'Chat 会话一');
    useUIStateStore.getState().addSessionTab('chat-session-2', 'Chat 会话二');
    useUIStateStore
      .getState()
      .selectTab(
        useUIStateStore.getState().tabs.find((tab) => tab.sessionId === 'chat-session-1')!.id,
      );

    renderTitlebar('/chat/chat-session-1');

    fireEvent.click(screen.getAllByRole('button', { name: '关闭标签' })[0]!);

    await waitFor(() => {
      expect(screen.getByTestId('location-probe').textContent).toBe('/chat/chat-session-2');
    });

    const tabs = useUIStateStore.getState().tabs;
    expect(tabs).toHaveLength(1);
    expect(tabs[0]!.sessionId).toBe('chat-session-2');
  });

  it('在工具菜单中仍可切换 classic/fusion 布局', () => {
    useUIStateStore.getState().addSessionTab('chat-session-1', 'Chat 会话一');

    renderTitlebar('/chat/chat-session-1');

    fireEvent.click(screen.getByRole('button', { name: '工具菜单' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /经典/ }));

    expect(useUIStateStore.getState().workbenchLayoutMode).toBe('classic');
  });

  it('右键会话标签打开快捷菜单并支持关闭其他标签', async () => {
    const firstTabId = useUIStateStore.getState().addSessionTab('chat-session-1', 'Chat 会话一');
    useUIStateStore.getState().addSessionTab('chat-session-2', 'Chat 会话二');
    useUIStateStore.getState().selectTab(firstTabId);

    renderTitlebar('/chat/chat-session-1');

    fireEvent.contextMenu(screen.getByText('Chat 会话一'));

    expect(screen.getByRole('menu', { name: '标签操作菜单' })).not.toBeNull();

    fireEvent.click(screen.getByRole('menuitem', { name: '关闭其他标签' }));

    await waitFor(() => {
      expect(useUIStateStore.getState().tabs).toHaveLength(1);
    });
    expect(useUIStateStore.getState().tabs[0]?.sessionId).toBe('chat-session-1');
    expect(screen.queryByRole('menu', { name: '标签操作菜单' })).toBeNull();
  });

  it('会话被删除联动关闭顶部标签，且路由未切走时不会重建', async () => {
    useUIStateStore.getState().addSessionTab('chat-session-1', 'Chat 会话一');

    renderTitlebar('/chat/chat-session-1');
    expect(screen.getByText('Chat 会话一')).not.toBeNull();

    // 会话列表删除会话时通过 store 联动关闭顶部标签。
    act(() => {
      useUIStateStore.getState().closeSessionTabs(['chat-session-1']);
    });

    await waitFor(() => {
      expect(useUIStateStore.getState().tabs).toHaveLength(0);
    });
    expect(screen.queryByText('Chat 会话一')).toBeNull();
    expect(useUIStateStore.getState().closedSessionTabIds).toEqual(['chat-session-1']);

    // 路由离开被删除会话（回到首页）后放行标记，避免长期压制同名会话。
    fireEvent.click(screen.getByRole('button', { name: '首页' }));

    await waitFor(() => {
      expect(useUIStateStore.getState().closedSessionTabIds).toEqual([]);
    });
    expect(useUIStateStore.getState().tabs).toHaveLength(0);
  });

  it('仅在 macOS Tauri 环境下展示交通灯并触发窗口控制', async () => {
    const restoreDesktopRuntime = installDesktopRuntime('MacIntel', 'Mozilla/5.0 (Macintosh)');

    try {
      renderTitlebar('/chat');

      expect(screen.getByLabelText('窗口控制')).not.toBeNull();

      fireEvent.click(screen.getByRole('button', { name: '最小化窗口' }));
      await waitFor(() => {
        expect(tauriWindowControls.minimize).toHaveBeenCalledTimes(1);
      });

      fireEvent.click(screen.getByRole('button', { name: '切换窗口最大化' }));
      await waitFor(() => {
        expect(tauriWindowControls.toggleMaximize).toHaveBeenCalledTimes(1);
      });

      fireEvent.click(screen.getByRole('button', { name: '关闭窗口' }));
      await waitFor(() => {
        expect(tauriWindowControls.close).toHaveBeenCalledTimes(1);
      });
    } finally {
      restoreDesktopRuntime();
    }
  });

  it('在普通 Web 环境下隐藏交通灯', () => {
    renderTitlebar('/chat');

    expect(screen.queryByLabelText('窗口控制')).toBeNull();
  });

  it('切换会话时把激活标签自动滚进标签栏可视区', () => {
    const firstTabId = useUIStateStore.getState().addSessionTab('chat-session-1', 'Chat 会话一');
    const secondTabId = useUIStateStore.getState().addSessionTab('chat-session-2', 'Chat 会话二');
    useUIStateStore.getState().selectTab(firstTabId);

    const scroll = installTrackedScrollLeft();
    const restoreLayout = installTabScrollLayout(
      { left: 0, right: 200 },
      {
        [firstTabId]: { left: 0, right: 100 },
        [secondTabId]: { left: 220, right: 320 },
      },
      () => scroll.read(),
    );

    try {
      renderTitlebar('/chat/chat-session-1');

      // 激活的第一个标签本来就在可视区内：不该动滚动位置。
      expect(scroll.read()).toBe(0);

      fireEvent.click(screen.getByText('Chat 会话二'));

      // 只写一次：不能被路由同步的那一帧抢回旧标签、再把滚动拉回去。
      expect(scroll.history()).toEqual([120 + ACTIVE_TAB_SCROLL_MARGIN_PX]);
      expect(scroll.read()).toBe(120 + ACTIVE_TAB_SCROLL_MARGIN_PX);
    } finally {
      restoreLayout();
      scroll.restore();
    }
  });
});

describe('TitlebarTabStrip — 标签标题跟随会话数据', () => {
  it('非激活标签的标题随会话列表刷新，而不是停在创建时', () => {
    useUIStateStore.getState().addSessionTab('chat-session-1', '会话 chat-ses');
    useUIStateStore.getState().addSessionTab('chat-session-2', 'Chat 会话二');

    // 路由停在会话二：会话一是一条非激活标签。
    const view = renderTitlebar('/chat/chat-session-2');
    expect(screen.getByText('Chat 会话一')).not.toBeNull();

    // 会话一在后台被网关生成 / 改名为新标题（会话列表刷新），路由没动。
    sessionFixtures.firstTitle = '网关生成的标题';
    view.rerender(titlebarTree('/chat/chat-session-2'));

    expect(screen.getByText('网关生成的标题')).not.toBeNull();
    expect(screen.queryByText('Chat 会话一')).toBeNull();
  });
});

describe('TitlebarTabStrip — 标签状态与会话列表同源', () => {
  it('上一轮失败的标签给出「上次运行失败」标识（与侧栏红点同一个来源）', () => {
    sessionFixtures.firstTurnStatus = 'error';
    useUIStateStore.getState().addSessionTab('chat-session-1', 'Chat 会话一');

    renderTitlebar('/chat/chat-session-1');

    // `state_status` 失败后已回落到 idle：只靠它的话「刚炸过」与「一直空闲」同形。
    // 侧栏 `SessionRowIcon` 早就在读 `last_turn_status`，顶栏必须跟上。
    expect(screen.getByLabelText('上次运行失败')).not.toBeNull();
  });

  it('运行中时失败标识让位给运行态，不叠加两个状态点', () => {
    sessionFixtures.firstTurnStatus = 'error';
    sessionFixtures.firstStateStatus = 'running';
    useUIStateStore.getState().addSessionTab('chat-session-1', 'Chat 会话一');

    renderTitlebar('/chat/chat-session-1');

    expect(screen.getByLabelText('运行中')).not.toBeNull();
    expect(screen.queryByLabelText('上次运行失败')).toBeNull();
  });

  it('置顶不会吞掉运行态（图钉与状态是正交的两件事）', () => {
    sessionFixtures.firstStateStatus = 'running';
    useUIStateStore.setState({ pinnedSessions: ['chat-session-1'] });
    useUIStateStore.getState().addSessionTab('chat-session-1', 'Chat 会话一');

    renderTitlebar('/chat/chat-session-1');

    expect(screen.getByLabelText('已固定 · 运行中')).not.toBeNull();
  });
});
