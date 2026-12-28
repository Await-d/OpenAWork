/**
 * team-studio · 程序化几何
 *
 * 角色网格（work / discuss / rest / walk 姿态）、桌沿笔电、数据舞台 / 部门占比数据环 /
 * 数据流 / 粒子等动态几何，以及 floating card / 白板槽位。静态办公环境见 scene-geometry.ts。
 */

import { M4, TAU } from './math.js';
import type { MeshData, StudioPose, Vec3 } from './types.js';
import {
  CHARACTER_STYLE_POOL,
  DECK_RADIUS,
  DEPT_SEAT_IDS,
  STAGE_RADIUS,
  STAGE_TOP,
  STUDIO_DEPARTMENT_BY_ID,
  TABLE_RADIUS,
  WHITEBOARD_STAGE,
  getSeatLayout,
  parseSeatId,
  type CharacterStyle,
} from './studio-data.js';
import {
  GeoBuilder,
  LAPTOP_HALF_DEPTH,
  addLimb,
  buildParticleData,
  memberFloorFrame,
  quadraticPoints,
} from './geo-builder.js';
import { buildStaticBuilders } from './scene-geometry.js';

export {
  GeoBuilder,
  memberFloorFrame,
  memberLaptopFrame,
  memberSeatFrame,
  memberWorldPoint,
} from './geo-builder.js';

/* ── character builder (seated, origin at seat top, facing +Z) ───────── */

export interface FigureData {
  body: Record<string, MeshData>;
  head: Record<string, MeshData>;
}

type CharacterBuildStyle = CharacterStyle & { pose: StudioPose };

