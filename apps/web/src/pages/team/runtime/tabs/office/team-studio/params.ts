/**
 * team-studio · 渲染参数、画质档位与 FBO Pass 元数据
 *
 * UI、URL 查询串与控制器 API 共用同一份参数定义；`normalizeStudioParam`
 * 是纯函数，便于单测。
 */

import type {
  StudioParams,
  StudioPassInfo,
  StudioQualityKey,
  StudioQualityPreset,
} from './types.js';
import { clamp } from './math.js';

export const STUDIO_QUALITY: Record<StudioQualityKey, StudioQualityPreset> = {
  high: {
    key: 'high',
    label: '高',
    dpr: 2,
    bloomLevels: 2,
    particles: 180,
    desc: 'DPR 上限 2.0，双尺度 Bloom（1/2 + 1/4），180 粒子；适合独显 / 高性能核显与 2K 屏幕。',
  },
  balanced: {
    key: 'balanced',
    label: '均衡',
    dpr: 1.5,
    bloomLevels: 2,
    particles: 140,
    desc: 'DPR 上限 1.5，双尺度 Bloom，140 粒子；默认档位，在清晰度与 60fps 预算之间取平衡。',
  },
  performance: {
    key: 'performance',
    label: '性能',
    dpr: 1,
    bloomLevels: 1,
    particles: 90,
    desc: 'DPR 固定 1.0，Bloom 只保留 1/2 分辨率单级，90 粒子；适合核显、高分屏缩放或远程桌面。',
  },
};

export const STUDIO_QUALITY_ORDER: StudioQualityKey[] = ['high', 'balanced', 'performance'];

export const STUDIO_PARAM_RANGES: Partial<Record<keyof StudioParams, [number, number]>> = {
  exposure: [0.5, 1.8],
  bloomIntensity: [0, 2],
  bloomThreshold: [0.3, 1.2],
  bloomRadius: [0.4, 2.2],
  fxaaBlend: [0, 1],
  chromaticStrength: [0, 1.5],
  vignetteStrength: [0, 1],
  grainStrength: [0, 1],
};

export interface StudioToggleDef {
  key: 'bloom' | 'toneMap' | 'fxaa' | 'chromatic' | 'vignette' | 'grain';
  label: string;
}

export const STUDIO_TOGGLES: StudioToggleDef[] = [
  { key: 'bloom', label: 'Bloom 辉光' },
  { key: 'toneMap', label: 'ACES 色调映射' },
  { key: 'fxaa', label: 'FXAA 抗锯齿' },
  { key: 'chromatic', label: '色散 CA' },
  { key: 'vignette', label: '暗角 Vignette' },
  { key: 'grain', label: '胶片颗粒 Grain' },
];

export interface StudioSliderDef {
  key: keyof StudioParams;
  label: string;
  min: number;
  max: number;
  step: number;
  dep?: StudioToggleDef['key'];
  group?: string;
}

export const STUDIO_SLIDERS: StudioSliderDef[] = [
  {
    key: 'bloomIntensity',
    label: '辉光强度',
    min: 0,
    max: 2,
    step: 0.01,
    dep: 'bloom',
    group: 'Bloom · 两级高斯',
  },
  { key: 'bloomThreshold', label: '亮部阈值', min: 0.3, max: 1.2, step: 0.01, dep: 'bloom' },
  { key: 'bloomRadius', label: '模糊半径', min: 0.4, max: 2.2, step: 0.01, dep: 'bloom' },
  {
    key: 'exposure',
    label: '曝光 Exposure',
    min: 0.5,
    max: 1.8,
    step: 0.01,
    group: '画面 · 镜头与色彩',
  },
  { key: 'fxaaBlend', label: 'FXAA 混合权重', min: 0, max: 1, step: 0.01, dep: 'fxaa' },
  { key: 'chromaticStrength', label: '色散强度', min: 0, max: 1.5, step: 0.01, dep: 'chromatic' },
  { key: 'vignetteStrength', label: '暗角强度', min: 0, max: 1, step: 0.01, dep: 'vignette' },
  { key: 'grainStrength', label: '颗粒强度', min: 0, max: 1, step: 0.01, dep: 'grain' },
];

export interface StudioPassDef {
  id: string;
  idx: string;
  name: string;
  group: string;
  desc: string;
  meta: (res: { full: string; half: string; quarter: string }, fmt: string) => string;
}

