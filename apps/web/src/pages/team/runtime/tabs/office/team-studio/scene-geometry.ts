/**
 * team-studio · 静态办公环境几何（部门圆桌 + 工作区 + 休息区）
 *
 * 4 个层级部门（规划 / 管控 / 执行 / 评审）各占一张圆桌：桌面 + 部门色边环 +
 * 桌面物件 + 每部门 16 把椅子（内圈 8 + 外圈 8，与 getSeatLayout 的座位完全一致）；
 * 前排弧形工作区（工位桌 + 工作椅，工作态成员在此办公）与左侧休息区（弧形沙发 +
 * 单人椅 + 茶几，休息态成员在此放松）；另有后景白板（拱窗前）、书架、植物、吊灯、
 * 拱窗与云朵装饰。
 */

import { M4, TAU } from './math.js';
import type { Vec3 } from './types.js';
import {
  DECK_RADIUS,
  MAX_DEPT_SEATS,
  REST_COFFEE_TABLE,
  REST_SEAT_IDS,
  REST_SOFA_CENTER,
  STAGE_RADIUS,
  STAGE_TOP,
  STUDIO_DEPARTMENTS,
  TABLE_RADIUS,
  TABLE_TOP,
  WHITEBOARD_STAGE,
  WORK_DESK_DISTANCE,
  WORK_SEAT_IDS,
  getSeatLayout,
  makeSeatId,
  type StudioDepartmentDef,
} from './studio-data.js';
import { GeoBuilder, mulberry32 } from './geo-builder.js';

/* ── static environment ──────────────────────────────────────────────── */

function sceneGroup(S: Record<string, GeoBuilder>, key: string): GeoBuilder {
  const existing = S[key];
  if (existing) return existing;
  const created = new GeoBuilder();
  S[key] = created;
  return created;
}

function addPlant(
  S: Record<string, GeoBuilder>,
  x: number,
  z: number,
  s: number,
  potKey: string,
  seed: number,
): void {
  const rnd = mulberry32(seed);
  const pot = sceneGroup(S, potKey);
  pot
    .push(M4.translation(x, 0.17 * s, z))
    .cylinder(0.27 * s, 0.19 * s, 0.34 * s, 18, true, false)
    .pop();
  pot
    .push(M4.translation(x, 0.34 * s, z))
    .torus(0.285 * s, 0.04 * s, 20, 8)
    .pop();
  sceneGroup(S, 'woodDark')
    .push(M4.translation(x, 0.345 * s, z))
    .cylinder(0.235 * s, 0.235 * s, 0.02 * s, 16, true, true)
    .pop();

  const leafKeys: string[] = ['leaf', 'leafLight', 'leafDark'];
  for (let i = 0; i < 7; i++) {
    const ang = (i / 7) * TAU + rnd() * 0.55;
    const len = (0.5 + rnd() * 0.5) * s;
    const out = (0.26 + rnd() * 0.26) * s;
    const bx = x + Math.cos(ang) * 0.05 * s;
    const bz = z + Math.sin(ang) * 0.05 * s;
    const by = 0.35 * s;
    const mx = x + Math.cos(ang) * out * 0.55;
    const mz = z + Math.sin(ang) * out * 0.55;
    const my = by + len * 0.55;
    const tx = x + Math.cos(ang) * out;
    const tz = z + Math.sin(ang) * out;
    const ty = by + len;
    sceneGroup(S, 'leafDark')
      .push(M4.identity())
      .tube(
        [
          [bx, by, bz],
          [mx, my, mz],
          [tx, ty, tz],
        ],
        0.028 * s,
        0.018 * s,
        6,
      )
      .pop();
    const lk = leafKeys[i % 3]!;
    sceneGroup(S, lk)
      .push(
        M4.chain(
          M4.translation(tx, ty, tz),
          M4.rotationY(Math.atan2(Math.cos(ang), Math.sin(ang))),
          M4.rotationX(-0.38 - rnd() * 0.35),
        ),
      )
      .superEllipsoid(0.135 * s, 0.036 * s, 0.24 * s, 0.7, 16, 8)
      .pop();
  }
}

function addPendantLamp(
  S: Record<string, GeoBuilder>,
  x: number,
  y: number,
  z: number,
  shadeKey: string,
): void {
  sceneGroup(S, 'charcoal')
    .push(M4.translation(x, (y + 0.12 + 8.6) / 2, z))
    .cylinder(0.012, 0.012, 8.6 - (y + 0.12), 8, false, false)
    .pop();
  sceneGroup(S, shadeKey)
    .push(M4.translation(x, y, z))
    .cylinder(0.075, 0.31, 0.27, 22, true, false)
    .pop();
  sceneGroup(S, shadeKey)
    .push(M4.translation(x, y - 0.135, z))
    .torus(0.31, 0.028, 24, 6)
    .pop();
  sceneGroup(S, 'lampGlow')
    .push(M4.translation(x, y - 0.13, z))
    .sphere(0.105, 16, 12)
    .pop();
}

