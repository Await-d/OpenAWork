import type { FileBackupRef } from '@openAwork/shared';

/**
 * 工具结果里下发的备份引用：剥掉内部存储路径。
 *
 * `storagePath` 形如 `<dataDir>/file-backups/text/<sha256>.ts`，是网关自己的
 * 数据目录。它对模型没有任何用处 —— 那个位置在会话工作区之外，属于路径分档
 * 的 `other`（读写一律拒绝），模型照着它去 `read` 只会得到一条必然失败的
 * 调用，并在诊断里留下「工具守卫拒绝」的噪音；而前端恢复走 `backupId`
 * （`POST /sessions/:id/restore`），同样不读这个字段。
 *
 * 保留 `backupId` / `kind` / `contentHash`：恢复定位与排障够用，又不会把模型
 * 引向一个它永远打不开的绝对路径。
 *
 * 注意：只在**工具输出**这一层剥。`session-file-backup-store.ts` 从数据库行
 * 读 `storage_path` 来还原内容，那条路径不受影响。
 */
export function toModelVisibleBackupRef(ref: FileBackupRef): FileBackupRef {
  return {
    backupId: ref.backupId,
    kind: ref.kind,
    ...(ref.artifactId === undefined ? {} : { artifactId: ref.artifactId }),
    ...(ref.contentHash === undefined ? {} : { contentHash: ref.contentHash }),
  };
}
