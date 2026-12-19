import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyIslandTheme,
  isIslandThemeStorageKey,
  normalizeIslandThemePayload,
  resolveIslandMode,
  resolveIslandTheme,
} from './island-theme.js';

const themeTokensCss = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '../styles/theme-tokens.css'),
  'utf8',
);

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('data-mode');
  document.documentElement.style.colorScheme = '';
});

describe('resolveIslandMode', () => {
  it('显式 light / dark 原样返回，不受系统偏好影响', () => {
    expect(resolveIslandMode('light', false)).toBe('light');
    expect(resolveIslandMode('dark', true)).toBe('dark');
  });

  it('system 跟随 prefersLight', () => {
    expect(resolveIslandMode('system', true)).toBe('light');
    expect(resolveIslandMode('system', false)).toBe('dark');
  });
});

describe('resolveIslandTheme', () => {
  it('从 localStorage 读取主题风格与明暗模式', () => {
    localStorage.setItem('theme-style', 'forest');
    localStorage.setItem('theme-mode', 'light');
    expect(resolveIslandTheme()).toEqual({ style: 'forest', mode: 'light' });
  });

  it('主题风格缺失时回退默认 carbon', () => {
    localStorage.setItem('theme-mode', 'dark');
    expect(resolveIslandTheme()).toEqual({ style: 'carbon', mode: 'dark' });
  });
});

describe('normalizeIslandThemePayload', () => {
  it('保留合法主题载荷', () => {
    expect(normalizeIslandThemePayload({ style: 'sakura', mode: 'light' })).toEqual({
      style: 'sakura',
      mode: 'light',
    });
  });

  it('拒绝未知风格 / 未解析模式 / 非对象', () => {
    expect(normalizeIslandThemePayload({ style: 'unknown', mode: 'dark' })).toBeNull();
    expect(normalizeIslandThemePayload({ style: 'nebula', mode: 'system' })).toBeNull();
    expect(normalizeIslandThemePayload({ style: 'nebula' })).toBeNull();
    expect(normalizeIslandThemePayload(null)).toBeNull();
    expect(normalizeIslandThemePayload('nebula')).toBeNull();
  });
});

describe('applyIslandTheme', () => {
  it('把主题写到 html 的 data-theme / data-mode / colorScheme', () => {
    applyIslandTheme({ style: 'ocean', mode: 'light' });
    const root = document.documentElement;
    expect(root.getAttribute('data-theme')).toBe('ocean');
    expect(root.getAttribute('data-mode')).toBe('light');
    expect(root.style.colorScheme).toBe('light');
  });
});

describe('isIslandThemeStorageKey', () => {
  it('识别主题相关的 storage key 与 clear 事件', () => {
    expect(isIslandThemeStorageKey('theme-style')).toBe(true);
    expect(isIslandThemeStorageKey('theme-mode')).toBe(true);
    expect(isIslandThemeStorageKey('theme')).toBe(true);
    expect(isIslandThemeStorageKey('openAwork-display-preferences')).toBe(true);
    expect(isIslandThemeStorageKey(null)).toBe(true);
    expect(isIslandThemeStorageKey('unrelated-key')).toBe(false);
  });
});

describe('theme-tokens.css 与灵动岛 token 契约', () => {
  const requiredTokens = [
    '--bg-raised',
    '--fg-strong',
    '--fg-muted',
    '--accent',
    '--accent-hover',
    '--fg-on-accent',
    '--accent-muted',
    '--accent-border',
    '--aux',
    '--aux-border',
    '--contrast-border',
    '--border-emphasis',
  ];

  it('18 套主题 × 明暗都定义了灵动岛消费的 token', () => {
    const blocks = [
      ...themeTokensCss.matchAll(
        /:root\[data-theme='([^']+)'\]\[data-mode='(dark|light)'\][^{]*\{([\s\S]*?)\}/g,
      ),
    ];
    const bodiesByTheme = new Map<string, string>();
    for (const [, style, mode, body] of blocks) {
      const key = `${style}/${mode}`;
      bodiesByTheme.set(key, `${bodiesByTheme.get(key) ?? ''}\n${body}`);
    }

    expect(bodiesByTheme.size).toBe(36);
    for (const [key, body] of bodiesByTheme) {
      for (const token of requiredTokens) {
        expect(body.includes(`${token}:`), `${key} 缺少 ${token}`).toBe(true);
      }
    }
  });
});
