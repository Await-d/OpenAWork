import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Markdown 渲染的宽度契约（小屏不出现横向滚动条）。
 *
 * 这一组守卫钉住的是**几条改错不会让任何渲染测试失败、只有真机窄屏才看得出来**
 * 的声明。核心只有一条：
 *
 * > 断行必须用 `overflow-wrap: anywhere`，不能只用 `word-break: break-word`。
 *
 * 两者在「能不能断」上接近，但在 **min-content 尺寸计算**上不同：
 * `break-word` 不参与收缩尺寸计算，`anywhere` 参与。这直接决定了
 * `inline-block`（行内代码）与 `min-width: auto` 的 flex / grid 子项会不会按
 * 「整串长路径」撑开——前者仍会撑破容器，后者才会老实收在父宽内。
 *
 * 背景：`.chat-message-content` 上早已有 `word-break: break-word`，于是
 * 「长 URL 会不会撑破」看起来已经被处理过了；实际撑破的是 `inline-block` 的
 * 行内代码与工具栏，那两处根本不看 `word-break`。
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const MESSAGE_CSS = join(HERE, '..', 'message', 'chat-message.css');
const BLOCKS_CSS = join(HERE, 'markdown-blocks.css');

function readCss(path: string): string {
  return readFileSync(path, 'utf8');
}

/** 取出某个选择器的规则体（同名规则多处出现时全部拼接）。 */
function readRule(css: string, selector: string): string {
  const needle = `\n${selector} {`;
  const parts: string[] = [];
  let from = 0;
  for (;;) {
    const at = css.indexOf(needle, from);
    if (at === -1) break;
    const end = css.indexOf('}', at);
    expect(end, `规则 ${selector} 没有闭合`).toBeGreaterThan(at);
    parts.push(css.slice(at, end));
    from = at + needle.length;
  }
  expect(parts.length, `缺少规则 ${selector}`).toBeGreaterThan(0);
  return parts.join('\n');
}

/**
 * 取出「包含某段文本的规则体」。
 *
 * 给多行选择器组用（`:has()` 那组被 Prettier 折成三行，`readRule` 的单行
 * needle 匹配不到）。
 */
function readRuleContaining(css: string, needle: string): string {
  const at = css.indexOf(needle);
  expect(at, `缺少含 ${needle} 的规则`).toBeGreaterThan(-1);
  const open = css.indexOf('{', at);
  const close = css.indexOf('}', open);
  expect(open, `${needle} 所在规则没有起始花括号`).toBeGreaterThan(at);
  expect(close, `${needle} 所在规则没有闭合`).toBeGreaterThan(open);
  return css.slice(at, close);
}

describe('Markdown 容器宽度', () => {
  it('.chat-markdown 收缩而不是按内容撑开', () => {
    const rule = readRule(readCss(MESSAGE_CSS), '.chat-markdown');

    // 列方向 flex 的默认 min-width 是 auto：宿主一旦把它放进 row flex / grid，
    // 整块就会按内容宽度撑开。
    expect(rule).toMatch(/min-width:\s*0;/);
    expect(rule).toMatch(/max-width:\s*100%;/);
  });

  it('.chat-markdown 用 overflow-wrap: anywhere 断行', () => {
    const rule = readRule(readCss(MESSAGE_CSS), '.chat-markdown');

    expect(rule).toMatch(/overflow-wrap:\s*anywhere;/);
    // 只用 break-word 时 min-content 仍是「整串」，inline-block 与
    // min-width:auto 的子项照样撑破——这是本组守卫存在的全部理由。
    expect(rule).not.toMatch(/word-break:\s*break-word;/);
  });

  it('段落显式声明断行（全站最容易出现裸链接的地方）', () => {
    const rule = readRule(readCss(MESSAGE_CSS), '.chat-markdown-p');

    expect(rule).toMatch(/white-space:\s*pre-wrap;/);
    expect(rule).toMatch(/overflow-wrap:\s*anywhere;/);
  });
});

describe('行内代码', () => {
  it('inline-block 必须有宽度上限与强制断行', () => {
    const rule = readRule(readCss(MESSAGE_CSS), '.chat-markdown-inline-code');

    expect(rule).toMatch(/display:\s*inline-block;/);
    // inline-block 的 shrink-to-fit 在内容不可断时直接取 max-content。
    expect(rule).toMatch(/max-width:\s*100%;/);
    expect(rule).toMatch(/overflow-wrap:\s*anywhere;/);
    // 路径 / hash / base64 需要「任意字符间可断」，anywhere 仍会优先在
    // 空格处断，对一整串无空格的长路径不够。
    expect(rule).toMatch(/word-break:\s*break-all;/);
  });
});

