/**
 * 内置浏览器标签状态的纯函数操作。
 *
 * 标签列表与 `activeTabId` 必须**原子地一起变**：拆成两个独立 `useState` 时，
 * 打开 / 关闭标签不得不在 `setTabs` 的 updater 里调用 `setActiveTabId`。React 要求
 * updater 是纯函数（StrictMode 下会双调用、并发渲染下可能重放），副作用会被执行
 * 两次或直接被丢弃，表现为「新标签没有成为当前标签、地址栏 / 关闭按钮失灵」。
 *
 * 因此把两个字段收进同一个状态对象，所有变更都经由这里的纯函数一次性算出新的
 * `{ tabs, activeTabId }`；新标签 id 由调用方生成后传入，updater 内部不产生随机值。
 */

import {
  DEFAULT_URL,
  TAB_LIMIT,
  deriveFaviconUrl,
  deriveTabTitle,
  makeTabId,
  type BrowserTab,
} from './browser-storage.js';

export interface BrowserTabsState {
  readonly tabs: BrowserTab[];
  readonly activeTabId: string;
}

/** 构造一个全新标签（默认落在新标签页占位地址）。 */
export function createBrowserTab(url: string = DEFAULT_URL, id: string = makeTabId()): BrowserTab {
  return {
    id,
    url,
    title: deriveTabTitle(url),
    faviconUrl: deriveFaviconUrl(url),
    history: [url],
    historyIndex: 0,
  };
}

/** 在末尾追加一个标签并激活它；达到上限时原样返回。 */
export function openBrowserTab(
  state: BrowserTabsState,
  newTabId: string,
  url: string = DEFAULT_URL,
): BrowserTabsState {
  if (state.tabs.length >= TAB_LIMIT) return state;
  const next = createBrowserTab(url, newTabId);
  return { tabs: [...state.tabs, next], activeTabId: next.id };
}

/**
 * 关闭指定标签。
 *
 * - 只关闭非激活标签时保持原激活标签不变；
 * - 关闭激活标签时激活相邻标签（优先右侧，右侧没有则左侧）；
 * - 只剩最后一个标签时重置为一个新的空白标签（`freshTabId` 由调用方传入）。
 */
export function closeBrowserTab(
  state: BrowserTabsState,
  tabId: string,
  freshTabId: string,
): BrowserTabsState {
  const closingIndex = state.tabs.findIndex((tab) => tab.id === tabId);
  if (closingIndex < 0) return state;
  if (state.tabs.length <= 1) {
    const fresh = createBrowserTab(DEFAULT_URL, freshTabId);
    return { tabs: [fresh], activeTabId: fresh.id };
  }
  const nextTabs = state.tabs.filter((tab) => tab.id !== tabId);
  if (tabId !== state.activeTabId) {
    return { tabs: nextTabs, activeTabId: state.activeTabId };
  }
  const fallback = nextTabs[Math.min(closingIndex, nextTabs.length - 1)] ?? nextTabs[0];
  if (!fallback) return state;
  return { tabs: nextTabs, activeTabId: fallback.id };
}

/** 只保留命中的标签并激活它；只有一个标签或标签不存在时原样返回。 */
export function closeOtherBrowserTabs(state: BrowserTabsState, tabId: string): BrowserTabsState {
  const kept = state.tabs.find((tab) => tab.id === tabId);
  if (!kept || state.tabs.length <= 1) return state;
  return { tabs: [kept], activeTabId: kept.id };
}

/** 关闭命中标签右侧的全部标签；当前激活标签被关掉时回落到命中标签。 */
export function closeBrowserTabsToRight(state: BrowserTabsState, tabId: string): BrowserTabsState {
  const index = state.tabs.findIndex((tab) => tab.id === tabId);
  if (index < 0 || index >= state.tabs.length - 1) return state;
  const nextTabs = state.tabs.slice(0, index + 1);
  const stillActive = nextTabs.some((tab) => tab.id === state.activeTabId);
  return { tabs: nextTabs, activeTabId: stillActive ? state.activeTabId : tabId };
}

/** 切换当前激活标签；目标不存在时保持原状态（避免 activeTabId 指向幽灵标签）。 */
export function selectBrowserTab(state: BrowserTabsState, tabId: string): BrowserTabsState {
  if (tabId === state.activeTabId) return state;
  if (!state.tabs.some((tab) => tab.id === tabId)) return state;
  return { ...state, activeTabId: tabId };
}

/** 对所有标签做一次纯映射（导航回报等既有路径用）；结果未变时返回原引用。 */
export function mapBrowserTabs(
  state: BrowserTabsState,
  updater: (tab: BrowserTab) => BrowserTab,
): BrowserTabsState {
  let changed = false;
  const nextTabs = state.tabs.map((tab) => {
    const next = updater(tab);
    if (next !== tab) changed = true;
    return next;
  });
  if (!changed) return state;
  return { ...state, tabs: nextTabs };
}
