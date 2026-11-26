import { describe, expect, it } from 'vitest';
import {
  resolveTerminalsSyncEnabled,
  type TerminalsSyncVisibilityInput,
} from './terminal-sync-visibility.js';

const BASE: TerminalsSyncVisibilityInput = {
  terminalPanelOpened: false,
  isFusionLayout: true,
  reviewPanelOpened: false,
  canDockSidePanel: true,
  isNarrowViewport: false,
  editorMode: false,
  editorFullScreen: false,
  hasSession: true,
  sidePanelActiveTab: 'review',
  rightOpen: false,
  rightTab: 'overview',
};

describe('resolveTerminalsSyncEnabled', () => {
  it('所有面板都关着时不查询（两种布局一致）', () => {
    expect(resolveTerminalsSyncEnabled({ ...BASE, isFusionLayout: true })).toBe(false);
    expect(resolveTerminalsSyncEnabled({ ...BASE, isFusionLayout: false })).toBe(false);
  });

  it('底部终端面板展开即查询，与布局 / 右栏状态无关', () => {
    expect(resolveTerminalsSyncEnabled({ ...BASE, terminalPanelOpened: true })).toBe(true);
    expect(
      resolveTerminalsSyncEnabled({
        ...BASE,
        terminalPanelOpened: true,
        isFusionLayout: false,
        editorMode: true,
        editorFullScreen: true,
      }),
    ).toBe(true);
  });

  it('fusion：只在停靠侧栏确实可见且停在 background tab 时查询', () => {
    const visible = { ...BASE, reviewPanelOpened: true, sidePanelActiveTab: 'background' as const };
    expect(resolveTerminalsSyncEnabled(visible)).toBe(true);

    // 侧栏收起
    expect(resolveTerminalsSyncEnabled({ ...visible, reviewPanelOpened: false })).toBe(false);
    // 视口太窄，停靠面板不渲染
    expect(resolveTerminalsSyncEnabled({ ...visible, isNarrowViewport: true })).toBe(false);
    // 视口不足以停靠
    expect(resolveTerminalsSyncEnabled({ ...visible, canDockSidePanel: false })).toBe(false);
    // 没有会话
    expect(resolveTerminalsSyncEnabled({ ...visible, hasSession: false })).toBe(false);
    // 其他 tab 不消费终端数据
    expect(resolveTerminalsSyncEnabled({ ...visible, sidePanelActiveTab: 'code' })).toBe(false);
  });

  it('classic：右栏只有终端 / 后台任务 tab 才查询', () => {
    const classic = { ...BASE, isFusionLayout: false };
    expect(
      resolveTerminalsSyncEnabled({ ...classic, rightOpen: true, rightTab: 'terminals' }),
    ).toBe(true);
    expect(
      resolveTerminalsSyncEnabled({ ...classic, rightOpen: true, rightTab: 'background' }),
    ).toBe(true);
    expect(resolveTerminalsSyncEnabled({ ...classic, rightOpen: true, rightTab: 'overview' })).toBe(
      false,
    );
    expect(
      resolveTerminalsSyncEnabled({ ...classic, rightOpen: false, rightTab: 'terminals' }),
    ).toBe(false);
  });

  it('放大态隐藏整块工作台时不查询', () => {
    expect(
      resolveTerminalsSyncEnabled({
        ...BASE,
        isFusionLayout: false,
        rightOpen: true,
        rightTab: 'terminals',
        editorMode: true,
        editorFullScreen: true,
      }),
    ).toBe(false);
  });
});
