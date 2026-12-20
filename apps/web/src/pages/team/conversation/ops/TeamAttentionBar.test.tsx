// @vitest-environment jsdom
/**
 * TeamAttentionBar · 提示可见性契约
 *
 * jsdom 不参与布局计算，这里锁定样式契约（浏览器 QA 负责像素级证明）：
 *  - 标题 flex 1 1 auto + minWidth 0：唯一可无限压缩到省略号的字段
 *  - 提示 flex 0 1 auto + minWidth 120：有下限，不会被标题压成 0 宽
 *  - 超长标题按 ATTENTION_TITLE_MAX_LENGTH 截断，完整原文保留在 title 属性
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ATTENTION_TITLE_MAX_LENGTH, TeamAttentionBar } from './TeamAttentionBar.js';
import { TeamDecisionBar } from './TeamDecisionBar.js';
import attentionBarSource from './TeamAttentionBar.tsx?raw';
import decisionBarSource from './TeamDecisionBar.tsx?raw';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const LONG_TITLE = '失败回传：callback 校验超时，请重试并检查网络代理配置，'.repeat(8);
const HINT = '去「任务 → 待澄清」回答';

describe('TeamAttentionBar', () => {
  it('提示元素带非零 flex 下限，不是纯 flex:1（basis 0）', () => {
    render(<TeamAttentionBar show title={LONG_TITLE} hint={HINT} onJump={vi.fn()} />);

    const hint = screen.getByText(HINT);
    expect(hint.style.flex).toBe('0 1 auto');
    expect(hint.style.minWidth).toBe('120px');
    expect(hint.style.maxWidth).toBe('240px');
  });

  it('标题保留省略号契约并在压缩时让位给提示', () => {
    render(<TeamAttentionBar show title={LONG_TITLE} hint={HINT} onJump={vi.fn()} />);

    // 标签本身已被截断，用 title 属性定位同一个 strong 元素（契约未变）。
    const title = screen.getByTitle(LONG_TITLE);
    expect(title.style.flex).toBe('1 1 auto');
    expect(title.style.minWidth).toBe('0px');
    expect(title.style.overflow).toBe('hidden');
    expect(title.style.textOverflow).toBe('ellipsis');
    expect(title.style.whiteSpace).toBe('nowrap');
  });

  it('超长标题按上限截断，完整原文保留在 title 属性', () => {
    render(<TeamAttentionBar show title={LONG_TITLE} hint={HINT} onJump={vi.fn()} />);

    const title = screen.getByTitle(LONG_TITLE);
    const label = title.textContent ?? '';

    expect(LONG_TITLE.length).toBeGreaterThan(ATTENTION_TITLE_MAX_LENGTH);
    expect(label).toBe(`${LONG_TITLE.slice(0, ATTENTION_TITLE_MAX_LENGTH)}…`);
    expect(label.length).toBe(ATTENTION_TITLE_MAX_LENGTH + 1);
    expect(title.getAttribute('title')).toBe(LONG_TITLE);
  });

  it('不超过上限的标题原样渲染，不加省略号', () => {
    const shortTitle = '失败回传：callback 校验超时';
    render(<TeamAttentionBar show title={shortTitle} hint={HINT} onJump={vi.fn()} />);

    const title = screen.getByTitle(shortTitle);
    expect(title.textContent).toBe(shortTitle);
  });

  it('提示同时渲染 title 属性，截断后仍可悬停查看全文', () => {
    render(<TeamAttentionBar show title={LONG_TITLE} hint={HINT} onJump={vi.fn()} />);

    expect(screen.getByTitle(HINT)).toBe(screen.getByText(HINT));
  });

  it('无提示时只渲染标题且不报错', () => {
    const { container } = render(<TeamAttentionBar show title="只有标题" />);

    expect(screen.getByText('待你处理')).toBeTruthy();
    expect(screen.getByText('只有标题')).toBeTruthy();
    expect(container.querySelector('button')).toBeNull();
  });

  it('show=false 时不渲染', () => {
    const { container } = render(<TeamAttentionBar show={false} title={LONG_TITLE} />);

    expect(container.firstChild).toBeNull();
  });
});

/**
 * 尺寸标尺守卫（台账 TB-025）。
 *
 * `TeamAttentionBar` / `TeamDecisionBar` 残留的标尺外间距与半像素字号已在 2026-12-19 收敛：
 *  - `TeamAttentionBar`：bar 左右 padding `12`、hint / 跳转按钮字号 `10`、计数徽标左右 padding `4`；
 *  - `TeamDecisionBar`：bar gap `8` / 左右 padding `12`、标签右间距 `4`、chip 左右 padding `8` / 字号 `10`；
 *  - 源文件内 `gap` / `padding` / `margin*` 数值一律落在 4/8/12/16/20/24/32/48 标尺集合内，字号无小数。
 */
const ALLOWED_SPACING_PX = new Set([0, 4, 8, 12, 16, 20, 24, 32, 48]);

function collectOffScaleSpacing(source: string): string[] {
  const pattern = /^\s*(?:gap|padding(?:[A-Z]\w*)?|margin\w*):\s*(?:'([^']+)'|(\d+))/gm;
  const offenders: string[] = [];
  for (const match of source.matchAll(pattern)) {
    const rawValue = match[1] ?? match[2] ?? '';
    for (const digits of rawValue.matchAll(/\d+/g)) {
      if (!ALLOWED_SPACING_PX.has(Number(digits[0]))) {
        offenders.push(match[0].trim());
      }
    }
  }
  return offenders;
}

