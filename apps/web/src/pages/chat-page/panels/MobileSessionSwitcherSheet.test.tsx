// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MobileSessionSwitcherSheet } from './MobileSessionSwitcherSheet.js';

/**
 * `useSessions` 的真实实现会拉 `/sessions` 并启动 15s 兜底刷新 —— 单测里既慢又不稳定。
 * 这里替换成一份手写快照，形状与 hook 出口逐字段对齐（多一个少一个都会让面板
 * 在运行时读到 undefined，而类型检查看不见 mock 的返回值）。
 */
const mockSessions = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('../../../hooks/workspace/useSessions.js', () => ({
  useSessions: () => mockSessions.current,
}));

type MockSessionState = 'idle' | 'running' | 'paused';

interface MockSession {
  id: string;
  title: string;
  updated_at: string;
  state_status: MockSessionState;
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
        sshConnectionId: null,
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
        sshConnectionId: null,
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

beforeEach(() => {
  // chips 的选中值写 localStorage；用例之间必须清掉，否则前一条的筛选会带进来。
  window.localStorage.clear();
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
});
