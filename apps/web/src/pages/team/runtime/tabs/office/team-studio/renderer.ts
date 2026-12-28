/**
 * team-studio · 渲染器
 *
 * 原生 WebGL 1 渲染管线（由 V2 演示版的 07-render.js 移植）：
 *   Scene(1× HDR + Depth) → Bright(1/2) → Blur H/V(1/2)
 *   → Downsample(1/4) → Blur H/V(1/4) → Composite(1× LDR) → FXAA(1×) → 屏幕
 *
 * 所有状态封装在 createStudioRenderer 的闭包里，同一页面可创建多个实例
 * （office tab 与全屏视图），互不共享全局状态。
 */

import type {
  GlMesh,
  MaterialSpec,
  Mat4,
  RenderTarget,
  StudioAgent,
  StudioCapabilities,
  StudioCameraPreset,
  StudioDepartmentId,
  StudioHandoffTrigger,
  StudioInteractionKind,
  StudioParams,
  StudioPerfStats,
  StudioPose,
  StudioSceneTextures,
  StudioSeatId,
  Vec2,
  Vec3,
} from './types.js';
import { M4, TAU, V3, lerp, normalMat3 } from './math.js';
import { StudioCamera } from './camera.js';
import {
  CORE_BOARD,
  DECK_RADIUS,
  STAGE_RADIUS,
  STAGE_TOP,
  STATUS_META,
  STUDIO_DEPARTMENTS,
  getSeatIndex,
  getSeatLayout,
  resolveInteractionAnchor,
} from './studio-data.js';
import {
  buildCardSlots,
  buildGeometryData,
  GeoBuilder,
  memberLaptopFrame,
  RING_SLICE_COUNT,
  WHITEBOARD_SLOT,
  type CardSlot,
  type GeometryData,
} from './geometry.js';
import { AgentMotionController, createAgentMotion, type AgentMotion } from './agent-motion.js';
import { computeAgentAnimation, STUDIO_POSES } from './agent-animation.js';
import { createCharacterRig, type UploadedFigure } from './character-rig.js';
import { CHARACTER_MATS, ZERO3, hexToLinear } from './materials.js';
import { DEFAULT_STUDIO_SCENE_THEME, type StudioSceneTheme } from './scene-theme.js';
import { STUDIO_QUALITY, getStudioPassStates } from './params.js';
import {
  FS_BACKGROUND,
  FS_BLUR,
  FS_BRIGHT,
  FS_COMPOSITE,
  FS_DOWN,
  FS_FLOOR,
  FS_FXAA,
  FS_GLOW,
  FS_HOLO,
  FS_PARTICLES,
  FS_RIBBON,
  FS_RUG,
  FS_SCENE,
  FS_SHADOW,
  FS_STAGE,
  VS_FULLSCREEN,
  VS_PARTICLES,
  VS_SCENE,
  VS_WORLD,
} from './shaders.js';
import {
  StudioShader,
  createTarget,
  destroyTarget,
  uploadCanvasTexture,
  uploadMeshData,
  uploadRawBuffer,
} from './gl.js';
import { buildTextureSources } from './textures.js';

export interface StudioRendererOptions {
  canvas: HTMLCanvasElement;
  gl: WebGLRenderingContext;
  params: StudioParams;
  forceSdr?: boolean;
  agents: StudioAgent[];
  textures: StudioSceneTextures;
  /** 场景主题（由应用主题派生，见 scene-theme.ts）；缺省为浅色日光工作室。 */
  theme?: StudioSceneTheme;
  onResize?: () => void;
  onPresetChange?: (preset: StudioCameraPreset) => void;
}

export interface FrameAgentView {
  id: string;
  anchor: Vec3;
  selected: boolean;
  hovered: boolean;
}

export interface StudioResolution {
  viewW: number;
  viewH: number;
  halfW: number;
  halfH: number;
  quarterW: number;
  quarterH: number;
  dpr: number;
  cssW: number;
  cssH: number;
  aspect: number;
}

export interface StudioRenderer {
  readonly camera: StudioCamera;
  setParams(params: StudioParams): void;
  setAgents(agents: StudioAgent[]): void;
  setTextures(textures: StudioSceneTextures): void;
  setSelected(id: string | null): void;
  setHovered(id: string | null): void;
  setComparing(on: boolean): void;
  getComparing(): boolean;
  /** 应用主题切换时更新场景环境配色（天空 / 地板 / 舞台 / 灯光 / 材质 / 地毯等）。 */
  setTheme(theme: StudioSceneTheme): void;
  /** 触发一次跨层级交互动画（数据包沿弧线从来源飞向目标 + 落点光环 + 双方成员转头注视）。 */
  triggerHandoff(trigger: StudioHandoffTrigger): void;
  resize(force?: boolean): void;
  renderFrame(dt: number, countStats?: boolean, cameraDt?: number | null): void;
  updatePerf(rawDt: number): void;
  getFrameAgents(): FrameAgentView[];
  getAgentPose(id: string): { x: number; z: number; yaw: number; seatY: number } | null;
  getCaps(): StudioCapabilities;
  getResolution(): StudioResolution;
  getPerfStats(): StudioPerfStats;
  destroy(): void;
}

type TargetKey = 'scene' | 'bloom0A' | 'bloom0B' | 'bloom1A' | 'bloom1B' | 'ldr';
type TargetSet = Record<TargetKey, RenderTarget>;

interface RendererState {
  params: StudioParams;
  theme: StudioSceneTheme;
  selectedId: string | null;
  hoveredId: string | null;
  comparing: boolean;
  time: number;
  forceSdr: boolean;
  cssW: number;
  cssH: number;
  dpr: number;
  viewW: number;
  viewH: number;
  halfW: number;
  halfH: number;
  quarterW: number;
  quarterH: number;
  aspect: number;
  frameStats: { draws: number; tris: number; lines: number; points: number };
  perf: { fps: number; ms: number };
}

interface FrameAgent {
  agent: StudioAgent;
  motion: AgentMotion;
  pose: StudioPose;
  targetSeat: StudioSeatId;
  bodyModel: Mat4;
  headModel: Mat4;
  laptopModel: Mat4;
  /** 各姿态下双臂绕肩的模型矩阵（含 bodyModel），用于姿态切换时旧手臂继续摆动。 */
  armModels: Record<StudioPose, { left: Mat4; right: Mat4 }>;
  /** 各姿态下双腿绕髋的模型矩阵（含 bodyModel），行走时驱动迈步。 */
  legModels: Record<StudioPose, { left: Mat4; right: Mat4 }>;
  selected: boolean;
  hovered: boolean;
  anchor: Vec3;
  statusLin: Vec3;
}

interface FrameCard {
  slot: CardSlot;
  pos: Vec3;
  model: Float32Array;
}

/** 进行中的跨层级交互动画（handoff 派发 / 回传）。 */
interface ActiveInteraction {
  id: number;
  from: [number, number];
  to: [number, number];
  fromDept: StudioDepartmentId | null;
  toDept: StudioDepartmentId | null;
  fromY: number;
  toY: number;
  color: Vec3;
  kind: StudioInteractionKind;
  age: number;
  duration: number;
}

/** 每帧计算好的交互动画绘制数据。 */
interface FrameInteraction {
  id: number;
  color: Vec3;
  headPos: Vec3;
  headScale: number;
  tail: Array<{ pos: Vec3; scale: number }>;
  ripple: { pos: Vec3; radius: number; alpha: number } | null;
  depart: { pos: Vec3; radius: number; alpha: number } | null;
  alpha: number;
}

interface RendererCaps {
  halfFloat: boolean;
  halfFloatLinear: boolean;
  colorBufferHalfFloat: boolean;
  hdrReason: string;
  renderer: string;
}

const IDENTITY = M4.identity();

function deleteMesh(gl: WebGLRenderingContext, mesh: GlMesh): void {
  gl.deleteBuffer(mesh.pos);
  if (mesh.nor) gl.deleteBuffer(mesh.nor);
  if (mesh.uv) gl.deleteBuffer(mesh.uv);
  if (mesh.idx) gl.deleteBuffer(mesh.idx);
}

