import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as GuardModule from '../../session/session-file-conflict-guard.js';
import type * as FileReadsModule from '../../session/session-file-reads.js';
import type * as PatchToolsModule from '../../tools/apply-patch-tools.js';
import type * as WorkspaceToolsModule from '../../tools/workspace-tools.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-lock-gaps-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-lock-gaps-ws-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'lock-gaps-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const USER_ID = 'u-lock-gaps';
const SESSION_A = 'sess-lock-gaps-a';
const SESSION_B = 'sess-lock-gaps-b';

let dbModule: typeof DbModule;
let guard: typeof GuardModule;
let fileReads: typeof FileReadsModule;
let patchTools: typeof PatchToolsModule;
let workspaceTools: typeof WorkspaceToolsModule;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  guard = await import('../../session/session-file-conflict-guard.js');
  fileReads = await import('../../session/session-file-reads.js');
  patchTools = await import('../../tools/apply-patch-tools.js');
  workspaceTools = await import('../../tools/workspace-tools.js');
});

beforeEach(() => {
  delete process.env['OPENAWORK_DISABLE_WRITE_CONFLICT_GUARD'];
  dbModule.sqliteRun('DELETE FROM session_file_reads');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'lock-gaps@example.com',
  ]);
  for (const sessionId of [SESSION_A, SESSION_B]) {
    dbModule.sqliteRun(
      "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, 's', ?, 'idle')",
      [sessionId, USER_ID, JSON.stringify({ workingDirectory: workspaceRoot })],
    );
  }
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workspaceRoot, { recursive: true, force: true });
});

