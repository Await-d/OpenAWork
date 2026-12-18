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
// 窄屏模型 / 思考控件的尺寸规则在 index.css（工具条紧凑规格那一节），
// 文字显示策略在 ChatComposer.css。两边必须一起改，所以两边都要钉住。
const indexCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../../../index.css'),
  'utf8',
);
// 优化弹层：高度上限必须留在 CSS（内联做不出 vh → dvh 降级），
// 落地按钮必须留在滚动区之外。两条都只能靠源码扫描拦住。
const optimizeSource = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'ChatComposerOptimize.tsx'),
  'utf8',
);
// 工具条：矮视口档要保持单行，溢出提示由组件写 data-overflowing —— 两侧必须接线。
const toolbarSource = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'ChatComposerToolbar.tsx'),
  'utf8',
);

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

  it('平板 / 笔记本（宽 ≥768 且高 ≤1100）整体高度收一档', () => {
    const block = readMediaBlock('(min-width: 768px) and (max-height: 1100px)');
    // 空态输入区与高度上限同时下调：只改 min-height 时，内容多行仍会顶到 280px。
    expect(block).toMatch(/min-height:\s*56px/);
    expect(block).toMatch(/--composer-textarea-max-height:\s*140px/);
    // 外壳内边距 / 行距必须一起收，否则整框只矮 40px，观感几乎不变。
    expect(block).toContain('.composer-shell');
    expect(block).toContain('.composer-input-area');
    expect(block).toContain('.chat-composer__inner');
    // 常驻字符计数必须让位：它是工具条里最宽的一项，不让位就把工具条挤成两行，
    // 把省下来的高度又吃回去。超限态必须保留（:not 选择器是这条断言的一部分）。
    expect(block).toContain('.composer-character-count:not(.composer-character-count--over-limit)');
  });

  it('矮视口档工具条保持单行，并给溢出留可见提示', () => {
    const block = readMediaBlock('(min-width: 768px) and (max-height: 1100px)');

    // 基类 .composer-toolbar 带 flex-wrap: wrap，左侧组按 max-content 参与换行，
    // 会把「发送 / 停止」挤到第二行 —— 这一档必须显式 nowrap 才真的省下那一行。
    expect(block).toMatch(/\.composer-toolbar\s*\{\s*flex-wrap:\s*nowrap/);
    // nowrap 的代价是溢出按钮被滚出右边缘，而基类把滚动条藏掉了；
    // 溢出时把滚动条还给用户，是唯一的可视提示，必须挂在溢出判据上。
    // 刻意不用 mask 渐隐：快捷提示词面板是 position: fixed 且挂在左侧组内，
    // mask 会连它一起淡掉。
    expect(block).toContain(".composer-toolbar-left[data-overflowing='true']");
    expect(block).toContain('scrollbar-width: thin');
    expect(block).not.toContain('mask-image');
    // 判据来源必须接在组件上，否则渐隐永远不会出现（静默失效）。
    expect(toolbarSource).toContain('useHorizontalOverflow');
    expect(toolbarSource).toContain('data-overflowing');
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

  it('提示词优化弹层的高度上限写在 CSS，且带 dvh + 矮视口兜底', () => {
    // 内联样式重复声明同一属性只保留最后一条，做不出 `vh` → `dvh` 的降级，
    // 所以这两行必须在 index.css。`dvh` 会随移动端地址栏收起/展开变化，`vh` 不会。
    expect(indexCss).toMatch(/\.composer-optimize-popover\s*\{[^}]*max-height:\s*min\(62vh/);
    expect(indexCss).toMatch(/\.composer-optimize-popover\s*\{[^}]*max-height:\s*min\(62dvh/);
    // 矮视口兜底：面板不得顶到视口顶端（否则自身底部被祖先 overflow:hidden 裁掉）。
    expect(indexCss).toMatch(/calc\(100dvh\s*-\s*200px\)/);
    // 源码里不得再出现内联的 vh 高度上限。
    expect(optimizeSource).not.toMatch(/maxHeight:\s*'min\(\d+vh/);
  });

  it('提示词优化弹层的落地按钮位于滚动容器之外', () => {
    // 面板是 flex column + overflow:hidden，固定子项全部 flexShrink:0。
    // 一旦 footer 被移进滚动区（或原文条被移出来），矮视口下按钮就会被从尾部裁掉。
    const bodyAt = optimizeSource.indexOf('data-optimize-candidate-body');
    const footerAt = optimizeSource.indexOf('<CandidateFooter');
    expect(bodyAt).toBeGreaterThanOrEqual(0);
    expect(footerAt).toBeGreaterThan(bodyAt);
    // 原文对照条必须在滚动区内（它高度内容相关，不能算固定 chrome）。
    const originalAt = optimizeSource.indexOf('<OriginalPromptBar');
    expect(originalAt).toBeGreaterThan(bodyAt);
  });

  it('窄屏收敛权限档位时带了 .composer-toolbar 前缀', () => {
    // index.css 里同名规则是 (0,2,0)，只写单类名会被静默压掉（历史上就有一条死规则）。
    const block = readMediaBlock('(max-width: 520px)');
    expect(block).toContain('.composer-toolbar .composer-permission-trigger {');
    expect(block).toContain('.composer-toolbar .composer-permission-trigger__label {');
  });
});

describe('图片附件预览限高（防止大图把输入框顶出视口）', () => {
  it('预览图同时受宽度与高度约束，高度上限走可覆盖的 CSS 变量', () => {
    expect(css).toContain('--composer-image-preview-max-height: 120px');
    expect(css).toMatch(
      /\.composer-image-previews img\s*\{\s*max-height:\s*var\(--composer-image-preview-max-height/,
    );
    // 多图横向滚动，不压缩单张缩略图。
    expect(css).toMatch(/\.composer-image-previews > \*\s*\{\s*flex-shrink:\s*0/);
  });

  it('窄屏 / 矮视口断点逐级收紧预览高度上限', () => {
    // 竖屏大图按宽度等比缩放后可以高达 500px+，会把输入框顶出视口；
    // 这些断点覆盖必须存在，否则小屏上预览高度又回到桌面档的 120px。
    const narrowBlock = readMediaBlock('(max-width: 520px)');
    expect(narrowBlock).toContain('--composer-image-preview-max-height: 96px');
    const compactBlock = readMediaBlock('(max-width: 480px)');
    expect(compactBlock).toContain('--composer-image-preview-max-height: 88px');
    const shortBlock = readMediaBlock('(max-height: 520px)');
    expect(shortBlock).toContain('--composer-image-preview-max-height: 72px');
    const tabletBlock = readMediaBlock('(min-width: 768px) and (max-height: 1100px)');
    expect(tabletBlock).toContain('--composer-image-preview-max-height: 96px');
  });
});

describe('窄屏工具条：模型控件与主操作分列两端', () => {
  it('520 断点让左侧功能组独占一行，并拉开行 / 列间距', () => {
    const block = readMediaBlock('(max-width: 520px)');
    // 第一行只留左侧功能组，第二行才是「执行配置（代理 + 模型 / 思考等级）+ 主操作」。
    expect(block).toMatch(/\.composer-toolbar \.composer-toolbar-left\s*\{\s*flex-basis:\s*100%/);
    // 行距必须 ≥8px：模型按钮的 44px 命中区上下各扩 7px，原来的 4px 行距会让它
    // 压到下一行的停止按钮上，点「思考等级」会误触「停止」。
    expect(block).toMatch(
      /\.chat-composer \.composer-toolbar\s*\{[^}]*row-gap:\s*var\(--spacing-2\)/,
    );
    expect(block).toMatch(
      /\.chat-composer \.composer-toolbar\s*\{[^}]*column-gap:\s*var\(--spacing-2\)/,
    );
  });

  it('窄屏隐藏非超限字符计数，避免把模型与主操作重新挤回上下两行', () => {
    const block = readMediaBlock('(max-width: 520px)');
    expect(block).toContain(
      '.composer-toolbar-right .composer-character-count:not(.composer-character-count--over-limit)',
    );
  });

  it('执行配置组（代理 + 模型控件）独立成组并位于主操作之前', () => {
    const optionsStart = toolbarSource.indexOf('className="composer-toolbar-options"');
    expect(optionsStart).toBeGreaterThanOrEqual(0);
    const rightStart = toolbarSource.indexOf('composer-toolbar-right', optionsStart);
    expect(rightStart).toBeGreaterThan(optionsStart);
    const optionsBlock = toolbarSource.slice(optionsStart, rightStart);
    expect(optionsBlock).toContain('<ComposerAgentChip');
    expect(optionsBlock).toContain('<ChatComposerModelControls');
  });

  it('宽屏同样为模型控件与主操作留出额外间距', () => {
    // 矮视口档会隐藏字符计数，模型设置按钮与发送 / 停止直接相邻：
    // 基类必须给执行配置组留出右外边距，否则两者只剩工具条的 4px gap。
    expect(css).toMatch(/\.composer-toolbar-options\s*\{[^}]*margin-right:\s*var\(--spacing-1\)/);
  });
});

describe('窄屏模型 / 思考控件的可读性与命中区', () => {
  it('520 断点不再把模型按钮的文字整个藏掉', () => {
    // 只剩一个 provider 图标时，用户既看不出当前模型，也认不出这是切换入口 ——
    // 这正是「手机上模型切换很不方便」的直接来源。
    const block = readMediaBlock('(max-width: 520px)');
    expect(block).not.toContain(
      '.composer-model-button__label,\n  .composer-model-button__chevron',
    );
    expect(block).not.toMatch(/\.composer-model-button__label\s*\{\s*display:\s*none/);
    // 箭头可以让位给文字，但文字必须在。
    expect(block).toContain('.composer-model-button__chevron {');
    expect(block).toContain('display: none;');
  });

  it('思考等级在窄屏切到紧凑标签（保留等级、去掉「思考 · 」前缀）', () => {
    const block = readMediaBlock('(max-width: 520px)');
    expect(block).toContain('.composer-toolbar .composer-model-button__label-full {');
    expect(block).toContain('.composer-toolbar .composer-model-button__label-compact {');
    // 紧凑形态默认隐藏，否则桌面端会同时显示两段文字。
    expect(indexCss).toContain('.composer-model-button__label-compact {');
    expect(indexCss).toMatch(/\.composer-model-button__label-compact\s*\{\s*display:\s*none/);
  });

  it('窄屏模型按钮恢复自适应宽度并给出 44px 触摸命中区', () => {
    // 视觉高度只到 30px，靠 ::after 的 -7px 上下扩展补到 44px；
    // 直接画 44px 会让同一行 22px 的审批档位与功能开关整体错位。
    expect(indexCss).toContain('.composer-toolbar .composer-model-button::after {');
    expect(indexCss).toMatch(
      /\.composer-toolbar \.composer-model-button::after\s*\{[^}]*inset:\s*-7px -2px/,
    );
    expect(indexCss).toMatch(/\.composer-toolbar \.composer-model-button\s*\{[^}]*height:\s*30px/);
    // 宽度必须放开：写死 `width: var(--composer-ctl-sm)` 就是「只剩图标」的根源。
    expect(indexCss).toMatch(/\.composer-toolbar \.composer-model-button\s*\{[^}]*width:\s*auto/);
  });

  it('375 档把思考按钮收回 30×30 纯图标，文字宽度让给模型名', () => {
    // 这条规则在 index.css 的工具条尺寸那一节（不在 ChatComposer.css），
    // 所以按整份文本断言，不用 readMediaBlock。
    expect(indexCss).toContain('.composer-toolbar .composer-model-button--settings {');
    expect(indexCss).toMatch(
      /\.composer-toolbar \.composer-model-button--settings \.composer-model-button__label\s*\{\s*display:\s*none/,
    );
  });
});
