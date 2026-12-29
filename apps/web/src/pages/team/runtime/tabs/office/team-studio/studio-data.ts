/**
 * team-studio · 场景数据与生产数据适配（部门圆桌模型）
 *
 * 场景是 4 个「层级部门」的圆桌：规划层（pm1）/ 管控层（pm2）/ 执行层（executor）/
 * 评审层（reviewer），围绕中央数据舞台布置在悬浮甲板上。每个部门一张圆桌，成员
 * 坐在圆桌周围的固定席位上（内圈 8 席 + 外圈 8 席，最多 16 人），座位 key 为
 * `${department}:${slot}`。
 *
 * 部门成员来自两个数据源：
 *   - 角色绑定成员（officeAgents，external: true）：按角色名 / 槽位顺序归入部门；
 *   - 层级节点（useLayerStore 的 LayerNode，external: false）：按 roleLayer 归入
 *     部门，personaKey 相同（或与绑定成员同 id）的多个会话合并为同一名成员。
 *
 * 所有函数均为纯函数，不触碰 WebGL，便于单测。
 */

import type {
  AgentTeamsFooterStat,
  AgentTeamsMetricCard,
  AgentTeamsOfficeAgent,
  AgentTeamsSidebarTeam,
  AgentTeamsTaskLane,
} from '../../../data/team-runtime-types.js';
import {
  formatOfficeRuntimeStatus,
  resolveOfficeRuntimeStatus,
} from '../office-canvas-textures.js';
import {
  computeSubstateProgress,
  selectSubstateMeta,
  substateLabelAny,
} from '../../../data/substates.js';
import { parseTeamRosterSlots, resolveSpecialtyLabel } from '../../../data/team-roster-slots.js';
import { TAU } from './math.js';
import type {
  StudioAgent,
  StudioAgentStatus,
  StudioDepartmentId,
  StudioDepartmentTag,
  StudioLayerMessageLike,
  StudioLayerNodeLike,
  StudioMetricCardSpec,
  StudioPose,
  StudioRosterSlotLike,
  StudioSceneTextures,
  StudioSeatId,
  StudioTaskBoardSpec,
  StudioTeamCoreSpec,
  StudioWhiteboardSpec,
} from './types.js';

/* ── 场景尺度 ─────────────────────────────────────────────────────────── */

export const DECK_RADIUS = 11.4;
export const STAGE_RADIUS = 2.7;
export const STAGE_TOP = 0.16;

/** 圆桌桌面高度与半径。 */
export const TABLE_TOP = 0.72;
export const TABLE_RADIUS = 1.24;
/** 部门地毯半径（圆桌 + 椅子全部落在地毯上）。 */
export const DEPT_RUG_RADIUS = 2.72;
/** 部门标签（DOM 投影）的世界高度锚点：高于成员姓名标签，避免与桌边成员名字互相遮挡。 */
export const DEPT_TAG_HEIGHT = 2.95;
/** 后景白板（舞台左后方的独立画架）：避开中央全息看板与拱窗，主视角下保持完整可见。 */
export const WHITEBOARD_STAGE = {
  x: -7.9,
  y: 1.42,
  z: -7.6,
  easelZ: -7.7,
  w: 2.15,
  h: 1.08,
};

/** 中央「团队数据核心」全息看板：世界坐标中心与 billboard 尺寸（渲染器与标签避让共用）。 */
export const CORE_BOARD = {
  x: 0,
  y: 3.55,
  z: 0,
  w: 6.2,
  h: 3.1,
};

/** 座位坐面高度（椅子坐垫顶面），角色以此高度落座。 */
export const SEAT_Y = 0.47;
export const SEAT_DESK = SEAT_Y;
export const SEAT_STOOL = SEAT_Y;
export const SEAT_SOFA = SEAT_Y;

/** 每圈席位数量与圈数：内圈 8 席 + 外圈 8 席 = 每部门最多 16 人。 */
export const SEATS_PER_RING = 8;
export const SEAT_RINGS = 2;
export const MAX_DEPT_SEATS = SEATS_PER_RING * SEAT_RINGS;
/** 内圈座位到圆桌中心的距离；外圈每圈再外扩一个步长。 */
export const SEAT_RING_RADIUS = 1.7;
export const SEAT_RING_STEP = 0.62;

/* ── 部门定义 ─────────────────────────────────────────────────────────── */

export interface StudioDepartmentDef {
  id: StudioDepartmentId;
  label: string;
  short: string;
  /** 部门主色（CSS 变量，与 role-layer-identity 的层级配色对齐）。 */
  color: string;
  /** 主色兜底 / WebGL 直接消费的 #rrggbb。 */
  accent: string;
  accentSoft: string;
  /** 圆桌地毯三色：[外圈, 底色, 点缀]。 */
  rug: [string, string, string];
  /** 圆桌边环 / 椅子软垫 / 吊灯使用的 PALETTE 材质 key。 */
  paletteKey: 'lilac' | 'sky' | 'mint' | 'butter';
  /** 一句话职责（名册分组副标题与部门标签 title）。 */
  duty: string;
  /** 圆桌中心（世界 XZ）。四个部门分列舞台四角，屏幕左→右 = 规划→管控→执行→评审。 */
  center: [number, number];
}

export const STUDIO_DEPARTMENTS: StudioDepartmentDef[] = [
  {
    id: 'pm1',
    label: '规划层',
    short: '规划',
    color: 'var(--chart-7)',
    accent: '#8f7ff0',
    accentSoft: '#e3ddff',
    rug: ['#b7a9ff', '#f5f1ff', '#ffd479'],
    paletteKey: 'lilac',
    duty: '拆解目标、排定计划与验收标准',
    center: [-5.4, -5.0],
  },
  {
    id: 'pm2',
    label: '管控层',
    short: '管控',
    color: 'var(--chart-5)',
    accent: '#3f9fe8',
    accentSoft: '#d6ecff',
    rug: ['#9fd0f5', '#eff7ff', '#ffb3a8'],
    paletteKey: 'sky',
    duty: '分派任务、跟踪进度与风险处置',
    center: [-8.0, 1.4],
  },
  {
    id: 'executor',
    label: '执行层',
    short: '执行',
    color: 'var(--success)',
    accent: '#2fae8a',
    accentSoft: '#cdf0e4',
    rug: ['#9fe0c8', '#f1fbf5', '#ffe08a'],
    paletteKey: 'mint',
    duty: '实现方案、产出交付物与自检',
    center: [5.4, -5.0],
  },
  {
    id: 'reviewer',
    label: '评审层',
    short: '评审',
    color: 'var(--warning)',
    accent: '#e39a3b',
    accentSoft: '#ffe9c4',
    rug: ['#ffd58f', '#fff7e8', '#ff9f8f'],
    paletteKey: 'butter',
    duty: '评审质量、复核风险并给出结论',
    center: [8.0, 1.4],
  },
];

export const STUDIO_DEPARTMENT_BY_ID: Record<StudioDepartmentId, StudioDepartmentDef> = {
  pm1: STUDIO_DEPARTMENTS[0]!,
  pm2: STUDIO_DEPARTMENTS[1]!,
  executor: STUDIO_DEPARTMENTS[2]!,
  reviewer: STUDIO_DEPARTMENTS[3]!,
};

/**
 * 角色绑定成员（officeAgents 槽位：leader / researcher-a / researcher-b / critic）
 * 未显式给出角色名时按槽位顺序归入部门，与 use-office-layer-binding 的
 * AGENT_INDEX_TO_LAYER 保持一致。
 */
export const EXTERNAL_DEPARTMENT_BY_INDEX: StudioDepartmentId[] = [
  'pm1',
  'pm2',
  'executor',
  'reviewer',
];

/** 事件层 roleLayer → 部门；接待层 / 用户节点不是部门成员，返回 null。 */
const LAYER_TO_DEPARTMENT: Record<string, StudioDepartmentId> = {
  pm1: 'pm1',
  pm2: 'pm2',
  executor: 'executor',
  reviewer: 'reviewer',
  // 测试层并入评审部门（权威 5 层把测试归入执行 / 评审链路）。
  tester: 'reviewer',
};

export function resolveLayerDepartment(
  roleLayer: string | null | undefined,
): StudioDepartmentId | null {
  if (!roleLayer) return null;
  return LAYER_TO_DEPARTMENT[roleLayer.trim()] ?? null;
}

/** 跨层级交互动画的空间锚点：部门 → 该部门圆桌中心；reception / 未知层 → 中央数据核心（舞台中心）。 */
export interface StudioInteractionAnchor {
  department: StudioDepartmentId | null;
  pos: [number, number];
  accent: string;
  /** 光环 / 落点所在高度（圆桌桌面或舞台基座）。 */
  surfaceY: number;
}

