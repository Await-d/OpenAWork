import { confirmAction, promptAction } from '@openAwork/shared-ui';
import { HttpError, type WorkspaceClient } from '@openAwork/web-client';
import type { FileTreeNode } from '../../common/modal/WorkspacePickerModal.js';
import { toast } from '../../common/feedback/ToastNotification.js';
import {
  findFileTreeEntryType,
  summarizeFileTreeSelection,
  type FileTreePathMove,
} from './file-tree-selection.js';
import { getEntryName, getParentDirectory } from './file-tree-path.js';
import { isValidFileTreeEntryName, joinFileTreePath } from './file-tree-actions.js';

/**
 * 文件树批量操作（删除 / 重命名 / 移动）的编排。
 *
 * 从 `WorkspaceFileTreePanel` 抽出来有两个理由：
 * 1. 那个文件已经 900+ 行，再塞进「确认弹窗 + 分批请求 + 逐条结果汇总」会直接
 *    越过单块 80 行的拆分线；
 * 2. team 侧栏复用同一套树，编排若写进任一个 panel，两套树的操作语义就会分叉
 *    （典型症状：team 里删 3 个只删掉 1 个，且没有任何提示）。
 */

/** 与网关 `WORKSPACE_BATCH_DELETE_MAX_PATHS` 对齐。 */
export const FILE_TREE_BATCH_DELETE_CHUNK = 200;

/**
 * 逐条删除的并发度。
 *
 * 串行删 200 个文件就是 200 次往返，慢网络下要等几分钟；并发 4 把耗时压到
 * 1/4 左右，同时不会像「全并发」那样在网关侧堆出一串同时进行的 `rm -rf`。
 * SSH 远端不并发（见 deleteWorkspacePaths）：一条连接上的多个远端命令会互相
 * 争用 channel，收益不确定而风险更高。
 */
export const FILE_TREE_DELETE_CONCURRENCY = 4;

/** 写操作的身份参数（与读路径同源，见 panel 的 `writeIdentity`）。 */
export interface FileTreeWriteIdentity {
  sessionId?: string;
  sshConnectionId?: string;
  workspaceRoot?: string;
}

export interface FileTreeBatchOutcome {
  path: string;
  ok: boolean;
  error?: string;
}

/**
 * 去掉「已被祖先目录覆盖」的路径。
 *
 * Shift 全选会同时选中一个目录**和它内部的文件**。若原样提交，网关先删目录
 * 成功、再逐条删里面的文件时全部报「目标路径不存在」，于是结果变成
 * 「1 成功 N 失败」——用户会以为删除出了问题，而实际磁盘上已经完全删干净了。
 * 保留最短的那批路径即可：删祖先等于删掉整棵子树。
 *
 * 判据用「前缀 + 分隔符」，不能只用 `startsWith`：`/a/src` 是 `/a/src2` 的
 * 前缀，但那不是同一棵子树，误判会把真正要删的 `/a/src2` 静默丢掉。
 */
export function pruneNestedFileTreePaths(paths: readonly string[]): string[] {
  const unique = [...new Set(paths)];
  // 短的优先：祖先一定比后代短，这样一次遍历即可判定。
  const ordered = unique.sort((left, right) =>
    left.length === right.length ? left.localeCompare(right) : left.length - right.length,
  );
  const kept: string[] = [];
  for (const path of ordered) {
    const covered = kept.some(
      (parent) => path.startsWith(`${parent}/`) || path.startsWith(`${parent}\\`),
    );
    if (!covered) kept.push(path);
  }
  return kept;
}

/**
 * 逐批删除。
 *
 * 本地工作区走网关的批量接口（一次往返、逐条结果）；SSH 远程工作区退化为
 * 逐条 `deleteEntry`——网关的批量接口对 SSH 明确返回 400
 * `batch_not_supported_for_ssh`（远端删除是 reply 级的，无法在循环里复用）。
 *
 * **任何一批抛错都必须把该批全部标记为失败**，不能只吞掉异常：静默丢掉一批
 * 会让 UI 报「已删除 N 项」而磁盘上还剩着，是这里最危险的失败形态。
 */
