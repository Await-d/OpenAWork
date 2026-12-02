import React, { type CSSProperties } from 'react';

import type { ReasoningEffort } from '../../conversation-runtime/messages/support.js';

/** 思考强度权重:滑块填充、辉光与卡片流光都按它从「淡」到「浓」分级呈现。 */
export const THINKING_INTENSITY: Record<ReasoningEffort, number> = {
  none: 0,
  minimal: 0.25,
  low: 0.45,
  medium: 0.65,
  high: 0.8,
  xhigh: 0.92,
  max: 1,
};

export function formatContextWindow(value: number | undefined): string | null {
  if (!value || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(value);
}

export const CONTEXT_WINDOW_PRESETS = [
  { value: undefined, label: '自动', detail: '使用模型预设' },
  { value: 272_000, label: '272K', detail: '适合常规长上下文' },
  { value: 400_000, label: '400K', detail: '适合中大型上下文' },
  { value: 1_000_000, label: '1M', detail: '适合超长上下文' },
] as const;

export function sameContextWindow(left: number | undefined, right: number | undefined): boolean {
  return left === right || (left === undefined && right === undefined);
}

export function CapabilityTag({
  label,
  tone = 'default',
}: {
  label: string;
  tone?: 'default' | 'accent' | 'emerald' | 'violet';
}) {
  const colorMap: Record<
    'default' | 'accent' | 'emerald' | 'violet',
    { bg: string; color: string }
  > = {
    default: { bg: 'var(--bg-overlay)', color: 'var(--fg-muted)' },
    accent: { bg: 'var(--accent-muted)', color: 'var(--accent)' },
    emerald: {
      bg: 'color-mix(in oklch, var(--success) 14%, transparent)',
      color: 'color-mix(in oklch, var(--success) 82%, var(--fg-on-accent) 18%)',
    },
    violet: {
      bg: 'color-mix(in oklch, var(--accent) 14%, transparent)',
      color: 'color-mix(in oklch, var(--accent) 78%, white 22%)',
    },
  };
  const style = colorMap[tone];

  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        height: 18,
        padding: '0 7px',
        borderRadius: 999,
        background: style.bg,
        color: style.color,
        fontSize: 9,
        fontWeight: 700,
        letterSpacing: '0.04em',
        textTransform: 'uppercase',
      }}
    >
      {label}
    </span>
  );
}

/** 浮层可用视口矩形，坐标系与 `getBoundingClientRect` 一致（相对布局视口）。 */
export interface FloatingPanelViewport {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/**
 * 浮层可用的视口矩形。
 *
 * **有 `visualViewport` 时必须用它**，不能用 `window.innerWidth/innerHeight`：
 * 移动端软键盘弹出只缩小**视觉视口**，布局视口尺寸不变，于是 `innerHeight`
 * 仍然报整个屏幕高。按它算出来的 `maxHeight` 会认为「上方还有一整屏空间」，
 * 而实际有一半压在键盘下面 —— 表现就是「打开模型列表，下面的模型点不到」。
 * `offsetTop` 同理：iOS 在键盘弹出后会把页面顶起，只按 height 算会让面板整体偏移。
 */
export function resolveFloatingViewport(): FloatingPanelViewport {
  const visual = typeof window === 'undefined' ? undefined : window.visualViewport;
  if (visual) {
    return {
      left: visual.offsetLeft,
      top: visual.offsetTop,
      width: visual.width,
      height: visual.height,
    };
  }
  return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
}

/**
 * 是否「触屏优先」设备。
 *
 * 只有一个用途：判断打开浮层时要不要自动聚焦输入框。触屏上聚焦会立刻弹出软键盘，
 * 把浮层的可用高度吃掉一半；桌面端则相反，自动聚焦省一次点击。
 *
 * 判据用 `pointer: coarse` 而不是宽度断点 —— 平板横屏可以很宽但仍是触屏，
 * 而带触摸屏的笔记本同时有精细指针（`pointer: coarse` 为 false，符合预期）。
 */
export function isCoarsePointer(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(pointer: coarse)').matches;
}

export function resolveFloatingPanelPosition(
  anchorRect: { left: number; right: number; top: number; bottom: number },
  width: number,
  maxDesiredHeight: number,
  align: 'start' | 'end' | 'center',
  preferAbove = false,
  viewport: FloatingPanelViewport = resolveFloatingViewport(),
) {
  const margin = 12;
  const gap = 6;
  // 面板自身的 CSS 上有 `max-width: min(<width>, calc(100vw - 16px))`，窄视口上
  // 真实宽度小于这里传入的 width。按压缩后的宽度算 left，面板才会贴着右边距，
  // 而不是被 `Math.min` 夹到左边距后右边空出一大块。
  const effectiveWidth = Math.min(width, Math.max(0, viewport.width - margin * 2));
  const viewportRight = viewport.left + viewport.width;
  const viewportBottom = viewport.top + viewport.height;

  // Horizontal: clamp panel within viewport
  const leftCandidate =
    align === 'start'
      ? anchorRect.left
      : align === 'center'
        ? (anchorRect.left + anchorRect.right) / 2 - effectiveWidth / 2
        : Math.max(viewport.left + margin, anchorRect.right - effectiveWidth);
  const left = Math.min(
    Math.max(viewport.left + margin, leftCandidate),
    Math.max(viewport.left + margin, viewportRight - effectiveWidth - margin),
  );

  const spaceBelow = viewportBottom - margin - anchorRect.bottom;
  const spaceAbove = anchorRect.top - (viewport.top + margin);

  // 极端矮视口（横屏 + 软键盘）下 160px 的下限本身就会溢出，按视口高收一下。
  const minimumHeight = Math.min(160, Math.max(0, viewport.height - margin * 2));

  // Decide direction: prefer above when requested (composer is at bottom),
  // otherwise follow original space-based heuristic.
  const openAbove = preferAbove
    ? spaceAbove >= 160 || spaceAbove >= spaceBelow
    : spaceBelow >= Math.min(180, maxDesiredHeight) || spaceBelow >= spaceAbove;

  if (!openAbove) {
    // Open below
    const effectiveHeight = Math.max(minimumHeight, Math.min(maxDesiredHeight, spaceBelow));
    return {
      left,
      top: Math.min(anchorRect.bottom + gap, viewportBottom - margin - effectiveHeight),
      maxHeight: effectiveHeight,
      transformOrigin:
        align === 'start'
          ? ('top left' as const)
          : align === 'center'
            ? ('top center' as const)
            : ('top right' as const),
    };
  }

  // Open above
  const effectiveHeight = Math.max(minimumHeight, Math.min(maxDesiredHeight, spaceAbove));
  return {
    left,
    top: Math.max(viewport.top + margin, anchorRect.top - effectiveHeight - gap),
    maxHeight: effectiveHeight,
    transformOrigin:
      align === 'start'
        ? ('bottom left' as const)
        : align === 'center'
          ? ('bottom center' as const)
          : ('bottom right' as const),
  };
}

/** 刷新图标：`data-refreshing` 为真时由外层 CSS 驱动旋转。 */
export function RefreshIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <polyline points="21 3 21 9 15 9" />
    </svg>
  );
}
