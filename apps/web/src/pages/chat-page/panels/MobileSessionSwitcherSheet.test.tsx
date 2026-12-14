// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MobileSessionSwitcherSheet } from './MobileSessionSwitcherSheet.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';

/**
 * `useSessions` 的真实实现会拉 `/sessions` 并启动 15s 兜底刷新 —— 单测里既慢又不稳定。
 * 这里替换成一份手写快照，形状与 hook 出口逐字段对齐（多一个少一个都会让面板
 * 在运行时读到 undefined，而类型检查看不见 mock 的返回值）。
 */
const mockSessions = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('../../../hooks/workspace/useSessions.js', () => ({
  useSessions: () => mockSessions.current,
}));

/**
 * SSH 连接名表：真实 hook 会打网关，单测里固定一份。
 *
 * 只预置一台连接（`dev-box`）——用例要验的就是「分组头把这个名字显示出来」
 * 以及「chip 里不显示它」。
 */
const mockSshLabels = vi.hoisted(() => ({
  map: new Map([
    [
      'ssh-conn-1',
      { id: 'ssh-conn-1', label: 'dev-box', endpoint: 'deploy@10.0.0.9:22', status: 'connected' },
    ],
  ]),
}));

vi.mock('../../../hooks/workspace/useSshConnectionLabels.js', () => ({
  useSshConnectionLabels: () => mockSshLabels.map,
}));

type MockSessionState = 'idle' | 'running' | 'paused';

interface MockSession {
  id: string;
  title: string;
  updated_at: string;
  state_status: MockSessionState;
  /** `SessionRowIcon` 从这里解析 emoji / 对话模式字形。 */
  metadata_json?: string;
  /** `idle` + `error` 会在图标槽右下角渲染红点（上一轮失败）。 */
  last_turn_status?: 'completed' | 'cancelled' | 'error' | null;
}

function makeSession(id: string, title: string, state: MockSessionState = 'idle'): MockSession {
  return { id, title, updated_at: '2026-12-05T02:00:00.000Z', state_status: state };
}

function buildSessionsState() {
  const alphaOne = makeSession('s1', 'alpha 一');
  const alphaTwo = makeSession('s2', 'alpha 二', 'running');
  const alphaChild = makeSession('s4', 'alpha 子会话');
  const betaOne = makeSession('s3', 'beta 一');

  return {
    sessions: [alphaOne, alphaTwo, alphaChild, betaOne],
    sessionTreeGroups: [
      {
        groupKey: 'group-alpha',
        workspacePath: '/repo/alpha',
        workspaceLabel: 'alpha',
        // 显式放宽成 `string | null`：全部为 null 时字面量类型会被推成 `null`，
        // 后面往树组里放远端分组就赋不进去。
        sshConnectionId: null as string | null,
        sessions: [alphaOne, alphaTwo, alphaChild],
        roots: [
          { session: alphaOne, children: [] },
          { session: alphaTwo, children: [{ session: alphaChild, children: [] }] },
        ],
      },
      {
        groupKey: 'group-beta',
        workspacePath: '/repo/beta',
        workspaceLabel: 'beta',
        // 显式放宽成 `string | null`：全部为 null 时字面量类型会被推成 `null`，
        // 后面往树组里放远端分组就赋不进去。
        sshConnectionId: null as string | null,
        sessions: [betaOne],
        roots: [{ session: betaOne, children: [] }],
      },
    ],
    isLoadingSessions: false,
    sessionsError: null as string | null,
    fetchSessions: vi.fn(),
    hasMoreSessions: false,
    isLoadingMoreSessions: false,
    loadMoreSessions: vi.fn(),
    newSession: vi.fn(),
  };
}

type SessionsState = ReturnType<typeof buildSessionsState>;

function renderSheet(options: { currentSessionId?: string | null; open?: boolean } = {}) {
  const onClose = vi.fn();
  const onSelectSession = vi.fn();
  const view = render(
    <MobileSessionSwitcherSheet
      open={options.open ?? true}
      currentSessionId={options.currentSessionId ?? 's1'}
      onClose={onClose}
      onSelectSession={onSelectSession}
    />,
  );

  return { ...view, onClose, onSelectSession };
}

function findChip(container: HTMLElement, label: string): HTMLElement {
  const chip = [...container.querySelectorAll<HTMLElement>('.mobile-session-switcher__chip')].find(
    (element) => element.textContent?.startsWith(label),
  );
  if (!chip) {
    throw new Error(`chip not found: ${label}`);
  }
  return chip;
}

let state: SessionsState;

/**
 * 取夹具里的会话对象。
 *
 * 直接改字段比给每个变体重建一整棵树可读：`sessions` 与
 * `sessionTreeGroups[].roots[].session` 是**同一批对象引用**，改一处两边都生效。
 * 走 `find` 而不是下标，是因为 `noUncheckedIndexedAccess` 下 `roots[0]` 的类型
 * 是 `T | undefined`，用下标会让测试满屏非空断言。
 */