export function resolveInteractionAnchor(
  roleLayer: string | null | undefined,
): StudioInteractionAnchor {
  const department = resolveLayerDepartment(roleLayer);
  if (department) {
    const dept = STUDIO_DEPARTMENT_BY_ID[department];
    return {
      department,
      pos: [dept.center[0], dept.center[1]],
      accent: dept.accent,
      surfaceY: TABLE_TOP + 0.08,
    };
  }
  return { department: null, pos: [0, 0], accent: '#63bdf5', surfaceY: STAGE_TOP + 0.16 };
}

/** 由角色名（如「规划」「管控」「执行」「评审」）推断部门，无法识别时按槽位顺序回落。 */
export function resolveDepartmentFromRole(
  role: string | null | undefined,
  index: number,
): StudioDepartmentId {
  const text = (role ?? '').trim();
  if (text) {
    if (/规划|plan|pm1/i.test(text)) return 'pm1';
    if (/管控|控制|管理|lead|pm2/i.test(text)) return 'pm2';
    if (/执行|实施|exec|develop/i.test(text)) return 'executor';
    if (/评审|审查|测试|质量|review|critic|qa/i.test(text)) return 'reviewer';
  }
  return EXTERNAL_DEPARTMENT_BY_INDEX[index % EXTERNAL_DEPARTMENT_BY_INDEX.length] ?? 'executor';
}

/* ── 座位布局（部门圆桌 / 工作区 / 休息区） ───────────────────────────── */

export type StudioZoneId = 'work' | 'rest';

/** 工作区：前排开放式工位区（两排背靠背 2×4 工位），工作态成员在此办公。 */
export const WORK_ZONE_SEATS = 8;
/** 休息区：右前休闲区（3 席沙发 + 2 张单人椅）+ 茶水间吧台 2 席 + 窗边懒人沙发 2 席。 */
export const REST_ZONE_SEATS = 9;
/** 工位桌在座位正前方的距离（与部门圆桌内圈席位一致）。 */
export const WORK_DESK_DISTANCE = 0.75;
/** 工作区座位本地 +Z 方向到笔电中心的距离（与部门圆桌内圈席位一致）。 */
export const WORK_LAPTOP_Z = 0.66;

export const ZONE_SEAT_COUNTS: Record<StudioZoneId, number> = {
  work: WORK_ZONE_SEATS,
  rest: REST_ZONE_SEATS,
};

/** 休息区沙发 / 茶几中心（场景几何与行走障碍共用）。 */
export const REST_SOFA_CENTER: [number, number] = [7.45, 6.2];
export const REST_COFFEE_TABLE: [number, number] = [6.3, 6.2];

/** 工作区两排工位：后排面向 +Z（朝镜头），前排面向 -Z（朝舞台），形成背靠背办公岛。 */
const WORK_SEAT_LAYOUTS: ReadonlyArray<{ pos: [number, number]; yaw: number }> = [
  { pos: [-3.3, 6.2], yaw: 0 },
  { pos: [-1.1, 6.2], yaw: 0 },
  { pos: [1.1, 6.2], yaw: 0 },
  { pos: [3.3, 6.2], yaw: 0 },
  { pos: [3.3, 8.8], yaw: Math.PI },
  { pos: [1.1, 8.8], yaw: Math.PI },
  { pos: [-1.1, 8.8], yaw: Math.PI },
  { pos: [-3.3, 8.8], yaw: Math.PI },
];

/** 休息区座位：右前沙发区（5 席）+ 茶水间吧台（2 席）+ 窗边懒人沙发（2 席）。 */
const REST_SEAT_LAYOUTS: ReadonlyArray<{
  pos: [number, number];
  yaw: number;
  seatY?: number;
}> = [
  { pos: [7.35, 5.2], yaw: -Math.PI / 2 },
  { pos: [7.35, 6.2], yaw: -Math.PI / 2 },
  { pos: [7.35, 7.2], yaw: -Math.PI / 2 },
  { pos: [5.8, 8.45], yaw: Math.atan2(0.5, -2.25) },
  { pos: [5.8, 3.95], yaw: Math.atan2(0.5, 2.25) },
  // 茶水间吧台凳（面向吧台 -X，凳面高度 0.68）
  { pos: [-6.55, 5.65], yaw: -Math.PI / 2, seatY: 0.68 },
  { pos: [-6.55, 6.75], yaw: -Math.PI / 2, seatY: 0.68 },
  // 窗边懒人沙发（面向室内 +Z，坐高更低）
  { pos: [-1.5, -8.9], yaw: 0, seatY: 0.32 },
  { pos: [1.5, -8.9], yaw: 0, seatY: 0.32 },
];

export interface SeatLayout {
  seat: StudioSeatId;
  /** 座位所属区域：department=部门圆桌（讨论区），work=工作区工位，rest=休息区沙发。 */
  zone: 'department' | StudioZoneId;
  /** 部门圆桌座位所属部门；工作区 / 休息区座位为 null（成员所属部门仍记录在 StudioAgent 上）。 */
  department: StudioDepartmentId | null;
  slot: number;
  ring: number;
  /** 座位世界 XZ。 */
  pos: [number, number];
  /** 朝向区域中心的 yaw（弧度）。 */
  yaw: number;
  /** 头部小幅偏转基准。 */
  headTurn: number;
  seatY: number;
  pose: StudioPose;
}

/**
 * 席位的角度填充顺序（单位：1/8 圈，k 对应 θ = π + k·45°）：
 *   0 正后（面向镜头）→ 4 正前 → 1 左后 → 5 右前 → 2 左 → 6 右 → 3 左前 → 7 右后。
 * 这样 2 / 4 / 6 人时圆桌两侧保持均衡，不会全部挤在一侧。
 */
const SLOT_ANGLE_ORDER = [0, 4, 1, 5, 2, 6, 3, 7] as const;

export function makeSeatId(department: StudioDepartmentId, slot: number): StudioSeatId {
  return `${department}:${slot}`;
}

export function makeZoneSeatId(zone: StudioZoneId, slot: number): StudioSeatId {
  return `${zone}:${slot}`;
}

const SEAT_PATTERN = /^([a-z0-9]+):(\d+)$/;
const ZONE_SEAT_PATTERN = /^(work|rest):(\d+)$/;

export function parseSeatId(
  seat: StudioSeatId,
): { department: StudioDepartmentId; slot: number } | null {
  const matched = SEAT_PATTERN.exec(seat);
  if (!matched) return null;
  const department = matched[1] as StudioDepartmentId;
  if (!STUDIO_DEPARTMENT_BY_ID[department]) return null;
  const slot = Number.parseInt(matched[2]!, 10);
  if (!Number.isFinite(slot) || slot < 0) return null;
  return { department, slot };
}

export function parseZoneSeatId(seat: StudioSeatId): { zone: StudioZoneId; slot: number } | null {
  const matched = ZONE_SEAT_PATTERN.exec(seat);
  if (!matched) return null;
  const zone = matched[1] as StudioZoneId;
  const slot = Number.parseInt(matched[2]!, 10);
  if (!Number.isFinite(slot) || slot < 0) return null;
  return { zone, slot };
}

/** 全部可能用到的部门席位（按部门顺序 × slot 升序），用于生成数据流飘带等静态几何。 */
export const DEPT_SEAT_IDS: StudioSeatId[] = STUDIO_DEPARTMENTS.flatMap((dept) =>
  Array.from({ length: MAX_DEPT_SEATS }, (_, slot) => makeSeatId(dept.id, slot)),
);

/** 工作区 / 休息区席位（按 slot 升序），用于生成对应家具与座位布局。 */
export const WORK_SEAT_IDS: StudioSeatId[] = Array.from({ length: WORK_ZONE_SEATS }, (_, slot) =>
  makeZoneSeatId('work', slot),
);
export const REST_SEAT_IDS: StudioSeatId[] = Array.from({ length: REST_ZONE_SEATS }, (_, slot) =>
  makeZoneSeatId('rest', slot),
);

const seatLayoutCache = new Map<StudioSeatId, SeatLayout>();

function zoneSeatLayout(zone: StudioZoneId, slot: number): SeatLayout {
  if (zone === 'work') {
    const def = WORK_SEAT_LAYOUTS[slot] ?? WORK_SEAT_LAYOUTS[0]!;
    return {
      seat: makeZoneSeatId('work', slot),
      zone: 'work',
      department: null,
      slot,
      ring: 0,
      pos: [def.pos[0], def.pos[1]],
      yaw: def.yaw,
      headTurn: (((slot * 3) % 5) - 2) * 0.07,
      seatY: SEAT_Y,
      pose: 'work',
    };
  }
  const def = REST_SEAT_LAYOUTS[slot] ?? REST_SEAT_LAYOUTS[0]!;
  return {
    seat: makeZoneSeatId('rest', slot),
    zone: 'rest',
    department: null,
    slot,
    ring: 0,
    pos: [def.pos[0], def.pos[1]],
    yaw: def.yaw,
    headTurn: (((slot * 3) % 5) - 2) * 0.07,
    seatY: def.seatY ?? SEAT_Y,
    pose: 'rest',
  };
}

