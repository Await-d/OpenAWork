// @vitest-environment jsdom
/**
 * PauseResumeControls · 暂停 / 恢复确认弹窗
 *
 * 验证两个确认弹窗走 `ModalShell` 的展示与交互契约：
 * 居中弹窗（portal 到 body）、标题/计数/影响说明、按钮回调、Esc 与遮罩关闭。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  PauseConfirmDialog,
  ResumeStaleDialog,
  TeamRuntimeActionButton,
} from './PauseResumeControls.js';

afterEach(cleanup);

describe('PauseConfirmDialog', () => {
  it('关闭时不渲染任何内容', () => {
    render(
      <PauseConfirmDialog open={false} activeCount={2} onConfirm={vi.fn()} onCancel={vi.fn()} />,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('渲染活跃任务数量、影响说明与操作按钮', () => {
    render(<PauseConfirmDialog open activeCount={3} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    const dialog = screen.getByRole('dialog', { name: '确认暂停全部？' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.textContent).toContain('当前有 3 个活跃任务');
    expect(dialog.textContent).toContain('正在进行的 LLM 调用会在当前轮次完成后停止');
    expect(dialog.textContent).toContain('已产出的内容不会丢失');
    expect(dialog.textContent).toContain('恢复后从断点继续执行');
    expect(screen.getByRole('button', { name: '确认暂停' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '取消' })).toBeTruthy();
  });

  it('点击确认/取消触发对应回调', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<PauseConfirmDialog open activeCount={1} onConfirm={onConfirm} onCancel={onCancel} />);
    fireEvent.click(screen.getByRole('button', { name: '确认暂停' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('Esc、关闭按钮与点击遮罩都走取消', () => {
    const onCancel = vi.fn();
    render(<PauseConfirmDialog open activeCount={1} onConfirm={vi.fn()} onCancel={onCancel} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(onCancel).toHaveBeenCalledTimes(2);
    const overlay = document.body.querySelector('[data-modal-overlay="true"]');
    expect(overlay).not.toBeNull();
    fireEvent.click(overlay as Element);
    expect(onCancel).toHaveBeenCalledTimes(3);
  });

  it('默认焦点落在「取消」，避免回车误触暂停', () => {
    render(<PauseConfirmDialog open activeCount={1} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '取消' }));
  });
});

describe('ResumeStaleDialog', () => {
  it('渲染过期任务数量、恢复提醒与操作按钮', () => {
    const onResumeAll = vi.fn();
    const onDismiss = vi.fn();
    render(
      <ResumeStaleDialog open staleCount={2} onResumeAll={onResumeAll} onDismiss={onDismiss} />,
    );
    const dialog = screen.getByRole('dialog', { name: '检测到 2 个过期任务' });
    expect(dialog.textContent).toContain('恢复前请留意');
    expect(dialog.textContent).toContain('暂停时间较长时，上下文可能已过期');
    fireEvent.click(screen.getByRole('button', { name: '恢复全部' }));
    expect(onResumeAll).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '稍后处理' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe('TeamRuntimeActionButton', () => {
  it('未暂停时渲染「暂停全部」并触发 onPauseAll', () => {
    const onPauseAll = vi.fn();
    render(<TeamRuntimeActionButton paused={false} onPauseAll={onPauseAll} />);
    fireEvent.click(screen.getByRole('button', { name: '暂停全部' }));
    expect(onPauseAll).toHaveBeenCalledTimes(1);
  });

  it('已暂停时渲染「恢复全部」并触发 onResumeAll', () => {
    const onResumeAll = vi.fn();
    render(<TeamRuntimeActionButton paused onResumeAll={onResumeAll} />);
    fireEvent.click(screen.getByRole('button', { name: '恢复全部' }));
    expect(onResumeAll).toHaveBeenCalledTimes(1);
  });

  it('缺少对应回调时不渲染，busy 时禁用并显示进行中文案', () => {
    const { rerender } = render(<TeamRuntimeActionButton paused={false} />);
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<TeamRuntimeActionButton paused={false} busy onPauseAll={vi.fn()} />);
    const button = screen.getByRole('button', { name: '暂停中…' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
});
