import { useCallback } from 'react';

import type { SshWorkspaceSelection } from '../../../components/common/modal/SshWorkspacePickerModal.js';
import { useUIStateStore } from '../../../stores/ui/uiState.js';

export interface CreatedWorkspaceSelection {
  /** 本地「新建工作空间」确认后的落地收口。 */
  readonly applyCreatedWorkspaceSelection: (path: string) => Promise<void>;
  /** SSH 远端「新建工作空间」确认后的落地收口。 */
  readonly applyCreatedSshWorkspaceSelection: (path: SshWorkspaceSelection) => Promise<void>;
}

/**
 * 「新建工作空间」入口的落地收口：**只登记工作区 + 设为全局选中**。
 *
 * 与「选择工作区」（`applyWorkspaceSelection` / `applySshWorkspaceSelection`）的
 * 唯一区别，也是本 hook 存在的全部理由：
 *
 * - 选择工作区的语义是「把当前会话切到这个目录」，会 PATCH 会话的
 *   `workingDirectory`（本地走 `/sessions/:id/workspace`，远端还额外 bind 连接）；
 * - 新建工作区的语义是「凭空造一个可供后续会话使用的工作区」。
 *
 * 两者**绝不能共用同一个收口**：未绑定工作区的会话不受网关「首次绑定后不可变」
 * 锁保护，复用选择收口会让「新建一个工作区」顺手把创建前活跃的会话搬进刚建好的
 * 空目录——用户视角就是「我没让这个会话搬家，它自己跑了」。
 *
 * 因此这里刻意：
 * 1. 不 import 任何网关客户端（结构上就不可能产生会话写入，比"记得不要调用"可靠）；
 * 2. 不触碰 `activeSessionWorkspace`（会话绑定的前端权威缓存），只写全局选中值。
 *
 * 会话归属只应由用户显式「选择工作区」或会话迁移动作改变。
 */
export function useCreatedWorkspaceSelection(): CreatedWorkspaceSelection {
  const addSavedWorkspace = useUIStateStore((s) => s.addSavedWorkspace);
  const setSelectedWorkspacePath = useUIStateStore((s) => s.setSelectedWorkspacePath);
  const setFileTreeRootPath = useUIStateStore((s) => s.setFileTreeRootPath);
  const setSelectedSshConnectionId = useUIStateStore((s) => s.setSelectedSshConnectionId);

  const applyCreatedWorkspaceSelection = useCallback(
    async (path: string): Promise<void> => {
      const normalizedPath = path.trim();
      if (!normalizedPath) {
        return;
      }

      addSavedWorkspace({ workspacePath: normalizedPath, sshConnectionId: null });
      setSelectedWorkspacePath(normalizedPath);
      setFileTreeRootPath(normalizedPath);
      // 新建本地工作区即清理草稿态 SSH 连接：否则新建会话会把残留的
      // sshConnectionId 写进元数据，远端身份串到本地路径上。
      setSelectedSshConnectionId(null);
    },
    [addSavedWorkspace, setFileTreeRootPath, setSelectedSshConnectionId, setSelectedWorkspacePath],
  );

  const applyCreatedSshWorkspaceSelection = useCallback(
    async (selection: SshWorkspaceSelection): Promise<void> => {
      const normalizedPath = selection.path.trim();
      if (!normalizedPath) {
        return;
      }

      // 远端目录必须连同连接 id 一起登记：同名远端目录在另一台主机上是另一个
      // 工作区，只按路径登记会让两者的会话在侧栏合并成一组。
      addSavedWorkspace({
        workspacePath: normalizedPath,
        sshConnectionId: selection.connectionId,
      });
      setSelectedWorkspacePath(normalizedPath);
      setSelectedSshConnectionId(selection.connectionId);
      // 远端目录不写入本地文件树根，避免向本地 /workspace/* 发起对远端路径的无效请求。
      setFileTreeRootPath(null);
    },
    [addSavedWorkspace, setFileTreeRootPath, setSelectedSshConnectionId, setSelectedWorkspacePath],
  );

  return { applyCreatedWorkspaceSelection, applyCreatedSshWorkspaceSelection };
}
