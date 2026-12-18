// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../stores/auth/auth.js';
import { EMPTY_READ_IDENTITY, useUIStateStore } from '../../stores/ui/uiState.js';

const workspaceClientMocks = vi.hoisted(() => ({
  findByName: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
}));

vi.mock('@openAwork/web-client', () => ({
  createWorkspaceClient: () => workspaceClientMocks,
}));

import { useFileEditor } from './useFileEditor.js';

const WORKSPACE_ROOT = 'E:\\01.Projects\\OpenAWork';
const VALID_PATH = 'E:\\01.Projects\\OpenAWork\\src\\index.ts';
const STALE_PATH = 'E:\\01.Projects\\tissue\\alembic.ini';

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  workspaceClientMocks.readFile.mockImplementation(async (_token: string, path: string) => ({
    content: `// ${path}`,
    truncated: false,
  }));
  useAuthStore.setState({
    accessToken: 'token-test',
    email: 'qa@example.com',
    gatewayUrl: 'http://localhost:3000',
    refreshToken: null,
    tokenExpiresAt: null,
    webAccessEnabled: false,
    webExposeLan: false,
    webPort: 3000,
  });
  useUIStateStore.setState((state) => ({
    ...state,
    readIdentity: EMPTY_READ_IDENTITY,
    openFilePathsByWorkspace: {
      [WORKSPACE_ROOT]: [VALID_PATH, STALE_PATH],
    },
    activeFilePathByWorkspace: {
      [WORKSPACE_ROOT]: STALE_PATH,
    },
  }));
});

afterEach(() => {
  cleanup();
});

