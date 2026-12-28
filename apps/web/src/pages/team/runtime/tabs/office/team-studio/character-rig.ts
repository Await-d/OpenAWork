/**
 * team-studio · 角色网格与姿态过渡（由 renderer.ts 拆出）
 *
 * 部门圆桌模型下，角色网格按「座位 key」缓存、按成员造型池下标（styleIndex）
 * 与座位坐高构建：座位不再绑定固定造型，同一成员换座位只重建该座位的网格。
 * 网格按需懒加载（首次 setPose 时才构建），成员离场后由 retain 回收。
 *
 * 两类交叉淡化：
 *   - 同座位姿态切换（pose transition）：旧姿态网格淡出、新姿态淡入；
 *   - 行走到达（arrival fade）：缓存的 walk 网格淡出、当前坐姿淡入。
 * 渲染器只负责按 getDrawState 返回的网格与 alpha 绘制。
 */

import type { GlMesh, StudioPose, StudioSeatId } from './types.js';
import { buildFigureData } from './geometry.js';
import { uploadMeshData } from './gl.js';
import { getSeatLayout } from './studio-data.js';

export interface UploadedFigure {
  body: Record<string, GlMesh>;
  head: Record<string, GlMesh>;
}

export interface CharacterFigureDrawState {
  /** 当前姿态（或 walk）网格。 */
  current: UploadedFigure;
  /** 过渡中的旧网格：arrival 为 walk 网格，pose 为旧姿态网格。 */
  previous: UploadedFigure | null;
  /** current 的不透明度（0–1），previous 使用 1 - blend。 */
  blend: number;
  previousKind: 'walk' | 'pose' | null;
  /** 过渡中的旧姿态：用于让随姿态出现的道具（如工作态桌沿笔电）同步淡出。 */
  previousPose: StudioPose | null;
}

export interface CharacterRig {
  /** 更新某座位的坐姿网格；animate 且非行走中时保留旧网格做交叉淡化。 */
  setPose(
    seat: StudioSeatId,
    pose: StudioPose,
    styleIndex: number,
    opts: { animate: boolean; walking: boolean },
  ): void;
  /** 确保该造型的 walk 网格已上传（walk 与座位无关，按造型缓存）。 */
  ensureWalk(seat: StudioSeatId, styleIndex: number): void;
  /** 行走刚到达：启动 walk → 坐姿的短暂交叉淡化。 */
  markArrival(seat: StudioSeatId): void;
  /** 推进两类淡化计时，并在结束时释放旧网格 / 记录。 */
  advance(dt: number): void;
  getDrawState(seat: StudioSeatId, pose: StudioPose): CharacterFigureDrawState | null;
  /** 释放不再有成员的座位网格（成员离场 / 换座后回收）。 */
  retain(activeSeats: Iterable<StudioSeatId>): void;
  destroy(): void;
}

/** 同座位姿态切换的交叉淡化时长（秒）。 */
const FIGURE_FADE_DURATION = 0.32;
/** 行走到达后 walk 姿态 → 坐姿的交叉淡化时长（秒）。 */
const ARRIVAL_FADE_DURATION = 0.22;

