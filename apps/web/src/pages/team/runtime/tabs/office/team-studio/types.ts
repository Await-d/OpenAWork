/**
 * team-studio · 共享类型定义
 *
 * 3D 工作室引擎（原生 WebGL 1 + 手写 GLSL + 多层 FBO）与生产 team 页之间的
 * 数据契约。引擎层不依赖 React / DOM 全局 id，便于在 office tab 与全屏视图中
 * 各自挂载实例，也便于对纯数据映射做单测。
 */

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
export type Vec4 = [number, number, number, number];
export type Mat3 = Float32Array;
export type Mat4 = Float32Array;

export type StudioAgentStatus = 'working' | 'discussing' | 'resting';
export type StudioPose = 'work' | 'discuss' | 'rest' | 'walk';
export type StudioDepartmentId = 'pm1' | 'pm2' | 'executor' | 'reviewer';
/** 部门圆桌座位 key：`${department}:${slot}`（slot 0–15，内圈 8 席 + 外圈 8 席）。 */
export type StudioSeatId = string;
/** 跨层级交互（handoff）动画类型：dispatch 派发（去目标部门）/ return 回传（结果回到来源）。 */
export type StudioInteractionKind = 'dispatch' | 'return';

/** 触发一次跨层级交互动画（由 handoff 状态变化驱动）。 */
export interface StudioHandoffTrigger {
  /** 来源层（reception / pm1 / pm2 / executor / reviewer / tester）；reception 对应中央数据核心。 */
  fromLayer: string;
  /** 目标层。 */
  toLayer: string;
  kind: StudioInteractionKind;
  /** 可选色调覆盖（如失败红 / 完成绿）；缺省用目标部门主色。 */
  tone?: string;
}

export type StudioQualityKey = 'high' | 'balanced' | 'performance';
export type StudioCameraPreset = 'overview' | 'stage' | 'top' | 'window' | 'focus' | 'free';

export interface StudioParams {
  exposure: number;
  bloom: boolean;
  bloomIntensity: number;
  bloomThreshold: number;
  bloomRadius: number;
  toneMap: boolean;
  fxaa: boolean;
  fxaaBlend: number;
  chromatic: boolean;
  chromaticStrength: number;
  vignette: boolean;
  vignetteStrength: number;
  grain: boolean;
  grainStrength: number;
  quality: StudioQualityKey;
  autoOrbit: boolean;
}

export interface StudioQualityPreset {
  key: StudioQualityKey;
  label: string;
  dpr: number;
  bloomLevels: 1 | 2;
  particles: number;
  desc: string;
}

export interface MeshData {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint16Array;
  vertexCount: number;
  triangleCount: number;
}

export interface GlMesh {
  pos: WebGLBuffer;
  nor: WebGLBuffer | null;
  uv: WebGLBuffer | null;
  idx: WebGLBuffer | null;
  count: number;
  triangles: number;
}

export interface MaterialSpec {
  base: Vec3;
  metallic: number;
  roughness: number;
  rim: number;
  detail: number;
  emissive?: Vec3;
  emissiveStrength?: number;
  rimTint?: Vec3;
}

export interface RenderTarget {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  rb: WebGLRenderbuffer | null;
  w: number;
  h: number;
  type: number;
}

export interface StudioPassState {
  id: string;
  active: boolean;
  tag: string;
}

export interface StudioPassInfo extends StudioPassState {
  index: number;
  name: string;
  group: string;
  targetAndFormat: string;
  description: string;
}

export interface StudioCapabilities {
  halfFloat: boolean;
  halfFloatLinear: boolean;
  colorBufferHalfFloat: boolean;
  hdrReason: string;
  renderer: string;
  hdr: boolean;
  colorFormat: 'RGBA16F' | 'RGBA8';
  webglVersion: string;
  maxTextureSize: number;
}

