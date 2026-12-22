// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { TABS } from './settings-page-helpers.js';
import { OPTIMIZED_TAB_CATEGORIES, SettingsNavIcon } from './optimized-settings-layout.js';

/**
 * 设置页导航只渲染 `OPTIMIZED_TAB_CATEGORIES` 里出现过的 tabId；`TABS` 里多出来的
 * 标签不会出现在左侧导航，只能靠直链 `/settings/<id>` 访问（「存储与清理」曾因此
 * 在页面上看不见）。这里把「TABS 必须全部挂进分类」钉成回归。
 */
describe('设置页导航分类', () => {
  it('每个设置标签都必须挂在某个导航分类里', () => {
    const categorized = OPTIMIZED_TAB_CATEGORIES.flatMap((category) => [...category.tabIds]);
    const missing = TABS.map((tab) => tab.id).filter((id) => !categorized.includes(id));
    expect(missing).toEqual([]);
  });

  it('分类里不得出现重复或未知的标签 id', () => {
    const known = new Set<string>(TABS.map((tab) => tab.id));
    const categorized = OPTIMIZED_TAB_CATEGORIES.flatMap((category) => [...category.tabIds]);
    expect(new Set(categorized).size).toBe(categorized.length);
    expect(categorized.filter((id) => !known.has(id))).toEqual([]);
  });

  it('每个设置标签都有导航图标', () => {
    const missing = TABS.map((tab) => tab.id).filter((id) => SettingsNavIcon({ id }) === null);
    expect(missing).toEqual([]);
  });
});
