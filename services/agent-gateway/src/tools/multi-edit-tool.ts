/**
 * MultiEdit Tool
 *
 * Ported from opencode's tool/multiedit.ts.
 * Applies multiple sequential edit operations to a single file in one tool call.
 * Each edit uses the same fuzzy replacer chain as the single edit tool.
 */

import { promises as fsp } from 'node:fs';
import type { ToolDefinition } from '@openAwork/agent-core';
import { assertNotPolicyFilePath, defaultIgnoreManager } from '@openAwork/agent-core';
import { formatAgentIgnoreDenial } from '../workspace/agentignore-denial.js';
import { z } from 'zod';
import { buildFileDiff, fileDiffSchema } from './file-diff-format.js';
import { getPostWriteDiagnostics, postWriteDiagnosticSchema } from './lsp-tools.js';
import { captureBeforeWriteBackup } from '../session/session-file-backup-store.js';
import { toModelVisibleBackupRef } from './model-visible-file-backup-ref.js';
import { lspManager } from '../lsp/router.js';
import {
  fuzzyReplace,
  normalizeLineEndings,
  detectLineEnding,
  convertToLineEnding,
} from './edit-replacers.js';
import { formatFileAfterWrite } from './post-write-formatter.js';
import {
  assertFileWriteBaseline,
  recordFileBaseline,
} from '../session/session-file-conflict-guard.js';
import { assertExecutorWriteAllowed } from '../session/executor-write-scope-guard.js';
import { hasReadEvidenceForPath } from './edit-tools.js';
import {
  formatReadEvidenceMissingMessage,
  isReadBeforeEditEnforced,
} from '../session/session-file-reads.js';
import {
  assertRegularFileIfExists,
  assertSessionWorkspacePath,
  getSessionWorkspaceRoot,
} from '../workspace/workspace-safety.js';
import { getProjectWideDiagnostics } from './project-diagnostics.js';
import { EDIT_ERROR_RECOVERY_SUFFIX } from './edit-error-hint.js';

export const multiEditInputSchema = z.object({
  filePath: z.string().min(1),
  edits: z.array(
    z.object({
      oldString: z.string(),
      newString: z.string(),
      replaceAll: z.boolean().optional().default(false),
    }),
  ),
});

const multiEditOutputSchema = z.object({
  before: z.string(),
  after: z.string(),
  filediff: fileDiffSchema,
  success: z.literal(true),
  path: z.string(),
  editsApplied: z.number().int().min(1),
  diagnostics: z.array(postWriteDiagnosticSchema).optional(),
  projectDiagnostics: z
    .array(
      z.object({
        file: z.string(),
        severity: z.string(),
        line: z.number().int(),
        message: z.string(),
      }),
    )
    .optional(),
});

function assertEditableWorkspacePath(sessionId: string, filePath: string): string {
  const safePath = assertSessionWorkspacePath({ path: filePath, sessionId });
  // 写语义用 `shouldProtect`：`.gitignore` 只表达「不进版本库」，不构成写禁止。
  // 这里若用 `shouldIgnore`，`temp/` / `dist/` 下的文件会被 `write` 放行、却被
  // `multi_edit` 拒绝（同一文件两个工具互相矛盾），官方推荐的「写脚本到 temp/
  // 再单行执行」补救路径同样会断掉。内置敏感模式（`.env` / `*.db` /
  // `node_modules/**` / `.git/**` 等）与 `.agentignore` 写保护仍硬拒绝。
  if (defaultIgnoreManager.shouldProtect(safePath)) {
    throw new Error(formatAgentIgnoreDenial('file', safePath));
  }
  // 策略文件自身需单独拒绝（`shouldProtect` 只回答「受不受策略保护」）。
  assertNotPolicyFilePath('file', safePath);
  return safePath;
}

