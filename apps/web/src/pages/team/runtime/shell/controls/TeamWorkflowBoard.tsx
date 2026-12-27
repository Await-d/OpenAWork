/**
 * 团队工作流画布 · 方案 2（画布视图）
 *
 * 与对话尾部的紧凑画布条（TeamWorkflowCanvasDock）不同，这里是完整的画布工作台：
 *   - 每个层级一张卡片，自带「层级消息 / 诊断 / 执行明细」；
 *   - 只有「团队动态」是全局面板（横跨六层下方，两列事件网格，可筛选、点击定位层级）；
 *   - 画布支持拖拽重排（吸附参考线）、平移、滚轮缩放、适应画布、小地图与节点详情浮层。
 *
 * 组件只负责渲染与交互；真实数据由 WorkflowCanvasTab 从 team runtime 注入，
 * 画布世界尺寸与卡片几何为常量（1180 × 680），连线/小地图均由几何直接推导。
 */

import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  TEAM_STATE_APPLIED_EVENT,
  notifyTeamStateChanged,
} from '../../../../../utils/team/team-state-events.js';
import {
  getWorkflowLayer,
  resolveTeamDynamicEntryLayer,
  type WorkflowLayerId,
} from './team-workflow-canvas-model.js';
import type { TeamWorkflowBoardModel } from './team-workflow-board-model.js';
import {
  AUTO_FEED_MIN_ROWS,
  CARD_SIZE,
  FEED_HEIGHT,
  FEED_MAX_HEIGHT,
  FEED_MIN_HEIGHT,
  FEED_WIDTH,
  FEED_Y,
  MAX_SCALE,
  MIN_SCALE,
  WORLD_WIDTH,
  buildBoardEdges,
  canFocusCardVisible,
  clamp,
  clampView,
  computeAutoFeedHeight,
  computeFitView,
  computeSnap,
  computeWorldHeight,
  createDefaultLayout,
  getCardRect,
  snapFeedHeightToRows,
  type BoardCardId,
  type BoardLayout,
  type BoardView,
} from './team-workflow-board-geometry.js';
import { LayerCard, LayerMemberShelf } from './TeamWorkflowBoardLayers.js';
import { AllTeamDynamicsDialog, GlobalFeedPanel } from './TeamWorkflowBoardFeed.js';
import { LayerInspector } from './TeamWorkflowBoardInspector.js';
import './team-workflow-board.css';
import './team-workflow-board-overlays.css';

export interface TeamWorkflowBoardProps {
  readonly model: TeamWorkflowBoardModel;
  readonly onRetryFailed?: () => void;
  readonly retrying?: boolean;
  readonly onDismissFailed?: (handoffIds: readonly string[]) => void;
  readonly dismissingHandoffIds?: readonly string[];
  readonly onBackToConversation?: () => void;
  /** HUD 追加操作（如画布内对话面板的展开按钮），由外层装配避免与右上角小地图重叠。 */
  readonly hudExtra?: ReactNode;
}

const EMPTY_IDS: readonly string[] = [];
const FEED_HEIGHT_STORAGE_KEY = 'teamV2.workflowCanvas.feedHeight';
const LAYOUT_STORAGE_KEY = 'teamV2.workflowCanvas.layout';
const VIEW_STORAGE_KEY = 'teamV2.workflowCanvas.view';
/** 卡片拖拽的安全坐标上限：不做视口 / 世界边界限制，仅防止异常数据 */
const CARD_DRAG_LIMIT = 1_000_000;
/** 详情浮层默认尺寸与可拖动 / 可调整大小的边界约束。 */
const INSPECTOR_DEFAULT_WIDTH = 320;
const INSPECTOR_MIN_WIDTH = 280;
const INSPECTOR_MIN_HEIGHT = 240;
const INSPECTOR_EDGE_GAP = 12;
const INSPECTOR_BOTTOM_GAP = 64;
const INSPECTOR_NARROW_BREAKPOINT = 900;
type InspectorResizeDirection = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
const INSPECTOR_RESIZE_DIRECTIONS: readonly InspectorResizeDirection[] = [
  'n',
  's',
  'e',
  'w',
  'ne',
  'nw',
  'se',
  'sw',
];
interface InspectorRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}
/** 旧版默认高度（只能露出 1.5 行动态）；存量值等于它时视为未自定义。 */
const LEGACY_FEED_HEIGHT = 196;
/** 历史默认布局下的团队动态面板 y：成员架上线后这些旧默认值需要下移到 FEED_Y，避免与成员架重叠。 */
const LEGACY_FEED_Y_VALUES: ReadonlySet<number> = new Set([418, 442, 450]);

function clampFeedHeight(value: number): number {
  return Math.max(FEED_MIN_HEIGHT, Math.min(FEED_MAX_HEIGHT, Math.round(value)));
}

interface StoredFeedState {
  readonly height: number;
  /** 未自定义高度时自动按舞台铺满（按整行对齐）；拖拽 / 键盘调整后转为自定义。 */
  readonly auto: boolean;
}

function readStoredFeed(): StoredFeedState {
  try {
    const raw = window.localStorage.getItem(FEED_HEIGHT_STORAGE_KEY);
    if (!raw) {
      return { height: FEED_HEIGHT, auto: true };
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      return { height: FEED_HEIGHT, auto: true };
    }
    // 旧默认 196 与两行默认 232 都视为未自定义，交给自动铺满
    if (parsed === LEGACY_FEED_HEIGHT || parsed === FEED_HEIGHT) {
      return { height: FEED_HEIGHT, auto: true };
    }
    return { height: clampFeedHeight(parsed), auto: false };
  } catch {
    return { height: FEED_HEIGHT, auto: true };
  }
}

function readStoredLayout(): BoardLayout {
  const fallback = createDefaultLayout();
  try {
    const raw = window.localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) {
      return fallback;
    }
    const parsed = JSON.parse(raw) as Partial<
      Record<BoardCardId, { readonly x?: unknown; readonly y?: unknown }>
    >;
    if (!parsed || typeof parsed !== 'object') {
      return fallback;
    }
    const maxY = CARD_DRAG_LIMIT;
    const next: BoardLayout = { ...fallback };
    for (const id of Object.keys(fallback) as BoardCardId[]) {
      const item = parsed[id];
      const x = Number(item?.x);
      const y = Number(item?.y);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        const nextY = id === 'feed' && LEGACY_FEED_Y_VALUES.has(Math.round(y)) ? FEED_Y : y;
        next[id] = {
          // 卡片可拖到世界左上角之外，读取时不按世界边界回夹，只在极端脏数据时兜底
          x: Math.round(clamp(x, -CARD_DRAG_LIMIT, CARD_DRAG_LIMIT)),
          y: Math.round(clamp(nextY, -CARD_DRAG_LIMIT, maxY)),
        };
      }
    }
    return next;
  } catch {
    return fallback;
  }
}

