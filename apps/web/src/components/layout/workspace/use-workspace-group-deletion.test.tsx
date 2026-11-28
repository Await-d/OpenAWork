// @vitest-environment jsdom
/**
 * `useWorkspaceGroupDeletion` 的交互契约：
 *  - 全部会话删除成功后才摘工作区（部分失败必须保留，否则剩一个删不干净的孤儿分组）；
 *  - 确认按钮重复触发只发出一次删除（提交锁）；
 *  - 删除中不允许取消；结束后弹窗自动关闭。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { useWorkspaceGroupDeletion } from './use-workspace-group-deletion.js';
import type { WorkspaceGroupDeletionTarget } from './workspace-group-deletion.js';

afterEach(() => {
  cleanup();
});

const target: WorkspaceGroupDeletionTarget = {
  groupKey: '/repo',
  workspacePath: '/repo',
  workspaceLabel: 'repo',
  sessionIds: ['s1', 's2'],
  sshConnectionId: null,
};

describe('useWorkspaceGroupDeletion', () => {
  it('全部成功：摘除工作区并关闭弹窗', async () => {
    const deleteSession = vi.fn(async (_sessionId: string) => true);
    const removeWorkspace = vi.fn();
    const { result } = renderHook(() =>
      useWorkspaceGroupDeletion({ deleteSession, removeWorkspace }),
    );

    act(() => result.current.requestWorkspaceGroupDeletion(target));
    expect(result.current.pendingWorkspaceDeletion).toBe(target);

    act(() => result.current.confirmWorkspaceGroupDeletion());

    await waitFor(() => expect(result.current.pendingWorkspaceDeletion).toBeNull());
    expect(deleteSession.mock.calls.map(([id]) => id)).toEqual(['s1', 's2']);
    expect(removeWorkspace).toHaveBeenCalledWith({ workspacePath: '/repo', sshConnectionId: null });
  });

  it('部分失败：不摘工作区', async () => {
    const deleteSession = vi.fn(async (sessionId: string) => sessionId === 's1');
    const removeWorkspace = vi.fn();
    const { result } = renderHook(() =>
      useWorkspaceGroupDeletion({ deleteSession, removeWorkspace }),
    );

    act(() => result.current.requestWorkspaceGroupDeletion(target));
    act(() => result.current.confirmWorkspaceGroupDeletion());

    await waitFor(() => expect(result.current.pendingWorkspaceDeletion).toBeNull());
    expect(removeWorkspace).not.toHaveBeenCalled();
  });

  it('未绑定分组：没有工作区可摘，只删会话', async () => {
    const deleteSession = vi.fn(async () => true);
    const removeWorkspace = vi.fn();
    const { result } = renderHook(() =>
      useWorkspaceGroupDeletion({ deleteSession, removeWorkspace }),
    );

    act(() =>
      result.current.requestWorkspaceGroupDeletion({
        ...target,
        workspacePath: null,
        sessionIds: ['s1'],
      }),
    );
    act(() => result.current.confirmWorkspaceGroupDeletion());

    await waitFor(() => expect(result.current.pendingWorkspaceDeletion).toBeNull());
    expect(deleteSession).toHaveBeenCalledTimes(1);
    expect(removeWorkspace).not.toHaveBeenCalled();
  });

  it('重复确认只发出一次删除（提交锁）', async () => {
    let resolveDelete: ((deleted: boolean) => void) | null = null;
    const deleteSession = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const removeWorkspace = vi.fn();
    const { result } = renderHook(() =>
      useWorkspaceGroupDeletion({ deleteSession, removeWorkspace }),
    );

    act(() => result.current.requestWorkspaceGroupDeletion(target));
    act(() => {
      result.current.confirmWorkspaceGroupDeletion();
      result.current.confirmWorkspaceGroupDeletion();
    });

    expect(deleteSession).toHaveBeenCalledTimes(1);
    expect(result.current.isWorkspaceGroupDeleting('/repo')).toBe(true);

    await act(async () => {
      resolveDelete?.(true);
      await Promise.resolve();
    });
  });

  it('删除进行中不允许取消（弹窗必须留着显示进度）', async () => {
    let resolveDelete: ((deleted: boolean) => void) | null = null;
    const deleteSession = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const { result } = renderHook(() =>
      useWorkspaceGroupDeletion({ deleteSession, removeWorkspace: vi.fn() }),
    );

    act(() => result.current.requestWorkspaceGroupDeletion(target));
    act(() => result.current.confirmWorkspaceGroupDeletion());
    act(() => result.current.cancelWorkspaceGroupDeletion());

    expect(result.current.pendingWorkspaceDeletion).not.toBeNull();

    await act(async () => {
      resolveDelete?.(true);
      await Promise.resolve();
    });
  });

  it('未请求删除时确认是空操作', () => {
    const deleteSession = vi.fn(async () => true);
    const { result } = renderHook(() =>
      useWorkspaceGroupDeletion({ deleteSession, removeWorkspace: vi.fn() }),
    );

    act(() => result.current.confirmWorkspaceGroupDeletion());

    expect(deleteSession).not.toHaveBeenCalled();
  });

  it('取消后弹窗关闭且不触发删除', () => {
    const deleteSession = vi.fn(async () => true);
    const { result } = renderHook(() =>
      useWorkspaceGroupDeletion({ deleteSession, removeWorkspace: vi.fn() }),
    );

    act(() => result.current.requestWorkspaceGroupDeletion(target));
    act(() => result.current.cancelWorkspaceGroupDeletion());

    expect(result.current.pendingWorkspaceDeletion).toBeNull();
    expect(deleteSession).not.toHaveBeenCalled();
  });
});
