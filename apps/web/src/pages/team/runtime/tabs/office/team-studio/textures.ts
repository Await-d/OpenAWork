/**
 * team-studio · Canvas 2D 场景贴图
 *
 * 4 张指标卡、讨论气泡、Zzz 气泡与白板全部由生产运行数据绘制（见 studio-data.ts
 * 的 buildStudioSceneTextures）。贴图为 2 的幂尺寸，便于 WebGL 1 生成 mipmap。
 */

import { TAU } from './math.js';
import { mixHex, type StudioSceneTheme } from './scene-theme.js';
import type { StudioMetricCardSpec, StudioSceneTextures, StudioWhiteboardSpec } from './types.js';

const FONT_SANS =
  '"Inter", "SF Pro Display", "Segoe UI", "PingFang SC", "Microsoft YaHei", "WenQuanYi Zen Hei", system-ui, sans-serif';
const FONT_MONO = 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace';

function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function ctx2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建 2D canvas 上下文');
  return ctx;
}

function hexToRgba(hex: string, alpha: number): string {
  const n = parseInt(hex.replace('#', ''), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r},${g},${b},${alpha})`;
}

/** 场景贴图调色板：浅色保持原有日光粉彩，深色改走应用主题 token（暗底亮字）。 */
export interface StudioTexturePalette {
  dark: boolean;
  bgElevated: string;
  bgSurface: string;
  shellShadow: string;
  shellHighlight: string;
  ink: string;
  inkStrong: string;
  inkSoft: string;
  inkFaint: string;
  grid: string;
  gridStrong: string;
  track: string;
  pillBg: string;
  dotFill: string;
  bubbleBgA: string;
  bubbleBgB: string;
  bubbleStroke: string;
  bubbleTitle: string;
  bubbleSub: string;
  bubbleDots: [string, string, string];
  zzzBgA: string;
  zzzBgB: string;
  zzzStroke: string;
  zzzA: string;
  zzzB: string;
  zzzC: string;
  zzzTitle: string;
  boardBg: string;
  boardBorder: string;
  boardInk: string;
  badgeBg: string;
  badgeText: string;
  checkOn: string;
  checkOff: string;
  checkBoxFill: string;
  checkText: string;
  chartBg: string;
  chartLabel: string;
  chartBar: string;
  chartBarHot: string;
  chartAxis: string;
  noteShadow: string;
  coreBgA: string;
  coreBgB: string;
  coreAccent: string;
  coreEyebrow: string;
  coreInk: string;
  coreDivider: string;
  coreStatOnline: string;
  coreDotOnline: string;
  coreStatWorking: string;
  coreStatDiscussing: string;
  coreStatResting: string;
  coreHighlightBg: string;
  coreHighlightBorder: string;
  coreLabel: string;
  coreSection: string;
  coreCount: string;
  coreTrack: string;
  coreLegend: string;
  badgeSuccess: string;
  badgeWarning: string;
  badgeDanger: string;
  badgeAccent: string;
}

const LIGHT_TEXTURE_PALETTE: StudioTexturePalette = {
  dark: false,
  bgElevated: '#dde5f7',
  bgSurface: '#e6ebfa',
  shellShadow: 'rgba(42, 72, 112, 0.24)',
  shellHighlight: 'rgba(255,255,255,0.62)',
  ink: '#2b3b52',
  inkStrong: '#1f2d42',
  inkSoft: '#687d95',
  inkFaint: 'rgba(84,108,136,0.7)',
  grid: 'rgba(60,90,130,0.12)',
  gridStrong: 'rgba(60,90,130,0.18)',
  track: 'rgba(60,90,130,0.14)',
  pillBg: 'rgba(255,255,255,0.72)',
  dotFill: '#ffffff',
  bubbleBgA: '#f7fbff',
  bubbleBgB: '#e6f3ff',
  bubbleStroke: 'rgba(79, 169, 232, 0.55)',
  bubbleTitle: '#22334b',
  bubbleSub: '#5a7290',
  bubbleDots: ['#63bdf5', '#ff8b7b', '#f5b95c'],
  zzzBgA: '#f8fcff',
  zzzBgB: '#e3f2ff',
  zzzStroke: 'rgba(124, 160, 214, 0.55)',
  zzzA: '#4f74b8',
  zzzB: '#6f93cf',
  zzzC: '#93b2e0',
  zzzTitle: '#6b84a6',
  boardBg: '#fcfbf6',
  boardBorder: '#e7dcc8',
  boardInk: '#2b3b52',
  badgeBg: '#ff8b7b',
  badgeText: '#ffffff',
  checkOn: '#3fbfa8',
  checkOff: '#a9b8c8',
  checkBoxFill: '#ffffff',
  checkText: '#41546c',
  chartBg: 'rgba(79, 169, 232, 0.10)',
  chartLabel: '#556b84',
  chartBar: '#63bdf5',
  chartBarHot: '#ff8b7b',
  chartAxis: 'rgba(60,90,130,0.22)',
  noteShadow: 'rgba(50, 80, 120, 0.16)',
  coreBgA: '#ffffff',
  coreBgB: '#eef6ff',
  coreAccent: '#63bdf5',
  coreEyebrow: '#e07c69',
  coreInk: '#1b2b41',
  coreDivider: 'rgba(60, 90, 130, 0.16)',
  coreStatOnline: '#1b2b41',
  coreDotOnline: '#7e91a8',
  coreStatWorking: '#2f9fe8',
  coreStatDiscussing: '#ff9a5c',
  coreStatResting: '#35c28f',
  coreHighlightBg: 'rgba(47, 159, 232, 0.10)',
  coreHighlightBorder: 'rgba(47, 159, 232, 0.30)',
  coreLabel: '#4d617a',
  coreSection: '#33455f',
  coreCount: '#6a7f96',
  coreTrack: 'rgba(60, 90, 130, 0.1)',
  coreLegend: '#2b3b52',
  badgeSuccess: '#2fbf8f',
  badgeWarning: '#f29a4a',
  badgeDanger: '#e85a6a',
  badgeAccent: '#63bdf5',
};

function createTexturePalette(theme?: StudioSceneTheme): StudioTexturePalette {
  if (!theme || theme.mode === 'light') return LIGHT_TEXTURE_PALETTE;
  const t = theme.tokens;
  const elevated = t.bgElevated;
  const surface = t.bgSurface;
  return {
    dark: true,
    bgElevated: elevated,
    bgSurface: surface,
    shellShadow: 'rgba(0, 0, 0, 0.55)',
    shellHighlight: 'rgba(255, 255, 255, 0.10)',
    ink: t.fgDefault,
    inkStrong: t.fgStrong,
    inkSoft: t.fgMuted,
    inkFaint: hexToRgba(t.fgMuted, 0.62),
    grid: hexToRgba(t.fgMuted, 0.22),
    gridStrong: hexToRgba(t.fgMuted, 0.3),
    track: hexToRgba(t.fgMuted, 0.2),
    pillBg: hexToRgba(t.fgStrong, 0.1),
    dotFill: elevated,
    bubbleBgA: mixHex(elevated, t.accent, 0.2),
    bubbleBgB: mixHex(surface, t.accent, 0.12),
    bubbleStroke: hexToRgba(t.accent, 0.55),
    bubbleTitle: t.fgStrong,
    bubbleSub: t.fgMuted,
    bubbleDots: [t.accent, t.contrast, t.complement],
    zzzBgA: mixHex(elevated, t.fgMuted, 0.1),
    zzzBgB: mixHex(surface, t.fgMuted, 0.16),
    zzzStroke: hexToRgba(t.fgMuted, 0.5),
    zzzA: mixHex(t.fgStrong, t.accent, 0.35),
    zzzB: mixHex(t.fgDefault, t.accent, 0.3),
    zzzC: mixHex(t.fgMuted, t.accent, 0.2),
    zzzTitle: t.fgMuted,
    boardBg: mixHex(elevated, t.fgStrong, 0.04),
    boardBorder: mixHex(surface, t.fgMuted, 0.35),
    boardInk: t.fgStrong,
    badgeBg: t.complement,
    badgeText: t.bgBase,
    checkOn: t.success,
    checkOff: mixHex(t.fgMuted, surface, 0.4),
    checkBoxFill: surface,
    checkText: t.fgDefault,
    chartBg: hexToRgba(t.accent, 0.12),
    chartLabel: t.fgMuted,
    chartBar: t.accent,
    chartBarHot: t.contrast,
    chartAxis: hexToRgba(t.fgMuted, 0.3),
    noteShadow: 'rgba(0, 0, 0, 0.35)',
    coreBgA: mixHex(elevated, t.accent, 0.12),
    coreBgB: mixHex(surface, t.accent, 0.08),
    coreAccent: t.accent,
    coreEyebrow: t.contrast,
    coreInk: t.fgStrong,
    coreDivider: hexToRgba(t.fgMuted, 0.24),
    coreStatOnline: t.fgStrong,
    coreDotOnline: t.fgMuted,
    coreStatWorking: t.accent,
    coreStatDiscussing: t.contrast,
    coreStatResting: t.success,
    coreHighlightBg: hexToRgba(t.accent, 0.12),
    coreHighlightBorder: hexToRgba(t.accent, 0.35),
    coreLabel: t.fgDefault,
    coreSection: t.fgStrong,
    coreCount: t.fgMuted,
    coreTrack: hexToRgba(t.fgMuted, 0.18),
    coreLegend: t.fgDefault,
    badgeSuccess: t.success,
    badgeWarning: t.warning,
    badgeDanger: t.danger,
    badgeAccent: t.accent,
  };
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function drawCardShell(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  bgA: string,
  bgB: string,
  accent: string,
  palette: StudioTexturePalette,
  radius = 26,
): void {
  ctx.clearRect(0, 0, W, H);
  ctx.save();
  ctx.shadowColor = palette.shellShadow;
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 8;
  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, bgA);
  g.addColorStop(1, bgB);
  ctx.fillStyle = g;
  roundRectPath(ctx, 18, 12, W - 36, H - 34, radius);
  ctx.fill();
  ctx.restore();

  ctx.strokeStyle = accent;
  ctx.globalAlpha = 0.42;
  ctx.lineWidth = 3;
  roundRectPath(ctx, 18, 12, W - 36, H - 34, radius);
  ctx.stroke();
  ctx.globalAlpha = 1;

  const hl = ctx.createLinearGradient(0, 12, 0, H * 0.45);
  hl.addColorStop(0, palette.shellHighlight);
  hl.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = hl;
  roundRectPath(ctx, 20, 14, W - 40, H * 0.42, radius - 4);
  ctx.fill();
}

function drawSparkline(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  values: number[],
  rgb: [number, number, number],
  dotFill: string,
): void {
  const a = (v: number): string => `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${v})`;
  const n = Math.max(1, values.length - 1);
  const pts = values.map((v, i): [number, number] => [x + (i / n) * w, y + h - v * h]);
  const first = pts[0] ?? [x, y + h];
  const last = pts[pts.length - 1] ?? [x + w, y + h];
  const fill = ctx.createLinearGradient(0, y, 0, y + h);
  fill.addColorStop(0, a(0.3));
  fill.addColorStop(1, a(0.02));
  ctx.beginPath();
  ctx.moveTo(first[0], y + h);
  for (const p of pts) ctx.lineTo(p[0], p[1]);
  ctx.lineTo(last[0], y + h);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();

  ctx.beginPath();
  pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p[0], p[1]) : ctx.lineTo(p[0], p[1])));
  ctx.strokeStyle = a(0.95);
  ctx.lineWidth = 5;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(last[0], last[1], 7, 0, TAU);
  ctx.fillStyle = dotFill;
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = a(0.95);
  ctx.stroke();
}

function drawBars(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  values: number[],
  rgb: [number, number, number],
): void {
  const n = Math.max(1, values.length);
  const gap = 12;
  const bw = (w - gap * (n - 1)) / n;
  values.forEach((v, i) => {
    const bh = Math.max(10, v * h);
    const bx = x + i * (bw + gap);
    const by = y + h - bh;
    const g = ctx.createLinearGradient(0, by, 0, y + h);
    g.addColorStop(0, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0.95)`);
    g.addColorStop(1, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0.45)`);
    ctx.fillStyle = g;
    roundRectPath(ctx, bx, by, bw, bh, Math.min(7, bw / 2));
    ctx.fill();
  });
}

const FALLBACK_SERIES = [0.3, 0.42, 0.38, 0.56, 0.5, 0.7, 0.64, 0.82];

function createMetricCard(
  spec: StudioMetricCardSpec,
  palette: StudioTexturePalette,
): HTMLCanvasElement {
  const W = 512;
  const H = 256;
  const c = makeCanvas(W, H);
  const ctx = ctx2d(c);
  const rgb = spec.accentRgb;
  const bgA = palette.dark ? mixHex(palette.bgElevated, spec.accent, 0.16) : spec.bgA;
  const bgB = palette.dark ? mixHex(palette.bgSurface, spec.accent, 0.1) : spec.bgB;
  drawCardShell(ctx, W, H, bgA, bgB, spec.accent, palette);

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';

  // header
  ctx.fillStyle = spec.accent;
  ctx.beginPath();
  ctx.arc(50, 44, 6, 0, TAU);
  ctx.fill();
  ctx.font = `700 15px ${FONT_MONO}`;
  ctx.fillStyle = palette.ink;
  ctx.fillText(spec.title, 66, 45);
  ctx.textAlign = 'right';
  ctx.font = `700 12px ${FONT_MONO}`;
  ctx.fillStyle = spec.accent;
  ctx.fillText(spec.chip, 468, 45);
  ctx.textAlign = 'left';

  // big value
  const valueSize = spec.value.length > 5 ? 44 : 60;
  ctx.font = `800 ${valueSize}px ${FONT_SANS}`;
  ctx.fillStyle = palette.inkStrong;
  ctx.fillText(spec.value, 46, 106);

  // subline
  ctx.font = `600 12px ${FONT_MONO}`;
  ctx.fillStyle = palette.inkSoft;
  ctx.fillText(spec.sub, 50, 142);

  // delta pill
  ctx.font = `700 14px ${FONT_MONO}`;
  const dw = ctx.measureText(spec.delta).width;
  const pillW = Math.min(dw + 26, 190);
  const px = 466 - pillW;
  ctx.fillStyle = palette.pillBg;
  roundRectPath(ctx, px, 88, pillW, 32, 16);
  ctx.fill();
  ctx.strokeStyle = spec.accent;
  ctx.globalAlpha = 0.65;
  ctx.lineWidth = 2;
  roundRectPath(ctx, px, 88, pillW, 32, 16);
  ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.fillStyle = palette.ink;
  ctx.fillText(spec.delta, px + 13, 105);

  // chart area
  const cx = 50;
  const cy = 166;
  const cw = 416;
  const ch = 44;
  const series = spec.series && spec.series.length > 1 ? spec.series : FALLBACK_SERIES;
  if (spec.kind === 'line') {
    ctx.strokeStyle = palette.grid;
    ctx.lineWidth = 1;
    for (let i = 0; i <= 2; i++) {
      const yy = cy + 4 + ((ch - 8) * i) / 2;
      ctx.beginPath();
      ctx.moveTo(cx, yy);
      ctx.lineTo(cx + cw, yy);
      ctx.stroke();
    }
    drawSparkline(ctx, cx, cy + 4, cw, ch - 8, series, rgb, palette.dotFill);
  } else if (spec.kind === 'bars') {
    ctx.strokeStyle = palette.grid;
    ctx.lineWidth = 1;
    for (let i = 0; i <= 2; i++) {
      const yy = cy + 4 + ((ch - 8) * i) / 2;
      ctx.beginPath();
      ctx.moveTo(cx, yy);
      ctx.lineTo(cx + cw, yy);
      ctx.stroke();
    }
    drawBars(ctx, cx, cy + 2, cw, ch - 4, series, rgb);
  } else {
    // ring gauge on the left, three mini checklist bars on the right
    const gx = 96;
    const gy = 186;
    const gr = 34;
    const gauge = Math.min(1, Math.max(0, spec.gauge ?? 0.8));
    ctx.lineWidth = 12;
    ctx.strokeStyle = palette.track;
    ctx.beginPath();
    ctx.arc(gx, gy, gr, 0, TAU);
    ctx.stroke();
    ctx.strokeStyle = spec.accent;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(gx, gy, gr, -Math.PI / 2, -Math.PI / 2 + TAU * gauge);
    ctx.stroke();
    ctx.fillStyle = palette.inkStrong;
    ctx.font = `800 20px ${FONT_SANS}`;
    ctx.textAlign = 'center';
    ctx.fillText(spec.ringCenter ?? `${Math.round(gauge * 100)}%`, gx, gy + 1);
    ctx.textAlign = 'left';
    const labels = ['UNIT', 'E2E', 'VISUAL'];
    labels.forEach((label, i) => {
      const ry = 168 + i * 20;
      ctx.font = `700 12px ${FONT_MONO}`;
      ctx.fillStyle = palette.inkSoft;
      ctx.fillText(label, 176, ry);
      ctx.fillStyle = palette.track;
      roundRectPath(ctx, 246, ry - 5, 200, 9, 4.5);
      ctx.fill();
      const g = ctx.createLinearGradient(246, 0, 446, 0);
      g.addColorStop(0, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0.55)`);
      g.addColorStop(1, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},1)`);
      ctx.fillStyle = g;
      roundRectPath(ctx, 246, ry - 5, 200 * (0.86 + i * 0.06), 9, 4.5);
      ctx.fill();
    });
  }

  // footer
  ctx.font = `600 10px ${FONT_MONO}`;
  ctx.fillStyle = palette.inkFaint;
  ctx.fillText('OPENAWORK TEAM · LIVE DATA', 50, 230);
  ctx.textAlign = 'right';
  ctx.fillText('LIVE', 466, 230);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  return c;
}

function createBubbleCard(
  title: string,
  sub: string,
  palette: StudioTexturePalette,
): HTMLCanvasElement {
  const W = 512;
  const H = 256;
  const c = makeCanvas(W, H);
  const ctx = ctx2d(c);
  ctx.clearRect(0, 0, W, H);

  ctx.save();
  ctx.shadowColor = palette.shellShadow;
  ctx.shadowBlur = 16;
  ctx.shadowOffsetY = 7;
  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, palette.bubbleBgA);
  g.addColorStop(1, palette.bubbleBgB);
  ctx.fillStyle = g;
  roundRectPath(ctx, 26, 22, 460, 172, 46);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(96, 186);
  ctx.lineTo(78, 234);
  ctx.lineTo(152, 190);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  ctx.strokeStyle = palette.bubbleStroke;
  ctx.lineWidth = 3;
  roundRectPath(ctx, 26, 22, 460, 172, 46);
  ctx.stroke();

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.font = `800 42px ${FONT_SANS}`;
  ctx.fillStyle = palette.bubbleTitle;
  ctx.fillText(title, 66, 84);

  const dots = palette.bubbleDots;
  dots.forEach((col, i) => {
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.arc(80 + i * 46, 144, 12 + (i === 1 ? 4 : 0), 0, TAU);
    ctx.fill();
  });

  ctx.font = `700 17px ${FONT_MONO}`;
  ctx.fillStyle = palette.bubbleSub;
  ctx.fillText(sub, 232, 146);
  ctx.textBaseline = 'alphabetic';
  return c;
}

function createZzzCard(title: string, palette: StudioTexturePalette): HTMLCanvasElement {
  const W = 512;
  const H = 256;
  const c = makeCanvas(W, H);
  const ctx = ctx2d(c);
  ctx.clearRect(0, 0, W, H);

  ctx.save();
  ctx.shadowColor = palette.shellShadow;
  ctx.shadowBlur = 16;
  ctx.shadowOffsetY = 7;
  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, palette.zzzBgA);
  g.addColorStop(1, palette.zzzBgB);
  ctx.fillStyle = g;
  roundRectPath(ctx, 30, 26, 452, 174, 62);
  ctx.fill();
  ctx.restore();

  ctx.strokeStyle = palette.zzzStroke;
  ctx.lineWidth = 3;
  roundRectPath(ctx, 30, 26, 452, 174, 62);
  ctx.stroke();

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.font = `800 96px ${FONT_SANS}`;
  ctx.fillStyle = palette.zzzA;
  ctx.fillText('Z', 168, 110);
  ctx.font = `800 70px ${FONT_SANS}`;
  ctx.fillStyle = palette.zzzB;
  ctx.fillText('z', 272, 118);
  ctx.font = `800 52px ${FONT_SANS}`;
  ctx.fillStyle = palette.zzzC;
  ctx.fillText('z', 346, 126);
  ctx.font = `700 20px ${FONT_MONO}`;
  ctx.fillStyle = palette.zzzTitle;
  ctx.fillText(title, 256, 178);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  return c;
}

const DEFAULT_NOTE_COLORS = ['#ffe08a', '#ffb3a8', '#9bd8ff', '#9fe5cf', '#d4c8ff'];

function createWhiteboardCanvas(
  spec: StudioWhiteboardSpec,
  palette: StudioTexturePalette,
): HTMLCanvasElement {
  const W = 1024;
  const H = 512;
  const c = makeCanvas(W, H);
  const ctx = ctx2d(c);
  ctx.clearRect(0, 0, W, H);

  // board
  ctx.fillStyle = palette.boardBg;
  roundRectPath(ctx, 12, 12, W - 24, H - 24, 30);
  ctx.fill();
  ctx.strokeStyle = palette.boardBorder;
  ctx.lineWidth = 6;
  roundRectPath(ctx, 12, 12, W - 24, H - 24, 30);
  ctx.stroke();

  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.font = `800 34px ${FONT_SANS}`;
  ctx.fillStyle = palette.boardInk;
  ctx.fillText(spec.title, 54, 62);
  const titleWidth = Math.min(360, ctx.measureText(spec.title).width);
  const badgeX = 54 + titleWidth + 18;
  ctx.font = `700 15px ${FONT_MONO}`;
  const badgeW = Math.max(64, ctx.measureText(spec.badge).width + 26);
  ctx.fillStyle = palette.badgeBg;
  roundRectPath(ctx, badgeX, 48, badgeW, 28, 14);
  ctx.fill();
  ctx.fillStyle = palette.badgeText;
  ctx.fillText(spec.badge, badgeX + 13, 63);

  ctx.strokeStyle = palette.gridStrong;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(52, 96);
  ctx.lineTo(W - 52, 96);
  ctx.stroke();

  // sticky notes（便签保持粉彩色，深色主题下同样使用深色字保证可读）
  const notes = spec.notes.slice(0, 5);
  notes.forEach((note, i) => {
    const x = 64 + i * 172;
    const y = 130 + (i % 2 === 0 ? 0 : -4);
    const rot = [-0.05, 0.04, -0.03, 0.05, -0.04][i] ?? 0;
    ctx.save();
    ctx.translate(x + 74, y + 70);
    ctx.rotate(rot);
    ctx.shadowColor = palette.noteShadow;
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 5;
    ctx.fillStyle = note.color || DEFAULT_NOTE_COLORS[i % DEFAULT_NOTE_COLORS.length]!;
    roundRectPath(ctx, -74, -70, 148, 140, 10);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.fillStyle = '#2b3b52';
    ctx.font = `800 34px ${FONT_SANS}`;
    ctx.textAlign = 'center';
    ctx.fillText(note.text, 0, -18);
    ctx.font = `600 17px ${FONT_MONO}`;
    ctx.fillStyle = '#4f637b';
    ctx.fillText(note.sub, 0, 32);
    ctx.restore();
  });

  // bottom left checklist
  ctx.textAlign = 'left';
  spec.checks.slice(0, 4).forEach((check, i) => {
    const y = 330 + i * 36;
    ctx.strokeStyle = check.done ? palette.checkOn : palette.checkOff;
    ctx.fillStyle = check.done ? palette.checkOn : palette.checkBoxFill;
    ctx.lineWidth = 4;
    roundRectPath(ctx, 62, y - 12, 24, 24, 7);
    ctx.fill();
    ctx.stroke();
    if (check.done) {
      ctx.strokeStyle = palette.badgeText;
      ctx.lineWidth = 4;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(68, y);
      ctx.lineTo(73, y + 5);
      ctx.lineTo(81, y - 5);
      ctx.stroke();
    }
    ctx.font = `600 20px ${FONT_MONO}`;
    ctx.fillStyle = palette.checkText;
    ctx.fillText(check.text, 102, y);
  });

  // bottom right mini chart
  const bx = 670;
  const by = 330;
  ctx.fillStyle = palette.chartBg;
  roundRectPath(ctx, bx - 20, by - 30, 300, 164, 22);
  ctx.fill();
  ctx.font = `700 18px ${FONT_MONO}`;
  ctx.fillStyle = palette.chartLabel;
  ctx.fillText(spec.chartLabel, bx + 2, by - 2);
  const heights = (
    spec.chartValues.length > 0 ? spec.chartValues : [0.35, 0.52, 0.46, 0.7, 0.64, 0.86]
  ).slice(0, 6);
  heights.forEach((v, i) => {
    const h = Math.max(0.12, Math.min(1, v)) * 84;
    ctx.fillStyle = i === heights.length - 1 ? palette.chartBarHot : palette.chartBar;
    roundRectPath(ctx, bx + 4 + i * 42, by + 104 - h, 26, h, 9);
    ctx.fill();
  });
  ctx.strokeStyle = palette.chartAxis;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(bx, by + 106);
  ctx.lineTo(bx + 264, by + 106);
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  return c;
}

function fitTextWidth(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let out = text;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

function fitFontSize(
  ctx: CanvasRenderingContext2D,
  text: string,
  weight: number,
  family: string,
  maxSize: number,
  minSize: number,
  maxWidth: number,
): number {
  let size = maxSize;
  ctx.font = `${weight} ${size}px ${family}`;
  while (size > minSize && ctx.measureText(text).width > maxWidth) {
    size -= 2;
    ctx.font = `${weight} ${size}px ${family}`;
  }
  return size;
}

function runtimeBadgeColor(label: string, palette: StudioTexturePalette): string {
  if (label.includes('运行') || label.includes('在线')) return palette.badgeSuccess;
  if (label.includes('暂停') || label.includes('等待')) return palette.badgeWarning;
  if (label.includes('失败') || label.includes('异常')) return palette.badgeDanger;
  return palette.badgeAccent;
}

/**
 * 中央「团队数据核心」全息看板：在线/成员、工作/讨论/休息分布与部门人数占比。
 * 全部取自真实运行数据（StudioSceneTextures.core），2 的幂尺寸 1024×512。
 * 版式按「远距离一眼可读」重排：超大数字 + 高对比标题 + 加粗部门图例。
 */
function createTeamCoreCanvas(
  spec: StudioSceneTextures['core'],
  palette: StudioTexturePalette,
): HTMLCanvasElement {
  const W = 1024;
  const H = 512;
  const c = makeCanvas(W, H);
  const ctx = ctx2d(c);
  drawCardShell(ctx, W, H, palette.coreBgA, palette.coreBgB, palette.coreAccent, palette, 34);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';

  // 头部：eyebrow + 标题 + 运行状态徽标
  ctx.font = `800 20px ${FONT_MONO}`;
  ctx.fillStyle = palette.coreEyebrow;
  ctx.fillText('TEAM OVERVIEW', 58, 44);

  ctx.font = `800 22px ${FONT_SANS}`;
  const badgeText = spec.runtimeLabel || '运行中';
  const badgeW = Math.max(96, ctx.measureText(badgeText).width + 38);
  const badgeH = 40;
  const badgeX = W - 58 - badgeW;
  const badgeY = 24;
  ctx.fillStyle = runtimeBadgeColor(badgeText, palette);
  roundRectPath(ctx, badgeX, badgeY, badgeW, badgeH, 20);
  ctx.fill();
  ctx.fillStyle = palette.badgeText;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(badgeText, badgeX + badgeW / 2, badgeY + badgeH / 2 + 1);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';

  ctx.font = `800 46px ${FONT_SANS}`;
  ctx.fillStyle = palette.coreInk;
  const titleMaxW = badgeX - 58 - 22;
  ctx.fillText(fitTextWidth(ctx, spec.title || '团队运行总览', titleMaxW), 58, 92);

  // 分隔线
  ctx.strokeStyle = palette.coreDivider;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(56, 108);
  ctx.lineTo(W - 56, 108);
  ctx.stroke();

  // 四项核心指标：在线 / 工作中 / 讨论中 / 休息中（紧凑一行，给任务看板留出下半屏）
  const stats: Array<{ value: string; label: string; color: string; dot: string }> = [
    {
      value: `${spec.online}/${spec.total}`,
      label: '在线成员',
      color: palette.coreStatOnline,
      dot: palette.coreDotOnline,
    },
    {
      value: String(spec.working),
      label: '工作中',
      color: palette.coreStatWorking,
      dot: palette.coreStatWorking,
    },
    {
      value: String(spec.discussing),
      label: '讨论中',
      color: palette.coreStatDiscussing,
      dot: palette.coreStatDiscussing,
    },
    {
      value: String(spec.resting),
      label: '休息中',
      color: palette.coreStatResting,
      dot: palette.coreStatResting,
    },
  ];
  // 「工作中」列加浅蓝高亮底板，突出当前主力工作状态
  ctx.fillStyle = palette.coreHighlightBg;
  roundRectPath(ctx, 58 + 236 - 12, 120, 218, 84, 16);
  ctx.fill();
  ctx.strokeStyle = palette.coreHighlightBorder;
  ctx.lineWidth = 2;
  roundRectPath(ctx, 58 + 236 - 12, 120, 218, 84, 16);
  ctx.stroke();
  stats.forEach((stat, i) => {
    const x = 58 + i * 236;
    fitFontSize(ctx, stat.value, 800, FONT_SANS, 64, 38, 204);
    ctx.fillStyle = stat.color;
    ctx.fillText(stat.value, x, 170);
    ctx.font = `700 21px ${FONT_SANS}`;
    ctx.beginPath();
    ctx.arc(x + 7, 189, 5, 0, TAU);
    ctx.fillStyle = stat.dot;
    ctx.fill();
    ctx.fillStyle = palette.coreLabel;
    ctx.fillText(stat.label, x + 18, 196);
  });

  ctx.strokeStyle = palette.coreDivider;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(56, 214);
  ctx.lineTo(W - 56, 214);
  ctx.stroke();

  // 部门分布：紧凑单行（标题 + 内联图例 + 细条），把主要空间让给任务面板
  const deptTitleY = 242;
  ctx.font = `800 22px ${FONT_SANS}`;
  ctx.fillStyle = palette.coreSection;
  ctx.fillText('部门分布', 58, deptTitleY);
  ctx.font = `700 18px ${FONT_MONO}`;
  ctx.fillStyle = palette.coreCount;
  ctx.textAlign = 'right';
  ctx.fillText(`共 ${spec.total} 人`, W - 58, deptTitleY);
  ctx.textAlign = 'left';

  const deptLegendX = 176;
  spec.departments.forEach((dept, i) => {
    const x = deptLegendX + i * 196;
    ctx.fillStyle = dept.accent;
    ctx.beginPath();
    ctx.arc(x + 7, deptTitleY - 7, 6, 0, TAU);
    ctx.fill();
    ctx.font = `700 22px ${FONT_SANS}`;
    ctx.fillStyle = palette.coreLegend;
    ctx.fillText(`${dept.short} ${dept.count}`, x + 20, deptTitleY);
  });

  const deptBarY = 250;
  const fullW = W - 116;
  ctx.fillStyle = palette.coreTrack;
  roundRectPath(ctx, 58, deptBarY, fullW, 10, 5);
  ctx.fill();
  const deptTotal = spec.departments.reduce((sum, dept) => sum + dept.count, 0);
  if (deptTotal > 0) {
    const gap = 4;
    const visible = spec.departments.filter((d) => d.count > 0);
    const usable = fullW - gap * Math.max(0, visible.length - 1);
    let cursor = 58;
    spec.departments.forEach((dept) => {
      if (dept.count <= 0) return;
      const w = Math.max(8, (dept.count / deptTotal) * usable);
      ctx.fillStyle = dept.accent;
      roundRectPath(ctx, cursor, deptBarY, w, 10, 5);
      ctx.fill();
      cursor += w + gap;
    });
  }

  // 任务看板：直接呈现任务面板的三条泳道（待办 / 进行中 / 待评审）与前两张任务卡
  const taskSpec = spec.tasks ?? {
    total: 0,
    todo: 0,
    doing: 0,
    review: 0,
    lanes: [],
    focus: null,
    active: [],
  };
  const laneColors = {
    todo: palette.coreCount,
    doing: palette.coreStatWorking,
    review: palette.coreStatDiscussing,
  } as const;
  const priorityColors = {
    high: palette.badgeDanger,
    medium: palette.badgeWarning,
    low: palette.coreCount,
  } as const;
  const priorityLabels = { high: '高', medium: '中', low: '低' } as const;

  const taskTitleY = 286;
  ctx.font = `800 24px ${FONT_SANS}`;
  ctx.fillStyle = palette.coreSection;
  ctx.fillText('任务看板', 58, taskTitleY);
  ctx.font = `700 18px ${FONT_MONO}`;
  ctx.fillStyle = palette.coreCount;
  ctx.textAlign = 'right';
  ctx.fillText(`共 ${taskSpec.total} 项`, W - 58, taskTitleY);
  ctx.textAlign = 'left';

  const colW = 292;
  const colGap = 16;
  const colX = [58, 58 + colW + colGap, 58 + (colW + colGap) * 2];
  const headerY = 296;
  const headerH = 28;
  const lanes =
    taskSpec.lanes && taskSpec.lanes.length > 0
      ? taskSpec.lanes
      : [
          { id: 'todo' as const, label: '待办', count: taskSpec.todo, cards: [] },
          { id: 'doing' as const, label: '进行中', count: taskSpec.doing, cards: [] },
          { id: 'review' as const, label: '待评审', count: taskSpec.review, cards: [] },
        ];
  lanes.slice(0, 3).forEach((lane, i) => {
    const x = colX[i] ?? 58 + i * (colW + colGap);
    const color = laneColors[lane.id];
    // 列头
    ctx.fillStyle = palette.coreTrack;
    roundRectPath(ctx, x, headerY, colW, headerH, 9);
    ctx.fill();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x + 14, headerY + 14, 5, 0, TAU);
    ctx.fill();
    ctx.font = `800 20px ${FONT_SANS}`;
    ctx.fillStyle = palette.coreLegend;
    ctx.fillText(lane.label, x + 26, headerY + 20);
    ctx.textAlign = 'right';
    ctx.fillStyle = color;
    ctx.fillText(String(lane.count), x + colW - 12, headerY + 20);
    ctx.textAlign = 'left';

    // 任务卡（最多两张）
    const cards = lane.cards.slice(0, 2);
    if (cards.length === 0) {
      ctx.fillStyle = palette.coreTrack;
      roundRectPath(ctx, x, 332, colW, 54, 10);
      ctx.fill();
      ctx.font = `600 17px ${FONT_SANS}`;
      ctx.fillStyle = palette.coreCount;
      ctx.textAlign = 'center';
      ctx.fillText('暂无任务', x + colW / 2, 365);
      ctx.textAlign = 'left';
    } else {
      cards.forEach((card, cardIndex) => {
        const cardY = 332 + cardIndex * 62;
        const cardH = 54;
        const pColor = priorityColors[card.priority] ?? palette.coreCount;
        ctx.fillStyle = palette.pillBg;
        roundRectPath(ctx, x, cardY, colW, cardH, 10);
        ctx.fill();
        ctx.strokeStyle = pColor;
        ctx.lineWidth = 2;
        roundRectPath(ctx, x, cardY, colW, cardH, 10);
        ctx.stroke();

        ctx.font = `700 19px ${FONT_SANS}`;
        ctx.fillStyle = palette.coreInk;
        ctx.fillText(fitTextWidth(ctx, card.title, colW - 22), x + 11, cardY + 22);

        const pLabel = priorityLabels[card.priority] ?? '中';
        ctx.font = `700 15px ${FONT_SANS}`;
        ctx.fillStyle = pColor;
        ctx.fillText(pLabel, x + 11, cardY + 43);
        const pW = ctx.measureText(pLabel).width;
        ctx.font = `600 16px ${FONT_SANS}`;
        ctx.fillStyle = palette.coreLabel;
        ctx.fillText(
          fitTextWidth(ctx, card.assignee, colW - 22 - pW - 10),
          x + 11 + pW + 8,
          cardY + 43,
        );
      });
    }
    if (lane.count > 2) {
      ctx.font = `700 15px ${FONT_MONO}`;
      ctx.fillStyle = palette.coreCount;
      ctx.fillText(`+${lane.count - 2} 项`, x + 4, 466);
    }
  });

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  return c;
}

let textureSourceCacheKey = '';
let textureSourceCache: HTMLCanvasElement[] | null = null;

/**
 * 生成场景内 8 张 Canvas 贴图：
 * 0–3 指标卡、4 讨论气泡、5 Zzz 气泡、6 白板、7 团队数据核心看板。
 * 输入内容与主题未变化时复用上次生成的 Canvas，避免切换全屏 / 重挂载时重复绘制。
 */
export function buildTextureSources(
  textures: StudioSceneTextures,
  theme?: StudioSceneTheme,
): HTMLCanvasElement[] {
  const cacheKey = `${theme?.key ?? ''}|${JSON.stringify(textures)}`;
  if (textureSourceCache && textureSourceCacheKey === cacheKey) return textureSourceCache;
  const palette = createTexturePalette(theme);
  const cards: HTMLCanvasElement[] = [];
  for (const spec of textures.metrics.slice(0, 4)) cards.push(createMetricCard(spec, palette));
  cards.push(createBubbleCard(textures.bubbleTitle, textures.bubbleSub, palette));
  cards.push(createZzzCard(textures.zzzTitle, palette));
  cards.push(createWhiteboardCanvas(textures.whiteboard, palette));
  cards.push(createTeamCoreCanvas(textures.core, palette));
  textureSourceCacheKey = cacheKey;
  textureSourceCache = cards;
  return cards;
}