export function buildCharacterData(style: CharacterBuildStyle, seatY: number): FigureData {
  const B: Record<string, GeoBuilder> = {};
  const H: Record<string, GeoBuilder> = {};
  const gb = (map: Record<string, GeoBuilder>, key: string): GeoBuilder => {
    const existing = map[key];
    if (existing) return existing;
    const created = new GeoBuilder();
    map[key] = created;
    return created;
  };

  // torso, neck, hips
  gb(B, 'shirt')
    .push(M4.translation(0, 0.27, 0))
    .superEllipsoid(0.21, 0.255, 0.165, 0.62, 24, 14)
    .pop();
  gb(B, 'skin')
    .push(M4.translation(0, 0.53, 0))
    .cylinder(0.065, 0.07, 0.12, 14, false, false)
    .pop();
  gb(B, 'pants')
    .push(M4.translation(0, 0.04, 0.02))
    .superEllipsoid(0.19, 0.11, 0.17, 0.7, 20, 10)
    .pop();

  if (style.pose === 'walk') {
    // 行走：直立双腿拆成独立网格（原点在髋关节，渲染时绕髋前后摆动），脚底落在地面。
    const legBottom = -(seatY + 0.04);
    const shoeCenterY = legBottom + 0.055;
    const ankleY = shoeCenterY + 0.06;
    const kneeY = -0.22;
    for (const sx of [-1, 1] as const) {
      const leg = gb(B, sx < 0 ? 'legL' : 'legR');
      leg
        .push(M4.translation(0, kneeY / 2, 0))
        .superEllipsoid(0.085, Math.abs(kneeY) / 2 + 0.02, 0.085, 0.85, 14, 10)
        .pop();
      const shinTop = kneeY + 0.02;
      const shinBottom = ankleY;
      leg
        .push(M4.translation(0, (shinTop + shinBottom) / 2, 0.01))
        .superEllipsoid(0.07, Math.abs(shinTop - shinBottom) / 2 + 0.01, 0.075, 0.85, 12, 10)
        .pop();
      const shoe = gb(B, sx < 0 ? 'shoeL' : 'shoeR');
      shoe
        .push(M4.translation(0, shoeCenterY, 0.07))
        .superEllipsoid(0.088, 0.058, 0.145, 0.8, 16, 10)
        .pop();
    }
  } else {
    for (const sx of [-1, 1]) {
      // thighs + shins + shoes（坐姿：大腿前伸、小腿垂直落地）
      gb(B, 'pants')
        .push(M4.translation(sx * 0.105, 0.055, 0.2))
        .superEllipsoid(0.085, 0.085, 0.22, 0.85, 16, 10)
        .pop();
      const topY = 0.02;
      const botY = -seatY + 0.085;
      gb(B, 'pants')
        .push(M4.translation(sx * 0.105, (topY + botY) / 2, 0.37))
        .superEllipsoid(0.07, (topY - botY) / 2, 0.075, 0.85, 14, 10)
        .pop();
      gb(B, 'shoes')
        .push(M4.translation(sx * 0.105, -seatY + 0.06, 0.43))
        .superEllipsoid(0.088, 0.058, 0.145, 0.8, 16, 10)
        .pop();
    }
  }

  // 双臂拆成独立网格（袖子 / 手），几何原点在肩关节，渲染时按状态绕肩摆动。
  const addArm = (sx: -1 | 1, elbow: Vec3, wrist: Vec3, hand: Vec3, handRadius: number): void => {
    const shoulder: Vec3 = [sx * 0.205, 0.43, 0];
    const rel = (p: Vec3): Vec3 => [p[0] - shoulder[0], p[1] - shoulder[1], p[2] - shoulder[2]];
    const sleeve = gb(B, sx < 0 ? 'sleeveL' : 'sleeveR');
    const skin = gb(B, sx < 0 ? 'handL' : 'handR');
    const e = rel(elbow);
    const w = rel(wrist);
    addLimb(sleeve, [0, 0, 0], e, 0.062);
    addLimb(sleeve, e, w, 0.055);
    const h = rel(hand);
    skin
      .push(M4.translation(h[0], h[1], h[2]))
      .sphere(handRadius, 12, 10)
      .pop();
  };

  if (style.pose === 'walk') {
    // 行走：双臂自然前后摆动（渲染时绕肩交替摆动）
    addArm(-1, [-0.26, 0.26, -0.12], [-0.2, 0.14, 0.1], [-0.19, 0.12, 0.12], 0.06);
    addArm(1, [0.26, 0.26, 0.12], [0.2, 0.14, 0.28], [0.19, 0.12, 0.3], 0.06);
  } else if (style.pose === 'work') {
    for (const sx of [-1, 1] as const) {
      addArm(
        sx,
        [sx * 0.255, 0.255, 0.16],
        [sx * 0.135, 0.37, 0.46],
        [sx * 0.135, 0.37, 0.48],
        0.06,
      );
    }
  } else if (style.pose === 'discuss') {
    // left arm relaxed
    addArm(-1, [-0.275, 0.26, 0.1], [-0.2, 0.12, 0.22], [-0.19, 0.1, 0.25], 0.06);
    // right arm raised, gesturing
    addArm(1, [0.34, 0.39, 0.1], [0.31, 0.58, 0.18], [0.305, 0.62, 0.2], 0.065);
  } else {
    // resting: hands holding a mug
    for (const sx of [-1, 1] as const) {
      addArm(
        sx,
        [sx * 0.275, 0.27, 0.1],
        [sx * 0.105, 0.24, 0.29],
        [sx * 0.095, 0.235, 0.32],
        0.06,
      );
    }
    const prop = gb(B, 'prop');
    prop
      .push(M4.translation(0, 0.25, 0.36))
      .cylinder(0.068, 0.062, 0.115, 16, true, true)
      .pop();
    prop
      .push(M4.chain(M4.translation(0.078, 0.25, 0.36), M4.rotationY(Math.PI / 2)))
      .torus(0.042, 0.013, 16, 6)
      .pop()
      .pop();
  }

  // chest badge
  gb(B, 'accent')
    .push(M4.translation(0, 0.34, 0.165))
    .superEllipsoid(0.055, 0.07, 0.025, 0.5, 12, 8)
    .pop();

  /* ── head (origin at neck pivot) ── */
  const skin = gb(H, 'skin');
  const hair = gb(H, 'hair');
  const dark = gb(H, 'dark');
  const white = gb(H, 'white');
  const cheek = gb(H, 'cheek');
  const extra = gb(H, 'extra');

  skin
    .push(M4.translation(0, 0.27, 0.01))
    .superEllipsoid(0.225, 0.205, 0.2, 0.9, 26, 18)
    .pop();
  for (const sx of [-1, 1]) {
    skin
      .push(M4.translation(sx * 0.212, 0.27, 0.0))
      .sphere(0.052, 12, 10)
      .pop();
  }

  if (style.closedEyes) {
    for (const sx of [-1, 1]) {
      dark
        .push(M4.chain(M4.translation(sx * 0.085, 0.29, 0.196), M4.rotationZ(sx * 0.08)))
        .superEllipsoid(0.042, 0.013, 0.02, 0.85, 12, 8)
        .pop();
    }
  } else {
    for (const sx of [-1, 1]) {
      dark
        .push(M4.translation(sx * 0.085, 0.29, 0.196))
        .superEllipsoid(0.032, 0.046, 0.022, 0.9, 14, 10)
        .pop();
      white
        .push(M4.translation(sx * 0.085 - 0.012, 0.307, 0.214))
        .sphere(0.011, 8, 6)
        .pop();
    }
  }

  // eyebrows
  for (const sx of [-1, 1]) {
    hair
      .push(M4.chain(M4.translation(sx * 0.085, 0.372, 0.182), M4.rotationZ(sx * -0.1)))
      .superEllipsoid(0.042, 0.012, 0.014, 0.7, 10, 6)
      .pop();
  }

  // blush
  for (const sx of [-1, 1]) {
    cheek
      .push(M4.translation(sx * 0.145, 0.225, 0.186))
      .superEllipsoid(0.048, 0.028, 0.014, 0.9, 12, 8)
      .pop();
  }

  // smile (U-shaped arc in XY plane)
  const mouth = gb(H, 'dark');
  mouth.push(M4.chain(M4.translation(0, 0.212, 0.2), M4.rotationX(Math.PI / 2)));
  mouth.torusArc(0.036, 0.011, -Math.PI / 2, Math.PI, 14, 6);
  mouth
    .push(M4.translation(0.036, 0, 0))
    .sphere(0.011, 8, 6)
    .pop();
  mouth
    .push(M4.translation(-0.036, 0, 0))
    .sphere(0.011, 8, 6)
    .pop();
  mouth.pop();

  // base hair: back + top
  hair
    .push(M4.translation(0, 0.27, -0.105))
    .superEllipsoid(0.238, 0.2, 0.14, 0.8, 24, 14)
    .pop();
  hair
    .push(M4.translation(0, 0.4, -0.02))
    .superEllipsoid(0.238, 0.135, 0.218, 0.8, 24, 14)
    .pop();
  hair
    .push(M4.translation(0, 0.4, 0.162))
    .superEllipsoid(0.15, 0.052, 0.06, 0.75, 18, 10)
    .pop();

  const hs = style.hairStyle;
  if (hs === 'bob') {
    for (const sx of [-1, 1]) {
      hair
        .push(M4.translation(sx * 0.202, 0.25, 0.02))
        .superEllipsoid(0.07, 0.15, 0.13, 0.8, 18, 12)
        .pop();
    }
    hair
      .push(M4.chain(M4.translation(-0.08, 0.405, 0.168), M4.rotationZ(0.18)))
      .superEllipsoid(0.09, 0.045, 0.055, 0.8, 14, 8)
      .pop();
  } else if (hs === 'bun') {
    hair
      .push(M4.translation(0, 0.555, -0.13))
      .sphere(0.11, 18, 14)
      .pop();
    extra
      .push(M4.chain(M4.translation(0, 0.5, -0.12), M4.rotationX(0.45)))
      .torus(0.072, 0.022, 18, 6)
      .pop();
  } else if (hs === 'cap') {
    // baseball cap over short hair
    extra
      .push(M4.translation(0, 0.452, 0.0))
      .superEllipsoid(0.245, 0.115, 0.228, 0.7, 24, 12)
      .pop();
    extra
      .push(M4.chain(M4.translation(0, 0.428, 0.205), M4.rotationX(0.14)))
      .superEllipsoid(0.205, 0.03, 0.15, 0.5, 20, 8)
      .pop();
    white
      .push(M4.translation(0, 0.568, 0.0))
      .sphere(0.035, 12, 8)
      .pop();
  } else if (hs === 'long') {
    hair
      .push(M4.translation(0, 0.12, -0.125))
      .superEllipsoid(0.225, 0.27, 0.1, 0.8, 22, 14)
      .pop();
    for (const sx of [-1, 1]) {
      hair
        .push(M4.translation(sx * 0.205, 0.17, 0.02))
        .superEllipsoid(0.065, 0.23, 0.1, 0.8, 16, 12)
        .pop();
    }
    hair
      .push(M4.chain(M4.translation(0.06, 0.405, 0.168), M4.rotationZ(-0.16)))
      .superEllipsoid(0.1, 0.048, 0.055, 0.8, 14, 8)
      .pop();
  } else if (hs === 'ponytail') {
    hair
      .push(M4.chain(M4.translation(0, 0.36, -0.27), M4.rotationX(0.25)))
      .superEllipsoid(0.09, 0.09, 0.14, 0.85, 16, 10)
      .pop();
    hair
      .push(M4.chain(M4.translation(0.02, 0.24, -0.31), M4.rotationX(-0.2)))
      .superEllipsoid(0.08, 0.075, 0.15, 0.85, 16, 10)
      .pop();
    extra
      .push(M4.chain(M4.translation(0, 0.43, -0.205), M4.rotationX(0.7)))
      .torus(0.068, 0.024, 18, 6)
      .pop();
    hair
      .push(M4.chain(M4.translation(-0.08, 0.405, 0.168), M4.rotationZ(0.18)))
      .superEllipsoid(0.085, 0.045, 0.055, 0.8, 14, 8)
      .pop();
  } else {
    // short
    hair
      .push(M4.chain(M4.translation(0.04, 0.545, 0.02), M4.rotationZ(-0.2)))
      .superEllipsoid(0.06, 0.05, 0.07, 0.8, 12, 8)
      .pop();
    hair
      .push(M4.chain(M4.translation(-0.07, 0.405, 0.168), M4.rotationZ(0.14)))
      .superEllipsoid(0.085, 0.042, 0.055, 0.8, 14, 8)
      .pop();
  }

  if (style.glasses) {
    for (const sx of [-1, 1]) {
      dark
        .push(M4.chain(M4.translation(sx * 0.085, 0.292, 0.216), M4.rotationX(Math.PI / 2)))
        .torus(0.058, 0.009, 20, 6)
        .pop();
    }
    dark
      .push(M4.translation(0, 0.295, 0.216))
      .box(0.05, 0.012, 0.012)
      .pop();
  }

  const pack = (map: Record<string, GeoBuilder>): Record<string, MeshData> => {
    const out: Record<string, MeshData> = {};
    for (const key of Object.keys(map)) {
      const builder = map[key]!;
      if (builder.pos.length > 0) out[key] = builder.toData();
    }
    return out;
  };

  return { body: pack(B), head: pack(H) };
}

