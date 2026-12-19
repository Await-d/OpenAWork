/**
 * 响应式断点的**唯一权威定义**。
 *
 * ## 为什么需要这个文件
 *
 * 收敛前 `apps/web` 里散落着 22 个不同的断点值（480 / 520 / 620 / 640 / 700 / 720 /
 * 760 / 767 / 768 / 820 / 900 / 960 / 980 / 1023 / 1100 / 1120 / 1180 / 1220 /
 * 1280 / 1320 / 1340 / 1360 / 1440 / 1500 / 1920 / 2560），于是**同一个视口宽度在不同
 * 模块会得出互相矛盾的结论**。以 iPad 横屏 1024px 为例：
 *
 * - 全局侧栏 `useLayoutShared`：>960 → 宽屏，侧栏常驻 260px
 * - 聊天会话面板 `canDockSidePanel`：<1180 → 不能停靠，退化为 overlay 抽屉
 * - 侧栏「宽」判定 `useWideViewport`：<1280 → 非宽屏
 * - 设置页 `useCompactSettingsLayout`：<1100 → 紧凑布局
 *
 * 结果是 1024px 下侧栏吃掉 260px、会话面板再叠 520px overlay，对话区只剩 244px。
 *
 * ## 五档语义
 *
 * | 档位 | 宽度 | 语义 |
 * | --- | --- | --- |
 * | `mobile` | ≤767 | 手机竖屏。底部 tab 面板承接侧面板。 |
 * | `tablet` | 768–1179 | 平板 / 小笔电。侧面板一律浮层，**禁止**停靠。 |
 * | `desktop` | ≥1180 | 会话面板可停靠（与 `canDockSidePanel` 同源）。 |
 * | `wide` | ≥1280 | 侧栏可常驻展开。 |
 * | `ultra` | ≥1440 | 内容最大宽度放宽。 |
 *
 * ## 使用约定（守卫测试会检查）
 *
 * - **JS / TS 侧禁止写裸数字**：用 `BREAKPOINTS` / `MEDIA` / `useMediaQuery`。
 * - **CSS 侧无法使用变量**（`@media (max-width: var(--bp))` 不合法，项目未接
 *   PostCSS 自定义媒体）。因此 CSS 只能写裸值，由 `breakpoints.guard.test.ts`
 *   钉住「允许出现的值」白名单；新增档位必须同时改本文件与白名单。
 * - **`mobileMax` 必须是 767 而不是 768**：JS 侧历史上用 `max-width: 767px`，而
 *   部分 CSS 写成 `max-width: 768px`，导致 768px（iPad 竖屏）这一行上 CSS 认为是
 *   移动端、JS 认为不是。统一到 767 是修正该分裂，不是放宽。
 */

/**
 * 断点像素值。**新增档位必须同时更新 `MEDIA`、`BREAKPOINT_VALUES` 与守卫测试白名单。**
 */
export const BREAKPOINTS = {
  /** 超窄手机上界（含）。标题栏折叠、composer 收紧、单列强制等「手机内的细分」。 */
  mobileNarrowMax: 520,
  /** 窄手机上界（含）。工作台隐藏标题和次要状态，保留核心操作。 */
  mobileHeaderHideMax: 560,
  /** 窄手机上界（含）。双列折单列、次要操作换行。 */
  mobileCompactMax: 640,
  /** 手机竖屏上界（含）。见文件头：必须是 767，不能是 768。 */
  mobileMax: 767,
  /** 平板区间下界（含）。 */
  tabletMin: 768,
  /** 桌面起点（含）。与会话面板停靠门槛 `canDockSidePanel` 同源。 */
  desktopMin: 1180,
  /** 宽屏起点（含）。侧栏可常驻展开。 */
  wideMin: 1280,
  /** 超宽屏起点（含）。内容最大宽度放宽。 */
  ultraMin: 1440,
  /** 宽屏工作台下界（含）。保留右侧小地图与留白。 */
  workbenchWideMin: 1600,
  /**
   * 超宽屏再细分（含）。目前只有一个消费方：`NavRail` 在这个宽度才从图标态
   * 展开成「图标 + 文字」。 1920 是「全高清」，与 1440 的「内容放宽」是两回事，
   * 所以单独一档而不是归进 `ultraMin`。
   */
  ultraWideMin: 1920,
} as const;

/** 断点档位名。 */
export type BreakpointTier = 'mobile' | 'tablet' | 'desktop' | 'wide' | 'ultra';

/**
 * 各档位对应的 `matchMedia` 查询串。
 *
 * `tablet` 是**区间**查询，其余为单边界查询。
 */
