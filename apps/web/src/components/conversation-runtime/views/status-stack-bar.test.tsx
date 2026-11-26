// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

import { StatusStackBar } from './status-stack-bar.js';
import { STATUS_STACK_CARD_STYLE, STATUS_STACK_TONES } from './status-stack-tone.js';

const TEST_ID = 'status-stack-bar-under-test';
const DELAY_MS = 200;

function renderBar(overrides: { tone?: 'accent' | 'warning' } = {}): void {
  render(
    <StatusStackBar
      testId={TEST_ID}
      active
      label="正在获取最新内容…"
      tone={overrides.tone ?? 'accent'}
      delayMs={DELAY_MS}
    />,
  );
}

function expand(): void {
  act(() => {
    vi.advanceTimersByTime(DELAY_MS);
  });
}

/** 卡片层是唯一承载形态的一层（外层只管高度过渡、中间层只管留白）。 */
function getCard(): HTMLElement {
  const card = screen.getByTestId(TEST_ID).querySelector('[data-part="card"]');
  if (!(card instanceof HTMLElement)) throw new Error('缺少卡片层');
  return card;
}

describe('StatusStackBar', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('形态取自共享卡片框架（860 上限宽度 + 圆角 token），不另写一套几何', () => {
    renderBar();
    expand();

    const card = getCard();
    expect(card.style.maxWidth).toBe(`${STATUS_STACK_CARD_STYLE.maxWidth}px`);
    expect(card.style.borderRadius).toBe('var(--radius-md)');
  });

  it('tone 决定底色 / 描边 / 圆点，取值来自唯一色板', () => {
    renderBar({ tone: 'warning' });
    expand();

    const card = getCard();
    const dot = card.querySelector('[data-part="dot"]');
    if (!(dot instanceof HTMLElement)) throw new Error('缺少状态点');

    expect(card.style.background).toBe(STATUS_STACK_TONES.warning.background);
    expect(card.style.border).toBe(STATUS_STACK_TONES.warning.border);
    expect(dot.style.background).toBe(STATUS_STACK_TONES.warning.dotColor);
  });

  it('内容左对齐（与同栈运行状态条同一套视觉语言，不是居中横幅）', () => {
    renderBar();
    expand();

    expect(getCard().style.justifyContent).toBe('flex-start');
  });

  it('显形延迟内文案为空、也不占高度（live region 初始内容不播报）', () => {
    renderBar();

    const bar = screen.getByTestId(TEST_ID);
    expect(bar.style.height).toBe('0px');
    expect(bar.textContent).toBe('');

    act(() => {
      vi.advanceTimersByTime(DELAY_MS - 1);
    });
    expect(bar.textContent).toBe('');

    expand();
    expect(bar.textContent).toContain('正在获取最新内容');
    expect(bar.style.height).not.toBe('0px');
  });
});
