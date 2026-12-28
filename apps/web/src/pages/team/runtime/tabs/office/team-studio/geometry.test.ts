import { describe, expect, it } from 'vitest';
import {
  buildFigureData,
  buildGeometryData,
  GeoBuilder,
  memberLaptopFrame,
  RING_SLICE_COUNT,
} from './geometry.js';
import { LAPTOP_HALF_DEPTH, LAPTOP_RIM_INSET } from './geo-builder.js';
import { M4 } from './math.js';
import {
  DEPT_SEAT_IDS,
  MAX_DEPT_SEATS,
  SEAT_Y,
  STUDIO_DEPARTMENT_BY_ID,
  STUDIO_DEPARTMENTS,
  TABLE_RADIUS,
  TABLE_TOP,
  WORK_LAPTOP_Z,
  WORK_SEAT_IDS,
  getSeatLayout,
  parseSeatId,
} from './studio-data.js';

describe('team-studio geometry', () => {
  it('构建部门圆桌静态场景 / 王冠网格 / 数据流飘带与 walk 姿态', () => {
    const geo = buildGeometryData();
    expect(Object.keys(geo.staticData).length).toBeGreaterThan(10);
    expect(geo.crownData.vertexCount).toBeGreaterThan(0);
    // 工作态桌沿笔电：外壳（底座 + 屏盖）与发光屏幕。
    expect(geo.laptopShellData.vertexCount).toBeGreaterThan(0);
    expect(geo.laptopScreenData.vertexCount).toBeGreaterThan(0);
    // 每个部门席位（4 部门 × 16 席）各一条数据流飘带。
    expect(geo.ribbons).toHaveLength(DEPT_SEAT_IDS.length);
    expect(geo.ribbons).toHaveLength(STUDIO_DEPARTMENTS.length * MAX_DEPT_SEATS);
    // 部门占比数据环：48 片等角切片（渲染时按部门人数分配着色）。
    expect(geo.ringSlices).toHaveLength(RING_SLICE_COUNT);
    const walk = buildFigureData(0, SEAT_Y, 'walk');
    expect(walk.body.shirt).toBeTruthy();
    expect(walk.body.skin).toBeTruthy();
    // 双臂拆成独立网格（袖子 / 手），供各状态绕肩摆动。
    expect(walk.body.sleeveL).toBeTruthy();
    expect(walk.body.sleeveR).toBeTruthy();
    expect(walk.body.handL).toBeTruthy();
    expect(walk.body.handR).toBeTruthy();
    // 行走姿态使用独立直立双腿 / 双脚网格（坐姿仍使用 pants / shoes 合并网格）。
    expect(walk.body.legL).toBeTruthy();
    expect(walk.body.legR).toBeTruthy();
    expect(walk.body.shoeL).toBeTruthy();
    expect(walk.body.shoeR).toBeTruthy();
    const seated = buildFigureData(3, SEAT_Y, 'work');
    expect(seated.body.shirt).toBeTruthy();
    expect(seated.body.sleeveL).toBeTruthy();
    expect(seated.body.handL).toBeTruthy();
    expect(seated.body.legL).toBeUndefined();
    expect(seated.head.hair).toBeTruthy();
    const builder = new GeoBuilder();
    builder.box(1, 1, 1);
    expect(builder.toData().triangleCount).toBe(12);
  });

  it('桌沿笔电落在每个席位前方的桌面内侧，且屏幕朝向桌心', () => {
    const centerRadius = TABLE_RADIUS - LAPTOP_RIM_INSET - LAPTOP_HALF_DEPTH;
    for (const seat of DEPT_SEAT_IDS) {
      const parsed = parseSeatId(seat);
      expect(parsed).not.toBeNull();
      if (!parsed) continue;
      const dept = STUDIO_DEPARTMENT_BY_ID[parsed.department];
      const frame = memberLaptopFrame(seat);
      const origin = M4.transformPoint(frame, [0, 0, 0]);
      expect(origin[1]).toBeCloseTo(TABLE_TOP, 6);
      const dx = origin[0] - dept.center[0];
      const dz = origin[2] - dept.center[1];
      expect(Math.hypot(dx, dz)).toBeCloseTo(centerRadius, 5);
      // 本地 +Z（屏幕法线反方向 / 屏盖后倾方向）指向桌心，屏幕面向就座成员。
      const forward = M4.transformPoint(frame, [0, 0, 1]);
      const fx = forward[0] - origin[0];
      const fz = forward[2] - origin[2];
      const fl = Math.hypot(fx, fz) || 1;
      const toCenter = Math.hypot(dept.center[0] - origin[0], dept.center[1] - origin[2]) || 1;
      const dot =
        (fx / fl) * ((dept.center[0] - origin[0]) / toCenter) +
        (fz / fl) * ((dept.center[1] - origin[2]) / toCenter);
      expect(dot).toBeCloseTo(1, 5);
    }
  });

  it('工作区工位笔电落在桌面高度、座位正前方，朝向与座位一致', () => {
    for (const seat of WORK_SEAT_IDS) {
      const layout = getSeatLayout(seat);
      const origin = M4.transformPoint(memberLaptopFrame(seat), [0, 0, 0]);
      expect(origin[1]).toBeCloseTo(TABLE_TOP, 6);
      expect(origin[0]).toBeCloseTo(layout.pos[0] + Math.sin(layout.yaw) * WORK_LAPTOP_Z, 5);
      expect(origin[2]).toBeCloseTo(layout.pos[1] + Math.cos(layout.yaw) * WORK_LAPTOP_Z, 5);
    }
  });
});
