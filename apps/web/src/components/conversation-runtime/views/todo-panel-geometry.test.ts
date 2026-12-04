import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  TODO_PANEL_ANCHOR_GAP,
  TODO_PANEL_COMPACT_MAX_WIDTH,
  TODO_PANEL_ROOMY_MIN_WIDTH,
  TODO_PANEL_VIEWPORT_MARGIN,
  resolveTodoPanelPlacement,
} from './todo-panel-geometry.js';

/**
 * 待办浮层定位的回归。
 *
 * 这一组用例保护的核心只有一条：**紧凑档下浮层的左边缘永远不越出视口**。
 * 改造前只算 `right`（右对齐到按钮），宽度交给 CSS 的 `max-content`，两者各管
 * 一边、谁都不管左边缘 —— 375px 屏上右 pill 占掉约 90px，`right` 被算成 98，
 * 而宽度是 351，左边缘落到 -74px，半个面板在屏幕外。这类缺陷在 jsdom 里测不出来
 * （不做布局），所以把几何算成纯函数、直接断言数值。
 */

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');

function readSource(relativePath: string): string {
  return readFileSync(join(SRC_ROOT, relativePath), 'utf8');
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

describe('resolveTodoPanelPlacement · 紧凑档（≤1179px）', () => {
  it('375px：右对齐被夹到「左边缘恰好落在边距上」', () => {
    // 按钮右侧还有终端 / 会话面板 / 右面板三个按钮，合计约 90px。
    const placement = resolveTodoPanelPlacement({
      anchorRect: { bottom: 40, right: 277 },
      viewportWidth: 375,
      viewportHeight: 667,
      density: 'compact',
    });

    expect(placement.width).toBe(TODO_PANEL_COMPACT_MAX_WIDTH);
    expect(placement.right).toBe(27);
    // 左边缘 = 375 - 27 - 340 = 8，正好是边距。
    expect(375 - placement.right - (placement.width ?? 0)).toBe(TODO_PANEL_VIEWPORT_MARGIN);
  });

  it('320px：宽度先按可用空间收窄，再夹 right', () => {
    const placement = resolveTodoPanelPlacement({
      anchorRect: { bottom: 40, right: 222 },
      viewportWidth: 320,
      viewportHeight: 568,
      density: 'compact',
    });

    expect(placement.width).toBe(320 - TODO_PANEL_VIEWPORT_MARGIN * 2);
    expect(placement.right).toBe(TODO_PANEL_VIEWPORT_MARGIN);
    expect(320 - placement.right - (placement.width ?? 0)).toBe(TODO_PANEL_VIEWPORT_MARGIN);
  });

  it('768px 平板：空间够，保持贴按钮右对齐', () => {
    const placement = resolveTodoPanelPlacement({
      anchorRect: { bottom: 40, right: 670 },
      viewportWidth: 768,
      viewportHeight: 1024,
      density: 'compact',
    });

    expect(placement.width).toBe(TODO_PANEL_COMPACT_MAX_WIDTH);
    // 98 = 768 - 670，即按钮到视口右沿的距离，不被夹。
    expect(placement.right).toBe(98);
  });

  it('平板档宽度收窄到 340，明显小于改造前的 440', () => {
    const placement = resolveTodoPanelPlacement({
      anchorRect: { bottom: 40, right: 1081 },
      viewportWidth: 1179,
      viewportHeight: 800,
      density: 'compact',
    });

    expect(placement.width).toBe(TODO_PANEL_COMPACT_MAX_WIDTH);
    // 1179 上占屏 29%，改造前 max-content 会撑到 440（37%）。
    expect((placement.width ?? 0) / 1179).toBeLessThan(0.3);
  });

  it('按钮被滚出视口右侧时退化为右边距，不会算出负宽度', () => {
    const placement = resolveTodoPanelPlacement({
      anchorRect: { bottom: 40, right: 1200 },
      viewportWidth: 375,
      viewportHeight: 667,
      density: 'compact',
    });

    expect(placement.right).toBe(TODO_PANEL_VIEWPORT_MARGIN);
    expect(placement.width).toBeGreaterThan(0);
  });
});

describe('resolveTodoPanelPlacement · 宽松档（≥1180px）', () => {
  it('宽度交给 CSS，JS 只给 right', () => {
    const placement = resolveTodoPanelPlacement({
      anchorRect: { bottom: 40, right: 1082 },
      viewportWidth: 1180,
      viewportHeight: 800,
      density: 'roomy',
    });

    // null 而不是 0：调用方据此决定不写内联 width，`max-content` 才能生效。
    expect(placement.width).toBeNull();
    expect(placement.right).toBe(98);
  });

  it('视口极窄时 right 仍保证至少放得下最小宽度', () => {
    const placement = resolveTodoPanelPlacement({
      anchorRect: { bottom: 40, right: 300 },
      viewportWidth: 200,
      viewportHeight: 600,
      density: 'roomy',
    });

    // 200 - 8 - 320 为负 → 上界退化为 margin。
    expect(placement.right).toBe(TODO_PANEL_VIEWPORT_MARGIN);
    expect(TODO_PANEL_ROOMY_MIN_WIDTH).toBe(320);
  });
});

describe('resolveTodoPanelPlacement · 竖直方向', () => {
  it('贴在按钮下方，间隔为 ANCHOR_GAP', () => {
    const placement = resolveTodoPanelPlacement({
      anchorRect: { bottom: 40, right: 277 },
      viewportWidth: 375,
      viewportHeight: 667,
      density: 'compact',
    });

    expect(placement.top).toBe(40 + TODO_PANEL_ANCHOR_GAP);
  });

  it('按钮被滚出视口上沿时夹到上边距', () => {
    const placement = resolveTodoPanelPlacement({
      anchorRect: { bottom: -100, right: 277 },
      viewportWidth: 375,
      viewportHeight: 667,
      density: 'compact',
    });

    expect(placement.top).toBe(TODO_PANEL_VIEWPORT_MARGIN);
  });

  it('极矮视口（横屏 / 软键盘）不会让浮层从视口外开始', () => {
    const placement = resolveTodoPanelPlacement({
      anchorRect: { bottom: 200, right: 277 },
      viewportWidth: 667,
      viewportHeight: 60,
      density: 'compact',
    });

    expect(placement.top).toBe(60 - TODO_PANEL_VIEWPORT_MARGIN);
  });
});

describe('resolveTodoPanelPlacement · 不变量', () => {
  const widths = [240, 280, 320, 360, 375, 414, 480, 600, 640, 768, 900, 1024, 1100, 1179];
  /** 三种按钮位置：贴视口右沿、右 pill 之后（常见）、偏左。 */
  const anchorRightOffsets = [8, 98, 240];

  it('紧凑档左边缘恒不越出视口', () => {
    const offenders: string[] = [];
    for (const viewportWidth of widths) {
      for (const offset of anchorRightOffsets) {
        const placement = resolveTodoPanelPlacement({
          anchorRect: { bottom: 40, right: viewportWidth - offset },
          viewportWidth,
          viewportHeight: 700,
          density: 'compact',
        });
        const width = placement.width ?? 0;
        const leftEdge = viewportWidth - placement.right - width;
        if (leftEdge < TODO_PANEL_VIEWPORT_MARGIN) {
          offenders.push(`vw=${viewportWidth} offset=${offset} → leftEdge=${leftEdge}`);
        }
        if (placement.right < TODO_PANEL_VIEWPORT_MARGIN) {
          offenders.push(`vw=${viewportWidth} offset=${offset} → right=${placement.right}`);
        }
        if (width > viewportWidth - TODO_PANEL_VIEWPORT_MARGIN * 2) {
          offenders.push(`vw=${viewportWidth} offset=${offset} → width=${width}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('宽松档 right 恒不小于边距', () => {
    const offenders: string[] = [];
    for (const viewportWidth of [1180, 1280, 1440, 1920]) {
      for (const offset of anchorRightOffsets) {
        const placement = resolveTodoPanelPlacement({
          anchorRect: { bottom: 40, right: viewportWidth - offset },
          viewportWidth,
          viewportHeight: 900,
          density: 'roomy',
        });
        if (placement.right < TODO_PANEL_VIEWPORT_MARGIN) {
          offenders.push(`vw=${viewportWidth} offset=${offset} → right=${placement.right}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('接线守卫', () => {
  it('ChatTopBar 按视口宽度算 density 并传给浮层', () => {
    const source = readSource('components/chat/session/ChatTopBar.tsx');

    expect(source).toMatch(/useMediaQuery\(MEDIA\.belowDesktop\)/);
    expect(source).toMatch(/density=\{todoDensity\}/);
  });

  it('浮层把 density 落到 data-density 上', () => {
    const source = readSource('components/conversation-runtime/views/todo-bar.tsx');

    expect(source).toMatch(/data-density=\{editorMode === undefined \? density : undefined\}/);
    // 首帧必须是 layout effect：`useEffect` 会让浮层先以 absolute 画一帧、
    // 被 ChatTopBar 的 overflow:hidden 裁掉。
    expect(source).toMatch(/useLayoutEffect\(\(\) => \{/);
    expect(source).not.toMatch(/setFixedPosition/);
  });

  it('紧凑档 CSS 清掉宽松档的内容宽度约束', () => {
    const css = readSource('components/chat/message/chat-message.css');

    const compact = readRule(
      css,
      ".chat-todo-floating-panel[data-anchor='topbar'][data-density='compact']",
    );
    // 这三条缺一：内联 width 虽胜出，但 min-width / max-width 仍参与约束，
    // 窄屏上会把左边缘推成负数。
    expect(compact).toMatch(/min-width:\s*0;/);
    expect(compact).toMatch(/max-width:\s*none;/);
    expect(compact).toMatch(/width:\s*auto;/);

    // 基础规则不得再携带内容宽度：那会与内联 width 打架。
    const base = readRule(css, ".chat-todo-floating-panel[data-anchor='topbar']");
    expect(base).not.toMatch(/width:\s*max-content/);
    expect(base).not.toMatch(/min-width:\s*320px/);
  });

  it('宽松档仍按内容宽度展开（桌面端零回归）', () => {
    const css = readSource('components/chat/message/chat-message.css');
    const roomy = readRule(
      css,
      ".chat-todo-floating-panel[data-anchor='topbar'][data-density='roomy']",
    );

    expect(roomy).toMatch(/width:\s*max-content;/);
    expect(roomy).toMatch(/min-width:\s*320px;/);
    expect(roomy).toMatch(/max-width:\s*min\(440px,\s*calc\(100vw - 24px\)\);/);
  });

  it('高度跟随 top，横屏 / 软键盘下不越出视口底部', () => {
    const css = readSource('components/chat/message/chat-message.css');
    const base = readRule(css, ".chat-todo-floating-panel[data-anchor='topbar']");

    expect(base).toMatch(/calc\(100dvh - var\(--todo-panel-top, 0px\) - 8px\)/);
  });
});
