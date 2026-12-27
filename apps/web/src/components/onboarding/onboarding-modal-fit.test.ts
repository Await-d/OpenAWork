import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 引导弹窗的视口适配契约。
 *
 * 引导弹窗是全屏遮罩 + 居中卡片：小屏（尤其带浏览器工具栏的 375×600）上内容会超过视口。
 * 卡片必须有高度上限且可滚动、遮罩也必须可滚动（auto margin 居中，内容高于视口时
 * auto margin 归零、卡片回到顶部），否则上下被裁、关闭按钮可能点不到。
 * 这些规则改错不会有编译报错，只能靠源码扫描守住。
 */
const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../index.css'), 'utf8');

function readRule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `缺少规则 ${selector}`).toBeGreaterThanOrEqual(0);
  const end = css.indexOf('}', start);
  return css.slice(start, end + 1);
}

describe('引导弹窗视口适配契约', () => {
  it('遮罩可整体滚动，卡片有高度上限并带 vh → dvh 回落', () => {
    const overlay = readRule('.onboarding-overlay');
    expect(overlay).toMatch(/overflow-y:\s*auto/);
    expect(overlay).toMatch(/overscroll-behavior:\s*contain/);
    expect(overlay).toMatch(/flex-direction:\s*column/);

    const modal = readRule('.onboarding-modal');
    expect(modal).toMatch(/max-height:\s*calc\(100vh - 48px\)/);
    expect(modal).toMatch(/max-height:\s*calc\(100dvh - 48px\)/);
    expect(modal).toMatch(/overflow-y:\s*auto/);
    expect(modal).toMatch(/margin:\s*auto/);
  });

  it('小屏断点下高度上限随 padding 收紧', () => {
    const small = css.slice(css.indexOf('@media (max-width: 480px)'));
    expect(small).toMatch(/max-height:\s*calc\(100vh - 32px\)/);
    expect(small).toMatch(/max-height:\s*calc\(100dvh - 32px\)/);
  });
});