function readStoredView(): BoardView | null {
  try {
    const raw = window.localStorage.getItem(VIEW_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<BoardView>;
    const scale = Number(parsed.scale);
    const panX = Number(parsed.panX);
    const panY = Number(parsed.panY);
    if (!Number.isFinite(scale) || !Number.isFinite(panX) || !Number.isFinite(panY)) {
      return null;
    }
    return {
      scale: clamp(scale, MIN_SCALE, MAX_SCALE),
      panX,
      panY,
      fitMode: parsed.fitMode !== false,
    };
  } catch {
    return null;
  }
}

export function TeamWorkflowBoard({
  model,
  onRetryFailed,
  retrying = false,
  onDismissFailed,
  dismissingHandoffIds = EMPTY_IDS,
  onBackToConversation,
  hudExtra,
}: TeamWorkflowBoardProps) {
  const [layout, setLayout] = useState<BoardLayout>(readStoredLayout);
  const [view, setView] = useState<BoardView>(
    () => readStoredView() ?? { panX: 0, panY: 0, scale: 1, fitMode: true },
  );
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [selectedLayer, setSelectedLayer] = useState<WorkflowLayerId | null>(null);
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null);
  const [inspectorRect, setInspectorRect] = useState<InspectorRect | null>(null);
  const [hoveredLayer, setHoveredLayer] = useState<WorkflowLayerId | null>(null);
  const [feedFilter, setFeedFilter] = useState<WorkflowLayerId | 'all'>('all');
  const [storedFeed] = useState<StoredFeedState>(readStoredFeed);
  const [feedHeight, setFeedHeight] = useState<number>(storedFeed.height);
  const [feedAuto, setFeedAuto] = useState<boolean>(storedFeed.auto);
  const [feedAllOpen, setFeedAllOpen] = useState(false);
  // 自动模式：按舞台剩余高度整行铺满团队动态面板，避免画布上下出现大片留白；
  // 高度不超过现有动态所需的行数，动态较少时不撑出成片空行。
  const autoFeedHeight = feedAuto
    ? computeAutoFeedHeight({
        stageWidth: stageSize.width,
        stageHeight: stageSize.height,
        minRows: AUTO_FEED_MIN_ROWS,
        maxHeight: Math.min(
          FEED_MAX_HEIGHT,
          snapFeedHeightToRows(Math.max(2, Math.ceil(model.entries.length / 2))),
        ),
      })
    : null;
  const effectiveFeedHeight = autoFeedHeight ?? feedHeight;
  const worldHeight = computeWorldHeight(effectiveFeedHeight);
  const [draggingId, setDraggingId] = useState<BoardCardId | null>(null);
  const [dragGuides, setDragGuides] = useState<{ x: number | null; y: number | null } | null>(null);
  const [panning, setPanning] = useState(false);
  const [pinching, setPinching] = useState(false);
  const [spacePanReady, setSpacePanReady] = useState(false);
  const [animating, setAnimating] = useState(false);
  const [pingLayer, setPingLayer] = useState<WorkflowLayerId | null>(null);

  const stageRef = useRef<HTMLElement | null>(null);
  const layoutRef = useRef(layout);
  const viewRef = useRef(view);
  const feedHeightRef = useRef(effectiveFeedHeight);
  const worldHeightRef = useRef(worldHeight);
  layoutRef.current = layout;
  viewRef.current = view;
  feedHeightRef.current = effectiveFeedHeight;
  worldHeightRef.current = worldHeight;
  const suppressClickRef = useRef(0);
  const spacePressedRef = useRef(false);
  /** 当前按在舞台上的触摸指针（用于双指捏合）；非触摸指针不进这张表。 */
  const touchPointersRef = useRef(new Map<number, { x: number; y: number }>());
  /** 捏合开始时的基准：两指距离 / 中点 / 视口，缩放全程以它为参照。 */
  const pinchRef = useRef<{
    readonly startDistance: number;
    readonly startMidX: number;
    readonly startMidY: number;
    readonly startView: BoardView;
  } | null>(null);
  /** 当前进行中的手势（平移 / 卡片拖拽）的取消函数；捏合开始时先取消旧手势。 */
  const cancelActiveGestureRef = useRef<(() => void) | null>(null);
  const pingTimerRef = useRef<number | null>(null);
  const animTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return undefined;
    }
    const update = () => setStageSize({ width: stage.clientWidth, height: stage.clientHeight });
    update();
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(update);
      observer.observe(stage);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  useEffect(() => {
    try {
      if (feedAuto) {
        window.localStorage.removeItem(FEED_HEIGHT_STORAGE_KEY);
      } else {
        window.localStorage.setItem(FEED_HEIGHT_STORAGE_KEY, String(feedHeight));
      }
      notifyTeamStateChanged();
    } catch {
      /* 持久化失败不影响本次调整 */
    }
  }, [feedAuto, feedHeight]);

  useEffect(() => {
    try {
      window.localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(layout));
      notifyTeamStateChanged();
    } catch {
      /* 持久化失败不影响本次调整 */
    }
  }, [layout]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        window.localStorage.setItem(VIEW_STORAGE_KEY, JSON.stringify(view));
        notifyTeamStateChanged();
      } catch {
        /* 持久化失败不影响本次调整 */
      }
    }, 150);
    return () => window.clearTimeout(timer);
  }, [view]);

  // 工作台现场从后台回灌后同步画布布局 / 视口 / 动态区高度。
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handler = () => {
      const storedFeed = readStoredFeed();
      setFeedHeight(storedFeed.height);
      setFeedAuto(storedFeed.auto);
      setLayout(readStoredLayout());
      const storedView = readStoredView();
      if (storedView) {
        setView(storedView);
      }
    };
    window.addEventListener(TEAM_STATE_APPLIED_EVENT, handler);
    return () => window.removeEventListener(TEAM_STATE_APPLIED_EVENT, handler);
  }, []);

  useEffect(() => {
    if (stageSize.width <= 0 || stageSize.height <= 0) {
      return;
    }
    setView((current) =>
      current.fitMode
        ? computeFitView(stageSize.width, stageSize.height, worldHeightRef.current)
        : clampView(current, stageRef.current, worldHeightRef.current),
    );
  }, [stageSize.height, stageSize.width, worldHeight]);

  // 空格按住进入平移态（输入框 / 文本域内不触发）；Esc 关闭节点详情浮层。
  useEffect(() => {
    const isEditableTarget = (target: EventTarget | null): boolean =>
      target instanceof Element &&
      Boolean(target.closest('input, textarea, select, [contenteditable="true"]'));
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code === 'Space' && !isEditableTarget(event.target) && !event.defaultPrevented) {
        event.preventDefault();
        spacePressedRef.current = true;
        setSpacePanReady(true);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') {
        spacePressedRef.current = false;
        setSpacePanReady(false);
      }
    };
    const reset = () => {
      spacePressedRef.current = false;
      setSpacePanReady(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', reset);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', reset);
    };
  }, []);

  useEffect(() => {
    if (!selectedLayer && !feedAllOpen) {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (target && target.closest('input, textarea, select, [contenteditable="true"]')) {
        return;
      }
      if (feedAllOpen) {
        setFeedAllOpen(false);
        return;
      }
      setSelectedLayer(null);
      setSelectedMemberId(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedLayer, feedAllOpen]);

  useEffect(
    () => () => {
      if (pingTimerRef.current) {
        window.clearTimeout(pingTimerRef.current);
      }
      if (animTimerRef.current) {
        window.clearTimeout(animTimerRef.current);
      }
    },
    [],
  );

  const triggerAnimation = useCallback(() => {
    setAnimating(true);
    if (animTimerRef.current) {
      window.clearTimeout(animTimerRef.current);
    }
    animTimerRef.current = window.setTimeout(() => setAnimating(false), 340);
  }, []);

  const zoomAt = useCallback((clientX: number, clientY: number, factor: number) => {
    const stage = stageRef.current;
    if (!stage) {
      return;
    }
    const rect = stage.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      return;
    }
    setView((current) => {
      const nextScale = clamp(current.scale * factor, MIN_SCALE, MAX_SCALE);
      if (nextScale === current.scale) {
        return current;
      }
      const ratio = nextScale / current.scale;
      const mx = clientX - rect.left;
      const my = clientY - rect.top;
      return clampView(
        {
          scale: nextScale,
          panX: mx - (mx - current.panX) * ratio,
          panY: my - (my - current.panY) * ratio,
          fitMode: false,
        },
        stage,
        worldHeightRef.current,
      );
    });
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return undefined;
    }
    const onWheel = (event: WheelEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target && target.closest('.team-wfb-feed__list, .team-wfb-inspector')) {
        return;
      }
      event.preventDefault();
      zoomAt(event.clientX, event.clientY, Math.exp(-event.deltaY * 0.0012));
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  const focusCard = useCallback(
    (id: BoardCardId) => {
      const stage = stageRef.current;
      if (!stage) {
        return;
      }
      const rect = getCardRect(layoutRef.current[id], id, feedHeightRef.current);
      triggerAnimation();
      setView((current) => {
        const scale = clamp(Math.max(current.scale, 0.98), MIN_SCALE, MAX_SCALE);
        return clampView(
          {
            scale,
            panX: stage.clientWidth / 2 - (rect.x + rect.w / 2) * scale,
            panY: stage.clientHeight / 2 - (rect.y + rect.h / 2) * scale,
            fitMode: false,
          },
          stage,
          worldHeightRef.current,
        );
      });
    },
    [triggerAnimation],
  );

  const centerWorld = useCallback((worldX: number, worldY: number) => {
    const stage = stageRef.current;
    if (!stage || !stage.clientWidth || !stage.clientHeight) {
      return;
    }
    setView((current) =>
      clampView(
        {
          ...current,
          panX: stage.clientWidth / 2 - worldX * current.scale,
          panY: stage.clientHeight / 2 - worldY * current.scale,
          fitMode: false,
        },
        stage,
        worldHeightRef.current,
      ),
    );
  }, []);

  const pingCard = useCallback((layerId: WorkflowLayerId) => {
    setPingLayer(layerId);
    if (pingTimerRef.current) {
      window.clearTimeout(pingTimerRef.current);
    }
    pingTimerRef.current = window.setTimeout(() => setPingLayer(null), 950);
  }, []);

  const selectLayer = useCallback(
    (
      layerId: WorkflowLayerId,
      options: { readonly focus?: 'smart' | true; readonly ping?: boolean } = {},
    ) => {
      setSelectedLayer(layerId);
      setSelectedMemberId(null);
      if (options.focus === 'smart') {
        if (!canFocusCardVisible(layerId, layoutRef.current, viewRef.current, stageRef.current)) {
          focusCard(layerId);
        }
      } else if (options.focus) {
        focusCard(layerId);
      }
      if (options.ping) {
        pingCard(layerId);
      }
    },
    [focusCard, pingCard],
  );

  const applyFit = (animate: boolean) => {
    const stage = stageRef.current;
    if (!stage) {
      return;
    }
    const next = computeFitView(stage.clientWidth, stage.clientHeight, worldHeightRef.current);
    if (animate) {
      triggerAnimation();
    }
    setView(next);
  };

  const zoomBy = (factor: number) => {
    const stage = stageRef.current;
    if (!stage) {
      return;
    }
    const rect = stage.getBoundingClientRect();
    triggerAnimation();
    zoomAt(rect.left + stage.clientWidth / 2, rect.top + stage.clientHeight / 2, factor);
  };

  const startPan = useCallback(
    (
      startX: number,
      startY: number,
      options: { readonly suppressClick?: boolean; readonly pointerId?: number } = {},
    ) => {
      const origin = { ...viewRef.current };
      const pointerId = options.pointerId;
      let moved = false;
      const onMove = (moveEvent: PointerEvent) => {
        // 多指捏合期间由 pinch 接管；其它指针的移动不参与本次平移。
        if (pinchRef.current) {
          return;
        }
        if (pointerId !== undefined && moveEvent.pointerId !== pointerId) {
          return;
        }
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;
        if (!moved && Math.hypot(dx, dy) < 3) {
          return;
        }
        moved = true;
        setPanning(true);
        setView((current) =>
          clampView(
            { ...current, panX: origin.panX + dx, panY: origin.panY + dy, fitMode: false },
            stageRef.current,
            worldHeightRef.current,
          ),
        );
      };
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (cancelActiveGestureRef.current === cleanup) {
          cancelActiveGestureRef.current = null;
        }
        setPanning(false);
      };
      const onUp = (upEvent: PointerEvent) => {
        if (pointerId !== undefined && upEvent.pointerId !== pointerId) {
          return;
        }
        cleanup();
        if (moved && options.suppressClick) {
          suppressClickRef.current = Date.now() + 250;
        }
      };
      cancelActiveGestureRef.current?.();
      cancelActiveGestureRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [],
  );

  // 触摸手势：单指平移复用 startPan；双指捏合在本 effect 里接管。
  // pointerdown 用 capture 监听，第二根手指落下时阻止事件继续下发给卡片拖拽 /
  // 舞台平移，避免「捏合时卡片跟着跑」。
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) {
      return undefined;
    }
    const pointers = touchPointersRef.current;

    const beginPinch = (): boolean => {
      const entries = Array.from(pointers.values());
      const first = entries[0];
      const second = entries[1];
      if (!first || !second) {
        return false;
      }
      const startDistance = Math.hypot(first.x - second.x, first.y - second.y);
      if (startDistance < 1) {
        return false;
      }
      pinchRef.current = {
        startDistance,
        startMidX: (first.x + second.x) / 2,
        startMidY: (first.y + second.y) / 2,
        startView: { ...viewRef.current },
      };
      // 捏合接管：取消进行中的平移 / 卡片拖拽，避免松掉一根手指后旧手势复活。
      cancelActiveGestureRef.current?.();
      cancelActiveGestureRef.current = null;
      setPinching(true);
      setPanning(false);
      setDraggingId(null);
      setDragGuides(null);
      return true;
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== 'touch') {
        return;
      }
      // HUD / 缩放条 / 详情浮层 / 动态列表有自己的点击与滚动：不从这些区域起手捏合，
      // 避免把按钮点击或列表滑动误判成缩放。
      const target = event.target instanceof Element ? event.target : null;
      if (
        target?.closest(
          '.team-wfb-hud, .team-wfb-zoom, .team-wfb-inspector, .team-wfb-feed__list, .team-wfb-all-feed-backdrop',
        )
      ) {
        return;
      }
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 2 && !pinchRef.current && beginPinch()) {
        event.stopPropagation();
        event.preventDefault();
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType !== 'touch' || !pointers.has(event.pointerId)) {
        return;
      }
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const pinch = pinchRef.current;
      if (!pinch) {
        return;
      }
      const entries = Array.from(pointers.values());
      const first = entries[0];
      const second = entries[1];
      if (!first || !second) {
        return;
      }
      const distance = Math.hypot(first.x - second.x, first.y - second.y);
      if (distance < 1) {
        return;
      }
      const rect = stage.getBoundingClientRect();
      if (!rect.width || !rect.height) {
        return;
      }
      const nextScale = clamp(
        pinch.startView.scale * (distance / pinch.startDistance),
        MIN_SCALE,
        MAX_SCALE,
      );
      // 捏合中心对应的世界点要始终跟着两指中点走（既缩放也平移）。
      const startMidX = pinch.startMidX - rect.left;
      const startMidY = pinch.startMidY - rect.top;
      const midX = (first.x + second.x) / 2 - rect.left;
      const midY = (first.y + second.y) / 2 - rect.top;
      const worldX = (startMidX - pinch.startView.panX) / pinch.startView.scale;
      const worldY = (startMidY - pinch.startView.panY) / pinch.startView.scale;
      setView(
        clampView(
          {
            scale: nextScale,
            panX: midX - worldX * nextScale,
            panY: midY - worldY * nextScale,
            fitMode: false,
          },
          stage,
          worldHeightRef.current,
        ),
      );
      event.preventDefault();
    };

    const onPointerEnd = (event: PointerEvent) => {
      if (event.pointerType !== 'touch' || !pointers.has(event.pointerId)) {
        return;
      }
      pointers.delete(event.pointerId);
      if (pointers.size < 2 && pinchRef.current) {
        pinchRef.current = null;
        setPinching(false);
        // 捏合结束后短暂屏蔽点击，避免抬指时的 click 误触卡片选中。
        suppressClickRef.current = Date.now() + 250;
        // 还有一根手指留在画布上：让它从当前位置继续平移。
        if (pointers.size === 1) {
          const remaining = Array.from(pointers.entries())[0];
          if (remaining) {
            startPan(remaining[1].x, remaining[1].y, { pointerId: remaining[0] });
          }
        }
      }
    };

    stage.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointermove', onPointerMove, { passive: false });
    window.addEventListener('pointerup', onPointerEnd);
    window.addEventListener('pointercancel', onPointerEnd);
    return () => {
      stage.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerEnd);
      window.removeEventListener('pointercancel', onPointerEnd);
      pointers.clear();
      pinchRef.current = null;
    };
  }, [startPan]);

  const handleStagePointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 && event.button !== 1) {
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    if (!target) {
      return;
    }
    if (
      target.closest(
        '.team-wfb-card, .team-wfb-members, .team-wfb-inspector-frame, .team-wfb-hud, .team-wfb-zoom, .team-wfb-minimap, .team-wfb-inspector, button, a, input, textarea, select',
      )
    ) {
      return;
    }
    event.preventDefault();
    stageRef.current?.focus({ preventScroll: true });
    setSelectedLayer(null);
    setSelectedMemberId(null);
    startPan(event.clientX, event.clientY, { pointerId: event.pointerId });
  };

  const handleCardPointerDown = (event: ReactPointerEvent<HTMLElement>, id: BoardCardId) => {
    // 中键拖动或按住空格：在卡片上同样平移画布，不触发卡片拖拽。
    if (event.button === 1 || (event.button === 0 && spacePressedRef.current)) {
      event.preventDefault();
      startPan(event.clientX, event.clientY, {
        suppressClick: true,
        pointerId: event.pointerId,
      });
      return;
    }
    if (event.button !== 0) {
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    if (!target) {
      return;
    }
    if (target.closest('button, a, input, textarea, select')) {
      return;
    }
    if (id === 'feed' && !target.closest('[data-wfb-drag-handle]')) {
      return;
    }
    event.preventDefault();
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const origin = { ...layoutRef.current[id] };
    let moved = false;
    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) {
        return;
      }
      // 双指捏合时停止拖卡片，避免缩放把卡片一起带走。
      if (pinchRef.current) {
        return;
      }
      const currentView = viewRef.current;
      const dx = (moveEvent.clientX - startX) / currentView.scale;
      const dy = (moveEvent.clientY - startY) / currentView.scale;
      if (!moved && Math.hypot(dx, dy) < 4) {
        return;
      }
      if (!moved) {
        moved = true;
        setDraggingId(id);
        setHoveredLayer(null);
      }
      const size = CARD_SIZE[id];
      const cardHeight = id === 'feed' ? feedHeightRef.current : size.h;
      const proposedX = origin.x + dx;
      const proposedY = origin.y + dy;
      const snap = computeSnap(
        id,
        proposedX,
        proposedY,
        size.w,
        cardHeight,
        layoutRef.current,
        currentView.scale,
        feedHeightRef.current,
      );
      // 卡片拖拽不做世界 / 视口边界限制：任意方向（含左上角之外）都可移动，必要时平移画布找回
      const nextX = Math.round(clamp(proposedX + snap.dx, -CARD_DRAG_LIMIT, CARD_DRAG_LIMIT));
      const nextY = Math.round(clamp(proposedY + snap.dy, -CARD_DRAG_LIMIT, CARD_DRAG_LIMIT));
      setDragGuides({ x: snap.guideX, y: snap.guideY });
      setLayout((current) => ({ ...current, [id]: { x: nextX, y: nextY } }));
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (cancelActiveGestureRef.current === cleanup) {
        cancelActiveGestureRef.current = null;
      }
      setDraggingId(null);
      setDragGuides(null);
    };
    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) {
        return;
      }
      cleanup();
      if (moved) {
        suppressClickRef.current = Date.now() + 250;
      }
    };
    cancelActiveGestureRef.current?.();
    cancelActiveGestureRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const handleNodeClick = (layerId: WorkflowLayerId) => {
    if (Date.now() < suppressClickRef.current) {
      return;
    }
    setSelectedMemberId(null);
    setSelectedLayer((current) => (current === layerId ? null : layerId));
  };

  /** 点击具体成员：选中该层并直接打开该成员的详细对话视图。 */
  const selectMember = (layerId: WorkflowLayerId, memberId: string) => {
    setSelectedLayer(layerId);
    setSelectedMemberId(memberId);
    pingCard(layerId);
  };

  const handleNodeDoubleClick = (layerId: WorkflowLayerId) => {
    suppressClickRef.current = Date.now() + 250;
    selectLayer(layerId, { focus: true, ping: true });
  };

  const handleMinimapBlockClick = (id: BoardCardId) => {
    if (id === 'feed') {
      focusCard('feed');
      return;
    }
    selectLayer(id, { focus: true, ping: true });
  };

  const handleMinimapPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    if (target && target.closest('[data-wfb-minimap-id]')) {
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      return;
    }
    event.preventDefault();
    const moveTo = (clientX: number, clientY: number) => {
      centerWorld(
        ((clientX - rect.left) / rect.width) * WORLD_WIDTH,
        ((clientY - rect.top) / rect.height) * worldHeightRef.current,
      );
    };
    moveTo(event.clientX, event.clientY);
    const onMove = (moveEvent: PointerEvent) => moveTo(moveEvent.clientX, moveEvent.clientY);
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const handleStageKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target && target.closest('input, textarea, select, [contenteditable="true"]')) {
      return;
    }
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      zoomBy(1.15);
      return;
    }
    if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      zoomBy(1 / 1.15);
      return;
    }
    if (event.key === '0') {
      event.preventDefault();
      applyFit(true);
      return;
    }
    const step = event.shiftKey ? 180 : 60;
    let dx = 0;
    let dy = 0;
    if (event.key === 'ArrowLeft') {
      dx = step;
    } else if (event.key === 'ArrowRight') {
      dx = -step;
    } else if (event.key === 'ArrowUp') {
      dy = step;
    } else if (event.key === 'ArrowDown') {
      dy = -step;
    } else {
      return;
    }
    event.preventDefault();
    setView((current) =>
      clampView(
        { ...current, panX: current.panX + dx, panY: current.panY + dy, fitMode: false },
        stageRef.current,
        worldHeightRef.current,
      ),
    );
  };

  const handleFeedResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = feedHeightRef.current;
    // 手动调整即退出自动铺满，并以当前实际高度为起点，避免从自动高度跳到旧的手动值
    setFeedHeight(startHeight);
    setFeedAuto(false);
    // 拖动期间冻结适配缩放，避免高度增长触发重排导致手柄与指针错位；松手后再恢复适配。
    const wasFit = viewRef.current.fitMode;
    if (wasFit) {
      setView((current) => ({ ...current, fitMode: false }));
    }
    const onMove = (moveEvent: PointerEvent) => {
      const scale = viewRef.current.scale || 1;
      const deltaWorld = (moveEvent.clientY - startY) / scale;
      setFeedHeight(clampFeedHeight(startHeight + deltaWorld));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      const stage = stageRef.current;
      if (wasFit && stage && stage.clientWidth > 0 && stage.clientHeight > 0) {
        setView(
          computeFitView(
            stage.clientWidth,
            stage.clientHeight,
            computeWorldHeight(feedHeightRef.current),
          ),
        );
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const handleFeedResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 48 : 24;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setFeedAuto(false);
      setFeedHeight(clampFeedHeight(feedHeightRef.current + step));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setFeedAuto(false);
      setFeedHeight(clampFeedHeight(feedHeightRef.current - step));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setFeedAuto(false);
      setFeedHeight(FEED_HEIGHT);
    }
  };

  const selectedCard = selectedLayer
    ? (model.layers.find((card) => card.layer === selectedLayer) ?? null)
    : null;
  const edges = buildBoardEdges(layout, hoveredLayer, model.layers);
  const latestEntry = model.canvasModel.latestEntry;
  const canRetry =
    model.canvasModel.diagnostics.visibleFailedHandoffs.length === 0 || model.hasRetryableFailure;

  // 详情浮层避开右上角小地图（小地图高度随世界高度变化）；窄画布隐藏小地图时直接贴顶。
  // 小地图除地图本体外的固定高度（顶距 + 内边距 + 头部 + 边框）实测约 56px，再留 12px 间距。
  const minimapVisible = stageSize.width >= 1200;
  const minimapMapHeight = (136 * worldHeight) / WORLD_WIDTH;
  const inspectorTop = minimapVisible ? Math.round(8 + 56 + minimapMapHeight + 12) : 52;
  // 详情浮层默认位置：宽画布贴右、顶部避开小地图、底部留出缩放条空间；窄画布用底部抽屉
  const defaultInspectorRect: InspectorRect | null = (() => {
    if (stageSize.width <= 0 || stageSize.height <= 0) {
      return null;
    }
    if (typeof window !== 'undefined' && window.innerWidth <= INSPECTOR_NARROW_BREAKPOINT) {
      const width = Math.max(INSPECTOR_MIN_WIDTH, stageSize.width - 20);
      const height = Math.max(
        INSPECTOR_MIN_HEIGHT,
        Math.min(stageSize.height - INSPECTOR_BOTTOM_GAP, Math.round(stageSize.height * 0.46)),
      );
      return {
        left: 10,
        top: Math.max(0, stageSize.height - INSPECTOR_BOTTOM_GAP - height),
        width,
        height,
      };
    }
    const height = Math.max(
      INSPECTOR_MIN_HEIGHT,
      stageSize.height - inspectorTop - INSPECTOR_BOTTOM_GAP,
    );
    return {
      left: Math.max(0, stageSize.width - INSPECTOR_EDGE_GAP - INSPECTOR_DEFAULT_WIDTH),
      top: inspectorTop,
      width: INSPECTOR_DEFAULT_WIDTH,
      height,
    };
  })();
  const activeInspectorRect = inspectorRect ?? defaultInspectorRect;

  // 关闭浮层时清空自定义位置 / 尺寸，下次打开回到默认布局
  useEffect(() => {
    if (!selectedLayer && inspectorRect) {
      setInspectorRect(null);
    }
  }, [inspectorRect, selectedLayer]);

  // 舞台尺寸变化时把自定义浮层约束回可视区域
  useEffect(() => {
    if (!inspectorRect || stageSize.width <= 0 || stageSize.height <= 0) {
      return;
    }
    const width = Math.max(
      INSPECTOR_MIN_WIDTH,
      Math.min(Math.max(INSPECTOR_MIN_WIDTH, stageSize.width - 8), inspectorRect.width),
    );
    const height = Math.max(
      INSPECTOR_MIN_HEIGHT,
      Math.min(Math.max(INSPECTOR_MIN_HEIGHT, stageSize.height - 8), inspectorRect.height),
    );
    const left = Math.max(0, Math.min(Math.max(0, stageSize.width - width), inspectorRect.left));
    const top = Math.max(0, Math.min(Math.max(0, stageSize.height - height), inspectorRect.top));
    if (
      left !== inspectorRect.left ||
      top !== inspectorRect.top ||
      width !== inspectorRect.width ||
      height !== inspectorRect.height
    ) {
      setInspectorRect({ left, top, width, height });
    }
  }, [inspectorRect, stageSize.height, stageSize.width]);

  /** 拖动浮层标题栏移动面板（可向上 / 向左移动，始终约束在舞台内）。 */
  const startInspectorMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || !activeInspectorRect) {
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest('button, a, input, textarea, select')) {
      return;
    }
    if (!target.closest('.team-wfb-insp__head')) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const rect = activeInspectorRect;
    const stage = stageRef.current;
    const boundsW = stage?.clientWidth || stageSize.width;
    const boundsH = stage?.clientHeight || stageSize.height;
    const startX = event.clientX;
    const startY = event.clientY;
    const onMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      setInspectorRect({
        left: Math.round(Math.max(0, Math.min(boundsW - rect.width, rect.left + dx))),
        top: Math.round(Math.max(0, Math.min(boundsH - rect.height, rect.top + dy))),
        width: rect.width,
        height: rect.height,
      });
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  /** 从任意一边 / 角拖动调整浮层大小（上、左边缘可向外扩展）。 */
  const startInspectorResize = (
    event: ReactPointerEvent<HTMLElement>,
    direction: InspectorResizeDirection,
  ) => {
    if (event.button !== 0 || !activeInspectorRect) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const rect = activeInspectorRect;
    const stage = stageRef.current;
    const boundsW = stage?.clientWidth || stageSize.width;
    const boundsH = stage?.clientHeight || stageSize.height;
    const startX = event.clientX;
    const startY = event.clientY;
    const onMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      let left = rect.left;
      let top = rect.top;
      let right = rect.left + rect.width;
      let bottom = rect.top + rect.height;
      if (direction.includes('w')) {
        left = Math.max(0, Math.min(right - INSPECTOR_MIN_WIDTH, rect.left + dx));
      }
      if (direction.includes('e')) {
        right = Math.max(left + INSPECTOR_MIN_WIDTH, Math.min(boundsW, right + dx));
      }
      if (direction.includes('n')) {
        top = Math.max(0, Math.min(bottom - INSPECTOR_MIN_HEIGHT, rect.top + dy));
      }
      if (direction.includes('s')) {
        bottom = Math.max(top + INSPECTOR_MIN_HEIGHT, Math.min(boundsH, bottom + dy));
      }
      setInspectorRect({
        left: Math.round(left),
        top: Math.round(top),
        width: Math.round(right - left),
        height: Math.round(bottom - top),
      });
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };
  const stageStyle = {
    '--wfb-pan-x': `${view.panX}px`,
    '--wfb-pan-y': `${view.panY}px`,
    '--wfb-scale': String(view.scale),
    '--wfb-inspector-top': `${inspectorTop}px`,
  } as CSSProperties;
  // 用 CSS zoom 而非 transform: scale 缩放世界层：transform 会把文字按 1x 栅格化后再放大，
  // 非整数缩放下文字明显发虚；zoom 会让浏览器按缩放后的字号重新排版并清晰栅格化。
  // zoom 同时缩放元素的 left/top，因此偏移量按 scale 反向补偿。
  const worldStyle: CSSProperties = {
    width: WORLD_WIDTH,
    height: worldHeight,
    left: view.panX / view.scale,
    top: view.panY / view.scale,
    zoom: view.scale,
    transition: animating
      ? 'left 300ms cubic-bezier(0.16, 1, 0.3, 1), top 300ms cubic-bezier(0.16, 1, 0.3, 1), zoom 300ms cubic-bezier(0.16, 1, 0.3, 1)'
      : 'none',
  };

  const viewportRect = (() => {
    if (!stageSize.width || !stageSize.height) {
      return null;
    }
    const left = Math.max(0, -view.panX / view.scale);
    const top = Math.max(0, -view.panY / view.scale);
    const right = Math.min(WORLD_WIDTH, (stageSize.width - view.panX) / view.scale);
    const bottom = Math.min(worldHeight, (stageSize.height - view.panY) / view.scale);
    if (right <= left || bottom <= top) {
      return null;
    }
    return {
      left: `${(left / WORLD_WIDTH) * 100}%`,
      top: `${(top / worldHeight) * 100}%`,
      width: `${((right - left) / WORLD_WIDTH) * 100}%`,
      height: `${((bottom - top) / worldHeight) * 100}%`,
    };
  })();

  return (
    <section
      className={`team-wfb-root${stageSize.width > 0 && stageSize.width < 1200 ? ' is-compact' : ''}`}
      aria-label="团队工作流画布"
      data-testid="team-workflow-board"
    >
      <div
        ref={(node) => {
          stageRef.current = node;
        }}
        className={`team-wfb-stage${panning ? ' is-panning' : ''}${pinching ? ' is-pinching' : ''}${spacePanReady ? ' is-space-pan' : ''}`}
        style={stageStyle}
        tabIndex={0}
        aria-label="团队工作流画布，方向键平移，加减号缩放，0 适应画布"
        onPointerDown={handleStagePointerDown}
        onKeyDown={handleStageKeyDown}
      >
        <div className="team-wfb-dots" aria-hidden="true" />
        <div className="team-wfb-world" style={worldStyle}>
          <svg
            className="team-wfb-edges"
            viewBox={`0 0 ${WORLD_WIDTH} ${worldHeight}`}
            aria-hidden="true"
          >
            {edges.map((edge) => (
              <path key={edge.id} className={edge.className} d={edge.d} />
            ))}
            {edges.map((edge) =>
              edge.running ? (
                <circle key={`${edge.id}-particle`} className="team-wfb-particle" r="3">
                  <animateMotion dur="1.3s" repeatCount="indefinite" path={edge.d} />
                </circle>
              ) : null,
            )}
            {dragGuides?.x !== null && dragGuides?.x !== undefined ? (
              <line
                className="team-wfb-guide"
                x1={dragGuides.x}
                y1={0}
                x2={dragGuides.x}
                y2={worldHeight}
              />
            ) : null}
            {dragGuides?.y !== null && dragGuides?.y !== undefined ? (
              <line
                className="team-wfb-guide"
                x1={0}
                y1={dragGuides.y}
                x2={WORLD_WIDTH}
                y2={dragGuides.y}
              />
            ) : null}
          </svg>

          {model.layers.map((card) => {
            const dynamicCount = model.entries.filter(
              (entry) => resolveTeamDynamicEntryLayer(entry) === card.layer,
            ).length;
            return (
              <Fragment key={card.layer}>
                <LayerCard
                  card={card}
                  position={layout[card.layer]}
                  dynamicCount={dynamicCount}
                  selected={selectedLayer === card.layer}
                  dragging={draggingId === card.layer}
                  ping={pingLayer === card.layer}
                  canRetry={canRetry}
                  retrying={retrying}
                  dismissingHandoffIds={dismissingHandoffIds}
                  onRetryFailed={onRetryFailed}
                  onDismissFailed={onDismissFailed}
                  onPointerDown={(event) => handleCardPointerDown(event, card.layer)}
                  onClick={() => handleNodeClick(card.layer)}
                  onDoubleClick={() => handleNodeDoubleClick(card.layer)}
                  onPointerEnter={() => setHoveredLayer(card.layer)}
                  onPointerLeave={() =>
                    setHoveredLayer((current) => (current === card.layer ? null : current))
                  }
                />
                <LayerMemberShelf
                  card={card}
                  position={layout[card.layer]}
                  selected={selectedLayer === card.layer}
                  onPointerDown={(event) => handleCardPointerDown(event, card.layer)}
                  onClick={() => handleNodeClick(card.layer)}
                  onSelectMember={(memberId) => selectMember(card.layer, memberId)}
                />
              </Fragment>
            );
          })}

          <GlobalFeedPanel
            model={model}
            position={layout.feed}
            height={effectiveFeedHeight}
            filter={feedFilter}
            dragging={draggingId === 'feed'}
            onFilterChange={setFeedFilter}
            onLocate={(layerId) => selectLayer(layerId, { focus: 'smart', ping: true })}
            onPointerDown={(event) => handleCardPointerDown(event, 'feed')}
            onResizePointerDown={handleFeedResizePointerDown}
            onResizeKeyDown={handleFeedResizeKeyDown}
            onResizeDoubleClick={() => {
              setFeedAuto(true);
              setFeedHeight(FEED_HEIGHT);
            }}
            onOpenAll={() => setFeedAllOpen(true)}
          />
        </div>

        <div className="team-wfb-hud">
          {onBackToConversation ? (
            <button type="button" className="team-wfb-back" onClick={onBackToConversation}>
              ← 返回对话
            </button>
          ) : null}
          <strong className="team-wfb-hud__title">团队工作流画布</strong>
          <span className="team-wfb-hud__status" data-state={model.canvasModel.summary.liveState}>
            <i aria-hidden="true" />
            <span>{model.canvasModel.summary.text}</span>
          </span>
          {latestEntry ? (
            <button
              type="button"
              className="team-wfb-hud__ticker"
              data-tone={latestEntry.tone}
              title={`${latestEntry.layerLabel} · ${latestEntry.title} · ${latestEntry.summary}`}
              aria-label={`实时动态：${latestEntry.timeLabel} ${latestEntry.layerLabel} ${latestEntry.title}`}
              onClick={() => {
                const latestLayer = resolveTeamDynamicEntryLayer(latestEntry);
                if (latestLayer) {
                  selectLayer(latestLayer, { focus: 'smart', ping: true });
                }
              }}
            >
              <i aria-hidden="true" />
              <b className="team-wfb-hud__ticker-live">实时</b>
              <time>{latestEntry.timeLabel}</time>
              <span className="team-wfb-hud__ticker-layer">{latestEntry.layerLabel}</span>
              <span className="team-wfb-hud__ticker-title">{latestEntry.title}</span>
              <span className="team-wfb-hud__ticker-summary">{latestEntry.summary}</span>
            </button>
          ) : (
            <span className="team-wfb-hud__hint">
              {model.entries.length} 条动态 · {model.layers.length} 个层级 · 拖动重排 · 滚轮缩放 ·
              双击聚焦
            </span>
          )}
          {hudExtra}
        </div>

        <div className="team-wfb-zoom" role="group" aria-label="画布缩放与布局">
          <button
            type="button"
            className="team-wfb-zoom__btn"
            aria-label="缩小画布"
            title="缩小（-）"
            onClick={() => zoomBy(1 / 1.15)}
          >
            −
          </button>
          <span className="team-wfb-zoom__value">{Math.round(view.scale * 100)}%</span>
          <button
            type="button"
            className="team-wfb-zoom__btn"
            aria-label="放大画布"
            title="放大（+）"
            onClick={() => zoomBy(1.15)}
          >
            ＋
          </button>
          <span className="team-wfb-zoom__sep" aria-hidden="true" />
          <button
            type="button"
            className="team-wfb-zoom__btn team-wfb-zoom__btn--text"
            title="适应画布（0）"
            onClick={() => applyFit(true)}
          >
            适应画布
          </button>
          <button
            type="button"
            className="team-wfb-zoom__btn team-wfb-zoom__btn--text"
            onClick={() => {
              setLayout(createDefaultLayout());
              setDragGuides(null);
              setFeedAuto(true);
              setFeedHeight(FEED_HEIGHT);
              applyFit(true);
            }}
          >
            重置布局
          </button>
        </div>

        <aside className="team-wfb-minimap" aria-label="画布地图">
          <div className="team-wfb-minimap__head">
            <span>画布地图</span>
            <span>
              {model.layers.length} 节点 · {model.entries.length} 动态
            </span>
          </div>
          <div
            className="team-wfb-minimap__map"
            style={{ aspectRatio: `${WORLD_WIDTH} / ${worldHeight}` }}
            onPointerDown={handleMinimapPointerDown}
            role="presentation"
          >
            {[...model.layers.map((card) => card.layer), 'feed' as const].map((id) => {
              const rect = getCardRect(layout[id], id, effectiveFeedHeight);
              const isPanel = id === 'feed';
              const status = isPanel
                ? 'idle'
                : (model.layers.find((card) => card.layer === id)?.status ?? 'idle');
              // 卡片可被拖到世界左上角之外，小地图里贴边显示，避免整块被裁掉
              const blockWidth = Math.max(2, Math.min(100, (rect.w / WORLD_WIDTH) * 100));
              const blockHeight = Math.max(2, Math.min(100, (rect.h / worldHeight) * 100));
              const blockLeft = clamp((rect.x / WORLD_WIDTH) * 100, 0, 100 - blockWidth);
              const blockTop = clamp((rect.y / worldHeight) * 100, 0, 100 - blockHeight);
              return (
                <button
                  key={id}
                  type="button"
                  className={`team-wfb-minimap__block${selectedLayer === id ? ' is-selected' : ''}`}
                  data-wfb-minimap-id={id}
                  data-kind={isPanel ? 'panel' : 'node'}
                  data-status={status}
                  style={{
                    left: `${blockLeft}%`,
                    top: `${blockTop}%`,
                    width: `${blockWidth}%`,
                    height: `${blockHeight}%`,
                  }}
                  aria-label={isPanel ? '定位到团队动态' : `定位到${getWorkflowLayer(id).label}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    handleMinimapBlockClick(id);
                  }}
                />
              );
            })}
            {viewportRect ? (
              <div className="team-wfb-minimap__viewport" style={viewportRect} aria-hidden="true" />
            ) : null}
          </div>
        </aside>

        {selectedCard ? (
          <div
            className={`team-wfb-inspector-frame${activeInspectorRect ? '' : ' is-auto'}`}
            style={
              activeInspectorRect
                ? {
                    left: activeInspectorRect.left,
                    top: activeInspectorRect.top,
                    width: activeInspectorRect.width,
                    height: activeInspectorRect.height,
                  }
                : undefined
            }
            onPointerDown={startInspectorMove}
          >
            <LayerInspector
              card={selectedCard}
              dynamicCount={
                model.entries.filter(
                  (entry) => resolveTeamDynamicEntryLayer(entry) === selectedCard.layer,
                ).length
              }
              canRetry={canRetry}
              retrying={retrying}
              dismissingHandoffIds={dismissingHandoffIds}
              onRetryFailed={onRetryFailed}
              onDismissFailed={onDismissFailed}
              activeMemberId={selectedMemberId}
              onSelectMember={(memberId) => setSelectedMemberId(memberId)}
              onBackToLayer={() => setSelectedMemberId(null)}
              onClose={() => {
                setSelectedLayer(null);
                setSelectedMemberId(null);
                setInspectorRect(null);
              }}
            />
            {activeInspectorRect
              ? INSPECTOR_RESIZE_DIRECTIONS.map((direction) => (
                  <div
                    key={direction}
                    className={`team-wfb-resize team-wfb-resize--${direction}`}
                    data-resize-dir={direction}
                    aria-hidden="true"
                    onPointerDown={(event) => startInspectorResize(event, direction)}
                  />
                ))
              : null}
          </div>
        ) : null}
      </div>
      {feedAllOpen ? (
        <AllTeamDynamicsDialog
          model={model}
          filter={feedFilter}
          onFilterChange={setFeedFilter}
          onLocate={(layerId) => selectLayer(layerId, { focus: 'smart', ping: true })}
          onClose={() => setFeedAllOpen(false)}
        />
      ) : null}
    </section>
  );
}
