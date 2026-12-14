import { describe, expect, it } from 'vitest';
import { toModelVisibleBackupRef } from '../../tools/model-visible-file-backup-ref.js';

/**
 * 工具结果里的备份引用**不得**带内部存储路径。
 *
 * 背景（2026-12-07 排障）：`file-backups/...` 的绝对路径随 write / edit 的工具结果
 * 下发到模型，模型照着它去 `read`，每次都被路径守卫拒绝并留下一条 error 诊断。
 * 恢复本身走 `backupId`，`storagePath` 对模型与前端都没有用处。
 */
describe('toModelVisibleBackupRef', () => {
  it('剥掉 storagePath，保留恢复所需的标识', () => {
    const visible = toModelVisibleBackupRef({
      backupId: 'b-1',
      kind: 'before_write',
      storagePath: '/home/u/.local/share/OpenAWork/native-gateway/data/file-backups/text/abc123.ts',
      contentHash: 'abc123',
    });

    expect(visible).not.toHaveProperty('storagePath');
    expect(visible).toEqual({
      backupId: 'b-1',
      kind: 'before_write',
      contentHash: 'abc123',
    });
  });

  it('可选字段缺席时不会被补成 undefined 键', () => {
    const visible = toModelVisibleBackupRef({ backupId: 'b-2', kind: 'snapshot_base' });

    expect(Object.keys(visible).sort()).toEqual(['backupId', 'kind']);
  });
});
