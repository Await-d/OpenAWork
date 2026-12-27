/**
 * TeamSidebarWithFileTree · 团队页文件树侧边栏
 *
 * 团队页左侧栏现已聚焦于「文件树」：会话列表由全局侧栏（AppSidebar / FusionSidebar）
 * 承载，避免在团队页内重复展示。本组件仅渲染工作区目录树与「新建会话 / 工作区」入口。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { promptAction } from '@openAwork/shared-ui';
import { createWorkspaceClient } from '@openAwork/web-client';
import { useAuthStore } from '../../../../../stores/auth/auth.js';
import { useWorkspaceReadIdentity } from '../../../../../stores/ui/uiState.js';
import { toast } from '../../../../../components/common/feedback/ToastNotification.js';
import {
  FileTreeView,
  type FileTreeContextTarget,
} from '../../../../../components/layout/sidebar/SidebarHelpers.js';
import FileTreeContextMenu from '../../../../../components/layout/file-tree/FileTreeContextMenu.js';
import {
  copyTextToClipboard,
  getFileTreeRelativePath,
  isValidFileTreeEntryName,
  joinFileTreePath,
} from '../../../../../components/layout/file-tree/file-tree-actions.js';
import { useOpenPathInSystem } from '../../../../../components/layout/file-tree/use-open-path-in-system.js';
import { resolveFileTreeContextSelection } from '../../../../../components/layout/file-tree/file-tree-selection.js';
import {
  useFileTreeBatchActions,
  type UseFileTreeBatchActionsResult,
} from '../../../../../components/layout/file-tree/use-file-tree-batch-actions.js';
import {
  useFileTreeSelection,
  type UseFileTreeSelectionResult,
} from '../../../../../components/layout/file-tree/use-file-tree-selection.js';
import { dispatchComposerReference } from '../../../../../utils/chat/composer-reference-events.js';
import {
  notifyWorkspaceFileRenamed,
  notifyWorkspaceFilesDeleted,
} from '../../../../../utils/file/workspace-file-entry-events.js';
import { getParentPath } from '../../../../../utils/workspace-path.js';
import type {
  AgentTeamsSidebarTeam,
  AgentTeamsWorkspaceGroup,
} from '../../data/team-runtime-types.js';
import type { TeamSessionCreationDraft } from '../../data/team-session-creation.types.js';
import { NewTeamSessionModal } from '../modals/NewTeamSessionModal.js';

// 团队页左侧栏已不再渲染会话列表（由全局侧栏承载），以下 props 仅被接收而不使用，
// 保留类型以便 TeamPageV2 调用端无需改动。
export interface TeamSessionListSidebarProps {
  collapsed: boolean;
  onToggleCollapsed: () => void;
  workspaceGroups: AgentTeamsWorkspaceGroup[];
  selectedTeamId: string;
  onSelectTeam: (teamId: string) => void;
  canManageSessionEntries?: boolean;
  workspaceLabel?: string;
  teamWorkspaceId?: string;
  defaultMemberSlots?: TeamSessionCreationDraft['memberSlots'];
  onSubmitDraft?: (draft: TeamSessionCreationDraft) => boolean | void | Promise<boolean | void>;
  onDeleteSession?: (sessionId: string) => void;
  onRenameSession?: (sessionId: string, title: string) => Promise<boolean> | boolean;
  onToggleSessionState?: (
    sessionId: string,
    currentStatus: AgentTeamsSidebarTeam['status'],
  ) => Promise<boolean> | boolean;
  selectedWorkspacePath?: string | null;
  onWorkspaceChange?: (workspacePath: string | null) => void;
  loading?: boolean;
  chromeless?: boolean;
  controlledSearchQuery?: string;
  showNewSessionModal?: boolean;
  onCloseNewSessionModal?: () => void;
  initialTemplateId?: string | null;
  initialWorkingDirectory?: string | null;
  onOpenNewSessionModal?: (templateId?: string | null, workingDirectory?: string | null) => void;
}
import { useTeamSidebarFileTreeState } from './use-team-sidebar-file-tree-state.js';
import { useTeamFilePreview } from './use-team-file-preview.js';
import { TeamFilePreviewPanel } from './TeamFilePreviewPanel.js';

function getParentDirectory(path: string): string {
  return getParentPath(path) ?? path;
}

// ─── Styles (与 chat SessionSidebar 完全对齐) ───────────────────────────────

const TOP_BAR_STYLE: CSSProperties = {
  display: 'flex',
  gap: 6,
  padding: '8px 8px 6px',
  flexShrink: 0,
  alignItems: 'center',
};

const PRIMARY_BTN_STYLE: CSSProperties = {
  display: 'flex',
  flex: 1,
  height: 30,
  padding: '0 10px',
  alignItems: 'center',
  gap: 6,
  borderRadius: '8px 0 0 8px',
  background: 'var(--accent)',
  color: 'var(--fg-on-accent)',
  cursor: 'pointer',
  fontSize: 12,
  fontWeight: 600,
  whiteSpace: 'nowrap',
  minWidth: 0,
  justifyContent: 'center',
  border: 'none',
};

const PRIMARY_BTN_DISABLED_STYLE: CSSProperties = {
  ...PRIMARY_BTN_STYLE,
  opacity: 0.55,
  cursor: 'not-allowed',
};

const PRIMARY_SPLIT_BTN_STYLE: CSSProperties = {
  display: 'flex',
  width: 30,
  height: 30,
  alignItems: 'center',
  justifyContent: 'center',
  borderRadius: '0 8px 8px 0',
  background: 'var(--accent)',
  borderLeft: '1px solid color-mix(in srgb, var(--accent) 50%, transparent)',
  color: 'var(--fg-on-accent)',
  cursor: 'pointer',
  flexShrink: 0,
  border: 'none',
};

const FILE_TREE_CONTAINER_STYLE: CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflowY: 'auto',
  overflowX: 'hidden',
  padding: '8px 0',
};

const FILE_TREE_HEADER_STYLE: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  padding: '8px 10px 7px',
  borderRadius: 8,
  background: 'color-mix(in srgb, var(--bg-overlay) 82%, var(--bg-base))',
  margin: '0 10px 8px',
};

const FILE_TREE_TOOL_BTN_STYLE: CSSProperties = {
  width: 26,
  height: 26,
  borderRadius: 7,
  border: 'none',
  background: 'color-mix(in srgb, var(--fg-muted) 10%, transparent)',
  color: 'var(--fg-default)',
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
};

// ─── Props ───────────────────────────────────────────────────────────────────

export interface TeamSidebarWithFileTreeProps extends TeamSessionListSidebarProps {
  /** Workspace path for file tree operations. */
  workspacePath?: string | null;
  /** Callback when user clicks a file in the tree. */
  onOpenFile?: (path: string) => void;
  /** 点击副 split 按钮（工作区选择器入口）的回调；不传则不渲染该按钮。 */
  onOpenWorkspacePicker?: () => void;
  /** 顶层受控打开新会话弹窗（可附带模板预选）。 */
  onOpenNewSessionModal?: (templateId?: string | null, workingDirectory?: string | null) => void;
  /** 新建工作区回调（split button 副按钮）。 */
  onCreateWorkspace?: () => void;
  /** 是否有权限创建工作区。 */
  canCreateWorkspace?: boolean;
}

