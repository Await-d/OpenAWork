import { render } from '@testing-library/react';
import { vi, type Mock } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router';
import type { Session } from '../../../hooks/workspace/useSessions.js';
import type {
  TeamSidebarSession,
  TeamWorkspaceGroup,
  UseTeamSidebarSessionsResult,
} from '../../../hooks/workspace/useTeamSidebarSessions.js';
import type {
  WorkspaceSessionGroup,
  WorkspaceSessionTreeGroup,
} from '../../../utils/session/session-grouping.js';
import { getWorkspaceGroupKey } from '../../../utils/session/session-grouping.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { FusionSidebar } from './FusionSidebar.js';

export const OPENAWORK_PATH = '/home/await/project/OpenAWork';
export const MARKET_PATH = '/home/await/project/MarketAgent';

/** 「加载更早的会话」的作用域：一个工作区分组（与 useSessions 的 `SessionLoadMoreScope` 同形）。 */
interface FusionSidebarLoadMoreScope {
  readonly workspacePath: string | null;
  readonly sshConnectionId?: string | null;
}

interface FusionSidebarSessionsResult {
  readonly collapsedGroups: Set<string>;
  readonly commitRename: (sessionId: string) => Promise<void>;
  readonly exportSessionAsJson: (sessionId: string) => Promise<void>;
  readonly exportSessionAsMarkdown: (sessionId: string) => Promise<void>;
  readonly fetchSessions: () => Promise<void>;
  /**
   * 分组级「从服务端加载更早的会话」的入口判据（见 useSessions 的 `hasMoreSessionsFor`）。
   *
   * 侧栏在渲染每个工作区分组时**直接调用**它，缺字段会让整个 Panel 渲染抛
   * `hasMoreSessionsFor is not a function`——列表级 `hasMoreSessions` 不够用，
   * 那条路径只覆盖手机端整列表按钮。
   */
  readonly hasMoreSessionsFor: (scope: FusionSidebarLoadMoreScope) => boolean;
  readonly isLoadingMoreSessionsFor: (scope: FusionSidebarLoadMoreScope) => boolean;
  readonly isLoadingMoreSessions: boolean;
  readonly loadMoreSessions: (scope?: FusionSidebarLoadMoreScope) => Promise<void>;
  readonly groupedSessionTrees: WorkspaceSessionTreeGroup<Session>[];
  readonly groupedSessions: WorkspaceSessionGroup<Session>[];
  readonly sessionTreeGroups: WorkspaceSessionTreeGroup<Session>[];
  readonly hoveredSessionId: string | null;
  readonly isDeletingSession: (sessionId: string) => boolean;
  readonly isLoadingSessions: boolean;
  readonly sessionsError: string | null;
  readonly newSession: (
    workspacePath?: string | null,
    parentSessionId?: string | null,
  ) => Promise<void>;
  readonly quickDeleteSession: (sessionId: string) => Promise<boolean>;
  readonly quickExportSession: (sessionId: string) => Promise<void>;
  readonly renameValue: string;
  readonly renamingSessionId: string | null;
  readonly sessionCountByWorkspace: Map<string, number>;
  /**
   * 各分组下的全部会话 id（删除工作区时的级联目标）。
   *
   * 必须与真实 `useSessions` 返回值同名同形态：侧栏在渲染分组右键菜单时
   * 直接读它，缺字段会让「右键 → 删除工作区」在测试里直接抛错。
   */
  readonly workspaceSessionIdsByGroupKey: Map<string, string[]>;
  readonly sessionSearch: string;
  readonly sessions: Session[];
  readonly setHoveredSessionId: (sessionId: string | null) => void;
  readonly setRenameValue: (value: string) => void;
  readonly setSessionSearch: (value: string) => void;
  readonly startRename: (session: Session) => void;
  readonly toggleGroupCollapsed: (key: string) => void;
}

interface FusionSidebarWorkspaceClientStub {
  readonly createDirectory: Mock<(...args: unknown[]) => Promise<void>>;
  readonly fetchTreeResult: () => Promise<{ ok: true; nodes: never[] }>;
  readonly listRootsResult: () => Promise<{ ok: true; roots: string[] }>;
  /** 会话工作区绑定：**新建工作区**的回归断言点（创建入口不得调用它）。 */
  readonly setSessionWorkspace: Mock<(...args: unknown[]) => Promise<void>>;
  readonly validatePath: () => Promise<{ valid: true; path: string }>;
}