/**
 * 网关是否因为「SSH 远端工作区不支持批量删除」而拒绝了这次请求。
 *
 * 认 `code` 而不是文案：文案会随产品调整，而 `code` 是接口契约（网关与
 * `packages/web-client` 的类型里都写死了 `batch_not_supported_for_ssh`）。
 */
function isBatchDeleteUnsupportedForSsh(error: unknown): boolean {
  if (!(error instanceof HttpError)) return false;
  const data = error.data as { code?: unknown } | undefined;
  return data?.code === 'batch_not_supported_for_ssh';
}

export async function deleteWorkspacePaths(input: {
  client: WorkspaceClient;
  accessToken: string;
  identity: FileTreeWriteIdentity;
  paths: string[];
}): Promise<FileTreeBatchOutcome[]> {
  const { client, accessToken, identity, paths } = input;
  if (paths.length === 0) return [];

  const deleteOneByOne = async (
    list: readonly string[],
    concurrency: number,
  ): Promise<FileTreeBatchOutcome[]> => {
    const outcomes: FileTreeBatchOutcome[] = [];
    for (let start = 0; start < list.length; start += concurrency) {
      const slice = list.slice(start, start + concurrency);
      // 分批并发：`outcomes` 仍按入参顺序拼接，调用方看到的逐条结果顺序稳定。
      const settled = await Promise.all(
        slice.map(async (path): Promise<FileTreeBatchOutcome> => {
          try {
            await client.deleteEntry(accessToken, path, identity);
            return { path, ok: true };
          } catch (error) {
            return {
              path,
              ok: false,
              error: error instanceof Error ? error.message : '删除失败',
            };
          }
        }),
      );
      outcomes.push(...settled);
    }
    return outcomes;
  };

  // SSH 远端串行（见 FILE_TREE_DELETE_CONCURRENCY 的说明）。
  if (identity.sshConnectionId) return deleteOneByOne(paths, 1);

  const outcomes: FileTreeBatchOutcome[] = [];
  for (let start = 0; start < paths.length; start += FILE_TREE_BATCH_DELETE_CHUNK) {
    const chunk = paths.slice(start, start + FILE_TREE_BATCH_DELETE_CHUNK);
    try {
      const result = await client.deleteEntries(accessToken, chunk, identity);
      for (const entry of result.results) {
        outcomes.push({
          path: entry.path,
          ok: entry.ok,
          ...(entry.error === undefined ? {} : { error: entry.error }),
        });
      }
      // 网关按入参顺序逐条回结果；万一少了一条（老版本网关不认识该端点会 404
      // 而不是少回），把缺的补齐成失败，避免「删了但没记账」。
      const reported = new Set(result.results.map((entry) => entry.path));
      for (const path of chunk) {
        if (!reported.has(path)) {
          outcomes.push({ path, ok: false, error: '网关未返回该条目的处理结果。' });
        }
      }
    } catch (error) {
      // 网关判定这是 SSH 远端工作区（会话绑定 SSH 时前端只发 sessionId，
      // `identity.sshConnectionId` 拿不到）。此时不能把整批标记成失败：
      // 用户点的是「删除选中」，没有「逐条删除」的入口，全批失败等于功能不可用。
      // 回退到逐条 `deleteEntry` —— 单条路由本来就支持 SSH。
      if (isBatchDeleteUnsupportedForSsh(error)) {
        outcomes.push(...(await deleteOneByOne(chunk, FILE_TREE_DELETE_CONCURRENCY)));
        continue;
      }
      const message = error instanceof Error ? error.message : '删除失败';
      for (const path of chunk) {
        outcomes.push({ path, ok: false, error: message });
      }
    }
  }
  return outcomes;
}

