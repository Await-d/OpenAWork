/**
 * team-chat-dock · 视图内对话面板布局状态（画布视图 / 3D 视图共用）
 *
 * 管理「停靠 / 浮层」切换阈值、拖拽与键盘调宽、展开 / 收起状态及 localStorage
 * 持久化。容器宽度由 `containerRef` 指向的根节点测量：
 *   - 宽度 ≥ dockMinWidth：右侧停靠，挤压主视图，默认展开；
 *   - 宽度 < dockMinWidth：右侧浮层，默认收起，可手动展开。
 *
 * 画布视图（WorkflowCanvasTab）与 3D 视图（OfficeThreeCanvas）各自传入不同的
 * 阈值与存储前缀，行为与画布视图的对话面板保持一致。
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import {
  TEAM_STATE_APPLIED_EVENT,
  notifyTeamStateChanged,
} from '../../../../utils/team/team-state-events.js';

export interface TeamChatDockOptions {
  /** localStorage 前缀：写入 `${prefix}.chatWidth` 与 `${prefix}.chatOpen`。 */
  storagePrefix: string;
  /** 容器宽度达到该阈值才停靠，否则以右侧浮层展示。 */
  dockMinWidth: number;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
  /** 停靠时为左侧主视图保留的最小宽度。 */
  minMainWidth: number;
  /** 浮层模式左右留白（对应 `max-width: calc(100% - overlayGap)`）。 */
  overlayGap?: number;
}

export interface TeamChatDockController<T extends HTMLElement = HTMLElement> {
  /** 挂到视图根节点上，用于测量容器宽度（决定停靠 / 浮层）。 */
  containerRef: RefObject<T | null>;
  /** 当前是否为停靠布局（宽度足够）。 */
  docked: boolean;
  /** 对话面板当前是否可见。 */
  visible: boolean;
  resizing: boolean;
  width: number;
  /** 经容器宽度与上下限约束后的实际面板宽度。 */
  effectiveWidth: number;
  widthLimit: number;
  minWidth: number;
  maxWidth: number;
  open: () => void;
  close: () => void;
  toggle: () => void;
  handleResizerPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  handleResizerDoubleClick: () => void;
  handleResizerKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}

function readStoredOpen(key: string): boolean | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === '1') return true;
    if (raw === '0') return false;
    return null;
  } catch (_err) {
    return null;
  }
}

function persistOpen(key: string, next: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, next ? '1' : '0');
    notifyTeamStateChanged();
  } catch (_err) {
    /* 持久化失败不影响本次调整 */
  }
}

function persistWidth(key: string, value: number): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, String(value));
    notifyTeamStateChanged();
  } catch (_err) {
    /* 持久化失败不影响本次调整 */
  }
}

function readStoredWidth(key: string, options: TeamChatDockOptions): number {
  const { defaultWidth, minWidth, maxWidth } = options;
  if (typeof window === 'undefined') return defaultWidth;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return defaultWidth;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return defaultWidth;
    return Math.max(minWidth, Math.min(maxWidth, Math.round(parsed)));
  } catch (_err) {
    return defaultWidth;
  }
}

