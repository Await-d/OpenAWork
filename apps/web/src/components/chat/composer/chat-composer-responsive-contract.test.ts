import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TEXTAREA_MAX_HEIGHT_VAR } from './use-composer-textarea-autosize.js';

/**
 * 小屏适配的接线守卫。
 *
 * 这一组断言的都是「删掉 / 改错不会有任何报错，只有真机小屏上才看得出来」的接线：
 * 变量名在 CSS 与 TS 之间对不上、断点改了上限但 `max-height` 没引用变量、
 * 窄屏断点的 padding 简写把安全区覆盖掉。纯文本扫描，不渲染 DOM。
 */
// 路径必须用 dirname + join 拼：`new URL('./x.css', import.meta.url)` 会被 Vite 当成
// 静态资源引用重写成 http(s) 资源 URL，`fileURLToPath` 随后直接抛
// 「The URL must be of scheme file」。
const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'ChatComposer.css'), 'utf8');

/** 取出某个 `@media (...)` 块的正文（到下一个同层 `@media` 或文件结尾）。 */
function readMediaBlock(query: string): string {
  const start = css.indexOf(`@media ${query}`);
  expect(start, `缺少断点 @media ${query}`).toBeGreaterThanOrEqual(0);
  const nextMedia = css.indexOf('\n@media ', start + 1);
  return css.slice(start, nextMedia === -1 ? undefined : nextMedia);
}

describe('composer 小屏适配契约', () => {
  it('textarea 的 max-height 引用变量，而不是写死像素', () => {
    expect(css).toContain('max-height: var(--composer-textarea-max-height)');
    expect(css).toMatch(/--composer-textarea-max-height:\s*280px/);
  });

  it('TS 读取的变量名与 CSS 定义一致', () => {
    // 变量名只存在于两处字符串里，改名不同步不会有任何报错 —— 只会静默回退到兜底值。
    expect(TEXTAREA_MAX_HEIGHT_VAR).toBe('--composer-textarea-max-height');
    expect(css).toContain(`${TEXTAREA_MAX_HEIGHT_VAR}:`);
  });

  it('520px 断点下调高度上限', () => {
    const block = readMediaBlock('(max-width: 520px)');
    expect(block).toMatch(/--composer-textarea-max-height:\s*200px/);
  });

  it('480px 断点存在且进一步收紧宽度受限元素', () => {
    // 480 是 breakpoints.ts 里已登记的档位；新造值会被断点守卫拦下。
    const block = readMediaBlock('(max-width: 480px)');
    expect(block).toContain('.composer-workspace-trigger');
    expect(block).toContain('.composer-toolbar .composer-permission-trigger');
  });

  it('矮视口断点按高度再收一档', () => {
    const block = readMediaBlock('(max-height: 520px)');
    expect(block).toMatch(/--composer-textarea-max-height:\s*140px/);
  });

  it('基线 padding 带上底部安全区', () => {
    expect(css).toContain('env(safe-area-inset-bottom, 0px)');
    expect(css).toContain('env(safe-area-inset-left, 0px)');
    expect(css).toContain('env(safe-area-inset-right, 0px)');
  });

  it('520px 断点的 padding 简写没有丢掉安全区', () => {
    // 这是最容易复发的一处：窄屏断点用简写 padding 收内边距，
    // 一旦漏掉 env()，iPhone 上输入框会重新贴到屏幕边缘。
    const block = readMediaBlock('(max-width: 520px)');
    expect(block).toContain('env(safe-area-inset-bottom, 0px)');
  });

  it('窄屏收敛权限档位时带了 .composer-toolbar 前缀', () => {
    // index.css 里同名规则是 (0,2,0)，只写单类名会被静默压掉（历史上就有一条死规则）。
    const block = readMediaBlock('(max-width: 520px)');
    expect(block).toContain('.composer-toolbar .composer-permission-trigger {');
    expect(block).toContain('.composer-toolbar .composer-permission-trigger__label {');
  });
});
