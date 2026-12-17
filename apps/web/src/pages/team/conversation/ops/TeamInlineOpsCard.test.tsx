// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { TeamInlineOpsCard } from './TeamInlineOpsCard.js';
import type { TeamInlineOpsCardProps } from './TeamInlineOpsCard.js';
import cardSource from './TeamInlineOpsCard.tsx?raw';

afterEach(() => cleanup());

function createProps(overrides?: Partial<TeamInlineOpsCardProps>): TeamInlineOpsCardProps {
  return {
    tone: 'progress',
    title: '部署进行中',
    ...overrides,
  };
}

describe('TeamInlineOpsCard', () => {
  it('渲染标题', () => {
    render(<TeamInlineOpsCard {...createProps()} />);
    expect(screen.getByText('部署进行中')).toBeTruthy();
  });

  it('渲染 body 文本', () => {
    render(<TeamInlineOpsCard {...createProps({ body: '正在构建前端产物' })} />);
    expect(screen.getByText('正在构建前端产物')).toBeTruthy();
  });

  it('渲染 timeLabel', () => {
    render(<TeamInlineOpsCard {...createProps({ timeLabel: '2m 30s' })} />);
    expect(screen.getByText('2m 30s')).toBeTruthy();
  });

  it('渲染 code 区块', () => {
    render(<TeamInlineOpsCard {...createProps({ code: 'exit code 1' })} />);
    expect(screen.getByText('exit code 1')).toBeTruthy();
  });

  it('渲染 doneNote', () => {
    render(<TeamInlineOpsCard {...createProps({ tone: 'done', doneNote: '已完成' })} />);
    expect(screen.getByText('已完成')).toBeTruthy();
  });

  it('点击 action 按钮触发 onClick', () => {
    const onClick = vi.fn();
    render(
      <TeamInlineOpsCard
        {...createProps({
          actions: [{ id: 'retry', label: '重试', onClick }],
        })}
      />,
    );
    fireEvent.click(screen.getByText('重试'));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('点击 artifact 按钮触发 onClick', () => {
    const onClick = vi.fn();
    render(
      <TeamInlineOpsCard
        {...createProps({
          artifacts: [{ id: 'log', label: '查看日志', onClick }],
        })}
      />,
    );
    fireEvent.click(screen.getByText('查看日志'));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('无 actions / artifacts 时不渲染按钮区', () => {
    const { container } = render(<TeamInlineOpsCard {...createProps()} />);
    const buttons = container.querySelectorAll('button');
    expect(buttons.length).toBe(0);
  });
});

/**
 * 状态色 token 守卫（台账 TB-021）。
 *
 * 这一组的价值不在「重复断言渲染结果」，而在锁住一个**曾经静默失效**的事实：
 * 四档 tone 的色条原先引用的是仓库里根本不存在的自定义属性名，于是 `var()` 的兜底值
 * 永远生效 —— 那四个颜色实际是硬编码的，换主题纹丝不动，而 typecheck 与单测全绿。
 *
 * 三道断言：
 *  ① 每档 tone 的色条引用的是**真实存在**的 token（名字见 `apps/web/src/index.css`，
 *     36 个主题块逐块定义）；
 *  ② danger 按钮与 doneNote 同样不落在伪 token 上；
 *  ③ 源文件里既不再出现那族伪 token，也不保留任何 hex 兜底 —— 兜底会让下一次 token
 *     改名重新静默失效，这条断言会在「改回兜底」的当下就报红。
 *
 * 「颜色真的随主题变」属 CSS 求值，jsdom 不做；由当日方案文档里的 Chromium 截图验收覆盖。
 * 这里只断言「引用了哪个属性名」。
 */
const HEX_COLOR_PATTERN = /#[0-9a-fA-F]{3,8}\b/;

/** 卡片结构固定为 `card > 色条`, 色条是第一个子元素。 */
function readColorBarStyle(container: HTMLElement): string {
  const card = container.firstElementChild;
  const bar = card?.firstElementChild;
  return bar?.getAttribute('style') ?? '';
}

describe('TeamInlineOpsCard · 状态色 token', () => {
  it.each([
    ['progress', '--info'],
    ['block', '--warning'],
    ['fail', '--danger'],
    ['done', '--success'],
  ] as const)('tone=%s 的色条走真实 token %s', (tone, token) => {
    const { container } = render(<TeamInlineOpsCard {...createProps({ tone })} />);
    const barStyle = readColorBarStyle(container);
    expect(barStyle).toContain(`var(${token})`);
    expect(barStyle).not.toMatch(HEX_COLOR_PATTERN);
  });

  it('danger 按钮走 --danger，不带 hex 兜底', () => {
    render(
      <TeamInlineOpsCard
        {...createProps({ actions: [{ id: 'close', label: '关闭失败项', variant: 'danger' }] })}
      />,
    );
    const buttonStyle = screen.getByText('关闭失败项').getAttribute('style') ?? '';
    expect(buttonStyle).toContain('var(--danger)');
    expect(buttonStyle).not.toMatch(HEX_COLOR_PATTERN);
  });

  it('doneNote 走 --success，不带 hex 兜底', () => {
    render(<TeamInlineOpsCard {...createProps({ tone: 'done', doneNote: '已完成' })} />);
    const noteStyle = screen.getByText('已完成').getAttribute('style') ?? '';
    expect(noteStyle).toContain('var(--success)');
    expect(noteStyle).not.toMatch(HEX_COLOR_PATTERN);
  });

  it('源文件不再出现不存在的状态色 token，也不保留 hex 兜底', () => {
    expect(cardSource).not.toMatch(/--color-/);
    expect(cardSource).not.toMatch(HEX_COLOR_PATTERN);
  });
});

/**
 * 尺寸标尺守卫（台账 TB-023）。
 *
 * TB-021 只收敛了颜色；本组锁住随后补齐的尺寸规范：
 *  - 卡片内边距 `'7px 10px 7px 8px'` → `'8px 12px'`，头部行 `gap: 6` → `8`；
 *  - 半像素字号（标题 `11.5` / 五处 `10.5`）全部收敛为整数档（`12` / `10`）；
 *  - 状态色条 `width: 3` 是描边宽，不参与间距标尺，必须在常量处留注释说明。
 * 判据同台账：grep 零命中 + 渲染态样式断言 + 真实浏览器三视口验收（见当日方案）。
 */
describe('TeamInlineOpsCard · 尺寸标尺', () => {
  it('渲染态间距与字号落在标尺上', () => {
    const { container } = render(
      <TeamInlineOpsCard
        {...createProps({
          body: '正在构建前端产物',
          timeLabel: '2m 30s',
          code: 'exit code 1',
          doneNote: '已完成',
          actions: [{ id: 'retry', label: '重试', variant: 'ghost' }],
          artifacts: [{ id: 'log', label: '查看日志' }],
        })}
      />,
    );

    const card = container.firstElementChild as HTMLElement;
    const bodyWrap = card.children[1] as HTMLElement;
    const headerRow = bodyWrap.children[0] as HTMLElement;
    const title = headerRow.children[0] as HTMLElement;
    const codeBlock = bodyWrap.querySelector('pre') as HTMLElement;
    const buttons = [...bodyWrap.querySelectorAll('button')];
    const doneNote = screen.getByText('已完成');

    expect(bodyWrap.getAttribute('style')).toMatch(/padding:\s*8px 12px/);
    expect(headerRow.getAttribute('style')).toMatch(/gap:\s*8px/);
    expect(title.getAttribute('style')).toMatch(/font-size:\s*12px/);
    expect(codeBlock.getAttribute('style')).toMatch(/font-size:\s*10px/);
    expect(doneNote.getAttribute('style')).toMatch(/font-size:\s*10px/);
    expect(buttons.length).toBe(2);
    for (const button of buttons) {
      expect(button.getAttribute('style')).toMatch(/font-size:\s*10px/);
    }
  });

  it('源文件不再残留标尺外间距与半像素字号', () => {
    expect(cardSource).not.toMatch(/gap:\s*6\b/);
    expect(cardSource).not.toMatch(/padding:\s*'7px/);
    expect(cardSource).not.toMatch(/fontSize:\s*\d+\.\d+/);
    expect(cardSource).toMatch(/不参与 4\/8\/12\/16\/20\/24\/32\/48 间距标尺/);
  });
});
