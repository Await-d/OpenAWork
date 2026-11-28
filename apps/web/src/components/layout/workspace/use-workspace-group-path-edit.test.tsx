// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useWorkspaceGroupPathEdit } from './use-workspace-group-path-edit.js';
import type { WorkspaceGroupPathEditTarget } from './workspace-group-path-edit.js';

vi.mock('../../common/feedback/ToastNotification.js', () => ({ toast: vi.fn() }));

const FROM_PATH = '/home/await/project/OldProject';
const TO_PATH = '/home/await/project/NewProject';

function createTarget(sessionIds: readonly string[]): WorkspaceGroupPathEditTarget {
  return {
    groupKey: FROM_PATH,
    workspacePath: FROM_PATH,
    workspaceLabel: 'OldProject',
    sshConnectionId: null,
    sessionIds,
  };
}

function renderEditor() {
  const migrateSession = vi.fn(async () => true);
  const replaceWorkspace = vi.fn();
  const onCompleted = vi.fn();
  const { result } = renderHook(() =>
    useWorkspaceGroupPathEdit({ migrateSession, replaceWorkspace, onCompleted }),
  );

  return { migrateSession, onCompleted, replaceWorkspace, result };
}

/**
 * 「编辑工作区路径」的核心契约。
 *
 * 这里守的是**会话归属**：这条链路是全仓库仅有的两处会改写既有会话
 * `workingDirectory` 的地方之一（另一处是用户显式「选择工作区」）。选错分支的代价
 * 是「用户只想改个目录名，结果整组会话被搬走 / 什么都没发生」。
 */
describe('useWorkspaceGroupPathEdit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('没有先登记编辑目标时，选目录既不迁移会话也不改登记', () => {
    const { migrateSession, replaceWorkspace, result } = renderEditor();

    act(() => result.current.pickWorkspacePath(TO_PATH));

    // 这是「新建工作区 / 普通选择」误用到编辑收口时的最后一道防线：
    // 没有目标就什么都不做，绝不会顺手迁移会话。
    expect(migrateSession).not.toHaveBeenCalled();
    expect(replaceWorkspace).not.toHaveBeenCalled();
    expect(result.current.pendingWorkspacePathEdit).toBeNull();
  });

  it('组内无会话：选完直接改登记，不调用迁移', async () => {
    const { migrateSession, replaceWorkspace, result } = renderEditor();

    act(() => result.current.beginWorkspacePathEdit(createTarget([])));
    act(() => result.current.pickWorkspacePath(TO_PATH));

    await waitFor(() => expect(replaceWorkspace).toHaveBeenCalledTimes(1));
    expect(migrateSession).not.toHaveBeenCalled();
    expect(replaceWorkspace).toHaveBeenCalledWith(
      { workspacePath: FROM_PATH, sshConnectionId: null },
      { workspacePath: TO_PATH, sshConnectionId: null },
    );
    // 0 个会话没必要弹确认窗。
    expect(result.current.pendingWorkspacePathEdit).toBeNull();
  });

  it('组内有会话：选完只进确认弹窗，确认后才逐条迁移并替换登记', async () => {
    const { migrateSession, replaceWorkspace, result } = renderEditor();

    act(() => result.current.beginWorkspacePathEdit(createTarget(['session-1', 'session-2'])));
    act(() => result.current.pickWorkspacePath(TO_PATH));

    // 未确认前不得动任何会话——确认窗就是「反悔窗口」。
    expect(migrateSession).not.toHaveBeenCalled();
    expect(replaceWorkspace).not.toHaveBeenCalled();
    expect(result.current.pendingWorkspacePathEdit?.nextPath).toBe(TO_PATH);

    act(() => result.current.confirmWorkspacePathEdit());

    await waitFor(() => expect(replaceWorkspace).toHaveBeenCalledTimes(1));
    expect(migrateSession).toHaveBeenCalledTimes(2);
    expect(result.current.pendingWorkspacePathEdit).toBeNull();
  });

  it('新路径与当前路径相同：放弃编辑，不迁移也不改登记', () => {
    const { migrateSession, replaceWorkspace, result } = renderEditor();

    act(() => result.current.beginWorkspacePathEdit(createTarget(['session-1'])));
    act(() => result.current.pickWorkspacePath(FROM_PATH));

    expect(migrateSession).not.toHaveBeenCalled();
    expect(replaceWorkspace).not.toHaveBeenCalled();
    expect(result.current.pendingWorkspacePathEdit).toBeNull();
  });

  it('取消确认弹窗后不迁移，且待确认状态清空', () => {
    const { migrateSession, replaceWorkspace, result } = renderEditor();

    act(() => result.current.beginWorkspacePathEdit(createTarget(['session-1'])));
    act(() => result.current.pickWorkspacePath(TO_PATH));
    act(() => result.current.cancelPendingWorkspacePathEdit());

    expect(result.current.pendingWorkspacePathEdit).toBeNull();
    expect(migrateSession).not.toHaveBeenCalled();
    expect(replaceWorkspace).not.toHaveBeenCalled();
  });
});
