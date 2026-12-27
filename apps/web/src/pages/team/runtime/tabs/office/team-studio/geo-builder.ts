/**
 * team-studio · 程序化几何基础件
 *
 * GeoBuilder（矩阵栈 + 法线矩阵）、超椭球圆角盒体、圆环弧、胶囊肢体与粒子数据。
 * 角色 / 场景构建器共用，避免与 geometry.ts 形成循环依赖。
 */

import { M4, TAU, V3, clamp, lerp, normalMat3 } from './math.js';
import type { Mat3, Mat4, MeshData, StudioSeatId, Vec3 } from './types.js';
import {
  SEAT_RING_RADIUS,
  SEAT_RING_STEP,
  TABLE_RADIUS,
  TABLE_TOP,
  WORK_LAPTOP_Z,
  getSeatLayout,
} from './studio-data.js';

/** 笔电底座半深（与 geometry.ts 的桌沿笔电网格一致）。 */
export const LAPTOP_HALF_DEPTH = 0.11;
/** 笔电前缘到圆桌桌沿的留白：避开桌面边环，避免底座插进桌沿。 */
export const LAPTOP_RIM_INSET = 0.09;

export function memberFloorFrame(id: StudioSeatId): Mat4 {
  const L = getSeatLayout(id);
  return M4.chain(M4.translation(L.pos[0], 0, L.pos[1]), M4.rotationY(L.yaw));
}

export function memberSeatFrame(id: StudioSeatId): Mat4 {
  const L = getSeatLayout(id);
  return M4.chain(M4.translation(L.pos[0], L.seatY, L.pos[1]), M4.rotationY(L.yaw));
}

/**
 * 席位前的桌沿笔电放置矩阵：原点在笔电底座底面中心，落在桌面高度；
 * 本地 +Z 指向桌心（与座位朝向一致，屏幕面向就座成员）。
 */
export function memberLaptopFrame(id: StudioSeatId): Mat4 {
  const L = getSeatLayout(id);
  let localZ: number;
  if (L.zone === 'work') {
    localZ = WORK_LAPTOP_Z;
  } else if (L.zone === 'rest') {
    localZ = 0.5;
  } else {
    const seatRadius = SEAT_RING_RADIUS + L.ring * SEAT_RING_STEP;
    const centerRadius = TABLE_RADIUS - LAPTOP_RIM_INSET - LAPTOP_HALF_DEPTH;
    localZ = seatRadius - centerRadius;
  }
  return M4.chain(
    M4.translation(L.pos[0], TABLE_TOP, L.pos[1]),
    M4.rotationY(L.yaw),
    M4.translation(0, 0, localZ),
  );
}

export function memberWorldPoint(id: StudioSeatId, x: number, y: number, z: number): Vec3 {
  const p = M4.transformPoint(memberFloorFrame(id), [x, y, z]);
  return [p[0], p[1], p[2]];
}

function spow(x: number, e: number): number {
  const a = Math.abs(x);
  return (x < 0 ? -1 : 1) * Math.pow(a, e);
}

export class GeoBuilder {
  pos: number[];
  nor: number[];
  uv: number[];
  idx: number[];
  stack: Mat4[];
  nstack: Mat3[];

  constructor() {
    this.pos = [];
    this.nor = [];
    this.uv = [];
    this.idx = [];
    this.stack = [M4.identity()];
    this.nstack = [normalMat3(this.stack[0]!)];
  }

  get m(): Mat4 {
    return this.stack[this.stack.length - 1]!;
  }

  get nm(): Mat3 {
    return this.nstack[this.nstack.length - 1]!;
  }

  push(mat: Mat4): this {
    const next = M4.mul(this.m, mat);
    this.stack.push(next);
    this.nstack.push(normalMat3(next));
    return this;
  }

  pop(): this {
    if (this.stack.length > 1) {
      this.stack.pop();
      this.nstack.pop();
    }
    return this;
  }

  vertex(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    u: number,
    v: number,
  ): number {
    const m = this.m;
    const nm = this.nm;
    const wx = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!;
    const wy = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!;
    const wz = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
    let tx = nm[0]! * nx + nm[3]! * ny + nm[6]! * nz;
    let ty = nm[1]! * nx + nm[4]! * ny + nm[7]! * nz;
    let tz = nm[2]! * nx + nm[5]! * ny + nm[8]! * nz;
    const l = Math.hypot(tx, ty, tz) || 1;
    tx /= l;
    ty /= l;
    tz /= l;
    this.pos.push(wx, wy, wz);
    this.nor.push(tx, ty, tz);
    this.uv.push(u, v);
    return this.pos.length / 3 - 1;
  }

  quad(a: number, b: number, c: number, d: number): void {
    this.idx.push(a, b, c, a, c, d);
  }

