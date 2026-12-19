import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 工作台首页的高度适配契约。
 *
 * 首页外壳高度固定为视口可用高度，内部只有 `.wb-scroll` 滚动；矮视口下
 * composer / 画布地图 / 头部文案必须主动收，否则会把滚动区挤没或盖住底部输入区。
 * 这些规则改错不会有编译报错，只能靠源码扫描守住。
 */
// 路径用 dirname + join：`new URL('./x.css', import.meta.url)` 会被 Vite 当成静态资源。
const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'home-workbench.css'),
  'utf8',
);

/** 取出某个 `@media (...)` 块的正文（到下一个同层 `@media` 或文件结尾）。 */
function readMediaBlock(query: string): string {
  const start = css.indexOf(`@media ${query}`);
  expect(start, `缺少断点 @media ${query}`).toBeGreaterThanOrEqual(0);
  const nextMedia = css.indexOf('\n@media ', start + 1);
  return css.slice(start, nextMedia === -1 ? undefined : nextMedia);
}

function readRule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `缺少规则 ${selector}`).toBeGreaterThanOrEqual(0);
  const end = css.indexOf('}', start);
  return css.slice(start, end + 1);
}

describe('工作台首页高度适配契约', () => {
  it('外壳是固定视口高度的纵向 flex，只有内容区滚动、composer 不参与压缩', () => {
    const home = readRule('.wb-home');
    expect(home).toMatch(/display:\s*flex/);
    expect(home).toMatch(/flex-direction:\s*column/);
    expect(home).toMatch(/min-height:\s*0/);
    expect(home).toMatch(/height:\s*100%/);
    expect(home).toMatch(/overflow:\s*hidden/);

    const scroll = readRule('.wb-scroll');
    expect(scroll).toMatch(/flex:\s*1/);
    expect(scroll).toMatch(/min-height:\s*0/);
    expect(scroll).toMatch(/overflow:\s*auto/);

    const footer = readRule('.wb-footer');
    expect(footer).toMatch(/flex-shrink:\s*0/);
  });

  it('输入框高度上限随视口收缩，并带 vh → dvh + 矮视口兜底', () => {
    const input = readRule('.wb-composer-input');
    expect(input).toMatch(/max-height:\s*132px/);
    expect(input).toMatch(/max-height:\s*min\(132px,\s*26vh\)/);
    expect(input).toMatch(/max-height:\s*min\(132px,\s*26dvh,\s*calc\(100dvh\s*-\s*320px\)\)/);
  });

  it('画布地图有高度上限与内部滚动，不会盖住底部输入区', () => {
    const minimap = readRule('.wb-minimap');
    expect(minimap).toMatch(/max-height:\s*calc\(100vh\s*-\s*256px\)/);
    expect(minimap).toMatch(/max-height:\s*calc\(100dvh\s*-\s*256px\)/);
    expect(minimap).toMatch(/overflow-y:\s*auto/);
    expect(minimap).toMatch(/overscroll-behavior:\s*contain/);
  });

  it('820px 高度档收紧顶部、画布与分组纵向间距', () => {
    const block = readMediaBlock('(max-height: 820px)');
    expect(block).toMatch(/\.wb-topbar-inner\s*\{[^}]*min-height:\s*52px/);
    expect(block).toMatch(/\.wb-canvas\s*\{[^}]*padding-top:\s*18px/);
    expect(block).toMatch(/\.wb-header\s*\{[^}]*padding-bottom:\s*16px/);
    expect(block).toMatch(/\.wb-minimap\s*\{[^}]*max-height:\s*calc\(100dvh\s*-\s*246px\)/);
  });

  it('660px 高度档隐藏说明文案并进一步压缩输入框与底部状态条', () => {
    const block = readMediaBlock('(max-height: 660px)');
    expect(block).toMatch(/\.wb-header p\s*\{[^}]*display:\s*none/);
    expect(block).toMatch(/\.wb-composer-input\s*\{[^}]*max-height:\s*96px/);
    expect(block).toMatch(/max-height:\s*min\(96px,\s*24dvh,\s*calc\(100dvh\s*-\s*280px\)\)/);
    expect(block).toContain('.wb-composer-hint');
    expect(block).toContain('.wb-status-strip-note');
    expect(block).toMatch(/\.wb-status-strip\s*\{[^}]*min-height:\s*24px/);
  });

  it('520px 高度档隐藏眉题并把输入框压到 64px 上限', () => {
    const block = readMediaBlock('(max-height: 520px)');
    expect(block).toMatch(/\.wb-eyebrow\s*\{[^}]*display:\s*none/);
    expect(block).toMatch(/\.wb-composer-input\s*\{[^}]*max-height:\s*64px/);
    expect(block).toMatch(/max-height:\s*min\(64px,\s*22dvh,\s*calc\(100dvh\s*-\s*240px\)\)/);
    expect(block).toMatch(/\.wb-status-strip\s*\{[^}]*min-height:\s*20px/);
  });

  it('极矮的宽屏横屏隐藏画布地图并归还右侧留白', () => {
    const block = readMediaBlock('(max-height: 520px) and (min-width: 1600px)');
    expect(block).toMatch(/\.wb-minimap\s*\{[^}]*display:\s*none/);
    expect(block).toMatch(/\.wb-canvas\s*\{[^}]*padding-right:\s*24px/);
  });

  it('高度档规则位于宽度档之后，组合视口下高度压缩不会被宽度规则覆盖', () => {
    const lastWidthMedia = css.lastIndexOf('@media (max-width:');
    const firstHeightMedia = css.indexOf('@media (max-height:');
    expect(firstHeightMedia).toBeGreaterThan(lastWidthMedia);
  });
});