interface FusionSidebarSshClientStub {
  /** 会话↔连接绑定：**新建远端工作区**的回归断言点。 */
  readonly bind: Mock<(...args: unknown[]) => Promise<void>>;
  readonly list: Mock<() => Promise<FusionSidebarSshConnectionFixture[]>>;
  readonly listFiles: Mock<() => Promise<never[]>>;
  readonly mkdir: Mock<(...args: unknown[]) => Promise<void>>;
}

interface FusionSidebarSessionsClientStub {
  /** 会话元数据写入：远端绑定的另一半，创建入口同样不得触达。 */
  readonly updateMetadata: Mock<(...args: unknown[]) => Promise<void>>;
}

interface FusionSidebarSshConnectionFixture {
  readonly host: string;
  readonly id: string;
  readonly name: string;
  readonly port: number;
  readonly status: 'connected';
  readonly username: string;
}

interface FusionSidebarMocks {
  readonly createWorkspaceClient: Mock<() => FusionSidebarWorkspaceClientStub>;
  /** SSH 客户端：头部选择器的 SSH 来源要用它拉连接列表 / 建连/ 绑远端目录。 */
  readonly createSshClient: Mock<() => FusionSidebarSshClientStub>;
  readonly createSessionsClient: Mock<() => FusionSidebarSessionsClientStub>;
  readonly preloadRouteModuleByPath: Mock<() => void>;
  readonly sessionsClientStub: FusionSidebarSessionsClientStub;
  readonly sshClientStub: FusionSidebarSshClientStub;
  readonly useSessions: Mock<() => FusionSidebarSessionsResult>;
  readonly useTeamSidebarSessions: Mock<() => UseTeamSidebarSessionsResult>;
  readonly workspaceClientStub: FusionSidebarWorkspaceClientStub;
}

/** 与 OPENAWORK_PATH 同值的字面量：vi.hoisted 不能引用模块级常量。 */
const MOCK_WORKSPACE_ROOT = '/home/await/project/OpenAWork';
/** SSH 来源唯一预置连接：远端 create / select / 分组头徽标的断言都以它的 id 为身份。 */
export const MOCK_SSH_CONNECTION_ID = 'ssh-conn-1';

/**
 * 三个网关客户端都返回**稳定的 stub 单例**：`createXxxClient()` 每次调用都造新对象
 * 的话，测试拿到的方法引用与代码实际调用的是两份，`toHaveBeenCalled` 永远为假。
 *
 * 「新建工作区不得改会话绑定」的回归断言全部落在
 * `setSessionWorkspace` / `updateMetadata` / `bind` 这三个 spy 上，因此它们不能被
 * 省成空对象——空对象只会让误调用变成 TypeError，测试失败原因指向"方法不存在"
 * 而不是"越界绑定了会话"。
 */
const fusionSidebarMocks = vi.hoisted((): FusionSidebarMocks => {
  const workspaceClientStub: FusionSidebarWorkspaceClientStub = {
    // 工作区选择弹窗打开即拉根目录与目录树；返回空对象会让弹窗一直停在 busy，
    // 「使用 SSH 远端目录」等按钮被禁用，集成测试就点不动了。
    listRootsResult: async () => ({ ok: true, roots: [MOCK_WORKSPACE_ROOT] }),
    fetchTreeResult: async () => ({ ok: true, nodes: [] }),
    createDirectory: vi.fn(async () => undefined),
    setSessionWorkspace: vi.fn(async () => undefined),
    validatePath: async () => ({ valid: true, path: MOCK_WORKSPACE_ROOT }),
  };
  const sshClientStub: FusionSidebarSshClientStub = {
    bind: vi.fn(async () => undefined),
    list: vi.fn(async () => [
      {
        host: '10.0.0.9',
        id: MOCK_SSH_CONNECTION_ID,
        name: 'dev-box',
        port: 22,
        status: 'connected',
        username: 'deploy',
      },
    ]),
    listFiles: vi.fn(async () => []),
    mkdir: vi.fn(async () => undefined),
  };
  const sessionsClientStub: FusionSidebarSessionsClientStub = {
    updateMetadata: vi.fn(async () => undefined),
  };

  return {
    createWorkspaceClient: vi.fn(() => workspaceClientStub),
    createSshClient: vi.fn(() => sshClientStub),
    createSessionsClient: vi.fn(() => sessionsClientStub),
    preloadRouteModuleByPath: vi.fn<() => void>(),
    sessionsClientStub,
    sshClientStub,
    useSessions: vi.fn<() => FusionSidebarSessionsResult>(),
    useTeamSidebarSessions: vi.fn<() => UseTeamSidebarSessionsResult>(),
    workspaceClientStub,
  };
});