export function useTeamChatDock<T extends HTMLElement = HTMLDivElement>(
  options: TeamChatDockOptions,
): TeamChatDockController<T> {
  const {
    storagePrefix,
    dockMinWidth,
    defaultWidth,
    minWidth,
    maxWidth,
    minMainWidth,
    overlayGap = 16,
  } = options;
  const widthKey = `${storagePrefix}.chatWidth`;
  const openKey = `${storagePrefix}.chatOpen`;

  const containerRef = useRef<T | null>(null);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  // null = 跟随停靠状态（宽屏默认开、窄屏默认关）；true / false = 用户显式开关。
  const [openState, setOpenState] = useState<boolean | null>(() => readStoredOpen(openKey));
  const [width, setWidth] = useState<number>(() => readStoredWidth(widthKey, options));
  const [resizing, setResizing] = useState(false);

  const docked = containerWidth === null ? true : containerWidth >= dockMinWidth;
  const visible = docked ? openState !== false : openState === true;
  const widthLimit =
    containerWidth !== null
      ? Math.min(
          maxWidth,
          Math.max(minWidth, containerWidth - (docked ? minMainWidth : overlayGap)),
        )
      : maxWidth;
  const effectiveWidth = Math.max(minWidth, Math.min(widthLimit, width));

  const clampWidth = useCallback(
    (value: number): number => Math.max(minWidth, Math.min(maxWidth, Math.round(value))),
    [minWidth, maxWidth],
  );

  useEffect(() => {
    persistWidth(widthKey, width);
  }, [width, widthKey]);

  // 工作台现场从后台回灌后同步当前停靠面板的开合与宽度。
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handler = () => {
      setOpenState(readStoredOpen(openKey));
      setWidth(
        readStoredWidth(widthKey, {
          storagePrefix,
          dockMinWidth,
          defaultWidth,
          minWidth,
          maxWidth,
          minMainWidth,
          overlayGap,
        }),
      );
    };
    window.addEventListener(TEAM_STATE_APPLIED_EVENT, handler);
    return () => window.removeEventListener(TEAM_STATE_APPLIED_EVENT, handler);
  }, [
    defaultWidth,
    dockMinWidth,
    maxWidth,
    minMainWidth,
    minWidth,
    openKey,
    overlayGap,
    storagePrefix,
    widthKey,
  ]);

  useLayoutEffect(() => {
    const node = containerRef.current;
    if (!node) return undefined;
    const update = (): void => {
      const measured = node.clientWidth;
      setContainerWidth(measured > 0 ? measured : null);
    };
    update();
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(update);
      observer.observe(node);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  const prevDockedRef = useRef<boolean | null>(null);
  useEffect(() => {
    // 首次测量（containerWidth 从 null 收敛到实际宽度）不算布局切换，避免把持久化的展开态冲掉。
    if (containerWidth === null) return;
    const previous = prevDockedRef.current;
    prevDockedRef.current = docked;
    if (previous === true && !docked) {
      setOpenState(false);
    }
  }, [docked, containerWidth]);

  const open = useCallback(() => {
    setOpenState(true);
    persistOpen(openKey, true);
  }, [openKey]);

  const close = useCallback(() => {
    setOpenState(false);
    persistOpen(openKey, false);
  }, [openKey]);

  const toggle = useCallback(() => {
    if (visible) close();
    else open();
  }, [close, open, visible]);

  const handleResizerPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = effectiveWidth;
      setResizing(true);
      const onMove = (moveEvent: PointerEvent): void => {
        const next = clampWidth(startWidth + (startX - moveEvent.clientX));
        setWidth(Math.min(widthLimit, next));
      };
      const onUp = (): void => {
        setResizing(false);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [clampWidth, effectiveWidth, widthLimit],
  );

  const handleResizerDoubleClick = useCallback(() => {
    setWidth(defaultWidth);
  }, [defaultWidth]);

  const handleResizerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 48 : 24;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        setWidth(Math.min(widthLimit, clampWidth(effectiveWidth + step)));
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        setWidth(Math.max(minWidth, clampWidth(effectiveWidth - step)));
      } else if (event.key === 'Home') {
        event.preventDefault();
        setWidth(defaultWidth);
      }
    },
    [clampWidth, defaultWidth, effectiveWidth, minWidth, widthLimit],
  );

  // 返回对象保持引用稳定：调用方把 dock 传给 memo 化的 TeamChatDock，
  // 避免父组件因对话流式更新 / 面板状态重渲染时连带重渲染整个对话树。
  return useMemo(
    () => ({
      containerRef,
      docked,
      visible,
      resizing,
      width,
      effectiveWidth,
      widthLimit,
      minWidth,
      maxWidth,
      open,
      close,
      toggle,
      handleResizerPointerDown,
      handleResizerDoubleClick,
      handleResizerKeyDown,
    }),
    [
      containerRef,
      docked,
      visible,
      resizing,
      width,
      effectiveWidth,
      widthLimit,
      minWidth,
      maxWidth,
      open,
      close,
      toggle,
      handleResizerPointerDown,
      handleResizerDoubleClick,
      handleResizerKeyDown,
    ],
  );
}
