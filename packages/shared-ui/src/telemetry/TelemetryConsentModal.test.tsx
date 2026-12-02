// @vitest-environment jsdom

/**
 * 遥测同意弹窗的键盘关闭通道。
 *
 * 它原来**完全没有** Esc 处理：遮罩不可点，只有「暂不开启 / 同意」两个按钮 ——
 * 键盘用户在窄屏上只能靠 Tab 逐个找按钮才能离开。Esc 的语义取「暂不开启」
 * （= `onDecline`）：授权必须是明确动作，不能被一次 Esc 当成同意。
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TelemetryConsentModal } from './TelemetryConsentModal.js';

afterEach(() => {
  cleanup();
});

describe('TelemetryConsentModal', () => {
  it('Esc 等于「暂不开启」（onDecline），绝不当成同意', () => {
    const onAccept = vi.fn();
    const onDecline = vi.fn();
    render(<TelemetryConsentModal open onAccept={onAccept} onDecline={onDecline} />);

    fireEvent.keyDown(window, { key: 'Escape' });

    expect(onDecline).toHaveBeenCalledTimes(1);
    expect(onAccept).not.toHaveBeenCalled();
  });

  it('未打开时不监听 Esc', () => {
    const onDecline = vi.fn();
    render(<TelemetryConsentModal open={false} onAccept={vi.fn()} onDecline={onDecline} />);

    fireEvent.keyDown(window, { key: 'Escape' });

    expect(onDecline).not.toHaveBeenCalled();
  });

  it('卡片有高度上限并且可滚（文案再长也不撑破）', () => {
    render(<TelemetryConsentModal open onAccept={vi.fn()} onDecline={vi.fn()} />);

    // role="dialog" 挂在遮罩上（沿用既有结构），卡片是它的第一个子元素。
    const overlay = screen.getByRole('dialog');
    const card = overlay.firstElementChild as HTMLElement;
    expect(card.style.maxHeight).toBe('calc(100vh - 48px)');
    expect(card.style.overflowY).toBe('auto');
  });
});
