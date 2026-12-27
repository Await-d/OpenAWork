import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createWorkspaceClient, type WorkspaceFileReadOptions } from '@openAwork/web-client';
import { promptAction } from '@openAwork/shared-ui';
import { useAuthStore } from '../../../stores/auth/auth.js';
import {
  EMPTY_EXPANDED_DIRS,
  normalizeExpandedDirsSessionKey,
  useUIStateStore,
  useWorkspaceReadIdentity,
} from '../../../stores/ui/uiState.js';
import {
  buildPreviewReadAttempts,
  runWithReadIdentityFallback,
} from '../../../utils/file/preview-read-identity.js';
import { useSessionSidebarFileTreeState } from './use-session-sidebar-file-tree-state.js';
import FileTreeContextMenu from '../file-tree/FileTreeContextMenu.js';
import {
  copyTextToClipboard,
  getFileTreeRelativePath,
  isValidFileTreeEntryName,
  joinFileTreePath,
} from '../file-tree/file-tree-actions.js';
import { useOpenPathInSystem } from '../file-tree/use-open-path-in-system.js';
import {
  useFileTreeBatchActions,
  type UseFileTreeBatchActionsResult,
} from '../file-tree/use-file-tree-batch-actions.js';
import {
  useFileTreeSelection,
  type UseFileTreeSelectionResult,
} from '../file-tree/use-file-tree-selection.js';
import { resolveFileTreeContextSelection } from '../file-tree/file-tree-selection.js';
import { FileTreeView, type FileTreeContextTarget } from './SidebarHelpers.js';
import type { FileTreeNode } from '../../common/modal/WorkspacePickerModal.js';
import { toast } from '../../common/feedback/ToastNotification.js';
import { dispatchComposerReference } from '../../../utils/chat/composer-reference-events.js';
import {
  notifyWorkspaceFileRenamed,
  notifyWorkspaceFilesDeleted,
} from '../../../utils/file/workspace-file-entry-events.js';
import { getParentPath } from '../../../utils/workspace-path.js';

function getParentDir(path: string): string {
  return getParentPath(path) ?? path;
}

type FileTreeContextMenuState = FileTreeContextTarget & {
  targetType: 'root' | FileTreeContextTarget['type'];
};

const ICON_BTN_STYLE: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: 22,
  height: 22,
  borderRadius: 5,
  background: 'transparent',
  border: 'none',
  color: 'var(--fg-muted)',
  cursor: 'pointer',
  padding: 0,
  flexShrink: 0,
};

export interface WorkspaceFileTreePanelProps {
  /** Called when the user clicks a file in the tree. */
  onOpenFile?: (path: string) => void;
  /**
   * Fetch tree data for a given path.
   *
   * 第三个参数是 SSH 远程工作区的读取身份，由本面板注入（见下方
   * `fetchTreeWithIdentity`）：会话身份优先、其次连接身份。实现方可以忽略
   * 该参数——忽略时退化为纯本地读取，请求与改动前一致。
   */
  fetchTree: (
    path: string,
    depth?: number,
    readOptions?: WorkspaceFileReadOptions,
  ) => Promise<FileTreeNode[]>;
  /** Whether the panel is actively visible (controls data loading). */
  active?: boolean;
  /** Optional callback to create a new session from a directory right-click. */
  onCreateSession?: (directoryPath: string) => void;
  /**
   * Optional workspace path override. When provided, this takes precedence
   * over the store's `fileTreeRootPath` — useful for contexts like the
   * chat editor pane where the tree should reflect the current session's
   * working directory rather than the globally selected workspace.
   */
  workspacePath?: string | null;
  /**
   * Visual variant:
   * - `'sidebar'` (default): card-style header with border + radius, for
   *   standalone sidebar columns.
   * - `'embedded'`: flat IDE-style — no card border, compact header,
   *   borderless search, tighter spacing. For embedding inside an editor
   *   panel where the parent already provides structural chrome.
   */
  variant?: 'sidebar' | 'embedded';
  allowMutations?: boolean;
  sessionId?: string | null;
  /** Optional className / style overrides for the root container. */
  className?: string;
  style?: React.CSSProperties;
  /**
   * Called when the user clicks "切换工作区" in the path-incompatible
   * error state. When omitted the button is hidden.
   */
  onSwitchWorkspace?: () => void;
}

