/**
 * useAppSidebarWorkspacePicker — 经典侧栏「工作区选择器」的意图与收尾。
 *
 * 侧栏里同一个选择器弹窗服务三种用途，本 hook 把它们收在一处：
 *
 * - `browse`：选一个目录设为**当前工作区**（只动全局选中值）；
 * - `create`：新建工作区（打开即展开「新建文件夹」表单），收口与 browse 相同——
 *   只登记 + 设为全局选中，**不改写任何会话的工作区绑定**；
 * - `edit`：给某个分组改路径（选完要改登记并迁移组内会话）。
 *
 * 三者共用弹窗，所以必须显式区分：
 * - 把「改路径」当普通选择 → 只改全局选中值而分组会话一条没动（「改了没反应」）；
 * - 把「选择 / 新建」当编辑 → 会无端迁移一整组会话，甚至把创建前活跃的会话搬进
 *   刚建好的空目录（未绑定会话不受网关「首次绑定后不可变」锁保护）。
 *
 * 之所以从 `AppSidebar` 抽出来：这段是完整的职责块（意图状态机 + 三条收口 +
 * 迁移控制器），留在页面里既拉长组件，也无法单独验证「哪种意图落到哪个收口」。
 */

import { useCallback, useState } from 'react';

import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { requestSessionListRefresh } from '../../../utils/session/session-list-events.js';
import { toast } from '../../common/feedback/ToastNotification.js';
import { useWorkspaceGroupPathEdit } from '../workspace/use-workspace-group-path-edit.js';
import { migrateSessionWorkspaceToPath } from '../workspace/workspace-group-path-edit.js';

/** 本次打开选择器的用途。 */
type WorkspacePickerIntent = 'browse' | 'create' | 'edit';

/**
 * 「编辑工作区路径」的请求：只带菜单能提供的字段。
 *
 * 组内**全量**会话 id 由本 hook 从 `workspaceSessionIdsByGroupKey` 补齐——搜索态下
 * 分组只剩命中项，拿它当迁移目标会「只迁搜到的几条」，其余仍绑旧路径导致分组分裂。
 */
export interface AppSidebarWorkspacePathEditRequest {
  readonly groupKey: string;
  readonly workspacePath: string | null;
  readonly workspaceLabel: string;
  readonly sshConnectionId: string | null;
}

export interface AppSidebarWorkspacePickerParams {
  readonly accessToken: string | null;
  readonly gatewayUrl: string;
  /** 各分组的全量会话 id（`useSessions` 的产物）。 */
  readonly workspaceSessionIdsByGroupKey: ReadonlyMap<string, readonly string[]>;
}

