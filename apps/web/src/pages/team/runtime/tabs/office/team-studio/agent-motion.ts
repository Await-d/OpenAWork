/**
 * team-studio · 成员行走与座位分配（纯逻辑，无 WebGL / DOM 依赖）
 *
 * 部门圆桌模型下，每名成员的座位由部门 + 部门内槽位决定（`${department}:${slot}`，
 * 由 studio-data 的 buildStudioAgents 给出）：
 *   - 首次同步直接落位，不触发行走；
 *   - 成员增减 / 部门内顺位变化导致座位变化时，沿绕开中央舞台与桌椅的路径走到新座位；
 *   - 行走中人物朝向沿路径切线，到达座位后原地转向座位朝向；
 *   - 推进行走并在到达时上报座位，由渲染器触发 walk → 坐姿交叉淡化。
 */

import type { StudioAgent, StudioSeatId } from './types.js';
import { TAU } from './math.js';
import {
  DECK_RADIUS,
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

/** 路径与障碍圆之间保留的最小间距。 */
const WALK_CLEARANCE = 0.06;
/** 绕障节点环相对障碍圆的外扩量：保证同环相邻节点的弦不切入障碍。 */
const WALK_RING_MARGIN = 0.12;
/** 可见性判定时线段与障碍圆的最小间距。 */
const WALK_SEGMENT_CLEARANCE = 0.04;
/** 每个障碍圆的周边采样节点数。 */
const WALK_RING_SAMPLES = 16;
/** 最终路径采样点数（含起终点，按弧长均匀分布）。 */
const WALK_PATH_POINTS = 33;
const WALK_SPEED = 1.5;
const WALK_MIN_DURATION = 0.8;
const WALK_MAX_DURATION = 3.6;
/** 行走中朝向路径切线收敛的角速度系数。 */
const WALK_TURN_RATE = 10;
/** 到达座位后原地转向座位朝向的角速度系数与收敛阈值（弧度）。 */
const ARRIVE_TURN_RATE = 12;
const ARRIVE_TURN_EPSILON = 0.12;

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

function pointSegmentDistance(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lengthSq = dx * dx + dz * dz;
  const t =
    lengthSq > 1e-12 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lengthSq)) : 0;
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

function segmentClearOfObstacles(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  obstacles: WalkObstacle[],
): boolean {
  for (const obstacle of obstacles) {
    if (
      pointSegmentDistance(obstacle.x, obstacle.z, ax, az, bx, bz) <
      obstacle.r + WALK_SEGMENT_CLEARANCE
    ) {
      return false;
    }
  }
  return true;
}

interface WalkGraphNode {
  x: number;
  z: number;
}

interface WalkEdge {
  to: number;
  weight: number;
}

interface WalkGraph {
  nodes: WalkGraphNode[];
  adjacency: WalkEdge[][];
}

/** 障碍与座位布局固定，按 stageRadius 缓存可见性图，避免每次行走都重新构图。 */
const walkGraphCache = new Map<number, WalkGraph>();

function buildWalkGraph(stageRadius: number): WalkGraph {
  const obstacles = buildWalkObstacles(stageRadius);
  const nodes: WalkGraphNode[] = [];
  for (let i = 0; i < obstacles.length; i++) {
    const obstacle = obstacles[i]!;
    const radius = obstacle.r + WALK_RING_MARGIN;
    for (let k = 0; k < WALK_RING_SAMPLES; k++) {
      const angle = (k / WALK_RING_SAMPLES) * TAU;
      const x = obstacle.x + Math.cos(angle) * radius;
      const z = obstacle.z + Math.sin(angle) * radius;
      if (Math.hypot(x, z) > DECK_RADIUS - 0.25) continue;
      let blocked = false;
      for (let j = 0; j < obstacles.length; j++) {
        if (j === i) continue;
        const other = obstacles[j]!;
        if (Math.hypot(x - other.x, z - other.z) < other.r + WALK_SEGMENT_CLEARANCE) {
          blocked = true;
          break;
        }
      }
      if (!blocked) nodes.push({ x, z });
    }
  }
  const adjacency: WalkEdge[][] = nodes.map(() => []);
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i]!;
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j]!;
      if (!segmentClearOfObstacles(a.x, a.z, b.x, b.z, obstacles)) continue;
      const weight = Math.hypot(b.x - a.x, b.z - a.z);
      adjacency[i]!.push({ to: j, weight });
      adjacency[j]!.push({ to: i, weight });
    }
  }
  const graph: WalkGraph = { nodes, adjacency };
  walkGraphCache.set(stageRadius, graph);
  return graph;
}

