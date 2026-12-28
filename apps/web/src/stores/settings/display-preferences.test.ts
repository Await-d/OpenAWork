// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

const STORAGE_KEY = 'openAwork-display-preferences';

beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
});

describe('useDisplayPreferencesStore', () => {
  it('没有持久化 store 时，沿用旧版 theme 键作为初始主题模式', async () => {
    window.localStorage.setItem('theme', 'light');

    const { useDisplayPreferencesStore } = await import('./display-preferences.js');

    expect(useDisplayPreferencesStore.getState().themeMode).toBe('light');
  });

  it('已有持久化主题模式时，优先使用持久化值而不是旧版 theme 键', async () => {
    window.localStorage.setItem('theme', 'light');
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        state: {
          themeMode: 'dark',
        },
        version: 2,
      }),
    );

    const { useDisplayPreferencesStore } = await import('./display-preferences.js');

    expect(useDisplayPreferencesStore.getState().themeMode).toBe('dark');
  });

  it('旧版本持久化状态升级到 v8 时把 fileEdit 类别升级为默认展开', async () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        state: {
          toolCallsExpandedByDefault: false,
          toolExpandedOverrides: {
            bash: false,
            fileEdit: false,
            fileRead: false,
            mcp: false,
            skill: false,
            web: false,
            batch: false,
            other: false,
          },
        },
        version: 7,
      }),
    );

    const { useDisplayPreferencesStore } = await import('./display-preferences.js');

    // v8：文件编辑 / 写入默认直接展示内容变更（对齐参考实现）。
    expect(useDisplayPreferencesStore.getState().toolExpandedOverrides.fileEdit).toBe(true);
  });

  it('默认只给最新一条消息展示统计信息', async () => {
    const { useDisplayPreferencesStore } = await import('./display-preferences.js');

    expect(useDisplayPreferencesStore.getState().metaLineScope).toBe('latest');
  });

  it('超长消息折叠默认关闭，可由设置显式开启', async () => {
    const { useDisplayPreferencesStore } = await import('./display-preferences.js');

    expect(useDisplayPreferencesStore.getState().foldLongMessages).toBe(false);
    useDisplayPreferencesStore.getState().setFoldLongMessages(true);
    expect(useDisplayPreferencesStore.getState().foldLongMessages).toBe(true);
  });

  it('v8 状态升级到 v9 时不会重开用户显式关闭的 fileEdit', async () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        state: {
          metaLineScope: 'all',
          toolExpandedOverrides: {
            bash: false,
            fileEdit: false,
            fileRead: false,
            mcp: false,
            skill: false,
            web: false,
            batch: false,
            other: false,
          },
        },
        version: 8,
      }),
    );

    const { useDisplayPreferencesStore } = await import('./display-preferences.js');

    expect(useDisplayPreferencesStore.getState().toolExpandedOverrides.fileEdit).toBe(false);
    expect(useDisplayPreferencesStore.getState().metaLineScope).toBe('all');
  });

  it('「重置全部」必须把主题恢复为出厂默认，并同步镜像 key', async () => {
    // 用户当前处于非默认主题。
    window.localStorage.setItem('theme-style', 'sakura');
    window.localStorage.setItem('theme-mode', 'dark');

    const { useDisplayPreferencesStore } = await import('./display-preferences.js');
    expect(useDisplayPreferencesStore.getState().themeStyle).toBe('sakura');
    expect(useDisplayPreferencesStore.getState().themeMode).toBe('dark');

    useDisplayPreferencesStore.getState().resetToDefaults();

    // 展开 `DEFAULTS` 的旧实现会「重置」成当前值（那两项是模块加载时读的 localStorage），
    // 于是设置页写着「将全部显示设置重置为初始值」、主题却纹丝不动。
    expect(useDisplayPreferencesStore.getState().themeStyle).toBe('carbon');
    expect(useDisplayPreferencesStore.getState().themeMode).toBe('system');
    // 独立镜像 key 必须一起改：`readThemeStyle` / `readThemeMode` 优先读它们，
    // 只改 store 会让下次启动又读回旧主题（「重置后刷新一次主题又回来了」）。
    expect(window.localStorage.getItem('theme-style')).toBe('carbon');
    expect(window.localStorage.getItem('theme-mode')).toBe('system');

    // 模拟刷新：出厂默认必须被持久化下来。
    vi.resetModules();
    const reloaded = await import('./display-preferences.js');
    expect(reloaded.useDisplayPreferencesStore.getState().themeStyle).toBe('carbon');
    expect(reloaded.useDisplayPreferencesStore.getState().themeMode).toBe('system');
  });

  it('setter 写回的持久化版本号与 persist 声明一致，重载不会强制开启 fileEdit', async () => {
    const { useDisplayPreferencesStore } = await import('./display-preferences.js');

    // 用户显式关闭 fileEdit 默认展开，再触发一次普通 setter（会走手工持久化写入）。
    useDisplayPreferencesStore.getState().setToolExpandedOverride('fileEdit', false);
    useDisplayPreferencesStore.getState().setShowMetaLine(false);

    const raw = window.localStorage.getItem(STORAGE_KEY);
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw ?? '{}') as { version?: number };
    // 手工写入的 version 必须与 persist 声明的版本一致，否则下次加载会跑 migrate
    // 覆盖用户选择。**不写死具体数字**：版本号随新增设置项提升（v10 引入了
    // `executionTraceMode` / `showPinnedQuestion`），写死会让每次提版本都误报；
    // 真正要守的是下面那条「重载后用户选择必须保留」。
    expect(parsed.version).toBeGreaterThanOrEqual(10);

    // 模拟刷新：重新加载模块后，用户的显式关闭必须保留。
    vi.resetModules();
    const reloaded = await import('./display-preferences.js');
    expect(reloaded.useDisplayPreferencesStore.getState().toolExpandedOverrides.fileEdit).toBe(
      false,
    );
    expect(reloaded.useDisplayPreferencesStore.getState().showMetaLine).toBe(false);
  });
});