vi.mock('@openAwork/web-client', () => ({
  createWorkspaceClient: fusionSidebarMocks.createWorkspaceClient,
  createSshClient: fusionSidebarMocks.createSshClient,
  createSessionsClient: fusionSidebarMocks.createSessionsClient,
  // 通知中心只在 accessToken 非空时建连；而「新建远端工作区」用例必须带登录态
  // 才能拉到 SSH 连接列表，于是会给 `renderFusionSidebar` 传 token。缺这条导出时
  // NotificationCenter 的建连 effect 会抛「No export defined on the mock」，
  // 测试失败的就不再是断言本身了。
  createNotificationEventsConnection: () => ({
    close: () => undefined,
    requestSync: () => undefined,
  }),
}));

vi.mock('../../../hooks/workspace/useSessions.js', () => ({
  useSessions: fusionSidebarMocks.useSessions,
}));

vi.mock('../../../hooks/workspace/useTeamSidebarSessions.js', () => ({
  useTeamSidebarSessions: fusionSidebarMocks.useTeamSidebarSessions,
}));

vi.mock('../../../routes/preloadable-route-modules.js', () => ({
  preloadRouteModuleByPath: fusionSidebarMocks.preloadRouteModuleByPath,
}));

/**
 * 测试会话的「最后活跃时间」。
 *
 * 必须取当前时刻：侧栏默认只渲染昨天到今天活跃过的会话，写死的历史日期会让
 * 会话行被收进「显示更早的会话」按钮后面。整份 fixture 共用同一个时间值，
 * 使同一分组内的时间排序退化回稳定的标题排序（与原固定字面量的行为一致）。
 */
const FIXTURE_UPDATED_AT = new Date().toISOString();

function createSession(id: string, title: string, workspacePath: string): Session {
  return {
    id,
    metadata_json: JSON.stringify({ workingDirectory: workspacePath }),
    state_status: 'idle',
    title,
    updated_at: FIXTURE_UPDATED_AT,
  };
}

const openAWorkSession = createSession('open-session', 'OpenAWork plan', OPENAWORK_PATH);
const marketSession = createSession('market-session', 'Market roadmap', MARKET_PATH);

const openAWorkGroup: WorkspaceSessionGroup<Session> = {
  groupKey: getWorkspaceGroupKey(OPENAWORK_PATH),
  sessions: [openAWorkSession],
  workspaceLabel: 'OpenAWork',
  workspacePath: OPENAWORK_PATH,
};

const marketGroup: WorkspaceSessionGroup<Session> = {
  groupKey: getWorkspaceGroupKey(MARKET_PATH),
  sessions: [marketSession],
  workspaceLabel: 'MarketAgent',
  workspacePath: MARKET_PATH,
};

const chatGroups: WorkspaceSessionGroup<Session>[] = [openAWorkGroup, marketGroup];

const chatTreeGroups: WorkspaceSessionTreeGroup<Session>[] = [
  {
    groupKey: getWorkspaceGroupKey(OPENAWORK_PATH),
    roots: [{ children: [], session: openAWorkSession }],
    sessions: [openAWorkSession],
    workspaceLabel: 'OpenAWork',
    workspacePath: OPENAWORK_PATH,
  },
  {
    groupKey: getWorkspaceGroupKey(MARKET_PATH),
    roots: [{ children: [], session: marketSession }],
    sessions: [marketSession],
    workspaceLabel: 'MarketAgent',
    workspacePath: MARKET_PATH,
  },
];

const teamSession: TeamSidebarSession = {
  id: 'team-session-1',
  stateStatus: 'running',
  teamWorkspaceId: 'workspace-alpha',
  title: 'Alpha kickoff',
  updatedAt: '2026-07-07T08:00:00.000Z',
  workspacePath: OPENAWORK_PATH,
};

const teamGroups: TeamWorkspaceGroup[] = [
  {
    id: 'workspace-alpha',
    label: 'Alpha Team',
    sessions: [teamSession],
  },
];