/** 生产侧传入渲染器的成员（归属某个层级部门，坐在部门圆桌的座位上）。 */
export interface StudioAgent {
  /** 成员 id：角色绑定成员为真实 agent id；层级节点成员为 personaKey 或 `layer:<layer>:<sessionId>`。 */
  id: string;
  /** 该成员对应的运行时角色会话 id（同一 personaKey 的并行会话各自独立成成员）。 */
  sessionId?: string;
  /** 所属层级部门。 */
  department: StudioDepartmentId;
  departmentLabel: string;
  departmentShort: string;
  /** 部门主色（CSS 变量 / 颜色，供 DOM 徽标与部门标签）。 */
  departmentColor: string;
  /** 部门主色解析后的 #rrggbb（角色上衣按部门着色，强化层级归属）。 */
  departmentAccentHex: string;
  /** 当前座位 key：部门圆桌 `${department}:${slot}`（讨论区）或功能区 `work:${slot}` / `rest:${slot}`。 */
  seat: StudioSeatId;
  /** 展示名：同部门出现多个同名成员时追加 ` #N` 序号以便区分。 */
  name: string;
  /** 未追加同名序号的原始显示名，用于按显示名兜底匹配会话 / 消息。 */
  baseName?: string;
  role: string;
  task: string;
  note: string;
  extraNote?: string;
  status: StudioAgentStatus;
  statusLabel: string;
  /** 当前实时动作：substate 中文标签（如 草拟规格 / 派发任务 / 实现中），无 substate 时回落状态文案。 */
  action: string;
  /** 最新一条对话信息摘要（该成员会话的最后一条消息 / 流式输出），来自对话面板的 LayerMessages。 */
  latestMessage?: string;
  /** 最新对话的消息 id（流式期间为流式消息 id），用于新消息到达时触发一次入场动画。 */
  latestMessageId?: string;
  /** 最新对话是否仍在流式生成（正在输入）。 */
  latestMessageStreaming?: boolean;
  pose: StudioPose;
  /** 非运行态（暂停 / 失败 / 完成）：原地收敛姿态，不重新分配座位或触发新的行走。 */
  holdSeat?: boolean;
  /** 0–100 的推进度，用于成员详情卡进度条。 */
  progress: number;
  accent: string;
  /** 解析成 #rrggbb 后的强调色，供 WebGL 材质直接消费。 */
  accentHex: string;
  accentSoft: string;
  crown: boolean;
  phase: number;
  speed: number;
  /** 角色造型池下标（按成员 id 稳定哈希，支持任意数量成员）。 */
  styleIndex: number;
  /** 是否对应团队角色绑定（可与上层 selectedAgentId 双向同步）；层级节点扩展成员仅在 3D 视图内选中。 */
  external?: boolean;
}

/** 层级节点最小结构（来自 useLayerStore，避免纯数据模块依赖 store 实现）。 */
export interface StudioLayerNodeLike {
  sessionId: string;
  roleLayer: string;
  state: string;
  displayName?: string | null;
  personaKey?: string | null;
  title?: string;
  /** 细粒度实时阶段（session.substate.changed 推送，如 drafting_spec / dispatching / implementing）。 */
  substate?: string | null;
}

/**
 * 角色实例对话摘要最小结构（来自 TeamConversationView 的 LayerMessages）：
 * 每个成员会话的最新一条消息 / 流式输出，用于在 3D 视图展示最新对话信息。
 */
export interface StudioLayerMessageLike {
  sessionIds: string[];
  layer?: string | null;
  displayName?: string | null;
  messages: Array<{ id?: string; role: string; content: string }>;
  streamingMessage?: { id?: string; role?: string; content: string } | null;
  /** 角色实例生命周期（来自 TeamConversationView 的 LayerMessages）：running / completed / failed 等。 */
  lifecycle?: string | null;
}

/**
 * 团队编制槽位最小结构（来自根会话 metadata.teamDefinition.memberSlots）。
 * 由 AI（或模板 / 工作区默认编制）创建，每个槽位都有自己的 displayName。
 */
export interface StudioRosterSlotLike {
  id: string;
  layer: string;
  displayName?: string | null;
  specialty?: string | null;
  personaKey?: string | null;
}

/** 供 3D 场景 DOM 部门标签使用的投影信息。 */
export interface StudioDepartmentTag {
  id: StudioDepartmentId;
  label: string;
  short: string;
  color: string;
  accentHex: string;
  count: number;
  total: number;
  center: [number, number];
}

