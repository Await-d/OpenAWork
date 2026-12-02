// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceFileTreePanel } from './WorkspaceFileTreePanel.js';
import type { FileTreeNode } from '../../common/modal/WorkspacePickerModal.js';
import type { WorkspaceFileReadOptions } from '@openAwork/web-client';

type MockContextTarget = {
  readonly directoryPath: string;
  readonly name: string;
  readonly path: string;
  readonly type: 'file' | 'directory';
  readonly x: number;
  readonly y: number;
};

type MockTreeNode = {
  readonly name: string;
  readonly path: string;
  readonly type: 'file' | 'directory';
};

type MockSidebarState = {
  readonly applyCreatedEntry: ReturnType<typeof vi.fn>;
  readonly applyDeletedEntry: ReturnType<typeof vi.fn>;
  readonly applyRenamedEntry: ReturnType<typeof vi.fn>;
  readonly contextTarget: MockContextTarget;
  readonly ensureRootPath: ReturnType<typeof vi.fn>;
  fileTree: MockTreeNode[];
  fileTreeError: string | null;
  fileTreeLoading: boolean;
  readonly handleRefreshFileTree: ReturnType<typeof vi.fn>;
  readonly handleToggleDirWithLoad: ReturnType<typeof vi.fn>;
  readonly refreshDirectory: ReturnType<typeof vi.fn>;
  readonly setFileTreeError: ReturnType<typeof vi.fn>;
};

const authState = vi.hoisted(() => ({
  accessToken: 'token-test' as string | null,
  gatewayUrl: 'https://gateway.test',
}));

const uiState = vi.hoisted(() => ({
  activeFilePathByWorkspace: {} as Record<string, string | null>,
  bumpWorkspaceTreeVersion: vi.fn(),
  expandedDirsBySession: {} as Record<string, string[]>,
  fileTreeRootPath: '/workspace/demo' as string | null,
  removeSavedWorkspacePath: vi.fn(),
  setExpandedDirsForSession: vi.fn(),
}));

const sidebarState: MockSidebarState = vi.hoisted(() => ({
  applyCreatedEntry: vi.fn(),
  applyDeletedEntry: vi.fn(),
  applyRenamedEntry: vi.fn(),
  contextTarget: {
    directoryPath: '/workspace/demo/src',
    name: 'index.ts',
    path: '/workspace/demo/src/index.ts',
    type: 'file' as const,
    x: 12,
    y: 16,
  } satisfies MockContextTarget,
  ensureRootPath: vi.fn(async () => '/workspace/demo'),
  fileTree: [
    {
      name: 'index.ts',
      path: '/workspace/demo/src/index.ts',
      type: 'file' as const,
    },
  ] as MockTreeNode[],
  fileTreeError: null as string | null,
  fileTreeLoading: false,
  handleRefreshFileTree: vi.fn(),
  handleToggleDirWithLoad: vi.fn(),
  refreshDirectory: vi.fn(async () => true),
  setFileTreeError: vi.fn(),
}));

const workspaceClientMocks = vi.hoisted(() => ({
  createDirectory: vi.fn(async () => undefined),
  createFile: vi.fn(async () => undefined),
  deleteEntry: vi.fn(async () => undefined),
  renameEntry: vi.fn(async () => undefined),
}));

const sidebarHookCalls = vi.hoisted(() => ({
  lastOptions: null as {
    readonly expandedDirsArr: readonly string[];
    readonly expandedDirsSessionKey: string;
    readonly fetchTree?: (path: string, depth?: number) => Promise<FileTreeNode[]>;
  } | null,
}));

/**
 * SSH 读取身份（可覆写）。默认空身份 = 纯本地读取，请求与改动前一致。
 */
const readIdentity = vi.hoisted(() => ({
  current: {
    sessionId: null as string | null,
    sshConnectionId: null as string | null,
    workspaceRoot: null as string | null,
    remote: false,
  },
}));

vi.mock('@openAwork/web-client', () => ({
  createWorkspaceClient: () => workspaceClientMocks,
}));

vi.mock('../../../stores/auth/auth.js', () => ({
  useAuthStore: (
    selector?: (state: { accessToken: string | null; gatewayUrl: string }) => unknown,
  ) => {
    return typeof selector === 'function' ? selector(authState) : authState;
  },
}));

vi.mock('../../../stores/ui/uiState.js', () => ({
  EMPTY_EXPANDED_DIRS: [] as string[],
  normalizeExpandedDirsSessionKey: (sessionKey: string | null | undefined) => {
    const trimmed = typeof sessionKey === 'string' ? sessionKey.trim() : '';
    return trimmed.length > 0 ? trimmed : '__default__';
  },
  useUIStateStore: (
    selector?: (state: {
      activeFilePathByWorkspace: Record<string, string | null>;
      bumpWorkspaceTreeVersion: () => void;
      expandedDirsBySession: Record<string, string[]>;
      fileTreeRootPath: string | null;
      removeSavedWorkspacePath: (path: string) => void;
      setExpandedDirsForSession: (sessionKey: string | null | undefined, dirs: string[]) => void;
    }) => unknown,
  ) => {
    return typeof selector === 'function' ? selector(uiState) : uiState;
  },
  /**
   * SSH 读取身份。默认空身份 = 纯本地读取，请求参数与改动前一致；SSH 用例
   * 通过覆写该 mock 注入会话 / 连接身份。
   */
  useWorkspaceReadIdentity: () => readIdentity.current,
}));

