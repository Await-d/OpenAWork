/**
 * team-studio · 轨道相机
 *
 * 四自由度（yaw / pitch / radius / target）+ 指数阻尼 + easeInOutCubic 补间；
 * 射线拾取与屏幕投影、billboard 模型矩阵也在这里，便于无 WebGL 环境下单测。
 */

import { M4, PI, V3, clamp, easeInOutCubic, lerp } from './math.js';
import type { Mat4, StudioCameraPreset, StudioCameraSnapshot, Vec3 } from './types.js';

export const FOV_Y = (36 * Math.PI) / 180;
/** 设计基准宽高比（16:10）：比它更窄的视口（例如停靠对话面板后的 3D 区域）按水平视野不变放大纵向 FOV。 */
const DESIGN_ASPECT = 1.6;
const MAX_FOV_Y = (58 * Math.PI) / 180;

export interface CameraPose {
  yaw: number;
  pitch: number;
  radius: number;
  target: Vec3;
}

export type CameraPresetName = 'overview' | 'stage' | 'top' | 'window';

export const CAMERA_PRESETS: Record<CameraPresetName, CameraPose> = {
  overview: { yaw: -0.34, pitch: 0.42, radius: 28.5, target: [0.2, 1.45, 0.25] },
  stage: { yaw: 0.14, pitch: 0.25, radius: 12.5, target: [0, 1.9, -0.1] },
  top: { yaw: 0.0, pitch: 1.12, radius: 30.0, target: [0, 0.6, 0.0] },
  window: { yaw: 0.42, pitch: 0.17, radius: 18.5, target: [0.4, 1.7, -2.0] },
};

export const CAMERA_PRESET_LABELS: Record<CameraPresetName, string> = {
  overview: '全景',
  stage: '舞台',
  top: '俯视',
  window: '窗边',
};

export interface CameraTargetAgent {
  id: string;
  x: number;
  z: number;
  yaw: number;
  seatY: number;
}

interface CamTween {
  t: number;
  dur: number;
  from: CameraPose;
  to: CameraPose;
}

export interface ScreenPoint {
  x: number;
  y: number;
  ndcX: number;
  ndcY: number;
  visible: boolean;
}

export interface StudioCameraViewInput {
  yaw?: number;
  pitch?: number;
  radius?: number;
  target?: Vec3;
  immediate?: boolean;
  duration?: number;
}

const PITCH_MIN = 0.06;
const PITCH_MAX = 1.38;
const RADIUS_MIN = 3.4;
const RADIUS_MAX = 42.0;

export class StudioCamera {
  yaw = -0.34;
  pitch = 0.42;
  radius = 28.5;
  tx = 0.2;
  ty = 1.45;
  tz = 0.25;
  dyaw = -0.34;
  dpitch = 0.42;
  dradius = 28.5;
  dtx = 0.2;
  dty = 1.45;
  dtz = 0.25;
  preset: StudioCameraPreset = 'overview';
  tween: CamTween | null = null;
  eye: Vec3 = [0, 9, 18];
  target: Vec3 = [0.05, 1.45, -0.5];
  view: Mat4 = M4.identity();
  proj: Mat4 = M4.identity();
  vp: Mat4 = M4.identity();
  aspect = 1.6;
  /** 当前实际使用的纵向 FOV（随宽高比自适应，供投影与射线拾取共用）。 */
  currentFovY = FOV_Y;
  dragging = false;
  pinching = false;

  private readonly onPresetChange: ((preset: StudioCameraPreset) => void) | undefined;

  constructor(onPresetChange?: (preset: StudioCameraPreset) => void) {
    this.onPresetChange = onPresetChange;
  }

  private notifyPreset(): void {
    this.onPresetChange?.(this.preset);
  }

  cancelTween(): void {
    if (this.tween) {
      this.tween = null;
      this.dyaw = this.yaw;
      this.dpitch = this.pitch;
      this.dradius = this.radius;
      this.dtx = this.tx;
      this.dty = this.ty;
      this.dtz = this.tz;
    }
  }