function createSessionsResult(): FusionSidebarSessionsResult {
  return {
    collapsedGroups: new Set<string>(),
    commitRename: vi.fn(async () => undefined),
    exportSessionAsJson: vi.fn(async () => undefined),
    exportSessionAsMarkdown: vi.fn(async () => undefined),
    fetchSessions: vi.fn(async () => undefined),
    // 默认「没有更早的会话」：分组底部不出现续页按钮，渲染路径与既有断言一致；
    // 需要覆盖时由 `setFusionSidebarChatGroups` 的 overrides 注入。
    hasMoreSessionsFor: () => false,
    isLoadingMoreSessionsFor: () => false,
    isLoadingMoreSessions: false,
    loadMoreSessions: vi.fn(async () => undefined),
    groupedSessionTrees: chatTreeGroups,
    groupedSessions: chatGroups,
    sessionTreeGroups: chatTreeGroups,
    hoveredSessionId: null,
    isDeletingSession: vi.fn(() => false),
    isLoadingSessions: false,
    sessionsError: null,
    // 模拟真实 newSession 的 store 落点（草稿 + 工作区 + 回首页），
    // 路由跳转由 useSessions 自身负责，集成测试只断言调用与 store 效果。
    newSession: vi.fn(async (workspacePath?: string | null) => {
      useUIStateStore.getState().openDraftSession(workspacePath ?? null);
    }),
    quickDeleteSession: vi.fn(async () => true),
    quickExportSession: vi.fn(async () => undefined),
    renameValue: '',
    renamingSessionId: null,
    sessionCountByWorkspace: new Map([
      [OPENAWORK_PATH, 1],
      [MARKET_PATH, 1],
    ]),
    workspaceSessionIdsByGroupKey: new Map([
      [getWorkspaceGroupKey(OPENAWORK_PATH), ['open-session']],
      [getWorkspaceGroupKey(MARKET_PATH), ['market-session']],
    ]),
    sessionSearch: '',
    sessions: [openAWorkSession, marketSession],
    setHoveredSessionId: vi.fn(),
    setRenameValue: vi.fn(),
    setSessionSearch: vi.fn(),
    startRename: vi.fn(),
    toggleGroupCollapsed: vi.fn(),
  };
}

function createTeamSidebarSessionsResult(): UseTeamSidebarSessionsResult {
  return {
    error: null,
    loading: false,
    refresh: vi.fn(),
    runtime: null,
    sessions: [teamSession],
    workspaceGroups: teamGroups,
    workspaces: [],
  };
}

export function resetFusionSidebarUiState(leftSidebarOpen: boolean): void {
  useUIStateStore.setState({
    activeSessionWorkspace: null,
    activeTeamSessionId: null,
    chatView: 'session',
    fileTreeRootPath: OPENAWORK_PATH,
    leftSidebarOpen,
    savedWorkspaces: [
      { workspacePath: OPENAWORK_PATH, sshConnectionId: null },
      { workspacePath: MARKET_PATH, sshConnectionId: null },
    ],
    selectedWorkspacePath: OPENAWORK_PATH,
    teamNewSessionSignal: null,
    teamNewWorkspaceSignal: null,
    teamSelectSessionSignal: null,
  });
}

export function prepareFusionSidebarMocks(leftSidebarOpen: boolean): void {
  vi.clearAllMocks();
  fusionSidebarMocks.useSessions.mockImplementation(createSessionsResult);
  fusionSidebarMocks.useTeamSidebarSessions.mockImplementation(createTeamSidebarSessionsResult);
  resetFusionSidebarUiState(leftSidebarOpen);
}

export function getFusionSidebarMocks(): typeof fusionSidebarMocks {
  return fusionSidebarMocks;
}

export function setFusionSidebarChatGroups(
  groupedSessions: WorkspaceSessionGroup<Session>[],
  groupedSessionTrees: WorkspaceSessionTreeGroup<Session>[],
  overrides: Partial<FusionSidebarSessionsResult> = {},
): FusionSidebarSessionsResult {
  const result = createSessionsResult();
  fusionSidebarMocks.useSessions.mockReturnValue({
    ...result,
    groupedSessions,
    groupedSessionTrees,
    sessionTreeGroups: groupedSessionTrees,
    ...overrides,
  });
  return result;
}

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-probe">{`${location.pathname}${location.search}`}</div>;
}

export function renderFusionSidebar(
  initialPath = '/chat/open-session',
  accessToken: string | null = null,
): void {
  render(
    <MemoryRouter initialEntries={[initialPath]}>
      <FusionSidebar accessToken={accessToken} gatewayUrl="http://localhost:3000" />
      <LocationProbe />
    </MemoryRouter>,
  );
}
