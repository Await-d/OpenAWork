/**
 * team-studio · 粉彩材质与基础配色
 *
 * 由 V2 演示版的 07-render.js 顶部派生数据拆出：高明度粉彩反照率 + 较高粗糙度，
 * 自发光只留给吊灯灯泡与平板屏幕。所有颜色从 sRGB 十六进制转线性空间。
 *
 * 场景环境（天空 / 地板 / 舞台 / 地毯 / 灯光 / 家具材质）随应用主题派生，
 * 见 `scene-theme.ts`；这里只保留与主题无关的角色材质池与基础调色板。
 */

import type { MaterialSpec, Vec3 } from './types.js';
import { CHARACTER_STYLE_POOL } from './studio-data.js';

export function hexToLinear(hex: string): Vec3 {
  const n = parseInt(hex.replace('#', ''), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255);
  const out = c.map((v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return [out[0] ?? 0, out[1] ?? 0, out[2] ?? 0];
}

export const PALETTE: Record<string, string> = {
  cream: '#f7ead6',
  white: '#f5efe6',
  wood: '#e3b986',
  woodDark: '#b27c4f',
  coral: '#ff8f7e',
  coralSoft: '#ffc4b8',
  sky: '#63bdf5',
  skySoft: '#c6e8ff',
  mint: '#56c9b3',
  mintDark: '#3aa892',
  butter: '#f7c05c',
  butterSoft: '#ffe6b5',
  lilac: '#a595ff',
  leaf: '#59bf7d',
  leafLight: '#8fd996',
  leafDark: '#2f8a5e',
  pot: '#e7a07d',
  potCream: '#f1e1cc',
  charcoal: '#3d455c',
  slate: '#69758f',
  gray: '#c7d2e0',
  gold: '#eeb347',
  cloud: '#f1f5fa',
};

export interface PastelMatOptions {
  metallic?: number;
  roughness?: number;
  rim?: number;
  detail?: number;
  emissive?: Vec3;
  emissiveStrength?: number;
  rimTint?: Vec3;
}

export function pastelMat(hex: string, opts: PastelMatOptions = {}): MaterialSpec {
  return {
    base: hexToLinear(hex),
    metallic: opts.metallic ?? 0,
    roughness: opts.roughness ?? 0.72,
    rim: opts.rim ?? 0.1,
    detail: opts.detail ?? 0.06,
    ...(opts.emissive ? { emissive: opts.emissive } : {}),
    emissiveStrength: opts.emissiveStrength ?? 0,
    ...(opts.rimTint ? { rimTint: opts.rimTint } : {}),
  };
}

export interface CharacterMaterials {
  body: Record<string, MaterialSpec>;
  head: Record<string, MaterialSpec>;
}

/** 角色材质池：与 studio-data 的 CHARACTER_STYLE_POOL 一一对应，按成员 styleIndex 取用。 */
export const CHARACTER_MATS: CharacterMaterials[] = CHARACTER_STYLE_POOL.map((s) => {
  const shirtMat = pastelMat(s.shirt, { roughness: 0.82, detail: 0.06 });
  const skinMat = pastelMat(s.skin, { roughness: 0.7, rim: 0.08, detail: 0 });
  return {
    body: {
      shirt: shirtMat,
      sleeveL: shirtMat,
      sleeveR: shirtMat,
      skin: skinMat,
      handL: skinMat,
      handR: skinMat,
      pants: pastelMat(s.pants, { roughness: 0.84, detail: 0.05 }),
      shoes: pastelMat(s.shoes, { roughness: 0.6, detail: 0.03 }),
      legL: pastelMat(s.pants, { roughness: 0.84, detail: 0.05 }),
      legR: pastelMat(s.pants, { roughness: 0.84, detail: 0.05 }),
      shoeL: pastelMat(s.shoes, { roughness: 0.6, detail: 0.03 }),
      shoeR: pastelMat(s.shoes, { roughness: 0.6, detail: 0.03 }),
      accent: pastelMat(s.accent, {
        roughness: 0.5,
        rim: 0.12,
        detail: 0,
        emissive: hexToLinear(s.accent),
        emissiveStrength: 0.05,
      }),
      prop: pastelMat(s.prop, { roughness: 0.42, rim: 0.16, detail: 0 }),
    },
    head: {
      skin: skinMat,
      hair: pastelMat(s.hair, { roughness: 0.52, rim: 0.12, detail: 0.04 }),
      dark: { base: [0.035, 0.04, 0.062], metallic: 0, roughness: 0.45, rim: 0, detail: 0 },
      white: pastelMat('#fbfbfd', { roughness: 0.5, rim: 0.05, detail: 0 }),
      cheek: pastelMat('#ff9eab', { roughness: 0.9, rim: 0, detail: 0 }),
      extra: pastelMat(s.extra, { roughness: 0.58, rim: 0.12, detail: 0.03 }),
    },
  };
});

export interface StudioRug {
  center: [number, number];
  radius: number;
  a: string;
  b: string;
  c: string;
}

export interface StudioLights {
  keyDir: Vec3;
  keyColor: Vec3;
  l0Pos: Vec3;
  l0Color: Vec3;
  l1Pos: Vec3;
  l1Color: Vec3;
  l2Pos: Vec3;
  l2Color: Vec3;
  sky: Vec3;
  ground: Vec3;
  fogColor: Vec3;
  fogNear: number;
  fogFar: number;
}

export const RIM_TINT: Vec3 = [0.75, 0.85, 1.0];
export const ZERO3: Vec3 = [0, 0, 0];