// ─── Component ───────────────────────────────────────────────────────────────

/**
 * 文件树上下文菜单动作的统一包装：`run` 全流程留在 try 内，catch 交给 `onError`
 * （不传＝异常继续向上抛，不得静默吞掉），finally 跑清理（关闭上下文菜单）。
 *
 * 必须留在模块级：React Compiler 1.0.0 不支持 `try/catch` 的 finally 子句、也不支持
 * 「无 catch 的 try」，本组件 3 处这类 try 会让整个组件脱靶（实测）。语义逐字照搬。
 */
async function runFileTreeActionOnce(ctx: {
  onError?: (error: unknown) => void;
  onFinally?: () => void;
  run: () => Promise<unknown>;
}): Promise<void> {
  try {
    await ctx.run();
  } catch (error) {
    if (!ctx.onError) {
      throw error;
    }
    ctx.onError(error);
  } finally {
    ctx.onFinally?.();
  }
}

/**
 * 「try → 成功返回 true / catch 交给 onError 并返回 false」的统一包装。
 *
 * 必须留在模块级：`run` 回调里带值块（`...(cond ? … : {})`、三元）的 try 会让
 * React Compiler 报 "Support value blocks … within a try/catch statement" 并放弃优化
 * 所在组件（实测）。语义逐字照搬（含成功 / 失败两种返回值）。
 */
