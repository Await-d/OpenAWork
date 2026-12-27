/**
 * team-studio · office tab 与全屏视图共享的相机 / 后处理参数状态
 *
 * 两个视图各自拥有独立 WebGL 控制器，但相机机位与渲染实验室参数必须在切换全屏时
 * 保持一致。共享状态不依赖 React：控制器在参数/相机变化时写入，另一个实例订阅后
 * 立即同步；通过 source 标记忽略自身回写，避免形成回环。
 */

import { createDefaultStudioParams, normalizeStudioParam, parseStudioQuery } from './params.js';
import type { StudioCameraSnapshot, StudioParams } from './types.js';

export type StudioSharedSource = object;

export interface StudioSharedState {
  getParams(): StudioParams;
  setParams(partial: Partial<StudioParams>, source?: StudioSharedSource): StudioParams;
  subscribeParams(
    listener: (params: StudioParams, source?: StudioSharedSource) => void,
  ): () => void;
  getCamera(): StudioCameraSnapshot | null;
  setCamera(camera: StudioCameraSnapshot | null, source?: StudioSharedSource): void;
  subscribeCamera(
    listener: (camera: StudioCameraSnapshot | null, source?: StudioSharedSource) => void,
  ): () => void;
}

function paramsEqual(a: StudioParams, b: StudioParams): boolean {
  const keys = Object.keys(a) as Array<keyof StudioParams>;
  return keys.every((key) => a[key] === b[key]);
}

function cameraEqual(a: StudioCameraSnapshot | null, b: StudioCameraSnapshot | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.preset === b.preset &&
    Math.abs(a.yaw - b.yaw) < 1e-4 &&
    Math.abs(a.pitch - b.pitch) < 1e-4 &&
    Math.abs(a.radius - b.radius) < 1e-4 &&
    Math.abs(a.target[0] - b.target[0]) < 1e-4 &&
    Math.abs(a.target[1] - b.target[1]) < 1e-4 &&
    Math.abs(a.target[2] - b.target[2]) < 1e-4
  );
}

function cloneCamera(camera: StudioCameraSnapshot): StudioCameraSnapshot {
  return {
    preset: camera.preset,
    yaw: camera.yaw,
    pitch: camera.pitch,
    radius: camera.radius,
    target: [camera.target[0], camera.target[1], camera.target[2]],
    eye: [camera.eye[0], camera.eye[1], camera.eye[2]],
  };
}

export function createStudioSharedState(): StudioSharedState {
  const search = typeof window === 'undefined' ? '' : window.location.search;
  let params: StudioParams = {
    ...createDefaultStudioParams(),
    ...parseStudioQuery(search).partial,
  };
  let camera: StudioCameraSnapshot | null = null;
  const paramListeners = new Set<(params: StudioParams, source?: StudioSharedSource) => void>();
  const cameraListeners = new Set<
    (camera: StudioCameraSnapshot | null, source?: StudioSharedSource) => void
  >();

  return {
    getParams(): StudioParams {
      return { ...params };
    },
    setParams(partial: Partial<StudioParams>, source?: StudioSharedSource): StudioParams {
      const changed = partial as unknown as Record<string, unknown>;
      const next: StudioParams = { ...params };
      for (const key of Object.keys(changed)) {
        const normalized = normalizeStudioParam(key, changed[key]);
        if (normalized === undefined) continue;
        (next as unknown as Record<string, unknown>)[key] = normalized;
      }
      if (paramsEqual(params, next)) return { ...params };
      params = next;
      const snapshot = { ...params };
      for (const listener of paramListeners) listener(snapshot, source);
      return { ...params };
    },
    subscribeParams(listener): () => void {
      paramListeners.add(listener);
      return () => {
        paramListeners.delete(listener);
      };
    },
    getCamera(): StudioCameraSnapshot | null {
      return camera ? cloneCamera(camera) : null;
    },
    setCamera(next: StudioCameraSnapshot | null, source?: StudioSharedSource): void {
      if (cameraEqual(camera, next)) return;
      camera = next ? cloneCamera(next) : null;
      const snapshot = camera ? cloneCamera(camera) : null;
      for (const listener of cameraListeners) listener(snapshot, source);
    },
    subscribeCamera(listener): () => void {
      cameraListeners.add(listener);
      return () => {
        cameraListeners.delete(listener);
      };
    },
  };
}
