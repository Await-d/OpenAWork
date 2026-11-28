// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { useAppSidebarWorkspacePicker } from './use-app-sidebar-workspace-picker.js';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  updateMetadata: vi.fn(async () => undefined),
  warpWorkspace: vi.fn(async () => undefined),
}));

vi.mock('@openAwork/web-client', () => ({
  createSessionsClient: () => ({
    updateMetadata: mocks.updateMetadata,
    warpWorkspace: mocks.warpWorkspace,
  }),
}));

vi.mock('../../common/feedback/ToastNotification.js', () => ({ toast: mocks.toast }));

const GROUP_KEY = '/home/await/project/OldProject';
const NEW_PATH = '/home/await/project/NewProject';

function resetStore(): void {
  useUIStateStore.setState({
    activeSessionWorkspace: null,
    fileTreeRootPath: null,
    savedWorkspaces: [],
    selectedSshConnectionId: null,
    selectedWorkspacePath: null,
  });
}

function renderPicker(sessionIds: readonly string[]) {
  const map = new Map<string, readonly string[]>([[GROUP_KEY, sessionIds]]);

  return renderHook(() =>
    useAppSidebarWorkspacePicker({
      accessToken: 'token-1',
      gatewayUrl: 'http://localhost:3000',
      workspaceSessionIdsByGroupKey: map,
    }),
  ).result;
}

function localEditRequest() {
  return {
    groupKey: GROUP_KEY,
    workspacePath: GROUP_KEY,
    workspaceLabel: 'OldProject',
    sshConnectionId: null,
  };
}

/**
 * 经典侧栏工作区选择器的三路分流。
 *
 * 守的核心不变量：**只有 `edit` 会迁移会话**。`create`（新建工作区）与 `browse`
 * 都只登记工作区 + 设全局选中值；选错分支就会把创建前活跃的会话搬进刚建好的空目录
 * （未绑定会话不受网关「首次绑定后不可变」锁保护）。
 */
describe('useAppSidebarWorkspacePicker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStore();
  });

  it('新建工作区：以 create 形态打开，确认后只登记、不迁移任何会话', async () => {
    const result = renderPicker([]);

    act(() => result.current.openCreateWorkspacePicker());
    expect(result.current.showWorkspacePicker).toBe(true);
    expect(result.current.workspacePickerCreateMode).toBe(true);

    await act(async () => {
      await result.current.handleWorkspacePickerSelect(NEW_PATH);
    });

    const state = useUIStateStore.getState();
    expect(state.savedWorkspaces).toContainEqual({
      workspacePath: NEW_PATH,
      sshConnectionId: null,
    });
    expect(state.selectedWorkspacePath).toBe(NEW_PATH);
    // 关键：创建动作没有触达任何会话迁移通道。
    expect(mocks.warpWorkspace).not.toHaveBeenCalled();
    expect(mocks.updateMetadata).not.toHaveBeenCalled();
    expect(state.activeSessionWorkspace).toBeNull();
    // 关闭即复位：下一次普通选择不会被当成「新建」。
    expect(result.current.showWorkspacePicker).toBe(false);
    expect(result.current.workspacePickerCreateMode).toBe(false);
  });

  it('远端分组拒绝改路径：不打开选择器，只提示切到融合布局', () => {
    const result = renderPicker([]);

    act(() =>
      result.current.requestWorkspacePathEdit({
        groupKey: GROUP_KEY,
        workspacePath: '/srv/apps/web',
        workspaceLabel: 'web',
        sshConnectionId: 'ssh-conn-1',
      }),
    );

    // 经典侧栏只能浏览本机目录：在这里「改远端路径」必然把远端会话搬成本机路径。
    expect(result.current.showWorkspacePicker).toBe(false);
    expect(mocks.toast).toHaveBeenCalledTimes(1);
  });

  it('本地分组改路径：以编辑形态打开并带上旧路径作为起始目录', () => {
    const result = renderPicker([]);

    act(() => result.current.requestWorkspacePathEdit(localEditRequest()));

    expect(result.current.showWorkspacePicker).toBe(true);
    expect(result.current.workspacePickerCreateMode).toBe(false);
    expect(result.current.workspacePickerInitialPath).toBe(GROUP_KEY);
  });

  it('改路径选完新目录先只进确认窗，确认后才迁移组内会话', async () => {
    const result = renderPicker(['session-1', 'session-2']);

    act(() => result.current.requestWorkspacePathEdit(localEditRequest()));
    await act(async () => {
      await result.current.handleWorkspacePickerSelect(NEW_PATH);
    });

    // 确认窗是反悔窗口：未点确认前一条会话都不许动。
    expect(result.current.pendingWorkspacePathEdit?.nextPath).toBe(NEW_PATH);
    expect(mocks.warpWorkspace).not.toHaveBeenCalled();

    act(() => result.current.confirmWorkspacePathEdit());

    await waitFor(() => expect(mocks.warpWorkspace).toHaveBeenCalledTimes(2));
  });
});