/** 由座位 key 计算座位布局（位置 / 朝向 / 坐高）。未知 key 回落到 pm1:0。 */
export function getSeatLayout(seat: StudioSeatId): SeatLayout {
  const cached = seatLayoutCache.get(seat);
  if (cached) return cached;
  const zoneParsed = parseZoneSeatId(seat);
  if (zoneParsed) {
    const slot = Math.min(ZONE_SEAT_COUNTS[zoneParsed.zone] - 1, Math.max(0, zoneParsed.slot));
    const layout = zoneSeatLayout(zoneParsed.zone, slot);
    seatLayoutCache.set(seat, layout);
    return layout;
  }
  const parsed = parseSeatId(seat) ?? { department: 'pm1' as StudioDepartmentId, slot: 0 };
  const dept = STUDIO_DEPARTMENT_BY_ID[parsed.department]!;
  const slot = Math.max(0, parsed.slot);
  const ring = Math.floor(slot / SEATS_PER_RING);
  const within = slot % SEATS_PER_RING;
  const angleIndex = SLOT_ANGLE_ORDER[within] ?? 0;
  // 外圈相对内圈错开半格，避免前后排正对遮挡。
  const theta = Math.PI + (angleIndex + ring * 0.5) * (TAU / SEATS_PER_RING);
  const radius = SEAT_RING_RADIUS + ring * SEAT_RING_STEP;
  const pos: [number, number] = [
    dept.center[0] + Math.sin(theta) * radius,
    dept.center[1] + Math.cos(theta) * radius,
  ];
  const rawYaw = theta + Math.PI;
  const layout: SeatLayout = {
    seat: makeSeatId(dept.id, slot),
    zone: 'department',
    department: dept.id,
    slot,
    ring,
    pos,
    yaw: Math.atan2(Math.sin(rawYaw), Math.cos(rawYaw)),
    headTurn: (((slot * 3) % 5) - 2) * 0.07,
    seatY: SEAT_Y,
    pose: 'discuss',
  };
  seatLayoutCache.set(seat, layout);
  return layout;
}

/** 座位在 `DEPT_SEAT_IDS` / 数据流飘带数组中的下标；工作区 / 休息区席位返回 -1（无部门飘带）。 */
export function getSeatIndex(seat: StudioSeatId): number {
  if (parseZoneSeatId(seat)) return -1;
  const parsed = parseSeatId(seat) ?? { department: 'pm1' as StudioDepartmentId, slot: 0 };
  const deptIndex = STUDIO_DEPARTMENTS.findIndex((dept) => dept.id === parsed.department);
  const slot = Math.min(MAX_DEPT_SEATS - 1, Math.max(0, parsed.slot));
  return (deptIndex < 0 ? 0 : deptIndex) * MAX_DEPT_SEATS + slot;
}

/**
 * 按稳定偏好为同一区域的成员分配席位（同成员集合下座位稳定，成员增减时尽量少挪动）。
 * 超出区域容量的成员不进入结果，由调用方回落到部门圆桌席位。
 */
export function assignZoneSeats(agentIds: string[], zone: StudioZoneId): Map<string, StudioSeatId> {
  const capacity = ZONE_SEAT_COUNTS[zone];
  const used = new Array<boolean>(capacity).fill(false);
  const out = new Map<string, StudioSeatId>();
  const ordered = agentIds
    .map((id) => ({ id, pref: hashString(`${id}|${zone}`) % capacity }))
    .sort((a, b) => a.pref - b.pref || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const item of ordered) {
    for (let step = 0; step < capacity; step++) {
      const slot = (item.pref + step) % capacity;
      if (used[slot]) continue;
      used[slot] = true;
      out.set(item.id, makeZoneSeatId(zone, slot));
      break;
    }
  }
  return out;
}

/* ── 角色造型池 ───────────────────────────────────────────────────────── */

export type HairStyle = 'bob' | 'bun' | 'cap' | 'long' | 'ponytail' | 'short';

export interface CharacterStyle {
  skin: string;
  hair: string;
  shirt: string;
  pants: string;
  shoes: string;
  accent: string;
  prop: string;
  hairStyle: HairStyle;
  glasses: boolean;
  closedEyes: boolean;
  extra: string;
}

/**
 * 角色造型池（6 套）。成员不再与固定座位绑定，而是按成员 id 的稳定哈希
 * （`pickStyleIndex`）选取造型：同一成员造型恒定，成员数量变化时只需扩展席位。
 */
export const CHARACTER_STYLE_POOL: CharacterStyle[] = [
  {
    skin: '#ffd9c0',
    hair: '#5a3d2e',
    shirt: '#ff8b7b',
    pants: '#46557a',
    shoes: '#fff3e0',
    accent: '#ffd479',
    prop: '#fff3e0',
    hairStyle: 'bob',
    glasses: true,
    closedEyes: false,
    extra: '#ffd479',
  },
  {
    skin: '#ffd2b0',
    hair: '#30344d',
    shirt: '#9b8cff',
    pants: '#55627e',
    shoes: '#3a4258',
    accent: '#ffe7bd',
    prop: '#fff3e0',
    hairStyle: 'bun',
    glasses: false,
    closedEyes: false,
    extra: '#ffd479',
  },
  {
    skin: '#ffe0cc',
    hair: '#3a3350',
    shirt: '#63bdf5',
    pants: '#4c5680',
    shoes: '#ff9e8e',
    accent: '#ffe7bd',
    prop: '#fff3e0',
    hairStyle: 'long',
    glasses: false,
    closedEyes: false,
    extra: '#ff8b7b',
  },
  {
    skin: '#f7c9a3',
    hair: '#3f3340',
    shirt: '#4fc3b0',
    pants: '#c9a87c',
    shoes: '#fff3e0',
    accent: '#ffd479',
    prop: '#fff3e0',
    hairStyle: 'cap',
    glasses: false,
    closedEyes: false,
    extra: '#2f9fb0',
  },
  {
    skin: '#ffd4b8',
    hair: '#a65f3f',
    shirt: '#f5b95c',
    pants: '#3e8f8a',
    shoes: '#3a4258',
    accent: '#cfeaff',
    prop: '#fff3e0',
    hairStyle: 'ponytail',
    glasses: false,
    closedEyes: false,
    extra: '#ff8b7b',
  },
  {
    skin: '#f4c7a4',
    hair: '#4a3b36',
    shirt: '#7ccf9e',
    pants: '#4d5568',
    shoes: '#fff3e0',
    accent: '#ffe7bd',
    prop: '#ffd479',
    hairStyle: 'short',
    glasses: true,
    closedEyes: true,
    extra: '#ffd479',
  },
];

/** FNV-1a 32 位字符串哈希（稳定、跨环境一致）。 */
export function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** 按成员 id 稳定映射到造型池下标。 */
export function pickStyleIndex(id: string): number {
  return hashString(id) % CHARACTER_STYLE_POOL.length;
}

export const STATUS_META: Record<StudioAgentStatus, { label: string; color: string }> = {
  working: { label: '工作中', color: '#2f9fe8' },
  discussing: { label: '讨论中', color: '#ff9a5c' },
  resting: { label: '休息中', color: '#35c28f' },
};

export function normalizeAgentStatus(status: unknown): StudioAgentStatus {
  return status === 'working' || status === 'discussing' || status === 'resting'
    ? status
    : 'resting';
}

export function poseFromStatus(status: StudioAgentStatus): StudioPose {
  if (status === 'working') return 'work';
  if (status === 'discussing') return 'discuss';
  return 'rest';
}

/** 非 running 时角色状态跟随会话实时状态（与旧 OfficeThreeCanvas 语义一致）。 */
export function resolveStudioStatusLabel(
  runtimeStatus: AgentTeamsSidebarTeam['status'],
  status: StudioAgentStatus,
): string {
  if (runtimeStatus !== 'running') return formatOfficeRuntimeStatus(runtimeStatus);
  return STATUS_META[status].label;
}

/** 层级节点状态 → 3D 姿态状态（running 工作 / pending·claimed 讨论 / 其余休息）。 */
export function mapLayerNodeState(state: string): StudioAgentStatus {
  if (state === 'running') return 'working';
  if (state === 'pending' || state === 'claimed') return 'discussing';
  return 'resting';
}

function layerNodePriority(state: string): number {
  if (state === 'running') return 5;
  if (state === 'claimed') return 4;
  if (state === 'pending') return 3;
  if (state === 'paused') return 2;
  if (state === 'idle') return 1;
  return 0;
}