export function createStudioRenderer(options: StudioRendererOptions): StudioRenderer {
  const { canvas, gl } = options;

  const state: RendererState = {
    params: options.params,
    theme: options.theme ?? DEFAULT_STUDIO_SCENE_THEME,
    selectedId: null,
    hoveredId: null,
    comparing: false,
    time: 0,
    forceSdr: Boolean(options.forceSdr),
    cssW: 1,
    cssH: 1,
    dpr: 1,
    viewW: 1,
    viewH: 1,
    halfW: 1,
    halfH: 1,
    quarterW: 1,
    quarterH: 1,
    aspect: 1.6,
    frameStats: { draws: 0, tris: 0, lines: 0, points: 0 },
    perf: { fps: 0, ms: 0 },
  };

  let runtimeAgents: StudioAgent[] = options.agents.slice();
  let initialTextures: StudioSceneTextures = options.textures;
  /** 最近一次已上传到当前 GL 上下文的 Canvas 贴图源（内容未变时跳过删除与重传）。 */
  let uploadedTextureSources: HTMLCanvasElement[] | null = null;
  let geo: GeometryData | null = null;
  let cardSlots: CardSlot[] = [];
  const motionController = new AgentMotionController(STAGE_RADIUS);
  const rig = createCharacterRig(gl);
  /** 每名成员数据流颜色（线性 RGB），状态切换时平滑插值而不是硬切。 */
  const statusColors = new Map<string, Vec3>();
  /** 首次 setAgents 与初始网格同步时不做姿态淡化（避免首帧从默认姿态闪到真实姿态）。 */
  let hasSyncedAgents = false;

  const R = {
    ready: false,
    caps: {
      halfFloat: false,
      halfFloatLinear: false,
      colorBufferHalfFloat: false,
      hdrReason: '',
      renderer: '',
    } as RendererCaps,
    hdr: false,
    hdrType: null as number | null,
    colorType: gl.UNSIGNED_BYTE as number,
    prog: {} as Record<string, StudioShader>,
    staticMeshes: {} as Record<string, GlMesh>,
    shadowMesh: null as GlMesh | null,
    crownMesh: null as GlMesh | null,
    laptopShellMesh: null as GlMesh | null,
    laptopScreenMesh: null as GlMesh | null,
    cardQuad: null as GlMesh | null,
    floorMesh: null as GlMesh | null,
    stageMesh: null as GlMesh | null,
    unitDisc: null as GlMesh | null,
    unitSphere: null as GlMesh | null,
    unitRing: null as GlMesh | null,
    ribbons: [] as GlMesh[],
    ringSlices: [] as GlMesh[],
    textures: { cards: [] as WebGLTexture[] },
    targets: null as TargetSet | null,
    quadBuf: null as WebGLBuffer | null,
    particles: null as { pos: WebGLBuffer; data: WebGLBuffer; count: number } | null,
  };

  const camera = new StudioCamera(options.onPresetChange);

  const frame = {
    agents: [] as FrameAgent[],
    cards: [] as FrameCard[],
    core: {
      orbModel: IDENTITY,
      orbitModels: [] as Mat4[],
      sliceOwners: [] as Array<StudioDepartmentId | null>,
    },
    interactions: [] as FrameInteraction[],
    stats: { draws: 0, tris: 0, lines: 0, points: 0 },
  };
  /** 复用给控制器的帧成员视图数组，避免每帧为标签投影分配临时对象。 */
  const frameAgentViews: FrameAgentView[] = [];
  /** 进行中的跨层级交互动画（handoff 驱动，最多保留 14 条）。 */
  let activeInteractions: ActiveInteraction[] = [];
  let nextInteractionId = 1;

  /* ── GL resource creation ──────────────────────────────────────────── */

  function probeHDR(): void {
    R.hdr = false;
    R.hdrType = null;
    R.colorType = gl.UNSIGNED_BYTE;
    const caps: RendererCaps = {
      halfFloat: false,
      halfFloatLinear: false,
      colorBufferHalfFloat: false,
      hdrReason: '',
      renderer: '',
    };
    try {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      caps.renderer = String(
        dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) || '',
      );
    } catch (_err) {
      caps.renderer = '';
    }

    const half = gl.getExtension('OES_texture_half_float') as OES_texture_half_float | null;
    caps.halfFloat = Boolean(half);
    if (state.forceSdr) {
      caps.hdrReason = 'forced SDR via ?hdr=0';
      R.caps = caps;
      return;
    }
    if (!half) {
      caps.hdrReason = 'OES_texture_half_float unavailable';
      R.caps = caps;
      return;
    }
    caps.halfFloatLinear = Boolean(gl.getExtension('OES_texture_half_float_linear'));
    caps.colorBufferHalfFloat = Boolean(gl.getExtension('EXT_color_buffer_half_float'));
    if (!caps.halfFloatLinear) {
      caps.hdrReason = 'OES_texture_half_float_linear unavailable';
      R.caps = caps;
      return;
    }
    const type = half.HALF_FLOAT_OES;
    const test = createTarget(gl, 8, 8, { type, filter: gl.LINEAR, depth: false });
    if (!test) {
      caps.hdrReason = 'RGBA16F framebuffer incomplete';
      R.caps = caps;
      return;
    }
    destroyTarget(gl, test);
    R.hdr = true;
    R.hdrType = type;
    R.colorType = type;
    caps.hdrReason = 'RGBA16F framebuffer complete';
    R.caps = caps;
  }

  function compilePrograms(): void {
    R.prog = {
      bg: new StudioShader(gl, 'background', VS_FULLSCREEN, FS_BACKGROUND),
      scene: new StudioShader(gl, 'scene', VS_SCENE, FS_SCENE),
      floor: new StudioShader(gl, 'floor', VS_SCENE, FS_FLOOR),
      stage: new StudioShader(gl, 'stage', VS_SCENE, FS_STAGE),
      rug: new StudioShader(gl, 'rug', VS_SCENE, FS_RUG),
      shadow: new StudioShader(gl, 'shadow', VS_WORLD, FS_SHADOW),
      holo: new StudioShader(gl, 'holo', VS_WORLD, FS_HOLO),
      ribbon: new StudioShader(gl, 'ribbon', VS_WORLD, FS_RIBBON),
      glow: new StudioShader(gl, 'glow', VS_WORLD, FS_GLOW),
      particles: new StudioShader(gl, 'particles', VS_PARTICLES, FS_PARTICLES),
      bright: new StudioShader(gl, 'bright', VS_FULLSCREEN, FS_BRIGHT),
      blur: new StudioShader(gl, 'blur', VS_FULLSCREEN, FS_BLUR),
      down: new StudioShader(gl, 'down', VS_FULLSCREEN, FS_DOWN),
      composite: new StudioShader(gl, 'composite', VS_FULLSCREEN, FS_COMPOSITE),
      fxaa: new StudioShader(gl, 'fxaa', VS_FULLSCREEN, FS_FXAA),
    };
  }

  function uploadGeometry(g: GeometryData): void {
    R.staticMeshes = {};
    for (const key of Object.keys(g.staticData)) {
      const data = g.staticData[key];
      if (data) R.staticMeshes[key] = uploadMeshData(gl, data);
    }
    R.shadowMesh = uploadMeshData(gl, g.shadowData);
    R.floorMesh = uploadMeshData(gl, g.floorDisc);
    R.stageMesh = uploadMeshData(gl, g.stageDisc);
    R.unitDisc = uploadMeshData(gl, g.unitDisc);
    R.unitSphere = uploadMeshData(gl, g.unitSphere);
    R.unitRing = uploadMeshData(gl, g.unitRing);
    R.ribbons = g.ribbons.map((d) => uploadMeshData(gl, d));
    R.ringSlices = g.ringSlices.map((d) => uploadMeshData(gl, d));
    R.crownMesh = uploadMeshData(gl, g.crownData);
    R.laptopShellMesh = uploadMeshData(gl, g.laptopShellData);
    R.laptopScreenMesh = uploadMeshData(gl, g.laptopScreenData);

    const qb = new GeoBuilder();
    qb.plane(1, 1);
    R.cardQuad = uploadMeshData(gl, qb.toData());

    R.quadBuf = uploadRawBuffer(gl, g.quad2D);
    R.particles = {
      pos: uploadRawBuffer(gl, g.particles.positions),
      data: uploadRawBuffer(gl, g.particles.data),
      count: g.particles.count,
    };
  }

  function uploadTextures(textures: StudioSceneTextures): void {
    const canvases = buildTextureSources(textures, state.theme);
    // buildTextureSources 在内容 / 主题未变时返回同一批缓存 Canvas：
    // 流式更新期间贴图对象引用会重建，但内容没变时无需删除并重新 texImage2D + mipmap。
    if (uploadedTextureSources === canvases && R.textures.cards.length === canvases.length) return;
    uploadedTextureSources = canvases;
    for (const tex of R.textures.cards) gl.deleteTexture(tex);
    R.textures = {
      cards: canvases.map((c) => uploadCanvasTexture(gl, c)),
    };
  }

  function destroyTargetSet(): void {
    if (!R.targets) return;
    for (const key of Object.keys(R.targets) as TargetKey[]) {
      destroyTarget(gl, R.targets[key]);
    }
    R.targets = null;
  }

  function createTargetSet(): void {
    destroyTargetSet();
    const w = state.viewW;
    const h = state.viewH;
    const halfW = state.halfW;
    const halfH = state.halfH;
    const qW = state.quarterW;
    const qH = state.quarterH;
    const created: RenderTarget[] = [];
    const make = (tw: number, th: number, opts: { depth: boolean; type: number }): RenderTarget => {
      const t = createTarget(gl, tw, th, opts);
      if (!t) throw new Error(`FBO incomplete (${tw}x${th})`);
      created.push(t);
      return t;
    };
    try {
      R.targets = {
        scene: make(w, h, { depth: true, type: R.colorType }),
        bloom0A: make(halfW, halfH, { depth: false, type: R.colorType }),
        bloom0B: make(halfW, halfH, { depth: false, type: R.colorType }),
        bloom1A: make(qW, qH, { depth: false, type: R.colorType }),
        bloom1B: make(qW, qH, { depth: false, type: R.colorType }),
        ldr: make(w, h, { depth: false, type: gl.UNSIGNED_BYTE }),
      };
    } catch (err) {
      for (const t of created) destroyTarget(gl, t);
      throw err;
    }
  }

  function rebuildTargets(): void {
    try {
      createTargetSet();
    } catch (err) {
      if (R.hdr) {
        console.warn('[TeamStudio] HDR target creation failed, falling back to RGBA8:', err);
        R.hdr = false;
        R.hdrType = null;
        R.colorType = gl.UNSIGNED_BYTE;
        R.caps.hdrReason = `runtime fallback: ${err instanceof Error ? err.message : String(err)}`;
        createTargetSet();
      } else {
        throw err;
      }
    }
  }

  function initRenderer(): void {
    probeHDR();
    cardSlots = buildCardSlots();
    compilePrograms();
    geo = buildGeometryData();
    uploadGeometry(geo);
    uploadTextures(initialTextures);
    R.ready = true;
    resize(true);
    const initialMotions = motionController.sync(runtimeAgents, true);
    for (const seat of initialMotions.startedWalkSeats) {
      const owner = runtimeAgents.find((a) => a.seat === seat);
      rig.ensureWalk(seat, owner?.styleIndex ?? 0);
    }
    frame.core.sliceOwners = assignRingSlices(runtimeAgents);
  }

  /** 按部门人数占比把数据环切片分配给部门（最大余数法，保证整圈占满）。 */
  function assignRingSlices(agents: StudioAgent[]): Array<StudioDepartmentId | null> {
    const counts = STUDIO_DEPARTMENTS.map(
      (dept) => agents.filter((agent) => agent.department === dept.id).length,
    );
    const total = counts.reduce((sum, count) => sum + count, 0);
    const owners: Array<StudioDepartmentId | null> = new Array(RING_SLICE_COUNT).fill(null);
    if (total <= 0) return owners;
    const exact = counts.map((count) => (count / total) * RING_SLICE_COUNT);
    const base = exact.map((value) => Math.floor(value));
    let remaining = RING_SLICE_COUNT - base.reduce((sum, value) => sum + value, 0);
    const order = exact
      .map((value, index) => ({ index, frac: value - Math.floor(value) }))
      .sort((a, b) => b.frac - a.frac || a.index - b.index);
    for (let k = 0; remaining > 0 && order.length > 0; k = (k + 1) % order.length) {
      const slot = order[k];
      if (!slot) break;
      base[slot.index] = (base[slot.index] ?? 0) + 1;
      remaining -= 1;
    }
    let cursor = 0;
    for (let d = 0; d < STUDIO_DEPARTMENTS.length; d++) {
      const count = base[d] ?? 0;
      for (let k = 0; k < count && cursor < RING_SLICE_COUNT; k++) {
        owners[cursor] = STUDIO_DEPARTMENTS[d]!.id;
        cursor += 1;
      }
    }
    return owners;
  }

  function destroyRenderer(): void {
    R.ready = false;
    destroyTargetSet();
    for (const shader of Object.values(R.prog)) shader.dispose();
    R.prog = {};
    for (const mesh of Object.values(R.staticMeshes)) deleteMesh(gl, mesh);
    R.staticMeshes = {};
    rig.destroy();
    motionController.clear();
    statusColors.clear();
    hasSyncedAgents = false;
    if (R.crownMesh) deleteMesh(gl, R.crownMesh);
    R.crownMesh = null;
    for (const mesh of [
      R.shadowMesh,
      R.floorMesh,
      R.stageMesh,
      R.unitDisc,
      R.unitSphere,
      R.unitRing,
      R.cardQuad,
      R.laptopShellMesh,
      R.laptopScreenMesh,
    ]) {
      if (mesh) deleteMesh(gl, mesh);
    }
    R.shadowMesh = null;
    R.floorMesh = null;
    R.stageMesh = null;
    R.unitDisc = null;
    R.unitSphere = null;
    R.unitRing = null;
    R.cardQuad = null;
    R.laptopShellMesh = null;
    R.laptopScreenMesh = null;
    activeInteractions = [];
    frame.interactions = [];
    for (const mesh of R.ribbons) deleteMesh(gl, mesh);
    R.ribbons = [];
    for (const mesh of R.ringSlices) deleteMesh(gl, mesh);
    R.ringSlices = [];
    if (R.quadBuf) gl.deleteBuffer(R.quadBuf);
    R.quadBuf = null;
    if (R.particles) {
      gl.deleteBuffer(R.particles.pos);
      gl.deleteBuffer(R.particles.data);
    }
    R.particles = null;
    for (const tex of R.textures.cards) gl.deleteTexture(tex);
    R.textures = { cards: [] };
    uploadedTextureSources = null;
  }

  function resize(force = false): void {
    const cssW = Math.max(1, canvas.clientWidth || canvas.parentElement?.clientWidth || 1);
    const cssH = Math.max(1, canvas.clientHeight || canvas.parentElement?.clientHeight || 1);
    const q = STUDIO_QUALITY[state.params.quality] ?? STUDIO_QUALITY.balanced;
    let dpr = Math.min(typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1, q.dpr);
    const maxDim = 2880;
    const maxCss = Math.max(cssW, cssH);
    if (maxCss * dpr > maxDim) dpr = Math.max(0.5, maxDim / maxCss);
    const w = Math.max(2, Math.round(cssW * dpr));
    const h = Math.max(2, Math.round(cssH * dpr));

    state.cssW = cssW;
    state.cssH = cssH;
    state.dpr = dpr;
    if (!force && canvas.width === w && canvas.height === h) return;

    canvas.width = w;
    canvas.height = h;
    state.viewW = w;
    state.viewH = h;
    state.aspect = w / h;
    state.halfW = Math.max(1, w >> 1);
    state.halfH = Math.max(1, h >> 1);
    state.quarterW = Math.max(1, w >> 2);
    state.quarterH = Math.max(1, h >> 2);
    camera.aspect = state.aspect;

    if (R.ready) rebuildTargets();
    options.onResize?.();
  }

  /* ── frame state ───────────────────────────────────────────────────── */

  /** 把进行中的交互换算成每帧绘制数据：光球 + 拖尾 + 起点/落点扩散光环。 */
  function buildFrameInteractions(list: ActiveInteraction[]): FrameInteraction[] {
    const out: FrameInteraction[] = [];
    for (const item of list) {
      const k = Math.min(1, Math.max(0, item.age / item.duration));
      const travelRaw = Math.min(1, Math.max(0, (k - 0.08) / 0.66));
      const u = travelRaw * travelRaw * (3 - 2 * travelRaw);
      const dist = Math.hypot(item.to[0] - item.from[0], item.to[1] - item.from[1]);
      const peak = Math.max(item.fromY, item.toY) + 0.9 + dist * 0.11;
      const midX = (item.from[0] + item.to[0]) / 2;
      const midZ = (item.from[1] + item.to[1]) / 2;
      const pointAt = (tt: number): Vec3 => {
        const inv = 1 - tt;
        return [
          inv * inv * item.from[0] + 2 * inv * tt * midX + tt * tt * item.to[0],
          inv * inv * item.fromY + 2 * inv * tt * peak + tt * tt * item.toY,
          inv * inv * item.from[1] + 2 * inv * tt * midZ + tt * tt * item.to[1],
        ];
      };
      const headPos = pointAt(u);
      const tail: Array<{ pos: Vec3; scale: number }> = [];
      if (u > 0.01) {
        for (let i = 1; i <= 6; i++) {
          const tt = Math.max(0, u - i * 0.055);
          tail.push({ pos: pointAt(tt), scale: 0.085 * (1 - i / 7.5) });
        }
      }
      const rippleT = Math.min(1, Math.max(0, (k - 0.68) / 0.32));
      const ripple =
        k >= 0.68
          ? {
              pos: [item.to[0], item.toY, item.to[1]] as Vec3,
              radius: 0.3 + rippleT * 1.15,
              alpha: (1 - rippleT) * 0.75,
            }
          : null;
      const departT = Math.min(1, k / 0.34);
      const depart =
        k <= 0.34
          ? {
              pos: [item.from[0], item.fromY, item.from[1]] as Vec3,
              radius: 0.22 + departT * 0.72,
              alpha: (1 - departT) * 0.55,
            }
          : null;
      const alpha = k < 0.12 ? k / 0.12 : k > 0.86 ? Math.max(0, (1 - k) / 0.14) : 1;
      out.push({
        id: item.id,
        color: item.color,
        headPos,
        headScale: 0.15 * (0.7 + 0.3 * alpha),
        tail,
        ripple,
        depart,
        alpha,
      });
    }
    return out;
  }

  function triggerHandoff(trigger: StudioHandoffTrigger): void {
    const from = resolveInteractionAnchor(trigger.fromLayer);
    const to = resolveInteractionAnchor(trigger.toLayer);
    activeInteractions.push({
      id: nextInteractionId++,
      from: from.pos,
      to: to.pos,
      fromDept: from.department,
      toDept: to.department,
      fromY: from.surfaceY,
      toY: to.surfaceY,
      color: hexToLinear(trigger.tone ?? to.accent),
      kind: trigger.kind,
      age: 0,
      duration: trigger.kind === 'return' ? 1.25 : 1.55,
    });
    if (activeInteractions.length > 14) {
      activeInteractions.splice(0, activeInteractions.length - 14);
    }
  }

  function prepareFrame(dt: number, cameraDt: number | null): void {
    state.time += dt;
    const t = state.time;

    camera.update(cameraDt == null ? dt : cameraDt, state.params.autoOrbit);

    // 推进姿态 / 到达交叉淡化（结束时由 rig 释放旧网格）。
    rig.advance(dt);

    // 推进跨区域行走：沿路径平滑移动到目标座位，到达后触发 walk → 坐姿交叉淡化。
    const arrivedSeats = motionController.advance(dt);
    for (const seat of arrivedSeats) rig.markArrival(seat);

    // 推进跨层级交互动画（handoff 数据包飞行 / 光环扩散）。
    if (activeInteractions.length > 0) {
      activeInteractions = activeInteractions.filter((item) => {
        item.age += dt;
        return item.age < item.duration;
      });
    }
    frame.interactions = buildFrameInteractions(activeInteractions);

    frame.agents = runtimeAgents.map((agent) => {
      let motion = motionController.motions.get(agent.id);
      if (!motion) {
        motion = createAgentMotion(agent, agent.seat);
        motionController.motions.set(agent.id, motion);
      }
      const L = getSeatLayout(motion.targetSeat);
      const pose: StudioPose = motion.walking ? 'walk' : agent.pose;
      const ph = agent.phase;
      const sp = agent.speed;
      const anim = computeAgentAnimation(pose, t, sp, ph, L.headTurn);
      const bob = anim.bob;
      const leanX = anim.leanX;
      const leanZ = anim.leanZ;
      let headYaw = anim.headYaw;
      const headNod = anim.headNod;
      const headTilt = anim.headTilt;

      // 跨层级交互期间：来源 / 目标部门的成员转头注视对方部门（交互结束后自然回正）。
      if (pose !== 'walk' && activeInteractions.length > 0) {
        let look = 0;
        for (const item of activeInteractions) {
          const k = item.age / item.duration;
          if (k <= 0.04 || k >= 0.96) continue;
          const weight = Math.sin(Math.PI * Math.min(1, Math.max(0, k))) * 0.72;
          if (item.fromDept && agent.department === item.fromDept) {
            const target = Math.atan2(item.to[0] - motion.x, item.to[1] - motion.z);
            look +=
              Math.atan2(Math.sin(target - motion.yaw), Math.cos(target - motion.yaw)) * weight;
          } else if (item.toDept && agent.department === item.toDept) {
            const target = Math.atan2(item.from[0] - motion.x, item.from[1] - motion.z);
            look +=
              Math.atan2(Math.sin(target - motion.yaw), Math.cos(target - motion.yaw)) * weight;
          }
        }
        if (look !== 0) {
          headYaw = Math.max(-1.2, Math.min(1.2, headYaw + look));
        }
      }

      const selected = agent.id === state.selectedId;
      const hovered = agent.id === state.hoveredId;
      const breathScale = pose === 'rest' ? 1 + anim.breath * 0.06 : 1;
      const breathWidth = pose === 'rest' ? 1 + anim.breath * 0.04 : 1;
      const bodyModel = M4.chain(
        M4.translation(motion.x, L.seatY + bob + (selected ? 0.006 : 0), motion.z),
        M4.rotationY(motion.yaw + leanZ * 0.4),
        M4.rotationX(leanX),
        M4.rotationZ(leanZ),
        M4.scaling(breathWidth, breathScale, breathWidth),
      );
      const headModel = M4.mul(
        bodyModel,
        M4.chain(
          M4.translation(0, 0.5, 0),
          M4.rotationY(headYaw),
          M4.rotationX(headNod),
          M4.rotationZ(headTilt),
        ),
      );
      const armModels = {} as Record<StudioPose, { left: Mat4; right: Mat4 }>;
      const legModels = {} as Record<StudioPose, { left: Mat4; right: Mat4 }>;
      for (const p of STUDIO_POSES) {
        const arm = computeAgentAnimation(p, t, sp, ph, L.headTurn);
        armModels[p] = {
          left: M4.mul(
            bodyModel,
            M4.chain(
              M4.translation(-0.205, 0.43, 0),
              M4.rotationX(arm.armLeftX),
              M4.rotationZ(arm.armLeftZ),
            ),
          ),
          right: M4.mul(
            bodyModel,
            M4.chain(
              M4.translation(0.205, 0.43, 0),
              M4.rotationX(arm.armRightX),
              M4.rotationZ(arm.armRightZ),
            ),
          ),
        };
        legModels[p] = {
          left: M4.mul(
            bodyModel,
            M4.chain(M4.translation(-0.105, 0.04, 0), M4.rotationX(arm.legLeftX)),
          ),
          right: M4.mul(
            bodyModel,
            M4.chain(M4.translation(0.105, 0.04, 0), M4.rotationX(arm.legRightX)),
          ),
        };
      }
      const targetStatusLin = hexToLinear(STATUS_META[agent.status].color);
      let statusLin = statusColors.get(agent.id);
      if (!statusLin) {
        statusLin = targetStatusLin;
        statusColors.set(agent.id, statusLin);
      } else if (dt > 0) {
        const k = 1 - Math.exp(-dt * 9);
        statusLin = [
          lerp(statusLin[0], targetStatusLin[0], k),
          lerp(statusLin[1], targetStatusLin[1], k),
          lerp(statusLin[2], targetStatusLin[2], k),
        ];
        statusColors.set(agent.id, statusLin);
      }
      return {
        agent,
        motion,
        pose,
        targetSeat: motion.targetSeat,
        bodyModel,
        headModel,
        laptopModel: memberLaptopFrame(motion.targetSeat),
        armModels,
        legModels,
        selected,
        hovered,
        anchor: [motion.x, L.seatY + 1.3 + bob, motion.z],
        statusLin,
      };
    });

    const coreY = 0.64 + Math.sin(t * 1.3) * 0.05;
    const orbPulse = 1 + Math.sin(t * 2.2) * 0.045;
    frame.core.orbModel = M4.chain(
      M4.translation(0, coreY, 0),
      M4.scaling(0.27 * orbPulse, 0.27 * orbPulse, 0.27 * orbPulse),
    );
    frame.core.orbitModels = [0, 1, 2].map((i) => {
      const a = t * 0.55 + (i * TAU) / 3 + 0.4;
      const r = [0.11, 0.085, 0.075][i] ?? 0.08;
      return M4.chain(
        M4.translation(
          Math.cos(a) * 0.86,
          0.64 + Math.sin(t * 1.6 + i * 1.4) * 0.07,
          Math.sin(a) * 0.86,
        ),
        M4.scaling(r, r, r),
      );
    });

    frame.cards = cardSlots.map((slot, i) => {
      const bob = Math.sin(t * 1.05 + i * 1.3) * 0.045;
      const pos: Vec3 = [slot.pos[0], slot.pos[1] + bob, slot.pos[2]];
      const roll = Math.sin(t * 0.5 + i * 0.9) * 0.035;
      return { slot, pos, model: camera.billboardModel(pos, slot.w, slot.h, roll) };
    });
  }

  /* ── draw primitives ───────────────────────────────────────────────── */

  function bindAttrib(index: number, buffer: WebGLBuffer, size: number): void {
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(index);
    gl.vertexAttribPointer(index, size, gl.FLOAT, false, 0, 0);
  }

  function drawQuadBuffer(): void {
    gl.bindBuffer(gl.ARRAY_BUFFER, R.quadBuf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.disableVertexAttribArray(1);
    gl.disableVertexAttribArray(2);
    gl.disableVertexAttribArray(3);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    frame.stats.draws += 1;
    frame.stats.tris += 2;
  }

  function drawMesh(mesh: GlMesh): void {
    bindAttrib(0, mesh.pos, 3);
    if (mesh.nor) bindAttrib(1, mesh.nor, 3);
    else gl.disableVertexAttribArray(1);
    if (mesh.uv) bindAttrib(2, mesh.uv, 2);
    else gl.disableVertexAttribArray(2);
    gl.disableVertexAttribArray(3);
    if (mesh.idx) {
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.idx);
      gl.drawElements(gl.TRIANGLES, mesh.count, gl.UNSIGNED_SHORT, 0);
      frame.stats.tris += mesh.triangles;
    } else {
      gl.drawArrays(gl.TRIANGLES, 0, mesh.count);
      frame.stats.tris += Math.floor(mesh.count / 3);
    }
    frame.stats.draws += 1;
  }

  function drawParticleMesh(count: number): void {
    if (!R.particles) return;
    bindAttrib(0, R.particles.pos, 3);
    gl.disableVertexAttribArray(1);
    gl.disableVertexAttribArray(2);
    bindAttrib(3, R.particles.data, 3);
    gl.drawArrays(gl.POINTS, 0, count);
    frame.stats.draws += 1;
    frame.stats.points += count;
  }

  function drawFullscreenPass(
    shader: StudioShader,
    target: RenderTarget | null,
    setup: (shader: StudioShader) => void,
  ): void {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
    gl.viewport(0, 0, target ? target.w : state.viewW, target ? target.h : state.viewH);
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    shader.use();
    setup(shader);
    drawQuadBuffer();
  }

  /* ── material / scene draw helpers ─────────────────────────────────── */

  function applySceneLighting(sh: StudioShader): void {
    const lights = state.theme.lights;
    sh.m4('uView', camera.view)
      .m4('uProj', camera.proj)
      .v3('uCameraPos', camera.eye)
      .v3('uKeyDir', lights.keyDir)
      .v3('uKeyColor', lights.keyColor)
      .v3('uL0Pos', lights.l0Pos)
      .v3('uL0Color', lights.l0Color)
      .v3('uL1Pos', lights.l1Pos)
      .v3('uL1Color', lights.l1Color)
      .v3('uL2Pos', lights.l2Pos)
      .v3('uL2Color', lights.l2Color)
      .v3('uSkyColor', lights.sky)
      .v3('uGroundColor', lights.ground)
      .v3('uFogColor', lights.fogColor)
      .f('uFogNear', lights.fogNear)
      .f('uFogFar', lights.fogFar);
  }

  /** 进入标准材质绘制批次：切到 scene 程序并一次性写入整帧共享的相机 / 灯光 uniform。 */
  function beginStandardPass(): void {
    const sh = R.prog.scene!.use();
    applySceneLighting(sh);
  }

  function drawStandard(mesh: GlMesh, model: Mat4, mat: MaterialSpec, opacity = 1): void {
    const sh = R.prog.scene!;
    sh.m4('uModel', model)
      .m3('uNormalMat', normalMat3(model))
      .v3('uBaseColor', mat.base)
      .f('uMetallic', mat.metallic ?? 0)
      .f('uRoughness', mat.roughness ?? 0.72)
      .v3('uEmissive', mat.emissive ?? ZERO3)
      .f('uEmissiveStrength', mat.emissiveStrength ?? 0)
      .v3('uRimTint', mat.rimTint ?? state.theme.rimTint)
      .f('uRimStrength', mat.rim ?? 0.1)
      .f('uDetail', mat.detail ?? 0.06)
      .f('uOpacity', opacity);
    drawMesh(mesh);
  }

  function drawHolo(
    mesh: GlMesh,
    model: Mat4,
    texture: WebGLTexture,
    opts: { tint?: Vec3; intensity?: number; opacity?: number },
  ): void {
    const sh = R.prog.holo!.use();
    sh.m4('uModel', model).m4('uView', camera.view).m4('uProj', camera.proj);
    sh.tex('uTex', 0, texture)
      .v3('uTint', opts.tint ?? [1, 1, 1])
      .f('uIntensity', opts.intensity ?? 0.86)
      .f('uOpacity', opts.opacity ?? 0.96);
    drawMesh(mesh);
  }

  function drawRibbon(
    mesh: GlMesh,
    color: Vec3,
    opts: { speed: number; selected?: number; opacity?: number },
  ): void {
    const sh = R.prog.ribbon!.use();
    sh.m4('uModel', IDENTITY).m4('uView', camera.view).m4('uProj', camera.proj);
    sh.f('uTime', state.time)
      .v3('uColor', color)
      .f('uSpeed', opts.speed)
      .f('uSelected', opts.selected ?? 0)
      .f('uOpacity', opts.opacity ?? 0.82);
    drawMesh(mesh);
  }

  function drawGlow(
    mesh: GlMesh,
    model: Mat4,
    color: Vec3,
    intensity: number,
    alpha: number,
  ): void {
    const sh = R.prog.glow!.use();
    sh.m4('uModel', model).m4('uView', camera.view).m4('uProj', camera.proj);
    sh.v3('uColor', color).f('uIntensity', intensity).f('uAlpha', alpha);
    drawMesh(mesh);
  }

  /* ── scene pass ────────────────────────────────────────────────────── */

  function drawScenePass(t: number): void {
    const targets = R.targets;
    if (!targets) return;
    const theme = state.theme;
    gl.bindFramebuffer(gl.FRAMEBUFFER, targets.scene.fbo);
    gl.viewport(0, 0, state.viewW, state.viewH);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.depthMask(true);
    gl.clearColor(theme.clearColor[0], theme.clearColor[1], theme.clearColor[2], 1);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // 1 · sky
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    const bg = R.prog.bg!.use();
    bg.f('uTime', t)
      .f('uAspect', state.aspect)
      .v3('uSkyTop', theme.sky.top)
      .v3('uSkyMid', theme.sky.mid)
      .v3('uSkyBottom', theme.sky.bottom)
      .v3('uSunColor', theme.sky.sun)
      .v3('uCloudColor', theme.sky.cloud)
      .v3('uHorizonColor', theme.sky.horizon)
      .f('uSunStrength', theme.sky.sunStrength)
      .f('uCloudAlpha', theme.sky.cloudAlpha)
      .f('uBottomMix', theme.sky.bottomMix)
      .f('uGain', theme.sky.gain);
    drawQuadBuffer();

    // 2 · floor, rugs, stage
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.disable(gl.CULL_FACE);

    let sh = R.prog.floor!.use();
    sh.m4('uModel', IDENTITY)
      .m4('uView', camera.view)
      .m4('uProj', camera.proj)
      .v3('uCameraPos', camera.eye)
      .f('uTime', t)
      .v3('uFloorA', theme.floor.a)
      .v3('uFloorB', theme.floor.b)
      .v3('uFloorC', theme.floor.c);
    if (R.floorMesh) drawMesh(R.floorMesh);

    for (const rug of theme.rugs) {
      const r = rug.radius;
      const model = M4.chain(
        M4.translation(rug.center[0], 0.022, rug.center[1]),
        M4.scaling(r, 1, r),
      );
      sh = R.prog.rug!.use();
      sh.m4('uModel', model)
        .m4('uView', camera.view)
        .m4('uProj', camera.proj)
        .v2('uCenter', rug.center as Vec2)
        .f('uRadius', r)
        .v3('uColorA', hexToLinear(rug.a))
        .v3('uColorB', hexToLinear(rug.b))
        .v3('uColorC', hexToLinear(rug.c));
      if (R.unitDisc) drawMesh(R.unitDisc);
    }

    sh = R.prog.stage!.use();
    sh.m4('uModel', IDENTITY)
      .m4('uView', camera.view)
      .m4('uProj', camera.proj)
      .v3('uStageBase', theme.stage.base)
      .v3('uStageChipA', theme.stage.chipA)
      .v3('uStageChipB', theme.stage.chipB)
      .v3('uStageChipC', theme.stage.chipC)
      .v3('uStageChipD', theme.stage.chipD)
      .v3('uStageChipAlt', theme.stage.chipAlt)
      .v3('uStageCore', theme.stage.coreGlow)
      .v3('uStageRingA', theme.stage.ringA)
      .v3('uStageRingB', theme.stage.ringB)
      .v3('uStageRingC', theme.stage.ringC);
    if (R.stageMesh) drawMesh(R.stageMesh);

    // 3 · soft blob shadows over floor / rugs / stage
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    sh = R.prog.shadow!.use();
    sh.m4('uModel', IDENTITY)
      .m4('uView', camera.view)
      .m4('uProj', camera.proj)
      .v3('uColor', theme.shadow.color)
      .f('uOpacity', theme.shadow.opacity);
    if (R.shadowMesh) drawMesh(R.shadowMesh);
    gl.disable(gl.BLEND);
    gl.depthMask(true);

    // 4 · opaque static environment
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    beginStandardPass();
    for (const key of Object.keys(R.staticMeshes)) {
      const mesh = R.staticMeshes[key];
      const mat = theme.materials[key];
      if (mesh && mat) drawStandard(mesh, IDENTITY, mat);
    }

    // 5 · characters (only active agents；姿态切换 / 行走到达期间做交叉淡化)
    for (const a of frame.agents) {
      const seat = a.agent.seat;
      const mats = CHARACTER_MATS[a.agent.styleIndex % CHARACTER_MATS.length];
      const drawState = rig.getDrawState(seat, a.pose);
      if (!drawState || !mats) continue;
      const accentLin = hexToLinear(a.agent.accentHex || '#63bdf5');
      // 上衣按所属部门主色着色（层级归属一眼可辨），胸口徽章保留成员自身强调色。
      const deptLin = hexToLinear(a.agent.departmentAccentHex || a.agent.accentHex || '#63bdf5');
      const drawFigure = (
        figure: UploadedFigure,
        alpha: number,
        withCrown: boolean,
        figurePose: StudioPose,
      ): void => {
        const armModel = a.armModels[figurePose];
        const legModel = a.legModels[figurePose];
        for (const key of Object.keys(figure.body)) {
          const mesh = figure.body[key];
          const mat = mats.body[key];
          if (!mesh || !mat) continue;
          const isLeftArm = key === 'sleeveL' || key === 'handL';
          const isRightArm = key === 'sleeveR' || key === 'handR';
          const isLeftLeg = key === 'legL' || key === 'shoeL';
          const isRightLeg = key === 'legR' || key === 'shoeR';
          const model = isLeftArm
            ? armModel.left
            : isRightArm
              ? armModel.right
              : isLeftLeg
                ? legModel.left
                : isRightLeg
                  ? legModel.right
                  : a.bodyModel;
          if (key === 'shirt' || key === 'sleeveL' || key === 'sleeveR') {
            drawStandard(
              mesh,
              model,
              { ...mat, base: deptLin, emissive: deptLin, emissiveStrength: 0.04 },
              alpha,
            );
          } else if (key === 'accent') {
            drawStandard(
              mesh,
              model,
              { ...mat, base: accentLin, emissive: accentLin, emissiveStrength: 0.16 },
              alpha,
            );
          } else {
            drawStandard(mesh, model, mat, alpha);
          }
        }
        for (const key of Object.keys(figure.head)) {
          const mesh = figure.head[key];
          const mat = mats.head[key];
          if (mesh && mat) drawStandard(mesh, a.headModel, mat, alpha);
        }
        if (withCrown && a.agent.crown && R.crownMesh && theme.materials.gold) {
          drawStandard(R.crownMesh, a.headModel, theme.materials.gold, alpha);
        }
        // 工作态：桌面笔电随姿态出现 / 淡出（外壳用部门主色，屏幕自发光）。
        if (figurePose === 'work' && R.laptopShellMesh && R.laptopScreenMesh) {
          const shellMat = theme.laptopShellMats[a.agent.department];
          if (shellMat) drawStandard(R.laptopShellMesh, a.laptopModel, shellMat, alpha);
          if (theme.materials.screenGlow) {
            drawStandard(R.laptopScreenMesh, a.laptopModel, theme.materials.screenGlow, alpha);
          }
        }
      };

      const { current, previous, blend } = drawState;
      if (!previous) {
        drawFigure(current, 1, true, a.pose);
        continue;
      }
      const k = Math.min(1, Math.max(0, blend));
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      drawFigure(previous, 1 - k, false, drawState.previousPose ?? a.pose);
      gl.depthMask(k > 0.02);
      drawFigure(current, k, true, a.pose);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }

    // 6 · 部门占比数据环（切片按人数占比分配）+ 中央数据核（珍珠球 + 环绕数据珠）
    const ringBase = M4.rotationY(t * 0.045);
    for (let i = 0; i < R.ringSlices.length; i++) {
      const owner = frame.core.sliceOwners[i];
      const mesh = R.ringSlices[i];
      const mat = owner ? theme.ringMats[owner] : undefined;
      if (mesh && mat) drawStandard(mesh, ringBase, mat);
    }
    if (R.unitSphere) {
      drawStandard(R.unitSphere, frame.core.orbModel, theme.pearlMat);
      for (let i = 0; i < frame.core.orbitModels.length; i++) {
        const model = frame.core.orbitModels[i];
        const mat = theme.orbitMats[i];
        if (model && mat) drawStandard(R.unitSphere, model, mat);
      }
    }

    // 6b · 跨层级交互数据包：沿弧线飞行的发光球 + 拖尾光点
    if (R.unitSphere) {
      for (const fx of frame.interactions) {
        const mat: MaterialSpec = {
          base: fx.color,
          metallic: 0,
          roughness: 0.3,
          rim: 0.25,
          detail: 0,
          emissive: fx.color,
          emissiveStrength: 1.25,
        };
        drawStandard(
          R.unitSphere,
          M4.chain(
            M4.translation(fx.headPos[0], fx.headPos[1], fx.headPos[2]),
            M4.scaling(fx.headScale, fx.headScale, fx.headScale),
          ),
          mat,
        );
        for (const bead of fx.tail) {
          const s = Math.max(0.015, bead.scale);
          drawStandard(
            R.unitSphere,
            M4.chain(M4.translation(bead.pos[0], bead.pos[1], bead.pos[2]), M4.scaling(s, s, s)),
            mat,
          );
        }
      }
    }

    // 7 · transparent layer (alpha blended, depth tested, no depth write)
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);

    // 工作状态高亮：工作态成员脚下叠加柔和的蓝色脉冲光环，与讨论 / 休息一眼区分
    if (R.unitRing) {
      // 工作区外圈呼吸光环：强化工作区作为团队主战场的视觉存在感
      const zonePulse = 0.5 + 0.5 * Math.sin(t * 1.5);
      drawGlow(
        R.unitRing,
        M4.chain(M4.translation(0, 0.04, 7.5), M4.scaling(4.6, 1, 2.7)),
        theme.workingGlow,
        0.9,
        0.06 + zonePulse * 0.05,
      );
      for (const a of frame.agents) {
        if (a.agent.status !== 'working') continue;
        const pulse = 0.5 + 0.5 * Math.sin(t * 2.6 + a.agent.phase);
        const radius = 0.62 + pulse * 0.1;
        const model = M4.chain(
          M4.translation(a.motion.x, 0.055, a.motion.z),
          M4.scaling(radius, 1, radius),
        );
        drawGlow(R.unitRing, model, theme.workingGlow, 1.15, 0.22 + pulse * 0.2);
      }
    }

    // dashed data ribbons on the floor（跟随成员当前目标座位；工作区 / 休息区无部门飘带）
    for (const a of frame.agents) {
      const seatIndex = getSeatIndex(a.targetSeat);
      const ribbon = seatIndex >= 0 ? R.ribbons[seatIndex] : undefined;
      if (!ribbon) continue;
      drawRibbon(ribbon, a.statusLin, {
        speed: a.agent.status === 'discussing' ? 0.36 : 0.26,
        selected: a.selected ? 1 : a.hovered ? 0.45 : 0,
        opacity: a.agent.status === 'resting' ? 0.55 : 0.82,
      });
    }

    // 中央数据核基座上的柔光圆盘
    if (R.unitDisc) {
      const glowModel = M4.chain(M4.translation(0, 0.285, 0), M4.scaling(1.05, 1, 1.05));
      drawGlow(R.unitDisc, glowModel, theme.coreDiscGlow, 0.95, 0.2);
    }

    // 跨层级交互：起点扩散光环 + 落点接收光环
    if (R.unitRing) {
      for (const fx of frame.interactions) {
        if (fx.depart) {
          const model = M4.chain(
            M4.translation(fx.depart.pos[0], fx.depart.pos[1], fx.depart.pos[2]),
            M4.scaling(fx.depart.radius, 1, fx.depart.radius),
          );
          drawGlow(R.unitRing, model, fx.color, 1.1, fx.depart.alpha);
        }
        if (fx.ripple) {
          const model = M4.chain(
            M4.translation(fx.ripple.pos[0], fx.ripple.pos[1], fx.ripple.pos[2]),
            M4.scaling(fx.ripple.radius, 1, fx.ripple.radius),
          );
          drawGlow(R.unitRing, model, fx.color, 1.25, fx.ripple.alpha);
        }
      }
    }

    // whiteboard art + floating billboard cards
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    const wbTex = R.textures.cards[WHITEBOARD_SLOT.tex];
    if (R.cardQuad && wbTex) {
      const wbModel = M4.chain(
        M4.translation(WHITEBOARD_SLOT.pos[0], WHITEBOARD_SLOT.pos[1], WHITEBOARD_SLOT.pos[2]),
        M4.rotationY(0.02),
        M4.scaling(WHITEBOARD_SLOT.w, WHITEBOARD_SLOT.h, 1),
      );
      drawHolo(R.cardQuad, wbModel, wbTex, { intensity: 0.9, opacity: 1.0 });
    }

    // 中央全息看板：团队在线 / 工作·讨论·休息分布 / 部门人数占比（替代原装饰甜甜圈）
    const coreTex = R.textures.cards[7];
    if (R.cardQuad && coreTex) {
      const corePos: Vec3 = [CORE_BOARD.x, CORE_BOARD.y + Math.sin(t * 0.9) * 0.045, CORE_BOARD.z];
      const coreModel = camera.billboardModel(
        corePos,
        CORE_BOARD.w,
        CORE_BOARD.h,
        Math.sin(t * 0.4) * 0.012,
      );
      drawHolo(R.cardQuad, coreModel, coreTex, { intensity: 1.0, opacity: 1.0 });
    }

    if (R.cardQuad) {
      for (const c of frame.cards) {
        const tex = R.textures.cards[c.slot.tex];
        if (tex) drawHolo(R.cardQuad, c.model, tex, { intensity: 0.86, opacity: 0.96 });
      }
    }

    // 8 · drifting pastel motes
    gl.disable(gl.CULL_FACE);
    const q = STUDIO_QUALITY[state.params.quality] ?? STUDIO_QUALITY.balanced;
    const particles = R.prog.particles!.use();
    particles
      .m4('uView', camera.view)
      .m4('uProj', camera.proj)
      .f('uTime', t)
      .f('uPointScale', 40.0 * state.dpr)
      .f('uOpacity', theme.particles.opacity)
      .v3('uMoteA', theme.particles.a)
      .v3('uMoteB', theme.particles.b)
      .v3('uMoteC', theme.particles.c)
      .v3('uMoteD', theme.particles.d);
    if (R.particles) drawParticleMesh(Math.min(q.particles, R.particles.count));

    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.disable(gl.CULL_FACE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /* ── bloom + composite + FXAA ──────────────────────────────────────── */

  function runPostProcessing(t: number): void {
    const p = state.params;
    const q = STUDIO_QUALITY[p.quality] ?? STUDIO_QUALITY.balanced;
    const T = R.targets;
    if (!T) return;

    if (state.comparing) {
      drawFullscreenPass(R.prog.composite!, null, (s) => {
        s.tex('uScene', 0, T.scene.tex)
          .tex('uBloom0', 1, T.scene.tex)
          .tex('uBloom1', 2, T.scene.tex)
          .v2('uBloom1Texel', [0, 0])
          .f('uTime', t)
          .f('uExposure', p.exposure)
          .f('uBloomIntensity', 0)
          .f('uBloomOn', 0)
          .f('uBloomLevels', 0)
          .f('uToneMap', 0)
          .f('uCA', 0)
          .f('uVignette', 0)
          .f('uGrain', 0)
          .f('uAspect', state.aspect)
          .f('uRaw', 1);
      });
      return;
    }

    let bloomLevels = 0;
    if (p.bloom) {
      const halfW = state.halfW;
      const halfH = state.halfH;
      const qW = state.quarterW;
      const qH = state.quarterH;
      const knee = 0.16 + p.bloomThreshold * 0.12;

      drawFullscreenPass(R.prog.bright!, T.bloom0A, (s) => {
        s.tex('uTex', 0, T.scene.tex)
          .v2('uTexel', [1 / state.viewW, 1 / state.viewH])
          .f('uThreshold', p.bloomThreshold)
          .f('uKnee', knee);
      });
      drawFullscreenPass(R.prog.blur!, T.bloom0B, (s) => {
        s.tex('uTex', 0, T.bloom0A.tex)
          .v2('uTexel', [1 / halfW, 1 / halfH])
          .v2('uDir', [1, 0])
          .f('uRadius', p.bloomRadius);
      });
      drawFullscreenPass(R.prog.blur!, T.bloom0A, (s) => {
        s.tex('uTex', 0, T.bloom0B.tex)
          .v2('uTexel', [1 / halfW, 1 / halfH])
          .v2('uDir', [0, 1])
          .f('uRadius', p.bloomRadius);
      });
      bloomLevels = 1;

      if (q.bloomLevels >= 2) {
        drawFullscreenPass(R.prog.down!, T.bloom1A, (s) => {
          s.tex('uTex', 0, T.bloom0A.tex).v2('uTexel', [1 / halfW, 1 / halfH]);
        });
        drawFullscreenPass(R.prog.blur!, T.bloom1B, (s) => {
          s.tex('uTex', 0, T.bloom1A.tex)
            .v2('uTexel', [1 / qW, 1 / qH])
            .v2('uDir', [1, 0])
            .f('uRadius', p.bloomRadius * 1.2);
        });
        drawFullscreenPass(R.prog.blur!, T.bloom1A, (s) => {
          s.tex('uTex', 0, T.bloom1B.tex)
            .v2('uTexel', [1 / qW, 1 / qH])
            .v2('uDir', [0, 1])
            .f('uRadius', p.bloomRadius * 1.2);
        });
        bloomLevels = 2;
      }
    }

    const useFxaa = p.fxaa;
    const bloom0 = T.bloom0A;
    const bloom1 = bloomLevels >= 2 ? T.bloom1A : T.bloom0A;

    drawFullscreenPass(R.prog.composite!, useFxaa ? T.ldr : null, (s) => {
      s.tex('uScene', 0, T.scene.tex)
        .tex('uBloom0', 1, bloom0.tex)
        .tex('uBloom1', 2, bloom1.tex)
        .v2('uBloom1Texel', [1 / bloom1.w, 1 / bloom1.h])
        .f('uTime', t)
        .f('uExposure', p.exposure)
        .f('uBloomIntensity', p.bloomIntensity)
        .f('uBloomOn', p.bloom ? 1 : 0)
        .f('uBloomLevels', bloomLevels)
        .f('uToneMap', p.toneMap ? 1 : 0)
        .f('uCA', p.chromatic ? p.chromaticStrength : 0)
        .f('uVignette', p.vignette ? p.vignetteStrength : 0)
        .f('uGrain', p.grain ? p.grainStrength : 0)
        .f('uAspect', state.aspect)
        .f('uRaw', 0);
    });

    if (useFxaa) {
      drawFullscreenPass(R.prog.fxaa!, null, (s) => {
        s.tex('uTex', 0, T.ldr.tex)
          .v2('uTexel', [1 / state.viewW, 1 / state.viewH])
          .f('uBlend', p.fxaaBlend);
      });
    }
  }

  /* ── frame loop entry ──────────────────────────────────────────────── */

  function renderFrame(dt: number, countStats = true, cameraDt: number | null = null): void {
    if (!R.ready || !R.targets) return;
    prepareFrame(dt, cameraDt);
    frame.stats = { draws: 0, tris: 0, lines: 0, points: 0 };
    drawScenePass(state.time);
    runPostProcessing(state.time);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (countStats) {
      state.frameStats = {
        draws: frame.stats.draws,
        tris: frame.stats.tris,
        lines: frame.stats.lines,
        points: frame.stats.points,
      };
    }
  }

  /* ── perf ──────────────────────────────────────────────────────────── */

  const perfAcc = { timer: 0, frames: 0, elapsed: 0 };

  function updatePerf(rawDt: number): void {
    perfAcc.timer += rawDt;
    perfAcc.elapsed += rawDt;
    perfAcc.frames += 1;
    if (perfAcc.timer < 0.5) return;
    const fps = perfAcc.frames / Math.max(1e-4, perfAcc.elapsed);
    const ms = (perfAcc.elapsed / perfAcc.frames) * 1000;
    perfAcc.timer = 0;
    perfAcc.elapsed = 0;
    perfAcc.frames = 0;
    state.perf.fps = fps;
    state.perf.ms = ms;
  }

  /* ── public methods ────────────────────────────────────────────────── */

  function setAgents(agents: StudioAgent[]): void {
    runtimeAgents = agents.slice();
    const syncResult = motionController.sync(agents, false);
    for (const id of syncResult.removedIds) statusColors.delete(id);
    if (!R.ready) return;
    const styleBySeat = new Map<StudioSeatId, number>();
    for (const agent of agents) styleBySeat.set(agent.seat, agent.styleIndex);
    for (const seat of syncResult.startedWalkSeats) {
      rig.ensureWalk(seat, styleBySeat.get(seat) ?? 0);
    }
    const animatePose = hasSyncedAgents;
    for (const agent of agents) {
      const walking = motionController.motions.get(agent.id)?.walking ?? false;
      rig.setPose(agent.seat, agent.pose, agent.styleIndex, { animate: animatePose, walking });
    }
    // 成员离场 / 换座后回收不再使用的座位网格（最多 4 部门 × 16 席，避免常驻累积）。
    rig.retain(styleBySeat.keys());
    frame.core.sliceOwners = assignRingSlices(agents);
    hasSyncedAgents = true;
  }

  function setTextures(textures: StudioSceneTextures): void {
    initialTextures = textures;
    if (!R.ready) return;
    uploadTextures(textures);
  }

  function getCaps(): StudioCapabilities {
    return {
      ...R.caps,
      hdr: R.hdr,
      colorFormat: R.hdr ? 'RGBA16F' : 'RGBA8',
      webglVersion: String(gl.getParameter(gl.VERSION) ?? ''),
      maxTextureSize: Number(gl.getParameter(gl.MAX_TEXTURE_SIZE) ?? 0),
    };
  }

  function getResolution(): StudioResolution {
    return {
      viewW: state.viewW,
      viewH: state.viewH,
      halfW: state.halfW,
      halfH: state.halfH,
      quarterW: state.quarterW,
      quarterH: state.quarterH,
      dpr: state.dpr,
      cssW: state.cssW,
      cssH: state.cssH,
      aspect: state.aspect,
    };
  }

  function getPerfStats(): StudioPerfStats {
    const q = STUDIO_QUALITY[state.params.quality] ?? STUDIO_QUALITY.balanced;
    const passes = getStudioPassStates(state.params, state.comparing);
    return {
      fps: state.perf.fps,
      ms: state.perf.ms,
      width: state.viewW,
      height: state.viewH,
      format: R.hdr ? 'RGBA16F' : 'RGBA8',
      hdr: R.hdr,
      draws: state.frameStats.draws,
      triangles: state.frameStats.tris,
      activePasses: passes.filter((p) => p.active).length,
      totalPasses: passes.length,
      particles: Math.min(q.particles, R.particles ? R.particles.count : 0),
    };
  }

  function getFrameAgents(): FrameAgentView[] {
    if (frameAgentViews.length !== frame.agents.length) {
      frameAgentViews.length = frame.agents.length;
    }
    for (let i = 0; i < frame.agents.length; i++) {
      const a = frame.agents[i]!;
      const view = frameAgentViews[i];
      if (view) {
        view.id = a.agent.id;
        view.anchor = a.anchor;
        view.selected = a.selected;
        view.hovered = a.hovered;
      } else {
        frameAgentViews[i] = {
          id: a.agent.id,
          anchor: a.anchor,
          selected: a.selected,
          hovered: a.hovered,
        };
      }
    }
    return frameAgentViews;
  }

  function getAgentPose(id: string): { x: number; z: number; yaw: number; seatY: number } | null {
    const frameAgent = frame.agents.find((a) => a.agent.id === id);
    if (frameAgent) {
      return {
        x: frameAgent.motion.x,
        z: frameAgent.motion.z,
        yaw: frameAgent.motion.yaw,
        seatY: getSeatLayout(frameAgent.targetSeat).seatY,
      };
    }
    const motion = motionController.motions.get(id);
    if (motion) {
      return {
        x: motion.x,
        z: motion.z,
        yaw: motion.yaw,
        seatY: getSeatLayout(motion.targetSeat).seatY,
      };
    }
    const agent = runtimeAgents.find((item) => item.id === id);
    if (!agent) return null;
    const L = getSeatLayout(agent.seat);
    return { x: L.pos[0], z: L.pos[1], yaw: L.yaw, seatY: L.seatY };
  }

  function destroy(): void {
    destroyRenderer();
    camera.cancelTween();
  }

  initRenderer();

  return {
    camera,
    setParams(params: StudioParams): void {
      const qualityChanged = params.quality !== state.params.quality;
      state.params = params;
      if (qualityChanged && R.ready) resize(true);
    },
    setAgents,
    setTextures,
    setSelected(id: string | null): void {
      state.selectedId = id;
    },
    setHovered(id: string | null): void {
      state.hoveredId = id;
    },
    setComparing(on: boolean): void {
      state.comparing = Boolean(on);
    },
    getComparing(): boolean {
      return state.comparing;
    },
    setTheme(theme: StudioSceneTheme): void {
      state.theme = theme;
      if (R.ready) uploadTextures(initialTextures);
    },
    triggerHandoff,
    resize,
    renderFrame,
    updatePerf,
    getFrameAgents,
    getAgentPose,
    getCaps,
    getResolution,
    getPerfStats,
    destroy,
  };
}

export { DECK_RADIUS, STAGE_RADIUS, STAGE_TOP };
