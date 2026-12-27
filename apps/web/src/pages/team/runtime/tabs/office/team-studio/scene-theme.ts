/**
 * team-studio · 场景主题适配
 *
 * 3D 场景的环境配色（天空 / 地板 / 舞台 / 地毯 / 灯光 / 雾 / 阴影 / 粒子 / 家具材质）
 * 从应用主题派生：读取 `<html data-theme data-mode>` 与 `theme-tokens.css` 的 CSS 变量，
 * 浅色模式保持明亮「日光协作空间」并按主题强调色着色，深色模式切换为「夜间工作室」。
 * 角色造型池与服装不变（服装已按部门主题 token 着色），只让场景跟随主题。
 */

import type { MaterialSpec, StudioDepartmentId, Vec3 } from './types.js';
import {
  PALETTE,
  RIM_TINT,
  hexToLinear,
  pastelMat,
  type StudioLights,
  type StudioRug,
} from './materials.js';
import { V3 } from './math.js';
import { DEPT_RUG_RADIUS, STUDIO_DEPARTMENTS, resolveStudioAccentHex } from './studio-data.js';

export interface StudioSceneTokens {
  bgBase: string;
  bgRaised: string;
  bgOverlay: string;
  bgSurface: string;
  bgElevated: string;
  fgStrong: string;
  fgDefault: string;
  fgMuted: string;
  accent: string;
  contrast: string;
  complement: string;
  aux: string;
  success: string;
  warning: string;
  danger: string;
  chart: [string, string, string, string, string, string, string, string];
}

export interface StudioSceneSkyTheme {
  top: Vec3;
  mid: Vec3;
  bottom: Vec3;
  sun: Vec3;
  cloud: Vec3;
  horizon: Vec3;
  sunStrength: number;
  cloudAlpha: number;
  bottomMix: number;
  gain: number;
}

export interface StudioSceneFloorTheme {
  a: Vec3;
  b: Vec3;
  c: Vec3;
}

export interface StudioSceneStageTheme {
  base: Vec3;
  chipA: Vec3;
  chipB: Vec3;
  chipC: Vec3;
  chipD: Vec3;
  chipAlt: Vec3;
  coreGlow: Vec3;
  ringA: Vec3;
  ringB: Vec3;
  ringC: Vec3;
}

export interface StudioSceneParticleTheme {
  a: Vec3;
  b: Vec3;
  c: Vec3;
  d: Vec3;
  opacity: number;
}

export interface StudioSceneTheme {
  /** 主题签名：`${data-theme}:${light|dark}`，用于判断主题是否真正变化。 */
  key: string;
  theme: string;
  mode: 'light' | 'dark';
  tokens: StudioSceneTokens;
  /** 画布容器兜底背景色（CSS hex）。 */
  canvasBackground: string;
  clearColor: Vec3;
  sky: StudioSceneSkyTheme;
  floor: StudioSceneFloorTheme;
  stage: StudioSceneStageTheme;
  particles: StudioSceneParticleTheme;
  lights: StudioLights;
  shadow: { color: Vec3; opacity: number };
  materials: Record<string, MaterialSpec>;
  ringMats: Record<StudioDepartmentId, MaterialSpec>;
  laptopShellMats: Record<StudioDepartmentId, MaterialSpec>;
  rugs: StudioRug[];
  orbitMats: MaterialSpec[];
  pearlMat: MaterialSpec;
  rimTint: Vec3;
  workingGlow: Vec3;
  coreDiscGlow: Vec3;
  /** 解析后的部门主色（主题 token → #rrggbb）。 */
  departmentAccents: Record<StudioDepartmentId, string>;
}

type Rgb = [number, number, number];

const LIGHT_FALLBACK: StudioSceneTokens = {
  bgBase: '#f4f6ff',
  bgRaised: '#ffffff',
  bgOverlay: '#eef0fc',
  bgSurface: '#e6ebfa',
  bgElevated: '#dde5f7',
  fgStrong: '#1d2c42',
  fgDefault: '#3d4f69',
  fgMuted: '#6b7f99',
  accent: '#2f9fe8',
  contrast: '#e9a53d',
  complement: '#ff8b7b',
  aux: '#63bdf5',
  success: '#2fbf8f',
  warning: '#e9a53d',
  danger: '#e85a6a',
  chart: ['#2f9fe8', '#a595ff', '#63bdf5', '#ff8b7b', '#f5b95c', '#2fbf8f', '#4fc3b0', '#ffc4b8'],
};

