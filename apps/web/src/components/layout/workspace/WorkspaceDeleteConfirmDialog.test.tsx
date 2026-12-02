// @vitest-environment jsdom

/**
 * 工作区删除确认弹窗：Esc 必须能从窗口层面取消。
 *
 * 它原来把 `onKeyDown` 挂在 `role="dialog"` 的 div 上，而该 div 没有 `tabIndex` ——
 * 焦点不在内部按钮时按键根本传不进来，按 Esc 毫无反应。删除进行中（`deleting`）
 * 则不允许被 Esc 关掉，否则请求还在飞、弹窗已经消失。
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceDeleteConfirmDialog } from './WorkspaceDeleteConfirmDialog.js';

afterEach(() => {
  cleanup();
});

interface RenderOptions {
  readonly deleting?: boolean;
  readonly open?: boolean;
  readonly sessionCount?: number;
}

function renderDialog(options: RenderOptions = {}): {
  onCancel: ReturnType<typeof vi.fn>;
  onConfirm: ReturnType<typeof vi.fn>;
} {
  const onCancel = vi.fn();
  const onConfirm = vi.fn();
  render(
    <WorkspaceDeleteConfirmDialog
      open={options.open ?? true}
      deleting={options.deleting ?? false}
      sessionCount={options.sessionCount ?? 3}
      workspaceLabel="/repo/app"
      onCancel={onCancel}
      onConfirm={onConfirm}
    />,
  );
  return { onCancel, onConfirm };
}

describe('WorkspaceDeleteConfirmDialog', () => {
  it('Esc 在窗口层面取消（焦点不在弹窗内也生效）', () => {
    const { onCancel } = renderDialog();

    fireEvent.keyDown(window, { key: 'Escape' });

    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('删除进行中不被 Esc 关掉', () => {
    const { onCancel } = renderDialog({ deleting: true });

    fireEvent.keyDown(window, { key: 'Escape' });

    expect(onCancel).not.toHaveBeenCalled();
  });

  it('未打开时不监听 Esc', () => {
    const { onCancel } = renderDialog({ open: false });

    fireEvent.keyDown(window, { key: 'Escape' });

    expect(onCancel).not.toHaveBeenCalled();
  });

  it('卡片有高度上限并且整体可滚（会话数再多也不撑破）', () => {
    renderDialog({ sessionCount: 1200 });

    const dialog = screen.getByRole('dialog');
    // 内联样式用 `vh`：`dvh` 在老浏览器上会让整条声明失效，等于没有上限。
    expect(dialog.style.maxHeight).toBe('calc(100vh - 32px)');
    expect(dialog.style.overflowY).toBe('auto');
    expect(dialog.style.minHeight).toBe('0px');
  });
});
