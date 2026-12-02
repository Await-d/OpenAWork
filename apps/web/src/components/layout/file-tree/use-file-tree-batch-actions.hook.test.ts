import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { WorkspaceClient } from '@openAwork/web-client';
import type { FileTreeNode } from '../../common/modal/WorkspacePickerModal.js';
import {
  getPromptActionCallCount,
  resetPromptActionResult,
  setPromptActionResult,
} from '../../../test/mocks/shared-ui-dialogs.js';
import { useFileTreeBatchActions } from './use-file-tree-batch-actions.js';

vi.mock('../../common/feedback/ToastNotification.js', () => ({
  toast: vi.fn(),
}));

/**
 * F2 重命名走的是 `promptAction`（应用内模态），**不是** `window.prompt`。
 *
 * 这条不是风格偏好：Tauri WebView 里 `window.prompt` 恒返回 null，桌面端会表现成
 * 「按了 F2 什么都不发生」。用例把「用户输入 → 调 renameEntry → 刷新父目录」整条
 * 链路钉住，改回原生 prompt 时 `getPromptActionCallCount()` 会立刻变成 0。
 */

const NODES: FileTreeNode[] = [
  {
    path: '/ws/src',
    name: 'src',
    type: 'directory',
    children: [{ path: '/ws/src/a.ts', name: 'a.ts', type: 'file' }],
  },
  { path: '/ws/readme.md', name: 'readme.md', type: 'file' },
];

function createRenameClient(): {
  client: WorkspaceClient;
  renameEntry: ReturnType<typeof vi.fn>;
} {
  const renameEntry = vi.fn(async () => undefined);
  return {
    client: { renameEntry } as unknown as WorkspaceClient,
    renameEntry,
  };
}

function renderBatchActions(overrides: {
  client: WorkspaceClient;
  onEntryMoved?: Mock<(input: { oldPath: string; newPath: string; newName: string }) => void>;
  onRefreshDirectories?: Mock<(directories: string[]) => void>;
  onSelectionRemapped?: Mock<(moves: { oldPath: string; newPath: string }[]) => void>;
}) {
  // vi.fn() 的默认返回类型是 Mock<Procedure>，赋给具体签名的 Mock 会类型不匹配；
  // 显式给泛型，既保留类型安全又不改变运行时行为。
  const onEntryMoved =
    overrides.onEntryMoved ??
    vi.fn<(input: { oldPath: string; newPath: string; newName: string }) => void>();
  const onRefreshDirectories =
    overrides.onRefreshDirectories ?? vi.fn<(directories: string[]) => void>();
  const onSelectionRemapped =
    overrides.onSelectionRemapped ??
    vi.fn<(moves: { oldPath: string; newPath: string }[]) => void>();
  const hook = renderHook(() =>
    useFileTreeBatchActions({
      client: overrides.client,
      accessToken: 'token',
      identity: { sessionId: 'session-1' },
      nodes: NODES,
      onEntriesDeleted: vi.fn(),
      onEntryMoved,
      onRefreshDirectories,
      onSelectionPruned: vi.fn(),
      onSelectionRemapped,
    }),
  );
  return { hook, onEntryMoved, onRefreshDirectories, onSelectionRemapped };
}

afterEach(() => {
  resetPromptActionResult();
  vi.clearAllMocks();
});