  tweenTo(to: CameraPose, dur: number): void {
    const from: CameraPose = {
      yaw: this.yaw,
      pitch: this.pitch,
      radius: this.radius,
      target: [this.tx, this.ty, this.tz],
    };
    let dyaw = to.yaw - this.yaw;
    dyaw = Math.atan2(Math.sin(dyaw), Math.cos(dyaw));
    this.tween = {
      t: 0,
      dur: Math.max(0.001, dur),
      from,
      to: {
        yaw: this.yaw + dyaw,
        pitch: to.pitch,
        radius: to.radius,
        target: [to.target[0], to.target[1], to.target[2]],
      },
    };
  }

  setPreset(
    name: CameraPresetName,
    opts: { immediate?: boolean; duration?: number } = {},
  ): boolean {
    const p = CAMERA_PRESETS[name];
    if (!p) return false;
    if (opts.immediate) {
      this.tween = null;
      this.yaw = this.dyaw = p.yaw;
      this.pitch = this.dpitch = p.pitch;
      this.radius = this.dradius = p.radius;
      this.tx = this.dtx = p.target[0];
      this.ty = this.dty = p.target[1];
      this.tz = this.dtz = p.target[2];
    } else {
      this.tweenTo(p, opts.duration ?? 1.05);
    }
    this.preset = name;
    this.notifyPreset();
    return true;
  }

  focusAgent(agent: CameraTargetAgent, opts: { duration?: number } = {}): boolean {
    const to: CameraPose = {
      yaw: agent.yaw + 0.42,
      pitch: 0.15,
      radius: 4.7,
      target: [agent.x, agent.seatY + 0.72, agent.z],
    };
    this.tweenTo(to, opts.duration ?? 0.95);
    this.preset = 'focus';
    this.notifyPreset();
    return true;
  }

  reset(immediate = false): void {
    this.setPreset('overview', { immediate, duration: 1.0 });
  }

  /** 用户开始拖拽 / 滚轮缩放：取消补间并切到自由视角。 */
  beginInteraction(): void {
    this.cancelTween();
    if (this.preset !== 'free') {
      this.preset = 'free';
      this.notifyPreset();
    }
  }

  panBy(dx: number, dy: number, factor: number): void {
    const scale = this.dradius * 0.00135 * factor;
    const rightX = Math.cos(this.dyaw);
    const rightZ = -Math.sin(this.dyaw);
    this.dtx = clamp(this.dtx - rightX * dx * scale, -9.0, 9.0);
    this.dtz = clamp(this.dtz - rightZ * dx * scale, -9.0, 9.0);
    this.dty = clamp(this.dty + dy * scale, 0.35, 6.0);
  }

  rotateBy(dx: number, dy: number): void {
    this.dyaw -= dx * 0.0052;
    this.dpitch = clamp(this.dpitch + dy * 0.0042, PITCH_MIN, PITCH_MAX);
  }

  zoomBy(deltaY: number): void {
    const factor = Math.exp(clamp(deltaY, -120, 120) * 0.0013);
    this.dradius = clamp(this.dradius * factor, 5.0, 40.0);
  }