export function useAppSidebarWorkspacePicker({
  accessToken,
  gatewayUrl,
  workspaceSessionIdsByGroupKey,
}: AppSidebarWorkspacePickerParams) {
  const addSavedWorkspace = useUIStateStore((s) => s.addSavedWorkspace);
  const replaceSavedWorkspace = useUIStateStore((s) => s.replaceSavedWorkspace);
  const setSelectedWorkspacePath = useUIStateStore((s) => s.setSelectedWorkspacePath);
  const setFileTreeRootPath = useUIStateStore((s) => s.setFileTreeRootPath);

  const [showWorkspacePicker, setShowWorkspacePicker] = useState(false);
  const [intent, setIntent] = useState<WorkspacePickerIntent>('browse');
  /** 编辑路径时选择器应打开的起始目录（被编辑分组的旧路径）。 */
  const [initialPath, setInitialPath] = useState<string | null>(null);

  /**
   * 「编辑工作区路径」控制器：选目录 → （组内有会话时）确认 → 逐条迁移 → 替换登记。
   *
   * 与融合侧栏共用同一个 hook，三条不变量（先迁会话后改登记 / 幂等提交锁 /
   * 别名随路径走）都在 hook 内；这里只把「怎么迁一个会话」与「怎么换登记」接进来。
   */
  const {
    pendingWorkspacePathEdit,
    isWorkspaceGroupPathEditing,
    beginWorkspacePathEdit,
    cancelWorkspacePathEdit,
    pickWorkspacePath,
    confirmWorkspacePathEdit,
    cancelPendingWorkspacePathEdit,
  } = useWorkspaceGroupPathEdit({
    migrateSession: (sessionId, target, nextPath) =>
      migrateSessionWorkspaceToPath({
        gatewayUrl,
        token: accessToken,
        sessionId,
        sshConnectionId: target.sshConnectionId,
        nextPath,
      }),
    replaceWorkspace: (from, to) => replaceSavedWorkspace({ from, to }),
    onCompleted: () => {
      requestSessionListRefresh();
    },
  });

  /** 选择 / 新建的公共收口：只登记工作区 + 设为全局选中，不碰会话绑定。 */
  const selectWorkspace = useCallback(
    (path: string) => {
      // 经典侧栏的 picker 只列本地目录，故连接维度恒为 null。
      addSavedWorkspace({ workspacePath: path, sshConnectionId: null });
      setSelectedWorkspacePath(path);
      setFileTreeRootPath(path);
    },
    [addSavedWorkspace, setFileTreeRootPath, setSelectedWorkspacePath],
  );

  /**
   * 选择器关闭：**任何**退出路径（取消 / 选中 / Esc）都必须复位用途。
   *
   * 不复位的话，下一次「普通选目录」会沿用上一次的 `edit` 意图——待选目标已被
   * `pickWorkspacePath` 取用即清空，此时它只能退化成「什么都不做」，用户点了目录
   * 却毫无反应。
   */
  const closeWorkspacePicker = useCallback(() => {
    setShowWorkspacePicker(false);
    setIntent('browse');
    setInitialPath(null);
    cancelWorkspacePathEdit();
  }, [cancelWorkspacePathEdit]);

  /** 「新建工作区」：以 `create` 意图打开（打开即展开新建文件夹表单）。 */
  const openCreateWorkspacePicker = useCallback(() => {
    setIntent('create');
    setInitialPath(null);
    setShowWorkspacePicker(true);
  }, []);

  /**
   * 选择器确认：按本次用途分流。
   *
   * `pickWorkspacePath` 是同步的——组内没有会话时它当场改登记，有会话时只把编辑
   * 推进到确认弹窗（真正的迁移发生在用户点「确认迁移」之后）。
   */
  const handleWorkspacePickerSelect = useCallback(
    async (path: string) => {
      if (intent === 'edit') {
        pickWorkspacePath(path);
        closeWorkspacePicker();
        return;
      }
      selectWorkspace(path);
      closeWorkspacePicker();
    },
    [closeWorkspacePicker, intent, pickWorkspacePath, selectWorkspace],
  );

  /** 「编辑工作区路径」：先标记待选目标，再以目录选择器挑新路径。 */
  const requestWorkspacePathEdit = useCallback(
    (target: AppSidebarWorkspacePathEditRequest) => {
      const workspacePath = target.workspacePath;
      if (!workspacePath) {
        return;
      }
      // 经典侧栏的选择器只浏览**本地**目录：远端分组的路径在这里改不了——
      // 选出来的必然是本机路径，迁移会把整组远端会话搬到本机路径上。
      if (target.sshConnectionId) {
        toast('经典侧栏暂不支持编辑远端工作区路径，请切换到融合布局操作', 'warning');
        return;
      }
      beginWorkspacePathEdit({
        groupKey: target.groupKey,
        workspacePath,
        workspaceLabel: target.workspaceLabel,
        sshConnectionId: null,
        sessionIds: workspaceSessionIdsByGroupKey.get(target.groupKey) ?? [],
      });
      setInitialPath(workspacePath);
      setIntent('edit');
      setShowWorkspacePicker(true);
    },
    [beginWorkspacePathEdit, workspaceSessionIdsByGroupKey],
  );

  return {
    /** 选择器应打开的起始目录；`null` 表示沿用调用方的默认值。 */
    workspacePickerInitialPath: initialPath,
    /** 是否以「新建工作区」形态打开（直接展开新建文件夹表单）。 */
    workspacePickerCreateMode: intent === 'create',
    showWorkspacePicker,
    closeWorkspacePicker,
    handleWorkspacePickerSelect,
    openCreateWorkspacePicker,
    requestWorkspacePathEdit,
    pendingWorkspacePathEdit,
    isWorkspaceGroupPathEditing,
    confirmWorkspacePathEdit,
    cancelPendingWorkspacePathEdit,
  };
}
