/**
 * team-studio · 成员行走与座位分配（纯逻辑，无 WebGL / DOM 依赖）
 *
 * 部门圆桌模型下，每名成员的座位由部门 + 部门内槽位决定（`${department}:${slot}`，
 * 由 studio-data 的 buildStudioAgents 给出）：
 *   - 首次同步直接落位，不触发行走；
 *   - 成员增减 / 部门内顺位变化导致座位变化时，沿绕开中央舞台的曲线走到新座位；
 *   - 推进行走并在到达时上报座位，由渲染器触发 walk → 坐姿交叉淡化。
 */

import type { StudioAgent, StudioSeatId } from './types.js';
import {
  REST_COFFEE_TABLE,
  STUDIO_DEPARTMENTS,
  WORK_DESK_DISTANCE,
  WORK_SEAT_IDS,
  getSeatLayout,
} from './studio-data.js';

interface WalkObstacle {
  x: number;
  z: number;
  r: number;
}

const DEPT_TABLE_OBSTACLE_RADIUS = 2.05;
const WORK_DESK_OBSTACLE_RADIUS = 0.72;

/** 行走路径需要绕开的圆形障碍：中央舞台、四张部门圆桌、工作区工位桌与休息区茶几。 */
function buildWalkObstacles(stageRadius: number): WalkObstacle[] {
  const obstacles: WalkObstacle[] = [
    { x: 0, z: 0, r: stageRadius + 0.35 },
    { x: REST_COFFEE_TABLE[0], z: REST_COFFEE_TABLE[1], r: 0.5 },
    { x: -7.45, z: 6.2, r: 0.75 },
  ];
  for (const dept of STUDIO_DEPARTMENTS) {
    obstacles.push({
      x: dept.center[0],
      z: dept.center[1],
      r: DEPT_TABLE_OBSTACLE_RADIUS,
    });
  }
  for (const seatId of WORK_SEAT_IDS) {
    const seat = getSeatLayout(seatId);
    obstacles.push({
      x: seat.pos[0] + Math.sin(seat.yaw) * WORK_DESK_DISTANCE,
      z: seat.pos[1] + Math.cos(seat.yaw) * WORK_DESK_DISTANCE,
      r: WORK_DESK_OBSTACLE_RADIUS,
    });
  }
  return obstacles;
}

/** 弹性带松弛：把路径中间点推出障碍圆，并修正穿过障碍圆的线段中点。 */
function avoidWalkObstacles(points: Array<[number, number]>, obstacles: WalkObstacle[]): void {
  const n = points.length;
  if (n < 2) return;
  for (let iter = 0; iter < 12; iter++) {
    let moved = false;
    // 路径数组不含起点（起点是成员当前站位），仅最后一个点（目标座位）固定不动。
    for (let i = 0; i < n - 1; i++) {
      const p = points[i]!;
      for (const o of obstacles) {
        let dx = p[0] - o.x;
        let dz = p[1] - o.z;
        const d = Math.hypot(dx, dz);
        if (d >= o.r) continue;
        if (d < 1e-4) {
          dx = p[0] >= o.x ? 1 : -1;
          dz = 0;
        } else {
          dx /= d;
          dz /= d;
        }
        const push = o.r - d + 0.01;
        p[0] += dx * push;
        p[1] += dz * push;
        moved = true;
      }
    }
    for (let i = 0; i < n - 1; i++) {
      const a = points[i]!;
      const b = points[i + 1]!;
      const mx = (a[0] + b[0]) / 2;
      const mz = (a[1] + b[1]) / 2;
      for (const o of obstacles) {
        let dx = mx - o.x;
        let dz = mz - o.z;
        const d = Math.hypot(dx, dz);
        if (d >= o.r) continue;
        if (d > 1e-4) {
          dx /= d;
          dz /= d;
        } else {
          const sx = b[0] - a[0];
          const sz = b[1] - a[1];
          const sl = Math.hypot(sx, sz) || 1;
          dx = -sz / sl;
          dz = sx / sl;
        }
        const push = o.r - d + 0.02;
        points[i]![0] += dx * push;
        points[i]![1] += dz * push;
        moved = true;
        if (i + 1 < n - 1) {
          points[i + 1]![0] += dx * push;
          points[i + 1]![1] += dz * push;
        }
      }
    }
    if (!moved) break;
  }
}

export interface AgentMotion {
  id: string;
  /** 成员当前座位（部门圆桌座位 key）。 */
  seat: StudioSeatId;
  /** 当前目标座位（成员增减时可能变化）。 */
  targetSeat: StudioSeatId;
  x: number;
  z: number;
  yaw: number;
  path: Array<[number, number]>;
  t: number;
  duration: number;
  walking: boolean;
}

export interface AgentMotionSyncResult {
  /** 已从成员列表移除的 agent id（用于清理状态色缓存）。 */
  removedIds: string[];
  /** 本次新开始行走的座位（需要确保 walk 网格已上传）。 */
  startedWalkSeats: StudioSeatId[];
}

export function createAgentMotion(agent: StudioAgent, targetSeat: StudioSeatId): AgentMotion {
  const layout = getSeatLayout(targetSeat);
  return {
    id: agent.id,
    seat: agent.seat,
    targetSeat,
    x: layout.pos[0],
    z: layout.pos[1],
    yaw: layout.yaw,
    path: [],
    t: 0,
    duration: 0,
    walking: false,
  };
}