export interface UseFileTreeBatchActionsOptions {
  client: WorkspaceClient;
  accessToken: string | null;
  identity: FileTreeWriteIdentity;
  /** 当前树，用于判定选中项是文件还是目录（决定确认文案）。 */
  nodes: FileTreeNode[];
  onEntriesDeleted: (paths: string[]) => void;
  onEntryMoved: (input: { oldPath: string; newPath: string; newName: string }) => void;
  onRefreshDirectories: (directories: string[]) => void;
  /**
   * 裁剪选中集合。传 `removedPaths` 表示「这些路径已被删 / 搬走」——
   * 删除与移动都必须传：宿主在 setState 之后同一 tick 里读到的 `nodes` 还是
   * 旧树，靠它判定会把已消失的路径留在选中集合里。
   */
  onSelectionPruned: (removedPaths?: Iterable<string>) => void;
  /** 移动 / 重命名成功后让选中集合跟到新路径（VSCode 行为）。 */
  onSelectionRemapped: (moves: FileTreePathMove[]) => void;
}

export interface UseFileTreeBatchActionsResult {
  requestDelete: (paths: string[]) => void;
  requestRename: (path: string) => void;
  requestMove: (paths: string[], targetDirectoryPath: string) => void;
}

/** 把失败项压成一句可直接展示的话：首条原因 + 剩余计数。 */
function summarizeFailures(failed: readonly FileTreeBatchOutcome[]): string {
  const first = failed[0];
  if (!first) return '';
  const reason = first.error ?? '删除失败';
  const name = getEntryName(first.path);
  return failed.length === 1
    ? `${name}：${reason}`
    : `${name}：${reason}（另有 ${failed.length - 1} 项失败）`;
}

