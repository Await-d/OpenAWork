import { afterEach, describe, expect, it, vi } from 'vitest';
import { hexToLinear } from './materials.js';
import {
  DEFAULT_STUDIO_SCENE_THEME,
  hexLuminance,
  mixHex,
  resolveStudioSceneTheme,
  subscribeStudioSceneTheme,
} from './scene-theme.js';

function resetThemeAttrs(): void {
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('data-mode');
}

function mockRootTokens(tokens: Record<string, string>): void {
  const original = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation(((
    el: Element,
    pseudo?: string | null,
  ) => {
    if (el === document.documentElement) {
      return {
        getPropertyValue: (name: string) => tokens[name] ?? '',
      } as CSSStyleDeclaration;
    }
    return original(el, pseudo ?? undefined);
  }) as typeof window.getComputedStyle);
}

afterEach(() => {
  resetThemeAttrs();
  vi.restoreAllMocks();
});

describe('scene-theme · 应用主题 → 3D 场景配色', () => {
  it('没有主题属性时回落到浅色日光工作室（默认主题）', () => {
    const theme = resolveStudioSceneTheme();
    expect(theme.mode).toBe('light');
    expect(theme.key).toBe('default:light');
    expect(DEFAULT_STUDIO_SCENE_THEME.mode).toBe('light');
    expect(theme.rugs).toHaveLength(4);
    expect(Object.keys(theme.materials)).toEqual(
      expect.arrayContaining(['wood', 'cream', 'gold', 'lampGlow', 'screenGlow', 'lilac']),
    );
    // jsdom 无主题 token：部门主色走 STUDIO_DEPARTMENTS 的硬编码兜底。
    expect(theme.departmentAccents).toEqual({
      pm1: '#8f7ff0',
      pm2: '#3f9fe8',
      executor: '#2fae8a',
      reviewer: '#e39a3b',
    });
    // 浅色下王冠材质取主题 contrast/warning 派生色，而不是写死金色。
    expect(theme.materials.gold?.base).toEqual(hexToLinear(mixHex('#e9a53d', '#ffffff', 0.08)));
  });

  it('data-mode=dark 时切换为夜间工作室配色（天空 / 地板 / 灯光 / 家具整体压暗）', () => {
    document.documentElement.setAttribute('data-theme', 'carbon');
    document.documentElement.setAttribute('data-mode', 'dark');
    const dark = resolveStudioSceneTheme();
    expect(dark.mode).toBe('dark');
    expect(dark.key).toBe('carbon:dark');
    expect(hexLuminance(dark.canvasBackground)).toBeLessThan(
      hexLuminance(DEFAULT_STUDIO_SCENE_THEME.canvasBackground),
    );
    // 线性空间下：天空顶部 / 木地板 / 主光均比浅色主题暗。
    const skyTopLum = (v: readonly number[]): number => (v[0] ?? 0) + (v[1] ?? 0) + (v[2] ?? 0);
    expect(skyTopLum(dark.sky.top)).toBeLessThan(skyTopLum(DEFAULT_STUDIO_SCENE_THEME.sky.top));
    expect(skyTopLum(dark.floor.a)).toBeLessThan(skyTopLum(DEFAULT_STUDIO_SCENE_THEME.floor.a));
    expect(skyTopLum(dark.lights.keyColor)).toBeLessThan(
      skyTopLum(DEFAULT_STUDIO_SCENE_THEME.lights.keyColor),
    );
    expect(dark.materials.wood?.base).not.toEqual(DEFAULT_STUDIO_SCENE_THEME.materials.wood?.base);
  });

  it('读取主题 CSS 变量：强调色 / 部门主色 / 底色都来自当前主题 token', () => {
    mockRootTokens({
      '--bg-base': '#101010',
      '--bg-raised': '#141414',
      '--bg-overlay': '#181818',
      '--bg-surface': '#1c1c1c',
      '--bg-elevated': '#202020',
      '--fg-strong': '#f5f5f5',
      '--fg-default': '#cccccc',
      '--fg-muted': '#888888',
      '--accent': '#ff0000',
      '--contrast': '#00ff00',
      '--complement': '#0000ff',
      '--success': '#00ffff',
      '--warning': '#ffff00',
      '--chart-7': '#112233',
      '--chart-5': '#445566',
    });
    document.documentElement.setAttribute('data-theme', 'custom');
    document.documentElement.setAttribute('data-mode', 'dark');

    const theme = resolveStudioSceneTheme();
    expect(theme.mode).toBe('dark');
    expect(theme.theme).toBe('custom');
    expect(theme.tokens.bgBase).toBe('#101010');
    expect(theme.tokens.accent).toBe('#ff0000');
    expect(theme.departmentAccents.pm1).toBe('#112233');
    expect(theme.departmentAccents.pm2).toBe('#445566');
    expect(theme.stage.ringA).toEqual(hexToLinear(mixHex('#ff0000', '#ffffff', 0.12)));
    expect(theme.canvasBackground).toBe(mixHex(mixHex('#202020', '#ff0000', 0.24), '#00ff00', 0.1));
    // 浅色模式同一批 token 下也走主题强调色。
    document.documentElement.setAttribute('data-mode', 'light');
    const light = resolveStudioSceneTheme();
    expect(light.mode).toBe('light');
    expect(light.stage.ringA).toEqual(hexToLinear(mixHex('#ff0000', '#ffffff', 0.08)));
  });

  it('subscribeStudioSceneTheme 只在 data-theme / data-mode 真正变化时回调，取消订阅后停止', async () => {
    document.documentElement.setAttribute('data-theme', 'aurora');
    document.documentElement.setAttribute('data-mode', 'dark');
    const listener = vi.fn();
    const unsubscribe = subscribeStudioSceneTheme(listener);

    // 相同主题签名（只改无关属性）不触发。
    document.documentElement.setAttribute('data-foo', 'bar');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(listener).not.toHaveBeenCalled();

    document.documentElement.setAttribute('data-mode', 'light');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]?.[0]).toMatchObject({ key: 'aurora:light', mode: 'light' });

    document.documentElement.setAttribute('data-theme', 'sakura');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener.mock.calls[1]?.[0]).toMatchObject({ key: 'sakura:light', mode: 'light' });

    unsubscribe();
    document.documentElement.setAttribute('data-mode', 'dark');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