/* ── dynamic / shared meshes ─────────────────────────────────────────── */

/**
 * 按造型池下标 + 座位高度 + 姿态构建角色网格。
 * 造型不再绑定固定座位：同一成员（styleIndex 稳定）换座位只改 seatY 与位置。
 */
export function buildFigureData(styleIndex: number, seatY: number, pose: StudioPose): FigureData {
  const pool = CHARACTER_STYLE_POOL;
  const base = pool[((styleIndex % pool.length) + pool.length) % pool.length] ?? pool[0]!;
  const style: CharacterBuildStyle = { ...base, pose };
  return buildCharacterData(style, seatY);
}

export interface GeometryData {
  staticData: Record<string, MeshData>;
  shadowData: MeshData;
  crownData: MeshData;
  /** 工作态桌沿笔电：外壳（底座 + 屏盖）与发光屏幕，原点在底座底面中心、+Z 朝桌心。 */
  laptopShellData: MeshData;
  laptopScreenData: MeshData;
  /** 部门占比数据环的切片网格（48 片，渲染时按部门人数分配着色）。 */
  ringSlices: MeshData[];
  floorDisc: MeshData;
  stageDisc: MeshData;
  unitDisc: MeshData;
  unitSphere: MeshData;
  /** 单位圆环（半径 1、管径 0.055），用于跨层级交互的落点 / 起点扩散光环。 */
  unitRing: MeshData;
  /** 数据流飘带：按 `DEPT_SEAT_IDS` 顺序每个部门席位一条（渲染时按 getSeatIndex 取用）。 */
  ribbons: MeshData[];
  particles: { positions: Float32Array; data: Float32Array; count: number };
  quad2D: Float32Array;
}