function addCloud(
  S: Record<string, GeoBuilder>,
  angle: number,
  radius: number,
  y: number,
  scale: number,
  seed: number,
): void {
  const rnd = mulberry32(seed);
  const cx = Math.sin(angle) * radius;
  const cz = Math.cos(angle) * radius;
  for (let i = 0; i < 6; i++) {
    const ox = (rnd() - 0.5) * 2.8 * scale;
    const oz = (rnd() - 0.5) * 1.0 * scale;
    const oy = (rnd() - 0.5) * 0.34 * scale;
    const sz = (0.55 + rnd() * 0.45) * scale;
    sceneGroup(S, 'cloud')
      .push(M4.translation(cx + ox, y + oy, cz + oz))
      .superEllipsoid(1.15 * sz, 0.44 * sz, 0.66 * sz, 0.8, 18, 10)
      .pop();
  }
}

/* ── chairs / functional zones ───────────────────────────────────────── */

/** 一把工作椅 / 圆桌椅（坐垫 + 靠背 + 四腿 + 软阴影）。 */
function addChair(
  S: Record<string, GeoBuilder>,
  shadow: GeoBuilder,
  seat: { pos: [number, number]; yaw: number },
  tone: string,
): void {
  const gb = (key: string): GeoBuilder => sceneGroup(S, key);
  const base = M4.chain(M4.translation(seat.pos[0], 0, seat.pos[1]), M4.rotationY(seat.yaw));
  gb(tone)
    .push(base)
    .push(M4.translation(0, 0.4, 0))
    .superEllipsoid(0.235, 0.065, 0.22, 0.55, 18, 8)
    .pop()
    .pop();
  gb(tone)
    .push(base)
    .push(M4.translation(0, 0.73, -0.245))
    .push(M4.rotationX(-0.1))
    .superEllipsoid(0.225, 0.2, 0.07, 0.55, 18, 8)
    .pop()
    .pop()
    .pop();
  for (const lx of [-0.17, 0.17]) {
    for (const lz of [-0.15, 0.11]) {
      gb('wood')
        .push(base)
        .push(M4.translation(lx, 0.19, lz))
        .cylinder(0.035, 0.03, 0.38, 6, true, true)
        .pop()
        .pop();
    }
  }
  shadow
    .push(base)
    .push(M4.translation(0, 0.03, 0))
    .shadowQuad(0.86, 0.86)
    .pop()
    .pop();
}

/** 工作区：开放式办公岛（2×4 背靠背工位，桌面与部门圆桌齐平，笔电由渲染器按工作态动态摆放）。 */
function addWorkZone(S: Record<string, GeoBuilder>, shadow: GeoBuilder): void {
  const gb = (key: string): GeoBuilder => sceneGroup(S, key);
  gb('skySoft')
    .push(M4.translation(0, 0.012, 7.5))
    .superEllipsoid(4.7, 0.012, 2.8, 0.65, 36, 8)
    .pop();
  gb('sky')
    .push(M4.chain(M4.translation(0, 0.032, 7.5), M4.scaling(4.62, 1, 2.72)))
    .torus(1, 0.014, 64, 6)
    .pop()
    .pop();
  for (const seatId of WORK_SEAT_IDS) {
    const seat = getSeatLayout(seatId);
    addChair(S, shadow, seat, 'sky');
    const fx = Math.sin(seat.yaw);
    const fz = Math.cos(seat.yaw);
    const cx = seat.pos[0] + fx * WORK_DESK_DISTANCE;
    const cz = seat.pos[1] + fz * WORK_DESK_DISTANCE;
    const desk = M4.chain(M4.translation(cx, 0, cz), M4.rotationY(seat.yaw));
    gb('cream')
      .push(desk)
      .push(M4.translation(0, TABLE_TOP - 0.045, 0))
      .superEllipsoid(0.58, 0.045, 0.3, 0.35, 22, 8)
      .pop()
      .pop();
    gb('sky')
      .push(desk)
      .push(M4.translation(0, TABLE_TOP - 0.062, 0.288))
      .superEllipsoid(0.5, 0.012, 0.018, 0.35, 16, 4)
      .pop()
      .pop();
    for (const lx of [-0.48, 0.48]) {
      for (const lz of [-0.2, 0.2]) {
        gb('white')
          .push(desk)
          .push(M4.translation(lx, 0.34, lz))
          .cylinder(0.035, 0.03, 0.68, 8, true, true)
          .pop()
          .pop();
      }
    }
    // 抽屉柜 + 金色拉手
    gb('cream')
      .push(desk)
      .push(M4.translation(0.74, 0.26, 0))
      .superEllipsoid(0.15, 0.26, 0.2, 0.35, 14, 8)
      .pop()
      .pop();
    gb('gold')
      .push(desk)
      .push(M4.translation(0.74, 0.32, -0.205))
      .sphere(0.022, 8, 6)
      .pop()
      .pop();
    gb('potCream')
      .push(desk)
      .push(M4.translation(-0.43, TABLE_TOP + 0.06, -0.14))
      .cylinder(0.06, 0.05, 0.1, 10, true, false)
      .pop()
      .pop();
    for (let k = 0; k < 3; k++) {
      const a = (k / 3) * TAU + 0.3;
      gb(k === 0 ? 'leafLight' : 'leaf')
        .push(
          M4.chain(
            M4.translation(
              -0.43 + Math.cos(a) * 0.04,
              TABLE_TOP + 0.16,
              -0.14 + Math.sin(a) * 0.04,
            ),
            M4.rotationY(-a),
            M4.rotationX(-0.5),
          ),
        )
        .superEllipsoid(0.045, 0.016, 0.08, 0.7, 8, 5)
        .pop()
        .pop()
        .pop();
    }
    gb('butter')
      .push(desk)
      .push(M4.translation(0.42, TABLE_TOP + 0.055, -0.1))
      .cylinder(0.05, 0.044, 0.1, 12, true, true)
      .pop()
      .pop();
    // 桌面小台灯（暖光灯泡）
    gb('charcoal')
      .push(desk)
      .push(M4.translation(0.43, TABLE_TOP + 0.02, 0.12))
      .cylinder(0.045, 0.05, 0.04, 10, true, true)
      .pop()
      .pop();
    gb('charcoal')
      .push(desk)
      .push(M4.translation(0.43, TABLE_TOP + 0.13, 0.12))
      .cylinder(0.012, 0.012, 0.2, 8, true, true)
      .pop()
      .pop();
    gb('butter')
      .push(desk)
      .push(M4.translation(0.43, TABLE_TOP + 0.26, 0.12))
      .cylinder(0.06, 0.11, 0.09, 14, true, false)
      .pop()
      .pop();
    gb('lampGlow')
      .push(desk)
      .push(M4.translation(0.43, TABLE_TOP + 0.22, 0.12))
      .sphere(0.035, 10, 8)
      .pop()
      .pop();
    shadow
      .push(desk)
      .push(M4.translation(0, 0.03, 0))
      .shadowQuad(1.35, 0.95)
      .pop()
      .pop();
  }
}