function initRepo(): string {
  const repoDir = mkdtempSync(join(workspaceRoot, 'revert-repo-'));
  execFileSync('git', ['init', '--quiet'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['add', '--', 'a.txt'], { cwd: repoDir });
  execFileSync('git', ['commit', '--quiet', '-m', 'base'], { cwd: repoDir });
  return repoDir;
}

describe('LOCK write-conflict gaps', () => {
  it('patch Add File rejects an existing file and leaves it untouched', async () => {
    const filePath = join(workspaceRoot, 'patch-add-existing.txt');
    writeFileSync(filePath, 'keep-me\n', 'utf8');

    await expect(
      patchTools.executeApplyPatch(
        {
          patchText: [
            '*** Begin Patch',
            `*** Add File: ${filePath}`,
            '+overwrite',
            '*** End Patch',
          ].join('\n'),
        },
        { sessionId: SESSION_A },
      ),
    ).rejects.toMatchObject({
      code: 'file_changed_since_read',
      name: 'FileWriteConflictError',
    });
    expect(readFileSync(filePath, 'utf8')).toBe('keep-me\n');
  });

  it('patch preflight rejects an Add conflict before applying earlier updates', async () => {
    const existingPath = join(workspaceRoot, 'patch-preflight-existing.txt');
    const updatePath = join(workspaceRoot, 'patch-preflight-update.txt');
    writeFileSync(existingPath, 'existing\n', 'utf8');
    writeFileSync(updatePath, 'old\n', 'utf8');

    await expect(
      patchTools.executeApplyPatch(
        {
          patchText: [
            '*** Begin Patch',
            `*** Update File: ${updatePath}`,
            '@@',
            '-old',
            '+new',
            `*** Add File: ${existingPath}`,
            '+overwrite',
            '*** End Patch',
          ].join('\n'),
        },
        { sessionId: SESSION_A },
      ),
    ).rejects.toBeInstanceOf(guard.FileWriteConflictError);
    expect(readFileSync(existingPath, 'utf8')).toBe('existing\n');
    expect(readFileSync(updatePath, 'utf8')).toBe('old\n');
  });

  it('patch Move rejects an existing destination and preserves both files', async () => {
    const sourcePath = join(workspaceRoot, 'patch-move-source.txt');
    const targetPath = join(workspaceRoot, 'patch-move-target.txt');
    writeFileSync(sourcePath, 'source\n', 'utf8');
    writeFileSync(targetPath, 'target\n', 'utf8');

    await expect(
      patchTools.executeApplyPatch(
        {
          patchText: [
            '*** Begin Patch',
            `*** Update File: ${sourcePath}`,
            `*** Move to: ${targetPath}`,
            '@@',
            '-source',
            '+moved',
            '*** End Patch',
          ].join('\n'),
        },
        { sessionId: SESSION_A },
      ),
    ).rejects.toMatchObject({
      code: 'file_changed_since_read',
      name: 'FileWriteConflictError',
    });
    expect(readFileSync(sourcePath, 'utf8')).toBe('source\n');
    expect(readFileSync(targetPath, 'utf8')).toBe('target\n');
  });

  it('patch Add and Move still work when destinations are new', async () => {
    const addedPath = join(workspaceRoot, 'patch-new-file.txt');
    const sourcePath = join(workspaceRoot, 'patch-move-free-source.txt');
    const targetPath = join(workspaceRoot, 'patch-move-free-target.txt');
    writeFileSync(sourcePath, 'before\n', 'utf8');

    const result = await patchTools.executeApplyPatch(
      {
        patchText: [
          '*** Begin Patch',
          `*** Add File: ${addedPath}`,
          '+created',
          `*** Update File: ${sourcePath}`,
          `*** Move to: ${targetPath}`,
          '@@',
          '-before',
          '+after',
          '*** End Patch',
        ].join('\n'),
      },
      { sessionId: SESSION_A },
    );

    expect(result.success).toBe(true);
    expect(readFileSync(addedPath, 'utf8')).toBe('created\n');
    expect(readFileSync(targetPath, 'utf8')).toBe('after\n');
    expect(() => readFileSync(sourcePath, 'utf8')).toThrow();
  });

  it('workspace_review_revert rejects a conflicting change and refreshes baseline after success', async () => {
    const repoDir = initRepo();
    const filePath = join(repoDir, 'a.txt');
    writeFileSync(filePath, 'v2\n', 'utf8');
    fileReads.recordFileRead(SESSION_A, filePath);
    writeFileSync(filePath, 'v3-from-other\n', 'utf8');

    await expect(
      workspaceTools.executeWorkspaceReviewRevert({ filePath: 'a.txt', path: repoDir }, SESSION_A),
    ).rejects.toMatchObject({
      code: 'file_changed_since_read',
      name: 'FileWriteConflictError',
    });
    expect(readFileSync(filePath, 'utf8')).toBe('v3-from-other\n');

    fileReads.recordFileRead(SESSION_A, filePath);
    await expect(
      workspaceTools.executeWorkspaceReviewRevert({ filePath: 'a.txt', path: repoDir }, SESSION_A),
    ).resolves.toMatchObject({ ok: true, path: repoDir, filePath: 'a.txt' });
    expect(readFileSync(filePath, 'utf8')).toBe('v1\n');
    await expect(
      guard.assertFileWriteBaseline({ filePath, sessionId: SESSION_A }),
    ).resolves.toBeUndefined();
  });

  it('workspace_review_revert still works without an existing baseline', async () => {
    const repoDir = initRepo();
    const filePath = join(repoDir, 'a.txt');
    writeFileSync(filePath, 'v2\n', 'utf8');

    await expect(
      workspaceTools.executeWorkspaceReviewRevert({ filePath: 'a.txt', path: repoDir }, SESSION_A),
    ).resolves.toMatchObject({ ok: true });
    expect(readFileSync(filePath, 'utf8')).toBe('v1\n');
  });

  it('write create-race EEXIST maps to FileWriteConflictError', async () => {
    const filePath = join(workspaceRoot, 'create-race-existing.txt');
    writeFileSync(filePath, 'already-there\n', 'utf8');

    await expect(
      workspaceTools.executeWorkspaceCreateFile({ content: 'racer', path: filePath }, SESSION_A),
    ).rejects.toMatchObject({
      code: 'file_changed_since_read',
      name: 'FileWriteConflictError',
    });
    expect(readFileSync(filePath, 'utf8')).toBe('already-there\n');
  });
});