/** 中央部门占比数据环：切片数 / 半径 / 管径 / 高度（与 stage 顶部齐平嵌入）。 */
export const RING_SLICE_COUNT = 48;
export const RING_RADIUS = 1.62;
export const RING_TUBE = 0.14;
export const RING_Y = 0.3;

function buildDynamicData(): GeometryData {
  const { S, shadow } = buildStaticBuilders();

  const staticData: Record<string, MeshData> = {};
  for (const key of Object.keys(S)) staticData[key] = S[key]!.toData();
  const shadowData = shadow.toData();

  const single = (fn: (b: GeoBuilder) => void): MeshData => {
    const b = new GeoBuilder();
    fn(b);
    return b.toData();
  };

  // 领队王冠：跟随头部骨骼渲染（几何原点对齐颈部枢轴）。
  const crownData = single((b) => {
    b.push(M4.translation(0, 0.535, 0))
      .torus(0.155, 0.032, 22, 8)
      .pop();
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * TAU;
      const x = Math.sin(a) * 0.155;
      const z = Math.cos(a) * 0.155;
      b.push(M4.translation(x, 0.59, z))
        .cylinder(0.008, 0.035, 0.11, 8, true, true)
        .pop();
      b.push(M4.translation(x, 0.65, z))
        .sphere(0.018, 8, 6)
        .pop();
    }
  });

  // 工作态桌沿笔电：底座 + 后倾屏盖（外壳）与屏幕发光面；原点在底座底面中心、+Z 朝桌心。
  const laptopHinge = M4.chain(
    M4.translation(0, 0.022, LAPTOP_HALF_DEPTH - 0.01),
    M4.rotationX(0.32),
  );
  const laptopShellData = single((b) => {
    b.push(M4.translation(0, 0.011, 0))
      .superEllipsoid(0.17, 0.011, LAPTOP_HALF_DEPTH, 0.35, 18, 8)
      .pop();
    b.push(laptopHinge)
      .push(M4.translation(0, 0.11, 0))
      .superEllipsoid(0.17, 0.11, 0.009, 0.35, 18, 8)
      .pop()
      .pop();
  });
  const laptopScreenData = single((b) => {
    b.push(laptopHinge)
      .push(M4.translation(0, 0.112, -0.01))
      .superEllipsoid(0.145, 0.085, 0.004, 0.35, 16, 6)
      .pop()
      .pop();
  });

  // 部门占比数据环：48 片等角环切，渲染时按各部门人数占比分配切片并用部门色着色。
  const ringSlices: MeshData[] = [];
  const sliceStep = TAU / RING_SLICE_COUNT;
  const sliceGap = 0.03;
  for (let i = 0; i < RING_SLICE_COUNT; i++) {
    const start = i * sliceStep + sliceGap / 2;
    const arc = sliceStep - sliceGap;
    ringSlices.push(
      single((b) =>
        b
          .push(M4.translation(0, RING_Y, 0))
          .torusArc(RING_RADIUS, RING_TUBE, start, arc, 4, 10)
          .pop(),
      ),
    );
  }

  const floorDisc = single((b) =>
    b
      .push(M4.translation(0, 0.008, 0))
      .disc(DECK_RADIUS - 0.03, 96)
      .pop(),
  );
  const stageDisc = single((b) =>
    b
      .push(M4.translation(0, STAGE_TOP + 0.004, 0))
      .disc(STAGE_RADIUS - 0.02, 80)
      .pop(),
  );
  const unitDisc = single((b) => b.disc(1, 64));
  const unitSphere = single((b) => b.sphere(1, 28, 20));
  const unitRing = single((b) => b.torus(1, 0.055, 48, 8));

  // dashed data ribbons: stage edge → each department roundtable seat（按部门席位预先烘焙）
  const ribbons: MeshData[] = [];
  const ribbonStarts = new Map<string, [number, number]>();
  for (const seatId of DEPT_SEAT_IDS) {
    const L = getSeatLayout(seatId);
    const parsed = parseSeatId(seatId);
    const dept = STUDIO_DEPARTMENT_BY_ID[parsed?.department ?? 'pm1'];
    const [cx, cz] = dept.center;
    // 起点：舞台边缘朝向部门中心的一点（同部门各席共用）。
    let start = ribbonStarts.get(dept.id);
    if (!start) {
      const cl = Math.hypot(cx, cz) || 1;
      const sr = STAGE_RADIUS + 0.2;
      start = [(cx / cl) * sr, (cz / cl) * sr];
      ribbonStarts.set(dept.id, start);
    }
    // 终点：席位方向上的圆桌外沿（桌边与成员之间），飘带从桌外绕到成员身侧。
    const dx = L.pos[0] - cx;
    const dz = L.pos[1] - cz;
    const dl = Math.hypot(dx, dz) || 1;
    const ux = dx / dl;
    const uz = dz / dl;
    const ex = cx + ux * (TABLE_RADIUS + 0.32);
    const ez = cz + uz * (TABLE_RADIUS + 0.32);
    // 控制点：沿「舞台方向 ↔ 席位方向」的角平分线外扩，避免飘带从圆桌正下方穿过。
    const vx = start[0] - cx;
    const vz = start[1] - cz;
    const vl = Math.hypot(vx, vz) || 1;
    const bx = vx / vl + ux;
    const bz = vz / vl + uz;
    const bl = Math.hypot(bx, bz);
    let px: number;
    let pz: number;
    if (bl < 0.2) {
      // 席位正对舞台一侧：直线连接即可（不经过圆桌）。
      px = (start[0] + ex) / 2;
      pz = (start[1] + ez) / 2;
    } else {
      const cr = TABLE_RADIUS + 1.0;
      px = cx + (bx / bl) * cr;
      pz = cz + (bz / bl) * cr;
    }
    const pts = quadraticPoints([start[0], 0.036, start[1]], [px, 0.036, pz], [ex, 0.036, ez], 18);
    ribbons.push(single((b) => b.ribbon(pts, 0.1)));
  }

  return {
    staticData,
    shadowData,
    crownData,
    laptopShellData,
    laptopScreenData,
    ringSlices,
    floorDisc,
    stageDisc,
    unitDisc,
    unitSphere,
    unitRing,
    ribbons,
    particles: buildParticleData(180),
    quad2D: new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
  };
}

