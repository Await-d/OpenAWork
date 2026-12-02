/**
 * 文件树的共享类型。
 *
 * `FileTreeContextTarget` 原先定义在 `sidebar/SidebarHelpers.tsx`，但 `file-tree/`
 * 下的行渲染与菜单也要用它——从 `SidebarHelpers` 反向 import 会形成
 * `SidebarHelpers → FileTreeView → FileTreeRow → SidebarHelpers` 的循环。
 * 因此把类型下沉到这里，`SidebarHelpers` 继续 re-export 保持既有导入路径可用。
 */
export interface FileTreeContextTarget {
  path: string;
  name: string;
  type: 'file' | 'directory';
  /** 右键菜单里「新建文件 / 文件夹」的落点目录。 */
  directoryPath: string;
  x: number;
  y: number;
}