/** 休息区：右前休闲区（3 席沙发面向茶几 + 两张单人椅 + 茶几 + 落地灯）。 */
function addRestZone(S: Record<string, GeoBuilder>, shadow: GeoBuilder): void {
  const gb = (key: string): GeoBuilder => sceneGroup(S, key);
  const [sofaX, sofaZ] = REST_SOFA_CENTER;
  const [tableX, tableZ] = REST_COFFEE_TABLE;
  gb('coralSoft')
    .push(M4.translation(6.75, 0.012, 6.2))
    .superEllipsoid(1.85, 0.012, 2.45, 0.65, 32, 6)
    .pop();
  gb('coral')
    .push(M4.chain(M4.translation(6.75, 0.032, 6.2), M4.scaling(1.8, 1, 2.4)))
    .torus(1, 0.014, 48, 6)
    .pop()
    .pop();
  gb('coralSoft')
    .push(M4.translation(sofaX, 0.34, sofaZ))
    .superEllipsoid(0.46, 0.13, 1.8, 0.5, 24, 10)
    .pop();
  gb('coral')
    .push(M4.chain(M4.translation(sofaX + 0.45, 0.74, sofaZ), M4.rotationZ(-0.12)))
    .superEllipsoid(0.16, 0.42, 1.85, 0.55, 20, 10)
    .pop()
    .pop();
  for (const sz of [-1, 1]) {
    gb('coral')
      .push(M4.translation(sofaX, 0.56, sofaZ + sz * 1.8))
      .superEllipsoid(0.38, 0.2, 0.16, 0.5, 18, 8)
      .pop();
  }
  for (const lz of [-1.55, 1.55]) {
    for (const lx of [sofaX - 0.2, sofaX + 0.2]) {
      gb('wood')
        .push(M4.translation(lx, 0.11, sofaZ + lz))
        .cylinder(0.04, 0.035, 0.22, 8, true, true)
        .pop();
    }
  }
  gb('butter')
    .push(M4.chain(M4.translation(sofaX + 0.17, 0.62, sofaZ - 1.25), M4.rotationY(-0.2)))
    .superEllipsoid(0.12, 0.15, 0.08, 0.6, 12, 8)
    .pop()
    .pop();
  gb('sky')
    .push(M4.chain(M4.translation(sofaX + 0.17, 0.62, sofaZ + 1.25), M4.rotationY(0.2)))
    .superEllipsoid(0.12, 0.15, 0.08, 0.6, 12, 8)
    .pop()
    .pop();
  shadow
    .push(M4.translation(sofaX, 0.03, sofaZ))
    .shadowQuad(1.7, 4.0)
    .pop();
  // 茶几 + 杯子 / 小书
  gb('wood')
    .push(M4.translation(tableX, 0.36, tableZ))
    .cylinder(0.42, 0.42, 0.05, 22, true, true)
    .pop();
  gb('woodDark')
    .push(M4.translation(tableX, 0.18, tableZ))
    .cylinder(0.07, 0.09, 0.34, 12, true, true)
    .pop();
  gb('butter')
    .push(M4.translation(tableX - 0.05, 0.445, tableZ + 0.14))
    .cylinder(0.05, 0.044, 0.1, 12, true, true)
    .pop();
  gb('sky')
    .push(M4.chain(M4.translation(tableX + 0.13, 0.405, tableZ - 0.16), M4.rotationY(0.5)))
    .superEllipsoid(0.13, 0.02, 0.09, 0.35, 12, 5)
    .pop()
    .pop();
  shadow
    .push(M4.translation(tableX, 0.03, tableZ))
    .shadowQuad(1.05, 1.05)
    .pop();
  // 落地灯（沙发旁）
  gb('woodDark')
    .push(M4.translation(8.35, 0.9, 4.45))
    .cylinder(0.025, 0.03, 1.8, 8, true, true)
    .pop();
  gb('woodDark')
    .push(M4.translation(8.35, 0.04, 4.45))
    .cylinder(0.18, 0.22, 0.08, 14, true, true)
    .pop();
  gb('butter')
    .push(M4.translation(8.35, 1.72, 4.45))
    .cylinder(0.16, 0.3, 0.32, 18, true, false)
    .pop();
  gb('lampGlow')
    .push(M4.translation(8.35, 1.58, 4.45))
    .sphere(0.09, 12, 10)
    .pop();
  // 两张单人椅（休息区席位 3 / 4）
  for (const seatId of REST_SEAT_IDS.slice(3)) {
    const seat = getSeatLayout(seatId);
    const base = M4.chain(M4.translation(seat.pos[0], 0, seat.pos[1]), M4.rotationY(seat.yaw));
    gb('coralSoft')
      .push(base)
      .push(M4.translation(0, 0.34, 0))
      .superEllipsoid(0.38, 0.13, 0.36, 0.55, 20, 10)
      .pop()
      .pop();
    gb('coral')
      .push(base)
      .push(M4.translation(0, 0.72, -0.3))
      .push(M4.rotationX(-0.1))
      .superEllipsoid(0.34, 0.22, 0.08, 0.55, 18, 8)
      .pop()
      .pop()
      .pop();
    for (const sx of [-1, 1]) {
      gb('coral')
        .push(base)
        .push(M4.translation(sx * 0.36, 0.55, 0.02))
        .superEllipsoid(0.08, 0.14, 0.3, 0.55, 12, 8)
        .pop()
        .pop();
    }
    for (const lx of [-0.26, 0.26]) {
      for (const lz of [-0.2, 0.18]) {
        gb('wood')
          .push(base)
          .push(M4.translation(lx, 0.11, lz))
          .cylinder(0.035, 0.03, 0.22, 8, true, true)
          .pop()
          .pop();
      }
    }
    shadow
      .push(base)
      .push(M4.translation(0, 0.03, 0))
      .shadowQuad(0.95, 0.95)
      .pop()
      .pop();
  }
  // 窗边懒人沙发（休息区席位 7 / 8）
  for (const seatId of REST_SEAT_IDS.slice(7)) {
    const seat = getSeatLayout(seatId);
    const base = M4.chain(M4.translation(seat.pos[0], 0, seat.pos[1]), M4.rotationY(seat.yaw));
    const tone = seatId === 'rest:7' ? 'butter' : 'coralSoft';
    gb(tone)
      .push(base)
      .push(M4.translation(0, 0.16, 0.02))
      .superEllipsoid(0.5, 0.18, 0.48, 0.7, 20, 10)
      .pop()
      .pop();
    gb(tone)
      .push(base)
      .push(M4.translation(0, 0.42, -0.32))
      .push(M4.rotationX(-0.25))
      .superEllipsoid(0.42, 0.3, 0.16, 0.7, 18, 8)
      .pop()
      .pop()
      .pop();
    shadow
      .push(base)
      .push(M4.translation(0, 0.03, 0))
      .shadowQuad(1.2, 1.1)
      .pop()
      .pop();
  }
}