vi.mock('./use-session-sidebar-file-tree-state.js', () => ({
  useSessionSidebarFileTreeState: (options: {
    readonly expandedDirsArr: readonly string[];
    readonly expandedDirsSessionKey: string;
  }) => {
    sidebarHookCalls.lastOptions = options;
    return {
      applyCreatedEntry: sidebarState.applyCreatedEntry,
      applyDeletedEntry: sidebarState.applyDeletedEntry,
      applyRenamedEntry: sidebarState.applyRenamedEntry,
      ensureRootPath: sidebarState.ensureRootPath,
      fileTree: sidebarState.fileTree,
      fileTreeError: sidebarState.fileTreeError,
      fileTreeLoading: sidebarState.fileTreeLoading,
      handleRefreshFileTree: sidebarState.handleRefreshFileTree,
      handleToggleDirWithLoad: sidebarState.handleToggleDirWithLoad,
      refreshDirectory: sidebarState.refreshDirectory,
      setFileTreeError: sidebarState.setFileTreeError,
    };
  },
}));

vi.mock('./SidebarHelpers.js', () => ({
  FileTreeView: ({
    onNodeContextMenu,
  }: {
    readonly onNodeContextMenu?: (target: MockContextTarget) => void;
  }) => (
    <button
      type="button"
      onContextMenu={(event) => {
        event.preventDefault();
        onNodeContextMenu?.(sidebarState.contextTarget);
      }}
    >
      文件树节点
    </button>
  ),
}));

function renderPanel() {
  return render(
    <WorkspaceFileTreePanel
      allowMutations={false}
      fetchTree={vi.fn(async () => [])}
      onOpenFile={vi.fn()}
    />,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  sidebarHookCalls.lastOptions = null;
  readIdentity.current.sessionId = null;
  readIdentity.current.sshConnectionId = null;
  readIdentity.current.workspaceRoot = null;
  readIdentity.current.remote = false;
  uiState.fileTreeRootPath = '/workspace/demo';
  uiState.expandedDirsBySession = {};
  sidebarState.fileTree = [
    {
      name: 'index.ts',
      path: '/workspace/demo/src/index.ts',
      type: 'file',
    },
  ];
  sidebarState.fileTreeError = null;
  sidebarState.fileTreeLoading = false;
});

afterEach(() => {
  cleanup();
});

