import { describe, expect, it } from 'vitest';
import type { WorkflowLayerId, WorkflowNodeStatus } from './team-workflow-canvas-model.js';
import type { WorkflowBoardLayerCard } from './team-workflow-board-model.js';
import {
  FEED_CHROME_HEIGHT,
  FEED_HEIGHT,
  FEED_ROW_GAP,
  FEED_ROW_HEIGHT,
  FEED_X,
  FEED_Y,
  MIN_SCALE,
  NODE_HEIGHT,
  NODE_WIDTH,
  WORLD_HEIGHT,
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
  detailMark,
  detailStateText,
  getCardRect,
  layerToneClass,
  nodeStatusGlyph,
  snapFeedHeightToRows,
  type BoardView,
} from './team-workflow-board-geometry.js';

function card(layer: WorkflowLayerId, status: WorkflowNodeStatus): WorkflowBoardLayerCard {
  return { layer, status } as WorkflowBoardLayerCard;
}

function fakeStage(rect: {
  left: number;
  top: number;
  width: number;
  height: number;
}): HTMLElement {
  return {
    clientHeight: rect.height,
    clientWidth: rect.width,
    getBoundingClientRect: () => ({
      ...rect,
      bottom: rect.top + rect.height,
      right: rect.left + rect.width,
      toJSON: () => ({}),
      x: rect.left,
      y: rect.top,
    }),
  } as unknown as HTMLElement;
}

describe('team-workflow-board-geometry · 基础几何', () => {
  it('clamp 限制上下界', () => {
    expect(clamp(5, 0, 10)).toBe(5);
    expect(clamp(-1, 0, 10)).toBe(0);
    expect(clamp(11, 0, 10)).toBe(10);
  });

  it('默认布局覆盖六层卡片与全局面板', () => {
    const layout = createDefaultLayout();
    expect(Object.keys(layout)).toHaveLength(7);
    expect(layout.feed).toEqual({ x: FEED_X, y: FEED_Y });
    expect(layout.reception).toEqual({ x: 40, y: 0 });
    expect(layout.reviewer.x + NODE_WIDTH).toBeLessThanOrEqual(WORLD_WIDTH);
    expect(WORLD_HEIGHT).toBe(computeWorldHeight(FEED_HEIGHT));
  });

  it('getCardRect 计算中心与边界', () => {
    const layout = createDefaultLayout();
    const feed = getCardRect(layout.feed, 'feed');
    expect(feed).toMatchObject({
      x: FEED_X,
      y: FEED_Y,
      w: 1300,
      h: FEED_HEIGHT,
      cx: 690,
      cy: FEED_Y + FEED_HEIGHT / 2,
    });
    expect(feed.right).toBe(1340);
    expect(feed.bottom).toBe(FEED_Y + FEED_HEIGHT);
    const reception = getCardRect(layout.reception, 'reception');
    expect(reception).toMatchObject({
      cx: 40 + NODE_WIDTH / 2,
      cy: NODE_HEIGHT / 2,
      right: 40 + NODE_WIDTH,
    });
  });

  it('computeFitView 居中适配并按 MIN_SCALE~1.15 夹紧缩放', () => {
    const view = computeFitView(1200, 700);
    expect(view.fitMode).toBe(true);
    expect(view.scale).toBeCloseTo((1200 - 16 - 130) / WORLD_WIDTH, 5);
    expect(view.panX).toBeGreaterThanOrEqual(16);
    expect(view.panY).toBeGreaterThanOrEqual(54);

    expect(computeFitView(200, 200).scale).toBe(MIN_SCALE);
    expect(computeFitView(4000, 4000).scale).toBe(1.15);
  });

  it('手机窄屏「适应画布」真正适配：375px 下世界宽度不超出视口', () => {
    const view = computeFitView(375, 812);
    expect(view.scale).toBeCloseTo((375 - 12 - 12) / WORLD_WIDTH, 5);
    expect(view.scale).toBeGreaterThanOrEqual(MIN_SCALE);
    expect(view.panX).toBeGreaterThanOrEqual(12);
    expect(view.panX + WORLD_WIDTH * view.scale).toBeLessThanOrEqual(375 - 12 + 0.001);
    // 顶部留出两行 HUD，底部留出缩放条
    expect(view.panY).toBeGreaterThanOrEqual(96);
    expect(view.panY + WORLD_HEIGHT * view.scale).toBeLessThanOrEqual(812 - 64 + 0.001);
  });

  it('snapFeedHeightToRows 按整行对齐面板高度，默认高度等于两行', () => {
    expect(FEED_HEIGHT).toBe(232);
    expect(snapFeedHeightToRows(2)).toBe(FEED_HEIGHT);
    expect(snapFeedHeightToRows(1)).toBe(FEED_CHROME_HEIGHT + FEED_ROW_HEIGHT);
    expect(snapFeedHeightToRows(5)).toBe(
      FEED_CHROME_HEIGHT + 5 * FEED_ROW_HEIGHT + 4 * FEED_ROW_GAP,
    );
  });

  it('computeAutoFeedHeight 保持宽度适配缩放并按整行铺满舞台剩余高度', () => {
    expect(computeAutoFeedHeight({ stageWidth: 0, stageHeight: 0 })).toBeNull();
    // 宽屏舞台：宽度适配缩放 1562/1380，剩余高度（扣掉成员架）可放 4 行
    expect(computeAutoFeedHeight({ stageWidth: 1708, stageHeight: 1147 })).toBe(
      snapFeedHeightToRows(4),
    );
    // 矮屏舞台：只能放 3 行
    expect(computeAutoFeedHeight({ stageWidth: 1335, stageHeight: 839 })).toBe(
      snapFeedHeightToRows(3),
    );
    // 矮屏下允许适度缩小缩放，优先保证 3 行动态可见（不再被成员架挤到 1 行）
    expect(computeAutoFeedHeight({ stageWidth: 1708, stageHeight: 953, minRows: 3 })).toBe(
      snapFeedHeightToRows(3),
    );
    expect(computeAutoFeedHeight({ stageWidth: 1375, stageHeight: 780, minRows: 3 })).toBe(
      snapFeedHeightToRows(3),
    );
    // 更矮时退而求其次保证 2 行
    expect(computeAutoFeedHeight({ stageWidth: 1301, stageHeight: 648, minRows: 3 })).toBe(
      snapFeedHeightToRows(2),
    );
    // 极矮舞台回退到最小高度
    expect(computeAutoFeedHeight({ stageWidth: 1200, stageHeight: 200 })).toBe(140);
    // 超高舞台封顶到最大高度内
    expect(computeAutoFeedHeight({ stageWidth: 1200, stageHeight: 4000 })).toBeLessThanOrEqual(560);
  });

  it('clampView 在无舞台或零尺寸时原样返回，否则限制平移范围', () => {
    const view: BoardView = { fitMode: false, panX: 0, panY: 54, scale: 1 };
    expect(clampView(view, null)).toBe(view);
    expect(clampView(view, fakeStage({ height: 0, left: 0, top: 0, width: 0 }))).toBe(view);

    const stage = fakeStage({ height: 600, left: 0, top: 0, width: 1000 });
    const clamped = clampView({ ...view, panX: 5000, panY: -5000 }, stage);
    expect(clamped.panX).toBe(860);
    expect(clamped.panY).toBe(140 - WORLD_HEIGHT);
    expect(clamped.scale).toBe(1);
    expect(clamped.fitMode).toBe(false);

    const clampedLow = clampView({ ...view, panX: -5000, panY: 5000 }, stage);
    expect(clampedLow.panX).toBe(140 - WORLD_WIDTH);
    expect(clampedLow.panY).toBe(460);
  });
});

