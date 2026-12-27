/**
 * 团队工作流画布 · 几何与布局纯函数
 *
 * 世界尺寸 / 卡片尺寸 / 默认布局 / 吸附 / 连线 / 视口适配全部收敛在这里，
 * 供画布主体、层级卡片、小地图与单测复用。
 */

import {
  WORKFLOW_LAYERS,
  type WorkflowLayerId,
  type WorkflowNodeStatus,
} from './team-workflow-canvas-model.js';
import type {
  WorkflowBoardDetailRow,
  WorkflowBoardLayerCard,
} from './team-workflow-board-model.js';

export const WORLD_WIDTH = 1380;
export const NODE_WIDTH = 200;
/** 卡片高度：头部、2 条消息预览、诊断、4 行执行明细与底部信息（成员在卡片下方的成员架展示）。 */
export const NODE_HEIGHT = 400;
export const FEED_X = 40;
/** 层级成员架：贴在层级卡片下方，最多直接展示 5 名成员；超过 5 名时展示 4 名 + 「还有 N 名」提示行。 */
export const MEMBER_SHELF_GAP = 8;
export const MEMBER_SHELF_VISIBLE_LIMIT = 5;
export const MEMBER_SHELF_HEIGHT = 106;
export const FEED_Y = NODE_HEIGHT + MEMBER_SHELF_GAP + MEMBER_SHELF_HEIGHT + 12;
export const FEED_WIDTH = 1300;
/** 团队动态面板的整行节奏：行高 / 行距 / 除列表外的固定高度（头部 + 筛选 + 内边距，按实测得出）。 */
export const FEED_ROW_HEIGHT = 69;
export const FEED_ROW_GAP = 7;
export const FEED_CHROME_HEIGHT = 87;
export const FEED_MIN_HEIGHT = 140;
export const FEED_MAX_HEIGHT = 560;

/** 面板高度按整行对齐：n 行恰好完整显示，不出现半行裁切。 */
export function snapFeedHeightToRows(rowCount: number): number {
  const rows = Math.max(1, Math.floor(rowCount));
  return FEED_CHROME_HEIGHT + rows * FEED_ROW_HEIGHT + (rows - 1) * FEED_ROW_GAP;
}

/** 默认高度容纳两行团队动态（每行 69px + 7px 行距），避免第二行被裁切。 */
export const FEED_HEIGHT = snapFeedHeightToRows(2);

/** 画布世界高度随团队动态面板高度增长（默认 232 时等于 WORLD_HEIGHT 764）。 */
export function computeWorldHeight(feedHeight: number): number {
  return FEED_Y + feedHeight + 6;
}

export const WORLD_HEIGHT = computeWorldHeight(FEED_HEIGHT);

export type BoardCardId = WorkflowLayerId | 'feed';
export type BoardLayout = Record<BoardCardId, { readonly x: number; readonly y: number }>;

export const CARD_SIZE: Readonly<Record<BoardCardId, { readonly w: number; readonly h: number }>> =
  {
    reception: { w: NODE_WIDTH, h: NODE_HEIGHT },
    pm1: { w: NODE_WIDTH, h: NODE_HEIGHT },
    pm2: { w: NODE_WIDTH, h: NODE_HEIGHT },
    executor: { w: NODE_WIDTH, h: NODE_HEIGHT },
    tester: { w: NODE_WIDTH, h: NODE_HEIGHT },
    reviewer: { w: NODE_WIDTH, h: NODE_HEIGHT },
    feed: { w: FEED_WIDTH, h: FEED_HEIGHT },
  };

export function createDefaultLayout(): BoardLayout {
  return {
    reception: { x: 40, y: 0 },
    pm1: { x: 260, y: 0 },
    pm2: { x: 480, y: 0 },
    executor: { x: 700, y: 0 },
    tester: { x: 920, y: 0 },
    reviewer: { x: 1140, y: 0 },
    feed: { x: FEED_X, y: FEED_Y },
  };
}