export function createCharacterRig(gl: WebGLRenderingContext): CharacterRig {
  const figureMeshes: Partial<Record<StudioSeatId, UploadedFigure>> = {};
  const poseBySeat: Partial<Record<StudioSeatId, StudioPose>> = {};
  const styleBySeat: Partial<Record<StudioSeatId, number>> = {};
  const walkMeshes = new Map<string, UploadedFigure>();
  const poseTransitions = new Map<
    StudioSeatId,
    { old: UploadedFigure; oldPose: StudioPose; t: number; duration: number }
  >();
  const arrivalFades = new Map<StudioSeatId, { t: number; duration: number }>();

  function deleteMesh(mesh: GlMesh): void {
    gl.deleteBuffer(mesh.pos);
    if (mesh.nor) gl.deleteBuffer(mesh.nor);
    if (mesh.uv) gl.deleteBuffer(mesh.uv);
    if (mesh.idx) gl.deleteBuffer(mesh.idx);
  }

  function deleteFigure(figure: UploadedFigure): void {
    for (const mesh of Object.values(figure.body)) deleteMesh(mesh);
    for (const mesh of Object.values(figure.head)) deleteMesh(mesh);
  }

  function uploadFigure(figure: ReturnType<typeof buildFigureData>): UploadedFigure {
    const out: UploadedFigure = { body: {}, head: {} };
    for (const key of Object.keys(figure.body)) {
      const data = figure.body[key];
      if (data) out.body[key] = uploadMeshData(gl, data);
    }
    for (const key of Object.keys(figure.head)) {
      const data = figure.head[key];
      if (data) out.head[key] = uploadMeshData(gl, data);
    }
    return out;
  }

  function walkKey(styleIndex: number, seatY: number): string {
    return `${styleIndex}:${seatY.toFixed(3)}`;
  }

  function buildFor(seat: StudioSeatId, styleIndex: number, pose: StudioPose): UploadedFigure {
    return uploadFigure(buildFigureData(styleIndex, getSeatLayout(seat).seatY, pose));
  }

  function setPose(
    seat: StudioSeatId,
    pose: StudioPose,
    styleIndex: number,
    opts: { animate: boolean; walking: boolean },
  ): void {
    const prevPose = poseBySeat[seat];
    const prevStyle = styleBySeat[seat];
    const styleChanged = prevStyle !== undefined && prevStyle !== styleIndex;
    if (prevPose === pose && !styleChanged) return;
    try {
      const pending = poseTransitions.get(seat);
      if (pending) {
        deleteFigure(pending.old);
        poseTransitions.delete(seat);
      }
      const old = figureMeshes[seat];
      figureMeshes[seat] = buildFor(seat, styleIndex, pose);
      poseBySeat[seat] = pose;
      styleBySeat[seat] = styleIndex;
      if (!old) return;
      if (opts.animate && !opts.walking && !styleChanged) {
        // 同座位姿态变化：保留旧网格做交叉淡化，避免姿势一帧硬切。
        arrivalFades.delete(seat);
        poseTransitions.set(seat, {
          old,
          oldPose: prevPose ?? pose,
          t: 0,
          duration: FIGURE_FADE_DURATION,
        });
      } else {
        // 行走中不可见旧坐姿 / 首次同步 / 造型变更：直接释放旧网格（到达后由 arrivalFades 过渡）。
        deleteFigure(old);
      }
    } catch (err) {
      console.warn('[TeamStudio] rebuild figure failed:', err);
    }
  }

  function ensureWalk(seat: StudioSeatId, styleIndex: number): void {
    const seatY = getSeatLayout(seat).seatY;
    const key = walkKey(styleIndex, seatY);
    if (walkMeshes.has(key)) return;
    try {
      walkMeshes.set(key, buildFor(seat, styleIndex, 'walk'));
    } catch (err) {
      console.warn('[TeamStudio] build walk figure failed:', err);
    }
  }

  function markArrival(seat: StudioSeatId): void {
    const style = styleBySeat[seat];
    const walk = style != null ? walkMeshes.get(walkKey(style, getSeatLayout(seat).seatY)) : null;
    if (style != null && walk && poseBySeat[seat] !== 'walk') {
      arrivalFades.set(seat, { t: 0, duration: ARRIVAL_FADE_DURATION });
    }
  }

  function advance(dt: number): void {
    for (const [seat, transition] of poseTransitions) {
      transition.t += dt;
      if (transition.t >= transition.duration) {
        deleteFigure(transition.old);
        poseTransitions.delete(seat);
      }
    }
    for (const [seat, fade] of arrivalFades) {
      fade.t += dt;
      if (fade.t >= fade.duration) arrivalFades.delete(seat);
    }
  }

  function getDrawState(seat: StudioSeatId, pose: StudioPose): CharacterFigureDrawState | null {
    const current = figureMeshes[seat];
    if (!current) return null;
    const style = styleBySeat[seat];
    const walk =
      style != null ? walkMeshes.get(walkKey(style, getSeatLayout(seat).seatY)) : undefined;
    if (pose === 'walk') {
      return {
        current: walk ?? current,
        previous: null,
        blend: 1,
        previousKind: null,
        previousPose: null,
      };
    }
    const arrival = arrivalFades.get(seat);
    if (arrival && walk) {
      return {
        current,
        previous: walk,
        blend: Math.min(1, Math.max(0, arrival.t / arrival.duration)),
        previousKind: 'walk',
        previousPose: 'walk',
      };
    }
    const transition = poseTransitions.get(seat);
    if (transition) {
      return {
        current,
        previous: transition.old,
        blend: Math.min(1, Math.max(0, transition.t / transition.duration)),
        previousKind: 'pose',
        previousPose: transition.oldPose,
      };
    }
    return { current, previous: null, blend: 1, previousKind: null, previousPose: null };
  }

  function retain(activeSeats: Iterable<StudioSeatId>): void {
    const active = new Set(activeSeats);
    for (const seat of Object.keys(figureMeshes) as StudioSeatId[]) {
      if (active.has(seat)) continue;
      const figure = figureMeshes[seat];
      if (figure) deleteFigure(figure);
      delete figureMeshes[seat];
      delete poseBySeat[seat];
      delete styleBySeat[seat];
      const transition = poseTransitions.get(seat);
      if (transition) {
        deleteFigure(transition.old);
        poseTransitions.delete(seat);
      }
      arrivalFades.delete(seat);
    }
  }

  function destroy(): void {
    for (const figure of Object.values(figureMeshes)) {
      if (figure) deleteFigure(figure);
    }
    for (const figure of walkMeshes.values()) deleteFigure(figure);
    for (const transition of poseTransitions.values()) deleteFigure(transition.old);
    poseTransitions.clear();
    arrivalFades.clear();
    walkMeshes.clear();
    for (const seat of Object.keys(figureMeshes) as StudioSeatId[]) {
      delete figureMeshes[seat];
      delete poseBySeat[seat];
      delete styleBySeat[seat];
    }
  }

  return { setPose, ensureWalk, markArrival, advance, getDrawState, retain, destroy };
}
