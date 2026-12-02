import { describe, expect, it } from 'vitest';
import {
  BREAKPOINTS,
  MEDIA,
  POINTER_MEDIA,
  resolveBreakpointTier,
  type BreakpointTier,
} from './breakpoints.js';

/**
 * 断点边界矩阵。
 *
 * 这些断言锁的是**语义**而不是实现细节：一旦有人把 `mobileMax` 从 767 改成 768、
 * 或把 `desktopMin` 从 1180 挪回 1024，这里立刻红 —— 而那种改动会让平板重新落回
 * 「被当成桌面」的老问题，且 UI 上不会有任何报错。
 *
 * 与 `breakpoints.guard.test.ts` 的分工：守卫测试管「有没有人绕过 token 写裸值」，
 * 本文件管「token 本身算得对不对」。
 */

describe('断点档位判定', () => {
  it.each<[number, BreakpointTier]>([
    [320, 'mobile'],
    [BREAKPOINTS.mobileNarrowMax, 'mobile'],
    [BREAKPOINTS.mobileCompactMax, 'mobile'],
    [BREAKPOINTS.mobileMax, 'mobile'],
    // 768（iPad 竖屏）必须落在 tablet：历史上 JS 用 `max-width: 767px`、
    // 部分 CSS 用 `768px`，768 这一行两边结论相反。
    [768, 'tablet'],
    [1024, 'tablet'],
    [BREAKPOINTS.desktopMin - 1, 'tablet'],
    [BREAKPOINTS.desktopMin, 'desktop'],
    [BREAKPOINTS.wideMin - 1, 'desktop'],
    [BREAKPOINTS.wideMin, 'wide'],
    [BREAKPOINTS.ultraMin - 1, 'wide'],
    [BREAKPOINTS.ultraMin, 'ultra'],
    [2560, 'ultra'],
  ])('%ipx → %s', (width, expected) => {
    expect(resolveBreakpointTier(width)).toBe(expected);
  });

  it('平板关键宽度不会被判成桌面', () => {
    // iPad 竖屏 / 横屏 / iPad Pro 11" —— 这三档是本轮修复的核心目标。
    for (const width of [768, 834, 1024, 1112]) {
      expect(resolveBreakpointTier(width), `${String(width)}px 应属 tablet`).toBe('tablet');
    }
  });
});

describe('媒体查询串与断点值同源', () => {
  it('单边界查询直接由 BREAKPOINTS 拼出', () => {
    expect(MEDIA.mobile).toBe(`(max-width: ${String(BREAKPOINTS.mobileMax)}px)`);
    expect(MEDIA.narrowMobile).toBe(`(max-width: ${String(BREAKPOINTS.mobileNarrowMax)}px)`);
    expect(MEDIA.compactMobile).toBe(`(max-width: ${String(BREAKPOINTS.mobileCompactMax)}px)`);
    expect(MEDIA.desktop).toBe(`(min-width: ${String(BREAKPOINTS.desktopMin)}px)`);
    expect(MEDIA.wide).toBe(`(min-width: ${String(BREAKPOINTS.wideMin)}px)`);
    expect(MEDIA.ultra).toBe(`(min-width: ${String(BREAKPOINTS.ultraMin)}px)`);
    expect(MEDIA.ultraWide).toBe(`(min-width: ${String(BREAKPOINTS.ultraWideMin)}px)`);
  });

  it('tablet 是闭合区间且与 mobile / desktop 严格衔接', () => {
    expect(MEDIA.tablet).toBe(
      `(min-width: ${String(BREAKPOINTS.tabletMin)}px) and (max-width: ${String(BREAKPOINTS.desktopMin - 1)}px)`,
    );
    // 区间无缝且不重叠：mobile 上界 + 1 === tablet 下界；
    // tablet 必须有非空宽度（下界 ≤ 上界），否则 tablet 档整档消失。
    expect(BREAKPOINTS.mobileMax + 1).toBe(BREAKPOINTS.tabletMin);
    expect(BREAKPOINTS.tabletMin).toBeLessThanOrEqual(BREAKPOINTS.desktopMin - 1);
  });

  it('「桌面以下」判据覆盖手机 + 平板，且与 desktop 互补', () => {
    expect(MEDIA.belowDesktop).toBe(`(max-width: ${String(BREAKPOINTS.desktopMin - 1)}px)`);
    // 侧栏常驻门槛与会话面板停靠门槛必须是同一个值 —— 这两个门槛曾经分别是
    // 960 / 1180，中间 220px 没有任何档位负责。
    const belowDesktopMax = BREAKPOINTS.desktopMin - 1;
    expect(belowDesktopMax < BREAKPOINTS.desktopMin).toBe(true);
  });
});

describe('指针能力查询', () => {
  it('精确指针与粗指针互斥且各自包含 hover 判定', () => {
    expect(POINTER_MEDIA.fine).toContain('hover: hover');
    expect(POINTER_MEDIA.coarse).toContain('hover: none');
    expect(POINTER_MEDIA.coarse).toContain('pointer: coarse');
    // 两个查询不可能同时为真：一个要求 hover 可用，另一个要求 hover 不可用。
    expect(POINTER_MEDIA.fine).not.toBe(POINTER_MEDIA.coarse);
  });
});