export interface BoardView {
  readonly panX: number;
  readonly panY: number;
  readonly scale: number;
  readonly fitMode: boolean;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function clampView(
  view: BoardView,
  stage: HTMLElement | null,
  worldHeight = WORLD_HEIGHT,
): BoardView {
  if (!stage) {
    return view;
  }
  const sw = stage.clientWidth;
  const sh = stage.clientHeight;
  if (!sw || !sh) {
    return view;
  }
  const worldW = WORLD_WIDTH * view.scale;
  const worldH = worldHeight * view.scale;
  const margin = 140;
  return {
    ...view,
    panX: clamp(view.panX, margin - worldW, sw - margin),
    panY: clamp(view.panY, margin - worldH, sh - margin),
  };
}

/** 顶部 HUD 安全区高度（舞台像素）：卡片不被左上角状态栏压住。 */
export const HUD_SAFE_TOP = 46;

/**
 * 画布缩放下限：桌面端「适应画布」最低 30% 就够；手机窄屏（320–430px）需要把
 * 1380px 宽的世界整幅塞进视口，实际需要约 20–25%，下限必须低于桌面值，
 * 否则「适应画布」在手机上仍然会被裁切。
 */
export const MIN_SCALE = 0.15;
/** 手动缩放上限（适应画布自身封顶 1.15，见 computeFitView）。 */
export const MAX_SCALE = 1.6;

/** 适配视图的统一留白：顶部给 HUD 留位，底部避开缩放条；宽画布右侧避开小地图，窄画布隐藏小地图并回收留白。 */
function fitPadding(width: number): { top: number; right: number; bottom: number; left: number } {
  if (width < 640) {
    // 手机：HUD 会折成两行（约 66px）+ 顶部 12px 间距，底部缩放条约 38px + 12px。
    return { top: 96, right: 12, bottom: 64, left: 12 };
  }
  return { top: 54, right: width >= 1200 ? 130 : 48, bottom: 56, left: 16 };
}

export function computeFitView(
  width: number,
  height: number,
  worldHeight = WORLD_HEIGHT,
): BoardView {
  const pad = fitPadding(width);
  const availW = Math.max(100, width - pad.left - pad.right);
  const availH = Math.max(100, height - pad.top - pad.bottom);
  const scale = clamp(Math.min(availW / WORLD_WIDTH, availH / worldHeight), MIN_SCALE, 1.15);
  return {
    scale,
    panX: pad.left + (availW - WORLD_WIDTH * scale) / 2,
    panY: pad.top + (availH - worldHeight * scale) / 2,
    fitMode: true,
  };
}

/** 自动模式下团队动态面板至少优先保证的整行数（舞台允许时）。 */
export const AUTO_FEED_MIN_ROWS = 3;
/** 为保证实时动态可见，允许相对宽度适配缩放下调的下限。 */
const AUTO_FEED_MIN_SCALE = 0.7;

/**
 * 适配视图下按舞台高度自动铺满团队动态面板：
 *   1. 优先保持宽度适配缩放（不缩小卡片），按整行增长填满画布剩余高度；
 *   2. 若矮屏 / 小窗下宽度适配放不满 minRows 行，则允许适度缩小画布缩放（不低于 AUTO_FEED_MIN_SCALE），
 *      优先保证实时团队动态至少有 minRows 行可见，避免动态面板被成员架挤没。
 * 舞台尺寸未知时返回 null，由调用方回退到默认高度。
 */
export function computeAutoFeedHeight(input: {
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly minHeight?: number;
  readonly maxHeight?: number;
  /** 至少优先保证可见的动态行数（默认 1）。 */
  readonly minRows?: number;
}): number | null {
  const { stageWidth, stageHeight } = input;
  if (stageWidth <= 0 || stageHeight <= 0) {
    return null;
  }
  const pad = fitPadding(stageWidth);
  const availW = Math.max(100, stageWidth - pad.left - pad.right);
  const availH = Math.max(100, stageHeight - pad.top - pad.bottom);
  const widthFitScale = Math.min(availW / WORLD_WIDTH, 1.15);
  if (widthFitScale <= 0) {
    return null;
  }
  const minHeight = input.minHeight ?? FEED_MIN_HEIGHT;
  const maxHeight = input.maxHeight ?? FEED_MAX_HEIGHT;
  const minRows = Math.max(1, input.minRows ?? 1);
  const rowsForFeedHeight = (height: number): number =>
    Math.floor((height - FEED_CHROME_HEIGHT + FEED_ROW_GAP) / (FEED_ROW_HEIGHT + FEED_ROW_GAP));

  // 1 · 保持宽度适配缩放时，世界高度最多能占到 availH / widthFitScale
  const maxFeedAtWidthFit = Math.min(maxHeight, availH / widthFitScale - FEED_Y - 6);
  const rowsAtWidthFit = rowsForFeedHeight(maxFeedAtWidthFit);
  if (rowsAtWidthFit >= minRows) {
    return clamp(snapFeedHeightToRows(rowsAtWidthFit), minHeight, maxHeight);
  }

  // 2 · 宽度适配下放不满 minRows：允许适度缩小缩放，按行数从多到少找第一个可读方案
  const maxRowsAllowed = Math.max(1, rowsForFeedHeight(maxHeight));
  for (let rows = Math.min(minRows, maxRowsAllowed); rows >= 1; rows -= 1) {
    const feedHeight = clamp(snapFeedHeightToRows(rows), minHeight, maxHeight);
    const worldHeight = computeWorldHeight(feedHeight);
    const fitScale = Math.min(widthFitScale, availH / worldHeight, 1.15);
    if (fitScale >= AUTO_FEED_MIN_SCALE) {
      return feedHeight;
    }
  }
  return clamp(Math.round(maxFeedAtWidthFit), minHeight, maxHeight);
}

export function getCardRect(
  position: { readonly x: number; readonly y: number },
  id: BoardCardId,
  feedHeight = FEED_HEIGHT,
): {
  x: number;
  y: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
  right: number;
  bottom: number;
} {
  const size = CARD_SIZE[id];
  const h = id === 'feed' ? feedHeight : size.h;
  return {
    x: position.x,
    y: position.y,
    w: size.w,
    h,
    cx: position.x + size.w / 2,
    cy: position.y + size.h / 2,
    right: position.x + size.w,
    bottom: position.y + h,
  };
}

export function computeSnap(
  cardId: BoardCardId,
  proposedX: number,
  proposedY: number,
  width: number,
  height: number,
  layout: BoardLayout,
  scale: number,
  feedHeight = FEED_HEIGHT,
): { dx: number; dy: number; guideX: number | null; guideY: number | null } {
  const threshold = clamp(7 / (scale || 1), 4, 12);
  let bestX: { delta: number; guide: number } | null = null;
  let bestY: { delta: number; guide: number } | null = null;
  const xAnchors = [proposedX, proposedX + width / 2, proposedX + width];
  const yAnchors = [proposedY, proposedY + height / 2, proposedY + height];
  for (const id of Object.keys(layout) as BoardCardId[]) {
    if (id === cardId) {
      continue;
    }
    const other = getCardRect(layout[id], id, feedHeight);
    for (const anchor of xAnchors) {
      for (const target of [other.x, other.cx, other.right]) {
        const delta = target - anchor;
        if (Math.abs(delta) > threshold) {
          continue;
        }
        if (!bestX || Math.abs(delta) < Math.abs(bestX.delta)) {
          bestX = { delta, guide: target };
        }
      }
    }
    for (const anchor of yAnchors) {
      for (const target of [other.y, other.cy, other.bottom]) {
        const delta = target - anchor;
        if (Math.abs(delta) > threshold) {
          continue;
        }
        if (!bestY || Math.abs(delta) < Math.abs(bestY.delta)) {
          bestY = { delta, guide: target };
        }
      }
    }
  }
  return {
    dx: bestX ? bestX.delta : 0,
    dy: bestY ? bestY.delta : 0,
    guideX: bestX ? bestX.guide : null,
    guideY: bestY ? bestY.guide : null,
  };
}

export function nodeStatusGlyph(status: WorkflowNodeStatus): string {
  switch (status) {
    case 'done':
      return '✓';
    case 'failed':
      return '!';
    case 'waiting':
      return '◌';
    default:
      return '·';
  }
}

export function detailStateText(row: WorkflowBoardDetailRow): string {
  switch (row.status) {
    case 'done':
      return '完成';
    case 'failed':
      return '阻塞';
    case 'running':
      return '进行中';
    case 'waiting':
      return '等待';
    default:
      return '待命';
  }
}

export function detailMark(row: WorkflowBoardDetailRow): string {
  if (row.status === 'done') {
    return '✓';
  }
  if (row.status === 'failed') {
    return '!';
  }
  if (row.status === 'waiting') {
    return '◌';
  }
  return '·';
}

export function canFocusCardVisible(
  layerId: WorkflowLayerId,
  layout: BoardLayout,
  view: BoardView,
  stage: HTMLElement | null,
): boolean {
  if (!stage) {
    return false;
  }
  const stageRect = stage.getBoundingClientRect();
  if (!stageRect.width || !stageRect.height) {
    return false;
  }
  const rect = getCardRect(layout[layerId], layerId);
  const left = stageRect.left + view.panX + rect.x * view.scale;
  const top = stageRect.top + view.panY + rect.y * view.scale;
  const right = left + rect.w * view.scale;
  const bottom = top + rect.h * view.scale;
  return (
    left >= stageRect.left + 8 &&
    right <= stageRect.right - 8 &&
    top >= stageRect.top + HUD_SAFE_TOP &&
    bottom <= stageRect.bottom - 8
  );
}

export interface BoardEdge {
  readonly id: string;
  readonly d: string;
  readonly className: string;
  readonly running: boolean;
}

export function buildBoardEdges(
  layout: BoardLayout,
  hoveredLayer: WorkflowLayerId | null,
  cards: readonly WorkflowBoardLayerCard[],
): BoardEdge[] {
  const edges: BoardEdge[] = [];
  for (let index = 0; index < WORKFLOW_LAYERS.length - 1; index += 1) {
    const sourceEntry = WORKFLOW_LAYERS[index];
    const targetEntry = WORKFLOW_LAYERS[index + 1];
    if (!sourceEntry || !targetEntry) {
      continue;
    }
    const sourceLayer = sourceEntry.id;
    const targetLayer = targetEntry.id;
    const source = getCardRect(layout[sourceLayer], sourceLayer);
    const target = getCardRect(layout[targetLayer], targetLayer);
    const x1 = source.right;
    const y1 = source.cy;
    const x2 = target.x;
    const y2 = target.cy;
    const control = Math.max(18, Math.abs(x2 - x1) * 0.5);
    const d = `M ${x1} ${y1} C ${x1 + control} ${y1}, ${x2 - control} ${y2}, ${x2} ${y2}`;
    const sourceStatus = cards.find((card) => card.layer === sourceLayer)?.status ?? 'idle';
    const targetStatus = cards.find((card) => card.layer === targetLayer)?.status ?? 'idle';
    let statusClass = 'is-muted';
    if (sourceStatus === 'failed' || targetStatus === 'failed') {
      statusClass = 'is-failed';
    } else if (targetStatus === 'running') {
      statusClass = 'is-running';
    } else if (targetStatus === 'done') {
      statusClass = 'is-done';
    } else if (targetStatus === 'waiting') {
      statusClass = 'is-waiting';
    }
    const hotClass = hoveredLayer
      ? hoveredLayer === sourceLayer || hoveredLayer === targetLayer
        ? ' is-hot'
        : ' is-dim'
      : '';
    edges.push({
      id: `${sourceLayer}-${targetLayer}`,
      d,
      className: `team-wfb-edge ${statusClass}${hotClass}`,
      running: targetStatus === 'running',
    });
  }
  return edges;
}

export function layerToneClass(tone: WorkflowBoardLayerCard['tone']): string {
  return `team-wfb-tone-${tone}`;
}