/** 茶水间 / 咖啡角：左前吧台 + 咖啡机 + 杯子 + 两张吧台凳。 */
function addPantryZone(S: Record<string, GeoBuilder>, shadow: GeoBuilder): void {
  const gb = (key: string): GeoBuilder => sceneGroup(S, key);
  gb('butterSoft')
    .push(M4.translation(-7.1, 0.012, 6.2))
    .superEllipsoid(1.45, 0.012, 2.0, 0.65, 28, 6)
    .pop();
  gb('butter')
    .push(M4.chain(M4.translation(-7.1, 0.032, 6.2), M4.scaling(1.42, 1, 1.97)))
    .torus(1, 0.014, 48, 6)
    .pop()
    .pop();
  const cx = -7.45;
  const cz = 6.2;
  // 吧台柜体 + 台面 + 薄荷色柜门 / 金色拉手
  gb('cream')
    .push(M4.translation(cx, 0.45, cz))
    .superEllipsoid(0.34, 0.45, 1.35, 0.35, 20, 10)
    .pop();
  gb('wood')
    .push(M4.translation(cx, 0.93, cz))
    .superEllipsoid(0.38, 0.05, 1.42, 0.35, 22, 6)
    .pop();
  for (const dz of [-1.0, 0, 1.0]) {
    gb('mint')
      .push(M4.translation(cx + 0.35, 0.45, cz + dz))
      .superEllipsoid(0.02, 0.3, 0.36, 0.35, 10, 8)
      .pop();
    gb('gold')
      .push(M4.translation(cx + 0.375, 0.5, cz + dz + 0.2))
      .sphere(0.02, 8, 6)
      .pop();
  }
  // 咖啡机 + 发光面板
  gb('charcoal')
    .push(M4.translation(cx, 1.2, cz - 0.65))
    .superEllipsoid(0.16, 0.24, 0.2, 0.35, 14, 8)
    .pop();
  gb('screenGlow')
    .push(M4.translation(cx + 0.165, 1.25, cz - 0.65))
    .superEllipsoid(0.012, 0.06, 0.08, 0.35, 8, 5)
    .pop();
  gb('butter')
    .push(M4.translation(cx + 0.1, 1.0, cz - 0.65))
    .cylinder(0.05, 0.04, 0.06, 10, true, true)
    .pop();
  // 杯子 / 玻璃罐 / 台面小盆栽
  const mugKeys = ['coral', 'sky', 'butter'];
  for (let i = 0; i < 3; i++) {
    gb(mugKeys[i]!)
      .push(M4.translation(cx, 1.06, cz - 0.1 + i * 0.22))
      .cylinder(0.05, 0.044, 0.1, 12, true, true)
      .pop();
  }
  gb('white')
    .push(M4.translation(cx, 1.12, cz + 0.95))
    .cylinder(0.08, 0.075, 0.2, 12, true, true)
    .pop();
  gb('potCream')
    .push(M4.translation(cx, 1.04, cz + 0.35))
    .cylinder(0.07, 0.06, 0.1, 10, true, false)
    .pop();
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * TAU + 0.4;
    gb(k % 2 ? 'leafLight' : 'leaf')
      .push(
        M4.chain(
          M4.translation(cx + Math.cos(a) * 0.05, 1.16, cz + 0.35 + Math.sin(a) * 0.05),
          M4.rotationY(-a),
          M4.rotationX(-0.5),
        ),
      )
      .superEllipsoid(0.05, 0.018, 0.09, 0.7, 8, 5)
      .pop()
      .pop();
  }
  shadow
    .push(M4.translation(cx, 0.03, cz))
    .shadowQuad(1.05, 3.25)
    .pop();
  // 吧台凳
  for (const [idx, sz] of [-0.55, 0.55].entries()) {
    const sx = -6.55;
    const szz = cz + sz;
    const tone = idx === 0 ? 'butter' : 'sky';
    gb(tone)
      .push(M4.translation(sx, 0.62, szz))
      .superEllipsoid(0.24, 0.06, 0.24, 0.55, 18, 8)
      .pop();
    gb('woodDark')
      .push(M4.translation(sx, 0.31, szz))
      .cylinder(0.05, 0.06, 0.6, 10, true, true)
      .pop();
    gb('woodDark')
      .push(M4.translation(sx, 0.03, szz))
      .cylinder(0.17, 0.19, 0.05, 14, true, true)
      .pop();
    shadow
      .push(M4.translation(sx, 0.03, szz))
      .shadowQuad(0.62, 0.62)
      .pop();
  }
}

