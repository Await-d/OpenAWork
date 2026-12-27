/**
 * 知识图谱 · 3D 力导向画布（3d-force-graph / three.js）。
 *
 * 交互与 G6 画布保持同一套契约，但用 3D 球体 + 力导向布局替代平面图：
 *   - 节点按知识类型着色（分组 / 层级 / 入库三种着色模式），工作区 / 分类 / 选中节点常驻文字标签；
 *   - contains 边是安静的结构线，derives 边是带流动粒子的知识派生流；
 *   - hover / 选中共享焦点管线：非邻域节点变暗、非邻域边隐藏，聚焦边亮起并出现箭头；
 *   - 拖拽节点后固定其坐标，resetVersion 清空固定点并重新布局、自动适配相机；
 *   - 滚轮 / 右键拖动由 OrbitControls 负责，缩放比例同步回视图层，缩放按钮与复位按钮继续可用。
 *
 * 依赖（3d-force-graph + three）按需动态加载，WebGL 不可用或初始化失败时由宿主回退到 G6 分层画布。
 */

import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import type { ForceGraph3DInstance } from '3d-force-graph';
import type { Object3D, Scene, Sprite, SpriteMaterial, Texture } from 'three';
import type {
  GraphEdgeKind,
  GraphNodeGroup,
  GraphNodeKind,
} from '../../../data/build-knowledge-graph.js';
import { logger } from '../../../../../../utils/log/logger.js';
import type { KnowledgeGraphCanvasProps } from './knowledge-graph-canvas-types.js';
import { KnowledgeGraphCanvasOverlays } from './knowledge-graph-canvas-overlays.js';
import { computeGraphFocusState, type GraphFocusState } from './knowledge-graph-focus.js';
import { CANVAS_ARIA_LABEL } from './knowledge-graph-instance.js';
import { formatAggregateCount } from './knowledge-graph-label-text.js';
import { buildGraphModel, type GraphModel, type GraphNodeModel } from './knowledge-graph-model.js';
import {
  mixColorToward,
  resolveEdgeColor,
  resolveGraphPalette,
  resolveNodeColor,
  type GraphPalette,
} from './knowledge-graph-palette.js';
import { buildGraphTooltipElement } from './knowledge-graph-tooltip.js';
import type {
  GraphLayoutMetrics,
  KnowledgeGraphColorMode,
  KnowledgeGraphLabelDensity,
} from './knowledge-graph-runtime.js';
import './knowledge-graph-tooltip.css';

const NODE_REL_SIZE = 3.6;
const ZOOM_MIN = 0.35;
const ZOOM_MAX = 2.8;
const LABEL_SPRITE_SCALE = 2;
const LABEL_SPRITE_NODE_LIMIT = 200;
const LABEL_MAX_WIDTH = 176;
const LABEL_TITLE_FONT = `600 ${13 * LABEL_SPRITE_SCALE}px Inter, "PingFang SC", "Microsoft YaHei", sans-serif`;
const LABEL_DESC_FONT = `400 ${10.5 * LABEL_SPRITE_SCALE}px Inter, "PingFang SC", "Microsoft YaHei", sans-serif`;
const LABEL_TITLE_LINE_HEIGHT = 16 * LABEL_SPRITE_SCALE;
const LABEL_DESC_LINE_HEIGHT = 14 * LABEL_SPRITE_SCALE;
const LABEL_LINE_GAP = 2 * LABEL_SPRITE_SCALE;
const LABEL_PADDING_X = 8 * LABEL_SPRITE_SCALE;
const LABEL_PADDING_Y = 6 * LABEL_SPRITE_SCALE;
const LABEL_MAX_DESC_LINES = 2;
const LABEL_DECLUTTER_PADDING_PX = 3;
const MAX_FLOW_PARTICLES = 160;
const DRAG_CLICK_SUPPRESS_MS = 180;
const FIT_ANIMATION_MS = 600;
const FIT_CALIBRATE_DELAY_MS = 660;
const MAX_FOCUS_DEPTH = 2;

interface Graph3DNode {
  id: string;
  label: string;
  kind: GraphNodeKind;
  group: GraphNodeGroup;
  depth: number;
  persisted: boolean;
  collapsed: boolean;
  descendantCount: number;
  val: number;
  model: GraphNodeModel;
  x?: number;
  y?: number;
  z?: number;
  fx?: number;
  fy?: number;
  fz?: number;
}

interface Graph3DLink {
  id: string;
  source: string | Graph3DNode;
  target: string | Graph3DNode;
  kind: GraphEdgeKind;
  distance: number;
}

interface Style3DSnapshot {
  readonly colorMode: KnowledgeGraphColorMode;
  readonly focusState: GraphFocusState;
  readonly focusNodeId: string | null;
  readonly labelDensity: KnowledgeGraphLabelDensity;
  readonly selectedNodeId: string | null;
}

interface LabelSpriteCacheEntry {
  readonly material: SpriteMaterial;
  readonly texture: Texture;
  readonly aspect: number;
  readonly screenPx: number;
}

