// @vitest-environment jsdom
/**
 * TeamStatusBar · 操作按钮事件与状态条渲染测试
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useHandoffStore, useLayerStore } from '../../../../../stores/team/team-events.js';
import { TeamStatusBar } from './TeamStatusBar.js';
import statusBarSource from './TeamStatusBar.tsx?raw';

afterEach(() => {
  cleanup();
  useHandoffStore.setState({ handoffs: new Map() });
  useLayerStore.setState({ nodes: new Map() });
  vi.restoreAllMocks();
});

describe('TeamStatusBar', () => {
  it('已暂停时显示恢复按钮并透传点击回调', () => {
    const onResumeAll = vi.fn();
    render(
      <div className="team-v2-root">
        <TeamStatusBar paused onResumeAll={onResumeAll} />
      </div>,
    );
    expect(screen.getByText('已暂停')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '恢复全部' }));
    expect(onResumeAll).toHaveBeenCalledTimes(1);
  });

  it('没有 handoff 但根会话自己在流式运行时显示运行中（而非待命）', () => {
    render(
      <div className="team-v2-root">
        <TeamStatusBar sessionRunning onPauseAll={vi.fn()} />
      </div>,
    );
    expect(screen.getByText('运行中')).toBeTruthy();
    expect(screen.queryByText('待命')).toBeNull();
  });

  it('操作按钮的 Enter / 空格 keydown 不冒泡到父级 role=button 触发器', () => {
    const onWrapperKeyDown = vi.fn((event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
      }
    });
    render(
      <div role="button" tabIndex={0} onKeyDown={onWrapperKeyDown}>
        <TeamStatusBar
          onPauseAll={vi.fn()}
          onRetryFailed={vi.fn()}
          onFocusFail={vi.fn()}
          onToggleFocus={vi.fn()}
        />
      </div>,
    );

    for (const name of ['暂停全部', '重试失败', '定位失败', '专注对话']) {
      const button = screen.getByRole('button', { name });
      for (const key of ['Enter', ' ']) {
        // fireEvent 返回 false 表示事件被 preventDefault，按钮激活会被取消
        expect(fireEvent.keyDown(button, { key })).toBe(true);
      }
    }
    expect(onWrapperKeyDown).not.toHaveBeenCalled();
  });

  it('操作按钮点击各自只触发对应回调一次', () => {
    const onPauseAll = vi.fn();
    const onRetryFailed = vi.fn();
    const onFocusFail = vi.fn();
    const onToggleFocus = vi.fn();
    render(
      <div className="team-v2-root">
        <TeamStatusBar
          onPauseAll={onPauseAll}
          onRetryFailed={onRetryFailed}
          onFocusFail={onFocusFail}
          onToggleFocus={onToggleFocus}
        />
      </div>,
    );
    fireEvent.click(screen.getByRole('button', { name: '暂停全部' }));
    fireEvent.click(screen.getByRole('button', { name: '重试失败' }));
    fireEvent.click(screen.getByRole('button', { name: '定位失败' }));
    fireEvent.click(screen.getByRole('button', { name: '专注对话' }));
    expect(onPauseAll).toHaveBeenCalledTimes(1);
    expect(onRetryFailed).toHaveBeenCalledTimes(1);
    expect(onFocusFail).toHaveBeenCalledTimes(1);
    expect(onToggleFocus).toHaveBeenCalledTimes(1);
  });
});

/**
 * 操作按钮交互态与间距标尺守卫（台账 TB-028）。
 *
 * 原先 `BTN_STYLE` 内联 `background` 压掉了 `.team-v2-control` 的 hover / active 底色规则，
 * 激活态也用内联 `background`；同时 bar gap / chip padding / 按钮 padding / 字号 / actions gap
 * 都落在 4/8/12/16/20/24/32/48 标尺之外。
 *
 * jsdom 不参与 CSS 伪类求值与布局，这里锁住：渲染态挂类 / 无内联 background / 尺寸落标尺，
 * 以及源文件与共享 CSS 规则的存在性；真实伪类求值由当日 Chromium 验收覆盖。
 */