/** 工作区旁的冲刺看板（站立白板 + 彩色便签），强化工作区展示。 */
function addScrumBoard(S: Record<string, GeoBuilder>, shadow: GeoBuilder): void {
  const gb = (key: string): GeoBuilder => sceneGroup(S, key);
  const bx = -5.55;
  const bz = 8.05;
  const yaw = -0.25;
  const base = M4.chain(M4.translation(bx, 0, bz), M4.rotationY(yaw));
  for (const sx of [-1, 1]) {
    gb('wood').tube(
      [
        [bx + Math.cos(yaw) * sx * 0.5, 0.02, bz - Math.sin(yaw) * sx * 0.5],
        [bx + Math.cos(yaw) * sx * 0.42, 1.4, bz - Math.sin(yaw) * sx * 0.42],
      ],
      0.032,
      0.028,
      8,
    );
  }
  gb('wood')
    .push(base)
    .push(M4.translation(0, 1.12, -0.03))
    .superEllipsoid(0.72, 0.48, 0.035, 0.25, 20, 8)
    .pop()
    .pop();
  gb('white')
    .push(base)
    .push(M4.translation(0, 1.12, 0))
    .superEllipsoid(0.66, 0.42, 0.03, 0.25, 20, 8)
    .pop()
    .pop();
  const notes: Array<[number, number, string]> = [
    [-0.42, 1.3, 'butter'],
    [-0.18, 1.3, 'coral'],
    [0.06, 1.3, 'sky'],
    [0.3, 1.3, 'mint'],
    [-0.42, 1.06, 'sky'],
    [-0.18, 1.06, 'butter'],
    [0.06, 1.06, 'coral'],
    [0.3, 1.06, 'butter'],
    [-0.42, 0.82, 'coral'],
    [-0.18, 0.82, 'mint'],
    [0.06, 0.82, 'butter'],
  ];
  for (const [nx, ny, key] of notes) {
    gb(key)
      .push(base)
      .push(M4.translation(nx, ny, 0.036))
      .superEllipsoid(0.09, 0.075, 0.012, 0.3, 8, 4)
      .pop()
      .pop();
  }
  shadow
    .push(base)
    .push(M4.translation(0, 0.03, 0))
    .shadowQuad(1.6, 0.5)
    .pop()
    .pop();
}

/* ── department roundtable ───────────────────────────────────────────── */

/**
 * 一张部门圆桌：桌面 + 部门色边环 + 桌面物件 + 固定席位椅子（内圈 8 + 外圈 8）。
 * 椅子位置与朝向完全由 `getSeatLayout(dept:slot)` 决定，保证成员落座与场景一致。
 */