export const STUDIO_PASS_DEFS: StudioPassDef[] = [
  {
    id: 'scene',
    idx: '00',
    name: 'Scene · 主场景',
    group: 'scene',
    desc: '粉彩 PBR 近似光照 + 橡木地板 / 水磨石舞台 / 人物 / 卡片 / 粒子，在线性空间写入 HDR 离屏纹理。',
    meta: (r, fmt) => `${fmt} · ${r.full} · + Depth16`,
  },
  {
    id: 'bright',
    idx: '01',
    name: 'Bright · 亮部提取 + 降采样',
    group: 'bloom',
    desc: '4-tap 降采样 + 软膝阈值（threshold 与 knee 共同决定过渡宽度），保留高光色相。',
    meta: (r, fmt) => `${fmt} · ${r.half}（1/2）`,
  },
  {
    id: 'blurH0',
    idx: '02',
    name: 'Blur H · 1/2 分辨率',
    group: 'bloom',
    desc: '5 次双线性采样等价 9-tap 高斯，水平方向；半径由“模糊半径”控制。',
    meta: (r, fmt) => `${fmt} · ${r.half}`,
  },
  {
    id: 'blurV0',
    idx: '03',
    name: 'Blur V · 1/2 分辨率',
    group: 'bloom',
    desc: '垂直方向；与水平 Pass 构成 1/2 级 ping-pong 闭环，输出给合成和下级降采样。',
    meta: (r, fmt) => `${fmt} · ${r.half}`,
  },
  {
    id: 'down1',
    idx: '04',
    name: 'Downsample · 1/4 分辨率',
    group: 'bloom',
    desc: '从 1/2 结果做 4-tap 降采样，为更宽的次级溢光建立低分辨率缓冲。',
    meta: (r, fmt) => `${fmt} · ${r.quarter}（1/4）`,
  },
  {
    id: 'blurH1',
    idx: '05',
    name: 'Blur H · 1/4 分辨率',
    group: 'bloom',
    desc: '在 1/4 分辨率上做半径 ×1.2 的高斯模糊，覆盖更大范围的柔光。',
    meta: (r, fmt) => `${fmt} · ${r.quarter}`,
  },
  {
    id: 'blurV1',
    idx: '06',
    name: 'Blur V · 1/4 分辨率',
    group: 'bloom',
    desc: '1/4 级垂直模糊完成；合成阶段以 4-tap 上采样与 1/2 级按 0.86 : 0.62 叠加。',
    meta: (r, fmt) => `${fmt} · ${r.quarter}`,
  },
  {
    id: 'composite',
    idx: '07',
    name: 'Composite · 色调映射与镜头',
    group: 'composite',
    desc: '叠加两级 Bloom → 色散 → 曝光 → ACES → 轻调色 → sRGB → 暗角 / 颗粒；对比原图时切到 RAW 直出。',
    meta: (r) => `RGBA8 · ${r.full}（1×）`,
  },
  {
    id: 'fxaa',
    idx: '08',
    name: 'FXAA · 后置抗锯齿',
    group: 'fxaa',
    desc: '在色调映射后的 LDR / sRGB 空间做亮度边缘检测与方向混合，约 9 次采样，平坦区域提前返回。',
    meta: (r) => `RGBA8 → 屏幕 · ${r.full}`,
  },
];

export function prefersReducedMotion(): boolean {
  return Boolean(
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
}

export function createDefaultStudioParams(): StudioParams {
  return {
    exposure: 1.0,
    bloom: true,
    bloomIntensity: 0.35,
    bloomThreshold: 0.9,
    bloomRadius: 0.85,
    toneMap: true,
    fxaa: true,
    fxaaBlend: 0.82,
    chromatic: true,
    chromaticStrength: 0.14,
    vignette: true,
    vignetteStrength: 0.18,
    grain: true,
    grainStrength: 0.07,
    quality: 'balanced',
    autoOrbit: !prefersReducedMotion(),
  };
}

/**
 * 校验并归一化单个参数；非法值返回 undefined（调用方忽略该键）。
 */
export function normalizeStudioParam(key: string, raw: unknown): unknown {
  const defaults = createDefaultStudioParams();
  if (!(key in defaults)) return undefined;
  if (key === 'quality') {
    return typeof raw === 'string' && raw in STUDIO_QUALITY ? raw : undefined;
  }
  const def = defaults[key as keyof StudioParams];
  if (typeof def === 'boolean') {
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'number') return raw !== 0;
    const s = String(raw).trim().toLowerCase();
    if (['1', 'true', 'on', 'yes'].includes(s)) return true;
    if (['0', 'false', 'off', 'no'].includes(s)) return false;
    return undefined;
  }
  let n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  const range = STUDIO_PARAM_RANGES[key as keyof StudioParams];
  if (range) n = clamp(n, range[0], range[1]);
  return n;
}

