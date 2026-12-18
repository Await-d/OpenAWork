import { describe, expect, it } from 'vitest';
import { DEFAULT_URL, TAB_LIMIT, type BrowserTab } from './browser-storage.js';
import {
  closeBrowserTab,
  closeBrowserTabsToRight,
  closeOtherBrowserTabs,
  createBrowserTab,
  mapBrowserTabs,
  openBrowserTab,
  selectBrowserTab,
  type BrowserTabsState,
} from './browser-tab-state.js';

function tab(id: string, url: string): BrowserTab {
  return {
    id,
    url,
    title: id,
    history: [url],
    historyIndex: 0,
  };
}

function makeState(activeTabId: string, ...tabs: BrowserTab[]): BrowserTabsState {
  return { tabs, activeTabId };
}

describe('browser-tab-state', () => {
  it('新建标签追加到末尾并成为激活标签', () => {
    const state = makeState('a', tab('a', 'https://a.test'));
    const next = openBrowserTab(state, 'b', 'https://b.test');

    expect(next.tabs.map((item) => item.id)).toEqual(['a', 'b']);
    expect(next.tabs[1]?.url).toBe('https://b.test');
    expect(next.activeTabId).toBe('b');
  });

  it('达到标签上限后新建标签保持原状态', () => {
    const tabs = Array.from({ length: TAB_LIMIT }, (_, index) =>
      tab(`t${index}`, `https://${index}.test`),
    );
    const state = makeState('t0', ...tabs);
    const next = openBrowserTab(state, 'overflow');

    expect(next).toBe(state);
  });

  it('关闭非激活标签保持当前激活标签', () => {
    const state = makeState('b', tab('a', 'https://a.test'), tab('b', 'https://b.test'));
    const next = closeBrowserTab(state, 'a', 'fresh');

    expect(next.tabs.map((item) => item.id)).toEqual(['b']);
    expect(next.activeTabId).toBe('b');
  });

  it('关闭激活标签时优先激活右侧邻居，否则回落到左侧', () => {
    const three = makeState(
      'b',
      tab('a', 'https://a.test'),
      tab('b', 'https://b.test'),
      tab('c', 'https://c.test'),
    );
    const middle = closeBrowserTab(three, 'b', 'fresh');
    expect(middle.tabs.map((item) => item.id)).toEqual(['a', 'c']);
    expect(middle.activeTabId).toBe('c');

    const last = closeBrowserTab(three, 'c', 'fresh');
    expect(last.tabs.map((item) => item.id)).toEqual(['a', 'b']);
    expect(last.activeTabId).toBe('b');

    const first = closeBrowserTab(three, 'a', 'fresh');
    expect(first.tabs.map((item) => item.id)).toEqual(['b', 'c']);
    expect(first.activeTabId).toBe('b');
  });

  it('关闭最后一个标签会重置为一个激活的空白新标签', () => {
    const state = makeState('only', tab('only', 'https://a.test'));
    const next = closeBrowserTab(state, 'only', 'fresh');

    expect(next.tabs).toHaveLength(1);
    expect(next.tabs[0]?.id).toBe('fresh');
    expect(next.tabs[0]?.url).toBe(DEFAULT_URL);
    expect(next.activeTabId).toBe('fresh');
  });

  it('关闭不存在的标签不改变状态', () => {
    const state = makeState('a', tab('a', 'https://a.test'));
    expect(closeBrowserTab(state, 'missing', 'fresh')).toBe(state);
  });

  it('关闭其他标签只保留命中标签并激活它', () => {
    const state = makeState(
      'a',
      tab('a', 'https://a.test'),
      tab('b', 'https://b.test'),
      tab('c', 'https://c.test'),
    );
    const next = closeOtherBrowserTabs(state, 'b');

    expect(next.tabs.map((item) => item.id)).toEqual(['b']);
    expect(next.activeTabId).toBe('b');
    // 只有一个标签或目标不存在时原样返回。
    expect(closeOtherBrowserTabs(next, 'b')).toBe(next);
    expect(closeOtherBrowserTabs(state, 'missing')).toBe(state);
  });

  it('关闭右侧标签时若当前激活标签被关掉则回落到命中标签', () => {
    const state = makeState(
      'c',
      tab('a', 'https://a.test'),
      tab('b', 'https://b.test'),
      tab('c', 'https://c.test'),
    );
    const fromMiddle = closeBrowserTabsToRight(state, 'b');
    expect(fromMiddle.tabs.map((item) => item.id)).toEqual(['a', 'b']);
    expect(fromMiddle.activeTabId).toBe('b');

    // 激活标签留在左侧时保持不变。
    const leftActive = closeBrowserTabsToRight({ ...state, activeTabId: 'a' }, 'b');
    expect(leftActive.activeTabId).toBe('a');

    // 最右侧标签没有可关闭项。
    expect(closeBrowserTabsToRight(state, 'c')).toBe(state);
    expect(closeBrowserTabsToRight(state, 'missing')).toBe(state);
  });

  it('切换标签忽略不存在的 id，重复选中返回原引用', () => {
    const state = makeState('a', tab('a', 'https://a.test'), tab('b', 'https://b.test'));

    expect(selectBrowserTab(state, 'a')).toBe(state);
    expect(selectBrowserTab(state, 'missing')).toBe(state);
    expect(selectBrowserTab(state, 'b').activeTabId).toBe('b');
  });

  it('createBrowserTab 生成带历史记录的标签', () => {
    const created = createBrowserTab('http://localhost:5173', 'fixed');

    expect(created).toMatchObject({
      id: 'fixed',
      url: 'http://localhost:5173',
      title: 'localhost:5173',
      faviconUrl: 'http://localhost:5173/favicon.ico',
      history: ['http://localhost:5173'],
      historyIndex: 0,
    });
  });

  it('mapBrowserTabs 在没有任何变化时保持原引用', () => {
    const state = makeState('a', tab('a', 'https://a.test'), tab('b', 'https://b.test'));

    expect(mapBrowserTabs(state, (item) => item)).toBe(state);
    const updated = mapBrowserTabs(state, (item) =>
      item.id === 'b' ? { ...item, title: 'updated' } : item,
    );
    expect(updated).not.toBe(state);
    expect(updated.tabs[1]?.title).toBe('updated');
    expect(updated.activeTabId).toBe('a');
  });
});