describe('代码块', () => {
  it('pre 内部横向滚动，不把容器顶宽', () => {
    const rule = readRule(readCss(MESSAGE_CSS), '.chat-markdown-pre');

    expect(rule).toMatch(/overflow-x:\s*auto;/);
  });

  it('grid 第二列最小值为 0', () => {
    const rule = readRule(readCss(MESSAGE_CSS), '.chat-markdown-code-body');

    expect(rule).toMatch(/grid-template-columns:\s*auto\s+minmax\(0,\s*1fr\);/);
    expect(rule).toMatch(/min-width:\s*0;/);
  });

  it('工具栏允许换行（普通代码块也要，不只是 diagram / table）', () => {
    const rule = readRule(readCss(BLOCKS_CSS), '.chat-markdown-code-toolbar');

    expect(rule).toMatch(/flex-wrap:\s*wrap;/);
    expect(rule).toMatch(/min-width:\s*0;/);
  });

  it('语言标识超长时省略而不是顶宽工具栏', () => {
    const rule = readRule(readCss(BLOCKS_CSS), '.chat-markdown-code-label');

    expect(rule).toMatch(/max-width:\s*100%;/);
    expect(rule).toMatch(/overflow:\s*hidden;/);
    expect(rule).toMatch(/text-overflow:\s*ellipsis;/);
    expect(rule).toMatch(/white-space:\s*nowrap;/);
  });

  it('行数 chip 不被继承来的 anywhere 拆成两行', () => {
    const rule = readRule(readCss(MESSAGE_CSS), '.chat-markdown-code-lines');

    expect(rule).toMatch(/white-space:\s*nowrap;/);
  });
});

describe('表格', () => {
  it('宽表由自己的滚动容器承接，不撑破消息列', () => {
    const rule = readRule(readCss(BLOCKS_CSS), '.chat-markdown-table-wrap');

    expect(rule).toMatch(/overflow:\s*auto;/);
  });

  it('单元格保留自己的 break-word（显式声明胜过继承的 anywhere）', () => {
    // 表格一旦跟着 anywhere 走，min-content 会变小、宽表会从「横滚」退化成
    // 「每列挤成一条」，那是可见的桌面端变化。这里锁住「不被容器值改变」。
    const css = readCss(BLOCKS_CSS);
    expect(css).toMatch(
      /\.chat-markdown-th,\s*\n\.chat-markdown-td \{[^}]*overflow-wrap:\s*break-word;/,
    );
  });
});

describe('数学公式', () => {
  it('含行内公式的块级元素才建立横向滚动容器', () => {
    // 用带前缀的选择器定位，而不是裸 `:has(.katex)`：规则上方的注释里也提到了
    // 这个片段，裸串会从注释开始找 `{`，一路串到 `.katex-display` 的规则体。
    const rule = readRuleContaining(readCss(MESSAGE_CSS), '.chat-markdown-p:has(.katex)');

    expect(rule).toMatch(/overflow-x:\s*auto;/);
    // 段落与两种列表都要覆盖：公式既可能写在段落里，也可能直接写在 li 里。
    expect(rule).toMatch(/\.chat-markdown-p:has\(\.katex\)/);
    expect(rule).toMatch(/\.chat-markdown-ul:has\(\.katex\)/);
    expect(rule).toMatch(/\.chat-markdown-ol:has\(\.katex\)/);
    // 列表项**不能**自己做滚动容器：overflow 裁切到 padding box，会把
    // outside 定位的 ::marker 圆点一起裁掉。
    expect(rule).not.toMatch(/\.chat-markdown-li:has\(\.katex\)/);
  });

  it('.katex 自身不得改成 inline-block 或加 overflow', () => {
    const rule = readRule(readCss(MESSAGE_CSS), '.chat-markdown .katex');

    // 改成 inline-block + overflow 会让 baseline 变成 bottom margin edge
    // （CSS 规范：overflow 非 visible 时），**所有**行内公式相对正文下沉。
    // 为罕见的长公式牺牲常见场景的对齐是错的取舍——这条守卫就是拦这个的。
    expect(rule).not.toMatch(/display:\s*inline-block/);
    expect(rule).not.toMatch(/overflow/);
  });

  it('块级公式保留自己的横向滚动', () => {
    const rule = readRule(readCss(MESSAGE_CSS), '.chat-markdown .katex-display');

    expect(rule).toMatch(/overflow-x:\s*auto;/);
  });
});
