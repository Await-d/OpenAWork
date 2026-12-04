/**
 * 待办浮层（`ChatTopBar` 顶部 popover）的定位与尺寸计算。
 *
 * ## 为什么需要这个文件
 *
 * 浮层挂在 `ChatTopBar` 内部，而顶栏根节点是 `overflow: hidden`（防止右侧 pill
 * 在窄屏换行、导致 popover 定位错乱），所以浮层只能用 `position: fixed` + 视口
 * 坐标绕开裁切。改造前那段计算只有两行：
 *
 * ```ts
 * right: Math.max(8, window.innerWidth - rect.right)
 * ```
 *
 * 两个问题在 ≤1179px 上必然发作：
 *
 * ① **右对齐只保证「右边缘不越界」，不保证「左边缘不越界」**。待办按钮不在顶栏
 *    最右侧 —— 它右边还有终端 / 会话面板 / 右面板三个 26–28px 的按钮（合计约
 *    90px）。375px 屏上 `rect.right ≈ 277`，于是 `right ≈ 98`；而宽度由 CSS
 *    的 `max-width: calc(100vw - 24px)` 给出 351px，左边缘落到 `-74px` ——
 *    半个面板在屏幕外。宽度约束管不住位置。
 * ② **宽度按内容固有宽度（`max-content`）算**。键名 / 待办标题都是
 *    `white-space: nowrap`，`max-content` 会一直撑到 `max-width` 上限，于是
 *    481–767px 区间上面板占屏宽 66%–91%，看起来就是「没有为小屏缩小」。
 *
 * 因此把定位收敛成一个纯函数：紧凑档给出**确定宽度**（`viewportWidth - 2×margin`
 * 与上限取小），并把 `right` 的上界夹到「左边缘恰好落在边距上」，从数学上排除
 * 越界；宽松档（≥1180）保持原语义（宽度交给 CSS 的 `max-content`，JS 只保证
 * 至少放得下 `TODO_PANEL_ROOMY_MIN_WIDTH`）。
 *
 * 纯函数、零 DOM：单测直接断言数值，不需要 jsdom 布局。
 */

/** 浮层与视口边缘的最小间距（px）。 */
export const TODO_PANEL_VIEWPORT_MARGIN = 8;

/** 浮层与触发按钮之间的垂直间隙（px）。 */
export const TODO_PANEL_ANCHOR_GAP = 6;

/**
 * 紧凑档（≤1179px）的宽度上限（px）。
 *
 * 340 是「能放下 `◐ 完成 3/7` + 一行待办标题（约 20 个汉字）」与「在 768–1179
 * 平板档上只占 29%–44%」之间的折中。改小会让标题全部退化成省略号，改大就回到
 * 「铺满一屏」的观感。
 */
export const TODO_PANEL_COMPACT_MAX_WIDTH = 340;

/**
 * 宽松档（≥1180px）的最小宽度（px）。
 *
 * 完整摘要按钮的文案是 `◐ 进行中：xxx · 4 项 · ▾`，浮层要能横向容纳它与
 * 一行待办标题，历史值即 320，保持不变。
 */
export const TODO_PANEL_ROOMY_MIN_WIDTH = 320;

/**
 * 浮层宽度档位。
 *
 * - `compact`：≤1179px。宽度由本模块确定，排版同步收紧（见 `chat-message.css`
 *   的 `[data-density='compact']` 规则）。
 * - `roomy`：≥1180px。宽度交给 CSS 的 `max-content`，右对齐到触发按钮。
 *
 * 判据是**视口宽度**（`MEDIA.belowDesktop`），与入口按钮的 `compact` 不是同一个
 * 概念 —— 后者看的是 `ChatTopBar` 的实测宽度（顶栏空间不足就收成徽章），768px
 * 平板收起侧栏时顶栏有 768px，按钮仍是完整摘要，但浮层必须走紧凑档。
 */
export type TodoPanelDensity = 'compact' | 'roomy';

export interface TodoPanelAnchorRect {
  /** 触发按钮的下边缘（视口坐标）。 */
  readonly bottom: number;
  /** 触发按钮的右边缘（视口坐标）。 */
  readonly right: number;
}

export interface TodoPanelPlacement {
  /** 距视口顶部的距离（px），直接写进内联 `top`。 */
  readonly top: number;
  /** 距视口右边缘的距离（px），直接写进内联 `right`。 */
  readonly right: number;
  /**
   * 紧凑档的确定宽度（px）；宽松档为 `null`（宽度由 CSS 的 `max-content` 决定）。
   *
   * `null` 而不是 `0`：调用方据此决定是否写内联 `width` —— 写成 `0` 会让宽松档
   * 也拿到一个内联宽度，`max-content` 就永远不生效了。
   */
  readonly width: number | null;
}

/**
 * 计算浮层的视口坐标。
 *
 * **不变量**（由 `todo-panel-geometry.test.ts` 钉住）：紧凑档下
 * `viewportWidth - right - width >= TODO_PANEL_VIEWPORT_MARGIN`，即左边缘永远
 * 不会跑到视口外。这条就是本函数存在的理由，改动时不得放宽。
 */
export function resolveTodoPanelPlacement(input: {
  readonly anchorRect: TodoPanelAnchorRect;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly density: TodoPanelDensity;
}): TodoPanelPlacement {
  const { anchorRect, viewportWidth, viewportHeight, density } = input;
  const margin = TODO_PANEL_VIEWPORT_MARGIN;

  // 竖直：贴在按钮下方。两端各兜一次 —— 按钮被滚出视口上沿时 `rect.bottom`
  // 可能变成负数（夹到 margin），被滚出下沿时不要让浮层从视口外开始。
  // 底边不在这里夹：由 CSS 的 `calc(100dvh - var(--todo-panel-top) - 8px)` 收，
  // 两边都夹会让 top 与实际可用高度互相追赶，反而算不准。
  const top = Math.min(
    Math.max(margin, anchorRect.bottom + TODO_PANEL_ANCHOR_GAP),
    Math.max(margin, viewportHeight - margin),
  );

  // 按钮右边缘距视口右沿的距离。按钮贴到视口外时退化为 margin。
  const anchorRight = Math.max(margin, viewportWidth - anchorRect.right);

  if (density === 'roomy') {
    // 宽度交给 CSS，这里只保证「至少放得下最小宽度」这个位置仍成立。
    const maxRight = Math.max(margin, viewportWidth - margin - TODO_PANEL_ROOMY_MIN_WIDTH);
    return { top, right: Math.max(margin, Math.min(anchorRight, maxRight)), width: null };
  }

  const width = Math.max(0, Math.min(TODO_PANEL_COMPACT_MAX_WIDTH, viewportWidth - margin * 2));
  // 上界 = 左边缘恰好落在 margin 上。宽度已按可用空间夹过，故该上界 >= margin。
  const maxRight = Math.max(margin, viewportWidth - margin - width);
  return { top, right: Math.max(margin, Math.min(anchorRight, maxRight)), width };
}
