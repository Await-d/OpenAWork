// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { useCreatedWorkspaceSelection } from './use-created-workspace-selection.js';

const SESSION_ID = 'session-active';
/** 创建前活跃会话已绑定的工作区——「新建工作区」不得改动它。 */
const BOUND_PATH = '/home/await/project/MarketAgent';
const CREATED_PATH = '/home/await/project/NewProject';
const CREATED_SSH_PATH = '/srv/apps/new-project';
const SSH_CONNECTION_ID = 'ssh-conn-1';

function resetUiState(): void {
  useUIStateStore.setState({
    activeSessionWorkspace: {
      sessionId: SESSION_ID,
      path: BOUND_PATH,
      sshConnectionId: null,
      version: 1,
    },
    fileTreeRootPath: BOUND_PATH,
    savedWorkspaces: [{ workspacePath: BOUND_PATH, sshConnectionId: null }],
    selectedSshConnectionId: null,
    selectedWorkspacePath: BOUND_PATH,
  });
}

describe('useCreatedWorkspaceSelection', () => {
  beforeEach(() => {
    resetUiState();
  });

  it('本地新建只登记工作区与全局选中值，不改写活跃会话的绑定', async () => {
    const { result } = renderHook(() => useCreatedWorkspaceSelection());

    await act(async () => {
      await result.current.applyCreatedWorkspaceSelection(CREATED_PATH);
    });

    const state = useUIStateStore.getState();
    // 登记 + 选中：新工作区对后续新会话可见。
    expect(state.savedWorkspaces).toContainEqual({
      workspacePath: CREATED_PATH,
      sshConnectionId: null,
    });
    expect(state.selectedWorkspacePath).toBe(CREATED_PATH);
    expect(state.fileTreeRootPath).toBe(CREATED_PATH);
    expect(state.selectedSshConnectionId).toBeNull();
    // 关键不变量：创建前活跃会话的绑定原样保留（T0 现场就是这里被改成新目录）。
    expect(state.activeSessionWorkspace).toEqual({
      sessionId: SESSION_ID,
      path: BOUND_PATH,
      sshConnectionId: null,
      version: 1,
    });
  });

  it('SSH 远端新建只登记远端工作区身份，不改写活跃会话的绑定', async () => {
    const { result } = renderHook(() => useCreatedWorkspaceSelection());

    await act(async () => {
      await result.current.applyCreatedSshWorkspaceSelection({
        connectionId: SSH_CONNECTION_ID,
        path: CREATED_SSH_PATH,
      });
    });

    const state = useUIStateStore.getState();
    // 远端目录必须连同连接 id 登记：只按路径登记会让不同主机的同名目录并组。
    expect(state.savedWorkspaces).toContainEqual({
      workspacePath: CREATED_SSH_PATH,
      sshConnectionId: SSH_CONNECTION_ID,
    });
    expect(state.selectedWorkspacePath).toBe(CREATED_SSH_PATH);
    expect(state.selectedSshConnectionId).toBe(SSH_CONNECTION_ID);
    // 远端目录不写本地文件树根：否则会向 /workspace/* 发起对远端路径的无效请求。
    expect(state.fileTreeRootPath).toBeNull();
    expect(state.activeSessionWorkspace).toEqual({
      sessionId: SESSION_ID,
      path: BOUND_PATH,
      sshConnectionId: null,
      version: 1,
    });
  });

  it('空白路径不产生任何副作用', async () => {
    const before = useUIStateStore.getState();
    const { result } = renderHook(() => useCreatedWorkspaceSelection());

    await act(async () => {
      await result.current.applyCreatedWorkspaceSelection('   ');
      await result.current.applyCreatedSshWorkspaceSelection({
        connectionId: SSH_CONNECTION_ID,
        path: '  ',
      });
    });

    const after = useUIStateStore.getState();
    expect(after.savedWorkspaces).toEqual(before.savedWorkspaces);
    expect(after.selectedWorkspacePath).toBe(before.selectedWorkspacePath);
    expect(after.fileTreeRootPath).toBe(before.fileTreeRootPath);
    expect(after.selectedSshConnectionId).toBe(before.selectedSshConnectionId);
    expect(after.activeSessionWorkspace).toEqual(before.activeSessionWorkspace);
  });
});
