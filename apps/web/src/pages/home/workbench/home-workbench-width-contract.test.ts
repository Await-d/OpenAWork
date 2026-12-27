import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 工作台首页的窄容器适配契约。
 *
 * `.wb-canvas` 是 `container-type: inline-size` 容器，**容器宽度 ≠ 视口宽度**：
 * 融合布局在 641–1179 是 64px Rail + 行内 Panel（288–364px）占位，641px 视口下
 * 画布内容宽只剩 ~190px。只靠 `@media (max-width: 560px)` 的筛选区规则命中不了
 * 这一档，四颗筛选按钮（最小内容宽 ~289px）会把 `.wb-scroll` 撑出横向滚动条。
 * 所以筛选控件必须按**容器宽度**折叠，这里用源码扫描钉住这三条。
 */
const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'home-workbench.css'),
  'utf8',
);

/** 取出某个 `@container wb-canvas (...)` 块的正文（到下一个同层 `@container` 或文件结尾）。 */
function readContainerBlock(query: string): string {
  const start = css.indexOf(`@container wb-canvas ${query}`);
  expect(start, `缺少容器查询 @container wb-canvas ${query}`).toBeGreaterThanOrEqual(0);
  const next = css.indexOf('\n@container ', start + 1);
  return css.slice(start, next === -1 ? undefined : next);
}

describe('工作台首页窄容器适配契约', () => {
  it('.wb-canvas 是具名 inline-size 容器', () => {
    const start = css.indexOf('.wb-canvas {');
    expect(start).toBeGreaterThanOrEqual(0);
    const block = css.slice(start, css.indexOf('}', start) + 1);
    expect(block).toMatch(/container-type:\s*inline-size/);
    expect(block).toMatch(/container-name:\s*wb-canvas/);
  });

  it('窄容器（≤440px）下筛选区铺满：控件换行、筛选条铺满、下拉框铺满', () => {
    const block = readContainerBlock('(max-width: 440px)');
    expect(block).toMatch(/\.wb-controls\s*\{[^}]*width:\s*100%/);
    expect(block).toMatch(/\.wb-filter-tabs\s*\{[^}]*width:\s*100%/);
    expect(block).toMatch(/\.wb-filter-btn\s*\{[^}]*flex:\s*1\b/);
    expect(block).toMatch(
      /\.wb-project-filter,\s*\.wb-project-filter select\s*\{[^}]*width:\s*100%/,
    );
    expect(block).toMatch(/\.wb-project-filter select\s*\{[^}]*max-width:\s*none/);
  });

  it('极窄容器（≤300px）下筛选按钮折成两行两列', () => {
    const block = readContainerBlock('(max-width: 300px)');
    expect(block).toMatch(/\.wb-filter-tabs\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(block).toMatch(/\.wb-filter-btn\s*\{[^}]*flex:\s*1 1 40%/);
  });

  it('容器查询位于基础规则之后（同特异性下靠后者生效）', () => {
    const baseControls = css.indexOf('.wb-controls {');
    const containerControls = css.indexOf('@container wb-canvas (max-width: 440px)');
    expect(containerControls).toBeGreaterThan(baseControls);
  });
});