/**
 * 完整的工作区文件树面板——从 SessionSidebar 的 files tab 提取。
 *
 * 包含：工作区目录头部（路径展示、新建文件/文件夹、刷新）、搜索过滤、
 * FileTreeView 以及右键上下文菜单（打开、复制路径、引用到对话、
 * 新建、删除、重命名等）。
 *
 * 可在侧边栏、编辑器面板等任何需要文件浏览的位置复用。
 */
/**
 * 文件树条目创建的统一包装：try → catch 交给 `onError`（window.alert 提示）。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 try 内的值块（`...(cond ? … : {})`、三元），
 * 本组件这处 try 会让整个组件脱靶（实测）。语义逐字照搬。
 */
async function runFileTreeEntryActionOnce(ctx: {
  onError: (error: unknown) => void;
  run: () => Promise<void>;
}): Promise<void> {
  try {
    await ctx.run();
  } catch (error) {
    ctx.onError(error);
  }
}

export function WorkspaceFileTreePanel({
  onOpenFile,
  fetchTree,
  active = true,
  onCreateSession,
  workspacePath: workspacePathOverride,
  variant = 'sidebar',
  allowMutations = true,
  sessionId = null,
  className,
  style,
  onSwitchWorkspace,
}: WorkspaceFileTreePanelProps) {
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const accessToken = useAuthStore((s) => s.accessToken);
  // 去 useMemo：createWorkspaceClient 本身是轻量工厂；编译器会对结果按
  // (gatewayUrl) 自动 memo。保留手写 memo 会让编译器报
  // 「Existing memoization could not be preserved」而放弃优化整个组件。
  const workspaceClient = createWorkspaceClient(gatewayUrl);

  const {
    fileTreeRootPath: storeFileTreeRootPath,
    expandedDirsBySession,
    setExpandedDirsForSession,
    activeFilePathByWorkspace,
    bumpWorkspaceTreeVersion,
  } = useUIStateStore();

  const expandedDirsSessionKey = normalizeExpandedDirsSessionKey(sessionId);
  const expandedDirsArr = expandedDirsBySession[expandedDirsSessionKey] ?? EMPTY_EXPANDED_DIRS;

  // 当外部传入 workspacePath 时，覆盖 store 中的 fileTreeRootPath，
  // 让文件树反映当前会话的工作目录而非全局选中的工作区。
  const fileTreeRootPath = workspacePathOverride ?? storeFileTreeRootPath;

  const uiActiveFilePath =
    activeFilePathByWorkspace[
      fileTreeRootPath && fileTreeRootPath.trim().length > 0 ? fileTreeRootPath : '__default__'
    ] ?? null;

  const expandedDirs = new Set(expandedDirsArr);
  const setExpandedDirs = (updater: Set<string> | ((prev: Set<string>) => Set<string>)) => {
    const next = typeof updater === 'function' ? updater(new Set(expandedDirsArr)) : updater;
    setExpandedDirsForSession(expandedDirsSessionKey, Array.from(next));
  };

  const [fileTreeFilter, setFileTreeFilter] = useState('');
  const [fileTreeContextMenu, setFileTreeContextMenu] = useState<FileTreeContextMenuState | null>(
    null,
  );
  // 桌面端 + 本机网关才支持「在系统中打开」，否则菜单里不出现这一项。
  const { canOpen, unavailableReason, openInSystem } = useOpenPathInSystem();
  const hasSelectedWorkspace = fileTreeRootPath !== null;

  const readIdentity = useWorkspaceReadIdentity();

  /**
   * 用 SSH 读取身份包装外部 `fetchTree`。
   *
   * 背景：文件树此前从不带身份请求，`/workspace/tree` 也没有 SSH 分支，于是
   * SSH 绑定会话（网关在 Windows、工作区是远端 POSIX 路径）必然拿到 400
   * 「当前网关运行在 Windows，无法访问 POSIX 路径：…」，并被原样渲染到面板上。
   *
   * 这里复用与文件预览完全相同的一套候选顺序（会话身份 → 连接身份 → 纯本地）
   * 与回退判据（仅「跨主机路径不兼容」才换身份重试），因此侧边栏树与点击预览
   * 的行为一致：SSH 会话读远端树，本地会话的请求参数与改动前逐字节相同。
   */
  const fetchTreeWithIdentity = async (path: string, depth?: number): Promise<FileTreeNode[]> => {
    const attempts = buildPreviewReadAttempts(fileTreeRootPath, readIdentity);
    return runWithReadIdentityFallback(attempts, (readOptions) =>
      fetchTree(path, depth, readOptions),
    );
  };

  const {
    applyCreatedEntry,
    applyDeletedEntry,
    applyRenamedEntry,
    ensureRootPath,
    fileTree,
    fileTreeError,
    fileTreeLoading,
    handleRefreshFileTree,
    handleToggleDirWithLoad,
    refreshDirectory,
    setFileTreeError,
  } = useSessionSidebarFileTreeState({
    active,
    expandedDirsArr,
    expandedDirsSessionKey,
    fetchTree: fetchTreeWithIdentity,
    fileTreeRootPath,
    setExpandedDirs,
  });

  const isPathIncompatibleError =
    fileTreeError !== null && fileTreeError.includes('无法访问') && fileTreeError.includes('路径');

  useEffect(() => {
    setFileTreeContextMenu(null);
  }, [fileTreeRootPath]);

  const refreshDirectoryWithVersion = async (directoryPath: string): Promise<boolean> => {
    const refreshed = await refreshDirectory(directoryPath);
    if (refreshed) {
      bumpWorkspaceTreeVersion();
    }
    return refreshed;
  };

  /**
   * 写操作的 SSH 读取身份。
   *
   * 与读路径同一个来源（`readIdentity` + `fileTreeRootPath`）。缺失时网关按本机
   * 路径写入，SSH 远端工作区下会「假成功」——远端并没有该条目，但 UI 仍把它
   * 插进了树。
   */
  // 面板的 `sessionId` prop 与 store 里的 readIdentity 可能不一致（例如面板
  // 复用为只读浏览时），优先用 readIdentity 的会话身份。
  const identitySessionId = readIdentity.sessionId ?? (sessionId ? String(sessionId) : null);
  const sshConnectionId = readIdentity.sshConnectionId;
  const writeIdentity = {
    ...(identitySessionId ? { sessionId: identitySessionId } : {}),
    ...(!identitySessionId && sshConnectionId ? { sshConnectionId } : {}),
    ...(fileTreeRootPath ? { workspaceRoot: fileTreeRootPath } : {}),
  };

  // ── 多选 / 键盘 / 拖拽 / 批量操作 ──────────────────────────────────
  //
  // 两个 hook 互相需要对方：选中模型要「删除时调批量编排」，编排完成后又要
  // 「裁剪选中集合」。用 ref 打破循环——ref 的写入放在 effect 里而不是渲染期，
  // 避免 React 19 对 render-phase ref write 的告警；而这两处读取都发生在事件
  // 回调或异步收尾里，那时 effect 必然已经跑过。
  const selectionRef = useRef<UseFileTreeSelectionResult | null>(null);
  const batchRef = useRef<UseFileTreeBatchActionsResult | null>(null);

  const batchActions = useFileTreeBatchActions({
    client: workspaceClient,
    accessToken,
    identity: writeIdentity,
    nodes: fileTree,
    onEntriesDeleted: (paths) => {
      for (const path of paths) applyDeletedEntry(path);
      notifyWorkspaceFilesDeleted({ workspaceRoot: fileTreeRootPath, deletedPaths: paths });
    },
    onEntryMoved: (input) => {
      applyRenamedEntry(input);
      notifyWorkspaceFileRenamed({
        workspaceRoot: fileTreeRootPath,
        oldPath: input.oldPath,
        newPath: input.newPath,
      });
    },
    // 刷新按目录去重由 hook 负责；这里只把每个目录真正刷新一遍并推进树版本，
    // 否则文件预览与树缓存会停在旧内容。
    onRefreshDirectories: (directories) => {
      for (const directory of directories) void refreshDirectoryWithVersion(directory);
      bumpWorkspaceTreeVersion();
    },
    onSelectionPruned: (removedPaths) => selectionRef.current?.pruneSelection(removedPaths),
    onSelectionRemapped: (moves) => selectionRef.current?.remapSelection(moves),
  });

  const selection = useFileTreeSelection({
    nodes: fileTree,
    expandedDirs,
    filter: fileTreeFilter,
    allowMutations,
    onToggleDir: (path) => void handleToggleDirWithLoad(path),
    onOpenFile: (path) => onOpenFile?.(path),
    // 内联构造菜单目标：`handleNodeContextMenu` 定义在下方，直接引用会踩 const 的 TDZ。
    onOpenContextMenu: (target) => setFileTreeContextMenu({ ...target, targetType: target.type }),
    onRequestDelete: (paths) => batchRef.current?.requestDelete(paths),
    onRequestRename: (path) => batchRef.current?.requestRename(path),
    onRequestMove: (paths, targetDirectoryPath) =>
      batchRef.current?.requestMove(paths, targetDirectoryPath),
  });

  useEffect(() => {
    selectionRef.current = selection;
    batchRef.current = batchActions;
  });

  // 把 try/catch（含 try 内 `throw`）改成 `.catch()` 链：编译器对「try 内 throw」会放弃优化
  // 整个组件；`.catch` 里重抛的语义与原来逐字一致（错误文案归一后抛出）。
  const createWorkspaceFile = async (path: string): Promise<void> => {
    await workspaceClient
      .createFile(accessToken ?? '', path, '', writeIdentity)
      .catch((err: unknown) => {
        throw new Error(err instanceof Error ? err.message : '新建文件失败');
      });
  };

  const createWorkspaceDirectory = async (path: string): Promise<void> => {
    await workspaceClient
      .createDirectory(accessToken ?? '', path, writeIdentity)
      .catch((err: unknown) => {
        throw new Error(err instanceof Error ? err.message : '新建文件夹失败');
      });
  };

  const handleCreateEntry = async (
    entryType: 'file' | 'directory',
    directoryPath: string,
    locationLabel: string,
  ) => {
    const defaultName = entryType === 'file' ? 'untitled.ts' : 'new-folder';
    // `window.prompt` / `window.alert` 在 Tauri WebView 里都不可用（前者恒返回
    // null，后者被静默忽略），桌面端会表现成「点了没反应」。统一走应用内模态。
    const entryTypeLabel = entryType === 'file' ? '文件' : '文件夹';
    // 校验放进弹窗（与 team 侧栏 createEntryAt 同口径）：失败时内联报错、
    // 弹窗不关，用户不用重输一遍。
    const input = await promptAction({
      title: `新建${entryTypeLabel}`,
      description: `在“${locationLabel}”中新建${entryTypeLabel}`,
      label: `${entryTypeLabel}名称`,
      defaultValue: defaultName,
      confirmLabel: '创建',
      validate: (value) =>
        isValidFileTreeEntryName(value)
          ? null
          : '名称不能为空、不能包含 / 或 \\，且不能使用受隐藏规则影响的目录名。',
    });

    if (input === null) {
      return;
    }

    const entryName = input.trim();
    // 兜底校验（`validate` 只在应用内弹窗生效，降级到原生 prompt 时不执行）。
    if (!isValidFileTreeEntryName(entryName)) {
      toast('名称不能为空、不能包含 / 或 \\，且不能使用受隐藏规则影响的目录名', 'warning');
      return;
    }

    const nextPath = joinFileTreePath(directoryPath, entryName);

    // try/catch 下沉到模块级 `runFileTreeEntryActionOnce`（见其注释）。
    await runFileTreeEntryActionOnce({
      onError: (error) => {
        toast(error instanceof Error ? error.message : '创建失败', 'error');
      },
      run: async () => {
        setFileTreeError(null);
        if (entryType === 'file') {
          await createWorkspaceFile(nextPath);
        } else {
          await createWorkspaceDirectory(nextPath);
        }
        applyCreatedEntry({
          directoryPath,
          entry: {
            path: nextPath,
            name: entryName,
            type: entryType === 'file' ? 'file' : 'directory',
            ...(entryType === 'directory' ? { children: [] } : {}),
          },
        });

        const refreshed = await refreshDirectoryWithVersion(directoryPath);
        if (!refreshed) {
          bumpWorkspaceTreeVersion();
          setFileTreeError(
            `已创建${entryType === 'file' ? '文件' : '文件夹'}，但目录刷新失败，请手动刷新后确认`,
          );
        }

        if (entryType === 'file') {
          onOpenFile?.(nextPath);
        }
      },
    });
  };

  const handleCreateRootEntry = (entryType: 'file' | 'directory') => {
    void (async () => {
      const rootPath = await ensureRootPath();
      if (!rootPath) {
        return;
      }
      await handleCreateEntry(entryType, rootPath, '工作区根目录');
    })();
  };

  /**
   * 右键菜单的作用集合。
   *
   * 落在已选中项上时作用于整批，否则只作用于该项（见
   * `resolveFileTreeContextSelection`）。菜单标题与所有动作都读这一份，避免
   * 「标题写 3 项、删除只删 1 个」这种两处口径分叉。
   */
  const contextSelectionPaths = fileTreeContextMenu
    ? resolveFileTreeContextSelection({
        targetPath: fileTreeContextMenu.path,
        selectedPaths: selection.selectedPaths,
      })
    : [];

  const handleCopyFileTreePath = (path: string, label: string) => {
    void copyTextToClipboard(path)
      .then(() => toast(`已复制${label}`, 'success'))
      .catch((error: unknown) => {
        toast(error instanceof Error ? error.message : '复制失败', 'error');
      });
  };

  /**
   * 多选时一次复制 N 个完整路径（换行分隔），单选时与改造前逐字一致。
   *
   * 不用 `\r\n`：终端 / shell / 编辑器都能直接消费 `\n` 清单，而 CRLF 粘到
   * bash 里会多出尾随的 `\r`，表现为「路径看着对却找不到文件」。
   */
  const handleCopyContextPaths = () => {
    if (contextSelectionPaths.length === 0) return;
    const label =
      contextSelectionPaths.length > 1 ? `${contextSelectionPaths.length} 个完整路径` : '完整路径';
    handleCopyFileTreePath(contextSelectionPaths.join('\n'), label);
  };

  const handleReferenceFileTreeTargets = () => {
    if (contextSelectionPaths.length === 0) return;
    const references = contextSelectionPaths.map((path) => {
      const relativePath = getFileTreeRelativePath(fileTreeRootPath, path);
      return `@${relativePath ?? path}`;
    });
    // 尾随空格让用户能直接接着输入：与单条引用的手感保持一致。
    dispatchComposerReference(`${references.join(' ')} `);
    toast(
      contextSelectionPaths.length > 1
        ? `已引用 ${contextSelectionPaths.length} 项到输入框`
        : '已引用到输入框',
      'success',
    );
  };

  const handleOpenRootContextMenu = (event: React.MouseEvent<HTMLElement>) => {
    event.preventDefault();
    const x = event.clientX;
    const y = event.clientY;

    void (async () => {
      const rootPath = await ensureRootPath();
      if (!rootPath) {
        return;
      }
      setFileTreeContextMenu({
        path: rootPath,
        name: '工作区根目录',
        type: 'directory',
        targetType: 'root',
        directoryPath: rootPath,
        x,
        y,
      });
    })();
  };

  const handleNodeContextMenu = (target: FileTreeContextTarget) => {
    setFileTreeContextMenu({ ...target, targetType: target.type });
  };

  // ── Variant-driven styles ──────────────────────────────────────────
  const isEmbedded = variant === 'embedded';

  const rootGap = isEmbedded ? 0 : 8;
  const rootPadding = isEmbedded ? '0' : undefined;

  const headerStyle: React.CSSProperties = isEmbedded
    ? {
        display: 'flex',
        alignItems: 'center',
        gap: 4,
        padding: '6px 8px 5px',
        flexShrink: 0,
        borderBottom: '1px solid var(--border-subtle)',
        background: 'transparent',
      }
    : {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        padding: '8px 8px 7px',
        borderRadius: 8,
        border: '1px solid var(--border-subtle)',
        background: 'color-mix(in oklab, var(--bg-overlay) 82%, var(--bg-base) 18%)',
      };

  const toolBtnSize = isEmbedded
    ? { width: 22, height: 22, borderRadius: 5 }
    : { width: 26, height: 26, borderRadius: 7 };

  const searchWrapStyle: React.CSSProperties = isEmbedded
    ? {
        display: 'flex',
        alignItems: 'center',
        gap: 5,
        padding: '4px 8px',
        background: 'transparent',
        borderBottom: '1px solid var(--border-subtle)',
      }
    : {
        display: 'flex',
        alignItems: 'center',
        gap: 5,
        padding: '4px 8px',
        borderRadius: 6,
        border: '1px solid var(--border-subtle)',
        background: 'var(--bg-overlay)',
      };

  const treePadding = isEmbedded ? '4px 0' : undefined;
  const rootActionHint = allowMutations
    ? hasSelectedWorkspace
      ? '右键可在根目录新建文件或文件夹'
      : '请先选择工作区'
    : hasSelectedWorkspace
      ? '右键可刷新目录或复制路径'
      : '请先选择工作区';

  return (
    <>
      <div
        className={className}
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: rootGap,
          padding: rootPadding,
          ...style,
        }}
      >
        {/* 工作区目录头部 */}
        <div style={headerStyle}>
          <button
            type="button"
            onContextMenu={handleOpenRootContextMenu}
            title={rootActionHint}
            style={{
              display: 'flex',
              flexDirection: isEmbedded ? 'row' : 'column',
              alignItems: isEmbedded ? 'center' : 'flex-start',
              gap: isEmbedded ? 6 : 2,
              minWidth: 0,
              flex: 1,
              padding: 0,
              border: 'none',
              background: 'transparent',
              cursor: 'default',
              textAlign: 'left',
            }}
          >
            {isEmbedded ? (
              <>
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="var(--accent)"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  style={{ flexShrink: 0 }}
                >
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                </svg>
                <span
                  style={{
                    fontSize: 12,
                    color: 'var(--fg-strong)',
                    fontWeight: 600,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={fileTreeRootPath ?? '尚未选择工作区'}
                >
                  {fileTreeRootPath
                    ? fileTreeRootPath.split('/').pop() || fileTreeRootPath
                    : '尚未选择工作区'}
                </span>
              </>
            ) : (
              <>
                <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--fg-muted)' }}>
                  工作区目录
                </span>
                <span
                  style={{
                    fontSize: 11,
                    color: 'var(--fg-default)',
                    fontWeight: 600,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={fileTreeRootPath ?? '尚未选择工作区'}
                >
                  {fileTreeRootPath ?? '尚未选择工作区'}
                </span>
              </>
            )}
          </button>
          {allowMutations ? (
            <>
              <button
                type="button"
                title={hasSelectedWorkspace ? '在根目录新建文件' : '请先选择工作区'}
                onClick={() => handleCreateRootEntry('file')}
                disabled={fileTreeLoading || !hasSelectedWorkspace}
                className="icon-btn"
                style={{
                  ...ICON_BTN_STYLE,
                  ...toolBtnSize,
                  opacity: fileTreeLoading || !hasSelectedWorkspace ? 0.5 : 1,
                }}
              >
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                  <polyline points="14 2 14 8 20 8" />
                  <line x1="12" y1="12" x2="12" y2="18" />
                  <line x1="9" y1="15" x2="15" y2="15" />
                </svg>
              </button>
              <button
                type="button"
                title={hasSelectedWorkspace ? '在根目录新建文件夹' : '请先选择工作区'}
                onClick={() => handleCreateRootEntry('directory')}
                disabled={fileTreeLoading || !hasSelectedWorkspace}
                className="icon-btn"
                style={{
                  ...ICON_BTN_STYLE,
                  ...toolBtnSize,
                  opacity: fileTreeLoading || !hasSelectedWorkspace ? 0.5 : 1,
                }}
              >
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                  <line x1="12" y1="11" x2="12" y2="17" />
                  <line x1="9" y1="14" x2="15" y2="14" />
                </svg>
              </button>
            </>
          ) : null}
          <button
            type="button"
            title={hasSelectedWorkspace ? '刷新目录' : '请先选择工作区'}
            onClick={handleRefreshFileTree}
            disabled={fileTreeLoading || !hasSelectedWorkspace}
            className="icon-btn"
            style={{
              ...ICON_BTN_STYLE,
              ...toolBtnSize,
              opacity: fileTreeLoading || !hasSelectedWorkspace ? 0.5 : 1,
            }}
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <polyline points="23 4 23 10 17 10" />
              <polyline points="1 20 1 14 7 14" />
              <path d="M3.51 9a9 9 0 0 1 14.13-3.36L23 10" />
              <path d="M20.49 15a9 9 0 0 1-14.13 3.36L1 14" />
            </svg>
          </button>
        </div>

        {/* 错误提示 */}
        {fileTreeError && (
          <div
            style={{
              padding: '8px 10px',
              margin: isEmbedded ? '0 8px' : undefined,
              borderRadius: isEmbedded ? 6 : 8,
              border: '1px solid color-mix(in oklab, var(--danger) 32%, var(--border-default) 68%)',
              background: 'color-mix(in oklab, var(--danger) 10%, var(--bg-overlay) 90%)',
              color: 'var(--fg-default)',
              fontSize: 11,
              lineHeight: 1.5,
              flexShrink: 0,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <span>{fileTreeError}</span>
            {isPathIncompatibleError && onSwitchWorkspace && (
              <button
                type="button"
                onClick={onSwitchWorkspace}
                style={{
                  alignSelf: 'flex-start',
                  padding: '4px 10px',
                  borderRadius: 5,
                  border:
                    '1px solid color-mix(in oklab, var(--accent) 40%, var(--border-default) 60%)',
                  background: 'color-mix(in oklab, var(--accent) 12%, var(--bg-overlay) 88%)',
                  color: 'var(--accent)',
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                切换工作区
              </button>
            )}
          </div>
        )}

        {/* 加载/空/文件树 */}
        {fileTreeLoading ? (
          <p
            style={{
              padding: '24px 8px',
              textAlign: 'center',
              fontSize: 12,
              color: 'var(--fg-muted)',
            }}
          >
            加载中…
          </p>
        ) : !hasSelectedWorkspace ? (
          <p
            style={{
              padding: '24px 8px',
              textAlign: 'center',
              fontSize: 12,
              color: 'var(--fg-muted)',
              lineHeight: 1.6,
            }}
          >
            请先选择工作区，文件树才会显示对应目录内容
          </p>
        ) : fileTree.length === 0 ? (
          <p
            style={{
              padding: '24px 8px',
              textAlign: 'center',
              fontSize: 12,
              color: 'var(--fg-muted)',
            }}
          >
            {allowMutations
              ? '当前目录为空，可使用上方按钮或右键新建文件 / 文件夹'
              : '当前目录为空，可在此浏览目录并从工作区中打开文件'}
          </p>
        ) : (
          <>
            {/* 文件搜索 */}
            <div style={{ padding: isEmbedded ? 0 : '0 0 6px', flexShrink: 0 }}>
              <div style={searchWrapStyle}>
                <svg
                  width="11"
                  height="11"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="var(--fg-muted)"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  style={{ flexShrink: 0 }}
                >
                  <circle cx="11" cy="11" r="8" />
                  <path d="m21 21-4.35-4.35" />
                </svg>
                <input
                  type="text"
                  placeholder="过滤文件…"
                  value={fileTreeFilter}
                  onChange={(e) => setFileTreeFilter(e.target.value)}
                  style={{
                    flex: 1,
                    border: 'none',
                    outline: 'none',
                    background: 'transparent',
                    color: 'var(--text-1)',
                    fontSize: 11,
                    padding: 0,
                  }}
                />
                {fileTreeFilter && (
                  <button
                    type="button"
                    onClick={() => setFileTreeFilter('')}
                    style={{
                      width: 14,
                      height: 14,
                      borderRadius: 7,
                      border: 'none',
                      background: 'var(--text-4)',
                      color: 'var(--bg-overlay)',
                      fontSize: 9,
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}
                  >
                    ✕
                  </button>
                )}
              </div>
            </div>

            {/* 文件树 */}
            {/* `containerProps` 提供 tabIndex / 键盘处理 / aria-activedescendant；
                挂在这一层（而不是 FileTreeView 根节点）是因为滚动容器在这里，
                键盘焦点必须落在可滚动的那个元素上，方向键才能连带滚动视口。 */}
            <div
              {...selection.containerProps}
              style={{
                flex: 1,
                overflow: 'auto',
                padding: treePadding,
                // 键盘焦点环：树是 composite widget，焦点在容器上、活动项由
                // aria-activedescendant 指示，因此容器本身需要可见的 focus ring。
                outline: 'none',
                borderRadius: 6,
              }}
            >
              <FileTreeView
                nodes={fileTree}
                expandedDirs={expandedDirs}
                onOpenFile={onOpenFile}
                onToggleDir={(path) => void handleToggleDirWithLoad(path)}
                onNodeContextMenu={handleNodeContextMenu}
                filter={fileTreeFilter}
                activeFilePath={uiActiveFilePath}
                selection={selection.binding}
              />
            </div>
          </>
        )}
      </div>

      {/* 右键上下文菜单 */}
      {fileTreeContextMenu &&
        createPortal(
          <FileTreeContextMenu
            x={fileTreeContextMenu.x}
            y={fileTreeContextMenu.y}
            targetLabel={
              fileTreeContextMenu.targetType === 'root' ? '工作区根目录' : fileTreeContextMenu.name
            }
            targetType={fileTreeContextMenu.targetType}
            relativePath={getFileTreeRelativePath(fileTreeRootPath, fileTreeContextMenu.path)}
            canOpen={fileTreeContextMenu.targetType === 'file' && Boolean(onOpenFile)}
            canCreateSession={Boolean(fileTreeContextMenu.path)}
            onClose={() => setFileTreeContextMenu(null)}
            onOpen={() => {
              if (fileTreeContextMenu.targetType === 'file') {
                onOpenFile?.(fileTreeContextMenu.path);
              }
            }}
            onCopyPath={handleCopyContextPaths}
            canOpenInSystem={canOpen}
            unavailableReason={unavailableReason}
            selectionCount={contextSelectionPaths.length > 1 ? contextSelectionPaths.length : 1}
            onOpenInSystem={canOpen ? () => openInSystem(fileTreeContextMenu.path) : undefined}
            onCopyRelativePath={() => {
              const relativePath = getFileTreeRelativePath(
                fileTreeRootPath,
                fileTreeContextMenu.path,
              );
              if (relativePath) {
                handleCopyFileTreePath(relativePath, '相对路径');
              }
            }}
            onReferenceInChat={handleReferenceFileTreeTargets}
            onCreateSession={
              onCreateSession &&
              (fileTreeContextMenu.targetType === 'root' ||
                fileTreeContextMenu.targetType === 'directory')
                ? () => onCreateSession(fileTreeContextMenu.path)
                : undefined
            }
            onCreateFile={
              allowMutations
                ? () => {
                    const label =
                      fileTreeContextMenu.targetType === 'root'
                        ? '工作区根目录'
                        : fileTreeContextMenu.targetType === 'file'
                          ? `${fileTreeContextMenu.name} 所在目录`
                          : fileTreeContextMenu.name;
                    void handleCreateEntry('file', fileTreeContextMenu.directoryPath, label);
                  }
                : undefined
            }
            onCreateFolder={
              allowMutations
                ? () => {
                    const label =
                      fileTreeContextMenu.targetType === 'root'
                        ? '工作区根目录'
                        : fileTreeContextMenu.targetType === 'file'
                          ? `${fileTreeContextMenu.name} 所在目录`
                          : fileTreeContextMenu.name;
                    void handleCreateEntry('directory', fileTreeContextMenu.directoryPath, label);
                  }
                : undefined
            }
            onRefresh={() => {
              void refreshDirectoryWithVersion(fileTreeContextMenu.directoryPath);
            }}
            onDelete={
              allowMutations && fileTreeContextMenu.targetType !== 'root'
                ? () => {
                    // 单选与多选走同一条编排：确认弹窗、分批、逐条结果、刷新、
                    // 选中裁剪都在 `useFileTreeBatchActions` 里，两边共用一份语义。
                    batchActions.requestDelete(contextSelectionPaths);
                  }
                : undefined
            }
            onRename={
              allowMutations && fileTreeContextMenu.targetType !== 'root'
                ? () => {
                    const targetPath = fileTreeContextMenu.path;
                    const targetName = fileTreeContextMenu.name;
                    void (async () => {
                      // 与 F2 同口径（`useFileTreeBatchActions.requestRename`）：
                      // 原生 prompt 在桌面端不可用，两条入口必须走同一个模态。
                      const newName = await promptAction({
                        title: '重命名',
                        description: `重命名「${targetName}」`,
                        label: '新名称',
                        defaultValue: targetName,
                        confirmLabel: '重命名',
                        validate: (value) =>
                          value === targetName
                            ? '新名称与原名称相同'
                            : isValidFileTreeEntryName(value)
                              ? null
                              : '名称不能为空、不能包含 / 或 \\，且不能使用受隐藏规则影响的目录名。',
                      });
                      if (newName === null) return;
                      if (newName === targetName) return;
                      // 兜底校验（同 createEntryAt：降级路径不执行 validate）。
                      if (!isValidFileTreeEntryName(newName)) {
                        toast('名称无效，请检查是否包含特殊字符', 'warning');
                        return;
                      }
                      // 同上：整段下沉到 `runFileTreeEntryActionOnce`（见其注释）。
                      await runFileTreeEntryActionOnce({
                        onError: (err) => {
                          const msg = err instanceof Error ? err.message : '重命名失败';
                          toast(msg, 'error');
                        },
                        run: async () => {
                          if (!accessToken) return;
                          const parentDir = fileTreeContextMenu.directoryPath;
                          const newPath = joinFileTreePath(
                            parentDir === targetPath ? getParentDir(targetPath) : parentDir,
                            newName.trim(),
                          );
                          await workspaceClient.renameEntry(accessToken, targetPath, newPath, {
                            ...(sessionId ? { sessionId } : {}),
                            ...(fileTreeRootPath ? { workspaceRoot: fileTreeRootPath } : {}),
                          });
                          applyRenamedEntry({
                            oldPath: targetPath,
                            newPath,
                            newName: newName.trim(),
                          });
                          notifyWorkspaceFileRenamed({
                            workspaceRoot: fileTreeRootPath,
                            oldPath: targetPath,
                            newPath,
                          });
                          toast(`已重命名为: ${newName.trim()}`, 'success');
                          void refreshDirectoryWithVersion(fileTreeContextMenu.directoryPath);
                          bumpWorkspaceTreeVersion();
                        },
                      });
                    })();
                  }
                : undefined
            }
          />,
          document.body,
        )}
    </>
  );
}