/** 按弧长把折线重采样为等间距点列（保留原始起终点与折线几何）。 */
function resamplePolyline(points: Array<[number, number]>, count: number): Array<[number, number]> {
  const n = points.length;
  if (n <= 2 || count <= 2) return points.map((point) => [point[0], point[1]]);
  const cumulative: number[] = [0];
  for (let i = 1; i < n; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    cumulative.push(cumulative[i - 1]! + Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  const total = cumulative[n - 1]!;
  if (total < 1e-6) return [points[0]!, points[n - 1]!];
  const out: Array<[number, number]> = [[points[0]![0], points[0]![1]]];
  let seg = 0;
  for (let k = 1; k < count - 1; k++) {
    const target = (total * k) / (count - 1);
    while (seg < n - 2 && cumulative[seg + 1]! < target) seg++;
    const a = points[seg]!;
    const b = points[seg + 1]!;
    const segLength = cumulative[seg + 1]! - cumulative[seg]!;
    const f = segLength > 1e-9 ? (target - cumulative[seg]!) / segLength : 0;
    out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
  }
  const last = points[n - 1]!;
  out.push([last[0], last[1]]);
  return out;
}

function pushPointOutOfObstacles(
  point: [number, number],
  obstacles: WalkObstacle[],
  margin: number,
): void {
  for (const obstacle of obstacles) {
    let dx = point[0] - obstacle.x;
    let dz = point[1] - obstacle.z;
    const distance = Math.hypot(dx, dz);
    const target = obstacle.r + margin;
    if (distance >= target) continue;
    if (distance < 1e-4) {
      dx = point[0] >= obstacle.x ? 1 : -1;
      dz = 0;
    } else {
      dx /= distance;
      dz /= distance;
    }
    const push = target - distance;
    point[0] += dx * push;
    point[1] += dz * push;
  }
}

interface WalkEndpoint {
  /** 端点实际坐标对应的节点索引。 */
  terminal: number;
  /** 从端点离开 / 进入障碍边界的引导点索引（无障碍时与 terminal 相同）。 */
  guide: number;
}

/** 在可见性图上求起终点之间的折线路径（含起终点，可能穿过端点自身所在障碍的边界）。 */
function findWalkRoute(
  fromX: number,
  fromZ: number,
  toX: number,
  toZ: number,
  stageRadius: number,
): Array<[number, number]> {
  const obstacles = buildWalkObstacles(stageRadius);
  const graph = walkGraphCache.get(stageRadius) ?? buildWalkGraph(stageRadius);
  const baseCount = graph.nodes.length;
  const nodes: WalkGraphNode[] = graph.nodes.slice();
  /** 本次查询新增端点节点的邻接表，下标为 nodeIndex - baseCount。 */
  const extraAdjacency: WalkEdge[][] = [];
  /** 可见性图节点连到本次新增端点节点的反向边（缓存图本身保持只读）。 */
  const baseExtraAdjacency = new Map<number, WalkEdge[]>();
  const terminalSet = new Set<number>();
  const specialPairs: Array<[number, number]> = [];

  const addNode = (x: number, z: number): number => {
    nodes.push({ x, z });
    extraAdjacency.push([]);
    return nodes.length - 1;
  };
  const addExtraEdge = (a: number, b: number): void => {
    const A = nodes[a]!;
    const B = nodes[b]!;
    const weight = Math.hypot(B.x - A.x, B.z - A.z);
    const pushDirected = (from: number, to: number): void => {
      const edge: WalkEdge = { to, weight };
      if (from < baseCount) {
        const list = baseExtraAdjacency.get(from);
        if (list) list.push(edge);
        else baseExtraAdjacency.set(from, [edge]);
      } else {
        extraAdjacency[from - baseCount]!.push(edge);
      }
    };
    pushDirected(a, b);
    pushDirected(b, a);
  };

  const resolveEndpoint = (x: number, z: number): WalkEndpoint => {
    let host = -1;
    let bestPenetration = 0;
    for (let i = 0; i < obstacles.length; i++) {
      const obstacle = obstacles[i]!;
      const penetration = obstacle.r + WALK_CLEARANCE - Math.hypot(x - obstacle.x, z - obstacle.z);
      if (penetration > bestPenetration) {
        bestPenetration = penetration;
        host = i;
      }
    }
    if (host < 0) {
      const index = addNode(x, z);
      return { terminal: index, guide: index };
    }
    const obstacle = obstacles[host]!;
    const dx = x - obstacle.x;
    const dz = z - obstacle.z;
    const distance = Math.hypot(dx, dz);
    const dirX = distance > 1e-4 ? dx / distance : 1;
    const dirZ = distance > 1e-4 ? dz / distance : 0;
    const guideRadius = obstacle.r + WALK_RING_MARGIN + 0.02;
    const guide = addNode(obstacle.x + dirX * guideRadius, obstacle.z + dirZ * guideRadius);
    const terminal = addNode(x, z);
    terminalSet.add(terminal);
    specialPairs.push([terminal, guide]);
    return { terminal, guide };
  };

  const start = resolveEndpoint(fromX, fromZ);
  const goal = resolveEndpoint(toX, toZ);
  for (const [a, b] of specialPairs) addExtraEdge(a, b);

  // 端点引导点（非 terminal）与可见性图节点、其他引导点之间按可见性连边。
  const extraIndices: number[] = [];
  for (let i = baseCount; i < nodes.length; i++) {
    if (!terminalSet.has(i)) extraIndices.push(i);
  }
  for (let i = 0; i < extraIndices.length; i++) {
    const aIndex = extraIndices[i]!;
    const a = nodes[aIndex]!;
    for (let bIndex = 0; bIndex < baseCount; bIndex++) {
      const b = nodes[bIndex]!;
      if (segmentClearOfObstacles(a.x, a.z, b.x, b.z, obstacles)) addExtraEdge(aIndex, bIndex);
    }
    for (let j = i + 1; j < extraIndices.length; j++) {
      const bIndex = extraIndices[j]!;
      const b = nodes[bIndex]!;
      if (segmentClearOfObstacles(a.x, a.z, b.x, b.z, obstacles)) addExtraEdge(aIndex, bIndex);
    }
  }

  const src = start.terminal;
  const dst = goal.terminal;
  const nodeCount = nodes.length;
  const distances = new Array<number>(nodeCount).fill(Number.POSITIVE_INFINITY);
  const previous = new Array<number>(nodeCount).fill(-1);
  const done = new Array<boolean>(nodeCount).fill(false);
  distances[src] = 0;
  const relaxEdges = (from: number, edges: WalkEdge[] | undefined, baseDistance: number): void => {
    if (!edges) return;
    for (const edge of edges) {
      if (done[edge.to]) continue;
      const next = baseDistance + edge.weight;
      if (next < distances[edge.to]!) {
        distances[edge.to] = next;
        previous[edge.to] = from;
      }
    }
  };
  for (let iter = 0; iter < nodeCount; iter++) {
    let u = -1;
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < nodeCount; i++) {
      if (!done[i] && distances[i]! < best) {
        best = distances[i]!;
        u = i;
      }
    }
    if (u < 0 || u === dst) break;
    done[u] = true;
    const baseDistance = distances[u]!;
    if (u < baseCount) {
      relaxEdges(u, graph.adjacency[u], baseDistance);
      relaxEdges(u, baseExtraAdjacency.get(u), baseDistance);
    } else {
      relaxEdges(u, extraAdjacency[u - baseCount], baseDistance);
    }
  }
  if (distances[dst] === Number.POSITIVE_INFINITY) {
    return [
      [fromX, fromZ],
      [toX, toZ],
    ];
  }
  const indices: number[] = [];
  for (let current = dst; current !== -1; current = previous[current]!) indices.push(current);
  indices.reverse();
  const route: Array<[number, number]> = [];
  for (const index of indices) {
    const node = nodes[index]!;
    const last = route[route.length - 1];
    if (!last || Math.hypot(node.x - last[0], node.z - last[1]) > 1e-6) {
      route.push([node.x, node.z]);
    }
  }
  return route;
}

/** 生成从当前位置到目标座位的行走路径（按弧长等距采样，起终点固定）。 */
export function buildWalkPath(
  fromX: number,
  fromZ: number,
  toX: number,
  toZ: number,
  stageRadius: number,
): Array<[number, number]> {
  const dx = toX - fromX;
  const dz = toZ - fromZ;
  if (Math.hypot(dx, dz) < 0.35) {
    return [
      [fromX, fromZ],
      [toX, toZ],
    ];
  }
  const route = findWalkRoute(fromX, fromZ, toX, toZ, stageRadius);
  if (route.length <= 2) return resamplePolyline(route, 2);
  const obstacles = buildWalkObstacles(stageRadius);
  // 起终点所在障碍的边界穿越是刻意保留的（座位本身在障碍圈内 / 贴近障碍），线段避障时跳过。
  const endpointObstacles = new Set<number>();
  for (let i = 0; i < obstacles.length; i++) {
    const obstacle = obstacles[i]!;
    if (
      Math.hypot(fromX - obstacle.x, fromZ - obstacle.z) < obstacle.r + WALK_CLEARANCE ||
      Math.hypot(toX - obstacle.x, toZ - obstacle.z) < obstacle.r + WALK_CLEARANCE
    ) {
      endpointObstacles.add(i);
    }
  }
  const points = resamplePolyline(route, WALK_PATH_POINTS);
  // 弹性带松弛：拉直折线拐角，同时把节点与线段推离障碍圆（保持起终点不动）。
  for (let iter = 0; iter < 12; iter++) {
    const next = points.map((point) => [point[0], point[1]] as [number, number]);
    for (let i = 1; i < points.length - 1; i++) {
      const prev = points[i - 1]!;
      const cur = points[i]!;
      const following = points[i + 1]!;
      const targetX = (prev[0] + following[0]) / 2;
      const targetZ = (prev[1] + following[1]) / 2;
      next[i] = [cur[0] + (targetX - cur[0]) * 0.28, cur[1] + (targetZ - cur[1]) * 0.28];
    }
    for (let i = 0; i < next.length - 1; i++) {
      const a = next[i]!;
      const b = next[i + 1]!;
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const lengthSq = dx * dx + dz * dz;
      for (let obstacleIndex = 0; obstacleIndex < obstacles.length; obstacleIndex++) {
        if (endpointObstacles.has(obstacleIndex)) continue;
        const obstacle = obstacles[obstacleIndex]!;
        const t =
          lengthSq > 1e-12
            ? Math.max(
                0,
                Math.min(1, ((obstacle.x - a[0]) * dx + (obstacle.z - a[1]) * dz) / lengthSq),
              )
            : 0;
        const closestX = a[0] + dx * t;
        const closestZ = a[1] + dz * t;
        let nx = closestX - obstacle.x;
        let nz = closestZ - obstacle.z;
        const distance = Math.hypot(nx, nz);
        const target = obstacle.r + WALK_CLEARANCE;
        if (distance >= target) continue;
        if (distance > 1e-4) {
          nx /= distance;
          nz /= distance;
        } else {
          nx = 0;
          nz = 1;
        }
        const push = target - distance;
        if (i > 0) {
          a[0] += nx * push * (1 - t);
          a[1] += nz * push * (1 - t);
        }
        if (i + 1 < next.length - 1) {
          b[0] += nx * push * t;
          b[1] += nz * push * t;
        }
      }
    }
    for (let i = 1; i < next.length - 1; i++) {
      pushPointOutOfObstacles(next[i]!, obstacles, WALK_CLEARANCE);
    }
    for (let i = 0; i < points.length; i++) points[i] = next[i]!;
  }
  return resamplePolyline(points, WALK_PATH_POINTS);
}

function measurePathLength(path: Array<[number, number]>): number {
  let length = 0;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]!;
    const b = path[i]!;
    length += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return length;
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

/** 路径在 k 处的切线朝向（yaw：+Z 为 0，绕 Y 轴旋转；与渲染 rotationY 约定一致）。 */
export function sampleMotionPathHeading(path: Array<[number, number]>, k: number): number | null {
  if (path.length < 2) return null;
  const clamped = Math.max(0, Math.min(1, k));
  const scaled = clamped * (path.length - 1);
  const idx = Math.min(path.length - 2, Math.floor(scaled));
  const a = path[idx]!;
  const b = path[idx + 1]!;
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  if (Math.hypot(dx, dz) < 1e-6) return null;
  return Math.atan2(dx, dz);
}

function angleDelta(from: number, to: number): number {
  return Math.atan2(Math.sin(to - from), Math.cos(to - from));
}

/** 把 motion.yaw 向目标朝向旋转；到达阈值（或步长覆盖整段差值）时返回 true 并精确对齐。 */
function turnToward(
  motion: AgentMotion,
  targetYaw: number,
  dt: number,
  rate: number,
  epsilon: number,
): boolean {
  const diff = angleDelta(motion.yaw, targetYaw);
  if (Math.abs(diff) <= epsilon) {
    motion.yaw = targetYaw;
    return true;
  }
  motion.yaw += diff * Math.min(1, dt * rate);
  if (Math.abs(angleDelta(motion.yaw, targetYaw)) <= epsilon) {
    motion.yaw = targetYaw;
    return true;
  }
  return false;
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

export class AgentMotionController {
  readonly motions = new Map<string, AgentMotion>();
  private readonly stageRadius: number;

  constructor(stageRadius: number) {
    this.stageRadius = stageRadius;
    // 预构建静态障碍的可见性图，避免首次行走时才构图造成掉帧。
    if (!walkGraphCache.has(stageRadius)) buildWalkGraph(stageRadius);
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
      const path = buildWalkPath(
        existing.x,
        existing.z,
        targetLayout.pos[0],
        targetLayout.pos[1],
        this.stageRadius,
      );
      existing.path = path;
      existing.duration = Math.min(
        WALK_MAX_DURATION,
        Math.max(WALK_MIN_DURATION, measurePathLength(path) / WALK_SPEED),
      );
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
      const target = getSeatLayout(motion.targetSeat);
      if (!motion.walking) {
        // 非行走态保持座位朝向（兜底平滑收敛）。
        if (motion.yaw !== target.yaw) {
          turnToward(motion, target.yaw, dt, ARRIVE_TURN_RATE, ARRIVE_TURN_EPSILON);
        }
        continue;
      }
      motion.t += dt;
      const k = Math.min(1, motion.duration > 0 ? motion.t / motion.duration : 1);
      if (k < 1) {
        const pos = sampleMotionPath(motion.path, k);
        motion.x = pos[0];
        motion.z = pos[1];
        // 行走中朝向沿路径切线，而不是提前对准目标座位朝向。
        const heading = sampleMotionPathHeading(motion.path, k);
        turnToward(motion, heading ?? target.yaw, dt, WALK_TURN_RATE, 0.02);
        continue;
      }
      // 到达目标座位：原地转向座位朝向，对齐后结束行走并触发坐姿交叉淡化。
      motion.x = target.pos[0];
      motion.z = target.pos[1];
      if (!turnToward(motion, target.yaw, dt, ARRIVE_TURN_RATE, ARRIVE_TURN_EPSILON)) continue;
      motion.yaw = target.yaw;
      motion.walking = false;
      motion.t = 0;
      motion.duration = 0;
      motion.path = [];
      arrivedSeats.push(motion.seat);
    }
    return arrivedSeats;
  }

  clear(): void {
    this.motions.clear();
  }
}