function resolveLayerNodeStatusLabel(
  runtimeStatus: AgentTeamsSidebarTeam['status'],
  state: string,
  status: StudioAgentStatus,
): string {
  if (runtimeStatus !== 'running') return formatOfficeRuntimeStatus(runtimeStatus);
  switch (state) {
    case 'running':
      return STATUS_META.working.label;
    case 'claimed':
      return '处理中';
    case 'pending':
      return '等待中';
    case 'idle':
      return '待命中';
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    case 'cancelled':
      return '已取消';
    case 'paused':
      return '已暂停';
    default:
      return STATUS_META[status].label;
  }
}

/** 去掉旧投影给 leader 加的 "[L] " 前缀；王冠由 crown 字段单独表达。 */
export function cleanAgentLabel(label: string): string {
  return label
    .trim()
    .replace(/^\[L\]\s*/i, '')
    .trim();
}

/**
 * 同作用域同名消歧：同一作用域出现多个同名条目时，按出现顺序追加 ` #1` / ` #2`，
 * 与层级会话抽屉（layer-conversation-drawer-model）的展示约定一致。
 */
export function disambiguateNames<T>(
  items: readonly T[],
  scopeOf: (item: T) => string,
  nameOf: (item: T) => string,
): string[] {
  const totals = new Map<string, Map<string, number>>();
  for (const item of items) {
    const scope = scopeOf(item);
    const name = nameOf(item);
    const names = totals.get(scope) ?? new Map<string, number>();
    names.set(name, (names.get(name) ?? 0) + 1);
    totals.set(scope, names);
  }
  const seen = new Map<string, Map<string, number>>();
  return items.map((item) => {
    const scope = scopeOf(item);
    const name = nameOf(item);
    if ((totals.get(scope)?.get(name) ?? 0) <= 1) return name;
    const names = seen.get(scope) ?? new Map<string, number>();
    const occurrence = (names.get(name) ?? 0) + 1;
    names.set(name, occurrence);
    seen.set(scope, names);
    return `${name} #${occurrence}`;
  });
}

function isCssColorLike(value: string): boolean {
  const v = value.trim();
  return /^#[0-9a-f]{3,8}$/i.test(v) || /^var\(--[\w-]+\)$/.test(v) || /^[a-z]+$/i.test(v);
}

function cssColorToHex(value: string): string | null {
  const v = value.trim();
  if (/^#[0-9a-f]{6}$/i.test(v)) return v.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(v)) {
    return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`.toLowerCase();
  }
  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(v);
  if (!rgb) return null;
  const toHex = (n: string): string => {
    const valueNum = Math.max(0, Math.min(255, Math.round(Number(n))));
    return valueNum.toString(16).padStart(2, '0');
  };
  return `#${toHex(rgb[1]!)}${toHex(rgb[2]!)}${toHex(rgb[3]!)}`;
}

const CSS_VAR_PATTERN = /^var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)$/;

/**
 * 递归解析 CSS 自定义属性链（如 `--warning → var(--contrast) → #a06bff`）。
 * `getPropertyValue('--warning')` 返回的是原始声明值而不是最终颜色，只查一层会把
 * 别名 token 误判为不可解析，导致角色衣服回落座位配色。
 */
function resolveCssVariable(value: string, depth = 0): string {
  if (depth > 8) return value;
  const matched = CSS_VAR_PATTERN.exec(value.trim());
  if (!matched) return value;
  const [, name, fallback] = matched;
  let resolved = '';
  if (
    typeof window !== 'undefined' &&
    typeof getComputedStyle === 'function' &&
    typeof document !== 'undefined'
  ) {
    try {
      resolved = getComputedStyle(document.documentElement).getPropertyValue(name!).trim();
    } catch (_err) {
      resolved = '';
    }
  }
  if (!resolved) return (fallback ?? value).trim();
  return resolveCssVariable(resolved, depth + 1);
}

/** 把任意 CSS 颜色值（含 var 链 / oklch / color-mix）通过浏览器计算样式归一化。 */
function probeComputedColor(value: string): string | null {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return null;
  const probe = document.createElement('span');
  probe.style.cssText =
    'position:absolute;left:-9999px;top:-9999px;width:0;height:0;visibility:hidden;pointer-events:none';
  probe.style.color = value;
  if (!probe.style.color) return null;
  const parent = document.body ?? document.documentElement;
  try {
    parent.appendChild(probe);
    const computed = getComputedStyle(probe).color.trim();
    return computed || null;
  } catch (_err) {
    return null;
  } finally {
    probe.remove();
  }
}

function normalizeColorViaCanvas(color: string): string | null {
  if (typeof document === 'undefined') return null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#000000';
    ctx.fillStyle = color;
    return cssColorToHex(String(ctx.fillStyle));
  } catch (_err) {
    return null;
  }
}

/** 把 `var(--token)` / `#hex` / `rgb()` / `oklch()` 解析成 WebGL 可直接消费的 #rrggbb。 */
export function resolveStudioAccentHex(accent: string, fallback: string): string {
  const trimmed = accent.trim();
  const direct = cssColorToHex(trimmed);
  if (direct) return direct;
  const resolved = resolveCssVariable(trimmed);
  const fromVar = cssColorToHex(resolved);
  if (fromVar) return fromVar;
  const computed = probeComputedColor(resolved);
  if (computed) {
    const fromProbe = cssColorToHex(computed);
    if (fromProbe) return fromProbe;
    // 仅对浏览器归一化后的真实颜色格式再走 canvas 兜底（oklch / color() 等）；
    // jsdom 等环境里 computed 仍可能是原始 var(...) 文本，直接交给 canvas 会报未实现噪音。
    if (/^(?:rgb|hsl|hwb|lab|lch|oklab|oklch|color|#)/i.test(computed)) {
      const fromCanvas = normalizeColorViaCanvas(computed);
      if (fromCanvas) return fromCanvas;
    }
  }
  return cssColorToHex(fallback) ?? '#63bdf5';
}

/* ── 生产数据 → 部门成员 ──────────────────────────────────────────────── */

export interface StudioAgentAdapterInput {
  officeAgents: AgentTeamsOfficeAgent[];
  /** 层级节点（useLayerStore.nodes）：按 roleLayer 归入对应部门圆桌。 */
  layerNodes?: StudioLayerNodeLike[];
  /**
   * 团队编制（根会话 metadata.teamDefinition.memberSlots）：AI 创建的角色名单，
   * 每个角色带自己的 displayName；存在时作为部门成员的权威来源。
   */
  rosterSlots?: StudioRosterSlotLike[];
  /** 各成员会话的最新对话（TeamConversationView 上报的 LayerMessages）。 */
  layerMessages?: readonly StudioLayerMessageLike[];
  runtimeStatus?: AgentTeamsSidebarTeam['status'] | null;
  topSummaryStatus?: string | null;
}

/** 会话快照最小结构（用于从根会话 metadata 中解析团队编制）。 */
export interface StudioRosterSessionLike {
  id: string;
  parentSessionId: string | null;
  roleLayer?: string | null;
  metadataJson?: string | null;
}

// 编制解析与专长标签已下沉到 data/team-roster-slots，供画布等视图共享；此处保留原导出以兼容既有引用。
export { parseTeamRosterSlots, resolveSpecialtyLabel };

interface MemberDraft {
  id: string;
  /** 该成员对应的运行时角色会话 id（来自层级节点；编制占位成员为空）。 */
  sessionId?: string;
  name: string;
  /** 名称是否已由权威来源锁定（编制 displayName / 角色绑定标签），后续节点不覆盖。 */
  nameLocked: boolean;
  role: string;
  task: string;
  note: string;
  extraNote?: string;
  status: StudioAgentStatus;
  statusLabel: string;
  /** 当前实时动作（substate 文案，无 substate 时回落 statusLabel）。 */
  action: string;
  latestMessage?: string;
  latestMessageId?: string;
  latestMessageStreaming?: boolean;
  holdSeat: boolean;
  progress: number;
  accent: string;
  accentHex: string;
  accentSoft: string;
  crown: boolean;
  external: boolean;
  /** 是否为活跃会话（running / claimed / pending）：只有活跃会话的并行实例才额外占座展示。 */
  active?: boolean;
  /** 同一 id 多个层级节点合并时保留更活跃的状态（running > claimed > pending > …）。 */
  priority: number;
}

function resolveProgress(value: unknown, status: StudioAgentStatus): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.min(100, value));
  }
  return status === 'resting' ? 100 : status === 'discussing' ? 50 : 65;
}