const DARK_FALLBACK: StudioSceneTokens = {
  bgBase: '#080b12',
  bgRaised: '#0d1119',
  bgOverlay: '#121721',
  bgSurface: '#171d29',
  bgElevated: '#1d2535',
  fgStrong: '#f1f4f8',
  fgDefault: '#c8ccea',
  fgMuted: '#7b8a9e',
  accent: '#5cd4c0',
  contrast: '#f0b429',
  complement: '#f06b7e',
  aux: '#8b9cf5',
  success: '#3dd49a',
  warning: '#f0b429',
  danger: '#f06b7e',
  chart: ['#5cd4c0', '#f0b429', '#8b9cf5', '#f06b7e', '#c4b5fd', '#86efac', '#67e8f9', '#fda4af'],
};

const DEPT_PALETTE_KEY: Record<StudioDepartmentId, string> = {
  pm1: 'lilac',
  pm2: 'sky',
  executor: 'mint',
  reviewer: 'butter',
};

const DARK_NEUTRAL_KEYS = new Set(['cream', 'white', 'cloud', 'potCream', 'gray', 'pot']);
const DARK_WOOD_KEYS = new Set(['wood', 'woodDark']);
const DARK_LEAF_KEYS = new Set(['leaf', 'leafLight', 'leafDark']);
const DARK_DEEP_KEYS = new Set(['charcoal', 'slate']);

/* ── color helpers ───────────────────────────────────────────────────── */