describe('TeamStatusBar · 操作按钮交互态与标尺（TB-028）', () => {
  it('操作按钮走共享交互类 + 本地基态类，激活态用类，无内联 background；尺寸落标尺', () => {
    render(
      <div className="team-v2-root">
        <TeamStatusBar
          focusMode
          failCount={1}
          onPauseAll={vi.fn()}
          onRetryFailed={vi.fn()}
          onFocusFail={vi.fn()}
          onToggleFocus={vi.fn()}
        />
      </div>,
    );

    const pause = screen.getByRole('button', { name: '暂停全部' });
    const retry = screen.getByRole('button', { name: '重试失败' });
    const focus = screen.getByRole('button', { name: '退出专注' });

    expect(pause.className).toBe('team-v2-control team-status-action');
    expect(retry.className).toBe('team-v2-control team-status-action');
    expect(focus.className).toBe('team-v2-control team-status-action team-status-action--active');

    for (const button of [pause, retry, focus]) {
      expect(button.style.background).toBe('');
      expect(button.style.paddingLeft).toBe('12px');
      expect(button.style.paddingRight).toBe('12px');
      expect(button.style.fontSize).toBe('10px');
    }
    // 激活态字色交给 team-status-action--active 类，不再内联覆盖。
    expect(focus.style.color).toBe('');
    expect(retry.style.color).toBe('var(--danger)');

    const bar = screen.getByRole('status');
    expect(bar.style.gap).toBe('4px');
    const actions = bar.querySelector('[data-team-status-actions="true"]') as HTMLElement;
    expect(actions.style.gap).toContain('4px');
    const chip = screen.getByText('待命');
    expect(chip.style.paddingLeft).toBe('8px');
    expect(chip.style.paddingRight).toBe('8px');
  });

  it('源文件守卫：无标尺外间距 / 半像素字号 / 内联按钮 background；共享 CSS 规则仍在', () => {
    const buttonBlock = /<button[\s\S]*?<\/button>/.exec(statusBarSource)?.[0] ?? '';
    expect(buttonBlock).toContain('team-v2-control team-status-action');
    expect(buttonBlock).toContain('team-status-action--active');
    expect(buttonBlock).not.toMatch(/background\s*:/);

    const btnStyleStart = statusBarSource.indexOf('const BTN_STYLE');
    const btnStyleEnd = statusBarSource.indexOf('};', btnStyleStart);
    expect(btnStyleStart).toBeGreaterThan(-1);
    const btnStyleBlock = statusBarSource.slice(btnStyleStart, btnStyleEnd);
    expect(btnStyleBlock).not.toMatch(/background\s*:/);

    expect(statusBarSource).not.toMatch(/fontSize:\s*\d+\.\d+/);
    expect(statusBarSource).not.toMatch(/gap:\s*5\b/);
    expect(statusBarSource).not.toMatch(/'0 9px'/);
    expect(statusBarSource).not.toMatch(/'0 10px'/);
    expect(statusBarSource).not.toMatch(/\b3px\b/);
    expect(statusBarSource).toContain("padding: '0 8px'");
    expect(statusBarSource).toContain("padding: '0 12px'");
    expect(statusBarSource).toContain('var(--team-status-actions-gap, 4px)');

    const stylesDir = join(dirname(fileURLToPath(import.meta.url)), '../../styles');
    const fusionSuperbarCss = readFileSync(
      join(stylesDir, 'team-runtime-fusion-superbar.css'),
      'utf8',
    );
    expect(fusionSuperbarCss).toContain('--team-status-actions-gap: 4px;');
    expect(fusionSuperbarCss).not.toContain('--team-status-actions-gap: 3px;');
    expect(fusionSuperbarCss).toContain('.team-status-action {');
    expect(fusionSuperbarCss).toContain('.team-status-action--active {');

    const teamRuntimeCss = readFileSync(join(stylesDir, 'team-runtime.css'), 'utf8');
    expect(teamRuntimeCss).toContain('.team-v2-control:hover:not(:disabled)');
    expect(teamRuntimeCss).toContain('.team-v2-control:active:not(:disabled)');
    expect(teamRuntimeCss).toContain('.team-v2-control:focus-visible');
  });
});
