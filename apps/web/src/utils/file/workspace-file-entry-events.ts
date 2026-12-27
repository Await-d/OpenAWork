/**
 * 文件树内重命名 / 删除后通知已打开的编辑器。
 *
 * 为什么不用 `workspace.files.changed`：那条 WebSocket 脏标记只带工作区根，不知道
 * 「哪个旧路径变成了哪个新路径」，消费方只能看到 404 后把文件标成「已删除或重命名」。
 * 而用户在应用内文件树里重命名 / 移动 / 删除时，前端已经握有精确的旧路径与新路径，
 * 直接通过窗口事件把映射交给编辑器，已打开标签就能立即重映射或标记缺失，无需等下一轮
 * 轮询或重新打开。
 *
 * 外部编辑器造成的重命名不经过这里：轮询 `/workspace/file/stat` 得到 404 后进入
 * 「已删除或重命名」状态，刻意不猜测目标路径。
 */

export const WORKSPACE_FILE_ENTRY_EVENT = 'oaw-workspace-file-entry-changed';

export interface WorkspaceFileRenameMove {
  oldPath: string;
  newPath: string;
}

export interface WorkspaceFileEntryChangeDetail {
  /** 变化所在工作区根；用于过滤别的会话 / 工作区的事件。 */
  workspaceRoot?: string | null;
  /** 文件或目录的移动 / 重命名映射（目录重命名会覆盖其下已打开的文件）。 */
  renames?: WorkspaceFileRenameMove[];
  /** 被删除的文件或目录路径（目录删除会覆盖其下已打开的文件）。 */
  deletedPaths?: string[];
}

export function dispatchWorkspaceFileEntryChange(detail: WorkspaceFileEntryChangeDetail): void {
  if (typeof window === 'undefined') return;
  if (!detail.renames?.length && !detail.deletedPaths?.length) return;
  window.dispatchEvent(
    new CustomEvent<WorkspaceFileEntryChangeDetail>(WORKSPACE_FILE_ENTRY_EVENT, { detail }),
  );
}

export function notifyWorkspaceFileRenamed(input: {
  workspaceRoot?: string | null;
  oldPath: string;
  newPath: string;
}): void {
  if (input.oldPath === input.newPath) return;
  dispatchWorkspaceFileEntryChange({
    workspaceRoot: input.workspaceRoot ?? null,
    renames: [{ oldPath: input.oldPath, newPath: input.newPath }],
  });
}

export function notifyWorkspaceFilesDeleted(input: {
  workspaceRoot?: string | null;
  deletedPaths: readonly string[];
}): void {
  if (input.deletedPaths.length === 0) return;
  dispatchWorkspaceFileEntryChange({
    workspaceRoot: input.workspaceRoot ?? null,
    deletedPaths: [...input.deletedPaths],
  });
}