export function formatStudioParamValue(value: number): string {
  return value.toFixed(2);
}

export type StudioQueryTab = 'effects' | 'fbo' | 'perf';

/** 从 URL 查询串解析参数覆盖（用于全屏视图 / office tab 的调试开关）。 */
export function parseStudioQuery(search: string): {
  partial: Partial<StudioParams>;
  forceSdr: boolean;
  panelsHidden: boolean;
  initialTab: StudioQueryTab | null;
  techOpen: boolean;
  selected: string | null;
  /** 调试模式：?debug=1 或带合法 ?tab= 时展开完整渲染实验室，默认仅显示「显示设置」。 */
  debug: boolean;
} {
  const sp = new URLSearchParams(search);
  const partial: Partial<StudioParams> = {};
  const keys: Array<keyof StudioParams> = [
    'exposure',
    'bloom',
    'bloomIntensity',
    'bloomThreshold',
    'bloomRadius',
    'toneMap',
    'fxaa',
    'fxaaBlend',
    'chromatic',
    'chromaticStrength',
    'vignette',
    'vignetteStrength',
    'grain',
    'grainStrength',
    'quality',
    'autoOrbit',
  ];
  for (const key of keys) {
    if (!sp.has(key)) continue;
    const value = normalizeStudioParam(key, sp.get(key));
    if (value !== undefined) {
      (partial as Record<string, unknown>)[key] = value;
    }
  }
  const hdrRaw = (sp.get('hdr') ?? '').toLowerCase();
  const panelsRaw = (sp.get('panels') ?? '').toLowerCase();
  const tabRaw = sp.get('tab');
  const initialTab: StudioQueryTab | null =
    tabRaw === 'effects' || tabRaw === 'fbo' || tabRaw === 'perf' ? tabRaw : null;
  const techRaw = (sp.get('tech') ?? '').toLowerCase();
  const debugRaw = (sp.get('debug') ?? '').toLowerCase();
  const selectedRaw = sp.get('selected');
  return {
    partial,
    forceSdr: hdrRaw === '0' || hdrRaw === 'false' || hdrRaw === 'off',
    panelsHidden: panelsRaw === '0' || panelsRaw === 'false' || panelsRaw === 'off',
    initialTab,
    techOpen: techRaw === '1' || techRaw === 'true' || techRaw === 'on',
    selected: selectedRaw && selectedRaw.trim() ? selectedRaw.trim() : null,
    debug: debugRaw === '1' || debugRaw === 'true' || debugRaw === 'on' || initialTab != null,
  };
}

export function getStudioPassStates(
  params: StudioParams,
  comparing: boolean,
): Array<{ id: string; active: boolean; tag: string }> {
  const q = STUDIO_QUALITY[params.quality] ?? STUDIO_QUALITY.balanced;
  const raw = comparing;
  const bloomOn = params.bloom && !raw;
  const level2 = bloomOn && q.bloomLevels >= 2;
  const fxaaOn = params.fxaa && !raw;
  const bloomTag = raw ? '旁路' : '跳过';
  const bloomL1Tag = level2 ? '运行' : raw ? '旁路' : params.bloom ? '低档跳过' : '跳过';
  return [
    { id: 'scene', active: true, tag: '运行' },
    { id: 'bright', active: bloomOn, tag: bloomOn ? '运行' : bloomTag },
    { id: 'blurH0', active: bloomOn, tag: bloomOn ? '运行' : bloomTag },
    { id: 'blurV0', active: bloomOn, tag: bloomOn ? '运行' : bloomTag },
    { id: 'down1', active: level2, tag: bloomL1Tag },
    { id: 'blurH1', active: level2, tag: bloomL1Tag },
    { id: 'blurV1', active: level2, tag: bloomL1Tag },
    { id: 'composite', active: true, tag: raw ? 'RAW' : '运行' },
    { id: 'fxaa', active: fxaaOn, tag: fxaaOn ? '运行' : raw ? '旁路' : '跳过' },
  ];
}

export function buildStudioPassInfos(
  params: StudioParams,
  comparing: boolean,
  resolution: { full: string; half: string; quarter: string },
  formatLabel: string,
): StudioPassInfo[] {
  const states = new Map(getStudioPassStates(params, comparing).map((s) => [s.id, s]));
  return STUDIO_PASS_DEFS.map((def) => {
    const state = states.get(def.id);
    return {
      id: def.id,
      index: Number(def.idx),
      name: def.name,
      group: def.group,
      targetAndFormat: def.meta(resolution, formatLabel),
      description: def.desc,
      active: state?.active ?? false,
      tag: state?.tag ?? '跳过',
    };
  });
}