describe('useFileEditor', () => {
  it('恢复标签时丢弃当前工作区之外的历史路径，避免跨工作区读取', async () => {
    const { result } = renderHook(() => useFileEditor(WORKSPACE_ROOT));

    await waitFor(() => {
      expect(result.current.openFiles.map((file) => file.path)).toEqual([VALID_PATH]);
    });

    expect(workspaceClientMocks.readFile).toHaveBeenCalledTimes(1);
    expect(workspaceClientMocks.readFile).toHaveBeenCalledWith('token-test', VALID_PATH, {
      workspaceRoot: WORKSPACE_ROOT,
    });
    expect(workspaceClientMocks.readFile).not.toHaveBeenCalledWith(
      expect.anything(),
      STALE_PATH,
      expect.anything(),
    );
    expect(useUIStateStore.getState().openFilePathsByWorkspace[WORKSPACE_ROOT]).toEqual([
      VALID_PATH,
    ]);
    expect(useUIStateStore.getState().activeFilePathByWorkspace[WORKSPACE_ROOT]).toBeUndefined();

    act(() => {
      useUIStateStore.getState().setOpenFilePathsForWorkspace(WORKSPACE_ROOT, []);
    });
  });

  it('SSH 远端身份下saveFile 带身份下发写请求（写回已打通）', async () => {
    // 此前这里是「拦截并提示不支持」——网关 PUT /workspace/file 的 SSH 分支
    // 补齐后该限制已成过时约束，改为下发身份走远端写入。
    useUIStateStore.getState().setReadIdentity({
      sessionId: 'sess-ssh-1',
      sshConnectionId: null,
      // 边界根未知 ⇒ 保守下发会话身份（见 shouldSendSessionSshIdentity）。
      workspaceRoot: null,
      remote: true,
    });

    const { result } = renderHook(() => useFileEditor(WORKSPACE_ROOT));

    await waitFor(() => {
      expect(result.current.openFiles.map((file) => file.path)).toEqual([VALID_PATH]);
    });

    await act(async () => {
      await result.current.saveFile(VALID_PATH);
    });

    // 身份必须下发：缺它网关会写到本机同名路径（静默写错位置）。
    expect(workspaceClientMocks.writeFile).toHaveBeenCalledWith(
      expect.any(String),
      VALID_PATH,
      expect.any(String),
      expect.objectContaining({ sessionId: 'sess-ssh-1', workspaceRoot: WORKSPACE_ROOT }),
    );
    expect(result.current.saveError).toBeNull();

    act(() => {
      useUIStateStore.getState().setOpenFilePathsForWorkspace(WORKSPACE_ROOT, []);
    });
  });

  it('保存撞 409 冲突后暴露 saveConflictPath，forceSaveFile 带 force 重试并清空', async () => {
    const { result } = renderHook(() => useFileEditor(WORKSPACE_ROOT));
    await waitFor(() => {
      expect(result.current.openFiles.map((file) => file.path)).toEqual([VALID_PATH]);
    });

    workspaceClientMocks.writeFile.mockRejectedValueOnce(
      Object.assign(new Error('文件自上次读取后已被修改'), { status: 409 }),
    );
    await act(async () => {
      await result.current.saveFile(VALID_PATH);
    });
    expect(result.current.saveConflictPath).toBe(VALID_PATH);
    expect(result.current.saveError).toContain('已被修改');

    workspaceClientMocks.writeFile.mockResolvedValueOnce(undefined);
    await act(async () => {
      await result.current.forceSaveFile(VALID_PATH);
    });
    expect(workspaceClientMocks.writeFile).toHaveBeenLastCalledWith(
      expect.any(String),
      VALID_PATH,
      expect.any(String),
      expect.objectContaining({ force: true }),
    );
    expect(result.current.saveConflictPath).toBeNull();
    expect(result.current.saveError).toBeNull();

    act(() => {
      useUIStateStore.getState().setOpenFilePathsForWorkspace(WORKSPACE_ROOT, []);
    });
  });

  /**
   * 回归（2026-11-30 排障包 14 条 403）：
   *
   * 未绑定工作区的会话里 `workspacePath` 为 `null`，而预览请求会回落到
   * `identity.workspaceRoot`（默认工作区根）。旧实现只在 `workspacePath` 非空时
   * 才过滤候选，于是拿默认工作区的根去读别的项目的绝对路径 —— 网关对每条都回
   * 「目标路径超出当前工作区范围」，且因为「过滤没生效 ⇒ 清理也没生效」，同一批
   * 标签每次进入会话都要被拒一次。
   */
  it('workspacePath 为空时按实际请求根过滤，不把别的项目的路径发出去', async () => {
    const scope = '__session__:s-default-root';
    const defaultRoot = 'E:\\01.Projects\\OpenAWork-default';
    const inRoot = `${defaultRoot}\\notes.md`;
    const foreign = 'E:\\01.Projects\\OpenAWork\\src\\index.ts';
    useUIStateStore.setState((state) => ({
      ...state,
      readIdentity: { ...EMPTY_READ_IDENTITY, workspaceRoot: defaultRoot },
      openFilePathsByWorkspace: { [scope]: [inRoot, foreign] },
      activeFilePathByWorkspace: {},
    }));

    const { result } = renderHook(() => useFileEditor(null, scope));

    await waitFor(() => {
      expect(result.current.openFiles.map((file) => file.path)).toEqual([inRoot]);
    });

    expect(workspaceClientMocks.readFile).toHaveBeenCalledTimes(1);
    expect(workspaceClientMocks.readFile).toHaveBeenCalledWith('token-test', inRoot, {
      workspaceRoot: defaultRoot,
    });
    expect(workspaceClientMocks.readFile).not.toHaveBeenCalledWith(
      expect.anything(),
      foreign,
      expect.anything(),
    );

    // 桶最终只剩「当前根下真的恢复出来」的那条：sync effect 会把内存里的打开
    // 集合写回桶，读不出来的路径因此在本次会话里被淘汰。这是对的 —— 会话级桶
    // 只在同一会话内生效，而那些路径在这个会话的根下永远读不出来。
    //
    // **清理 effect 仍然只认权威根**（见 `hasAuthoritativeRoot`）：它不依赖
    // `openFiles`，切会话首帧 `readIdentity` 可能还是上一个会话的根，若拿它
    // 直接删桶就会把新会话的合法标签误删。真正兜住这一点的还有恢复 effect 的
    // `openFiles.length === 0` 早退。
    expect(useUIStateStore.getState().openFilePathsByWorkspace[scope]).toEqual([inRoot]);

    act(() => {
      useUIStateStore.getState().setOpenFilePathsForWorkspace(scope, []);
    });
  });

  it('边界根完全未知时不恢复任何标签，也不发起无边界读取', async () => {
    const scope = '__session__:s-no-root';
    useUIStateStore.setState((state) => ({
      ...state,
      readIdentity: EMPTY_READ_IDENTITY,
      openFilePathsByWorkspace: { [scope]: [VALID_PATH] },
      activeFilePathByWorkspace: {},
    }));

    const { result } = renderHook(() => useFileEditor(null, scope));

    // 等一个微任务回合，区分「不恢复」与「还没来得及恢复」。
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.openFiles).toEqual([]);
    expect(workspaceClientMocks.readFile).not.toHaveBeenCalled();

    act(() => {
      useUIStateStore.getState().setOpenFilePathsForWorkspace(scope, []);
    });
  });

  /**
   * 门控（线上观察到的 `/workspace/file` 预读）：`EditorBrowserWorkspace` 是
   * keep-alive 常驻挂载的，隐藏只靠 CSS（`width: 0` + `aria-hidden`），挂载不等于
   * 用户在看它。调用方传 `restoreEnabled: false` 时不得发起任何读取；转为可见后
   * 必须照常补读，且持久化路径不能丢（否则刷新后面板里的标签会凭空消失）。
   */
  it('restoreEnabled=false 时不预读，转为可见后才恢复上次打开的文件', async () => {
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useFileEditor(WORKSPACE_ROOT, undefined, { restoreEnabled: enabled }),
      { initialProps: { enabled: false } },
    );

    // 等清理 effect 跑完（它只写 store、不发请求），确认「没读」不是「还没来得及读」。
    await act(async () => {
      await Promise.resolve();
    });

    expect(workspaceClientMocks.readFile).not.toHaveBeenCalled();
    expect(result.current.openFiles).toEqual([]);

    rerender({ enabled: true });

    await waitFor(() => {
      expect(result.current.openFiles.map((file) => file.path)).toEqual([VALID_PATH]);
    });
    expect(workspaceClientMocks.readFile).toHaveBeenCalledTimes(1);
    expect(workspaceClientMocks.readFile).toHaveBeenCalledWith('token-test', VALID_PATH, {
      workspaceRoot: WORKSPACE_ROOT,
    });

    act(() => {
      useUIStateStore.getState().setOpenFilePathsForWorkspace(WORKSPACE_ROOT, []);
    });
  });
});
