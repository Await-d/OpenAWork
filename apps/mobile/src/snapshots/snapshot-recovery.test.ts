import { describe, expect, it } from 'vitest';
import type { RestorePreviewFile, SnapshotTreeEntry } from '@openAwork/web-client';
import {
  buildRestoreSelectionInput,
  describeRestoreFileAction,
  formatSnapshotTime,
  isAllRestoreFilesSelected,
  mapSnapshotTreeEntries,
  normalizeRestorePreview,
  selectableRestoreFiles,
  selectAllRestoreFilePaths,
  summarizeSelectedRestoreFiles,
  toggleAllRestoreFileSelection,
  toggleRestoreFileSelection,
} from './snapshot-recovery';

function tree(overrides: Partial<SnapshotTreeEntry> & { treeHash: string }): SnapshotTreeEntry {
  return {
    additions: 0,
    clientRequestId: null,
    createdAt: '2026-01-01T00:00:00Z',
    deletions: 0,
    filesChanged: 1,
    guaranteeLevel: 'strong',
    parentTreeHash: null,
    scopeKind: 'turn',
    sourceKind: 'session_snapshot',
    toolCallId: null,
    toolName: null,
    ...overrides,
  };
}

function file(overrides: Partial<RestorePreviewFile> & { filePath: string }): RestorePreviewFile {
  return {
    changed: true,
    currentExists: true,
    targetExists: true,
    additions: 0,
    deletions: 0,
    ...overrides,
  };
}

const FILES: RestorePreviewFile[] = [
  file({
    filePath: 'a.ts',
    additions: 3,
    deletions: 1,
    currentExists: true,
    targetExists: true,
  }),
  file({
    filePath: 'b.ts',
    additions: 5,
    deletions: 0,
    currentExists: false,
    targetExists: true,
  }),
  file({
    filePath: 'c.ts',
    additions: 0,
    deletions: 4,
    currentExists: true,
    targetExists: false,
  }),
  file({
    filePath: 'same.ts',
    changed: false,
    currentExists: true,
    targetExists: true,
  }),
];

describe('formatSnapshotTime', () => {
  it('格式化相对时间并容忍非法输入', () => {
    const now = Date.parse('2026-01-10T00:00:00Z');
    expect(formatSnapshotTime('', now)).toBe('时间未知');
    expect(formatSnapshotTime('not-a-date', now)).toBe('not-a-date');
    expect(formatSnapshotTime('2026-01-09T23:59:30Z', now)).toBe('刚刚');
    expect(formatSnapshotTime('2026-01-09T23:40:00Z', now)).toBe('20 分钟前');
    expect(formatSnapshotTime('2026-01-09T22:00:00Z', now)).toBe('2 小时前');
    expect(formatSnapshotTime('2026-01-08T00:00:00Z', now)).toBe('2 天前');
    expect(formatSnapshotTime('2025-12-20T00:00:00Z', now)).toBe('2025-12-20');
  });
});

describe('mapSnapshotTreeEntries', () => {
  it('映射标签、类型、行数与去重 treeHash', () => {
    const now = Date.parse('2026-01-10T00:00:00Z');
    const mapped = mapSnapshotTreeEntries(
      [
        tree({ treeHash: 'hash-manual', scopeKind: 'manual', filesChanged: 2, additions: 5 }),
        tree({
          treeHash: 'hash-base',
          scopeKind: 'baseline',
          createdAt: '2026-01-09T23:59:30Z',
        }),
        tree({ treeHash: 'hash-restore', scopeKind: 'restore', deletions: 3 }),
        tree({ treeHash: 'hash-tool', toolName: 'write', filesChanged: 0 }),
        tree({ treeHash: 'hash-auto' }),
        tree({ treeHash: 'hash-manual', scopeKind: 'manual' }),
      ],
      now,
    );
    expect(mapped.map((item) => [item.treeHash, item.label, item.type])).toEqual([
      ['hash-manual', '手动快照', 'manual'],
      ['hash-base', '初始状态', 'checkpoint'],
      ['hash-restore', '恢复后快照', 'checkpoint'],
      ['hash-tool', 'write 快照', 'auto'],
      ['hash-auto', '自动快照', 'auto'],
    ]);
    expect(mapped[0]).toMatchObject({ additions: 5, changes: 2 });
    expect(mapped[1]?.time).toBe('刚刚');
    expect(mapped[2]?.deletions).toBe(3);
  });

  it('空输入与非法 treeHash 被跳过', () => {
    expect(mapSnapshotTreeEntries(null)).toEqual([]);
    expect(mapSnapshotTreeEntries([tree({ treeHash: '   ' })])).toEqual([]);
  });
});