async function runFileTreeEntryActionOnce(ctx: {
  onError: (error: unknown) => void;
  run: () => Promise<boolean>;
}): Promise<boolean> {
  try {
    return await ctx.run();
  } catch (error) {
    ctx.onError(error);
    return false;
  }
}

export function TeamSidebarWithFileTree({
  workspacePath,
  onOpenFile,
  onOpenWorkspacePicker,
  onOpenNewSessionModal,
  onCreateWorkspace,
  canCreateWorkspace,
  canManageSessionEntries = true,
  onSubmitDraft,
  teamWorkspaceId,
  selectedTeamId,
  initialTemplateId,
  initialWorkingDirectory,
  showNewSessionModal: controlledShowModal,
  onCloseNewSessionModal,
  collapsed,
  onToggleCollapsed,
  ..._sidebarProps
}: TeamSidebarWithFileTreeProps) {
  const [internalShowNewSessionModal, setInternalShowNewSessionModal] = useState(false);
  const [internalInitialWorkingDirectory, setInternalInitialWorkingDirectory] = useState<
    string | null
  >(null);
  const gatewayUrl = useAuthStore((s) => s.gatewayUrl);
  const token = useAuthStore((s) => s.accessToken);
  /** SSH 读取身份：与主文件树同源，供文件树读取与删除/重命名共用。 */
  const readIdentity = useWorkspaceReadIdentity();
  // 把嵌套字段取成局部量：编译器按「嵌套成员访问」推断依赖（`readIdentity.sshConnectionId`），
  // 而源码依赖只能写顶层标识符——取成局部量后依赖变成稳定字符串，两侧一致
  // （见 apps/web/AGENTS.md ①；in-repo 先例：team-runtime-reference-actions.ts 的解构）。
  const readSshConnectionId = readIdentity.sshConnectionId;
  const showNewSessionModal = controlledShowModal ?? internalShowNewSessionModal;
  const effectiveInitialWorkingDirectory =
    initialWorkingDirectory ?? internalInitialWorkingDirectory;
  const workspaceClient = useMemo(() => createWorkspaceClient(gatewayUrl), [gatewayUrl]);

  // Context menu state
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    target: FileTreeContextTarget;
  } | null>(null);
  // 桌面端 + 本机网关才支持「在系统中打开」，否则菜单里不出现这一项。
  const { canOpen, unavailableReason, openInSystem } = useOpenPathInSystem();
  const {
    applyCreatedEntry,
    applyDeletedEntry,
    applyRenamedEntry,
    expandedDirs,
    handleRefresh,
    handleToggleDir,
    refreshDirectory,
    treeError,
    treeLoading,
    treeNodes,
  } = useTeamSidebarFileTreeState({
    active: true,
    expandedDirsSessionKey: selectedTeamId ?? null,
    gatewayUrl,
    token,
    workspacePath,
    // 团队侧边栏此前只给delete/rename 手工传身份，文件树读取本身没传 ——
    // SSH 远端工作区下会渲染出网关本机目录。这里与主文件树统一走 readIdentity。
    readIdentity: {
      ...(selectedTeamId ? { sessionId: selectedTeamId } : {}),
      ...(readIdentity.sshConnectionId ? { sshConnectionId: readIdentity.sshConnectionId } : {}),
      ...(workspacePath ? { workspaceRoot: workspacePath } : {}),
    },
  });

  // F5：单击文件树节点 → 内联预览（轻量，不进编辑器 tab）。
  const filePreview = useTeamFilePreview(workspacePath);

  const handlePreviewFile = useCallback(
    (path: string) => {
      // 当父级提供了完整编辑器入口（onOpenFile）时，单击直接在铺满内容区的
      // 编辑器中打开 —— 这是用户期望的「点击文件 = 打开真正的编辑器」体验。
      // 仅在没有编辑器入口时，才回退到轻量内联预览浮层。
      if (onOpenFile) {
        onOpenFile(path);
        return;
      }
      filePreview.preview(path);
    },
    [filePreview, onOpenFile],
  );

  const handleNodeContextMenu = useCallback((target: FileTreeContextTarget) => {
    setContextMenu({
      x: target.x,
      y: target.y,
      target,
    });
  }, []);

  const handleCloseContextMenu = useCallback(() => setContextMenu(null), []);

  const handleContextMenuOpen = useCallback(() => {
    if (contextMenu?.target.path && onOpenFile) {
      onOpenFile(contextMenu.target.path);
    }
    setContextMenu(null);
  }, [contextMenu, onOpenFile]);

  const handleCopyPath = useCallback(() => {
    if (contextMenu?.target.path) {
      void copyTextToClipboard(contextMenu.target.path)
        .then(() => {
          toast('已复制完整路径', 'success');
        })
        .catch((error: unknown) => {
          toast(error instanceof Error ? error.message : '复制失败', 'error');
        });
    }
    setContextMenu(null);
  }, [contextMenu]);

  const handleCopyRelativePath = useCallback(() => {
    if (contextMenu?.target.path && workspacePath) {
      const rel = getFileTreeRelativePath(workspacePath, contextMenu.target.path);
      void copyTextToClipboard(rel ?? contextMenu.target.path)
        .then(() => {
          toast(rel ? '已复制相对路径' : '已复制完整路径', 'success');
        })
        .catch((error: unknown) => {
          toast(error instanceof Error ? error.message : '复制失败', 'error');
        });
    }
    setContextMenu(null);
  }, [contextMenu, workspacePath]);

  const handleRefreshTree = useCallback(() => {
    setContextMenu(null);
    handleRefresh();
  }, [handleRefresh]);

  const createEntryAt = useCallback(
    async (entryType: 'file' | 'directory', directoryPath: string, locationLabel: string) => {
      if (!token) {
        toast('当前未连接到网关，无法修改文件树。', 'warning');
        return false;
      }

      const defaultName = entryType === 'file' ? 'untitled.ts' : 'new-folder';
      const entryTypeLabel = entryType === 'file' ? '文件' : '文件夹';
      // 校验放进弹窗：原生 prompt 只能「先收值、再校验、再重问」，用户要重输一遍；
      // 而且 Tauri WebView 里 window.prompt 恒返回 null，桌面端点「新建」毫无反应。
      const entryName = await promptAction({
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
      if (entryName === null) {
        return false;
      }

      const nextPath = joinFileTreePath(directoryPath, entryName);
      // 身份必须下发：缺失时网关按本机路径创建，SSH 远端工作区下会「假成功」——
      // 远端并没有这个条目，但 UI 仍把它插进了树。
      const createIdentity = {
        ...(selectedTeamId ? { sessionId: selectedTeamId } : {}),
        ...(readSshConnectionId ? { sshConnectionId: readSshConnectionId } : {}),
        ...(workspacePath ? { workspaceRoot: workspacePath } : {}),
      };

      // try/catch 下沉到模块级 `runFileTreeEntryActionOnce`（见其注释）。
      return runFileTreeEntryActionOnce({
        onError: (error) => {
          toast(error instanceof Error ? error.message : '创建失败', 'error');
        },
        run: async () => {
          if (entryType === 'file') {
            await workspaceClient.createFile(token, nextPath, '', createIdentity);
          } else {
            await workspaceClient.createDirectory(token, nextPath, createIdentity);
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

          void refreshDirectory(directoryPath);
          if (entryType === 'file') {
            onOpenFile?.(nextPath);
          }
          toast(
            entryType === 'file' ? `已创建文件：${entryName}` : `已创建文件夹：${entryName}`,
            'success',
          );
          return true;
        },
      });
    },
    // 补齐编译器推断出的依赖（原先漏了三个）：缺失时编译器报
    // "Existing memoization could not be preserved" 并放弃优化整个组件
    // （见 apps/web/AGENTS.md ②）。
    [
      applyCreatedEntry,
      onOpenFile,
      readSshConnectionId,
      refreshDirectory,
      selectedTeamId,
      token,
      workspaceClient,
      workspacePath,
    ],
  );

  const handleCreateEntry = useCallback(
    async (entryType: 'file' | 'directory') => {
      if (!contextMenu) {
        return;
      }

      const locationLabel =
        contextMenu.target.type === 'file'
          ? `${contextMenu.target.name} 所在目录`
          : contextMenu.target.name;
      // try/finally 下沉到模块级 `runFileTreeActionOnce`（见其注释）；
      // 原代码此处**没有 catch**（异常向上抛），故不传 onError。
      await runFileTreeActionOnce({
        onFinally: () => {
          setContextMenu(null);
        },
        run: () => createEntryAt(entryType, contextMenu.target.directoryPath, locationLabel),
      });
    },
    // setContextMenu 是 state setter（身份稳定）：编译器会把它推断为依赖，必须显式列出
    // 才不会报 "Existing memoization could not be preserved"（见 apps/web/AGENTS.md ②）。
    [contextMenu, createEntryAt, setContextMenu],
  );

  const handleRenameEntry = useCallback(async () => {
    if (!contextMenu || !token) {
      toast('当前未连接到网关，无法重命名文件。', 'warning');
      return;
    }

    const trimmed = await promptAction({
      title: '重命名',
      description: `重命名「${contextMenu.target.name}」`,
      label: '新名称',
      defaultValue: contextMenu.target.name,
      confirmLabel: '重命名',
      validate: (value) =>
        value === contextMenu.target.name
          ? '新名称与原名称相同'
          : isValidFileTreeEntryName(value)
            ? null
            : '名称不能为空、不能包含 / 或 \\，且不能使用受隐藏规则影响的目录名。',
    });
    if (trimmed === null || trimmed === contextMenu.target.name) {
      setContextMenu(null);
      return;
    }

    const parentDirectory =
      contextMenu.target.directoryPath === contextMenu.target.path
        ? getParentDirectory(contextMenu.target.path)
        : contextMenu.target.directoryPath;
    const newPath = joinFileTreePath(parentDirectory, trimmed);

    // try/catch/finally 下沉到模块级 `runFileTreeActionOnce`（见其注释）。
    await runFileTreeActionOnce({
      onError: (error) => {
        toast(error instanceof Error ? error.message : '重命名失败', 'error');
      },
      onFinally: () => {
        setContextMenu(null);
      },
      run: async () => {
        await workspaceClient.renameEntry(token, contextMenu.target.path, newPath, {
          ...(selectedTeamId ? { sessionId: selectedTeamId } : {}),
          ...(workspacePath ? { workspaceRoot: workspacePath } : {}),
        });
        applyRenamedEntry({
          oldPath: contextMenu.target.path,
          newPath,
          newName: trimmed,
        });
        notifyWorkspaceFileRenamed({
          workspaceRoot: workspacePath,
          oldPath: contextMenu.target.path,
          newPath,
        });
        void refreshDirectory(parentDirectory);
        toast(`已重命名为：${trimmed}`, 'success');
      },
    });
  }, [
    applyRenamedEntry,
    contextMenu,
    refreshDirectory,
    selectedTeamId,
    // setContextMenu 是 state setter（身份稳定）：编译器会把它推断为依赖，必须显式列出
    // 才不会报 "Existing memoization could not be preserved"（见 apps/web/AGENTS.md ②）。
    setContextMenu,
    token,
    workspaceClient,
    workspacePath,
  ]);

  const handleReferenceInChat = useCallback(() => {
    if (!contextMenu) {
      return;
    }

    const relativePath = workspacePath
      ? getFileTreeRelativePath(workspacePath, contextMenu.target.path)
      : null;
    const referencePath = relativePath ?? contextMenu.target.path;
    const targetKind = contextMenu.target.type === 'file' ? '文件' : '目录';

    dispatchComposerReference(`@${referencePath} `);
    toast(`已引用${targetKind}到对话输入框`, 'success');
    setContextMenu(null);
  }, [contextMenu, workspacePath]);

  const handleNewSessionClick = useCallback(() => {
    if (!canManageSessionEntries) {
      return;
    }
    if (!teamWorkspaceId) {
      console.warn('[TeamSidebarWithFileTree] 请先选择工作空间');
      return;
    }
    if (onOpenNewSessionModal) {
      onOpenNewSessionModal(null, null);
      return;
    }
    setInternalInitialWorkingDirectory(null);
    setInternalShowNewSessionModal(true);
  }, [canManageSessionEntries, onOpenNewSessionModal, teamWorkspaceId]);

  const handleCloseNewSessionModal = useCallback(() => {
    setInternalInitialWorkingDirectory(null);
    if (onCloseNewSessionModal) {
      onCloseNewSessionModal();
      return;
    }
    setInternalShowNewSessionModal(false);
  }, [onCloseNewSessionModal]);

  const handleCreateSessionFromDirectory = useCallback(() => {
    if (!contextMenu || contextMenu.target.type !== 'directory') {
      return;
    }
    if (!canManageSessionEntries) {
      setContextMenu(null);
      return;
    }
    if (!teamWorkspaceId) {
      toast('请先选择工作空间后再创建会话。', 'warning');
      setContextMenu(null);
      return;
    }

    if (onOpenNewSessionModal) {
      onOpenNewSessionModal(null, contextMenu.target.path);
      setContextMenu(null);
      return;
    }

    setInternalInitialWorkingDirectory(contextMenu.target.path);
    setInternalShowNewSessionModal(true);
    setContextMenu(null);
  }, [canManageSessionEntries, contextMenu, onOpenNewSessionModal, teamWorkspaceId]);

  const canCreateSession = Boolean(canManageSessionEntries && onSubmitDraft && teamWorkspaceId);
  const canMutateWorkspaceTree = Boolean(token && workspacePath);
  const canRefreshWorkspaceTree = Boolean(token && workspacePath);

  // ── 多选 / 键盘 / 拖拽 / 批量操作（与经典侧栏同口径）────────────────
  //
  // 必须放在 `if (collapsed) return` 之前：折叠态走 early return，hook 一旦落到
  // 它后面，展开/收起切换时 hook 数量就会变化。
  //
  // 两个 hook 互相需要（选中模型调批量编排、编排完成后裁剪选中），用 ref 打破
  // 循环；ref 写入放在 effect 里，读取都发生在事件回调或异步收尾中。
  const selectionRef = useRef<UseFileTreeSelectionResult | null>(null);
  const batchRef = useRef<UseFileTreeBatchActionsResult | null>(null);

  const batchActions = useFileTreeBatchActions({
    client: workspaceClient,
    accessToken: token,
    identity: {
      ...(selectedTeamId ? { sessionId: selectedTeamId } : {}),
      ...(readIdentity.sshConnectionId ? { sshConnectionId: readIdentity.sshConnectionId } : {}),
      ...(workspacePath ? { workspaceRoot: workspacePath } : {}),
    },
    nodes: treeNodes,
    onEntriesDeleted: (paths) => {
      for (const path of paths) applyDeletedEntry(path);
      notifyWorkspaceFilesDeleted({ workspaceRoot: workspacePath, deletedPaths: paths });
    },
    onEntryMoved: (input) => {
      applyRenamedEntry(input);
      notifyWorkspaceFileRenamed({
        workspaceRoot: workspacePath,
        oldPath: input.oldPath,
        newPath: input.newPath,
      });
    },
    onRefreshDirectories: (directories) => {
      for (const directory of directories) void refreshDirectory(directory);
    },
    onSelectionPruned: (removedPaths) => selectionRef.current?.pruneSelection(removedPaths),
    onSelectionRemapped: (moves) => selectionRef.current?.remapSelection(moves),
  });

  const selection = useFileTreeSelection({
    nodes: treeNodes,
    expandedDirs,
    // 团队侧栏没有过滤输入框；传空串与「不过滤」等价，且能让可见顺序与键盘
    // 导航共用同一份 flatten 结果。
    filter: '',
    allowMutations: canMutateWorkspaceTree,
    onToggleDir: handleToggleDir,
    onOpenFile: handlePreviewFile,
    onOpenContextMenu: handleNodeContextMenu,
    onRequestDelete: (paths) => batchRef.current?.requestDelete(paths),
    onRequestRename: (path) => batchRef.current?.requestRename(path),
    onRequestMove: (paths, targetDirectoryPath) =>
      batchRef.current?.requestMove(paths, targetDirectoryPath),
  });

  useEffect(() => {
    selectionRef.current = selection;
    batchRef.current = batchActions;
  });

  /**
   * 右键菜单的作用集合：落在已选中项上时作用于整批，否则只作用于该项。
   * 菜单标题与所有动作都读这一份，避免「标题写 3 项、删除只删 1 个」。
   */
  const contextSelectionPaths = contextMenu
    ? resolveFileTreeContextSelection({
        targetPath: contextMenu.target.path,
        selectedPaths: selection.selectedPaths,
      })
    : [];

  // 折叠态：会话列表已从本栏移除，文件树也无需在 52px 窄列中渲染，
  // 因此只展示一个「展开」入口，点击后恢复文件树全宽。
  if (collapsed) {
    return (
      <div
        className="team-v2-workspace-sidebar-collapsed"
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'center',
          paddingTop: 8,
          height: '100%',
          minHeight: 0,
        }}
      >
        <button
          type="button"
          onClick={onToggleCollapsed}
          title="展开文件树"
          aria-label="展开文件树"
          className="icon-btn"
          style={{
            display: 'inline-flex',
            width: 34,
            height: 34,
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: 8,
            border: 'none',
            background: 'color-mix(in srgb, var(--fg-muted) 10%, transparent)',
            color: 'var(--fg-default)',
            cursor: 'pointer',
          }}
        >
          <svg
            aria-hidden="true"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M9 18l6-6-6-6" />
          </svg>
        </button>
      </div>
    );
  }

  return (
    <div
      className="team-v2-workspace-sidebar-content"
      style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}
    >
      {/* 顶部主按钮行：新建会话 + 工作区切换（split button 模式） */}
      <div className="team-v2-workspace-sidebar-actions" style={TOP_BAR_STYLE}>
        <div
          className="team-v2-workspace-sidebar-action-group"
          style={{ display: 'flex', gap: 0, flex: 1, minWidth: 0 }}
        >
          <button
            type="button"
            onClick={handleNewSessionClick}
            disabled={!canCreateSession}
            title={
              !canManageSessionEntries
                ? '当前工作区不可写'
                : canCreateSession
                  ? '新建会话'
                  : '请先选择工作空间'
            }
            className="icon-btn-accent"
            style={canCreateSession ? PRIMARY_BTN_STYLE : PRIMARY_BTN_DISABLED_STYLE}
          >
            <svg
              aria-hidden="true"
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            新建会话
          </button>
          {/* 新建工作区按钮（split button 副按钮，与 chat 端布局一致） */}
          {canCreateWorkspace && onCreateWorkspace ? (
            <button
              type="button"
              onClick={onCreateWorkspace}
              title="新建工作区"
              className="team-v2-workspace-sidebar-split-action"
              style={PRIMARY_SPLIT_BTN_STYLE}
            >
              <svg
                aria-hidden="true"
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                <line x1="12" y1="11" x2="12" y2="17" />
                <line x1="9" y1="14" x2="15" y2="14" />
              </svg>
            </button>
          ) : onOpenWorkspacePicker ? (
            <button
              type="button"
              onClick={onOpenWorkspacePicker}
              title="选择工作区"
              className="team-v2-workspace-sidebar-split-action"
              style={PRIMARY_SPLIT_BTN_STYLE}
            >
              <svg
                aria-hidden="true"
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
              </svg>
            </button>
          ) : null}
        </div>
      </div>

      {showNewSessionModal && teamWorkspaceId && onSubmitDraft ? (
        <NewTeamSessionModal
          onClose={handleCloseNewSessionModal}
          onSubmitDraft={onSubmitDraft}
          workspaceLabel={_sidebarProps.workspaceLabel ?? '默认工作区'}
          teamWorkspaceId={teamWorkspaceId}
          defaultMemberSlots={_sidebarProps.defaultMemberSlots}
          initialTemplateId={initialTemplateId}
          initialWorkingDirectory={effectiveInitialWorkingDirectory}
        />
      ) : null}

      {/* 文件树容器 */}
      <div {...selection.containerProps} style={FILE_TREE_CONTAINER_STYLE}>
        {workspacePath ? (
          <>
            <div style={FILE_TREE_HEADER_STYLE}>
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontSize: 11,
                  fontWeight: 600,
                  color: 'var(--fg-default)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
                title={workspacePath}
              >
                工作区目录
              </span>
              {canRefreshWorkspaceTree ? (
                <button
                  type="button"
                  onClick={handleRefreshTree}
                  title="刷新文件树"
                  aria-label="刷新文件树"
                  style={FILE_TREE_TOOL_BTN_STYLE}
                >
                  <svg
                    aria-hidden="true"
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.2" />
                  </svg>
                </button>
              ) : null}
            </div>

            {treeLoading && treeNodes.length === 0 ? (
              <div
                style={{
                  padding: '14px 10px',
                  textAlign: 'center',
                  fontSize: 11,
                  color: 'var(--fg-muted)',
                }}
              >
                加载文件树中...
              </div>
            ) : treeError ? (
              <div
                style={{
                  padding: '14px 10px',
                  textAlign: 'center',
                  fontSize: 11,
                  color: 'var(--danger)',
                }}
              >
                {treeError}
              </div>
            ) : (
              <FileTreeView
                nodes={treeNodes}
                expandedDirs={expandedDirs}
                onToggleDir={handleToggleDir}
                onOpenFile={handlePreviewFile}
                onNodeContextMenu={handleNodeContextMenu}
                selection={selection.binding}
              />
            )}
          </>
        ) : (
          <div
            style={{
              padding: '14px 10px',
              textAlign: 'center',
              fontSize: 11,
              color: 'var(--fg-muted)',
            }}
          >
            未选择工作区
          </div>
        )}
      </div>

      {/* 右键菜单 */}
      {contextMenu &&
        createPortal(
          <FileTreeContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            targetLabel={contextMenu.target.name}
            targetType={contextMenu.target.type}
            relativePath={
              workspacePath ? getFileTreeRelativePath(workspacePath, contextMenu.target.path) : null
            }
            canOpen={Boolean(onOpenFile && contextMenu.target.type === 'file')}
            canCreateSession={Boolean(
              canManageSessionEntries && teamWorkspaceId && contextMenu.target.type === 'directory',
            )}
            onClose={handleCloseContextMenu}
            onOpen={handleContextMenuOpen}
            canOpenInSystem={canOpen}
            unavailableReason={unavailableReason}
            onOpenInSystem={canOpen ? () => openInSystem(contextMenu.target.path) : undefined}
            onCopyPath={handleCopyPath}
            onCopyRelativePath={handleCopyRelativePath}
            onReferenceInChat={handleReferenceInChat}
            onCreateSession={handleCreateSessionFromDirectory}
            onCreateFile={canMutateWorkspaceTree ? () => handleCreateEntry('file') : undefined}
            onCreateFolder={
              canMutateWorkspaceTree ? () => handleCreateEntry('directory') : undefined
            }
            onRefresh={handleRefreshTree}
            selectionCount={contextSelectionPaths.length > 1 ? contextSelectionPaths.length : 1}
            onDelete={
              canMutateWorkspaceTree
                ? () => batchActions.requestDelete(contextSelectionPaths)
                : undefined
            }
            onRename={canMutateWorkspaceTree ? handleRenameEntry : undefined}
          />,
          document.body,
        )}

      {/* 文件预览浮层 */}
      {filePreview.path && filePreview.content && (
        <TeamFilePreviewPanel
          path={filePreview.path}
          content={filePreview.content}
          loading={filePreview.loading}
          error={filePreview.error}
          onClose={filePreview.close}
          onOpenInEditor={onOpenFile ? () => onOpenFile(filePreview.path ?? '') : undefined}
          workspacePath={workspacePath}
          refreshToken={filePreview.refreshToken}
        />
      )}
    </div>
  );
}