function findMockSession(id: string): MockSession {
  const found = state.sessions.find((session) => session.id === id);
  if (!found) {
    throw new Error(`mock session not found: ${id}`);
  }
  return found;
}

beforeEach(() => {
  // chips 的选中值写 localStorage；用例之间必须清掉，否则前一条的筛选会带进来。
  window.localStorage.clear();
  // 置顶存在全局 store 里：不清会让上一条的置顶标识渗到下一条。
  useUIStateStore.getState().setPinnedSessions([]);
  state = buildSessionsState();
  mockSessions.current = state;
});

afterEach(() => {
  cleanup();
});

describe('MobileSessionSwitcherSheet', () => {
  it('按工作区分组渲染会话，子会话带 nested 标记', () => {
    const { container } = renderSheet();

    // 用分组标题而不是 `getByText('alpha')`：chip 里也有同名文本节点，
    // 全局文本查询会命中两个元素。
    const groupNames = [...container.querySelectorAll('.mobile-session-switcher__group-name')].map(
      (element) => element.textContent,
    );
    expect(groupNames).toEqual(['alpha', 'beta']);
    expect(container.querySelectorAll('[data-session-id]')).toHaveLength(4);

    // 子会话（s4）的包装层必须标成 nested —— 树在面板里被压平，缩进是唯一
    // 还能看出父子关系的线索。
    const childRow = container.querySelector('[data-session-id="s4"]');
    expect(childRow?.parentElement?.getAttribute('data-depth')).toBe('nested');
    const rootRow = container.querySelector('[data-session-id="s1"]');
    expect(rootRow?.parentElement?.getAttribute('data-depth')).toBe('root');
  });

  it('运行中的会话显示「进行中」而不是相对时间', () => {
    const { container } = renderSheet();

    const runningRow = container.querySelector('[data-session-id="s2"]');
    expect(runningRow?.textContent).toContain('进行中');
  });

  it('点工作区 chip 收窄到该组，并把选择写进 localStorage', () => {
    const { container } = renderSheet();

    fireEvent.click(findChip(container, 'beta'));

    expect(container.querySelectorAll('[data-session-id]')).toHaveLength(1);
    expect(container.querySelector('[data-session-id="s3"]')).not.toBeNull();
    expect(window.localStorage.getItem('openawork:mobile-session-workspace-filter')).toBe(
      encodeURIComponent('group-beta'),
    );
  });

  it('点会话触发 onSelectSession 并收起面板', () => {
    const { container, onSelectSession, onClose } = renderSheet();

    const row = container.querySelector('[data-session-id="s3"]');
    expect(row).not.toBeNull();
    fireEvent.click(row as Element);

    expect(onSelectSession).toHaveBeenCalledWith('s3');
    // 面板是模态的：选中后必须自己收起，否则它继续盖住刚切到的会话。
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('搜索按标题过滤，且保留命中子会话的祖先链', () => {
    const { container } = renderSheet();

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'beta' } });
    expect(container.querySelectorAll('[data-session-id]')).toHaveLength(1);

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '子会话' } });
    // 子会话命中时父会话（s2）必须留下，否则缩进层级消失、看不出它属于谁。
    expect(container.querySelectorAll('[data-session-id]')).toHaveLength(2);
    expect(container.querySelector('[data-session-id="s2"]')).not.toBeNull();
    expect(container.querySelector('[data-session-id="s4"]')).not.toBeNull();
  });

  it('搜索无命中时给出空态文案', () => {
    renderSheet();

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zzz' } });

    expect(screen.getByText('没有匹配的会话')).toBeTruthy();
  });

  it('新建会话带着当前筛选的工作区', () => {
    const { container, onClose } = renderSheet();

    fireEvent.click(findChip(container, 'beta'));
    fireEvent.click(screen.getByRole('button', { name: /新建会话/ }));

    expect(state.newSession).toHaveBeenCalledWith('/repo/beta', null);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('全部会话下新建时走全局默认工作区', () => {
    renderSheet();

    fireEvent.click(screen.getByRole('button', { name: /新建会话/ }));

    expect(state.newSession).toHaveBeenCalledWith();
  });

  it('加载失败时给出重试入口', () => {
    state.sessionsError = '网络异常，读取会话列表失败。';
    state.sessions = [];
    state.sessionTreeGroups = [];
    mockSessions.current = state;

    renderSheet();

    expect(screen.getByRole('alert')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(state.fetchSessions).toHaveBeenCalledTimes(1);
  });

  it('还没有任何会话时给出引导文案', () => {
    state.sessions = [];
    state.sessionTreeGroups = [];
    mockSessions.current = state;

    renderSheet();

    expect(screen.getByText('这个工作区还没有会话')).toBeTruthy();
  });

  it('open=false 时不渲染 DOM（数据 hook 仍常驻，打开即有内容）', () => {
    const { container } = renderSheet({ open: false });

    expect(container.querySelector('[data-testid="mobile-session-switcher"]')).toBeNull();
  });

  it('持久化的工作区筛选失效时回落到「全部」，不留空白面板', () => {
    // 场景：用户上次筛到 gateway-api，之后那个工作区的会话被删光了。
    window.localStorage.setItem(
      'openawork:mobile-session-workspace-filter',
      encodeURIComponent('group-deleted'),
    );

    const { container } = renderSheet();

    // 失效 key 既不能把列表清空，也不能让所有 chip 都不高亮。
    expect(container.querySelectorAll('[data-session-id]')).toHaveLength(4);
    expect(findChip(container, '全部').getAttribute('data-active')).toBe('true');
  });

  it('刷新失败但已有列表时，错误条与列表并存', () => {
    const view = renderSheet();

    state.sessionsError = '网络异常，读取会话列表失败。';
    mockSessions.current = state;
    view.rerender(
      <MobileSessionSwitcherSheet
        open
        currentSessionId="s1"
        onClose={view.onClose}
        onSelectSession={view.onSelectSession}
      />,
    );

    expect(screen.getByRole('alert')).toBeTruthy();
    // 一次网络抖动不该把用户正在找的会话整段抹掉。
    expect(view.container.querySelectorAll('[data-session-id]')).toHaveLength(4);
  });

  it('图标槽渲染 emoji，无 icon 的会话有字形兜底', () => {
    findMockSession('s1').metadata_json = JSON.stringify({ icon: '🐙' });
    const { container } = renderSheet();

    expect(container.querySelector('[data-session-id="s1"]')?.textContent).toContain('🐙');

    // 没 icon 的会话必须至少有字形（svg）：空槽会让整行标题左移，与有图标的行错位。
    expect(container.querySelector('[data-session-id="s3"]')?.querySelector('svg')).not.toBeNull();
  });

  it('状态点寄生在图标槽：running / paused / 上次失败各有独立标识', () => {
    // s2 已 running；把 s3 改成 paused、s1 改成「空闲但上一轮失败」。
    findMockSession('s3').state_status = 'paused';
    findMockSession('s1').last_turn_status = 'error';
    const { container } = renderSheet();

    const dot = (sessionId: string, label: string) => {
      const row = container.querySelector(`[data-session-id="${sessionId}"]`) as HTMLElement;
      return within(row).queryByLabelText(label);
    };

    // 三档一起断言：`running` / `stateLabel` 只改**时间槽位**的文案，状态点整块
    // 在图标槽里 —— 只补其中一档是这条缺陷最常见的复发形态。
    expect(dot('s2', '运行中')).not.toBeNull();
    expect(dot('s3', '等待处理')).not.toBeNull();
    expect(dot('s1', '上次运行失败')).not.toBeNull();
  });

  it('置顶会话渲染置顶标识，未置顶的没有', () => {
    useUIStateStore.getState().setPinnedSessions(['s1']);
    const { container } = renderSheet();

    const pinnedRow = container.querySelector('[data-session-id="s1"]') as HTMLElement;
    expect(within(pinnedRow).queryByLabelText('已置顶')).not.toBeNull();

    // 未置顶行不得出现该标识，否则「置顶」在列表里就没有区分度了。
    const plainRow = container.querySelector('[data-session-id="s3"]') as HTMLElement;
    expect(within(plainRow).queryByLabelText('已置顶')).toBeNull();
  });

  it('远端工作区分组头与 chip 都展示 SSH 连接别名', () => {
    const remoteSession = makeSession('s5', 'remote 一');
    state.sessions.push(remoteSession);
    state.sessionTreeGroups.push({
      groupKey: 'group-remote',
      workspacePath: '/srv/app',
      workspaceLabel: 'app',
      sshConnectionId: 'ssh-conn-1',
      sessions: [remoteSession],
      roots: [{ session: remoteSession, children: [] }],
    });

    const { container } = renderSheet();

    // 分组头是列表主信息：只写 `SSH` 时，同名远端目录与本地目录在手机上完全分不开。
    const remoteGroup = container.querySelector('section[aria-label="app"]');
    expect(
      remoteGroup?.querySelector('.mobile-session-switcher__group-head')?.textContent,
    ).toContain('SSH · dev-box');

    // chips 同样要带别名：只看图标时，两台主机上的同名目录在筛选条上完全一样。
    const remoteChip = findChip(container, 'app');
    expect(remoteChip.textContent).toContain('SSH · dev-box');
    const chipBadge = remoteChip.querySelector('[data-ssh-connection-id="ssh-conn-1"]');
    // chip 上限比分组头更紧（一条 chip 占满屏宽会把其他工作区推出屏幕）。
    expect((chipBadge as HTMLElement).style.maxWidth).toBe('96px');
  });
});