export const MEDIA = {
  /** 超窄手机（≤520）。手机档内的细分，用于标题栏折叠 / composer 收紧。 */
  narrowMobile: `(max-width: ${BREAKPOINTS.mobileNarrowMax}px)`,
  /** 窄手机（≤640）。手机档内的细分，用于双列折单列。 */
  compactMobile: `(max-width: ${BREAKPOINTS.mobileCompactMax}px)`,
  mobile: `(max-width: ${BREAKPOINTS.mobileMax}px)`,
  tablet: `(min-width: ${BREAKPOINTS.tabletMin}px) and (max-width: ${BREAKPOINTS.desktopMin - 1}px)`,
  /**
   * 「桌面以下」= 手机 + 平板。
   *
   * 这是**侧向面板的统一判据**：1180 以下既不该让全局侧栏常驻占位（会吃掉 260px），
   * 也不该让会话面板停靠。收敛前全局侧栏用 960、会话面板停靠用 1180，中间 220px
   * 没有任何档位负责 —— 1024 横屏下侧栏吃掉 260px、会话面板再叠 520px overlay，
   * 对话区只剩 244px。两者统一到 1180 后，这一档的语义才闭合。
   */
  belowDesktop: `(max-width: ${BREAKPOINTS.desktopMin - 1}px)`,
  desktop: `(min-width: ${BREAKPOINTS.desktopMin}px)`,
  wide: `(min-width: ${BREAKPOINTS.wideMin}px)`,
  ultra: `(min-width: ${BREAKPOINTS.ultraMin}px)`,
  ultraWide: `(min-width: ${BREAKPOINTS.ultraWideMin}px)`,
} as const;

/**
 * 指针能力查询。
 *
 * 平板的本体是**触屏**，而 hover 才显形的入口在触屏上不可达（`opacity: 0` 常伴随
 * `pointer-events: none`，触摸点不到、`:focus-within` 也进不去）。正确写法是把
 * **隐藏规则**包进 `POINTER_MEDIA.fine`，而不是在 `hover: none` 下补显示规则 ——
 * 后者需要为每个控件各写一条，漏一个就静默不可用。
 */
export const POINTER_MEDIA = {
  /** 精确指针（鼠标 / 触控板）：可安全使用 hover 显形。 */
  fine: '(hover: hover) and (pointer: fine)',
  /** 粗指针（手指）：hover-only 入口必须常驻，触摸目标需放大。 */
  coarse: '(hover: none), (pointer: coarse)',
} as const;

/**
 * 把宽度映射到档位（用于 JS 侧分支判断，避免各处各写一套 if-else）。
 *
 * 与 `MEDIA` 同源：`mobile` 覆盖 ≤767，`tablet` 覆盖 768–1179，其余按下界划分。
 */
export function resolveBreakpointTier(width: number): BreakpointTier {
  if (width <= BREAKPOINTS.mobileMax) return 'mobile';
  if (width < BREAKPOINTS.desktopMin) return 'tablet';
  if (width < BREAKPOINTS.wideMin) return 'desktop';
  if (width < BREAKPOINTS.ultraMin) return 'wide';
  return 'ultra';
}

/**
 * 存量断点登记表：本次收敛**未改动**的历史值及其归属。
 *
 * 收敛策略是「只合并同一意图的多种写法」，不强行归并语义不同的档位 —— 后者会
 * 在没有视觉验收的情况下引入大面积布局回归。因此：
 *
 * - 已收敛：`760` / `768` → `767`（见 `mobileMax` 注释，属修 bug）
 * - 待收敛：下表其余值保持原样，标注目标档位，后续按视觉验收逐项迁移
 *
 * 守卫测试以本表为白名单：CSS 里出现表外值即失败。
 */
export const LEGACY_BREAKPOINT_VALUES: Readonly<Record<number, readonly BreakpointTier[]>> = {
  480: ['mobile'],
  620: ['mobile'],
  700: ['mobile'],
  720: ['mobile'],
  820: ['tablet'],
  900: ['tablet'],
  960: ['tablet'],
  980: ['tablet'],
  1023: ['tablet'],
  1100: ['tablet'],
  1120: ['tablet'],
  1180: ['desktop'],
  1220: ['desktop'],
  1280: ['wide'],
  1320: ['wide'],
  1340: ['wide'],
  1360: ['wide'],
  1440: ['ultra'],
  1500: ['ultra'],
  2560: ['ultra'],
};

/** 守卫测试用：本文件定义的权威断点值集合。 */
export const BREAKPOINT_VALUES: readonly number[] = [
  BREAKPOINTS.mobileNarrowMax,
  BREAKPOINTS.mobileHeaderHideMax,
  BREAKPOINTS.mobileCompactMax,
  BREAKPOINTS.mobileMax,
  BREAKPOINTS.tabletMin,
  BREAKPOINTS.desktopMin,
  BREAKPOINTS.wideMin,
  BREAKPOINTS.ultraMin,
  BREAKPOINTS.workbenchWideMin,
  BREAKPOINTS.ultraWideMin,
];