/* ── floating card / whiteboard slots (billboard positions) ──────────── */

export interface CardSlot {
  tex: number;
  pos: Vec3;
  w: number;
  h: number;
  kind: 'metric' | 'bubble' | 'zzz';
}

export function buildCardSlots(): CardSlot[] {
  const slots: CardSlot[] = [];
  const add = (tex: number, pos: Vec3, w: number, h: number, kind: CardSlot['kind']): void => {
    slots.push({ tex, pos, w, h, kind });
  };

  // 4 metric cards framing the data stage（给中央全息看板让出中轴，四张卡沿外圈错落排布）
  add(0, [-4.8, 3.3, 0.25], 1.5, 0.75, 'metric');
  add(1, [4.85, 3.5, 0.05], 1.5, 0.75, 'metric');
  add(2, [-4.3, 5.2, -1.0], 1.3, 0.65, 'metric');
  add(3, [3.6, 5.3, -1.0], 1.3, 0.65, 'metric');

  // discussion bubble beside the stage + resting Zzz（浮在舞台两侧的通道上方，避开部门圆桌）
  add(4, [2.9, 1.55, 0.55], 0.78, 0.39, 'bubble');
  add(5, [-2.9, 1.86, -0.55], 0.7, 0.35, 'zzz');

  return slots;
}

export const WHITEBOARD_SLOT: { pos: Vec3; w: number; h: number; tex: number } = {
  // 贴图浮在物理白板前 8cm，避免 16 位深度下与白色板面 z-fighting / 被板面遮挡。
  pos: [WHITEBOARD_STAGE.x, WHITEBOARD_STAGE.y, WHITEBOARD_STAGE.z + 0.08],
  w: WHITEBOARD_STAGE.w,
  h: WHITEBOARD_STAGE.h,
  tex: 6,
};

let geometryDataCache: GeometryData | null = null;

/**
 * 场景静态 / 动态几何是纯函数结果，跨渲染器实例缓存：
 * 切换全屏或离开后回到 office tab 时不必重新生成全部网格，降低重建卡顿。
 */
export function buildGeometryData(): GeometryData {
  if (!geometryDataCache) geometryDataCache = buildDynamicData();
  return geometryDataCache;
}