describe('WorkspaceFileTreePanel', () => {
  it('只读模式隐藏根目录新建按钮，并且右键菜单不暴露变更操作', () => {
    renderPanel();

    expect(screen.queryByTitle('在根目录新建文件')).toBeNull();
    expect(screen.queryByTitle('在根目录新建文件夹')).toBeNull();

    fireEvent.contextMenu(screen.getByRole('button', { name: '文件树节点' }));

    expect(screen.getByRole('menu', { name: '文件树操作菜单' })).not.toBeNull();
    expect(screen.getByRole('menuitem', { name: '打开文件' })).not.toBeNull();
    expect(screen.getByRole('menuitem', { name: '复制完整路径' })).not.toBeNull();
    expect(screen.getByRole('menuitem', { name: /刷新/ })).not.toBeNull();
    expect(screen.queryByRole('menuitem', { name: /新建文件$/ })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /新建文件夹$/ })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /重命名/ })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /删除/ })).toBeNull();
  });

  it('只读模式在空目录时展示浏览型空状态文案', () => {
    sidebarState.fileTree = [];

    renderPanel();

    expect(screen.getByText('当前目录为空，可在此浏览目录并从工作区中打开文件')).not.toBeNull();
  });

  it('路径不兼容错误时展示切换工作区按钮', () => {
    sidebarState.fileTreeError =
      '当前网关运行在 Windows，无法访问 POSIX 路径：/home/await/project/00001.demo。请将会话工作区切换到当前设备可访问的目录。';

    const onSwitchWorkspace = vi.fn();
    render(
      <WorkspaceFileTreePanel
        allowMutations={false}
        fetchTree={vi.fn(async () => [])}
        onOpenFile={vi.fn()}
        onSwitchWorkspace={onSwitchWorkspace}
      />,
    );

    const btn = screen.getByRole('button', { name: '切换工作区' });
    fireEvent.click(btn);
    expect(onSwitchWorkspace).toHaveBeenCalledOnce();
  });

  it('路径不兼容但未提供 onSwitchWorkspace 时不展示切换按钮', () => {
    sidebarState.fileTreeError =
      '当前网关运行在 Windows，无法访问 POSIX 路径：/home/await/project/00001.demo。请将会话工作区切换到当前设备可访问的目录。';

    renderPanel();

    expect(screen.queryByRole('button', { name: '切换工作区' })).toBeNull();
  });

  describe('SSH 远程工作区身份注入', () => {
    /** 取出面板传给状态 hook 的 fetchTree 并调用，捕获它实际下发的身份参数。 */
    async function captureFetchTreeCalls(
      fetchTree: (
        path: string,
        depth?: number,
        readOptions?: WorkspaceFileReadOptions,
      ) => Promise<FileTreeNode[]>,
    ): Promise<Array<WorkspaceFileReadOptions | undefined>> {
      const seen: Array<WorkspaceFileReadOptions | undefined> = [];
      const wrapped: (
        path: string,
        depth?: number,
        readOptions?: WorkspaceFileReadOptions,
      ) => Promise<FileTreeNode[]> = async (path, depth, readOptions) => {
        seen.push(readOptions);
        return fetchTree(path, depth, readOptions);
      };

      render(
        <WorkspaceFileTreePanel
          allowMutations={false}
          fetchTree={wrapped}
          onOpenFile={vi.fn()}
          sessionId="sess-ssh"
        />,
      );

      const injected = sidebarHookCalls.lastOptions?.fetchTree;
      expect(injected).toBeTypeOf('function');
      await injected?.('/home/await/project/demo', 1);
      return seen;
    }

    it('会话身份优先下发 sessionId，使网关走 SSH 远端树', async () => {
      readIdentity.current.sessionId = 'sess-1';
      // 真实 SSH 会话的 `remote` 一定是 true（它是 sshConnectionId 的投影）。
      // 本地会话（remote 非 true + 边界根已知）按判据不下发身份，见下一条用例。
      readIdentity.current.remote = true;

      const seen = await captureFetchTreeCalls(vi.fn(async () => []));

      expect(seen[0]).toMatchObject({ sessionId: 'sess-1' });
    });

    it('本地会话不下发 sessionId：否则网关会把本机路径当远端路径去开 SFTP', async () => {
      // 2026-11-28 排障包：绑过 SSH 连接但没设远端目录的会话，侧栏展示的是本地
      // 默认工作区。此时带 sessionId 会让网关的 SSH 分支先于本地校验命中，
      // 69 条 `/workspace/file`、`/workspace/tree` 501 即此。
      readIdentity.current.sessionId = 'sess-local';
      readIdentity.current.remote = false;

      const seen = await captureFetchTreeCalls(vi.fn(async () => []));

      expect(seen[0]).toEqual({ workspaceRoot: '/workspace/demo' });
      expect(seen[0]).not.toHaveProperty('sessionId');
    });

    it('调用方没给边界根时用身份里的浏览根兜底（网关只认这个参数）', async () => {
      // 经典侧栏未传 `workspacePath`、会话也没绑定工作区时，store 的根为 null；
      // 此时必须回落到身份里的实际浏览根，否则网关的 `isLocalWorkspaceRoot`
      // 判不了本地，绑过 SSH 连接的会话会去开远端 SFTP。
      uiState.fileTreeRootPath = null;
      readIdentity.current.sessionId = 'sess-local';
      readIdentity.current.workspaceRoot = '/home/await/project/OpenAWork';

      const seen = await captureFetchTreeCalls(vi.fn(async () => []));

      expect(seen[0]).toEqual({ workspaceRoot: '/home/await/project/OpenAWork' });
    });

    it('会话身份缺席时用连接身份', async () => {
      readIdentity.current.sshConnectionId = 'conn-1';

      const seen = await captureFetchTreeCalls(vi.fn(async () => []));

      expect(seen[0]).toMatchObject({ sshConnectionId: 'conn-1' });
    });

    it('身份全空时仍是纯本地读取（不带任何 SSH 参数）', async () => {
      const seen = await captureFetchTreeCalls(vi.fn(async () => []));

      expect(seen[0]).toEqual({ workspaceRoot: '/workspace/demo' });
      expect(seen[0]).not.toHaveProperty('sessionId');
      expect(seen[0]).not.toHaveProperty('sshConnectionId');
    });
  });

  it('普通错误不展示切换工作区按钮', () => {
    sidebarState.fileTreeError = '读取文件树失败';

    render(
      <WorkspaceFileTreePanel
        allowMutations={false}
        fetchTree={vi.fn(async () => [])}
        onOpenFile={vi.fn()}
        onSwitchWorkspace={vi.fn()}
      />,
    );

    expect(screen.queryByRole('button', { name: '切换工作区' })).toBeNull();
  });

  it('把会话 key 与对应桶的展开目录传给文件树状态 hook', () => {
    uiState.expandedDirsBySession = { 'session-a': ['/workspace/demo/src'] };

    render(
      <WorkspaceFileTreePanel
        allowMutations={false}
        fetchTree={vi.fn(async () => [])}
        onOpenFile={vi.fn()}
        sessionId="session-a"
      />,
    );

    expect(sidebarHookCalls.lastOptions?.expandedDirsSessionKey).toBe('session-a');
    expect(sidebarHookCalls.lastOptions?.expandedDirsArr).toEqual(['/workspace/demo/src']);
  });

  it('无会话时使用默认桶', () => {
    renderPanel();

    expect(sidebarHookCalls.lastOptions?.expandedDirsSessionKey).toBe('__default__');
  });
});
