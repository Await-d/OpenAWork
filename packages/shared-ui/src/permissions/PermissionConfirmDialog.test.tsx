// @vitest-environment jsdom

/**
 * 权限确认弹窗的两条「关得掉」契约。
 *
 * 1. **Esc 必须挂在 window 上**：它原来挂在 dialog 元素的 `onKeyDown`，而该元素
 *    没有 `tabIndex` —— 焦点不在内部按钮时按键根本传不进来，用户按 Esc 毫无反应
 *    （弹窗看起来「卡住」）。这类缺陷在键盘用户与自动化里都表现为「关不掉」。
 * 2. **权限清单是唯一可滚动区**：权限项数量不设上限，清单要自己滚，
 *    标题（信任级别）与按钮（取消 / 确认安装）保持可见。
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PermissionConfirmDialog } from './PermissionConfirmDialog.js';
import type { PermissionItem } from './PermissionConfirmDialog.js';

afterEach(() => {
  cleanup();
});

function permission(index: number): PermissionItem {
  return { type: 'filesystem', scope: `/workspace/dir-${index}`, required: index % 2 === 0 };
}

function renderDialog(overrides: { permissions?: PermissionItem[] } = {}): {
  onCancel: ReturnType<typeof vi.fn>;
} {
  const onCancel = vi.fn();
  render(
    <PermissionConfirmDialog
      open
      skillName="demo-skill"
      permissions={overrides.permissions ?? [permission(0)]}
      trustLevel="standard"
      onConfirm={vi.fn()}
      onCancel={onCancel}
    />,
  );
  return { onCancel };
}

describe('PermissionConfirmDialog', () => {
  it('Esc 在窗口层面取消（焦点不在弹窗内也生效）', () => {
    const { onCancel } = renderDialog();

    // 不聚焦任何内部元素，模拟「弹窗刚打开、用户直接按 Esc」。
    fireEvent.keyDown(window, { key: 'Escape' });

    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('权限项很多时清单区自己滚，标题与按钮不被顶出视口', () => {
    renderDialog({ permissions: Array.from({ length: 40 }, (_value, index) => permission(index)) });

    const dialog = screen.getByRole('dialog');
    // 卡片高度上限用内联 `vh`（全平台可用；`dvh` 在老浏览器上整条失效），
    // 配合列向 flex + 裁掉溢出，让「只滚中间」成立。
    expect(dialog.style.maxHeight).toBe('calc(100vh - 48px)');
    expect(dialog.style.display).toBe('flex');
    expect(dialog.style.overflow).toBe('hidden');

    const list = dialog.querySelector('[data-permission-list="true"]') as HTMLElement;
    expect(list.style.overflowY).toBe('auto');
    expect(list.style.minHeight).toBe('0px');
    expect(list.style.flex).toBe('1 1 auto');
    // 40 条都必须渲染出来（是滚动，不是截断）。
    expect(list.children.length).toBe(40);
  });

  it('没有权限时不渲染清单区，取消按钮仍然可用', () => {
    const { onCancel } = renderDialog({ permissions: [] });

    expect(document.querySelector('[data-permission-list="true"]')).toBeNull();
    expect(screen.getByText('无需特殊权限。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