  update(dt: number, autoOrbit: boolean): void {
    if (this.tween) {
      this.tween.t += dt;
      const k = easeInOutCubic(clamp(this.tween.t / this.tween.dur, 0, 1));
      const a = this.tween.from;
      const b = this.tween.to;
      this.yaw = lerp(a.yaw, b.yaw, k);
      this.pitch = lerp(a.pitch, b.pitch, k);
      this.radius = lerp(a.radius, b.radius, k);
      this.tx = lerp(a.target[0], b.target[0], k);
      this.ty = lerp(a.target[1], b.target[1], k);
      this.tz = lerp(a.target[2], b.target[2], k);
      this.dyaw = this.yaw;
      this.dpitch = this.pitch;
      this.dradius = this.radius;
      this.dtx = this.tx;
      this.dty = this.ty;
      this.dtz = this.tz;
      if (this.tween.t >= this.tween.dur) this.tween = null;
    } else {
      if (autoOrbit && !this.dragging && !this.pinching) {
        this.dyaw += dt * 0.028;
      }
      const k = 1 - Math.exp(-dt * 10);
      this.yaw += (this.dyaw - this.yaw) * k;
      this.pitch += (this.dpitch - this.pitch) * k;
      this.radius += (this.dradius - this.radius) * k;
      this.tx += (this.dtx - this.tx) * k;
      this.ty += (this.dty - this.ty) * k;
      this.tz += (this.dtz - this.tz) * k;
    }
    this.pitch = clamp(this.pitch, PITCH_MIN, PITCH_MAX);
    this.radius = clamp(this.radius, RADIUS_MIN, RADIUS_MAX);

    const cp = Math.cos(this.pitch);
    const sp = Math.sin(this.pitch);
    this.target = [this.tx, this.ty, this.tz];
    this.eye = [
      this.tx + Math.sin(this.yaw) * cp * this.radius,
      this.ty + sp * this.radius,
      this.tz + Math.cos(this.yaw) * cp * this.radius,
    ];
    this.view = M4.lookAt(this.eye, this.target, [0, 1, 0]);
    const aspect = Math.max(0.5, this.aspect);
    const adaptedFov =
      aspect < DESIGN_ASPECT
        ? 2 * Math.atan(Math.tan(FOV_Y / 2) * (DESIGN_ASPECT / aspect))
        : FOV_Y;
    this.currentFovY = Math.min(MAX_FOV_Y, adaptedFov);
    this.proj = M4.perspective(this.currentFovY, this.aspect, 0.4, 120);
    this.vp = M4.mul(this.proj, this.view);
  }

  pickAgent(
    clientX: number,
    clientY: number,
    rect: { left: number; top: number; width: number; height: number },
    agents: CameraTargetAgent[],
  ): string | null {
    const ndcX = ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
    const ndcY = 1 - ((clientY - rect.top) / Math.max(1, rect.height)) * 2;
    const forward = V3.normalize(V3.sub(this.target, this.eye));
    const right = V3.normalize(V3.cross(forward, [0, 1, 0]));
    const up = V3.cross(right, forward);
    const tanHalf = Math.tan(this.currentFovY / 2);
    const dir = V3.normalize([
      forward[0] + right[0] * ndcX * this.aspect * tanHalf + up[0] * ndcY * tanHalf,
      forward[1] + right[1] * ndcX * this.aspect * tanHalf + up[1] * ndcY * tanHalf,
      forward[2] + right[2] * ndcX * this.aspect * tanHalf + up[2] * ndcY * tanHalf,
    ]);
    let bestId: string | null = null;
    let bestT = Infinity;
    const radius = 0.86;
    for (const agent of agents) {
      const c: Vec3 = [agent.x, agent.seatY + 0.38, agent.z];
      const oc = V3.sub(c, this.eye);
      const tca = V3.dot(oc, dir);
      if (tca < 0) continue;
      const d2 = V3.dot(oc, oc) - tca * tca;
      if (d2 > radius * radius) continue;
      if (tca < bestT) {
        bestT = tca;
        bestId = agent.id;
      }
    }
    return bestId;
  }

  projectToScreen(p: Vec3, cssW: number, cssH: number): ScreenPoint {
    const clip = M4.transformPoint(this.vp, p);
    const w = clip[3];
    if (w <= 0.0001) return { x: 0, y: 0, ndcX: 0, ndcY: 0, visible: false };
    const ndcX = clip[0] / w;
    const ndcY = clip[1] / w;
    return {
      x: (ndcX * 0.5 + 0.5) * cssW,
      y: (1 - (ndcY * 0.5 + 0.5)) * cssH,
      ndcX,
      ndcY,
      visible: ndcX > -1.08 && ndcX < 1.08 && ndcY > -1.1 && ndcY < 1.12,
    };
  }