describe('useFileTreeBatchActions.requestRename', () => {
  it('走应用内输入框，确认后调用 renameEntry 并刷新父目录', async () => {
    setPromptActionResult('renamed.ts');
    const { client, renameEntry } = createRenameClient();
    const { hook, onEntryMoved, onRefreshDirectories } = renderBatchActions({ client });

    await act(async () => {
      hook.result.current.requestRename('/ws/readme.md');
    });

    expect(getPromptActionCallCount()).toBe(1);
    expect(renameEntry).toHaveBeenCalledTimes(1);
    expect(renameEntry).toHaveBeenCalledWith('token', '/ws/readme.md', '/ws/renamed.ts', {
      sessionId: 'session-1',
    });
    expect(onEntryMoved).toHaveBeenCalledWith({
      oldPath: '/ws/readme.md',
      newPath: '/ws/renamed.ts',
      newName: 'renamed.ts',
    });
    expect(onRefreshDirectories).toHaveBeenCalledWith(['/ws']);
  });

  it('取消输入时不发请求', async () => {
    // 默认替身就是「取消」；这里显式设一次，防止默认值变化把用例变成空转。
    setPromptActionResult(null);
    const { client, renameEntry } = createRenameClient();
    const { hook } = renderBatchActions({ client });

    await act(async () => {
      hook.result.current.requestRename('/ws/readme.md');
    });

    expect(getPromptActionCallCount()).toBe(1);
    expect(renameEntry).not.toHaveBeenCalled();
  });

  it('名称非法时提示且不发请求', async () => {
    setPromptActionResult('bad/name.ts');
    const { client, renameEntry } = createRenameClient();
    const { hook } = renderBatchActions({ client });

    await act(async () => {
      hook.result.current.requestRename('/ws/readme.md');
    });

    expect(renameEntry).not.toHaveBeenCalled();
  });

  it('名称未变化时不发请求', async () => {
    setPromptActionResult('readme.md');
    const { client, renameEntry } = createRenameClient();
    const { hook } = renderBatchActions({ client });

    await act(async () => {
      hook.result.current.requestRename('/ws/readme.md');
    });

    expect(renameEntry).not.toHaveBeenCalled();
  });

  it('路径已不在树里时不弹输入框', async () => {
    setPromptActionResult('x.ts');
    const { client, renameEntry } = createRenameClient();
    const { hook } = renderBatchActions({ client });

    await act(async () => {
      hook.result.current.requestRename('/ws/gone.ts');
    });

    expect(getPromptActionCallCount()).toBe(0);
    expect(renameEntry).not.toHaveBeenCalled();
  });
});

describe('useFileTreeBatchActions.requestMove', () => {
  it('移动成功后让选中跟到新路径', async () => {
    // 整理文件时经常连续移动几项；如果每次移动完选中都清空，用户得重新框选。
    const renameEntry = vi.fn(async () => undefined);
    const { hook, onSelectionRemapped, onEntryMoved } = renderBatchActions({
      client: { renameEntry } as unknown as WorkspaceClient,
    });

    await act(async () => {
      hook.result.current.requestMove(['/ws/readme.md'], '/ws/src');
    });

    expect(renameEntry).toHaveBeenCalledWith('token', '/ws/readme.md', '/ws/src/readme.md', {
      sessionId: 'session-1',
    });
    expect(onSelectionRemapped).toHaveBeenCalledWith([
      { oldPath: '/ws/readme.md', newPath: '/ws/src/readme.md' },
    ]);
    expect(onEntryMoved).toHaveBeenCalledWith({
      oldPath: '/ws/readme.md',
      newPath: '/ws/src/readme.md',
      newName: 'readme.md',
    });
  });

  it('拖到原目录是空操作，不发请求也不动选中', async () => {
    const renameEntry = vi.fn(async () => undefined);
    const { hook, onSelectionRemapped } = renderBatchActions({
      client: { renameEntry } as unknown as WorkspaceClient,
    });

    // `/ws/readme.md` 的父目录就是 `/ws`，拖到 `/ws` 等于原地不动。
    await act(async () => {
      hook.result.current.requestMove(['/ws/readme.md'], '/ws');
    });

    expect(renameEntry).not.toHaveBeenCalled();
    expect(onSelectionRemapped).not.toHaveBeenCalled();
  });

  it('移动失败时不改选中（旧路径仍有效，用户要能重试）', async () => {
    const renameEntry = vi.fn(async () => {
      throw new Error('目标路径已存在同名文件。');
    });
    const { hook, onSelectionRemapped } = renderBatchActions({
      client: { renameEntry } as unknown as WorkspaceClient,
    });

    await act(async () => {
      hook.result.current.requestMove(['/ws/readme.md'], '/ws/src');
    });

    expect(onSelectionRemapped).toHaveBeenCalledWith([]);
  });
});