/** 悬浮指标卡数据（4 张）。 */
export interface StudioMetricCardSpec {
  title: string;
  value: string;
  sub: string;
  delta: string;
  chip: string;
  accent: string;
  accentRgb: [number, number, number];
  bgA: string;
  bgB: string;
  kind: 'line' | 'bars' | 'ring';
  series?: number[];
  gauge?: number;
  ringCenter?: string;
}

/** 任务看板单张任务卡（中央看板只取前两张，保持可读）。 */
export interface StudioTaskCardSpec {
  id: string;
  title: string;
  assignee: string;
  priority: 'high' | 'medium' | 'low';
}

/** 任务看板泳道（待办 / 进行中 / 待评审）。 */
export interface StudioTaskLaneSpec {
  id: 'todo' | 'doing' | 'review';
  label: string;
  count: number;
  cards: StudioTaskCardSpec[];
}

/** 中央看板中的任务看板摘要（来自任务面板的待办 / 进行中 / 待评审）。 */
export interface StudioTaskBoardSpec {
  total: number;
  todo: number;
  doing: number;
  review: number;
  /** 三条泳道及各自前两张任务卡（用于中央看板直接呈现任务面板）。 */
  lanes: StudioTaskLaneSpec[];
  /** 当前聚焦任务：优先进行中，其次待评审 / 待办；无任务时为 null。 */
  focus: {
    lane: 'todo' | 'doing' | 'review';
    laneLabel: string;
    title: string;
    assignee: string;
    priority: 'high' | 'medium' | 'low';
  } | null;
  /** 进行中任务（最多 2 条），用于场景内任务卡 / 白板摘要。 */
  active: Array<{ title: string; assignee: string; priority: 'high' | 'medium' | 'low' }>;
}

/** 中央「团队数据核心」全息看板数据（替代原先的装饰性甜甜圈）。 */
export interface StudioTeamCoreSpec {
  title: string;
  runtimeLabel: string;
  online: number;
  total: number;
  working: number;
  discussing: number;
  resting: number;
  departments: Array<{
    id: StudioDepartmentId;
    label: string;
    short: string;
    count: number;
    accent: string;
  }>;
  /** 任务面板摘要（待办 / 进行中 / 待评审 + 当前聚焦任务）。 */
  tasks: StudioTaskBoardSpec;
}

/** 场景内全部 Canvas 贴图的数据源。 */
export interface StudioSceneTextures {
  metrics: StudioMetricCardSpec[];
  bubbleTitle: string;
  bubbleSub: string;
  zzzTitle: string;
  /** 中央团队数据核心看板。 */
  core: StudioTeamCoreSpec;
  whiteboard: StudioWhiteboardSpec;
}

export interface StudioWhiteboardSpec {
  title: string;
  badge: string;
  notes: Array<{ text: string; sub: string; color: string }>;
  checks: Array<{ text: string; done: boolean }>;
  chartLabel: string;
  chartValues: number[];
}

export interface StudioSceneSnapshot {
  agents: StudioAgent[];
  textures: StudioSceneTextures;
  /** 运行时状态标题（如 运行中 / 已暂停），用于气泡文案与界面。 */
  runtimeLabel: string;
}

export interface StudioCameraSnapshot {
  preset: StudioCameraPreset;
  yaw: number;
  pitch: number;
  radius: number;
  target: Vec3;
  eye: Vec3;
}

export interface StudioStateSnapshot {
  params: StudioParams;
  selectedAgent: string | null;
  hoveredAgent: string | null;
  comparing: boolean;
  camera: StudioCameraSnapshot;
  agents: StudioAgent[];
  quality: {
    key: StudioQualityKey;
    label: string;
    dprCap: number;
    bloomLevels: number;
    particles: number;
    effectiveDpr: number;
  };
  resolution: {
    width: number;
    height: number;
    cssWidth: number;
    cssHeight: number;
    dpr: number;
    hdr: boolean;
    format: 'RGBA16F' | 'RGBA8';
  };
  passes: StudioPassState[];
  stats: {
    fps: number;
    frameMs: number;
    draws: number;
    triangles: number;
    lines: number;
    points: number;
  };
}

export interface StudioPerfStats {
  fps: number;
  ms: number;
  width: number;
  height: number;
  format: 'RGBA16F' | 'RGBA8';
  hdr: boolean;
  draws: number;
  triangles: number;
  activePasses: number;
  totalPasses: number;
  particles: number;
}
