/**
 * 会话文件写入的共用原语（审查回滚 / 块级回滚 / 恢复应用共用）。
 *
 * 从 `routes/sessions.ts` 抽出，让「owner 路由」与「共享会话写路由」共用同一份实现：
 * 路径安全（realpath 越界检查）、内容门、写入前备份、失败回滚、确定性 clientRequestId
 * 全部只有一份，避免两条入口在安全判定上分叉。
 */

import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { FileBackupRef, FileChangeSourceKind, FileDiffContent } from '@openAwork/shared';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { isPathWithinRoot, resolveWorkspaceEntryPath } from '../workspace/workspace-paths.js';
import { listWorkspaceReviewChangesWithAvailability } from '../workspace/workspace-review.js';
import { buildFileDiff } from '../tools/file-diff-format.js';
import {
  captureBeforeWriteBackup,
  readSessionFileBackupContent,
} from './session-file-backup-store.js';
import { deleteRequestFileDiffs } from './session-file-diff-store.js';

export function toWorkspaceRelativeCandidate(rootPath: string, filePath: string): string {
  const resolvedRoot = resolve(rootPath);
  const resolvedPath = isAbsolute(filePath) ? resolve(filePath) : resolve(join(rootPath, filePath));
  if (resolvedPath.startsWith(`${resolvedRoot}/`)) {
    return resolvedPath.slice(resolvedRoot.length + 1);
  }
  return filePath.replace(/^\//, '');
}

export async function buildWorkspaceReviewSummary(input: {
  filePaths: string[];
  workspaceRoot: string;
}) {
  const review = await listWorkspaceReviewChangesWithAvailability(input.workspaceRoot);
  if (!review.available) {
    return {
      available: false,
      reason: review.reason,
      workspaceRoot: input.workspaceRoot,
      dirtyCount: 0,
      conflicts: [] as Array<Record<string, unknown>>,
    };
  }
  const changePaths = new Map(
    review.changes.flatMap((change) => {
      const entries: Array<[string, typeof change]> = [[change.path, change]];
      if (change.oldPath) {
        entries.push([change.oldPath, change]);
      }
      return entries;
    }),
  );
  const conflicts = input.filePaths.flatMap((filePath) => {
    const change = changePaths.get(toWorkspaceRelativeCandidate(input.workspaceRoot, filePath));
    return change ? [{ filePath, change }] : [];
  });
  return {
    available: true,
    workspaceRoot: input.workspaceRoot,
    dirtyCount: review.changes.length,
    conflicts,
  };
}

export function resolveRestoreTargetPath(input: {
  filePath: string;
  workspaceRoot: string;
}): string | null {
  // Anchor every restore/revert target to the session workspace root: absolute
  // paths outside the root and `..` traversal both resolve to null here instead
  // of being trusted verbatim (the non-restricted workspace mode used to return
  // any absolute path).
  return resolveWorkspaceEntryPath(input.filePath, input.workspaceRoot);
}

const FILE_REVERT_CLIENT_REQUEST_ID_PREFIX = 'file-revert-';

export function buildFileRevertClientRequestId(input: {
  filePath: string;
  requestId: string;
  sessionId: string;
}): string {
  const digest = createHash('sha256')
    .update(`${input.sessionId}\u0000${input.requestId}\u0000${input.filePath}`)
    .digest('hex')
    .slice(0, 32);
  return `${FILE_REVERT_CLIENT_REQUEST_ID_PREFIX}${digest}`;
}

const FILE_CONTENT_REVERT_CLIENT_REQUEST_ID_PREFIX = 'file-block-revert-';

/**
 * 块级回滚的确定性 id。
 *
 * 与整文件回滚不同，这里要按**目标内容**哈希：同一文件的不同块回滚会产生不同结果，
 * 而重复提交同一块（网络重试 / 双击）必须收敛到同一行，不能落两条 manual_revert。
 */
export function buildFileContentRevertClientRequestId(input: {
  filePath: string;
  nextContent: string;
  sessionId: string;
}): string {
  const digest = createHash('sha256')
    .update(`${input.sessionId}\u0000${input.filePath}\u0000${input.nextContent}`)
    .digest('hex')
    .slice(0, 32);
  return `${FILE_CONTENT_REVERT_CLIENT_REQUEST_ID_PREFIX}${digest}`;
}

/**
 * L3: resolve the canonical (symlink-free) target for a workspace write.
 *
 * Walks up to the deepest existing ancestor, realpaths it, re-appends the
 * not-yet-existing tail, and returns null when the canonical target escapes the
 * workspace root. Callers MUST write to the returned path so the check and the
 * write cannot diverge, and SHOULD call this immediately before the write to
 * shrink the TOCTOU window.
 */
export async function resolveWorkspaceWritePath(input: {
  safePath: string;
  workspaceRoot: string;
}): Promise<string | null> {
  const realRoot = await fsp.realpath(input.workspaceRoot).catch(() => null);
  if (!realRoot) {
    return null;
  }
  let probe = input.safePath;
  let missingTail = '';
  for (;;) {
    const real = await fsp.realpath(probe).catch(() => null);
    if (real) {
      const canonicalPath = missingTail ? join(real, missingTail) : real;
      return isPathWithinRoot(canonicalPath, realRoot) ? canonicalPath : null;
    }
    const parent = dirname(probe);
    if (!parent || parent === probe) {
      return null;
    }
    const segment = basename(probe);
    missingTail = missingTail ? join(segment, missingTail) : segment;
    probe = parent;
  }
}

export async function isRealPathWithinWorkspaceRoot(input: {
  safePath: string;
  workspaceRoot: string;
}): Promise<boolean> {
  return (await resolveWorkspaceWritePath(input)) !== null;
}

export async function rollbackRevertFileWrite(input: {
  backupBeforeRef?: FileBackupRef;
  clientRequestId: string;
  currentContent: string;
  currentExists: boolean;
  deleteFile: boolean;
  safePath: string;
  sessionId: string;
  userId: string;
}): Promise<void> {
  if (input.currentExists) {
    const backupContent = input.backupBeforeRef
      ? await readSessionFileBackupContent({
          backupId: input.backupBeforeRef.backupId,
          sessionId: input.sessionId,
          userId: input.userId,
        })
      : null;
    await fsp.mkdir(dirname(input.safePath), { recursive: true });
    await fsp.writeFile(input.safePath, backupContent ?? input.currentContent, 'utf8');
  } else if (!input.deleteFile) {
    await fsp.rm(input.safePath, { force: true });
  }
  deleteRequestFileDiffs({
    clientRequestId: input.clientRequestId,
    sessionId: input.sessionId,
    userId: input.userId,
  });
}

export async function readWorkspaceContentForPreview(input: {
  filePath: string;
  workspaceRoot: string;
  // When true, a non-ENOENT read error (EACCES / EISDIR / EIO / ELOOP) degrades
  // to "absent" + warn instead of throwing. Set ONLY on the read-only
  // validate/preview path so one unreadable file can't reject the whole
  // `Promise.all(snapshot.files.map(...))` and 500 the entire preview (§0.95
  // class). The restore-APPLY path must leave this false (default): there the
  // read feeds the before-write backup, so silently treating an
  // unreadable-but-existing file as absent would overwrite it without a backup.
  tolerateUnreadable?: boolean;
}): Promise<{
  content: string;
  exists: boolean;
  safePath?: string;
  validPath: boolean;
}> {
  const safePath = resolveRestoreTargetPath(input);
  if (!safePath) {
    return { validPath: false, exists: false, content: '' };
  }
  try {
    return {
      validPath: true,
      exists: true,
      content: await fsp.readFile(safePath, 'utf8'),
      safePath,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { validPath: true, exists: false, content: '', safePath };
    }
    if (input.tolerateUnreadable) {
      logGatewayWarn(
        `[sessions] 恢复预览读取工作区文件失败（${code ?? 'unknown'}），按缺失处理：${input.filePath}`,
      );
      return { validPath: true, exists: false, content: '', safePath };
    }
    throw error;
  }
}

export async function applyFileWriteOperation(input: {
  clientRequestId: string;
  currentContent: string;
  currentExists: boolean;
  deleteFile: boolean;
  filePath: string;
  requestId: string;
  safePath?: string;
  sessionId: string;
  sourceKind: FileChangeSourceKind;
  targetContent: string;
  toolCallId: string;
  toolName: string;
  userId: string;
  validPath: boolean;
}): Promise<FileDiffContent> {
  if (!input.validPath || !input.safePath) {
    throw new Error(`Invalid restore path: ${input.filePath}`);
  }

  const backupBeforeRef = input.currentExists
    ? await captureBeforeWriteBackup({
        sessionId: input.sessionId,
        userId: input.userId,
        requestId: input.requestId,
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        filePath: input.filePath,
        content: input.currentContent,
        kind: 'before_write',
      })
    : undefined;

  if (input.deleteFile) {
    await fsp.rm(input.safePath, { force: true });
  } else {
    await fsp.mkdir(dirname(input.safePath), { recursive: true });
    await fsp.writeFile(input.safePath, input.targetContent, 'utf8');
  }

  return {
    ...buildFileDiff({
      file: input.filePath,
      before: input.currentContent,
      after: input.targetContent,
    }),
    clientRequestId: input.clientRequestId,
    requestId: input.requestId,
    toolName: input.toolName,
    toolCallId: input.toolCallId,
    sourceKind: input.sourceKind,
    guaranteeLevel: 'strong',
    ...(backupBeforeRef ? { backupBeforeRef } : {}),
  };
}