function parseHex(hex: string): Rgb {
  const normalized = hex.trim().replace('#', '');
  const value =
    normalized.length === 3
      ? normalized
          .split('')
          .map((ch) => `${ch}${ch}`)
          .join('')
      : normalized.padEnd(6, '0').slice(0, 6);
  const n = parseInt(value, 16);
  if (!Number.isFinite(n)) return [0, 0, 0];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(rgb: Rgb): string {
  const to = (v: number): string =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0');
  return `#${to(rgb[0])}${to(rgb[1])}${to(rgb[2])}`;
}

/** 两个 sRGB 十六进制颜色按比例混合（t=0 取 a，t=1 取 b）。 */
export function mixHex(a: string, b: string, t: number): string {
  const k = Math.max(0, Math.min(1, t));
  const ca = parseHex(a);
  const cb = parseHex(b);
  return rgbToHex([
    ca[0] + (cb[0] - ca[0]) * k,
    ca[1] + (cb[1] - ca[1]) * k,
    ca[2] + (cb[2] - ca[2]) * k,
  ]);
}

/** sRGB 相对亮度（0–1），用于在没有 data-mode 时判定明暗。 */
export function hexLuminance(hex: string): number {
  const [r, g, b] = parseHex(hex).map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function lin(hex: string): Vec3 {
  return hexToLinear(hex);
}

function mixLin(base: Vec3, hex: string, t: number): Vec3 {
  const target = lin(hex);
  const k = Math.max(0, Math.min(1, t));
  return [
    base[0] + (target[0] - base[0]) * k,
    base[1] + (target[1] - base[1]) * k,
    base[2] + (target[2] - base[2]) * k,
  ];
}

function scaleLin(v: Vec3, k: number): Vec3 {
  return [v[0] * k, v[1] * k, v[2] * k];
}

/* ── theme token resolution ──────────────────────────────────────────── */

function readThemeAttributes(): { theme: string; mode: 'light' | 'dark' | null } {
  if (typeof document === 'undefined' || !document.documentElement) {
    return { theme: 'default', mode: null };
  }
  const root = document.documentElement;
  const theme = root.getAttribute('data-theme')?.trim() || 'default';
  const rawMode = root.getAttribute('data-mode')?.trim();
  const mode = rawMode === 'light' || rawMode === 'dark' ? rawMode : null;
  return { theme, mode };
}

function readToken(token: string, fallback: string): string {
  return resolveStudioAccentHex(`var(${token})`, fallback);
}

function resolveTokens(fallback: StudioSceneTokens): StudioSceneTokens {
  return {
    bgBase: readToken('--bg-base', fallback.bgBase),
    bgRaised: readToken('--bg-raised', fallback.bgRaised),
    bgOverlay: readToken('--bg-overlay', fallback.bgOverlay),
    bgSurface: readToken('--bg-surface', fallback.bgSurface),
    bgElevated: readToken('--bg-elevated', fallback.bgElevated),
    fgStrong: readToken('--fg-strong', fallback.fgStrong),
    fgDefault: readToken('--fg-default', fallback.fgDefault),
    fgMuted: readToken('--fg-muted', fallback.fgMuted),
    accent: readToken('--accent', fallback.accent),
    contrast: readToken('--contrast', fallback.contrast),
    complement: readToken('--complement', fallback.complement),
    aux: readToken('--aux', fallback.aux),
    success: readToken('--success', fallback.success),
    warning: readToken('--warning', fallback.warning),
    danger: readToken('--danger', fallback.danger),
    chart: fallback.chart.map((hex, index) =>
      readToken(`--chart-${index + 1}`, hex),
    ) as StudioSceneTokens['chart'],
  };
}

/* ── material derivation ─────────────────────────────────────────────── */

function staticMaterial(key: string, hex: string): MaterialSpec {
  const roughness =
    key === 'cloud'
      ? 0.95
      : key === 'wood' || key === 'woodDark'
        ? 0.62
        : key === 'gold'
          ? 0.4
          : 0.7;
  return pastelMat(hex, { roughness, detail: key === 'cloud' ? 0 : 0.06 });
}

function deriveStaticColor(
  key: string,
  baseHex: string,
  dark: boolean,
  tokens: StudioSceneTokens,
  departmentAccents: Record<StudioDepartmentId, string>,
): string {
  if (key === 'gold') {
    return mixHex(tokens.contrast, '#ffffff', dark ? 0.12 : 0.08);
  }
  for (const dept of STUDIO_DEPARTMENTS) {
    if (DEPT_PALETTE_KEY[dept.id] === key) {
      const accent = departmentAccents[dept.id];
      return dark ? mixHex(accent, tokens.bgElevated, 0.34) : mixHex(accent, '#ffffff', 0.3);
    }
  }
  if (!dark) {
    // 浅色主题保持原有日光粉彩，仅把中性色轻微拉向主题底色。
    return DARK_NEUTRAL_KEYS.has(key) || DARK_WOOD_KEYS.has(key)
      ? mixHex(baseHex, tokens.bgBase, 0.06)
      : mixHex(baseHex, tokens.bgBase, 0.03);
  }
  if (DARK_WOOD_KEYS.has(key)) return mixHex(baseHex, tokens.bgElevated, 0.75);
  if (DARK_NEUTRAL_KEYS.has(key)) return mixHex(baseHex, tokens.bgElevated, 0.76);
  if (DARK_LEAF_KEYS.has(key)) return mixHex(baseHex, tokens.bgSurface, 0.5);
  if (DARK_DEEP_KEYS.has(key)) return mixHex(baseHex, tokens.bgElevated, 0.45);
  return mixHex(baseHex, tokens.bgElevated, 0.58);
}

function buildStaticMaterials(
  dark: boolean,
  tokens: StudioSceneTokens,
  departmentAccents: Record<StudioDepartmentId, string>,
): Record<string, MaterialSpec> {
  const materials: Record<string, MaterialSpec> = {};
  for (const key of Object.keys(PALETTE)) {
    const hex = deriveStaticColor(key, PALETTE[key]!, dark, tokens, departmentAccents);
    materials[key] = staticMaterial(key, hex);
  }
  materials.lampGlow = {
    base: dark ? [0.04, 0.035, 0.025] : [0.12, 0.1, 0.07],
    metallic: 0,
    roughness: 0.4,
    rim: 0,
    detail: 0,
    emissive: lin(mixHex('#ffb352', tokens.contrast, 0.35)),
    emissiveStrength: dark ? 1.35 : 1.55,
  };
  materials.screenGlow = {
    base: dark ? [0.02, 0.03, 0.05] : [0.1, 0.14, 0.2],
    metallic: 0,
    roughness: 0.3,
    rim: 0,
    detail: 0,
    emissive: lin(mixHex('#6ac7ff', tokens.accent, 0.55)),
    emissiveStrength: dark ? 1.15 : 1.25,
  };
  return materials;
}

/* ── theme factory ───────────────────────────────────────────────────── */

function buildSceneTheme(
  themeName: string,
  dark: boolean,
  tokens: StudioSceneTokens,
): StudioSceneTheme {
  const departmentAccents = Object.fromEntries(
    STUDIO_DEPARTMENTS.map((dept) => [dept.id, resolveStudioAccentHex(dept.color, dept.accent)]),
  ) as Record<StudioDepartmentId, string>;

  const skyBottomHex = dark
    ? mixHex(mixHex(tokens.bgElevated, tokens.accent, 0.24), tokens.contrast, 0.1)
    : mixHex(mixHex('#ede1d0', tokens.bgBase, 0.3), tokens.contrast, 0.06);

  const sky: StudioSceneSkyTheme = dark
    ? {
        top: lin(mixHex(tokens.bgBase, tokens.accent, 0.1)),
        mid: lin(mixHex(tokens.bgOverlay, tokens.accent, 0.16)),
        bottom: lin(skyBottomHex),
        sun: lin(mixHex(tokens.contrast, tokens.bgRaised, 0.25)),
        cloud: lin(mixHex(tokens.bgSurface, tokens.fgMuted, 0.35)),
        horizon: lin(mixHex(mixHex(tokens.bgSurface, tokens.contrast, 0.35), tokens.accent, 0.15)),
        sunStrength: 0.55,
        cloudAlpha: 0.32,
        bottomMix: 0.36,
        gain: 1.0,
      }
    : {
        top: lin(mixHex('#8dbbe4', tokens.accent, 0.25)),
        mid: lin(mixHex('#b5d7ee', tokens.accent, 0.16)),
        bottom: lin(skyBottomHex),
        sun: lin(mixHex('#ffd9a8', tokens.contrast, 0.4)),
        cloud: lin(mixHex('#f4f4f4', tokens.bgRaised, 0.5)),
        horizon: lin(mixHex('#ffd7a8', tokens.contrast, 0.35)),
        sunStrength: 1,
        cloudAlpha: 0.62,
        bottomMix: 0.55,
        gain: 0.92,
      };

  const floor: StudioSceneFloorTheme = dark
    ? {
        a: lin(mixHex('#c79a62', tokens.bgElevated, 0.8)),
        b: lin(mixHex('#e0b57c', tokens.bgElevated, 0.78)),
        c: lin(mixHex('#b3844f', tokens.bgSurface, 0.8)),
      }
    : {
        a: lin(mixHex('#e5c499', tokens.bgBase, 0.12)),
        b: lin(mixHex('#f3d7ad', tokens.bgBase, 0.1)),
        c: lin(mixHex('#d9b589', tokens.bgBase, 0.14)),
      };

  const stageBaseHex = dark
    ? mixHex(tokens.bgSurface, tokens.fgMuted, 0.18)
    : mixHex('#f1e6d3', tokens.bgRaised, 0.25);
  const chipMix = dark ? 0.42 : 0.45;
  const stage: StudioSceneStageTheme = {
    base: lin(stageBaseHex),
    chipA: lin(mixHex(stageBaseHex, tokens.success, chipMix)),
    chipB: lin(mixHex(stageBaseHex, tokens.complement, chipMix)),
    chipC: lin(mixHex(stageBaseHex, tokens.accent, chipMix)),
    chipD: lin(mixHex(stageBaseHex, tokens.contrast, chipMix)),
    chipAlt: lin(mixHex(stageBaseHex, tokens.fgMuted, dark ? 0.25 : 0.35)),
    coreGlow: lin(
      dark
        ? mixHex(mixHex('#ffffff', tokens.accent, 0.45), tokens.bgSurface, 0.4)
        : mixHex('#ffffff', tokens.accent, 0.08),
    ),
    ringA: lin(mixHex(tokens.accent, '#ffffff', dark ? 0.12 : 0.08)),
    ringB: lin(mixHex(tokens.complement, '#ffffff', dark ? 0.1 : 0.08)),
    ringC: lin(mixHex(tokens.contrast, '#ffffff', dark ? 0.1 : 0.08)),
  };

  const rugs: StudioRug[] = STUDIO_DEPARTMENTS.map((dept) => {
    const accent = departmentAccents[dept.id];
    return {
      center: dept.center,
      radius: DEPT_RUG_RADIUS,
      a: dark ? mixHex(accent, tokens.bgElevated, 0.42) : mixHex(accent, '#ffffff', 0.45),
      b: dark ? mixHex(tokens.bgOverlay, accent, 0.12) : mixHex(accent, tokens.bgRaised, 0.9),
      c: dark
        ? mixHex(tokens.contrast, tokens.bgElevated, 0.15)
        : mixHex(tokens.contrast, '#ffffff', 0.3),
    };
  });

  const lights: StudioLights = dark
    ? {
        keyDir: V3.normalize([-0.38, 0.82, 0.46]),
        keyColor: mixLin([0.9, 0.94, 1.02], tokens.accent, 0.14),
        l0Pos: [0, 4.2, 0.4],
        l0Color: mixLin([0.52, 0.46, 0.38], tokens.contrast, 0.35),
        l1Pos: [-5.5, 5.5, 5.0],
        l1Color: mixLin([0.3, 0.36, 0.46], tokens.accent, 0.5),
        l2Pos: [5.5, 4.5, -3.5],
        l2Color: mixLin([0.34, 0.3, 0.26], tokens.complement, 0.35),
        sky: scaleLin(lin(mixHex(tokens.bgSurface, tokens.accent, 0.35)), 1.6),
        ground: lin(mixHex(tokens.bgBase, tokens.fgMuted, 0.22)),
        fogColor: lin(mixHex(tokens.bgBase, tokens.accent, 0.1)),
        fogNear: 42,
        fogFar: 95,
      }
    : {
        keyDir: V3.normalize([-0.38, 0.82, 0.46]),
        keyColor: mixLin([1.55, 1.45, 1.28], tokens.contrast, 0.08),
        l0Pos: [0, 4.2, 0.4],
        l0Color: mixLin([0.9, 0.82, 0.68], tokens.contrast, 0.12),
        l1Pos: [-5.5, 5.5, 5.0],
        l1Color: mixLin([0.55, 0.65, 0.8], tokens.accent, 0.35),
        l2Pos: [5.5, 4.5, -3.5],
        l2Color: mixLin([0.65, 0.58, 0.48], tokens.complement, 0.25),
        sky: mixLin([0.46, 0.6, 0.82], tokens.accent, 0.25),
        ground: mixLin([0.32, 0.28, 0.24], tokens.bgBase, 0.15),
        fogColor: mixLin([0.62, 0.72, 0.82], tokens.accent, 0.15),
        fogNear: 42,
        fogFar: 95,
      };

  const particles: StudioSceneParticleTheme = dark
    ? {
        a: lin(mixHex(tokens.fgStrong, tokens.accent, 0.35)),
        b: lin(tokens.accent),
        c: lin(tokens.contrast),
        d: lin(tokens.complement),
        opacity: 0.46,
      }
    : {
        a: lin(mixHex('#fff7e6', tokens.accent, 0.18)),
        b: lin(mixHex('#9edbff', tokens.accent, 0.35)),
        c: lin(mixHex('#ffd68c', tokens.contrast, 0.35)),
        d: lin(mixHex('#ffb8b8', tokens.complement, 0.35)),
        opacity: 0.62,
      };

  const materials = buildStaticMaterials(dark, tokens, departmentAccents);

  const ringMats = Object.fromEntries(
    STUDIO_DEPARTMENTS.map((dept) => {
      const accent = departmentAccents[dept.id];
      const tone = dark ? mixHex(accent, '#ffffff', 0.1) : accent;
      return [
        dept.id,
        pastelMat(tone, {
          roughness: 0.3,
          rim: 0.24,
          detail: 0,
          emissive: hexToLinear(tone),
          emissiveStrength: dark ? 0.34 : 0.18,
        }),
      ];
    }),
  ) as Record<StudioDepartmentId, MaterialSpec>;

  const laptopShellMats = Object.fromEntries(
    STUDIO_DEPARTMENTS.map((dept) => {
      const accent = departmentAccents[dept.id];
      return [
        dept.id,
        pastelMat(dark ? mixHex(accent, tokens.bgElevated, 0.2) : accent, {
          roughness: 0.42,
          rim: 0.18,
          detail: 0.03,
        }),
      ];
    }),
  ) as Record<StudioDepartmentId, MaterialSpec>;

  const orbitMats = [tokens.accent, tokens.contrast, tokens.complement].map((hex) =>
    pastelMat(dark ? mixHex(hex, '#ffffff', 0.08) : hex, {
      roughness: 0.3,
      rim: 0.25,
      detail: 0,
      emissive: hexToLinear(hex),
      emissiveStrength: dark ? 0.3 : 0.12,
    }),
  );

  const pearlMat = pastelMat(dark ? mixHex('#fbf7f0', tokens.accent, 0.25) : '#fbf7f0', {
    roughness: 0.22,
    rim: 0.35,
    detail: 0,
    emissive: dark ? hexToLinear(tokens.accent) : [0.4, 0.42, 0.45],
    emissiveStrength: dark ? 0.22 : 0.08,
  });

  return {
    key: `${themeName}:${dark ? 'dark' : 'light'}`,
    theme: themeName,
    mode: dark ? 'dark' : 'light',
    tokens,
    canvasBackground: skyBottomHex,
    clearColor: lin(skyBottomHex),
    sky,
    floor,
    stage,
    particles,
    lights,
    shadow: dark
      ? { color: lin(mixHex('#020308', tokens.bgBase, 0.4)), opacity: 0.42 }
      : { color: [0.08, 0.12, 0.22], opacity: 0.34 },
    materials,
    ringMats,
    laptopShellMats,
    rugs,
    orbitMats,
    pearlMat,
    rimTint: mixLin(RIM_TINT, tokens.accent, dark ? 0.35 : 0.2),
    workingGlow: lin(mixHex(tokens.accent, '#ffffff', dark ? 0.12 : 0.2)),
    coreDiscGlow: lin(mixHex(tokens.accent, '#ffffff', 0.65)),
    departmentAccents,
  };
}

/** 默认（浅色日光工作室）主题：无 DOM / SSR / 单测环境下的兜底。 */
export const DEFAULT_STUDIO_SCENE_THEME: StudioSceneTheme = buildSceneTheme(
  'default',
  false,
  LIGHT_FALLBACK,
);

/**
 * 解析当前应用主题对应的 3D 场景配色。
 * 读取 `<html data-theme data-mode>` 与 `theme-tokens.css` 的 CSS 变量；
 * 拿不到 token（SSR / jsdom）时回落到与明暗模式匹配的内置兜底调色板。
 */
export function resolveStudioSceneTheme(): StudioSceneTheme {
  const { theme, mode: attrMode } = readThemeAttributes();
  const fallback = attrMode === 'dark' ? DARK_FALLBACK : LIGHT_FALLBACK;
  const tokens = resolveTokens(fallback);
  const dark = attrMode === 'dark' || (attrMode == null && hexLuminance(tokens.bgBase) < 0.42);
  return buildSceneTheme(
    theme,
    dark,
    dark && attrMode == null ? resolveTokens(DARK_FALLBACK) : tokens,
  );
}

/**
 * 监听应用主题切换（`<html>` 上的 data-theme / data-mode 变化）。
 * 只有主题签名（风格 + 明暗）真正变化时才回调，返回取消订阅函数。
 */
export function subscribeStudioSceneTheme(listener: (theme: StudioSceneTheme) => void): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
    return () => undefined;
  }
  const root = document.documentElement;
  if (!root) return () => undefined;
  let lastKey = resolveStudioSceneTheme().key;
  const observer = new MutationObserver(() => {
    const next = resolveStudioSceneTheme();
    if (next.key === lastKey) return;
    lastKey = next.key;
    listener(next);
  });
  observer.observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-mode'] });
  return () => observer.disconnect();
}