  /** 计算 billboard（与 billboardModel 同构）在屏幕上的轴对齐包围盒，供 DOM 标签避让。 */
  projectBillboardRect(
    pos: Vec3,
    w: number,
    h: number,
    cssW: number,
    cssH: number,
  ): { left: number; right: number; top: number; bottom: number; visible: boolean } {
    const forward = V3.normalize(V3.sub(this.eye, pos));
    let right = V3.cross([0, 1, 0], forward);
    if (V3.len(right) < 1e-4) right = [1, 0, 0];
    right = V3.normalize(right);
    const up = V3.cross(forward, right);
    const hw = w / 2;
    const hh = h / 2;
    let left = Infinity;
    let rightEdge = -Infinity;
    let top = Infinity;
    let bottom = -Infinity;
    let anyVisible = false;
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        const corner: Vec3 = [
          pos[0] + right[0] * sx * hw + up[0] * sy * hh,
          pos[1] + right[1] * sx * hw + up[1] * sy * hh,
          pos[2] + right[2] * sx * hw + up[2] * sy * hh,
        ];
        const s = this.projectToScreen(corner, cssW, cssH);
        if (s.visible) anyVisible = true;
        left = Math.min(left, s.x);
        rightEdge = Math.max(rightEdge, s.x);
        top = Math.min(top, s.y);
        bottom = Math.max(bottom, s.y);
      }
    }
    return { left, right: rightEdge, top, bottom, visible: anyVisible };
  }

  billboardModel(pos: Vec3, w: number, h: number, roll = 0): Float32Array {
    const forward = V3.normalize(V3.sub(this.eye, pos));
    let right = V3.cross([0, 1, 0], forward);
    if (V3.len(right) < 1e-4) right = [1, 0, 0];
    right = V3.normalize(right);
    const up = V3.cross(forward, right);
    const cr = Math.cos(roll);
    const sr = Math.sin(roll);
    const rx = right[0] * cr + up[0] * sr;
    const ry = right[1] * cr + up[1] * sr;
    const rz = right[2] * cr + up[2] * sr;
    const ux = -right[0] * sr + up[0] * cr;
    const uy = -right[1] * sr + up[1] * cr;
    const uz = -right[2] * sr + up[2] * cr;
    return new Float32Array([
      rx * w,
      ry * w,
      rz * w,
      0,
      ux * h,
      uy * h,
      uz * h,
      0,
      forward[0],
      forward[1],
      forward[2],
      0,
      pos[0],
      pos[1],
      pos[2],
      1,
    ]);
  }

  applyView(view: StudioCameraViewInput): boolean {
    if (!view || typeof view !== 'object') return false;
    const num = (v: unknown, fallback: number): number => {
      if (v == null) return fallback;
      const n = Number(v);
      return Number.isFinite(n) ? n : fallback;
    };
    const targetInput = view.target;
    const next: CameraPose = {
      yaw: num(view.yaw, this.tween ? this.tween.to.yaw : this.dyaw),
      pitch: clamp(
        num(view.pitch, this.tween ? this.tween.to.pitch : this.dpitch),
        PITCH_MIN,
        PITCH_MAX,
      ),
      radius: clamp(num(view.radius, this.tween ? this.tween.to.radius : this.dradius), 5, 30),
      target:
        Array.isArray(targetInput) &&
        targetInput.length === 3 &&
        targetInput.every((n) => Number.isFinite(Number(n)))
          ? [Number(targetInput[0]), Number(targetInput[1]), Number(targetInput[2])]
          : this.tween
            ? [this.tween.to.target[0], this.tween.to.target[1], this.tween.to.target[2]]
            : [this.dtx, this.dty, this.dtz],
    };
    if (view.immediate) {
      this.cancelTween();
      this.yaw = this.dyaw = next.yaw;
      this.pitch = this.dpitch = next.pitch;
      this.radius = this.dradius = next.radius;
      this.tx = this.dtx = next.target[0];
      this.ty = this.dty = next.target[1];
      this.tz = this.dtz = next.target[2];
    } else {
      this.tweenTo(next, view.duration == null ? 0.6 : Number(view.duration));
    }
    this.preset = 'free';
    this.notifyPreset();
    return true;
  }

  getSnapshot(): StudioCameraSnapshot {
    return {
      preset: this.preset,
      yaw: this.yaw,
      pitch: this.pitch,
      radius: this.radius,
      target: [this.tx, this.ty, this.tz],
      eye: [this.eye[0], this.eye[1], this.eye[2]],
    };
  }
}

export { PI };