function addDepartmentTable(
  S: Record<string, GeoBuilder>,
  shadow: GeoBuilder,
  dept: StudioDepartmentDef,
): void {
  const gb = (key: string): GeoBuilder => sceneGroup(S, key);
  const [cx, cz] = dept.center;
  // 椅子软垫 / 桌沿边环 / 吊灯共用部门色（PALETTE 中的粉彩材质 key）。
  const tone = dept.paletteKey;
  const tilt = dept.id === 'pm1' || dept.id === 'reviewer' ? 0.32 : -0.32;

  // 桌脚底座 + 立柱
  gb('woodDark')
    .push(M4.translation(cx, 0.3, cz))
    .cylinder(0.15, 0.2, 0.6, 18, false, false)
    .pop();
  gb('wood')
    .push(M4.translation(cx, 0.05, cz))
    .cylinder(0.5, 0.56, 0.1, 24, true, true)
    .pop();
  // 桌面 + 部门色边环
  gb('cream')
    .push(M4.translation(cx, TABLE_TOP - 0.045, cz))
    .superEllipsoid(TABLE_RADIUS, 0.06, TABLE_RADIUS, 0.5, 34, 10)
    .pop();
  gb(tone)
    .push(M4.translation(cx, TABLE_TOP, cz))
    .torus(TABLE_RADIUS - 0.04, 0.045, 44, 8)
    .pop();

  // 桌面中心：平板 + 屏幕
  gb('slate')
    .push(M4.chain(M4.translation(cx, TABLE_TOP + 0.045, cz), M4.rotationY(tilt)))
    .superEllipsoid(0.32, 0.016, 0.22, 0.35, 18, 6)
    .pop()
    .pop();
  gb('screenGlow')
    .push(M4.chain(M4.translation(cx, TABLE_TOP + 0.062, cz), M4.rotationY(tilt)))
    .superEllipsoid(0.28, 0.008, 0.18, 0.35, 18, 6)
    .pop()
    .pop();
  // 杯子 / 笔记本 / 小盆栽
  gb('coral')
    .push(M4.translation(cx + 0.62, TABLE_TOP + 0.055, cz + 0.34))
    .cylinder(0.055, 0.048, 0.105, 14, true, true)
    .pop();
  gb('sky')
    .push(M4.translation(cx - 0.6, TABLE_TOP + 0.055, cz - 0.3))
    .cylinder(0.055, 0.048, 0.105, 14, true, true)
    .pop();
  gb('white')
    .push(M4.chain(M4.translation(cx + 0.46, TABLE_TOP + 0.03, cz - 0.46), M4.rotationY(0.4)))
    .superEllipsoid(0.2, 0.018, 0.14, 0.35, 14, 6)
    .pop()
    .pop();
  gb('potCream')
    .push(M4.translation(cx - 0.42, TABLE_TOP + 0.06, cz + 0.44))
    .cylinder(0.075, 0.06, 0.11, 12, true, false)
    .pop();
  for (let k = 0; k < 3; k++) {
    const a = (k / 3) * TAU + 0.2;
    gb(k === 0 ? 'leafLight' : 'leaf')
      .push(
        M4.chain(
          M4.translation(
            cx - 0.42 + Math.cos(a) * 0.05,
            TABLE_TOP + 0.19,
            cz + 0.44 + Math.sin(a) * 0.05,
          ),
          M4.rotationY(-a),
          M4.rotationX(-0.5),
        ),
      )
      .superEllipsoid(0.055, 0.02, 0.1, 0.7, 10, 6)
      .pop()
      .pop();
  }
  shadow
    .push(M4.translation(cx, 0.03, cz))
    .shadowQuad(TABLE_RADIUS * 3.2, TABLE_RADIUS * 3.2)
    .pop();

  // 固定席位椅子（内圈 8 席 + 外圈 8 席）
  for (let slot = 0; slot < MAX_DEPT_SEATS; slot++) {
    addChair(S, shadow, getSeatLayout(makeSeatId(dept.id, slot)), tone);
  }
}

