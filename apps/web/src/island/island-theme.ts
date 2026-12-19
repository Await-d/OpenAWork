import {
  isValidStyle,
  readThemeMode,
  readThemeStyle,
  type ThemeMode,
  type ThemeStyle,
} from '../stores/settings/theme-storage.js';

/**
 * 灵动岛主题桥接。
 *
 * 灵动岛是独立 WebView（`island.html`），与主窗口不共享 React / Zustand 状态，
 * 但共用同一套主题 token 表（`styles/theme-tokens.css`）与 localStorage 持久化键：
 * - 启动时从 localStorage 读取 `theme-style` / `theme-mode`，在首帧渲染前写到
 *   `<html>` 的 `data-theme` / `data-mode` 上（与主窗口 index.html 的约定一致）；
 * - 运行中由主窗口经 Rust 事件 `island:theme-changed` 推送已解析的主题，保证
 *   切换主题后浮窗即时跟随（不依赖跨 WebView 的 storage 事件是否可用）。
 */

/** 灵动岛最终生效的主题（风格 + 解析后的明暗模式）。 */
export interface IslandTheme {
  style: ThemeStyle;
  mode: 'light' | 'dark';
}

/** 主窗口 / Rust 事件传入的主题载荷；字段可能缺失或为脏值。 */
export interface IslandThemePayload {
  style?: unknown;
  mode?: unknown;
}

/** 与主题持久化相关的 localStorage 键（storage 事件过滤用）。 */
export const ISLAND_THEME_STORAGE_KEYS = [
  'theme-style',
  'theme-mode',
  'theme',
  'openAwork-display-preferences',
] as const;

function prefersLightScheme(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-color-scheme: light)').matches;
}

/** 把 `system` 解析为当前系统明暗；显式 `light` / `dark` 原样返回。 */
export function resolveIslandMode(
  mode: ThemeMode,
  prefersLight: boolean = prefersLightScheme(),
): 'light' | 'dark' {
  if (mode === 'light') {
    return 'light';
  }
  if (mode === 'dark') {
    return 'dark';
  }
  return prefersLight ? 'light' : 'dark';
}

/** 从用户主题偏好解析灵动岛最终主题。 */
export function resolveIslandTheme(): IslandTheme {
  const style = readThemeStyle();
  const mode = resolveIslandMode(readThemeMode());
  return { style, mode };
}

/** 把 Rust / 主窗口传来的主题载荷收敛为合法主题；脏值返回 null。 */
export function normalizeIslandThemePayload(payload: unknown): IslandTheme | null {
  if (typeof payload !== 'object' || payload === null) {
    return null;
  }
  const { style, mode } = payload as IslandThemePayload;
  if (!isValidStyle(style)) {
    return null;
  }
  if (mode !== 'light' && mode !== 'dark') {
    return null;
  }
  return { style, mode };
}

/**
 * 把主题写到 island 页面的 `<html>` 上。
 *
 * `data-theme` 选风格、`data-mode` 选明暗，`theme-tokens.css` 按这两个属性给出
 * 对应 token。必须在 React 渲染前调用一次，避免首帧出现旧主题。
 */
export function applyIslandTheme(theme: IslandTheme, doc: Document = document): void {
  const root = doc.documentElement;
  root.setAttribute('data-theme', theme.style);
  root.setAttribute('data-mode', theme.mode);
  root.style.colorScheme = theme.mode;
}

/** 判断 storage 事件的 key 是否影响主题（`key === null` 表示 clear）。 */
export function isIslandThemeStorageKey(key: string | null): boolean {
  return key === null || (ISLAND_THEME_STORAGE_KEYS as readonly string[]).includes(key);
}