describe('team-workflow-board-geometry · 拖拽吸附', () => {
  it('靠近其他卡片时对齐并返回参考线', () => {
    const layout = createDefaultLayout();
    const snap = computeSnap('reception', 265, 0, NODE_WIDTH, NODE_HEIGHT, layout, 1);
    expect(snap.dx).toBe(-5);
    expect(snap.dy).toBe(0);
    expect(snap.guideX).toBe(260);
    expect(snap.guideY).toBe(0);
  });

  it('远离其他卡片时不吸附', () => {
    const layout = createDefaultLayout();
    const snap = computeSnap('reception', 520, 150, NODE_WIDTH, NODE_HEIGHT, layout, 1);
    expect(snap).toEqual({ dx: 0, dy: 0, guideX: null, guideY: null });
  });

  it('缩小画布时吸附阈值放大', () => {
    const layout = createDefaultLayout();
    expect(computeSnap('reception', 270, 0, NODE_WIDTH, NODE_HEIGHT, layout, 1).dx).toBe(0);
    const zoomedOut = computeSnap('reception', 270, 0, NODE_WIDTH, NODE_HEIGHT, layout, 0.5);
    expect(zoomedOut.dx).toBe(-10);
    expect(zoomedOut.guideX).toBe(260);
  });

  it('忽略被拖动卡片自身', () => {
    const layout = createDefaultLayout();
    const snap = computeSnap('pm1', 300, 250, NODE_WIDTH, NODE_HEIGHT, layout, 1);
    expect(snap.dx).toBe(0);
    expect(snap.dy).toBe(0);
  });
});

