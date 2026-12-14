import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 移动端底部面板的安全区接线守卫。
 *
 * 这一组断言的都是「删掉 / 改错不会有任何报错，只有在 iPhone 真机上才看得出来」
 * 的接线：底部条不扣安全区时，home indicator 会盖住 48px 里的约 34px，右侧
 * 「关闭」按钮只剩十几像素可点——现场表现就是「面板打开了关不掉」，而桌面
 * 浏览器和单元测试里一切正常。
 *
 * 纯文本扫描，不渲染 DOM（与 `chat-composer-responsive-contract.test.ts` 同构）。
 */
// 路径必须用 dirname + join 拼：`new URL('./x.css', import.meta.url)` 会被 Vite 当成
// 静态资源引用重写成 http(s) 资源 URL，`fileURLToPath` 随后直接抛
// 「The URL must be of scheme file」。
const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'FusionMobileBottomPanel.css'),
  'utf8',
);

/**
 * 取出某个类选择器的规则体。
 *
 * 用带空格的 `${selector} {` 精确匹配，避免 `.fusion-mobile-bottom__sheet`
 * 误命中 `.fusion-mobile-bottom__sheet-content` 这类前缀相同的兄弟规则。
 */
function readRule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `缺少规则 ${selector}`).toBeGreaterThanOrEqual(0);
  const end = css.indexOf('\n}', start);
  expect(end, `规则 ${selector} 未闭合`).toBeGreaterThan(start);
  return css.slice(start, end);
}

describe('Fusion 移动端底部面板安全区契约', () => {
  it('底部 tab 条把安全区算进高度', () => {
    const strip = readRule('.fusion-mobile-bottom__strip');
    // 只写 `height: 48px` 会让 home indicator 吃掉大部分可点区域。
    expect(strip).toContain('height: calc(48px + env(safe-area-inset-bottom, 0px))');
  });

  it('底部 tab 条用 padding-bottom 把内容顶到安全区之上', () => {
    const strip = readRule('.fusion-mobile-bottom__strip');
    expect(strip).toContain('padding-bottom: env(safe-area-inset-bottom, 0px)');
    // 简写必须保持「上下 0 / 左右变量」：一旦有人把安全区写进 `padding` 简写，
    // 后面那条 `padding-bottom` 的语义就变得依赖书写顺序，极易被后续改动静默抹掉。
    expect(strip).toMatch(/padding:\s*0 var\(--spacing-3\);/);
    expect(strip).not.toMatch(/padding:[^;]*env\(/);
  });

  it('抽屉 bottom 与底部条高度同步扣除安全区', () => {
    const sheet = readRule('.fusion-mobile-bottom__sheet');
    expect(sheet).toContain('bottom: calc(48px + env(safe-area-inset-bottom, 0px))');
    // 硬编码 48px 会让抽屉压在底部条的安全区留白上，把 tab 内容顶出屏幕。
    expect(sheet).not.toMatch(/bottom:\s*48px;/);
  });

  it('抽屉高度上限也扣除安全区', () => {
    const sheet = readRule('.fusion-mobile-bottom__sheet');
    expect(sheet).toMatch(
      /max-height:\s*calc\(100dvh - 96px - env\(safe-area-inset-bottom, 0px\)\)/,
    );
  });
});