export function buildStaticBuilders(): { S: Record<string, GeoBuilder>; shadow: GeoBuilder } {
  const S: Record<string, GeoBuilder> = {};
  const gb = (key: string): GeoBuilder => sceneGroup(S, key);
  const shadow = new GeoBuilder();

  /* deck */
  gb('cream')
    .push(M4.translation(0, -0.21, 0))
    .cylinder(DECK_RADIUS, DECK_RADIUS, 0.42, 96, false, true)
    .pop();
  gb('white')
    .push(M4.translation(0, 0.01, 0))
    .torus(DECK_RADIUS - 0.01, 0.075, 120, 10)
    .pop();
  gb('coral')
    .push(M4.translation(0, -0.415, 0))
    .torus(DECK_RADIUS - 0.1, 0.04, 120, 8)
    .pop();

  /* stage base */
  gb('cream')
    .push(M4.translation(0, 0.08, 0))
    .cylinder(STAGE_RADIUS, STAGE_RADIUS + 0.03, 0.16, 80, false, true)
    .pop();
  gb('white')
    .push(M4.translation(0, 0.16, 0))
    .torus(STAGE_RADIUS, 0.055, 96, 8)
    .pop();
  shadow
    .push(M4.translation(0, STAGE_TOP + 0.012, 0))
    .shadowQuad(2.0, 1.25)
    .pop();

  /* 中央数据核基座：部门占比数据环围绕其外，全息团队看板悬浮其上 */
  gb('white')
    .push(M4.translation(0, 0.215, 0))
    .cylinder(0.62, 0.72, 0.1, 40, true, false)
    .pop();
  gb('cream')
    .push(M4.translation(0, 0.235, 0))
    .torus(0.66, 0.05, 44, 8)
    .pop();
  gb('gold')
    .push(M4.translation(0, 0.27, 0))
    .torus(0.34, 0.028, 32, 6)
    .pop();
  // 数据核环绕轨道：细圆环给三颗环绕数据珠明确的运行轨迹
  gb('skySoft')
    .push(M4.translation(0, 0.64, 0))
    .torus(0.86, 0.014, 56, 6)
    .pop();

  /* 3D clouds around the floating deck */
  const cloudSpecs: Array<[number, number, number, number, number]> = [
    [0.55, 14.2, -0.75, 1.0, 11],
    [2.45, 14.6, -0.95, 1.15, 23],
    [4.15, 14.0, -0.65, 0.95, 37],
    [5.55, 14.5, -0.9, 1.1, 51],
  ];
  for (const [a, r, y, s, seed] of cloudSpecs) addCloud(S, a, r, y, s, seed);

  /* ── 4 个部门圆桌 ── */
  for (const dept of STUDIO_DEPARTMENTS) addDepartmentTable(S, shadow, dept);

  /* ── 工作区（开放办公岛）、休息区（右前休闲区）与茶水间（左前咖啡角） ── */
  addWorkZone(S, shadow);
  addRestZone(S, shadow);
  addPantryZone(S, shadow);
  addScrumBoard(S, shadow);

  /* ── whiteboard easel at the back（拱窗前、舞台正后方） ── */
  {
    const bx = WHITEBOARD_STAGE.x;
    const bz = WHITEBOARD_STAGE.z;
    gb('wood')
      .push(M4.translation(bx, WHITEBOARD_STAGE.y, bz - 0.045))
      .superEllipsoid(1.16, 0.6, 0.035, 0.25, 24, 10)
      .pop();
    gb('white')
      .push(M4.translation(bx, WHITEBOARD_STAGE.y, bz))
      .superEllipsoid(WHITEBOARD_STAGE.w / 2, WHITEBOARD_STAGE.h / 2, 0.03, 0.25, 24, 10)
      .pop();
    for (const sx of [-1, 1]) {
      gb('wood').tube(
        [
          [bx + sx * 0.82, 0.02, bz - 0.04],
          [bx + sx * 0.68, 1.52, bz - 0.05],
        ],
        0.036,
        0.032,
        8,
      );
    }
    gb('wood').tube(
      [
        [bx, 0.02, bz - 0.5],
        [bx, 1.45, bz - 0.1],
      ],
      0.036,
      0.03,
      8,
    );
    gb('wood')
      .push(M4.translation(bx, 0.78, bz + 0.06))
      .superEllipsoid(0.78, 0.032, 0.08, 0.35, 18, 6)
      .pop();
    shadow
      .push(M4.translation(bx, 0.03, bz - 0.04))
      .shadowQuad(2.35, 0.85)
      .pop();
  }

  /* ── arch window at the back ── */
  {
    const wz = -10.55;
    const R = 2.6;
    const spring = 2.6;
    const pts: Vec3[] = [];
    for (let i = 0; i <= 22; i++) {
      const a = (i / 22) * Math.PI;
      pts.push([Math.cos(a) * R, spring + Math.sin(a) * R, wz]);
    }
    gb('white').tube(pts, 0.1, 0.1, 10);
    gb('white')
      .push(M4.translation(R, spring, wz))
      .sphere(0.1, 12, 10)
      .pop();
    gb('white')
      .push(M4.translation(-R, spring, wz))
      .sphere(0.1, 12, 10)
      .pop();
    for (const sx of [-1, 1]) {
      gb('white')
        .push(M4.translation(sx * R, spring / 2, wz))
        .cylinder(0.095, 0.11, spring, 12, false, false)
        .pop();
    }
    gb('white')
      .push(M4.translation(0, 2.25, wz))
      .box(5.2, 0.075, 0.08)
      .pop();
    for (const mx of [-0.87, 0.87]) {
      const top = spring + Math.sqrt(R * R - mx * mx);
      gb('white')
        .push(M4.translation(mx, (0.1 + top) / 2, wz))
        .box(0.07, top - 0.1, 0.075)
        .pop();
    }
    gb('white')
      .push(M4.translation(0, 0.07, wz + 0.05))
      .superEllipsoid(3.05, 0.07, 0.24, 0.35, 28, 8)
      .pop();
    // soft curtains
    gb('skySoft')
      .push(M4.chain(M4.translation(-3.02, 1.72, wz + 0.12), M4.rotationZ(-0.04)))
      .superEllipsoid(0.3, 1.6, 0.16, 0.55, 20, 12)
      .pop();
    gb('skySoft')
      .push(M4.translation(-3.02, 1.9, wz + 0.22))
      .torus(0.31, 0.045, 20, 8)
      .pop();
    gb('butterSoft')
      .push(M4.chain(M4.translation(3.02, 1.72, wz + 0.12), M4.rotationZ(0.04)))
      .superEllipsoid(0.3, 1.6, 0.16, 0.55, 20, 12)
      .pop();
    gb('butterSoft')
      .push(M4.translation(3.02, 1.9, wz + 0.22))
      .torus(0.31, 0.045, 20, 8)
      .pop();
  }

  /* ── bookshelf at right-back（执行层圆桌右后方） ── */
  {
    const sx = 8.2;
    const sz = -6.2;
    const yaw = Math.atan2(-sx, -sz);
    const base = M4.chain(M4.translation(sx, 0, sz), M4.rotationY(yaw));
    gb('cream')
      .push(base)
      .push(M4.translation(0, 0.98, -0.2))
      .superEllipsoid(0.95, 0.98, 0.05, 0.25, 24, 10)
      .pop()
      .pop();
    for (const x of [-0.95, 0.95]) {
      gb('wood')
        .push(base)
        .push(M4.translation(x, 0.98, 0))
        .superEllipsoid(0.06, 0.98, 0.22, 0.3, 16, 10)
        .pop()
        .pop();
    }
    const shelfY = [0.16, 0.64, 1.12, 1.6, 1.94];
    for (const y of shelfY) {
      gb('wood')
        .push(base)
        .push(M4.translation(0, y, 0.02))
        .superEllipsoid(0.93, 0.045, 0.21, 0.3, 22, 8)
        .pop()
        .pop();
    }
    const bookCols = ['sky', 'coral', 'butter', 'mint', 'lilac', 'white', 'skySoft', 'coralSoft'];
    const rnd = mulberry32(0xabc123);
    for (let row = 0; row < 4; row++) {
      let x = -0.82;
      const baseY = shelfY[row]! + 0.045;
      while (x < 0.78) {
        const w = 0.06 + rnd() * 0.045;
        const h = 0.24 + rnd() * 0.16;
        if (rnd() > 0.14) {
          gb(bookCols[Math.floor(rnd() * bookCols.length)]!)
            .push(base)
            .push(M4.translation(x + w / 2, baseY + h / 2, 0.04 + rnd() * 0.04))
            .superEllipsoid(w / 2, h / 2, 0.14, 0.35, 12, 8)
            .pop()
            .pop();
        }
        x += w + 0.02 + rnd() * 0.02;
      }
    }
    // storage box + tiny plant on top
    gb('cream')
      .push(base)
      .push(M4.translation(-0.45, 2.08, 0.02))
      .superEllipsoid(0.3, 0.14, 0.17, 0.35, 18, 8)
      .pop()
      .pop();
    gb('coral')
      .push(base)
      .push(M4.translation(-0.45, 2.225, 0.02))
      .superEllipsoid(0.31, 0.025, 0.18, 0.35, 18, 6)
      .pop()
      .pop();
    gb('potCream')
      .push(base)
      .push(M4.translation(0.45, 2.1, 0.02))
      .cylinder(0.13, 0.1, 0.18, 14, true, false)
      .pop()
      .pop();
    for (let k = 0; k < 4; k++) {
      const a = (k / 4) * TAU + 0.3;
      gb(k % 2 ? 'leafLight' : 'leaf')
        .push(base)
        .push(
          M4.chain(
            M4.translation(0.45 + Math.cos(a) * 0.08, 2.32, 0.02 + Math.sin(a) * 0.08),
            M4.rotationY(-a),
            M4.rotationX(-0.45),
          ),
        )
        .superEllipsoid(0.085, 0.028, 0.16, 0.7, 12, 8)
        .pop()
        .pop()
        .pop();
    }
    shadow
      .push(base)
      .push(M4.translation(0, 0.03, 0.04))
      .shadowQuad(2.25, 0.72)
      .pop()
      .pop();
  }

  /* ── plants（甲板边缘与功能区转角，避开部门地毯） ── */
  const plantSpecs: Array<[number, number, number, string, number]> = [
    [-3.8, -9.4, 0.9, 'potCream', 404],
    [3.8, -9.4, 0.9, 'pot', 505],
    [9.0, 4.4, 0.92, 'pot', 303],
    [-9.4, 4.9, 0.95, 'pot', 101],
    [-5.4, 9.0, 0.85, 'potCream', 606],
    [4.4, 9.8, 0.8, 'pot', 707],
  ];
  for (const [px, pz, ps, potKey, seed] of plantSpecs) {
    addPlant(S, px, pz, ps, potKey, seed);
    shadow
      .push(M4.translation(px, 0.03, pz))
      .shadowQuad(1.3, 1.2)
      .pop();
  }

  /* ── pendant lamps（每个部门圆桌一盏 + 工作区两盏） ── */
  for (const dept of STUDIO_DEPARTMENTS) {
    addPendantLamp(S, dept.center[0], 4.6, dept.center[1], dept.paletteKey);
  }
  addPendantLamp(S, -2.2, 4.5, 7.4, 'sky');
  addPendantLamp(S, 2.2, 4.5, 7.4, 'sky');

  return { S, shadow };
}