/** 生成从当前位置到目标座位的二次贝塞尔路径；经过中央舞台附近时向外侧绕行。 */
export function buildWalkPath(
  fromX: number,
  fromZ: number,
  toX: number,
  toZ: number,
  stageRadius: number,
): Array<[number, number]> {
  const dx = toX - fromX;
  const dz = toZ - fromZ;
  const dist = Math.hypot(dx, dz);
  if (dist < 0.35) return [[toX, toZ]];
  const nx = -dz / dist;
  const nz = dx / dist;
  const midX = (fromX + toX) / 2;
  const midZ = (fromZ + toZ) / 2;
  const signed = midX * nx + midZ * nz;
  const distLine = Math.abs(signed);
  const bend =
    distLine < stageRadius + 0.9 ? (signed >= 0 ? -1 : 1) * (stageRadius + 1.4 - distLine) : 0;
  const cx = midX + nx * bend;
  const cz = midZ + nz * bend;
  const pts: Array<[number, number]> = [];
  const segments = 14;
  for (let i = 1; i <= segments; i++) {
    const k = i / segments;
    const inv = 1 - k;
    pts.push([
      inv * inv * fromX + 2 * inv * k * cx + k * k * toX,
      inv * inv * fromZ + 2 * inv * k * cz + k * k * toZ,
    ]);
  }
  avoidWalkObstacles(pts, buildWalkObstacles(stageRadius));
  return pts;
}

export function sampleMotionPath(path: Array<[number, number]>, k: number): [number, number] {
  if (path.length === 0) return [0, 0];
  if (path.length === 1) return path[0]!;
  const clamped = Math.max(0, Math.min(1, k));
  if (clamped <= 0) return [path[0]![0], path[0]![1]];
  if (clamped >= 1) {
    const last = path[path.length - 1]!;
    return [last[0], last[1]];
  }
  const scaled = clamped * (path.length - 1);
  const idx = Math.min(path.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  const a = path[idx]!;
  const b = path[idx + 1]!;
  return [a[0] + (b[0] - a[0]) * frac, a[1] + (b[1] - a[1]) * frac];
}

export class AgentMotionController {
  readonly motions = new Map<string, AgentMotion>();
  private readonly stageRadius: number;

  constructor(stageRadius: number) {
    this.stageRadius = stageRadius;
  }

  /** 按最新成员数据分配目标座位；首次同步直接落位，之后座位变化才启动行走。 */
  sync(agents: StudioAgent[], initial: boolean): AgentMotionSyncResult {
    const alive = new Set(agents.map((agent) => agent.id));
    const removedIds: string[] = [];
    for (const id of Array.from(this.motions.keys())) {
      if (!alive.has(id)) {
        this.motions.delete(id);
        removedIds.push(id);
      }
    }

    const startedWalkSeats: StudioSeatId[] = [];
    for (const agent of agents) {
      const existing = this.motions.get(agent.id);
      if (!existing) {
        this.motions.set(agent.id, createAgentMotion(agent, agent.seat));
        continue;
      }
      // holdSeat（暂停 / 失败 / 完成 / 非活跃层级节点）：原地收敛姿态，不重新分配座位或触发行走。
      const targetSeat = agent.holdSeat ? existing.targetSeat : agent.seat;
      const targetLayout = getSeatLayout(targetSeat);
      existing.seat = agent.seat;
      if (existing.targetSeat === targetSeat) {
        if (initial) {
          existing.x = targetLayout.pos[0];
          existing.z = targetLayout.pos[1];
          existing.yaw = targetLayout.yaw;
          existing.walking = false;
          existing.path = [];
          existing.t = 0;
          existing.duration = 0;
        }
        continue;
      }
      existing.targetSeat = targetSeat;
      if (initial) {
        existing.x = targetLayout.pos[0];
        existing.z = targetLayout.pos[1];
        existing.yaw = targetLayout.yaw;
        existing.path = [];
        existing.t = 0;
        existing.duration = 0;
        existing.walking = false;
        continue;
      }
      const dist = Math.hypot(targetLayout.pos[0] - existing.x, targetLayout.pos[1] - existing.z);
      existing.path = buildWalkPath(
        existing.x,
        existing.z,
        targetLayout.pos[0],
        targetLayout.pos[1],
        this.stageRadius,
      );
      existing.duration = Math.min(3.6, Math.max(0.8, dist / 1.5));
      existing.t = 0;
      existing.walking = true;
      if (!startedWalkSeats.includes(agent.seat)) startedWalkSeats.push(agent.seat);
    }

    return { removedIds, startedWalkSeats };
  }

  /** 推进所有行走中的成员；返回本次刚到达目标座位的座位。 */
  advance(dt: number): StudioSeatId[] {
    const arrivedSeats: StudioSeatId[] = [];
    for (const motion of this.motions.values()) {
      if (!motion.walking) continue;
      motion.t += dt;
      const k = Math.min(1, motion.duration > 0 ? motion.t / motion.duration : 1);
      const pos = sampleMotionPath(motion.path, k);
      motion.x = pos[0];
      motion.z = pos[1];
      const target = getSeatLayout(motion.targetSeat);
      const diff = Math.atan2(Math.sin(target.yaw - motion.yaw), Math.cos(target.yaw - motion.yaw));
      motion.yaw += diff * Math.min(1, dt * 6);
      if (k >= 1) {
        motion.walking = false;
        motion.x = target.pos[0];
        motion.z = target.pos[1];
        motion.yaw = target.yaw;
        motion.t = 0;
        motion.duration = 0;
        motion.path = [];
        arrivedSeats.push(motion.seat);
      }
    }
    return arrivedSeats;
  }

  clear(): void {
    this.motions.clear();
  }
}
