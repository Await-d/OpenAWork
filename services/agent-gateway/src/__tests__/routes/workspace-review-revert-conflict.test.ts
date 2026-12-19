import { execFileSync } from 'node:child_process';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import { registerErrorHandler } from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as WorkspaceRoutesModule from '../../routes/workspace.js';
import type * as GuardModule from '../../session/session-file-conflict-guard.js';
import type * as FileReadsModule from '../../session/session-file-reads.js';
import type * as UserWorkspaceAllowlistModule from '../../workspace/user-workspace-allowlist.js';

const workspaceRoot = join(tmpdir(), `openawork-review-revert-conflict-${process.pid}`);
const repoDir = join(workspaceRoot, 'repo');
const filePath = join(repoDir, 'a.txt');

process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'review-revert-conflict-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;
process.env['OPENAWORK_SCRATCH_ACCESS'] = 'off';

const USER_ID = 'u-review-revert-conflict';
const SESSION_ID = 's-review-revert-conflict';

let dbModule: typeof DbModule;
let workspaceRoutes: typeof WorkspaceRoutesModule.workspaceRoutes;
let fileReads: typeof FileReadsModule;
let guard: typeof GuardModule;
let resetAllowlist: typeof UserWorkspaceAllowlistModule.__resetUserWorkspaceAllowlistCacheForTest;

async function buildApp(): Promise<FastifyInstance> {
  const authPlugin = (await import('../../infra/auth.js')).default as typeof AuthModule.default;
  const requestWorkflowPlugin = (await import('../../runtime/request-workflow.js'))
    .default as typeof RequestWorkflowModule.default;
  const app = Fastify();
  registerErrorHandler(app);
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(workspaceRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance): string {
  return `Bearer ${app.jwt.sign({ sub: USER_ID, email: 'review-revert@example.com' })}`;
}

function initRepo(): void {
  execFileSync('git', ['init', '--quiet'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  writeFileSync(filePath, 'v1\n', 'utf8');
  execFileSync('git', ['add', '--', 'a.txt'], { cwd: repoDir });
  execFileSync('git', ['commit', '--quiet', '-m', 'base'], { cwd: repoDir });
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  workspaceRoutes = (await import('../../routes/workspace.js')).workspaceRoutes;
  fileReads = await import('../../session/session-file-reads.js');
  guard = await import('../../session/session-file-conflict-guard.js');
  resetAllowlist = (await import('../../workspace/user-workspace-allowlist.js'))
    .__resetUserWorkspaceAllowlistCacheForTest;
});

beforeEach(() => {
  rmSync(workspaceRoot, { recursive: true, force: true });
  mkdirSync(repoDir, { recursive: true });
  initRepo();
  delete process.env['OPENAWORK_DISABLE_WRITE_CONFLICT_GUARD'];
  dbModule.sqliteRun('DELETE FROM session_file_reads');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'review-revert@example.com',
  ]);
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'review', ?, 'idle')`,
    [SESSION_ID, USER_ID, JSON.stringify({ workingDirectory: repoDir })],
  );
  resetAllowlist();
});

afterAll(async () => {
  await dbModule.closeDb();
  rmSync(workspaceRoot, { recursive: true, force: true });
});

describe('POST /workspace/review/revert write-conflict guard', () => {
  it('still reverts without sessionId baseline context', async () => {
    writeFileSync(filePath, 'v2\n', 'utf8');
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/review/revert',
        headers: { authorization: bearer(app) },
        payload: { path: repoDir, filePath: 'a.txt' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ ok: true });
      expect(readFileSync(filePath, 'utf8')).toBe('v1\n');
    } finally {
      await app.close();
    }
  });

  it('returns 409 on a conflicting change, then succeeds after re-read and refreshes baseline', async () => {
    writeFileSync(filePath, 'v2\n', 'utf8');
    fileReads.recordFileRead(SESSION_ID, filePath);
    writeFileSync(filePath, 'v3-from-other\n', 'utf8');

    const app = await buildApp();
    try {
      const conflict = await app.inject({
        method: 'POST',
        url: '/workspace/review/revert',
        headers: { authorization: bearer(app) },
        payload: { path: repoDir, filePath: 'a.txt', sessionId: SESSION_ID },
      });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json()).toMatchObject({
        code: 'file_changed_since_read',
        ok: false,
      });
      expect(readFileSync(filePath, 'utf8')).toBe('v3-from-other\n');

      fileReads.recordFileRead(SESSION_ID, filePath);
      const retried = await app.inject({
        method: 'POST',
        url: '/workspace/review/revert',
        headers: { authorization: bearer(app) },
        payload: { path: repoDir, filePath: 'a.txt', sessionId: SESSION_ID },
      });
      expect(retried.statusCode).toBe(200);
      expect(retried.json()).toMatchObject({ ok: true });
      expect(readFileSync(filePath, 'utf8')).toBe('v1\n');
      await expect(
        guard.assertFileWriteBaseline({ filePath, sessionId: SESSION_ID }),
      ).resolves.toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('supports optional force override and refreshes baseline afterwards', async () => {
    writeFileSync(filePath, 'v2\n', 'utf8');
    fileReads.recordFileRead(SESSION_ID, filePath);
    writeFileSync(filePath, 'v3-from-other\n', 'utf8');

    const app = await buildApp();
    try {
      const forced = await app.inject({
        method: 'POST',
        url: '/workspace/review/revert',
        headers: { authorization: bearer(app) },
        payload: {
          path: repoDir,
          filePath: 'a.txt',
          sessionId: SESSION_ID,
          force: true,
        },
      });
      expect(forced.statusCode).toBe(200);
      expect(forced.json()).toMatchObject({ ok: true });
      expect(readFileSync(filePath, 'utf8')).toBe('v1\n');
      await expect(
        guard.assertFileWriteBaseline({ filePath, sessionId: SESSION_ID }),
      ).resolves.toBeUndefined();
    } finally {
      await app.close();
    }
  });
});