  box(w: number, h: number, d: number): this {
    const x = w / 2;
    const y = h / 2;
    const z = d / 2;
    const faces: Array<{ n: Vec3; v: Vec3[] }> = [
      {
        n: [0, 0, 1],
        v: [
          [-x, -y, z],
          [x, -y, z],
          [x, y, z],
          [-x, y, z],
        ],
      },
      {
        n: [0, 0, -1],
        v: [
          [x, -y, -z],
          [-x, -y, -z],
          [-x, y, -z],
          [x, y, -z],
        ],
      },
      {
        n: [1, 0, 0],
        v: [
          [x, -y, z],
          [x, -y, -z],
          [x, y, -z],
          [x, y, z],
        ],
      },
      {
        n: [-1, 0, 0],
        v: [
          [-x, -y, -z],
          [-x, -y, z],
          [-x, y, z],
          [-x, y, -z],
        ],
      },
      {
        n: [0, 1, 0],
        v: [
          [-x, y, z],
          [x, y, z],
          [x, y, -z],
          [-x, y, -z],
        ],
      },
      {
        n: [0, -1, 0],
        v: [
          [-x, -y, -z],
          [x, -y, -z],
          [x, -y, z],
          [-x, -y, z],
        ],
      },
    ];
    for (const f of faces) {
      const base = this.pos.length / 3;
      for (const p of f.v)
        this.vertex(p[0], p[1], p[2], f.n[0], f.n[1], f.n[2], p[0] / w + 0.5, p[1] / h + 0.5);
      this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    return this;
  }

  cylinder(
    rTop: number,
    rBottom: number,
    h: number,
    seg: number,
    capTop = true,
    capBottom = true,
  ): this {
    const half = h / 2;
    const slope = (rBottom - rTop) / h;
    const base = this.pos.length / 3;
    for (let i = 0; i <= seg; i++) {
      const t = i / seg;
      const a = t * TAU;
      const s = Math.sin(a);
      const c = Math.cos(a);
      const nl = Math.hypot(s, slope, c) || 1;
      this.vertex(s * rBottom, -half, c * rBottom, s / nl, slope / nl, c / nl, t, 0);
      this.vertex(s * rTop, half, c * rTop, s / nl, slope / nl, c / nl, t, 1);
    }
    for (let i = 0; i < seg; i++) {
      const b0 = base + i * 2;
      const t0 = b0 + 1;
      const b1 = base + (i + 1) * 2;
      const t1 = b1 + 1;
      this.idx.push(b0, b1, t1, b0, t1, t0);
    }
    if (capTop && rTop > 1e-5) {
      const center = this.vertex(0, half, 0, 0, 1, 0, 0.5, 0.5);
      const ringBase = this.pos.length / 3;
      for (let i = 0; i <= seg; i++) {
        const a = (i / seg) * TAU;
        this.vertex(Math.sin(a) * rTop, half, Math.cos(a) * rTop, 0, 1, 0, i / seg, 0.5);
      }
      for (let i = 0; i < seg; i++) this.idx.push(center, ringBase + i, ringBase + i + 1);
    }
    if (capBottom && rBottom > 1e-5) {
      const center = this.vertex(0, -half, 0, 0, -1, 0, 0.5, 0.5);
      const ringBase = this.pos.length / 3;
      for (let i = 0; i <= seg; i++) {
        const a = (i / seg) * TAU;
        this.vertex(Math.sin(a) * rBottom, -half, Math.cos(a) * rBottom, 0, -1, 0, i / seg, 0.5);
      }
      for (let i = 0; i < seg; i++) this.idx.push(center, ringBase + i + 1, ringBase + i);
    }
    return this;
  }

  sphere(r: number, segU = 16, segV = 12): this {
    const base = this.pos.length / 3;
    for (let i = 0; i <= segV; i++) {
      const v = i / segV;
      const lat = -Math.PI / 2 + v * Math.PI;
      const sy = Math.sin(lat);
      const cr = Math.cos(lat);
      for (let j = 0; j <= segU; j++) {
        const u = j / segU;
        const lon = u * TAU;
        const x = cr * Math.sin(lon);
        const z = cr * Math.cos(lon);
        this.vertex(x * r, sy * r, z * r, x, sy, z, u, v);
      }
    }
    const stride = segU + 1;
    for (let i = 0; i < segV; i++) {
      for (let j = 0; j < segU; j++) {
        const a = base + i * stride + j;
        const b = a + 1;
        const c = base + (i + 1) * stride + j + 1;
        const d = c - 1;
        this.idx.push(a, b, c, a, c, d);
      }
    }
    return this;
  }

  /**
   * Superellipsoid: e = 1 → ellipsoid, e ≈ 0.3–0.55 → soft rounded box / cushion.
   * Normals come from finite differences on the parametric surface.
   */
  superEllipsoid(rx: number, ry: number, rz: number, e = 0.5, segU = 20, segV = 12): this {
    const base = this.pos.length / 3;
    const lim = Math.PI / 2 - 0.0008;
    const surf = (u: number, v: number): Vec3 => {
      const cv = Math.cos(v);
      const sv = Math.sin(v);
      const rr = spow(cv, e);
      return [rx * rr * spow(Math.sin(u), e), ry * spow(sv, e), rz * rr * spow(Math.cos(u), e)];
    };
    const stride = segU + 1;
    for (let iv = 0; iv <= segV; iv++) {
      const v = -Math.PI / 2 + (iv / segV) * Math.PI;
      const vc = clamp(v, -lim, lim);
      for (let iu = 0; iu <= segU; iu++) {
        const u = (iu / segU) * TAU;
        const p = surf(u, v);
        const pu = V3.sub(surf(u + 0.004, vc), surf(u - 0.004, vc));
        const pv = V3.sub(surf(u, Math.min(lim, vc + 0.004)), surf(u, Math.max(-lim, vc - 0.004)));
        let n = V3.cross(pu, pv);
        if (V3.len(n) < 1e-8) n = p;
        if (V3.len(n) < 1e-8) n = [0, v < 0 ? -1 : 1, 0];
        n = V3.normalize(n);
        this.vertex(p[0], p[1], p[2], n[0], n[1], n[2], iu / segU, iv / segV);
      }
    }
    for (let iv = 0; iv < segV; iv++) {
      for (let iu = 0; iu < segU; iu++) {
        const a = base + iv * stride + iu;
        const b = a + 1;
        const c = base + (iv + 1) * stride + iu + 1;
        const d = c - 1;
        this.idx.push(a, b, c, a, c, d);
      }
    }
    return this;
  }

  torus(R: number, r: number, segR = 48, segT = 8): this {
    return this.torusArc(R, r, 0, TAU, segR, segT);
  }

  torusArc(R: number, r: number, start: number, arcLen: number, segR = 32, segT = 8): this {
    const base = this.pos.length / 3;
    for (let i = 0; i <= segR; i++) {
      const u = start + (i / segR) * arcLen;
      const su = Math.sin(u);
      const cu = Math.cos(u);
      for (let j = 0; j <= segT; j++) {
        const v = (j / segT) * TAU;
        const sv = Math.sin(v);
        const cv = Math.cos(v);
        const nx = su * cv;
        const ny = sv;
        const nz = cu * cv;
        this.vertex(R * su + r * nx, r * ny, R * cu + r * nz, nx, ny, nz, i / segR, j / segT);
      }
    }
    const stride = segT + 1;
    for (let i = 0; i < segR; i++) {
      for (let j = 0; j < segT; j++) {
        const a = base + i * stride + j;
        const b = base + (i + 1) * stride + j;
        const c = base + (i + 1) * stride + j + 1;
        const d = base + i * stride + j + 1;
        this.idx.push(a, b, c, a, c, d);
      }
    }
    return this;
  }

  plane(w: number, h: number): this {
    const x = w / 2;
    const y = h / 2;
    const a = this.vertex(-x, -y, 0, 0, 0, 1, 0, 0);
    const b = this.vertex(x, -y, 0, 0, 0, 1, 1, 0);
    const c = this.vertex(x, y, 0, 0, 0, 1, 1, 1);
    const d = this.vertex(-x, y, 0, 0, 0, 1, 0, 1);
    this.quad(a, b, c, d);
    return this;
  }

  disc(r: number, seg = 64): this {
    const center = this.vertex(0, 0, 0, 0, 1, 0, 0.5, 0.5);
    const ringBase = this.pos.length / 3;
    for (let i = 0; i <= seg; i++) {
      const a = (i / seg) * TAU;
      this.vertex(Math.sin(a) * r, 0, Math.cos(a) * r, 0, 1, 0, i / seg, 1);
    }
    for (let i = 0; i < seg; i++) this.idx.push(center, ringBase + i, ringBase + i + 1);
    return this;
  }

  tube(points: Vec3[], r0: number, r1: number, radialSeg = 8): this {
    const n = points.length;
    if (n < 2) return this;
    const base = this.pos.length / 3;
    const tangents: Vec3[] = [];
    for (let i = 0; i < n; i++) {
      const p0 = points[Math.max(0, i - 1)]!;
      const p1 = points[Math.min(n - 1, i + 1)]!;
      tangents.push(V3.normalize(V3.sub(p1, p0)));
    }
    for (let i = 0; i < n; i++) {
      const T = tangents[i]!;
      const ref: Vec3 = Math.abs(T[1]) < 0.92 ? [0, 1, 0] : [1, 0, 0];
      const N = V3.normalize(V3.cross(T, ref));
      const B = V3.normalize(V3.cross(T, N));
      const t = i / (n - 1);
      const radius = lerp(r0, r1, t);
      for (let j = 0; j <= radialSeg; j++) {
        const v = j / radialSeg;
        const a = v * TAU;
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        const nx = N[0] * ca + B[0] * sa;
        const ny = N[1] * ca + B[1] * sa;
        const nz = N[2] * ca + B[2] * sa;
        const p = points[i]!;
        this.vertex(p[0] + nx * radius, p[1] + ny * radius, p[2] + nz * radius, nx, ny, nz, t, v);
      }
    }
    const stride = radialSeg + 1;
    for (let i = 0; i < n - 1; i++) {
      for (let j = 0; j < radialSeg; j++) {
        const a = base + i * stride + j;
        const b = a + 1;
        const c = base + (i + 1) * stride + j + 1;
        const d = base + (i + 1) * stride + j;
        this.idx.push(a, b, c, a, c, d);
      }
    }
    return this;
  }

  shadowQuad(w: number, d: number): this {
    const a = this.vertex(-w / 2, 0, -d / 2, 0, 1, 0, 0, 0);
    const b = this.vertex(w / 2, 0, -d / 2, 0, 1, 0, 1, 0);
    const c = this.vertex(w / 2, 0, d / 2, 0, 1, 0, 1, 1);
    const dd = this.vertex(-w / 2, 0, d / 2, 0, 1, 0, 0, 1);
    this.quad(a, b, c, dd);
    return this;
  }

  ribbon(points: Vec3[], width: number): this {
    const n = points.length;
    const base = this.pos.length / 3;
    for (let i = 0; i < n; i++) {
      const p0 = points[Math.max(0, i - 1)]!;
      const p1 = points[Math.min(n - 1, i + 1)]!;
      let tx = p1[0] - p0[0];
      let tz = p1[2] - p0[2];
      const tl = Math.hypot(tx, tz) || 1;
      tx /= tl;
      tz /= tl;
      const px = -tz * (width / 2);
      const pz = tx * (width / 2);
      const p = points[i]!;
      const t = i / (n - 1);
      this.vertex(p[0] + px, p[1], p[2] + pz, 0, 1, 0, t, 0);
      this.vertex(p[0] - px, p[1], p[2] - pz, 0, 1, 0, t, 1);
    }
    for (let i = 0; i < n - 1; i++) {
      const a = base + i * 2;
      const b = a + 1;
      const c = base + (i + 1) * 2 + 1;
      const d = base + (i + 1) * 2;
      this.quad(a, b, c, d);
    }
    return this;
  }

  toData(): MeshData {
    if (this.pos.length / 3 > 65535) throw new Error('GeoBuilder: mesh exceeds Uint16 index range');
    return {
      positions: new Float32Array(this.pos),
      normals: new Float32Array(this.nor),
      uvs: new Float32Array(this.uv),
      indices: new Uint16Array(this.idx),
      vertexCount: this.pos.length / 3,
      triangleCount: this.idx.length / 3,
    };
  }
}

export function addLimb(b: GeoBuilder, p0: Vec3, p1: Vec3, radius: number, radial = 8): void {
  b.tube([p0, p1], radius, radius, radial);
  b.push(M4.translation(p0[0], p0[1], p0[2]))
    .sphere(radius, 10, 8)
    .pop();
  b.push(M4.translation(p1[0], p1[1], p1[2]))
    .sphere(radius, 10, 8)
    .pop();
}

export function quadraticPoints(p0: Vec3, p1: Vec3, p2: Vec3, segments: number): Vec3[] {
  const out: Vec3[] = [];
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    const it = 1 - t;
    out.push([
      it * it * p0[0] + 2 * it * t * p1[0] + t * t * p2[0],
      it * it * p0[1] + 2 * it * t * p1[1] + t * t * p2[1],
      it * it * p0[2] + 2 * it * t * p1[2] + t * t * p2[2],
    ]);
  }
  return out;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function buildParticleData(count: number): {
  positions: Float32Array;
  data: Float32Array;
  count: number;
} {
  const rnd = mulberry32(0x5eed1234);
  const positions = new Float32Array(count * 3);
  const data = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const radius = 1.2 + Math.sqrt(rnd()) * 12.5;
    const angle = rnd() * TAU;
    positions[i * 3] = Math.cos(angle) * radius;
    positions[i * 3 + 1] = rnd() * 6.2;
    positions[i * 3 + 2] = Math.sin(angle) * radius;
    data[i * 3] = rnd();
    data[i * 3 + 1] = 0.35 + rnd() * 0.65;
    data[i * 3 + 2] = 0.55 + rnd() * 1.1;
  }
  return { positions, data, count };
}
