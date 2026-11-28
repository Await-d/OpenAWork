/**
 * useChatWorkspaceActions — 经典侧栏「对话工作区」的菜单状态与纯前端动作。
 *
 * 删除（连同其下会话）**不在这里**实现：它需要「逐条删会话 → 全部成功才摘工作区」
 * 的编排，与融合侧栏、会话管理页完全一致，统一收在 `useWorkspaceGroupDeletion`。
 * 本 hook 只负责右键菜单的位置与「设为当前 / 复制路径」两个本地动作，避免同一个
 * 删除语义在三个入口各写一份。
 */

import { useCallback, useState } from 'react';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import { copyTextToClipboard } from '../file-tree/file-tree-actions.js';

/** 打开菜单所需的分组身份（由分组渲染处提供）。 */
export interface ChatWorkspaceMenuTarget {
  /** 工作区分组键，与融合侧栏同源，用于删除去重与目标描述。 */
  groupKey: string;
  /** 分组关联的工作区路径；`null` 表示未绑定工作区的「会话」分组。 */
  workspacePath: string | null;
  workspaceLabel: string;
  /** 分组所属 SSH 连接 id；本地工作区为 `null`。 */
  sshConnectionId: string | null;
  /** 组内会话总数（含子会话），用于菜单文案与删除确认。 */
  sessionCount: number;
}

export interface ChatWorkspaceMenuState extends ChatWorkspaceMenuTarget {
  x: number;
  y: number;
}

export function useChatWorkspaceActions() {
  const setSelectedWorkspacePath = useUIStateStore((s) => s.setSelectedWorkspacePath);
  const setFileTreeRootPath = useUIStateStore((s) => s.setFileTreeRootPath);

  const [chatWorkspaceContextMenu, setChatWorkspaceContextMenu] =
    useState<ChatWorkspaceMenuState | null>(null);

  const openChatWorkspaceMenu = useCallback(
    (target: ChatWorkspaceMenuTarget, x: number, y: number) => {
      setChatWorkspaceContextMenu({ ...target, x, y });
    },
    [],
  );

  const closeChatWorkspaceMenu = useCallback(() => setChatWorkspaceContextMenu(null), []);

  const activateChatWorkspace = useCallback(
    (workspacePath: string) => {
      setSelectedWorkspacePath(workspacePath);
      setFileTreeRootPath(workspacePath);
    },
    [setFileTreeRootPath, setSelectedWorkspacePath],
  );

  const copyChatWorkspacePath = useCallback((workspacePath: string) => {
    void copyTextToClipboard(workspacePath).catch((copyError: unknown) => {
      console.warn('复制工作区路径失败', copyError);
    });
  }, []);

  return {
    chatWorkspaceContextMenu,
    openChatWorkspaceMenu,
    closeChatWorkspaceMenu,
    activateChatWorkspace,
    copyChatWorkspacePath,
  };
}
