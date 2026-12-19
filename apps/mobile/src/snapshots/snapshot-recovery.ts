import type { RestorePreviewFile, SnapshotTreeEntry } from '@openAwork/web-client';

export type SnapshotItemType = 'auto' | 'manual' | 'checkpoint';

export interface SnapshotItemModel {
  id: string;
  label: string;
  time: string;
  changes: number;
  additions: number;
  deletions: number;
  type: SnapshotItemType;
  treeHash: string;
}

export interface SnapshotRestorePreviewModel {
  treeHash: string;
  files: RestorePreviewFile[];
  summary: {
    total: number;
    changed: number;
    additions: number;
    deletions: number;
  };
}

export type RestoreFileAction = 'create' | 'modify' | 'delete' | 'noop';

export interface SelectedRestoreSummary {
  selectedCount: number;
  changedCount: number;
  additions: number;
  deletions: number;
  requiresDeleteMissing: boolean;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

export function formatSnapshotTime(createdAt: string, now = Date.now()): string {
  if (typeof createdAt !== 'string' || createdAt.trim().length === 0) return '时间未知';
  const trimmed = createdAt.trim();
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return trimmed;
  const diff = Math.max(0, now - parsed);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return new Date(parsed).toISOString().slice(0, 10);
}

export function mapSnapshotTreeEntries(
  trees: readonly SnapshotTreeEntry[] | null | undefined,
  now = Date.now(),
): SnapshotItemModel[] {
  if (!Array.isArray(trees)) return [];
  const mapped: SnapshotItemModel[] = [];
  const seen = new Set<string>();
  for (const tree of trees) {
    if (!tree || typeof tree !== 'object') continue;
    const treeHash = typeof tree.treeHash === 'string' ? tree.treeHash.trim() : '';
    if (!treeHash || seen.has(treeHash)) continue;
    seen.add(treeHash);
    const scopeKind = tree.scopeKind;
    const type: SnapshotItemType =
      scopeKind === 'manual'
        ? 'manual'
        : scopeKind === 'baseline' || scopeKind === 'restore'
          ? 'checkpoint'
          : 'auto';
    const toolName = typeof tree.toolName === 'string' ? tree.toolName.trim() : '';
    const label =
      scopeKind === 'manual'
        ? '手动快照'
        : scopeKind === 'baseline'
          ? '初始状态'
          : scopeKind === 'restore'
            ? '恢复后快照'
            : toolName
              ? `${toolName} 快照`
              : '自动快照';
    mapped.push({
      id: treeHash,
      label,
      time: formatSnapshotTime(tree.createdAt, now),
      changes: nonNegativeInt(tree.filesChanged),
      additions: nonNegativeInt(tree.additions),
      deletions: nonNegativeInt(tree.deletions),
      type,
      treeHash,
    });
  }
  return mapped;
}

export function selectableRestoreFiles(files: readonly RestorePreviewFile[]): RestorePreviewFile[] {
  return files.filter((file) => file.changed);
}

export function toggleRestoreFileSelection(
  files: readonly RestorePreviewFile[],
  selected: ReadonlySet<string>,
  filePath: string,
): Set<string> {
  const target = files.find((file) => file.filePath === filePath);
  const next = new Set(selected);
  if (!target || !target.changed) return next;
  if (next.has(filePath)) next.delete(filePath);
  else next.add(filePath);
  return next;
}

export function selectAllRestoreFilePaths(files: readonly RestorePreviewFile[]): Set<string> {
  return new Set(selectableRestoreFiles(files).map((file) => file.filePath));
}

export function isAllRestoreFilesSelected(
  files: readonly RestorePreviewFile[],
  selected: ReadonlySet<string>,
): boolean {
  const selectable = selectableRestoreFiles(files);
  return selectable.length > 0 && selectable.every((file) => selected.has(file.filePath));
}

export function toggleAllRestoreFileSelection(
  files: readonly RestorePreviewFile[],
  selected: ReadonlySet<string>,
): Set<string> {
  if (isAllRestoreFilesSelected(files, selected)) {
    const selectablePaths = new Set(selectableRestoreFiles(files).map((file) => file.filePath));
    return new Set([...selected].filter((filePath) => !selectablePaths.has(filePath)));
  }
  return new Set([...selected, ...selectAllRestoreFilePaths(files)]);
}

export function summarizeSelectedRestoreFiles(
  files: readonly RestorePreviewFile[],
  selected: ReadonlySet<string>,
): SelectedRestoreSummary {
  let selectedCount = 0;
  let additions = 0;
  let deletions = 0;
  let requiresDeleteMissing = false;
  let changedCount = 0;
  for (const file of files) {
    if (!file.changed) continue;
    changedCount += 1;
    if (!selected.has(file.filePath)) continue;
    selectedCount += 1;
    additions += nonNegativeInt(file.additions);
    deletions += nonNegativeInt(file.deletions);
    if (!file.targetExists) requiresDeleteMissing = true;
  }
  return { selectedCount, changedCount, additions, deletions, requiresDeleteMissing };
}

export function describeRestoreFileAction(file: RestorePreviewFile): RestoreFileAction {
  if (!file.changed) return 'noop';
  if (!file.targetExists) return 'delete';
  if (!file.currentExists) return 'create';
  return 'modify';
}

/**
 * 构造 `restoreToTree` 的 apply 入参。
 *
 * `deleteMissing` 只对选中的、目标快照里不存在的文件生效：网关底层只在 `files`
 * 列表内部删「快照中缺失」的项，不会波及未选中的文件。
 */
export function buildRestoreSelectionInput(
  preview: SnapshotRestorePreviewModel,
  selected: ReadonlySet<string>,
): { treeHash: string; files: string[]; deleteMissing: boolean } {
  const selectedFiles = preview.files.filter((file) => file.changed && selected.has(file.filePath));
  return {
    treeHash: preview.treeHash,
    files: selectedFiles.map((file) => file.filePath),
    deleteMissing: selectedFiles.some((file) => !file.targetExists),
  };
}

export function normalizeRestorePreview(
  treeHash: string,
  files: readonly RestorePreviewFile[] | null | undefined,
  summary?: {
    total?: unknown;
    changed?: unknown;
    additions?: unknown;
    deletions?: unknown;
  } | null,
): SnapshotRestorePreviewModel {
  const normalizedFiles = Array.isArray(files)
    ? files
        .filter(
          (file): file is RestorePreviewFile =>
            Boolean(file) && typeof file.filePath === 'string' && file.filePath.length > 0,
        )
        .map((file) => ({
          ...file,
          changed: file.changed === true,
          currentExists: file.currentExists === true,
          targetExists: file.targetExists === true,
          ...(file.additions !== undefined ? { additions: nonNegativeInt(file.additions) } : {}),
          ...(file.deletions !== undefined ? { deletions: nonNegativeInt(file.deletions) } : {}),
        }))
    : [];
  const changedCount = normalizedFiles.filter((file) => file.changed).length;
  const additions = normalizedFiles.reduce((sum, file) => sum + nonNegativeInt(file.additions), 0);
  const deletions = normalizedFiles.reduce((sum, file) => sum + nonNegativeInt(file.deletions), 0);
  return {
    treeHash,
    files: normalizedFiles,
    summary: {
      total:
        summary && typeof summary.total === 'number'
          ? nonNegativeInt(summary.total)
          : normalizedFiles.length,
      changed:
        summary && typeof summary.changed === 'number'
          ? nonNegativeInt(summary.changed)
          : changedCount,
      additions:
        summary && typeof summary.additions === 'number'
          ? nonNegativeInt(summary.additions)
          : additions,
      deletions:
        summary && typeof summary.deletions === 'number'
          ? nonNegativeInt(summary.deletions)
          : deletions,
    },
  };
}