export function createMultiEditTool(
  sessionId: string,
  userId: string,
  requestId: string,
  toolCallId = 'multi_edit',
): ToolDefinition<typeof multiEditInputSchema, typeof multiEditOutputSchema> {
  return {
    name: 'multi_edit',
    description:
      'Apply multiple sequential edits to a single file. Each edit replaces oldString with newString using fuzzy matching. Edits are applied in order; each edit sees the result of the previous one. Read the file first.',
    inputSchema: multiEditInputSchema,
    outputSchema: multiEditOutputSchema,
    timeout: 15000,
    execute: async (input) => {
      const safePath = assertEditableWorkspacePath(sessionId, input.filePath);
      assertExecutorWriteAllowed({ sessionId, filePath: safePath });

      if (!input.edits || input.edits.length === 0) {
        throw new Error('At least one edit is required.');
      }

      await assertRegularFileIfExists(safePath);
      await assertFileWriteBaseline({ sessionId, filePath: safePath });

      let currentContent: string;
      try {
        currentContent = await fsp.readFile(safePath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error(`File not found: ${safePath}`);
        }
        throw error;
      }

      // 「先读后改」强校验默认**关闭**（见 `session-file-reads.ts` 的
      // `isReadBeforeEditEnforced`），需要时用 `OPENAWORK_ENABLE_READ_BEFORE_EDIT=1` 恢复。
      // 与 `edit` 同口径：替换基于刚读到的 `currentContent`，匹配不上会报错。
      if (isReadBeforeEditEnforced() && !hasReadEvidenceForPath(sessionId, safePath)) {
        throw new Error(formatReadEvidenceMissingMessage(safePath));
      }

      const originalContent = currentContent;

      const backupBeforeRef = await captureBeforeWriteBackup({
        sessionId,
        userId,
        requestId,
        toolCallId,
        toolName: 'multi_edit',
        filePath: safePath,
        content: currentContent,
        kind: 'before_write',
      });

      let appliedCount = 0;
      for (const edit of input.edits) {
        if (edit.oldString === edit.newString) {
          throw new Error(
            `Edit #${appliedCount + 1}: newString must be different from oldString. ${EDIT_ERROR_RECOVERY_SUFFIX}`,
          );
        }

        const ending = detectLineEnding(currentContent);
        const normalizedOld = convertToLineEnding(normalizeLineEndings(edit.oldString), ending);
        const normalizedNew = convertToLineEnding(normalizeLineEndings(edit.newString), ending);

        try {
          currentContent = fuzzyReplace(
            currentContent,
            normalizedOld,
            normalizedNew,
            edit.replaceAll,
          ).content;
        } catch (err) {
          throw new Error(
            `Edit #${appliedCount + 1}: ${err instanceof Error ? err.message : String(err)} ${EDIT_ERROR_RECOVERY_SUFFIX}`,
          );
        }

        appliedCount++;
      }

      await fsp.writeFile(safePath, currentContent, 'utf8');
      try {
        const wsRoot = getSessionWorkspaceRoot(sessionId);
        if (wsRoot) await formatFileAfterWrite(safePath, wsRoot);
      } catch {
        /* best-effort formatting */
      }
      try {
        await lspManager.touchFile(safePath, true);
      } catch {
        /* ignore */
      }
      await recordFileBaseline(sessionId, safePath);

      const diagnostics = await getPostWriteDiagnostics([safePath]);
      const projDiags = await getProjectWideDiagnostics(
        true,
        [safePath],
        getSessionWorkspaceRoot(sessionId) ?? undefined,
      );

      return {
        before: originalContent,
        after: currentContent,
        filediff: {
          ...buildFileDiff({ file: safePath, before: originalContent, after: currentContent }),
          ...(backupBeforeRef ? { backupBeforeRef: toModelVisibleBackupRef(backupBeforeRef) } : {}),
        },
        success: true,
        path: safePath,
        editsApplied: appliedCount,
        diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
        projectDiagnostics: projDiags.length > 0 ? projDiags : undefined,
      };
    },
  };
}