interface OrbitControlsLike {
  target?: { x: number; y: number; z: number };
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

interface ForceWithAccessors {
  strength?: (value: unknown) => unknown;
  distance?: (value: unknown) => unknown;
}

type ThreeModule = Pick<
  typeof import('three'),
  | 'AdditiveBlending'
  | 'CanvasTexture'
  | 'LinearFilter'
  | 'SRGBColorSpace'
  | 'Sprite'
  | 'SpriteMaterial'
  | 'Vector3'
>;

type NodeThreeObjectAccessor = (node: Graph3DNode) => Object3D;

let graphModulesPromise: Promise<[typeof import('3d-force-graph'), typeof import('three')]> | null =
  null;

/** 按需加载 3d-force-graph / three，并缓存模块 Promise（同一页面多次挂载不重复加载）。 */
function loadGraphModules(): Promise<[typeof import('3d-force-graph'), typeof import('three')]> {
  if (!graphModulesPromise) {
    graphModulesPromise = Promise.all([import('3d-force-graph'), import('three')]);
  }
  return graphModulesPromise;
}

/** WebGL 可用性探测：不可用时宿主直接切到 G6 分层回退画布。 */
export function isWebGLSupported(): boolean {
  if (typeof document === 'undefined') {
    return false;
  }
  try {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('webgl2') ?? canvas.getContext('webgl');
    if (!context) {
      return false;
    }
    const loseContext = (
      context as WebGLRenderingContext & {
        getExtension?: (name: string) => { loseContext?: () => void } | null;
      }
    ).getExtension?.('WEBGL_lose_context');
    loseContext?.loseContext?.();
    return true;
  } catch {
    return false;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function nodeValFor(model: GraphNodeModel): number {
  const count = model.descendantCount ?? 0;
  if (model.kind === 'workspace') {
    return count > 0 ? 26 + Math.min(16, Math.cbrt(count) * 4) : 26;
  }
  if (model.kind === 'category') {
    return model.collapsed === true && count > 0 ? 16 + Math.min(28, Math.cbrt(count) * 8) : 16;
  }
  if (model.kind === 'artifact') {
    return model.persisted ? 9 : 6;
  }
  return model.persisted ? 10 : 7;
}

function nodeRadiusForVal(val: number): number {
  return Math.cbrt(Math.max(0.1, val)) * NODE_REL_SIZE;
}

function nodeLabelText(node: Graph3DNode): string {
  return node.descendantCount > 0
    ? `${node.label} · ${formatAggregateCount(node.descendantCount)}`
    : node.label;
}

function nodeColorFor(node: Graph3DNode, style: Style3DSnapshot, palette: GraphPalette): string {
  const base = resolveNodeColor(style.colorMode, node.model, palette);
  const focused = style.focusState.nodeIds.has(node.id);
  if (style.focusState.active && !focused) {
    return mixColorToward(base, palette.bgBase, 0.78);
  }
  if (node.id === style.focusNodeId) {
    return mixColorToward(base, palette.fgStrong, 0.24);
  }
  return base;
}

function linkColorFor(link: Graph3DLink, style: Style3DSnapshot, palette: GraphPalette): string {
  const focused = style.focusState.edgeIds.has(link.id);
  if (style.focusState.active && !focused) {
    return palette.bgRaised;
  }
  if (focused) {
    return link.kind === 'derives' ? palette.accent : palette.fgDefault;
  }
  // 3D 场景里 contains 是背景结构线，压到 fg-subtle 避免 50 条星芒盖过 derives 知识流。
  return link.kind === 'contains' ? palette.fgSubtle : resolveEdgeColor(link.kind, 'base', palette);
}

function linkVisibleFor(link: Graph3DLink, style: Style3DSnapshot): boolean {
  return !style.focusState.active || style.focusState.edgeIds.has(link.id);
}

function linkArrowColorFor(
  link: Graph3DLink,
  style: Style3DSnapshot,
  palette: GraphPalette,
): string {
  return style.focusState.edgeIds.has(link.id) ? palette.accent : palette.aux;
}

function linkDistanceFor(
  model: GraphModel,
  edge: { from: string; to: string; kind: GraphEdgeKind },
) {
  if (edge.kind === 'derives') {
    return 28;
  }
  const from = model.byId.get(edge.from);
  const to = model.byId.get(edge.to);
  if (from?.kind === 'workspace') {
    return 76;
  }
  if (to?.kind === 'artifact') {
    return 72;
  }
  return 48;
}

function drawRoundedRect(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const safeRadius = Math.min(radius, width / 2, height / 2);
  context.beginPath();
  context.moveTo(x + safeRadius, y);
  context.lineTo(x + width - safeRadius, y);
  context.quadraticCurveTo(x + width, y, x + width, y + safeRadius);
  context.lineTo(x + width, y + height - safeRadius);
  context.quadraticCurveTo(x + width, y + height, x + width - safeRadius, y + height);
  context.lineTo(x + safeRadius, y + height);
  context.quadraticCurveTo(x, y + height, x, y + height - safeRadius);
  context.lineTo(x, y + safeRadius);
  context.quadraticCurveTo(x, y, x + safeRadius, y);
  context.closePath();
}

function nodeDescription(node: Graph3DNode): string | null {
  const label = node.label.trim();
  const content = node.model.node.content?.trim();
  if (content) {
    const lines = content
      .split('\n')
      .map((line) =>
        line
          .trim()
          .replace(/^#{1,6}\s*/, '')
          .replace(/^[-*]\s*/, ''),
      )
      .filter((line) => line.length > 0);
    for (const line of lines) {
      if (line === label) {
        continue;
      }
      if (node.kind === 'artifact' && node.model.phase && line === node.model.phase) {
        continue;
      }
      return line;
    }
  }
  const detail = node.model.detail?.trim();
  if (detail && detail !== label) {
    return detail;
  }
  return null;
}

function truncateTextToWidth(
  context: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string {
  if (context.measureText(text).width <= maxWidth) {
    return text;
  }
  const ellipsis = '…';
  const ellipsisWidth = context.measureText(ellipsis).width;
  let kept = '';
  for (const char of text) {
    if (context.measureText(kept + char).width + ellipsisWidth > maxWidth) {
      break;
    }
    kept += char;
  }
  const trimmed = kept.replace(/[\s:：,，、·]+$/u, '');
  return `${trimmed.length > 0 ? trimmed : kept}${ellipsis}`;
}

const CLOSING_PUNCTUATION = /[。，、；：！？.,;:!?)）】》”’"']/u;

function wrapDescriptionLines(
  context: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  const lines: string[] = [];
  let index = 0;
  while (index < chars.length && lines.length < maxLines) {
    const isLastLine = lines.length === maxLines - 1;
    let line = '';
    const lineStart = index;
    while (index < chars.length) {
      const next = line + chars[index];
      if (context.measureText(next).width > maxWidth) {
        // 标点不单独换行：宁可让末字略微溢出，也不要在下一行留下孤立的句号/逗号。
        if (CLOSING_PUNCTUATION.test(chars[index] ?? '') && line.length > 0) {
          line = next;
          index += 1;
        }
        break;
      }
      line = next;
      index += 1;
    }
    if (index >= chars.length) {
      const trimmed = line.trim();
      if (trimmed) {
        lines.push(trimmed);
      }
      return lines;
    }
    if (isLastLine) {
      lines.push(truncateTextToWidth(context, chars.slice(lineStart).join(''), maxWidth));
      return lines;
    }
    if (line.length === 0) {
      line = chars[index] ?? '';
      index += 1;
    }
    const trimmed = line.trim();
    if (trimmed) {
      lines.push(trimmed);
    }
    while (chars[index] === ' ') {
      index += 1;
    }
  }
  return lines;
}

function createLabelSprite(
  three: ThreeModule,
  cache: Map<string, LabelSpriteCacheEntry>,
  title: string,
  description: string | null,
  palette: GraphPalette,
): Sprite | null {
  const key = [
    title,
    description ?? '',
    palette.fgStrong,
    palette.fgMuted,
    palette.bgOverlay,
    palette.borderEmphasis,
  ].join('\u0000');
  let entry = cache.get(key);
  if (!entry) {
    const canvas = document.createElement('canvas');
    const measure = canvas.getContext('2d');
    if (!measure) {
      return null;
    }
    const scale = LABEL_SPRITE_SCALE;
    const maxContentWidth = LABEL_MAX_WIDTH * scale;
    measure.font = LABEL_TITLE_FONT;
    const titleText = truncateTextToWidth(measure, title, maxContentWidth);
    const titleWidth = measure.measureText(titleText).width;
    let descLines: string[] = [];
    let descWidth = 0;
    if (description) {
      measure.font = LABEL_DESC_FONT;
      descLines = wrapDescriptionLines(measure, description, maxContentWidth, LABEL_MAX_DESC_LINES);
      for (const line of descLines) {
        descWidth = Math.max(descWidth, measure.measureText(line).width);
      }
    }
    const contentWidth = Math.max(titleWidth, descWidth, 88 * scale);
    const width = Math.ceil(contentWidth + LABEL_PADDING_X * 2);
    const height = Math.ceil(
      LABEL_PADDING_Y * 2 +
        LABEL_TITLE_LINE_HEIGHT +
        (descLines.length > 0 ? LABEL_LINE_GAP + descLines.length * LABEL_DESC_LINE_HEIGHT : 0),
    );
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) {
      return null;
    }
    const radius = 12 * scale;
    context.globalAlpha = 0.94;
    context.fillStyle = palette.bgOverlay;
    drawRoundedRect(context, 1, 1, width - 2, height - 2, radius);
    context.fill();
    context.globalAlpha = 1;
    context.strokeStyle = palette.borderEmphasis;
    context.lineWidth = scale;
    drawRoundedRect(context, 1, 1, width - 2, height - 2, radius);
    context.stroke();
    context.textBaseline = 'top';
    context.textAlign = 'left';
    context.font = LABEL_TITLE_FONT;
    context.fillStyle = palette.fgStrong;
    context.fillText(titleText, LABEL_PADDING_X, LABEL_PADDING_Y);
    if (descLines.length > 0) {
      context.font = LABEL_DESC_FONT;
      context.fillStyle = palette.fgMuted;
      let y = LABEL_PADDING_Y + LABEL_TITLE_LINE_HEIGHT + LABEL_LINE_GAP;
      for (const line of descLines) {
        context.fillText(line, LABEL_PADDING_X, y);
        y += LABEL_DESC_LINE_HEIGHT;
      }
    }

    const texture = new three.CanvasTexture(canvas);
    texture.minFilter = three.LinearFilter;
    texture.magFilter = three.LinearFilter;
    texture.generateMipmaps = false;
    if ('colorSpace' in texture) {
      texture.colorSpace = three.SRGBColorSpace;
    }
    const material = new three.SpriteMaterial({
      map: texture,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    });
    material.toneMapped = false;
    entry = { material, texture, aspect: width / height, screenPx: height / scale };
    cache.set(key, entry);
  }
  const sprite = new three.Sprite(entry.material);
  sprite.userData.aspect = entry.aspect;
  sprite.userData.screenPx = entry.screenPx;
  sprite.renderOrder = 30;
  return sprite;
}

export interface KnowledgeGraph3DCanvasProps extends KnowledgeGraphCanvasProps {
  readonly onUnavailable?: () => void;
}

export function KnowledgeGraph3DCanvas({
  capacityBlockedIds,
  collapsedIds,
  colorMode,
  counts,
  graph,
  labelDensity,
  onLayoutMetrics,
  onPanChange,
  onSelectNode,
  onToggleExpand,
  onUnavailable,
  onViewportSizeChange,
  onZoomChange,
  resetVersion,
  selectedNodeId,
  zoom,
}: KnowledgeGraph3DCanvasProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fgRef = useRef<ForceGraph3DInstance<Graph3DNode, Graph3DLink> | null>(null);
  const paletteRef = useRef<GraphPalette | null>(null);
  const modelRef = useRef<GraphModel | null>(null);
  const nodesRef = useRef<Graph3DNode[]>([]);
  const linksRef = useRef<Graph3DLink[]>([]);
  const nodeCacheRef = useRef<Map<string, Graph3DNode>>(new Map());
  const labelCacheRef = useRef<Map<string, LabelSpriteCacheEntry>>(new Map());
  const labelSpritesAllNodesRef = useRef(true);
  const styleRef = useRef<Style3DSnapshot>({
    colorMode,
    focusNodeId: selectedNodeId,
    focusState: computeGraphFocusState(graph, selectedNodeId),
    labelDensity,
    selectedNodeId,
  });
  const callbacksRef = useRef({
    onLayoutMetrics,
    onPanChange,
    onSelectNode,
    onToggleExpand,
    onUnavailable,
    onViewportSizeChange,
    onZoomChange,
  });
  const applyZoomRef = useRef<(nextZoom: number) => void>(() => undefined);
  const applyColorStyleRef = useRef<() => void>(() => undefined);
  const applyLabelStyleRef = useRef<() => void>(() => undefined);
  const resetCameraRef = useRef<() => void>(() => undefined);
  const fitNowRef = useRef<(animate: boolean) => void>(() => undefined);
  const syncParticlesRef = useRef<() => void>(() => undefined);
  const immediateFitRef = useRef(false);
  const baseDistanceRef = useRef(0);
  const suppressZoomRef = useRef(false);
  const zoomRef = useRef(zoom);
  const lastResetRef = useRef(resetVersion);
  const lastDragAtRef = useRef(0);
  const fitRequestedRef = useRef(false);
  const settleStartRef = useRef(0);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [availability, setAvailability] = useState<'initializing' | 'ready' | 'unavailable'>(
    'initializing',
  );

  const model = useMemo(
    () => buildGraphModel(graph, { collapsedIds, counts }),
    [collapsedIds, counts, graph],
  );
  const focusNodeId = hoveredNodeId ?? selectedNodeId;
  const focusState = useMemo(
    () => computeGraphFocusState(graph, focusNodeId, MAX_FOCUS_DEPTH),
    [focusNodeId, graph],
  );
  const focusAnnouncement = useMemo(() => {
    if (!focusNodeId) {
      return null;
    }
    const node = model.byId.get(focusNodeId);
    return node ? `焦点：${node.label}` : null;
  }, [focusNodeId, model]);
  const focusCount = focusState.active ? Math.max(0, focusState.nodeIds.size - 1) : null;

  useEffect(() => {
    callbacksRef.current = {
      onLayoutMetrics,
      onPanChange,
      onSelectNode,
      onToggleExpand,
      onUnavailable,
      onViewportSizeChange,
      onZoomChange,
    };
  }, [
    onLayoutMetrics,
    onPanChange,
    onSelectNode,
    onToggleExpand,
    onUnavailable,
    onViewportSizeChange,
    onZoomChange,
  ]);

  useEffect(() => {
    modelRef.current = model;
  }, [model]);

  useEffect(() => {
    styleRef.current = { colorMode, focusNodeId, focusState, labelDensity, selectedNodeId };
  }, [colorMode, focusNodeId, focusState, labelDensity, selectedNodeId]);

  useEffect(() => {
    if (hoveredNodeId !== null && !model.byId.has(hoveredNodeId)) {
      setHoveredNodeId(null);
    }
  }, [hoveredNodeId, model]);

  // 创建 3d-force-graph 实例并配置全部访问器 / 交互 / 相机同步。
  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    let disposed = false;
    let instance: ForceGraph3DInstance<Graph3DNode, Graph3DLink> | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let controls: OrbitControlsLike | null = null;
    let controlsListener: (() => void) | null = null;
    let fitTimer: number | null = null;
    let useCanonicalDirection = true;
    let glowTexture: Texture | null = null;
    const particleMaterials = new Map<string, SpriteMaterial>();
    let particles: Array<{ link: Graph3DLink; sprite: Sprite; progress: number }> = [];
    let particleFrame = 0;
    let particleScene: Scene | null = null;
    const labelSprites = new Set<Sprite>();

    const clearParticles = (): void => {
      for (const particle of particles) {
        particleScene?.remove(particle.sprite);
      }
      particles = [];
    };

    const currentDistance = (): number => {
      if (!instance) {
        return 0;
      }
      const target = controls?.target ?? { x: 0, y: 0, z: 0 };
      const position = instance.camera().position;
      return Math.max(
        1,
        Math.hypot(position.x - target.x, position.y - target.y, position.z - target.z),
      );
    };

    const boot = async () => {
      if (!isWebGLSupported()) {
        setAvailability('unavailable');
        callbacksRef.current.onUnavailable?.();
        return;
      }
      try {
        const [forceGraphModule, threeModule] = await loadGraphModules();
        if (disposed) {
          return;
        }
        const ForceGraph3D = forceGraphModule.default;
        const three = threeModule as unknown as ThreeModule;
        const palette = resolveGraphPalette();
        paletteRef.current = palette;
        const width = Math.max(1, container.clientWidth || 960);
        const height = Math.max(1, container.clientHeight || 560);
        const graphInstance = new ForceGraph3D(container, {
          controlType: 'orbit',
          rendererConfig: { antialias: true, alpha: true },
        }) as unknown as ForceGraph3DInstance<Graph3DNode, Graph3DLink>;
        instance = graphInstance;
        fgRef.current = graphInstance;

        // three-forcegraph 1.44 的 linkDirectionalParticles 依赖已废弃的 InstancedMesh.getMatrixAt 返回值，
        // 在 three r183 下会直接抛错；这里用一组发光 Sprite 自行沿 derives 边流动，性能与观感都更可控。
        particleScene = graphInstance.scene();
        const projectionVector = new three.Vector3();
        let lastParticleTime = performance.now();

        const getParticleMaterial = (color: string): SpriteMaterial => {
          let material = particleMaterials.get(color);
          if (!material) {
            if (!glowTexture) {
              const canvas = document.createElement('canvas');
              canvas.width = 64;
              canvas.height = 64;
              const context = canvas.getContext('2d');
              if (context) {
                const gradient = context.createRadialGradient(32, 32, 0, 32, 32, 32);
                gradient.addColorStop(0, 'rgba(255,255,255,1)');
                gradient.addColorStop(0.3, 'rgba(255,255,255,0.82)');
                gradient.addColorStop(1, 'rgba(255,255,255,0)');
                context.fillStyle = gradient;
                context.fillRect(0, 0, 64, 64);
              }
              const texture = new three.CanvasTexture(canvas);
              texture.minFilter = three.LinearFilter;
              texture.magFilter = three.LinearFilter;
              texture.generateMipmaps = false;
              if ('colorSpace' in texture) {
                texture.colorSpace = three.SRGBColorSpace;
              }
              glowTexture = texture;
            }
            material = new three.SpriteMaterial({
              blending: three.AdditiveBlending,
              color,
              depthWrite: false,
              map: glowTexture,
              transparent: true,
            });
            material.toneMapped = false;
            particleMaterials.set(color, material);
          }
          return material;
        };

        const syncParticles = (): void => {
          clearParticles();
          const derivesLinks = linksRef.current
            .filter((link) => link.kind === 'derives')
            .slice(0, MAX_FLOW_PARTICLES);
          derivesLinks.forEach((link, index) => {
            const sprite = new three.Sprite(getParticleMaterial(palette.aux));
            sprite.scale.set(2.6, 2.6, 1);
            sprite.visible = false;
            sprite.renderOrder = 20;
            particleScene?.add(sprite);
            particles.push({ link, progress: (index * 0.237) % 1, sprite });
          });
        };

        const animateParticles = (time: number): void => {
          if (disposed) {
            return;
          }
          const delta = Math.min(64, Math.max(0, time - lastParticleTime));
          lastParticleTime = time;
          const advance = (delta / 1000) * 0.42;
          const style = styleRef.current;
          const activePalette = paletteRef.current;
          const cameraObject = instance?.camera();
          const camera = cameraObject as unknown as { fov?: number } | undefined;
          const fov = typeof camera?.fov === 'number' ? camera.fov : 50;
          const canvasWidth = Math.max(1, instance?.width() ?? 1);
          const canvasHeight = Math.max(1, instance?.height() ?? 1);
          const worldPerPixel =
            (2 * Math.max(1, currentDistance()) * Math.tan((fov * Math.PI) / 360)) / canvasHeight;
          const labelMode = style.labelDensity;
          const cameraPosition = cameraObject?.position;
          const labelCandidates: Array<{
            readonly box: { left: number; right: number; top: number; bottom: number };
            readonly depth: number;
            readonly distanceSq: number;
            readonly forced: boolean;
            readonly priority: number;
            readonly sprite: Sprite;
          }> = [];
          for (const sprite of labelSprites) {
            if (!sprite.parent || !sprite.parent.parent) {
              labelSprites.delete(sprite);
              continue;
            }
            const nodeId = typeof sprite.userData.nodeId === 'string' ? sprite.userData.nodeId : '';
            const node = nodeId ? nodeCacheRef.current.get(nodeId) : undefined;
            if (
              !node ||
              typeof node.x !== 'number' ||
              typeof node.y !== 'number' ||
              typeof node.z !== 'number'
            ) {
              sprite.visible = false;
              continue;
            }
            const aspect = typeof sprite.userData.aspect === 'number' ? sprite.userData.aspect : 4;
            const screenPx =
              typeof sprite.userData.screenPx === 'number' ? sprite.userData.screenPx : 24;
            const labelWorldHeight = screenPx * worldPerPixel;
            sprite.scale.set(labelWorldHeight * aspect, labelWorldHeight, 1);
            const nodeRadius = nodeRadiusForVal(node.val);
            const gapWorld = 5 * worldPerPixel;
            const labelOffsetY = nodeRadius + gapWorld + labelWorldHeight / 2;
            sprite.position.set(0, -labelOffsetY, 0);
            const isSkeleton = node.kind === 'workspace' || node.kind === 'category';
            const selectedOrFocused =
              nodeId === style.focusNodeId || nodeId === style.selectedNodeId;
            if (labelMode === 'focus' && !isSkeleton && !selectedOrFocused) {
              sprite.visible = false;
              continue;
            }
            if (labelMode === 'all') {
              sprite.visible = true;
              continue;
            }
            if (!cameraObject) {
              sprite.visible = false;
              continue;
            }
            projectionVector.set(node.x, node.y - labelOffsetY, node.z).project(cameraObject);
            if (projectionVector.z < -1 || projectionVector.z > 1) {
              sprite.visible = false;
              continue;
            }
            const screenX = (projectionVector.x * 0.5 + 0.5) * canvasWidth;
            const screenY = (-projectionVector.y * 0.5 + 0.5) * canvasHeight;
            const halfWidth = (aspect * screenPx) / 2;
            const halfHeight = screenPx / 2;
            const box = {
              bottom: screenY + halfHeight,
              left: screenX - halfWidth,
              right: screenX + halfWidth,
              top: screenY - halfHeight,
            };
            if (
              box.right < 0 ||
              box.left > canvasWidth ||
              box.bottom < 0 ||
              box.top > canvasHeight
            ) {
              sprite.visible = false;
              continue;
            }
            const dx = cameraPosition ? node.x - cameraPosition.x : 0;
            const dy = cameraPosition ? node.y - cameraPosition.y : 0;
            const dz = cameraPosition ? node.z - cameraPosition.z : 0;
            const priority = selectedOrFocused
              ? 0
              : node.kind === 'workspace'
                ? 1
                : isSkeleton
                  ? 2
                  : node.kind !== 'artifact'
                    ? 3
                    : node.persisted
                      ? 4
                      : 5;
            labelCandidates.push({
              box,
              depth: node.depth,
              distanceSq: dx * dx + dy * dy + dz * dz,
              forced: selectedOrFocused,
              priority,
              sprite,
            });
          }
          if (labelCandidates.length > 0) {
            labelCandidates.sort(
              (left, right) =>
                left.priority - right.priority ||
                left.depth - right.depth ||
                left.distanceSq - right.distanceSq,
            );
            const acceptedBoxes: Array<{
              left: number;
              right: number;
              top: number;
              bottom: number;
            }> = [];
            for (const candidate of labelCandidates) {
              const overlaps = acceptedBoxes.some(
                (box) =>
                  candidate.box.left < box.right + LABEL_DECLUTTER_PADDING_PX &&
                  candidate.box.right + LABEL_DECLUTTER_PADDING_PX > box.left &&
                  candidate.box.top < box.bottom + LABEL_DECLUTTER_PADDING_PX &&
                  candidate.box.bottom + LABEL_DECLUTTER_PADDING_PX > box.top,
              );
              if (!candidate.forced && overlaps) {
                candidate.sprite.visible = false;
                continue;
              }
              candidate.sprite.visible = true;
              acceptedBoxes.push(candidate.box);
            }
          }
          if (activePalette) {
            for (const particle of particles) {
              const { link, sprite } = particle;
              if (!linkVisibleFor(link, style)) {
                sprite.visible = false;
                continue;
              }
              const source =
                typeof link.source === 'string'
                  ? nodeCacheRef.current.get(link.source)
                  : link.source;
              const target =
                typeof link.target === 'string'
                  ? nodeCacheRef.current.get(link.target)
                  : link.target;
              if (
                !source ||
                !target ||
                typeof source.x !== 'number' ||
                typeof source.y !== 'number' ||
                typeof source.z !== 'number' ||
                typeof target.x !== 'number' ||
                typeof target.y !== 'number' ||
                typeof target.z !== 'number'
              ) {
                sprite.visible = false;
                continue;
              }
              particle.progress = (particle.progress + advance) % 1;
              const ratio = particle.progress;
              sprite.position.set(
                source.x + (target.x - source.x) * ratio,
                source.y + (target.y - source.y) * ratio,
                source.z + (target.z - source.z) * ratio,
              );
              const focused = style.focusState.edgeIds.has(link.id);
              const material = getParticleMaterial(
                focused ? activePalette.accent : activePalette.aux,
              );
              if (sprite.material !== material) {
                sprite.material = material;
              }
              const scale = worldPerPixel * (focused ? 24 : 15);
              sprite.scale.set(scale, scale, 1);
              sprite.visible = true;
            }
          }
          particleFrame = requestAnimationFrame(animateParticles);
        };

        syncParticlesRef.current = syncParticles;
        particleFrame = requestAnimationFrame(animateParticles);

        const buildLabelObject = (node: Graph3DNode): Sprite | null => {
          const activePalette = paletteRef.current;
          if (!activePalette) {
            return null;
          }
          const isSkeleton = node.kind === 'workspace' || node.kind === 'category';
          const selected = node.id === styleRef.current.selectedNodeId;
          const allHaveSprites = nodesRef.current.length <= LABEL_SPRITE_NODE_LIMIT;
          if (!allHaveSprites && !isSkeleton && !selected) {
            return null;
          }
          const sprite = createLabelSprite(
            three,
            labelCacheRef.current,
            nodeLabelText(node),
            nodeDescription(node),
            activePalette,
          );
          if (!sprite) {
            return null;
          }
          sprite.userData.nodeId = node.id;
          sprite.position.set(0, -(nodeRadiusForVal(node.val) + 6), 0);
          labelSprites.add(sprite);
          return sprite;
        };

        const handleNodeClick = (node: Graph3DNode): void => {
          if (Date.now() - lastDragAtRef.current < DRAG_CLICK_SUPPRESS_MS) {
            return;
          }
          const currentModel = modelRef.current;
          const entry = currentModel?.byId.get(node.id);
          const hasVisibleChildren = (currentModel?.childrenOf.get(node.id)?.length ?? 0) > 0;
          if (entry?.collapsed === true || hasVisibleChildren) {
            callbacksRef.current.onToggleExpand?.(node.id);
            return;
          }
          callbacksRef.current.onSelectNode(node.id);
        };

        const applyColorStyle = (): void => {
          if (!instance || !paletteRef.current) {
            return;
          }
          const activePalette = paletteRef.current;
          instance
            .nodeColor((node) => nodeColorFor(node, styleRef.current, activePalette))
            .nodeOpacity(0.95)
            .linkColor((link) => linkColorFor(link, styleRef.current, activePalette))
            .linkOpacity(0.45)
            .linkWidth((link) => (link.kind === 'derives' ? 1.6 : 0))
            .linkVisibility((link) => linkVisibleFor(link, styleRef.current))
            .linkDirectionalArrowLength((link) =>
              link.kind === 'derives' && styleRef.current.focusState.edgeIds.has(link.id) ? 4.5 : 0,
            )
            .linkDirectionalArrowColor((link) =>
              linkArrowColorFor(link, styleRef.current, activePalette),
            );
        };

        const labelObjectAccessor = ((node: Graph3DNode) =>
          buildLabelObject(node)) as unknown as NodeThreeObjectAccessor;

        const applyLabelStyle = (): void => {
          if (!instance) {
            return;
          }
          const allHaveSprites = nodesRef.current.length <= LABEL_SPRITE_NODE_LIMIT;
          if (allHaveSprites && labelSpritesAllNodesRef.current) {
            return;
          }
          labelSpritesAllNodesRef.current = allHaveSprites;
          labelSprites.clear();
          // 每次传入新的函数引用，three-forcegraph 才会判定 nodeThreeObject 变更并重建标签对象。
          instance
            .nodeThreeObject(((node: Graph3DNode) =>
              buildLabelObject(node)) as unknown as NodeThreeObjectAccessor)
            .nodeThreeObjectExtend(true);
        };

        const fitAndCalibrate = (animate: boolean): void => {
          if (!instance) {
            return;
          }
          // 直接按节点世界坐标算包围盒：zoomToFit 会把自定义标签 Sprite / 粒子也算进 bbox，
          // 镜头拉远后标签按屏幕尺寸缩放、bbox 又变小，导致画面永远填不满。
          const positionedNodes = nodesRef.current.filter(
            (node) =>
              typeof node.x === 'number' &&
              typeof node.y === 'number' &&
              typeof node.z === 'number',
          );
          if (positionedNodes.length === 0) {
            return;
          }
          let minX = Number.POSITIVE_INFINITY;
          let minY = Number.POSITIVE_INFINITY;
          let minZ = Number.POSITIVE_INFINITY;
          let maxX = Number.NEGATIVE_INFINITY;
          let maxY = Number.NEGATIVE_INFINITY;
          let maxZ = Number.NEGATIVE_INFINITY;
          for (const node of positionedNodes) {
            const radius = nodeRadiusForVal(node.val);
            minX = Math.min(minX, (node.x ?? 0) - radius);
            minY = Math.min(minY, (node.y ?? 0) - radius);
            minZ = Math.min(minZ, (node.z ?? 0) - radius);
            maxX = Math.max(maxX, (node.x ?? 0) + radius);
            maxY = Math.max(maxY, (node.y ?? 0) + radius);
            maxZ = Math.max(maxZ, (node.z ?? 0) + radius);
          }
          const center = {
            x: (minX + maxX) / 2,
            y: (minY + maxY) / 2,
            z: (minZ + maxZ) / 2,
          };
          const camera = instance.camera() as unknown as { fov?: number };
          const fov = typeof camera.fov === 'number' ? camera.fov : 50;
          const vFovHalf = (fov * Math.PI) / 360;
          const aspect = instance.width() / Math.max(1, instance.height());
          const hFovHalf = Math.atan(Math.tan(vFovHalf) * aspect);
          let direction = { x: 0.38, y: 0.3, z: 1 };
          if (!useCanonicalDirection && controls?.target) {
            const cameraPosition = instance.camera().position;
            const dx = cameraPosition.x - controls.target.x;
            const dy = cameraPosition.y - controls.target.y;
            const dz = cameraPosition.z - controls.target.z;
            const length = Math.hypot(dx, dy, dz);
            if (length > 1) {
              direction = { x: dx / length, y: dy / length, z: dz / length };
            }
          }
          useCanonicalDirection = false;
          const directionLength = Math.hypot(direction.x, direction.y, direction.z) || 1;
          const dir = {
            x: direction.x / directionLength,
            y: direction.y / directionLength,
            z: direction.z / directionLength,
          };
          // 相机在 center + dir * D，视线朝 -dir；把节点投影到相机基向量上求最紧的 D：
          // 用外接球会把 z 深度也当半径，画面只能占一半；按相机视锥逐点求解可铺满画布。
          const forward = { x: -dir.x, y: -dir.y, z: -dir.z };
          const rightRaw = {
            x: -forward.z,
            y: 0,
            z: forward.x,
          };
          const rightLength = Math.hypot(rightRaw.x, rightRaw.y, rightRaw.z) || 1;
          const right = {
            x: rightRaw.x / rightLength,
            y: rightRaw.y / rightLength,
            z: rightRaw.z / rightLength,
          };
          const up = {
            x: right.y * forward.z - right.z * forward.y,
            y: right.z * forward.x - right.x * forward.z,
            z: right.x * forward.y - right.y * forward.x,
          };
          let requiredDistance = 40;
          for (const node of positionedNodes) {
            const vx = (node.x ?? 0) - center.x;
            const vy = (node.y ?? 0) - center.y;
            const vz = (node.z ?? 0) - center.z;
            const px = vx * right.x + vy * right.y + vz * right.z;
            const py = vx * up.x + vy * up.y + vz * up.z;
            const pz = vx * forward.x + vy * forward.y + vz * forward.z;
            const radius = nodeRadiusForVal(node.val) + 12;
            requiredDistance = Math.max(
              requiredDistance,
              (Math.abs(px) + radius) / Math.tan(hFovHalf) - pz,
              (Math.abs(py) + radius) / Math.tan(vFovHalf) - pz,
            );
          }
          const distance = requiredDistance * 1.06;
          const position = {
            x: center.x + dir.x * distance,
            y: center.y + dir.y * distance,
            z: center.z + dir.z * distance,
          };
          suppressZoomRef.current = true;
          instance.cameraPosition(position, center, animate ? FIT_ANIMATION_MS : 0);
          const finalize = (): void => {
            if (disposed || !instance) {
              return;
            }
            baseDistanceRef.current = distance;
            zoomRef.current = 1;
            callbacksRef.current.onZoomChange?.(1);
            suppressZoomRef.current = false;
          };
          if (fitTimer !== null) {
            window.clearTimeout(fitTimer);
          }
          if (animate) {
            fitTimer = window.setTimeout(finalize, FIT_CALIBRATE_DELAY_MS);
          } else {
            finalize();
          }
        };

        instance
          .width(width)
          .height(height)
          .backgroundColor('rgba(0,0,0,0)')
          .showNavInfo(false)
          .nodeId('id')
          .nodeRelSize(NODE_REL_SIZE)
          .nodeVal((node) => node.val)
          .nodeColor((node) => nodeColorFor(node, styleRef.current, palette))
          .nodeOpacity(0.95)
          .nodeResolution(12)
          .nodeLabel((node) => buildGraphTooltipElement(node.model))
          .nodeThreeObject(labelObjectAccessor)
          .nodeThreeObjectExtend(true)
          .linkSource('source')
          .linkTarget('target')
          .linkColor((link) => linkColorFor(link, styleRef.current, palette))
          .linkOpacity(0.45)
          .linkWidth((link) => (link.kind === 'derives' ? 1.6 : 0))
          .linkResolution(4)
          .linkVisibility((link) => linkVisibleFor(link, styleRef.current))
          .linkDirectionalArrowLength((link) =>
            link.kind === 'derives' && styleRef.current.focusState.edgeIds.has(link.id) ? 4.5 : 0,
          )
          .linkDirectionalArrowRelPos(1)
          .linkDirectionalArrowColor((link) => linkArrowColorFor(link, styleRef.current, palette))
          .enableNodeDrag(true)
          .enableNavigationControls(true)
          .showPointerCursor(true)
          .warmupTicks(30)
          .cooldownTicks(220)
          .cooldownTime(4000)
          .d3AlphaDecay(0.028)
          .d3VelocityDecay(0.38)
          .onNodeClick((node) => handleNodeClick(node))
          .onNodeHover((node) => setHoveredNodeId(node?.id ?? null))
          .onNodeDrag(() => {
            lastDragAtRef.current = Date.now();
          })
          .onNodeDragEnd((node) => {
            lastDragAtRef.current = Date.now();
            node.fx = node.x;
            node.fy = node.y;
            node.fz = node.z;
          })
          .onEngineTick(() => {
            if (
              immediateFitRef.current &&
              nodesRef.current.some(
                (node) =>
                  typeof node.x === 'number' &&
                  typeof node.y === 'number' &&
                  typeof node.z === 'number',
              )
            ) {
              immediateFitRef.current = false;
              fitAndCalibrate(false);
            }
          })
          .onEngineStop(() => {
            if (disposed || !instance) {
              return;
            }
            const metrics: GraphLayoutMetrics = {
              settleMs: settleStartRef.current > 0 ? performance.now() - settleStartRef.current : 0,
              visibleEdgeCount: linksRef.current.length,
              visibleNodeCount: nodesRef.current.length,
              worstOverlap: 0,
            };
            callbacksRef.current.onLayoutMetrics?.(metrics);
            if (fitRequestedRef.current) {
              fitRequestedRef.current = false;
              fitAndCalibrate(true);
            }
          });

        const chargeForce = graphInstance.d3Force('charge') as unknown as
          ForceWithAccessors | undefined;
        chargeForce?.strength?.((node: Graph3DNode) => {
          if (node.kind === 'workspace') {
            return -360;
          }
          if (node.kind === 'category') {
            return -230;
          }
          return node.kind === 'artifact' ? -95 : -100;
        });
        const linkForce = graphInstance.d3Force('link') as unknown as
          ForceWithAccessors | undefined;
        linkForce?.distance?.((link: Graph3DLink) => link.distance);

        controls = graphInstance.controls() as OrbitControlsLike;
        controlsListener = () => {
          if (disposed || suppressZoomRef.current) {
            return;
          }
          const base = baseDistanceRef.current;
          if (!base) {
            return;
          }
          const nextZoom = clamp(base / currentDistance(), ZOOM_MIN, ZOOM_MAX);
          if (Math.abs(nextZoom - zoomRef.current) > 0.02) {
            zoomRef.current = nextZoom;
            callbacksRef.current.onZoomChange?.(nextZoom);
          }
        };
        controls.addEventListener?.('change', controlsListener);

        applyZoomRef.current = (nextZoom: number) => {
          if (!instance) {
            return;
          }
          const base = baseDistanceRef.current;
          if (!base) {
            return;
          }
          const target = controls?.target ?? { x: 0, y: 0, z: 0 };
          const position = instance.camera().position;
          const offset = {
            x: position.x - target.x,
            y: position.y - target.y,
            z: position.z - target.z,
          };
          const distance = Math.max(1, Math.hypot(offset.x, offset.y, offset.z));
          const nextDistance = base / clamp(nextZoom, ZOOM_MIN, ZOOM_MAX);
          const scale = nextDistance / distance;
          suppressZoomRef.current = true;
          instance.cameraPosition(
            {
              x: target.x + offset.x * scale,
              y: target.y + offset.y * scale,
              z: target.z + offset.z * scale,
            },
            target,
            140,
          );
          if (fitTimer !== null) {
            window.clearTimeout(fitTimer);
          }
          fitTimer = window.setTimeout(() => {
            suppressZoomRef.current = false;
          }, 180);
        };
        applyColorStyleRef.current = applyColorStyle;
        applyLabelStyleRef.current = applyLabelStyle;
        fitNowRef.current = fitAndCalibrate;
        resetCameraRef.current = () => {
          if (!instance) {
            return;
          }
          for (const node of nodesRef.current) {
            delete node.fx;
            delete node.fy;
            delete node.fz;
          }
          // three-forcegraph 1.44 的 d3ReheatSimulation 内部调用了不存在的 state.resetCountdown，
          // 这里通过重新提交 graphData 触发引擎重新 initialize / reheat，并保留现有节点坐标。
          const currentModel = modelRef.current;
          if (currentModel) {
            const nextLinks: Graph3DLink[] = currentModel.edges.map((edge) => ({
              distance: linkDistanceFor(currentModel, edge),
              id: edge.id,
              kind: edge.kind,
              source: edge.from,
              target: edge.to,
            }));
            linksRef.current = nextLinks;
            settleStartRef.current = performance.now();
            instance.graphData({ links: nextLinks, nodes: nodesRef.current });
            syncParticles();
          }
          useCanonicalDirection = true;
          fitRequestedRef.current = false;
          fitAndCalibrate(true);
        };

        resizeObserver = new ResizeObserver(() => {
          if (!instance || disposed) {
            return;
          }
          const nextWidth = Math.max(1, container.clientWidth);
          const nextHeight = Math.max(1, container.clientHeight);
          instance.width(nextWidth).height(nextHeight);
          callbacksRef.current.onViewportSizeChange?.({ height: nextHeight, width: nextWidth });
        });
        resizeObserver.observe(container);
        callbacksRef.current.onViewportSizeChange?.({ height, width });
        container.dataset.renderer = 'force-graph-3d';
        for (const canvas of container.querySelectorAll('canvas')) {
          canvas.setAttribute('aria-label', CANVAS_ARIA_LABEL);
        }
        setAvailability('ready');
      } catch (error) {
        logger.warn('3D 知识图谱初始化失败，回退分层关系图', error);
        if (!disposed) {
          setAvailability('unavailable');
          callbacksRef.current.onUnavailable?.();
        }
      }
    };

    void boot();

    return () => {
      disposed = true;
      if (fitTimer !== null) {
        window.clearTimeout(fitTimer);
      }
      cancelAnimationFrame(particleFrame);
      clearParticles();
      for (const material of particleMaterials.values()) {
        material.dispose();
      }
      particleMaterials.clear();
      glowTexture?.dispose();
      resizeObserver?.disconnect();
      if (controls && controlsListener) {
        controls.removeEventListener?.('change', controlsListener);
      }
      for (const entry of labelCacheRef.current.values()) {
        entry.material.dispose();
        entry.texture.dispose();
      }
      labelCacheRef.current.clear();
      if (instance) {
        instance._destructor();
      }
      fgRef.current = null;
      container.replaceChildren();
    };
  }, []);

  // 数据同步：复用同一批节点对象以保留力模拟坐标与拖拽固定点，仅重建节点/边集合。
  useEffect(() => {
    if (availability !== 'ready') {
      return;
    }
    const instance = fgRef.current;
    if (!instance) {
      return;
    }
    const nextNodes: Graph3DNode[] = [];
    const nextCache = new Map<string, Graph3DNode>();
    for (const modelNode of model.nodes) {
      const existing = nodeCacheRef.current.get(modelNode.id);
      const node: Graph3DNode = existing ?? {
        id: modelNode.id,
        label: modelNode.label,
        kind: modelNode.kind,
        group: modelNode.group,
        depth: modelNode.depth,
        persisted: modelNode.persisted,
        collapsed: modelNode.collapsed === true,
        descendantCount: modelNode.descendantCount ?? 0,
        val: nodeValFor(modelNode),
        model: modelNode,
      };
      node.label = modelNode.label;
      node.kind = modelNode.kind;
      node.group = modelNode.group;
      node.depth = modelNode.depth;
      node.persisted = modelNode.persisted;
      node.collapsed = modelNode.collapsed === true;
      node.descendantCount = modelNode.descendantCount ?? 0;
      node.val = nodeValFor(modelNode);
      node.model = modelNode;
      nextNodes.push(node);
      nextCache.set(node.id, node);
    }
    nodeCacheRef.current = nextCache;
    const nextLinks: Graph3DLink[] = model.edges.map((edge) => ({
      distance: linkDistanceFor(model, edge),
      id: edge.id,
      kind: edge.kind,
      source: edge.from,
      target: edge.to,
    }));
    nodesRef.current = nextNodes;
    linksRef.current = nextLinks;
    settleStartRef.current = performance.now();
    fitRequestedRef.current = true;
    immediateFitRef.current = true;
    instance.graphData({ links: nextLinks, nodes: nextNodes });
    syncParticlesRef.current();
    fitNowRef.current(false);
    // 首帧渲染完成前 cameraPosition setter 会被忽略；rAF 在后台标签页还会被节流，
    // 用定时器补两次适配，确保任何情况下初始镜头都能落在合适距离。
    const retryFit = window.setTimeout(() => {
      fitNowRef.current(false);
    }, 160);
    const retryFitLate = window.setTimeout(() => {
      if (immediateFitRef.current) {
        immediateFitRef.current = false;
        fitNowRef.current(false);
      }
    }, 700);
    return () => {
      window.clearTimeout(retryFit);
      window.clearTimeout(retryFitLate);
    };
  }, [availability, model]);

  // 着色 / 焦点 / 边样式更新（不重建节点对象，避免拖拽与镜头被重置）。
  useEffect(() => {
    if (availability !== 'ready') {
      return;
    }
    applyColorStyleRef.current();
  }, [availability, colorMode, focusState]);

  // 标签对象更新（仅选中节点 / 标签密度变化时重建节点对象）。
  useEffect(() => {
    if (availability !== 'ready') {
      return;
    }
    applyLabelStyleRef.current();
  }, [availability, labelDensity, model, selectedNodeId]);

  useEffect(() => {
    const previous = zoomRef.current;
    zoomRef.current = zoom;
    if (availability !== 'ready') {
      return;
    }
    if (Math.abs(zoom - previous) < 0.001) {
      return;
    }
    applyZoomRef.current(zoom);
  }, [availability, zoom]);

  useEffect(() => {
    if (resetVersion === lastResetRef.current) {
      return;
    }
    lastResetRef.current = resetVersion;
    if (availability !== 'ready') {
      return;
    }
    resetCameraRef.current();
  }, [availability, resetVersion]);

  return (
    <div className="workspace-knowledge-graph-canvas-frame">
      <div
        ref={containerRef}
        aria-label={CANVAS_ARIA_LABEL}
        className="workspace-knowledge-graph-canvas"
      />
      <KnowledgeGraphCanvasOverlays
        nodes={model.nodes}
        selectedNodeId={selectedNodeId}
        focusAnnouncement={focusAnnouncement}
        focusCount={focusCount}
        capacityBlockedIds={capacityBlockedIds}
        unavailable={availability === 'unavailable'}
        onSelectNode={onSelectNode}
      />
    </div>
  );
}
