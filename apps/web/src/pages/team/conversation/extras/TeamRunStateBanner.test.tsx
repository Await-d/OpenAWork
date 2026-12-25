// @vitest-environment jsdom
/**
 * TeamPendingInteractionChip / TeamRunStateBanner / TeamSubstateProgressBar · 渲染态与尺寸标尺守卫
 * （台账 TB-029 + TB-030）
 *
 * jsdom 不做布局，这里锁定样式契约（像素级溢出由当日 Chromium 三视口验收覆盖）：
 *  - chip：gap 8 / padding 8px 12px / 计数徽标 padding 0 4px；
 *  - banner：gap 12 / padding 8px 12px；
 *  - 双源文件 `gap` / `padding` / `margin*` 数值一律落在 4/8/12/16/20/24/32/48 标尺集合内，字号无小数；
 *  - TB-030：banner 与进度条容器 / rightSlot 组合允许折行，避免 375px 横向溢出。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  useClarificationStore,
  useHandoffStore,
  useLayerStore,
  useTeamEventsConnectionStore,
  useTeamNotificationStore,
} from '../../../../stores/team/team-events.js';
import { TeamPendingInteractionChip } from './TeamPendingInteractionChip.js';
import { TeamRunStateBanner } from './TeamRunStateBanner.js';
import { TeamSubstateProgressBar } from './TeamSubstateProgressBar.js';
import chipSource from './TeamPendingInteractionChip.tsx?raw';
import bannerSource from './TeamRunStateBanner.tsx?raw';
import substateSource from './TeamSubstateProgressBar.tsx?raw';

afterEach(() => {
  cleanup();
  useHandoffStore.setState({ handoffs: new Map() });
  useTeamEventsConnectionStore.setState({ state: 'connected' as never });
  useTeamNotificationStore.setState({ events: [] });
  useLayerStore.setState({ nodes: new Map() });
  useClarificationStore.setState({ items: [], pendingCount: 0 });
  vi.restoreAllMocks();
});

describe('TeamPendingInteractionChip', () => {
  it('待处理计数为 0 时不渲染', () => {
    const { container } = render(
      <TeamPendingInteractionChip
        pendingPermissionCount={0}
        pendingClarificationCount={0}
        onClick={vi.fn()}
      />,
    );

    expect(container.firstChild).toBeNull();
  });

  it('渲染审批 / 澄清文案与总数徽标，点击触发回调', () => {
    const onClick = vi.fn();
    render(
      <TeamPendingInteractionChip
        pendingPermissionCount={2}
        pendingClarificationCount={1}
        onClick={onClick}
      />,
    );

    const button = screen.getByRole('button', { name: '查看待处理交互' });
    expect(button.textContent).toContain('待处理');
    expect(button.textContent).toContain('3');
    expect(button.textContent).toContain('审批 2 · 澄清 1');

    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('总数超过 99 时徽标显示 99+', () => {
    render(
      <TeamPendingInteractionChip
        pendingPermissionCount={60}
        pendingClarificationCount={40}
        onClick={vi.fn()}
      />,
    );

    expect(screen.getByText('99+')).toBeTruthy();
  });

  it('渲染态间距落在标尺上', () => {
    render(
      <TeamPendingInteractionChip
        pendingPermissionCount={2}
        pendingClarificationCount={1}
        onClick={vi.fn()}
      />,
    );

    const button = screen.getByRole('button', { name: '查看待处理交互' });
    const badge = screen.getByText('3');

    expect(button.style.gap).toBe('8px');
    expect(button.style.paddingTop).toBe('8px');
    expect(button.style.paddingBottom).toBe('8px');
    expect(button.style.paddingLeft).toBe('12px');
    expect(button.style.paddingRight).toBe('12px');
    expect(badge.style.paddingLeft).toBe('4px');
    expect(badge.style.paddingRight).toBe('4px');
  });
});

describe('TeamRunStateBanner', () => {
  it('idle 且接待会话未运行时 不渲染', () => {
    const { container } = render(<TeamRunStateBanner />);

    expect(container.firstChild).toBeNull();
  });

  it('接待会话运行中时渲染 working 横幅与 rightSlot', () => {
    render(
      <TeamRunStateBanner
        receptionStateStatus="running"
        rightSlot={<button type="button">右侧操作</button>}
      />,
    );

    const banner = screen.getByRole('status', { name: '团队运行状态' });
    expect(banner.textContent).toContain('团队运行中');
    expect(banner.textContent).toContain('正在准备任务');
    expect(screen.getByRole('button', { name: '右侧操作' })).toBeTruthy();

    const detail = screen.getByTitle('正在准备任务');
    expect(detail.style.textOverflow).toBe('ellipsis');
    expect(detail.style.whiteSpace).toBe('nowrap');
  });

  it('窄屏下 banner 与 rightSlot 容器允许折行，避免 375px 横向溢出（TB-030）', () => {
    render(
      <TeamRunStateBanner
        receptionStateStatus="running"
        rightSlot={<button type="button">右侧操作</button>}
      />,
    );

    const banner = screen.getByRole('status', { name: '团队运行状态' });
    const rightSlotWrapper = screen.getByRole('button', { name: '右侧操作' }).parentElement;
    expect(banner.style.flexWrap).toBe('wrap');
    expect(rightSlotWrapper?.style.flexWrap).toBe('wrap');
    expect(rightSlotWrapper?.style.maxWidth).toBe('100%');
    expect(rightSlotWrapper?.style.minWidth).toBe('0px');
  });

  it('渲染态间距落在标尺上', () => {
    render(<TeamRunStateBanner receptionStateStatus="running" />);

    const banner = screen.getByRole('status', { name: '团队运行状态' });
    expect(banner.style.gap).toBe('12px');
    expect(banner.style.paddingTop).toBe('8px');
    expect(banner.style.paddingBottom).toBe('8px');
    expect(banner.style.paddingLeft).toBe('12px');
    expect(banner.style.paddingRight).toBe('12px');
  });
});

describe('TeamSubstateProgressBar · 窄屏折行契约（TB-030）', () => {
  it('有 substate 时容器与 rightSlot 容器允许折行', () => {
    render(
      <TeamSubstateProgressBar
        roleLayer="executor"
        substate="running"
        stateStatus="running"
        rightSlot={<button type="button">右侧操作</button>}
      />,
    );

    const bar = screen.getByLabelText('会话进度');
    const rightSlotWrapper = screen.getByRole('button', { name: '右侧操作' }).parentElement;
    expect(bar.style.flexWrap).toBe('wrap');
    expect(rightSlotWrapper?.style.flexWrap).toBe('wrap');
    expect(rightSlotWrapper?.style.maxWidth).toBe('100%');
    expect(rightSlotWrapper?.style.minWidth).toBe('0px');
  });

  it('无 substate 的 stateStatus 回退分支同样允许折行', () => {
    render(
      <TeamSubstateProgressBar
        roleLayer="executor"
        stateStatus="running"
        rightSlot={<button type="button">右侧操作</button>}
      />,
    );

    const bar = screen.getByLabelText('会话状态');
    const rightSlotWrapper = screen.getByRole('button', { name: '右侧操作' }).parentElement;
    expect(bar.style.flexWrap).toBe('wrap');
    expect(rightSlotWrapper?.style.flexWrap).toBe('wrap');
  });

  it('无 substate 且无 stateStatus 的最简分支同样允许折行', () => {
    render(
      <TeamSubstateProgressBar
        roleLayer="executor"
        rightSlot={<button type="button">右侧操作</button>}
      />,
    );

    const rightSlotWrapper = screen.getByRole('button', { name: '右侧操作' }).parentElement;
    expect(rightSlotWrapper?.parentElement?.style.flexWrap).toBe('wrap');
    expect(rightSlotWrapper?.style.flexWrap).toBe('wrap');
  });
});

const ALLOWED_SPACING_PX = new Set([0, 4, 8, 12, 16, 20, 24, 32, 48]);

function collectOffScaleSpacing(source: string): string[] {
  const pattern = /^\s*(?:gap|padding(?:[A-Z]\w*)?|margin\w*):\s*(?:'([^']+)'|(\d+))/gm;
  const offenders: string[] = [];
  for (const match of source.matchAll(pattern)) {
    const rawValue = match[1] ?? match[2] ?? '';
    for (const digits of rawValue.matchAll(/\d+/g)) {
      if (!ALLOWED_SPACING_PX.has(Number(digits[0]))) {
        offenders.push(match[0].trim());
      }
    }
  }
  return offenders;
}

describe('TeamPendingInteractionChip / TeamRunStateBanner · 尺寸标尺（TB-029）', () => {
  it('双源文件不残留标尺外间距与半像素字号', () => {
    expect(collectOffScaleSpacing(chipSource)).toEqual([]);
    expect(collectOffScaleSpacing(bannerSource)).toEqual([]);
    for (const source of [chipSource, bannerSource]) {
      expect(source).not.toMatch(/fontSize:\s*\d+\.\d+/);
    }
  });

  it('源文件锁定收敛后的标尺值', () => {
    expect(chipSource).toMatch(/gap:\s*8,/);
    expect(chipSource).toMatch(/padding:\s*'8px 12px'/);
    expect(chipSource).toMatch(/padding:\s*'0 4px'/);
    expect(bannerSource).toMatch(/gap:\s*12,/);
    expect(bannerSource).toMatch(/padding:\s*'8px 12px'/);
  });

  it('顶栏两组件源文件均声明窄屏折行（TB-030）', () => {
    expect(bannerSource).toMatch(/flexWrap:\s*'wrap'/);
    expect(bannerSource).toMatch(/maxWidth:\s*'100%'/);
    expect(substateSource).toMatch(/flexWrap:\s*'wrap'/);
    expect(substateSource).toMatch(/maxWidth:\s*'100%'/);
  });
});