describe('TeamAttentionBar · 尺寸标尺（TB-025）', () => {
  it('TeamAttentionBar 渲染态间距与字号落在标尺上', () => {
    render(<TeamAttentionBar show title={LONG_TITLE} hint={HINT} count={3} onJump={vi.fn()} />);

    const bar = screen.getByText('待你处理').parentElement as HTMLElement;
    const count = screen.getByText('3');
    const hint = screen.getByText(HINT);
    const jumpButton = screen.getByRole('button', { name: '查看' });

    expect(bar.style.paddingLeft).toBe('12px');
    expect(bar.style.paddingRight).toBe('12px');
    expect(count.style.paddingLeft).toBe('4px');
    expect(count.style.paddingRight).toBe('4px');
    expect(hint.style.fontSize).toBe('10px');
    expect(jumpButton.style.fontSize).toBe('10px');
  });

  it('TeamDecisionBar 渲染态间距与字号落在标尺上', () => {
    render(
      <TeamDecisionBar
        decisions={[
          { id: 'd1', label: '使用 localhost 回调' },
          { id: 'd2', label: '导出 Markdown 格式' },
        ]}
        onRemove={vi.fn()}
      />,
    );

    const label = screen.getByText('已确认');
    const bar = label.parentElement as HTMLElement;
    const chip = screen.getByText('使用 localhost 回调').parentElement as HTMLElement;

    expect(bar.style.gap).toBe('8px');
    expect(bar.style.paddingLeft).toBe('12px');
    expect(bar.style.paddingRight).toBe('12px');
    expect(label.style.marginRight).toBe('4px');
    expect(chip.style.paddingLeft).toBe('8px');
    expect(chip.style.paddingRight).toBe('8px');
    expect(chip.style.fontSize).toBe('10px');
  });

  it('双源文件不残留标尺外间距与半像素字号', () => {
    expect(collectOffScaleSpacing(attentionBarSource)).toEqual([]);
    expect(collectOffScaleSpacing(decisionBarSource)).toEqual([]);
    for (const source of [attentionBarSource, decisionBarSource]) {
      expect(source).not.toMatch(/fontSize:\s*\d+\.\d+/);
    }
    expect(attentionBarSource).toMatch(/padding:\s*'0 12px'/);
    expect(attentionBarSource).toMatch(/padding:\s*'0 4px'/);
    expect(decisionBarSource).toMatch(/gap:\s*8/);
    expect(decisionBarSource).toMatch(/padding:\s*'0 12px'/);
    expect(decisionBarSource).toMatch(/marginRight:\s*4/);
    expect(decisionBarSource).toMatch(/padding:\s*'0 8px'/);
  });
});

/**
 * 移除按钮交互态守卫（台账 TB-026）。
 *
 * 「已确认」chip 的 × 按钮此前只有内联 style 且写死 `background: 'transparent'` ——
 * 内联优先级会压掉 `.team-v2-root button:not(.team-v2-control):hover` 与
 * `.team-v2-control:hover` 的底色规则，悬停时 `backgroundColor` 恒为透明。
 * 本轮套共享类 `team-v2-control team-v2-control--transparent` 并删除内联 background，
 * 不改尺寸 / 字号 / 颜色。
 *
 * jsdom 不参与 CSS 伪类求值与布局，这里锁住：渲染态挂类 / 无内联 background / 点击透传，
 * 以及源文件与共享 CSS 规则的存在性；真实伪类求值由当日 Chromium 验收覆盖。
 */
describe('TeamDecisionBar · 移除按钮交互态（TB-026）', () => {
  it('移除按钮走 team-v2-control 共享类、无内联 background，点击透传 id', () => {
    const onRemove = vi.fn();
    render(
      <TeamDecisionBar
        decisions={[
          { id: 'd1', label: '使用 localhost 回调' },
          { id: 'd2', label: '导出 Markdown 格式' },
        ]}
        onRemove={onRemove}
      />,
    );

    const button = screen.getByRole('button', { name: '移除 导出 Markdown 格式' });
    expect(button.className).toBe('team-v2-control team-v2-control--transparent');
    expect(button.style.background).toBe('');
    expect(button.getAttribute('type')).toBe('button');

    fireEvent.click(button);
    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(onRemove).toHaveBeenCalledWith('d2');
  });

  it('源文件守卫：按钮挂共享类、REMOVE_BTN_STYLE 无内联 background；共享 CSS 规则仍在', () => {
    const buttonBlock = /<button[\s\S]*?<\/button>/.exec(decisionBarSource)?.[0] ?? '';
    expect(buttonBlock).toContain('className="team-v2-control team-v2-control--transparent"');
    expect(buttonBlock).not.toMatch(/background\s*:/);

    const removeStyleStart = decisionBarSource.indexOf('const REMOVE_BTN_STYLE');
    const removeStyleEnd = decisionBarSource.indexOf('};', removeStyleStart);
    expect(removeStyleStart).toBeGreaterThan(-1);
    expect(removeStyleEnd).toBeGreaterThan(removeStyleStart);
    const removeStyleBlock = decisionBarSource.slice(removeStyleStart, removeStyleEnd);
    expect(removeStyleBlock).not.toMatch(/background\s*:/);

    const teamRuntimeCss = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../../runtime/styles/team-runtime.css'),
      'utf8',
    );
    expect(teamRuntimeCss).toContain('.team-v2-control--transparent {');
    expect(teamRuntimeCss).toContain('.team-v2-control:hover:not(:disabled)');
    expect(teamRuntimeCss).toContain('.team-v2-control:active:not(:disabled)');
    expect(teamRuntimeCss).toContain('.team-v2-control:focus-visible');
  });
});