describe('team-workflow-board-geometry · 状态文案与可见性', () => {
  it('节点状态字形与明细状态文案', () => {
    expect(nodeStatusGlyph('done')).toBe('✓');
    expect(nodeStatusGlyph('failed')).toBe('!');
    expect(nodeStatusGlyph('waiting')).toBe('◌');
    expect(nodeStatusGlyph('running')).toBe('·');
    expect(nodeStatusGlyph('idle')).toBe('·');
    expect(detailStateText({ id: '1', label: '', progress: 0, status: 'done' })).toBe('完成');
    expect(detailStateText({ id: '1', label: '', progress: 0, status: 'failed' })).toBe('阻塞');
    expect(detailStateText({ id: '1', label: '', progress: 0, status: 'running' })).toBe('进行中');
    expect(detailStateText({ id: '1', label: '', progress: 0, status: 'waiting' })).toBe('等待');
    expect(detailStateText({ id: '1', label: '', progress: 0, status: 'idle' })).toBe('待命');
    expect(detailMark({ id: '1', label: '', progress: 0, status: 'done' })).toBe('✓');
    expect(detailMark({ id: '1', label: '', progress: 0, status: 'failed' })).toBe('!');
    expect(detailMark({ id: '1', label: '', progress: 0, status: 'waiting' })).toBe('◌');
    expect(detailMark({ id: '1', label: '', progress: 0, status: 'running' })).toBe('·');
  });

  it('layerToneClass 生成对应色调类名', () => {
    expect(layerToneClass('mint')).toBe('team-wfb-tone-mint');
    expect(layerToneClass('slate')).toBe('team-wfb-tone-slate');
  });

  it('canFocusCardVisible 判断卡片是否完整处于视口安全区内', () => {
    const layout = createDefaultLayout();
    const view: BoardView = { fitMode: false, panX: 0, panY: 54, scale: 1 };
    const stage = fakeStage({ height: 700, left: 0, top: 0, width: 1200 });

    expect(canFocusCardVisible('reception', layout, view, null)).toBe(false);
    expect(
      canFocusCardVisible(
        'reception',
        layout,
        view,
        fakeStage({ height: 0, left: 0, top: 0, width: 0 }),
      ),
    ).toBe(false);
    expect(canFocusCardVisible('reception', layout, view, stage)).toBe(true);
    // 平移出左边界后不再完整可见
    expect(canFocusCardVisible('reception', layout, { ...view, panX: -100 }, stage)).toBe(false);
    // 平移出右边界后，缩放到 0.5 重新完整可见
    expect(canFocusCardVisible('reception', layout, { ...view, panX: 1200 }, stage)).toBe(false);
    expect(
      canFocusCardVisible('reception', layout, { ...view, panX: 100, scale: 0.5 }, stage),
    ).toBe(true);
  });
});

describe('team-workflow-board-geometry · 连线', () => {
  it('六层按顺序生成五条连线，样式随目标状态变化', () => {
    const layout = createDefaultLayout();
    const cards = [
      card('reception', 'done'),
      card('pm1', 'done'),
      card('pm2', 'running'),
      card('executor', 'waiting'),
      card('tester', 'idle'),
      card('reviewer', 'idle'),
    ];
    const edges = buildBoardEdges(layout, null, cards);

    expect(edges.map((edge) => edge.id)).toEqual([
      'reception-pm1',
      'pm1-pm2',
      'pm2-executor',
      'executor-tester',
      'tester-reviewer',
    ]);
    expect(edges[0]?.className).toBe('team-wfb-edge is-done');
    expect(edges[1]?.className).toBe('team-wfb-edge is-running');
    expect(edges[1]?.running).toBe(true);
    expect(edges[2]?.className).toBe('team-wfb-edge is-waiting');
    expect(edges[3]?.className).toBe('team-wfb-edge is-muted');
    expect(edges[4]?.className).toBe('team-wfb-edge is-muted');
    expect(edges.filter((edge) => edge.running)).toHaveLength(1);
    // 默认布局下 reception 右缘中心 → pm1 左缘中心，最小控制距 18
    expect(edges[0]?.d).toBe('M 240 200 C 258 200, 242 200, 260 200');
  });

  it('悬停层级高亮相邻连线并淡化其余连线', () => {
    const layout = createDefaultLayout();
    const cards = [
      card('reception', 'done'),
      card('pm1', 'done'),
      card('pm2', 'running'),
      card('executor', 'waiting'),
      card('tester', 'idle'),
      card('reviewer', 'idle'),
    ];
    const edges = buildBoardEdges(layout, 'pm2', cards);

    expect(edges[0]?.className).toContain('is-dim');
    expect(edges[1]?.className).toContain('is-hot');
    expect(edges[2]?.className).toContain('is-hot');
    expect(edges[3]?.className).toContain('is-dim');
  });

  it('源或目标失败时连线标记失败且不产生运行粒子', () => {
    const layout = createDefaultLayout();
    const cards = [
      card('reception', 'done'),
      card('pm1', 'done'),
      card('pm2', 'running'),
      card('executor', 'failed'),
      card('tester', 'waiting'),
      card('reviewer', 'waiting'),
    ];
    const edges = buildBoardEdges(layout, null, cards);

    expect(edges[2]?.className).toBe('team-wfb-edge is-failed');
    expect(edges[2]?.running).toBe(false);
    expect(edges[3]?.className).toBe('team-wfb-edge is-failed');
    expect(edges[4]?.className).toBe('team-wfb-edge is-waiting');
  });
});