export function useFileTreeBatchActions(
  options: UseFileTreeBatchActionsOptions,
): UseFileTreeBatchActionsResult {
  const {
    client,
    accessToken,
    identity,
    nodes,
    onEntriesDeleted,
    onEntryMoved,
    onRefreshDirectories,
    onSelectionPruned,
    onSelectionRemapped,
  } = options;

  const requestDelete = (rawPaths: string[]) => {
    void (async () => {
      if (!accessToken) {
        toast('当前未连接到网关，无法修改工作区。', 'warning');
        return;
      }
      // 先剔除被祖先覆盖的路径，再问用户「删几项」——确认框里的数字必须与
      // 实际会发生的删除一致，否则「删 4 项」点下去只删了 1 个目录。
      const paths = pruneNestedFileTreePaths(rawPaths);
      if (paths.length === 0) return;

      const summary = summarizeFileTreeSelection(new Set(paths), nodes);
      const preview = summary.sampleNames.join('、');
      const overflow = summary.total > summary.sampleNames.length;
      const confirmed = await confirmAction({
        title:
          summary.directoryCount > 0 ? `删除 ${summary.total} 项` : `删除 ${summary.total} 个文件`,
        description:
          summary.directoryCount > 0
            ? `其中 ${summary.directoryCount} 个文件夹及其全部内容将被永久删除，此操作不可撤销。`
            : '这些文件将被永久删除，此操作不可撤销。',
        detail: overflow ? `${preview} 等 ${summary.total} 项` : preview,
        confirmLabel: '删除',
        tone: 'danger',
      });
      if (!confirmed) return;

      const outcomes = await deleteWorkspacePaths({
        client,
        accessToken,
        identity,
        paths,
      });
      const deleted = outcomes.filter((entry) => entry.ok).map((entry) => entry.path);
      const failed = outcomes.filter((entry) => !entry.ok);

      if (deleted.length > 0) {
        onEntriesDeleted(deleted);
      }
      // 选中集合与树都变了：裁剪选中（保留仍存在的项），再刷新受影响的父目录。
      // 刷新必须按父目录去重，否则删 10 个同目录文件会打 10 次同样的请求。
      onSelectionPruned(deleted);
      const parents = [...new Set(paths.map((path) => getParentDirectory(path)))];
      onRefreshDirectories(parents);

      if (failed.length === 0) {
        toast(`已删除 ${deleted.length} 项`, 'success');
        return;
      }
      if (deleted.length === 0) {
        toast(`删除失败：${summarizeFailures(failed)}`, 'error');
        return;
      }
      // 部分成功必须两类数字都报：只说「失败」会让用户重试全部、把已删的又报一遍错。
      toast(
        `已删除 ${deleted.length} 项，${failed.length} 项失败：${summarizeFailures(failed)}`,
        'warning',
      );
    })();
  };

  const requestRename = (path: string) => {
    void (async () => {
      if (!accessToken) {
        toast('当前未连接到网关，无法修改工作区。', 'warning');
        return;
      }
      if (findFileTreeEntryType(nodes, path) === null) return;
      const currentName = getEntryName(path);
      // 不能用 `window.prompt`：Tauri WebView 里它恒返回 null，桌面端 F2
      // 会静默无效（连「什么都没发生」的提示都没有）。`promptAction` 是
      // 应用内模态，三个端表现一致，返回值已 trim。
      // 校验放进弹窗：失败时内联报错、弹窗不关，用户不用重输一遍。
      const input = await promptAction({
        title: '重命名',
        description: `重命名「${currentName}」`,
        label: '新名称',
        defaultValue: currentName,
        confirmLabel: '重命名',
        validate: (value) =>
          value === currentName
            ? '新名称与原名称相同'
            : isValidFileTreeEntryName(value)
              ? null
              : '名称不能为空、不能包含 / 或 \\，且不能使用受隐藏规则影响的目录名。',
      });
      if (input === null) return;
      const nextName = input.trim();
      if (nextName === currentName) return;
      // 兜底校验：`validate` 只在应用内弹窗里生效，`promptAction` 在宿主未挂载
      // 时会降级到原生 prompt（不执行 validate），非法名不能靠 UI 层拦。
      if (!isValidFileTreeEntryName(nextName)) {
        toast('名称无效，请检查是否包含特殊字符', 'warning');
        return;
      }
      const nextPath = joinFileTreePath(getParentDirectory(path), nextName);
      await client
        .renameEntry(accessToken, path, nextPath, identity)
        .then(() => {
          onEntryMoved({ oldPath: path, newPath: nextPath, newName: nextName });
          onRefreshDirectories([getParentDirectory(path)]);
          toast(`已重命名为: ${nextName}`, 'success');
        })
        .catch((error: unknown) => {
          toast(error instanceof Error ? error.message : '重命名失败', 'error');
        });
    })();
  };

  const requestMove = (rawPaths: string[], targetDirectoryPath: string) => {
    void (async () => {
      if (!accessToken) {
        toast('当前未连接到网关，无法修改工作区。', 'warning');
        return;
      }
      const paths = pruneNestedFileTreePaths(rawPaths);
      if (paths.length === 0) return;

      const outcomes: FileTreeBatchOutcome[] = [];
      const movedEntries: FileTreePathMove[] = [];
      for (const path of paths) {
        const sourceParent = getParentDirectory(path);
        // 拖到原目录是空操作，不要为它发一次「重命名到自己」的请求。
        if (sourceParent === targetDirectoryPath) continue;
        const nextPath = joinFileTreePath(targetDirectoryPath, getEntryName(path));
        try {
          await client.renameEntry(accessToken, path, nextPath, identity);
          outcomes.push({ path, ok: true });
          movedEntries.push({ oldPath: path, newPath: nextPath });
          onEntryMoved({ oldPath: path, newPath: nextPath, newName: getEntryName(nextPath) });
        } catch (error) {
          outcomes.push({
            path,
            ok: false,
            error: error instanceof Error ? error.message : '移动失败',
          });
        }
      }

      if (outcomes.length === 0) return;
      // 移动成功的项让选中跟到新路径；失败项的旧路径仍然有效，保持选中以便重试。
      onSelectionRemapped(movedEntries);
      const touched = [
        ...new Set([targetDirectoryPath, ...paths.map((path) => getParentDirectory(path))]),
      ];
      onRefreshDirectories(touched);

      const moved = outcomes.filter((entry) => entry.ok).length;
      const failed = outcomes.filter((entry) => !entry.ok);
      if (failed.length === 0) {
        toast(`已移动 ${moved} 项`, 'success');
        return;
      }
      const first = failed[0];
      const reason = first?.error ?? '移动失败';
      const name = first ? getEntryName(first.path) : '';
      toast(
        moved === 0
          ? `移动失败：${name}：${reason}`
          : `已移动 ${moved} 项，${failed.length} 项失败：${name}：${reason}`,
        moved === 0 ? 'error' : 'warning',
      );
    })();
  };

  return { requestDelete, requestRename, requestMove };
}