describe('restore preview selection', () => {
  it('只有 changed 文件可勾选，全选基于 changed 文件', () => {
    expect(selectableRestoreFiles(FILES).map((item) => item.filePath)).toEqual([
      'a.ts',
      'b.ts',
      'c.ts',
    ]);
    const all = selectAllRestoreFilePaths(FILES);
    expect([...all]).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(isAllRestoreFilesSelected(FILES, all)).toBe(true);

    const toggledOff = toggleRestoreFileSelection(FILES, all, 'a.ts');
    expect([...toggledOff]).toEqual(['b.ts', 'c.ts']);
    expect(isAllRestoreFilesSelected(FILES, toggledOff)).toBe(false);
    expect(toggleRestoreFileSelection(FILES, toggledOff, 'same.ts')).toEqual(toggledOff);
    expect(toggleAllRestoreFileSelection(FILES, toggledOff)).toEqual(all);
    expect([...toggleAllRestoreFileSelection(FILES, all)]).toEqual([]);
  });

  it('汇总选中文件的新增/删除行并识别需要删除目标缺失文件', () => {
    const selected = new Set(['a.ts', 'c.ts']);
    expect(summarizeSelectedRestoreFiles(FILES, selected)).toEqual({
      selectedCount: 2,
      changedCount: 3,
      additions: 3,
      deletions: 5,
      requiresDeleteMissing: true,
    });
    expect(summarizeSelectedRestoreFiles(FILES, new Set())).toEqual({
      selectedCount: 0,
      changedCount: 3,
      additions: 0,
      deletions: 0,
      requiresDeleteMissing: false,
    });
  });

  it('按当前/目标存在性判定文件动作', () => {
    expect(describeRestoreFileAction(FILES[0]!)).toBe('modify');
    expect(describeRestoreFileAction(FILES[1]!)).toBe('create');
    expect(describeRestoreFileAction(FILES[2]!)).toBe('delete');
    expect(describeRestoreFileAction(FILES[3]!)).toBe('noop');
  });

  it('构造 apply 入参时只提交选中的 changed 文件并推导 deleteMissing', () => {
    const preview = normalizeRestorePreview('tree-1', FILES);
    expect(buildRestoreSelectionInput(preview, new Set(['a.ts', 'c.ts']))).toEqual({
      treeHash: 'tree-1',
      files: ['a.ts', 'c.ts'],
      deleteMissing: true,
    });
    expect(buildRestoreSelectionInput(preview, new Set(['a.ts', 'b.ts', 'same.ts']))).toEqual({
      treeHash: 'tree-1',
      files: ['a.ts', 'b.ts'],
      deleteMissing: false,
    });
  });

  it('normalizeRestorePreview 在 summary 缺失时自行汇总并清理非法文件', () => {
    const preview = normalizeRestorePreview('tree-1', [
      ...FILES,
      null as never,
      { filePath: '' } as RestorePreviewFile,
    ]);
    expect(preview.files).toHaveLength(4);
    expect(preview.summary).toEqual({
      total: 4,
      changed: 3,
      additions: 8,
      deletions: 5,
    });
    expect(normalizeRestorePreview('tree-1', null, { total: 9, changed: 2 })).toEqual({
      treeHash: 'tree-1',
      files: [],
      summary: { total: 9, changed: 2, additions: 0, deletions: 0 },
    });
  });
});
