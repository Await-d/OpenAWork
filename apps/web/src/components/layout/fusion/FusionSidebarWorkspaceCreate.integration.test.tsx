// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useUIStateStore } from '../../../stores/ui/uiState.js';
import {
  getFusionSidebarMocks,
  prepareFusionSidebarMocks,
  renderFusionSidebar,
  resetFusionSidebarUiState,
} from './FusionSidebar.test-utils.js';

const SSH_CONNECTION_ID = 'ssh-conn-1';
const CREATED_SSH_PATH = '/srv/apps/new-project';

function installPointerCaptureStubs(): void {
  Object.defineProperty(Element.prototype, 'setPointerCapture', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
  Object.defineProperty(Element.prototype, 'releasePointerCapture', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
}

/** 宽视口：让侧栏展开成 Panel（收起态没有工作区入口）。 */
function installWideViewport(): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      addEventListener: vi.fn(),
      addListener: vi.fn(),
      dispatchEvent: vi.fn(),
      matches: false,
      media: query,
      onchange: null,
      removeEventListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
}

beforeEach(() => {
  cleanup();
  prepareFusionSidebarMocks(true);
  installPointerCaptureStubs();
  installWideViewport();
});

afterEach(() => {
  cleanup();
  resetFusionSidebarUiState(false);
});

/**
 * 「新建工作空间」的 T0 回归：创建动作只登记工作区，绝不把**创建前活跃的会话**
 * 搬进刚建好的目录。
 *
 * 远端入口是这条不变量的唯一真实入口——本地 create 与本地 select 共用同一个
 * 「只登记」收口，误接也看不出差别；而 SSH 的 select 收口会 `bind` 会话连接并
 * PATCH `metadata.workingDirectory`，一旦 create 走错分支，会话归属就被改写。
 */
describe('FusionSidebar 新建工作空间', () => {
  it('SSH 远端新建只登记工作区，不绑定创建前活跃的会话', async () => {
    const { sshClientStub, sessionsClientStub, workspaceClientStub } = getFusionSidebarMocks();

    renderFusionSidebar('/chat/open-session', 'token-1');

    // 头部 ＋ = 新建工作空间，弹出的是本地来源的 create 模式。
    fireEvent.click(screen.getByRole('button', { name: '新建工作空间' }));

    const sshEntry = await screen.findByRole('button', { name: '使用 SSH 远端目录' });
    await waitFor(() => expect((sshEntry as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(sshEntry);

    expect(await screen.findByRole('dialog', { name: '选择 SSH 远端工作区文件夹' })).not.toBeNull();

    // 选中预置连接（连接列表由 stub 的 ssh.list 提供）。
    const connectionSelect = (await screen.findByLabelText('SSH 连接')) as HTMLSelectElement;
    await waitFor(() => expect(connectionSelect.disabled).toBe(false));
    fireEvent.change(connectionSelect, { target: { value: SSH_CONNECTION_ID } });

    // 选中连接会触发一次「自动打开初始远端目录」。必须等它落定再输入目标路径，
    // 否则它回落写的 setPathInput / setCurrentPath 会盖掉刚输入的值，确认时
    // 拿到的就是那个初始目录（现场表现为工作区被登记成 `/`）。
    const pathInput = screen.getByLabelText('远端路径输入') as HTMLInputElement;
    await waitFor(() => expect(pathInput.value).not.toBe(''));

    // 直接输入远端绝对路径并打开（远端目录浏览走 stub 的 listFiles，返回空列表）。
    fireEvent.change(pathInput, { target: { value: CREATED_SSH_PATH } });
    const openPathButton = screen.getByRole('button', { name: '打开路径' }) as HTMLButtonElement;
    fireEvent.click(openPathButton);
    await waitFor(() => expect(openPathButton.disabled).toBe(false));

    const confirm = screen.getByRole('button', { name: '选择当前远端文件夹' });
    await waitFor(() => expect((confirm as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(confirm);

    await waitFor(() => {
      expect(useUIStateStore.getState().selectedWorkspacePath).toBe(CREATED_SSH_PATH);
    });

    // 关键不变量：创建动作没有触达任何会话绑定通道。
    expect(sshClientStub.bind).not.toHaveBeenCalled();
    expect(sessionsClientStub.updateMetadata).not.toHaveBeenCalled();
    expect(workspaceClientStub.setSessionWorkspace).not.toHaveBeenCalled();
    // 创建前活跃会话的前端绑定缓存同样保持原样（测试起始为 null = 未绑定）。
    expect(useUIStateStore.getState().activeSessionWorkspace).toBeNull();

    // 登记生效：新远端工作区带连接身份，且不污染本地文件树根。
    const state = useUIStateStore.getState();
    expect(state.savedWorkspaces).toContainEqual({
      workspacePath: CREATED_SSH_PATH,
      sshConnectionId: SSH_CONNECTION_ID,
    });
    expect(state.selectedSshConnectionId).toBe(SSH_CONNECTION_ID);
    expect(state.fileTreeRootPath).toBeNull();
  });
});
