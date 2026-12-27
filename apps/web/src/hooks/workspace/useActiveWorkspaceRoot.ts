import { useUIStateStore, useWorkspaceReadIdentity } from '../../stores/ui/uiState.js';

/**
 * 预览读取的「当前工作区根」。
 *
 * Hook 形态：订阅 store，切会话 / 切工作区时自动重新求值。
 *
 * **会话绑定的工作区优先于全局选中值。** `selectedWorkspacePath` 只是
 * 「侧栏当前选中」，切会话时不会跟着变；而预览的 `path` 来自**当前会话
 * 的转录**。拿全局选中值去收窄，只要用户曾为另一个项目点过侧栏，本会话
 * 工作区内的文件就会被网关判成越界并回 403
 * （`pathOutsideWorkspace`，2026-11-29 排障包 13 条 `/workspace/file` 403）。
 *
 * **`fileTreeRootPath` 不参与收窄。** 它是「文件树当前浏览到哪」，会随用户
 * 在另一个项目的文件树里点目录而变；把它当读取边界，会让本会话转录里的
 * 绝对路径被判越界。实测同一批文件在同一时段既有 200 又有 403，正是它在
 * `selectedWorkspacePath` 缺失时被拿来兜底的现场。没有可靠边界时**宁可不带**
 * `workspaceRoot`——网关会用自己的白名单 + 会话回退口径判定，不会误拒。
 *
 * `activeSessionWorkspace` 按 `sessionId` 相等判定，解析尚未落定时不命中，
 * 自动回落到既有顺序（选中 → 读取身份里的浏览根），因此不会出现
 * 「切会话后预览目标错乱」。
 *
 * 全仓预览读取消费方（文件悬浮预览、工具调用图片缩略图等）必须共用本 hook：
 * 各写一套必然出现「悬浮预览能读、缩略图 403」这类分叉。
 */
export function useActiveWorkspaceRoot(): string | null {
  const readIdentity = useWorkspaceReadIdentity();
  const activeSessionWorkspace = useUIStateStore((s) => s.activeSessionWorkspace);
  const selected = useUIStateStore((s) => s.selectedWorkspacePath);

  if (
    readIdentity.sessionId !== null &&
    activeSessionWorkspace !== null &&
    activeSessionWorkspace.sessionId === readIdentity.sessionId &&
    activeSessionWorkspace.path !== null
  ) {
    return activeSessionWorkspace.path;
  }

  // Prefer the explicit selection (sidebar workspace switch). Never fall back
  // to the file-tree browsing root: it may point at another project.
  return selected ?? readIdentity.workspaceRoot ?? null;
}
