/**
 * 顶部标签栏「打开上限」的行为测试。
 *
 * 覆盖三层：
 *  1. `normalizePersistedTabs` —— 恢复期截断必须保住激活标签、且不打乱顺序；
 *  2. `enforceTitlebarTabLimit` —— 运行期淘汰顺序（最久未激活优先）、跳过保护项、
 *     没有候选时允许超出；
 *  3. `useUIStateStore` 的接线 —— 淘汰真的发生了、提示载荷被写进 `lastEvictedTab`、
 *     激活标签会刷新 `lastActiveAt`。
 *
 * 这三层任何一层漏掉，用户看到的现象都是「标签被静默吞掉」，所以分开断言而不是
 * 只测最外层。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TITLEBAR_MAX_OPEN_TABS,
  enforceTitlebarTabLimit,
  normalizePersistedTabs,
  useUIStateStore,
} from './uiState.js';
import type { SessionTab } from './ui-state-types.js';

function makeTab(index: number, overrides: Partial<SessionTab> = {}): SessionTab {
  return {
    id: `tab-${index}`,
    type: 'session',
    sessionId: `session-${index}`,
    title: `会话 ${index}`,
    createdAt: 1_000 + index,
    lastActiveAt: 1_000 + index,
    ...overrides,
  };
}

function makeTabs(count: number): SessionTab[] {
  return Array.from({ length: count }, (_, index) => makeTab(index));
}

function resetTabs(): void {
  useUIStateStore.setState({
    activeTabId: null,
    closedSessionTabIds: [],
    lastEvictedTab: null,
    pinnedSessions: [],
    tabs: [],
  });
}

describe('normalizePersistedTabs — 恢复期上限', () => {
  it('未超限时原样返回，顺序不变', () => {
    const tabs = makeTabs(5);
    expect(normalizePersistedTabs(tabs)).toEqual(tabs);
  });

  it('超限时截到上限，保留前 N 个', () => {
    const result = normalizePersistedTabs(makeTabs(TITLEBAR_MAX_OPEN_TABS + 3));
    expect(result).toHaveLength(TITLEBAR_MAX_OPEN_TABS);
    expect(result.map((tab) => tab.id)).toEqual(
      makeTabs(TITLEBAR_MAX_OPEN_TABS).map((tab) => tab.id),
    );
  });

  it('激活标签在截断线之外时保住它，并顶掉最后一个非激活标签', () => {
    const tabs = makeTabs(TITLEBAR_MAX_OPEN_TABS + 2);
    const activeTabId = tabs[tabs.length - 1]?.id;

    const result = normalizePersistedTabs(tabs, activeTabId);

    expect(result).toHaveLength(TITLEBAR_MAX_OPEN_TABS);
    expect(result.some((tab) => tab.id === activeTabId)).toBe(true);
    // 被牺牲的是 kept 里最靠后的那个（index = MAX-1），不是激活项。
    expect(result.some((tab) => tab.id === `tab-${TITLEBAR_MAX_OPEN_TABS - 1}`)).toBe(false);
  });

  it('保活后仍按原数组顺序输出（截断不该打乱打开顺序）', () => {
    const tabs = makeTabs(TITLEBAR_MAX_OPEN_TABS + 1);
    const activeTabId = `tab-${TITLEBAR_MAX_OPEN_TABS}`;

    const result = normalizePersistedTabs(tabs, activeTabId);
    const ids = result.map((tab) => tab.id);
    const expectedOrder = [...tabs].map((tab) => tab.id).filter((id) => ids.includes(id));

    expect(ids).toEqual(expectedOrder);
  });

  it('激活标签本来就在 kept 里时不动任何标签', () => {
    const tabs = makeTabs(TITLEBAR_MAX_OPEN_TABS + 1);
    const result = normalizePersistedTabs(tabs, 'tab-3');

    expect(result.map((tab) => tab.id)).toEqual(
      tabs.slice(0, TITLEBAR_MAX_OPEN_TABS).map((tab) => tab.id),
    );
  });
});

describe('enforceTitlebarTabLimit — 运行期上限', () => {
  it('未超限时不做任何淘汰', () => {
    const tabs = makeTabs(TITLEBAR_MAX_OPEN_TABS);
    const { tabs: next, evicted } = enforceTitlebarTabLimit(tabs, { keepTabId: 'tab-0' });

    expect(evicted).toEqual([]);
    expect(next).toEqual(tabs);
  });

  it('超限一个时淘汰最久未激活的非激活标签', () => {
    const tabs = makeTabs(TITLEBAR_MAX_OPEN_TABS + 1).map((tab, index) => ({
      ...tab,
      // 新加入的标签时间戳最小，但它受 keepTabId 保护，不会把自己挤掉。
      lastActiveAt: index === TITLEBAR_MAX_OPEN_TABS ? 1 : 10_000 + index,
    }));
    const newestId = tabs[tabs.length - 1]?.id ?? '';

    const { tabs: next, evicted } = enforceTitlebarTabLimit(tabs, { keepTabId: newestId });

    expect(next).toHaveLength(TITLEBAR_MAX_OPEN_TABS);
    // 新标签自己（keepTabId）不会被自己的加入挤掉。
    expect(next.some((tab) => tab.id === newestId)).toBe(true);
    // 去掉免淘汰项后，最旧的就是 tab-0（10_000）。
    expect(evicted.map((tab) => tab.id)).toEqual(['tab-0']);
  });

  it('缺少 lastActiveAt 的旧数据退化用 createdAt 排序', () => {
    const tabs = [
      ...makeTabs(TITLEBAR_MAX_OPEN_TABS).map((tab) => ({ ...tab, lastActiveAt: undefined })),
      makeTab(TITLEBAR_MAX_OPEN_TABS + 1, { lastActiveAt: undefined }),
    ];

    const { evicted } = enforceTitlebarTabLimit(tabs, {
      keepTabId: `tab-${TITLEBAR_MAX_OPEN_TABS + 1}`,
    });

    // createdAt 最小的是 tab-0。
    expect(evicted.map((tab) => tab.id)).toEqual(['tab-0']);
  });

  it('受保护标签（置顶会话）不会被淘汰', () => {
    const tabs = makeTabs(TITLEBAR_MAX_OPEN_TABS + 1);
    const keepTabId = tabs[tabs.length - 1]?.id ?? '';

    const { evicted } = enforceTitlebarTabLimit(tabs, {
      keepTabId,
      isProtected: (tab) => tab.id === 'tab-0',
    });

    expect(evicted.map((tab) => tab.id)).toEqual(['tab-1']);
  });

  it('全部候选都被保护时允许暂时超出上限', () => {
    const tabs = makeTabs(TITLEBAR_MAX_OPEN_TABS + 2);
    const keepTabId = tabs[tabs.length - 1]?.id ?? '';

    const { tabs: next, evicted } = enforceTitlebarTabLimit(tabs, {
      keepTabId,
      isProtected: (tab) => tab.id !== keepTabId,
    });

    expect(evicted).toEqual([]);
    expect(next).toHaveLength(tabs.length);
  });
});

describe('useUIStateStore — 标签打开上限接线', () => {
  beforeEach(() => {
    resetTabs();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    resetTabs();
  });

  it('打开第 N+1 个标签时淘汰最久未激活的非置顶标签', () => {
    const existing = makeTabs(TITLEBAR_MAX_OPEN_TABS).map((tab, index) => ({
      ...tab,
      lastActiveAt: 1_000 + index,
    }));
    useUIStateStore.setState({ tabs: existing, activeTabId: existing[0]?.id ?? null });

    useUIStateStore.getState().addSessionTab('session-new', '新的会话');

    const state = useUIStateStore.getState();
    expect(state.tabs).toHaveLength(TITLEBAR_MAX_OPEN_TABS);
    expect(state.tabs.some((tab) => tab.id === 'tab-0')).toBe(false);
    expect(state.tabs.some((tab) => tab.sessionId === 'session-new')).toBe(true);
  });

  it('淘汰会写入提示载荷，且清空后不再复现', () => {
    const existing = makeTabs(TITLEBAR_MAX_OPEN_TABS);
    useUIStateStore.setState({ tabs: existing, activeTabId: existing[0]?.id ?? null });

    useUIStateStore.getState().addSessionTab('session-new', '新的会话');

    expect(useUIStateStore.getState().lastEvictedTab?.title).toBe('会话 0');

    useUIStateStore.getState().clearLastEvictedTab();
    expect(useUIStateStore.getState().lastEvictedTab).toBeNull();
  });

  it('置顶会话的标签不会被淘汰', () => {
    const existing = makeTabs(TITLEBAR_MAX_OPEN_TABS);
    useUIStateStore.setState({
      tabs: existing,
      activeTabId: existing[1]?.id ?? null,
      pinnedSessions: ['session-0'],
    });

    useUIStateStore.getState().addSessionTab('session-new', '新的会话');

    const state = useUIStateStore.getState();
    expect(state.tabs.some((tab) => tab.sessionId === 'session-0')).toBe(true);
    // 次旧的 tab-1 顶上。
    expect(state.tabs.some((tab) => tab.sessionId === 'session-1')).toBe(false);
  });

  it('切换标签会刷新它的 lastActiveAt，重复选中同一个则不刷新', () => {
    const tabs = [makeTab(0, { lastActiveAt: 1_000 }), makeTab(1, { lastActiveAt: 1_000 })];
    useUIStateStore.setState({ tabs, activeTabId: 'tab-0' });

    vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
    useUIStateStore.getState().selectTab('tab-1');
    const afterFirst = useUIStateStore.getState().tabs.find((tab) => tab.id === 'tab-1');
    expect(afterFirst?.lastActiveAt).toBe(Date.now());

    vi.setSystemTime(new Date('2026-01-01T00:00:09.000Z'));
    useUIStateStore.getState().selectTab('tab-1');
    const afterSecond = useUIStateStore.getState().tabs.find((tab) => tab.id === 'tab-1');
    expect(afterSecond?.lastActiveAt).toBe(afterFirst?.lastActiveAt);
  });

  it('正在生成（streaming）的标签不会被淘汰', () => {
    // store 侧唯一能看到的活跃信号：正在生成的那一轮不该被自己新开的标签挤掉。
    const existing = makeTabs(TITLEBAR_MAX_OPEN_TABS).map((tab) =>
      tab.id === 'tab-0' ? { ...tab, streaming: true } : tab,
    );
    useUIStateStore.setState({ tabs: existing, activeTabId: 'tab-1' });

    useUIStateStore.getState().addSessionTab('session-new', '新的会话');

    const state = useUIStateStore.getState();
    // tab-0 最旧但受保护 → 轮到次旧的 tab-1（它不是激活项，激活项靠 keepTabId 保护）。
    expect(state.tabs.some((tab) => tab.id === 'tab-0')).toBe(true);
    expect(state.tabs.some((tab) => tab.id === 'tab-1')).toBe(false);
  });
});
