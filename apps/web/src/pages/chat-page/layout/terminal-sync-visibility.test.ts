import { describe, expect, it } from 'vitest';
import {
  resolveTerminalsSyncEnabled,
  type TerminalsSyncVisibilityInput,
} from './terminal-sync-visibility.js';

const BASE: TerminalsSyncVisibilityInput = {
  terminalPanelOpened: false,
  isFusionLayout: true,
  sidePanelPresentation: 'hidden',
  editorMode: false,
  editorFullScreen: false,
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

  it('fusion：停靠或浮层可见且停在 background tab 时查询', () => {
    expect(
      resolveTerminalsSyncEnabled({
        ...BASE,
        sidePanelPresentation: 'docked',
        sidePanelActiveTab: 'background',
      }),
    ).toBe(true);
    // 中等视口以浮层抽屉呈现：同样可见、同样要同步，否则「后台任务」永远空态。
    expect(
      resolveTerminalsSyncEnabled({
        ...BASE,
        sidePanelPresentation: 'overlay',
        sidePanelActiveTab: 'background',
      }),
    ).toBe(true);

    // 面板不可见（收起 / 无会话 / 放大态）
    expect(
      resolveTerminalsSyncEnabled({
        ...BASE,
        sidePanelPresentation: 'hidden',
        sidePanelActiveTab: 'background',
      }),
    ).toBe(false);
    // 移动端由底部面板承接，不在此门控口径内
    expect(
      resolveTerminalsSyncEnabled({
        ...BASE,
        sidePanelPresentation: 'mobile',
        sidePanelActiveTab: 'background',
      }),
    ).toBe(false);
    // 其他 tab 不消费终端数据
    expect(
      resolveTerminalsSyncEnabled({
        ...BASE,
        sidePanelPresentation: 'docked',
        sidePanelActiveTab: 'code',
      }),
    ).toBe(false);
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