/** 把消息正文压成单行摘要（折叠空白并截断），用于成员标签 / 卡片展示最新对话。 */
export function summarizeStudioMessage(content: string, max = 72): string {
  const flat = content.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * 把生产数据映射为部门圆桌成员（每个部门按槽位顺序落座，部门内最多 16 人）：
 *   - rosterSlots（团队编制，AI 创建的角色与名称）是部门成员的权威来源：每个槽位一名
 *     成员，名称取 `displayName`，角色取专长文案；尚无运行时会话时以「待命中」落座；
 *   - layerNodes（层级节点 / 运行时会话）：首个会话接管同 personaKey 的编制槽位（或创建
 *     成员），同一 personaKey 的其余并行会话各自独立成为成员（名称按同名规则消歧）；
 *     未命中编制的会话作为额外成员追加；
 *   - layerMessages（对话面板上报的 LayerMessages）提供每个成员的最新对话摘要 / 流式状态；
 *   - 没有编制数据（旧会话 / 未初始化 / 夹具）时，回落到 officeAgents 角色绑定槽位。
 */
export function buildStudioAgents(input: StudioAgentAdapterInput): StudioAgent[] {
  const runtimeStatus = resolveOfficeRuntimeStatus({
    runtimeStatus: input.runtimeStatus,
    statusLabel: input.topSummaryStatus,
  });
  const deptHexCache = new Map<StudioDepartmentId, string>();
  const deptAccentHex = (dept: StudioDepartmentDef): string => {
    const cached = deptHexCache.get(dept.id);
    if (cached) return cached;
    const hex = resolveStudioAccentHex(dept.color, dept.accent);
    deptHexCache.set(dept.id, hex);
    return hex;
  };

  const draftsByDept = new Map<StudioDepartmentId, MemberDraft[]>();
  const draftById = new Map<string, MemberDraft>();
  /** 会话 sessionId → 成员草稿：把 LayerMessages 的最新对话挂到对应成员。 */
  const sessionDraft = new Map<string, MemberDraft>();
  const draftsOf = (dept: StudioDepartmentId): MemberDraft[] => {
    const existing = draftsByDept.get(dept);
    if (existing) return existing;
    const created: MemberDraft[] = [];
    draftsByDept.set(dept, created);
    return created;
  };
  const idleStatusLabel =
    runtimeStatus === 'running' ? '待命中' : formatOfficeRuntimeStatus(runtimeStatus);

  // 1 · 团队编制（AI 创建的角色名单）：按编制顺序落座，名称 / 专长直接来自编制。
  let rosterCount = 0;
  for (const slot of input.rosterSlots ?? []) {
    if (!slot) continue;
    const department = resolveLayerDepartment(slot.layer);
    if (!department) continue;
    const dept = STUDIO_DEPARTMENT_BY_ID[department];
    const persona = slot.personaKey?.trim();
    const id = persona && persona.length > 0 ? persona : `roster:${department}:${slot.id}`;
    if (draftById.has(id)) continue;
    const specialtyLabel = resolveSpecialtyLabel(slot.specialty);
    const rosterName = slot.displayName?.trim() ?? '';
    const draft: MemberDraft = {
      id,
      name: rosterName || specialtyLabel || dept.short,
      nameLocked: rosterName.length > 0,
      role: specialtyLabel || dept.short,
      task: dept.duty,
      note: '',
      status: 'resting',
      statusLabel: idleStatusLabel,
      action: idleStatusLabel,
      holdSeat: true,
      progress: 100,
      accent: dept.color,
      accentHex: deptAccentHex(dept),
      accentSoft: dept.accentSoft,
      crown: false,
      external: false,
      priority: -1,
    };
    draftsOf(department).push(draft);
    draftById.set(id, draft);
    rosterCount += 1;
  }

  // 2 · 没有团队编制数据时，回落到角色绑定成员（外部）：按角色名 / 槽位顺序归入部门。
  if (rosterCount === 0) {
    const externalIds = new Set<string>();
    for (let index = 0; index < input.officeAgents.length; index++) {
      const source = input.officeAgents[index];
      if (!source) continue;
      const department = resolveDepartmentFromRole(source.role, index);
      const dept = STUDIO_DEPARTMENT_BY_ID[department];
      const rawStatus = normalizeAgentStatus(source.status);
      // 非 running 会话统一让角色停下来（姿态 resting），避免暂停/失败/完成时仍在动。
      const status: StudioAgentStatus = runtimeStatus === 'running' ? rawStatus : 'resting';
      const name = cleanAgentLabel(source.label) || dept.short;
      const accent =
        typeof source.accent === 'string' &&
        source.accent.trim().length > 0 &&
        isCssColorLike(source.accent)
          ? source.accent.trim()
          : dept.color;
      const accentHex = resolveStudioAccentHex(accent, dept.accent);
      const id =
        source.id && !externalIds.has(source.id) ? source.id : `${source.id || 'agent'}-${index}`;
      externalIds.add(id);
      const externalStatusLabel = resolveStudioStatusLabel(runtimeStatus, status);
      const draft: MemberDraft = {
        id,
        name,
        nameLocked: true,
        role: source.role?.trim() || dept.short,
        task: source.extraNote ?? source.note ?? '',
        note: source.note ?? '',
        ...(source.extraNote ? { extraNote: source.extraNote } : {}),
        status,
        statusLabel: externalStatusLabel,
        action: externalStatusLabel,
        holdSeat: runtimeStatus !== 'running',
        progress: resolveProgress(source.progress, status),
        accent,
        accentHex,
        accentSoft: dept.accentSoft,
        crown: Boolean(source.crown),
        external: true,
        priority: 10,
      };
      draftsOf(department).push(draft);
      draftById.set(id, draft);
    }
  }

  // 3 · 层级节点（运行时会话）：按 personaKey 与编制成员合并，未命中者作为额外成员追加；
  //     部门内按 id 稳定排序，保证成员增减时座位顺序稳定。
  const nodesByDept = new Map<
    StudioDepartmentId,
    Array<{ id: string; node: StudioLayerNodeLike }>
  >();
  for (const node of input.layerNodes ?? []) {
    if (!node || !node.sessionId) continue;
    const department = resolveLayerDepartment(node.roleLayer);
    if (!department) continue;
    const persona = node.personaKey?.trim();
    const id = persona && persona.length > 0 ? persona : `layer:${department}:${node.sessionId}`;
    const list = nodesByDept.get(department);
    const entry = { id, node };
    if (list) list.push(entry);
    else nodesByDept.set(department, [entry]);
  }
  /** 已被层级节点认领的成员草稿 id：同 personaKey 的后续会话不再合并，而是各自成为独立成员。 */
  const claimedDraftIds = new Set<string>();
  for (const dept of STUDIO_DEPARTMENTS) {
    const entries = nodesByDept.get(dept.id);
    if (!entries || entries.length === 0) continue;
    entries.sort((a, b) => {
      if (a.id !== b.id) return a.id < b.id ? -1 : 1;
      // 同 personaKey 内活跃会话优先（作为主成员），其次按状态优先级，最后按 sessionId 稳定排序。
      const aState = a.node.state ?? 'idle';
      const bState = b.node.state ?? 'idle';
      const aActive = mapLayerNodeState(aState) === 'resting' ? 0 : 1;
      const bActive = mapLayerNodeState(bState) === 'resting' ? 0 : 1;
      if (aActive !== bActive) return bActive - aActive;
      const priorityDiff = layerNodePriority(bState) - layerNodePriority(aState);
      if (priorityDiff !== 0) return priorityDiff;
      return a.node.sessionId < b.node.sessionId ? -1 : a.node.sessionId > b.node.sessionId ? 1 : 0;
    });
    const drafts = draftsOf(dept.id);
    for (const { id, node } of entries) {
      const state = node.state ?? 'idle';
      const rawStatus = mapLayerNodeState(state);
      const status: StudioAgentStatus = runtimeStatus === 'running' ? rawStatus : 'resting';
      const statusLabel = resolveLayerNodeStatusLabel(runtimeStatus, state, status);
      const holdSeat = runtimeStatus !== 'running';
      const activeSession = rawStatus !== 'resting';
      const title = node.title?.trim() ?? '';
      const nodeName = node.displayName?.trim() ?? '';
      // 实时动作：substate（如 草拟规格 / 派发任务 / 实现中）优先，无 substate 时回落状态文案。
      const substate = node.substate?.trim() ?? '';
      const substateLabel = substate && substate !== 'idle' ? substateLabelAny(substate) : null;
      const action = substateLabel || statusLabel;
      const substateMeta = selectSubstateMeta(node.roleLayer);
      const substateProgress =
        substateMeta && substate && substate !== 'idle'
          ? computeSubstateProgress(substateMeta.order, substate)
          : null;
      const progress =
        substateProgress != null ? substateProgress : resolveProgress(undefined, status);
      const existing = draftById.get(id);
      if (existing) {
        if (!claimedDraftIds.has(existing.id)) {
          // 首个会话认领编制槽位（或外部绑定成员 / 新建成员），沿用原合并逻辑。
          claimedDraftIds.add(existing.id);
          existing.sessionId = node.sessionId;
          existing.active = activeSession;
          if (existing.external) {
            existing.status = status;
            existing.statusLabel = statusLabel;
            existing.action = action;
            existing.holdSeat = holdSeat;
            existing.progress = progress;
            if (title) {
              existing.note = existing.note || title;
              existing.task = existing.task || title;
            }
            sessionDraft.set(node.sessionId, existing);
            continue;
          }
          if (!existing.nameLocked && nodeName) {
            existing.name = nodeName;
            existing.nameLocked = true;
          }
          const priority = layerNodePriority(state);
          if (priority > existing.priority) {
            existing.priority = priority;
            existing.status = status;
            existing.statusLabel = statusLabel;
            existing.action = action;
            existing.holdSeat = holdSeat;
            existing.progress = progress;
            if (title) {
              existing.note = title;
              existing.task = title;
            }
          } else if (priority === existing.priority && title && !existing.note) {
            existing.note = title;
            existing.task = title;
          }
          sessionDraft.set(node.sessionId, existing);
          continue;
        }
        if (!activeSession) {
          // 已结束的历史会话不额外占座：主成员活跃时忽略；主成员也非活跃时合并进同一成员
          //（保持旧语义，避免 4 个已完成会话挤占圆桌席位把运行中的角色挤掉）。
          if (existing.active) continue;
          const priority = layerNodePriority(state);
          if (priority > existing.priority) {
            existing.priority = priority;
            existing.status = status;
            existing.statusLabel = statusLabel;
            existing.action = action;
            existing.holdSeat = holdSeat;
            existing.progress = progress;
            if (title) {
              existing.note = title;
              existing.task = title;
            }
          } else if (priority === existing.priority && title && !existing.note) {
            existing.note = title;
            existing.task = title;
          }
          sessionDraft.set(node.sessionId, existing);
          continue;
        }
        // 同一 personaKey 的并行活跃会话：各自成为独立成员，名称按同名规则消歧。
        const extraId = `layer:${dept.id}:${node.sessionId}`;
        const extraDraft: MemberDraft = {
          id: extraId,
          sessionId: node.sessionId,
          name: nodeName || existing.name,
          nameLocked: nodeName.length > 0 || existing.nameLocked,
          role: existing.role,
          task: title || dept.duty,
          note: title,
          status,
          statusLabel,
          action,
          holdSeat,
          progress,
          accent: existing.accent,
          accentHex: existing.accentHex,
          accentSoft: existing.accentSoft,
          crown: false,
          external: false,
          active: true,
          priority: layerNodePriority(state),
        };
        drafts.push(extraDraft);
        draftById.set(extraId, extraDraft);
        claimedDraftIds.add(extraId);
        sessionDraft.set(node.sessionId, extraDraft);
        continue;
      }
      const personaSpecialty = node.personaKey?.split(':')[1];
      const specialtyLabel = resolveSpecialtyLabel(personaSpecialty);
      const draft: MemberDraft = {
        id,
        sessionId: node.sessionId,
        name: nodeName || node.personaKey?.trim() || `成员 ${drafts.length + 1}`,
        nameLocked: nodeName.length > 0,
        role: specialtyLabel || dept.short,
        task: title || dept.duty,
        note: title,
        status,
        statusLabel,
        action,
        holdSeat,
        progress,
        accent: dept.color,
        accentHex: deptAccentHex(dept),
        accentSoft: dept.accentSoft,
        crown: false,
        external: false,
        active: activeSession,
        priority: layerNodePriority(state),
      };
      drafts.push(draft);
      draftById.set(id, draft);
      claimedDraftIds.add(id);
      sessionDraft.set(node.sessionId, draft);
    }
  }

  // 4 · 最新对话：把每个成员会话的最后一条消息 / 流式输出挂到对应成员（按 sessionId 映射，
  //     无法命中时按「部门 + 成员名」兜底）。流式输出优先于已落盘消息。
  if (input.layerMessages && input.layerMessages.length > 0) {
    for (const entry of input.layerMessages) {
      if (!entry || !Array.isArray(entry.sessionIds)) continue;
      let target: MemberDraft | undefined;
      for (const sid of entry.sessionIds) {
        target = sessionDraft.get(sid);
        if (target) break;
      }
      if (!target) {
        const department = resolveLayerDepartment(entry.layer);
        const name = entry.displayName?.trim();
        if (department && name) {
          const candidates = draftsOf(department).filter((draft) => draft.name === name);
          // 同部门存在多个同名成员时无法判定归属，宁可不挂消息也不串到别的成员。
          if (candidates.length === 1) target = candidates[0];
        }
      }
      if (!target) continue;
      const streaming = entry.streamingMessage;
      const streamingText =
        streaming && typeof streaming.content === 'string' ? streaming.content.trim() : '';
      if (streamingText) {
        target.latestMessage = summarizeStudioMessage(streamingText);
        target.latestMessageStreaming = true;
        target.latestMessageId = streaming?.id?.trim() || `streaming:${target.id}`;
        continue;
      }
      if (target.latestMessageStreaming) continue;
      const last = entry.messages[entry.messages.length - 1];
      const lastText = last && typeof last.content === 'string' ? last.content.trim() : '';
      if (lastText) {
        target.latestMessage = summarizeStudioMessage(lastText);
        target.latestMessageStreaming = false;
        target.latestMessageId = last?.id?.trim() || undefined;
      }
    }
  }

  // 5 · 按部门顺序 × 槽位顺序收集成员（超出 16 席的成员暂不展示，由名册计数体现）。
  const ordered: Array<{ dept: StudioDepartmentDef; slot: number; draft: MemberDraft }> = [];
  for (const dept of STUDIO_DEPARTMENTS) {
    const allDrafts = draftsByDept.get(dept.id) ?? [];
    // 超出圆桌容量时优先保留活跃成员，避免闲置占位成员把运行中的角色实例挤掉。
    const drafts =
      allDrafts.length <= MAX_DEPT_SEATS
        ? allDrafts
        : [
            ...allDrafts.filter((draft) => draft.active === true),
            ...allDrafts.filter((draft) => draft.active !== true),
          ].slice(0, MAX_DEPT_SEATS);
    for (let slot = 0; slot < drafts.length; slot++) {
      ordered.push({ dept, slot, draft: drafts[slot]! });
    }
  }
  // 同部门同名成员按出现顺序追加 ` #N` 序号，避免 3D 标签 / 名册 / 详情卡无法区分。
  const displayNames = disambiguateNames(
    ordered,
    (item) => item.dept.id,
    (item) => item.draft.name,
  );
  // 6 · 按状态分流到功能区：工作 → 工作区工位，休息 → 休息区沙发，讨论 / 溢出 → 部门圆桌。
  //     同一成员集合下分区座位稳定；状态变化会切换 targetSeat，由行走系统驱动成员走过去。
  const workSeats = assignZoneSeats(
    ordered.filter((item) => item.draft.status === 'working').map((item) => item.draft.id),
    'work',
  );
  const restSeats = assignZoneSeats(
    ordered.filter((item) => item.draft.status === 'resting').map((item) => item.draft.id),
    'rest',
  );
  const agents: StudioAgent[] = [];
  for (let index = 0; index < ordered.length; index++) {
    const { dept, slot, draft } = ordered[index]!;
    const accentHex = deptAccentHex(dept);
    const zoneSeat =
      draft.status === 'working'
        ? workSeats.get(draft.id)
        : draft.status === 'resting'
          ? restSeats.get(draft.id)
          : undefined;
    agents.push({
      id: draft.id,
      ...(draft.sessionId ? { sessionId: draft.sessionId } : {}),
      department: dept.id,
      departmentLabel: dept.label,
      departmentShort: dept.short,
      departmentColor: dept.color,
      departmentAccentHex: accentHex,
      seat: zoneSeat ?? makeSeatId(dept.id, slot),
      name: displayNames[index] ?? draft.name,
      baseName: draft.name,
      role: draft.role,
      task: draft.task,
      note: draft.note,
      ...(draft.extraNote ? { extraNote: draft.extraNote } : {}),
      status: draft.status,
      statusLabel: draft.statusLabel,
      action: draft.action,
      ...(draft.latestMessage ? { latestMessage: draft.latestMessage } : {}),
      ...(draft.latestMessageId ? { latestMessageId: draft.latestMessageId } : {}),
      ...(draft.latestMessageStreaming ? { latestMessageStreaming: true } : {}),
      pose: poseFromStatus(draft.status),
      holdSeat: draft.holdSeat,
      progress: draft.progress,
      accent: draft.accent,
      accentHex: draft.accentHex,
      accentSoft: draft.accentSoft,
      crown: draft.crown,
      phase: ((hashString(`${draft.id}|phase`) % 1000) / 1000) * TAU,
      speed: 0.8 + ((hashString(`${draft.id}|speed`) % 1000) / 1000) * 0.34,
      styleIndex: pickStyleIndex(draft.id),
      external: draft.external,
    });
  }
  return agents;
}

/**
 * 只应用「最新对话 / 流式状态」到已有成员列表：
 * 成员结构、座位、状态、动作等由 buildStudioAgents 在不含 layerMessages 时生成并稳定缓存，
 * 流式 token 更新时只需重新映射最新消息字段；未变化的成员对象保持原引用，
 * 避免名册 / 选中卡 / 控制器等下游在逐 token 更新时整表重建。
 */
export function applyStudioAgentLatestMessages(
  agents: StudioAgent[],
  layerNodes: readonly StudioLayerNodeLike[] | undefined,
  layerMessages: readonly StudioLayerMessageLike[] | undefined,
): StudioAgent[] {
  if (!layerMessages || layerMessages.length === 0) return agents;
  if (agents.length === 0) return agents;

  const agentById = new Map<string, StudioAgent>();
  const agentBySessionId = new Map<string, StudioAgent>();
  for (const agent of agents) {
    agentById.set(agent.id, agent);
    if (agent.sessionId) agentBySessionId.set(agent.sessionId, agent);
  }
  const agentIdBySessionId = new Map<string, string>();
  for (const node of layerNodes ?? []) {
    if (!node || !node.sessionId) continue;
    const department = resolveLayerDepartment(node.roleLayer);
    const persona = node.personaKey?.trim();
    const derivedId =
      persona && persona.length > 0
        ? persona
        : department
          ? `layer:${department}:${node.sessionId}`
          : null;
    let target = agentBySessionId.get(node.sessionId);
    if (!target && derivedId) {
      const candidate = agentById.get(derivedId);
      if (candidate && (!candidate.sessionId || candidate.sessionId === node.sessionId)) {
        target = candidate;
      }
    }
    if (!target) {
      const candidate = agentById.get(node.sessionId);
      if (candidate && (!candidate.sessionId || candidate.sessionId === node.sessionId)) {
        target = candidate;
      }
    }
    if (!target) {
      const displayName = node.displayName?.trim();
      if (department && displayName) {
        const matches = agents.filter(
          (agent) =>
            agent.department === department && (agent.baseName ?? agent.name) === displayName,
        );
        // 同部门多个同名成员无法按名字判定归属，避免把会话挂到错误成员。
        if (matches.length === 1) target = matches[0];
      }
    }
    if (target) agentIdBySessionId.set(node.sessionId, target.id);
  }

  const latestById = new Map<
    string,
    { latestMessage?: string; latestMessageId?: string; latestMessageStreaming?: boolean }
  >();
  for (const entry of layerMessages) {
    if (!entry || !Array.isArray(entry.sessionIds)) continue;
    let targetId: string | undefined;
    for (const sessionId of entry.sessionIds) {
      targetId = agentIdBySessionId.get(sessionId);
      if (targetId) break;
    }
    if (!targetId) {
      const department = resolveLayerDepartment(entry.layer);
      const name = entry.displayName?.trim();
      if (department && name) {
        const matches = agents.filter(
          (agent) => agent.department === department && (agent.baseName ?? agent.name) === name,
        );
        if (matches.length === 1) targetId = matches[0]?.id;
      }
    }
    if (!targetId) continue;

    const streaming = entry.streamingMessage;
    const streamingText =
      streaming && typeof streaming.content === 'string' ? streaming.content.trim() : '';
    const current = latestById.get(targetId) ?? {};
    if (streamingText) {
      latestById.set(targetId, {
        latestMessage: summarizeStudioMessage(streamingText),
        latestMessageStreaming: true,
        latestMessageId: streaming?.id?.trim() || `streaming:${targetId}`,
      });
      continue;
    }
    if (current.latestMessageStreaming) continue;
    const last = entry.messages[entry.messages.length - 1];
    const lastText = last && typeof last.content === 'string' ? last.content.trim() : '';
    if (lastText) {
      latestById.set(targetId, {
        latestMessage: summarizeStudioMessage(lastText),
        latestMessageStreaming: false,
        latestMessageId: last?.id?.trim() || undefined,
      });
    }
  }

  let changed = false;
  const next = agents.map((agent) => {
    const latest = latestById.get(agent.id);
    const nextMessage = latest?.latestMessage;
    const nextId = latest?.latestMessageId;
    const nextStreaming = latest?.latestMessageStreaming;
    if (
      agent.latestMessage === nextMessage &&
      agent.latestMessageId === nextId &&
      Boolean(agent.latestMessageStreaming) === Boolean(nextStreaming)
    ) {
      return agent;
    }
    changed = true;
    const updated: StudioAgent = { ...agent };
    if (nextMessage) updated.latestMessage = nextMessage;
    else delete updated.latestMessage;
    if (nextId) updated.latestMessageId = nextId;
    else delete updated.latestMessageId;
    if (nextStreaming) updated.latestMessageStreaming = true;
    else delete updated.latestMessageStreaming;
    return updated;
  });
  return changed ? next : agents;
}

export interface StudioRosterGroup {
  department: StudioDepartmentDef;
  agents: StudioAgent[];
}

/** 名册按部门分组（固定 4 个部门顺序，空部门也保留以便展示层级结构）。 */
export function groupStudioAgentsByDepartment(agents: StudioAgent[]): StudioRosterGroup[] {
  return STUDIO_DEPARTMENTS.map((department) => ({
    department,
    agents: agents.filter((agent) => agent.department === department.id),
  }));
}

/** 供 3D 场景 DOM 部门标签使用的投影信息（4 个部门固定输出）。 */
export function buildStudioDepartmentTags(agents: StudioAgent[]): StudioDepartmentTag[] {
  return STUDIO_DEPARTMENTS.map((department) => ({
    id: department.id,
    label: department.label,
    short: department.short,
    color: department.color,
    accentHex: resolveStudioAccentHex(department.color, department.accent),
    count: agents.reduce((n, agent) => n + (agent.department === department.id ? 1 : 0), 0),
    total: agents.length,
    center: [department.center[0], department.center[1]],
  }));
}

/* ── 场景贴图数据（指标卡 / 气泡 / 白板） ─────────────────────────────── */

interface CardPalette {
  accent: string;
  accentRgb: [number, number, number];
  bgA: string;
  bgB: string;
}

const CARD_PALETTES: CardPalette[] = [
  { accent: '#ff8b7b', accentRgb: [255, 139, 123], bgA: '#fff4ef', bgB: '#ffe5dc' },
  { accent: '#4fa9e8', accentRgb: [79, 169, 232], bgA: '#eff8ff', bgB: '#ddefff' },
  { accent: '#3fbfa8', accentRgb: [63, 191, 168], bgA: '#effbf7', bgB: '#dcf5ed' },
  { accent: '#e9a53d', accentRgb: [233, 165, 61], bgA: '#fff9ec', bgB: '#ffefd0' },
];

function parseLeadingNumber(value: string): number {
  const matched = value.match(/\d+/);
  return matched ? Number.parseInt(matched[0], 10) : 0;
}

function normalizeSeries(values: number[], fallback: number[]): number[] {
  const positive = values.map((v) => Math.max(0, v));
  const max = Math.max(...positive, 0);
  if (positive.length === 0 || max <= 0) return fallback;
  return positive.map((v) => Math.max(0.16, v / max));
}

function clampText(value: string, max: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
}

function statValue(stats: AgentTeamsFooterStat[], label: string): string {
  return stats.find((s) => s.label === label)?.value ?? '0';
}

export interface StudioSceneTexturesInput {
  topSummary: {
    title: string;
    memberCount: string;
    onlineCount: string;
    status: string;
    runtimeStatus?: AgentTeamsSidebarTeam['status'] | null;
  };
  metricCards: AgentTeamsMetricCard[];
  footerStats: AgentTeamsFooterStat[];
  activityStats: Record<string, number>;
  agents: StudioAgent[];
  /** 任务面板看板（待办 / 进行中 / 待评审）；缺省时任务区展示为空。 */
  taskLanes?: AgentTeamsTaskLane[];
  runtimeStatus?: AgentTeamsSidebarTeam['status'] | null;
  selectedSessionTitle?: string | null;
}

/**
 * 把真实运行数据映射成场景内 4 张指标卡、气泡与白板文案。
 */
export function buildStudioSceneTextures(input: StudioSceneTexturesInput): StudioSceneTextures {
  const runtimeStatus = resolveOfficeRuntimeStatus({
    runtimeStatus: input.runtimeStatus ?? input.topSummary.runtimeStatus,
    statusLabel: input.topSummary.status,
  });
  const runtimeLabel = formatOfficeRuntimeStatus(runtimeStatus);
  const stats = input.footerStats;
  const total = parseLeadingNumber(statValue(stats, '总'));
  const running = parseLeadingNumber(statValue(stats, '运行'));
  const failed = parseLeadingNumber(statValue(stats, '异常'));
  const gauge = total > 0 ? Math.min(1, Math.max(0.08, running / total)) : 0.72;
  const online = input.agents.filter((a) => a.status !== 'resting').length;
  const discussing = input.agents.filter((a) => a.status === 'discussing').length;
  const working = input.agents.filter((a) => a.status === 'working').length;
  const resting = input.agents.filter((a) => a.status === 'resting').length;

  const m0 = input.metricCards[0];
  const m1 = input.metricCards[1];
  const m2 = input.metricCards[2];
  const sessionTitle = clampText(input.selectedSessionTitle ?? '', 18);
  const workingMode = runtimeStatus === 'running' && working > 0;

  // 任务面板摘要：只取看板的三条泳道与当前聚焦任务，保持中央看板简洁可读。
  const taskLanes = input.taskLanes ?? [];
  const laneCards = (id: AgentTeamsTaskLane['id']) =>
    taskLanes.find((lane) => lane.id === id)?.cards ?? [];
  const todoCards = laneCards('todo');
  const doingCards = laneCards('doing');
  const reviewCards = laneCards('review');
  const taskTotal = todoCards.length + doingCards.length + reviewCards.length;
  const focusCandidate = doingCards[0]
    ? ({ lane: 'doing', laneLabel: '进行中', card: doingCards[0] } as const)
    : reviewCards[0]
      ? ({ lane: 'review', laneLabel: '待评审', card: reviewCards[0] } as const)
      : todoCards[0]
        ? ({ lane: 'todo', laneLabel: '待办', card: todoCards[0] } as const)
        : null;
  const toTaskCard = (card: AgentTeamsTaskLane['cards'][number]) => ({
    id: card.id,
    title: clampText(card.title, 26),
    assignee: clampText(card.assignee, 12),
    priority: card.priority,
  });
  const laneSpec = (
    id: StudioTaskBoardSpec['lanes'][number]['id'],
    label: string,
    cards: AgentTeamsTaskLane['cards'],
  ) => ({
    id,
    label,
    count: cards.length,
    cards: cards.slice(0, 2).map(toTaskCard),
  });
  const tasks: StudioTaskBoardSpec = {
    total: taskTotal,
    todo: todoCards.length,
    doing: doingCards.length,
    review: reviewCards.length,
    lanes: [
      laneSpec('todo', '待办', todoCards),
      laneSpec('doing', '进行中', doingCards),
      laneSpec('review', '待评审', reviewCards),
    ],
    focus: focusCandidate
      ? {
          lane: focusCandidate.lane,
          laneLabel: focusCandidate.laneLabel,
          title: clampText(focusCandidate.card.title, 22),
          assignee: clampText(focusCandidate.card.assignee, 10),
          priority: focusCandidate.card.priority,
        }
      : null,
    active: doingCards.slice(0, 2).map((card) => ({
      title: clampText(card.title, 22),
      assignee: clampText(card.assignee, 10),
      priority: card.priority,
    })),
  };

  const metrics: StudioMetricCardSpec[] = [
    {
      title: clampText(m0?.label ?? '成员', 12).toUpperCase(),
      value: clampText(m0?.value ?? input.topSummary.memberCount ?? '—', 10),
      sub: `${input.topSummary.memberCount} · ${input.topSummary.onlineCount}`,
      delta: 'LIVE',
      chip: 'TEAM',
      ...CARD_PALETTES[0]!,
      kind: 'line',
      series: normalizeSeries(
        [online, working, discussing, resting, input.agents.length],
        [0.3, 0.42, 0.38, 0.56, 0.62, 0.74],
      ),
    },
    {
      title: clampText(m1?.label ?? '任务', 12).toUpperCase(),
      value: clampText(
        m1?.value ?? (taskTotal > 0 ? `${reviewCards.length}/${taskTotal}` : '—'),
        10,
      ),
      sub:
        taskTotal > 0
          ? `待办 ${tasks.todo} · 进行 ${tasks.doing} · 评审 ${tasks.review}`
          : 'TASK BOARD',
      delta: 'TRACK',
      chip: 'TASK',
      ...CARD_PALETTES[1]!,
      kind: 'bars',
      series:
        taskTotal > 0
          ? normalizeSeries([tasks.todo, tasks.doing, tasks.review], [0.36, 0.62, 0.44])
          : normalizeSeries(
              stats.map((s) => parseLeadingNumber(s.value)),
              [0.36, 0.52, 0.44, 0.7, 0.58, 0.82],
            ),
    },
    {
      title: clampText(m2?.label ?? '汇报', 12).toUpperCase(),
      value: clampText(m2?.value ?? '—', 10),
      sub: 'TEAM REPORTS',
      delta: `${Math.round(gauge * 100)}%`,
      chip: 'MSG',
      ...CARD_PALETTES[2]!,
      kind: 'ring',
      gauge,
      ringCenter: `${Math.round(gauge * 100)}%`,
    },
    {
      title: workingMode ? 'WORKING' : 'RUNTIME',
      value: workingMode ? '工作中' : runtimeLabel,
      sub: workingMode
        ? `${working} 名成员正在专注推进`
        : sessionTitle || clampText(input.topSummary.title ?? '团队运行态', 18),
      delta: failed > 0 ? `异常 ${failed}` : workingMode ? `专注 ${working} 人` : '健康',
      chip: workingMode ? 'WORK' : 'LIVE',
      ...(workingMode ? CARD_PALETTES[1]! : CARD_PALETTES[3]!),
      kind: 'line',
      series: normalizeSeries(
        workingMode
          ? [working, online, total, running, working]
          : [online, working, discussing, resting, running, total],
        [0.46, 0.54, 0.5, 0.64, 0.6, 0.78, 0.74, 0.86],
      ),
    },
  ];

  const activityValues = Object.values(input.activityStats)
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => b - a)
    .slice(0, 6);
  const chartValues = normalizeSeries(activityValues, [0.35, 0.52, 0.46, 0.7, 0.64, 0.86]);

  const notes: StudioWhiteboardSpec['notes'] = [
    ...stats.slice(0, 4).map((stat, index) => ({
      text: clampText(stat.label, 4),
      sub: clampText(stat.value, 8),
      color: ['#ffe08a', '#ffb3a8', '#9bd8ff', '#9fe5cf'][index] ?? '#d4c8ff',
    })),
  ];
  while (notes.length < 5) {
    const fallbackNote = [
      { text: '状态', sub: runtimeLabel, color: '#d4c8ff' },
      { text: '在线', sub: `${online}/${input.agents.length}`, color: '#ffe08a' },
      { text: '会话', sub: sessionTitle || '当前会话', color: '#9bd8ff' },
    ][notes.length - stats.length] ?? { text: 'TEAM', sub: 'LIVE', color: '#d4c8ff' };
    notes.push(fallbackNote);
  }

  const checks: StudioWhiteboardSpec['checks'] = [
    {
      text: `成员 ${input.topSummary.memberCount} · 在线 ${input.topSummary.onlineCount}`,
      done: true,
    },
    { text: `任务 ${clampText(m1?.value ?? '—', 10)} · 推进中`, done: true },
    { text: `汇报 ${clampText(m2?.value ?? '—', 10)} · 已同步`, done: true },
    { text: `异常 ${failed} 项 · ${failed === 0 ? '链路健康' : '需关注'}`, done: failed === 0 },
  ];

  const bubbleTitle =
    runtimeStatus === 'running'
      ? workingMode
        ? '专注工作中'
        : discussing > 0
          ? '方案对齐中'
          : '协作进行中'
      : runtimeLabel;
  const bubbleSub = `${working} 工作 · ${discussing} 讨论 · ${resting} 休息`;
  const zzzTitle = resting > 0 ? 'RESTING · 充电中' : 'IDLE · 待命中';

  const coreTitle = clampText(
    input.selectedSessionTitle ?? input.topSummary.title ?? '团队运行总览',
    16,
  ).toUpperCase();
  const core: StudioTeamCoreSpec = {
    title: coreTitle || '团队运行总览',
    runtimeLabel,
    online,
    total: input.agents.length,
    working,
    discussing,
    resting,
    departments: STUDIO_DEPARTMENTS.map((department) => ({
      id: department.id,
      label: department.label,
      short: department.short,
      count: input.agents.filter((agent) => agent.department === department.id).length,
      accent: resolveStudioAccentHex(department.color, department.accent),
    })),
    tasks,
  };

  return {
    metrics,
    bubbleTitle,
    bubbleSub,
    zzzTitle,
    core,
    whiteboard: {
      title: clampText(
        input.selectedSessionTitle ?? input.topSummary.title ?? 'TEAM PLAN',
        16,
      ).toUpperCase(),
      badge: runtimeLabel,
      notes: notes.slice(0, 5),
      checks,
      chartLabel: 'ACTIVITY',
      chartValues: chartValues.slice(0, 6),
    },
  };
}
