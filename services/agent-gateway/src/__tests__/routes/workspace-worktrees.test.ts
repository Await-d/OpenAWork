import { execFile } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
  symlinkSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as ErrorHandlerModule from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as WorktreeRoutesModule from '../../routes/workspace-worktrees.js';
import type * as WorktreeModule from '../../session/session-worktree.js';
import type * as WorktreeCreateModule from '../../session/session-worktree-create.js';
import type * as WorkspaceMetadataModule from '../../session/session-workspace-metadata.js';

const execFileAsync = promisify(execFile);
const baseDir = mkdtempSync(join(tmpdir(), 'openawork-worktree-'));
const dataDir = join(baseDir, 'data');
const workspaceRoot = join(baseDir, 'ws');
const repoDir = join(workspaceRoot, 'repo');
mkdirSync(dataDir, { recursive: true });
mkdirSync(workspaceRoot, { recursive: true });
mkdirSync(repoDir, { recursive: true });

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'worktree-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const USER_ID = 'u-worktree';
const OTHER_USER_ID = 'u-worktree-other';
const SESSION_ID = 'sess-worktree';
const OTHER_SESSION_ID = 'sess-worktree-other';

let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let dbModule: typeof DbModule;
let registerErrorHandler: typeof ErrorHandlerModule.registerErrorHandler;
let registerWorkspaceWorktreeRoutes: typeof WorktreeRoutesModule.registerWorkspaceWorktreeRoutes;
let worktreeModule: typeof WorktreeModule;
let worktreeCreateModule: typeof WorktreeCreateModule;
let metadataModule: typeof WorkspaceMetadataModule;
let app: FastifyInstance;
let seed = 0;

async function git(args: string[], cwd = repoDir): Promise<string> {
  const result = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return result.stdout.trim();
}

async function addWorktree(options?: { detach?: boolean; withCommit?: boolean }): Promise<{
  branch: string;
  path: string;
}> {
  seed += 1;
  const branch = `wt-branch-${seed}`;
  const path = join(workspaceRoot, `wt-${seed}`);
  if (options?.detach) {
    await git(['worktree', 'add', '-q', '--detach', path]);
  } else {
    await git(['worktree', 'add', '-q', '-b', branch, path]);
  }
  if (options?.withCommit) {
    writeFileSync(join(path, 'tracked.txt'), `change-${seed}\n`);
    await git(['add', 'tracked.txt'], path);
    await git(['commit', '-qm', `commit-${seed}`], path);
  }
  return { branch, path };
}

function authHeaders(userId = USER_ID): { authorization: string } {
  return {
    authorization: `Bearer ${app.jwt.sign({ sub: userId, email: `${userId}@example.com` })}`,
  };
}

function ageWorktree(worktreePath: string, days = 30): void {
  const timestamp = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  utimesSync(worktreePath, timestamp, timestamp);
  const pointer = readFileSync(join(worktreePath, '.git'), 'utf8').trim();
  if (pointer.startsWith('gitdir:')) {
    const raw = pointer.slice('gitdir:'.length).trim();
    const gitDir = isAbsolute(raw) ? raw : resolve(worktreePath, raw);
    utimesSync(gitDir, timestamp, timestamp);
  }
}

async function addAutoWorktree(
  label: string,
  options?: { withCommit?: boolean; dirty?: boolean },
): Promise<{ branch: string; path: string }> {
  const autoBase = join(workspaceRoot, '.openawork-worktrees', 'repo');
  mkdirSync(autoBase, { recursive: true });
  const branch = `openawork/worktree-${label}`;
  const path = join(autoBase, label);
  await git(['worktree', 'add', '-q', '-b', branch, path]);
  if (options?.withCommit) {
    writeFileSync(join(path, 'tracked.txt'), `gc-commit-${label}\n`);
    await git(['add', 'tracked.txt'], path);
    await git(['commit', '-qm', `gc commit ${label}`], path);
  }
  if (options?.dirty) {
    writeFileSync(join(path, 'dirty.txt'), 'dirty');
  }
  return { path, branch };
}

function seedSession(
  sessionId = SESSION_ID,
  metadata: Record<string, unknown> = {},
  status = 'idle',
  userId = USER_ID,
) {
  dbModule.sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, 's', ?, ?)",
    [sessionId, userId, JSON.stringify(metadata), status],
  );
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  registerErrorHandler = (await import('../../infra/error-handler.js')).registerErrorHandler;
  registerWorkspaceWorktreeRoutes = (await import('../../routes/workspace-worktrees.js'))
    .registerWorkspaceWorktreeRoutes;
  worktreeModule = await import('../../session/session-worktree.js');
  worktreeCreateModule = await import('../../session/session-worktree-create.js');
  metadataModule = await import('../../session/session-workspace-metadata.js');
  app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  registerErrorHandler(app);
  await app.register(registerWorkspaceWorktreeRoutes);
  await app.ready();

  await git(['init', '-q']);
  await git(['config', 'user.email', 'worktree-test@example.com']);
  await git(['config', 'user.name', 'Worktree Test']);
  writeFileSync(join(repoDir, 'tracked.txt'), 'root\n');
  await git(['add', 'tracked.txt']);
  await git(['commit', '-qm', 'initial']);
});

beforeEach(() => {
  worktreeCreateModule.__resetWorktreeCreateJobsForTests();
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM session_runtime_threads');
  dbModule.sqliteRun('DELETE FROM permission_requests');
  dbModule.sqliteRun('DELETE FROM question_requests');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'worktree@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'worktree-other@example.com',
  ]);
});

afterAll(async () => {
  await app.close();
  await dbModule.closeDb();
  rmSync(baseDir, { recursive: true, force: true });
});

describe('worktree 导入 / 列表 / 清理', () => {
  it('已绑定会话的 worktree 出现在列表中，主仓库工作树拒绝导入', async () => {
    const worktree = await addWorktree();
    seedSession();

    const mainRepo = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/workspace/import-worktree`,
      payload: { path: repoDir },
    });
    expect(mainRepo.statusCode).toBe(400);
    expect(mainRepo.json<{ code: string }>().code).toBe('not_a_worktree');

    const imported = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/workspace/import-worktree`,
      payload: { path: worktree.path },
    });
    expect(imported.statusCode).toBe(200);
    const body = imported.json<{
      ok: boolean;
      workspace: { kind: string; root: string; repoRoot: string; branch: string };
      workingDirectory: string;
    }>();
    expect(body.ok).toBe(true);
    expect(body.workspace).toMatchObject({
      kind: 'worktree',
      root: worktree.path,
      repoRoot: repoDir,
      branch: worktree.branch,
    });
    expect(body.workingDirectory).toBe(worktree.path);

    const row = dbModule.sqliteGet<{ metadata_json: string }>(
      'SELECT metadata_json FROM sessions WHERE id = ?',
      [SESSION_ID],
    );
    const parsed = metadataModule.parseSessionMetadataJson(row?.metadata_json ?? '');
    expect(parsed['workingDirectory']).toBe(worktree.path);
    expect(metadataModule.readSessionWorkspaceBinding(parsed)).toMatchObject({
      kind: 'worktree',
      root: worktree.path,
      branch: worktree.branch,
    });

    const listed = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/workspace/worktrees?repoRoot=${encodeURIComponent(repoDir)}`,
    });
    expect(listed.statusCode).toBe(200);
    const listBody = listed.json<{
      repoRoot: string;
      worktrees: Array<{ path: string; branch: string | null; boundSessionIds: string[] }>;
    }>();
    expect(listBody.repoRoot).toBe(repoDir);
    const linked = listBody.worktrees.find((item) => item.path === worktree.path);
    expect(linked?.branch).toBe(worktree.branch);
    expect(linked?.boundSessionIds).toContain(SESSION_ID);
  });

  it('SSH 会话与运行中会话拒绝切换工作区；跨会话冲突需要 force', async () => {
    const first = await addWorktree();
    const second = await addWorktree();
    seedSession(SESSION_ID, { sshConnectionId: 'ssh-1' });
    const ssh = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/workspace/import-worktree`,
      payload: { path: first.path },
    });
    expect(ssh.statusCode).toBe(409);
    expect(ssh.json<{ code: string }>().code).toBe('ssh_unsupported');

    dbModule.sqliteRun('DELETE FROM sessions WHERE id = ?', [SESSION_ID]);
    seedSession(SESSION_ID, {}, 'running');
    const busy = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/workspace/import-worktree`,
      payload: { path: first.path },
    });
    expect(busy.statusCode).toBe(409);
    expect(busy.json<{ code: string }>().code).toBe('session_busy');

    dbModule.sqliteRun('DELETE FROM sessions WHERE id = ?', [SESSION_ID]);
    seedSession(SESSION_ID, { workingDirectory: first.path });
    dbModule.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
      JSON.stringify({
        workingDirectory: first.path,
        workspace: { root: first.path, kind: 'worktree', repoRoot: repoDir },
      }),
      SESSION_ID,
    ]);
    const noForce = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/workspace/import-worktree`,
      payload: { path: second.path },
    });
    expect(noForce.statusCode).toBe(409);
    expect(noForce.json<{ code: string }>().code).toBe('workspace_immutable');

    const forced = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/workspace/import-worktree`,
      payload: { force: true, path: second.path },
    });
    expect(forced.statusCode).toBe(200);
    expect(forced.json<{ warped: boolean }>().warped).toBe(true);
  });

  it('清理拒绝脏 worktree，干净时移除目录但保留分支', async () => {
    const worktree = await addWorktree();
    seedSession();
    const imported = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/workspace/import-worktree`,
      payload: { path: worktree.path },
    });
    expect(imported.statusCode).toBe(200);

    writeFileSync(join(worktree.path, 'untracked.txt'), 'dirty');
    const dirty = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/workspace/worktree/cleanup`,
    });
    expect(dirty.statusCode).toBe(409);
    expect(dirty.json<{ code: string }>().code).toBe('worktree_dirty');
    expect(existsSync(worktree.path)).toBe(true);

    rmSync(join(worktree.path, 'untracked.txt'));
    const cleaned = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/workspace/worktree/cleanup`,
    });
    expect(cleaned.statusCode).toBe(200);
    expect(cleaned.json<{ preservedBranch: string; branchMerged: boolean }>()).toMatchObject({
      preservedBranch: worktree.branch,
      branchMerged: true,
    });
    expect(existsSync(worktree.path)).toBe(false);
    const branchExists = await git(['rev-parse', '--verify', worktree.branch]);
    expect(branchExists.length).toBeGreaterThan(0);
    const row = dbModule.sqliteGet<{ metadata_json: string }>(
      'SELECT metadata_json FROM sessions WHERE id = ?',
      [SESSION_ID],
    );
    const metadata = JSON.parse(row?.metadata_json ?? '{}') as Record<string, unknown>;
    expect(metadata['workspace']).toBeUndefined();
    expect(metadata['workingDirectory']).toBeUndefined();
  });

  it('未合并分支被保留并返回提示；detached HEAD 拒绝清理', async () => {
    const worktree = await addWorktree({ withCommit: true });
    seedSession();
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/workspace/import-worktree`,
      payload: { path: worktree.path },
    });
    const cleaned = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/workspace/worktree/cleanup`,
    });
    expect(cleaned.statusCode).toBe(200);
    expect(cleaned.json<{ branchMerged: boolean; unmergedCommitCount: number }>()).toMatchObject({
      branchMerged: false,
      unmergedCommitCount: 1,
    });
    expect((await git(['rev-parse', '--verify', worktree.branch])).length).toBeGreaterThan(0);

    const detached = await addWorktree({ detach: true });
    seedSession(OTHER_SESSION_ID);
    const imported = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${OTHER_SESSION_ID}/workspace/import-worktree`,
      payload: { path: detached.path },
    });
    expect(imported.statusCode).toBe(200);
    const rejected = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${OTHER_SESSION_ID}/workspace/worktree/cleanup`,
    });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json<{ code: string }>().code).toBe('worktree_detached');
  });

  it('worktree 绑定后会话工具根跟随 worktree；默认会话读取保持兼容', async () => {
    const worktree = await addWorktree();
    seedSession();
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/workspace/import-worktree`,
      payload: { path: worktree.path },
    });
    const workspaceTools = await import('../../tools/workspace-tools.js');
    await workspaceTools.executeWriteTool(
      { path: 'wt-only.txt', content: 'in worktree' },
      undefined,
      { sessionId: SESSION_ID },
    );
    expect(readFileSync(join(worktree.path, 'wt-only.txt'), 'utf8')).toBe('in worktree');
    expect(existsSync(join(repoDir, 'wt-only.txt'))).toBe(false);

    const legacy = metadataModule.parseSessionMetadataJson(
      JSON.stringify({ workingDirectory: repoDir }),
    );
    expect(metadataModule.readSessionWorkspaceBinding(legacy)).toBeNull();
    expect(metadataModule.extractSessionWorkingDirectory(legacy)).toBe(repoDir);
  });

  it('另一个会话绑定同一 worktree 时拒绝清理（worktree_in_use）', async () => {
    const worktree = await addWorktree();
    seedSession(SESSION_ID);
    seedSession(OTHER_SESSION_ID);
    for (const sessionId of [SESSION_ID, OTHER_SESSION_ID]) {
      const response = await app.inject({
        headers: authHeaders(),
        method: 'POST',
        url: `/sessions/${sessionId}/workspace/import-worktree`,
        payload: { path: worktree.path },
      });
      expect(response.statusCode).toBe(200);
    }
    const cleaned = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/workspace/worktree/cleanup`,
    });
    expect(cleaned.statusCode).toBe(409);
    expect(cleaned.json<{ code: string }>().code).toBe('worktree_in_use');
  });

  it('另一个用户的会话绑定同一 worktree 时也拒绝清理（worktree_in_use）', async () => {
    const worktree = await addWorktree();
    seedSession(SESSION_ID);
    seedSession(OTHER_SESSION_ID, {}, 'idle', OTHER_USER_ID);
    for (const [sessionId, userId] of [
      [SESSION_ID, USER_ID],
      [OTHER_SESSION_ID, OTHER_USER_ID],
    ] as const) {
      const response = await app.inject({
        headers: authHeaders(userId),
        method: 'POST',
        url: `/sessions/${sessionId}/workspace/import-worktree`,
        payload: { path: worktree.path },
      });
      expect(response.statusCode).toBe(200);
    }
    const cleaned = await app.inject({
      headers: authHeaders(USER_ID),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/workspace/worktree/cleanup`,
    });
    expect(cleaned.statusCode).toBe(409);
    expect(cleaned.json<{ code: string }>().code).toBe('worktree_in_use');
    expect(existsSync(worktree.path)).toBe(true);
  });

  it('service 层拒绝越界 / 不存在路径', async () => {
    await expect(
      worktreeModule.inspectWorktree('/outside/openawork-not-allowed'),
    ).rejects.toMatchObject({ code: 'path_forbidden' });
    await expect(
      worktreeModule.inspectWorktree(join(workspaceRoot, 'missing-worktree')),
    ).rejects.toMatchObject({ code: 'path_not_found' });
  });
});

async function waitForJob(
  sessionId: string,
  jobId: string,
  predicate: (job: WorktreeCreateModule.WorktreeCreateJob) => boolean,
): Promise<WorktreeCreateModule.WorktreeCreateJob> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const job = worktreeCreateModule.getWorktreeCreateJob({
      sessionId,
      userId: USER_ID,
      jobId,
    });
    if (predicate(job)) return job;
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  throw new Error(`等待 worktree 创建任务超时：${jobId}`);
}

describe('WT-05 worktree 自动创建', () => {
  it('后台创建 worktree、应用 .worktreeinclude 并绑定会话（含进度）', async () => {
    writeFileSync(join(repoDir, '.worktreeinclude'), 'copy-me.txt\nshared:shared-deps\n');
    writeFileSync(join(repoDir, 'copy-me.txt'), 'included-content');
    mkdirSync(join(repoDir, 'shared-deps'), { recursive: true });
    writeFileSync(join(repoDir, 'shared-deps', 'dep.txt'), 'dep');
    seedSession();
    try {
      const started = await app.inject({
        headers: authHeaders(),
        method: 'POST',
        url: `/sessions/${SESSION_ID}/workspace/worktree/create`,
        payload: { repoRoot: repoDir, baseRef: 'HEAD' },
      });
      expect(started.statusCode).toBe(202);
      const startedJob = started.json<{
        ok: boolean;
        job: WorktreeCreateModule.WorktreeCreateJob;
      }>().job;
      expect(['queued', 'creating']).toContain(startedJob.status);

      const done = await waitForJob(
        SESSION_ID,
        startedJob.id,
        (job) => job.status === 'completed' || job.status === 'failed',
      );
      expect(done.status).toBe('completed');
      expect(done.progress).toBe(100);
      expect(done.path).toBeTruthy();
      expect(done.branch).toBeTruthy();
      expect(done.include).toMatchObject({ copiedFiles: 1, linkedDirs: 1 });
      expect(done.steps.some((step) => step.step === 'validating')).toBe(true);
      expect(done.steps.some((step) => step.step === 'including')).toBe(true);
      expect(done.steps.some((step) => step.step === 'binding')).toBe(true);
      expect(existsSync(join(done.path ?? '', 'copy-me.txt'))).toBe(true);
      expect(existsSync(join(done.path ?? '', 'shared-deps', 'dep.txt'))).toBe(true);

      const row = dbModule.sqliteGet<{ metadata_json: string }>(
        'SELECT metadata_json FROM sessions WHERE id = ?',
        [SESSION_ID],
      );
      const metadata = metadataModule.parseSessionMetadataJson(row?.metadata_json ?? '');
      expect(metadata['workingDirectory']).toBe(done.path);
      expect(metadataModule.readSessionWorkspaceBinding(metadata)).toMatchObject({
        kind: 'worktree',
        repoRoot: repoDir,
        root: done.path,
        branch: done.branch,
      });

      const listed = await app.inject({
        headers: authHeaders(),
        method: 'GET',
        url: `/sessions/${SESSION_ID}/workspace/worktree/create-jobs`,
      });
      expect(listed.statusCode).toBe(200);
      expect(listed.json<{ jobs: WorktreeCreateModule.WorktreeCreateJob[] }>().jobs[0]?.id).toBe(
        done.id,
      );

      const otherUser = await app.inject({
        headers: authHeaders(OTHER_USER_ID),
        method: 'GET',
        url: `/sessions/${SESSION_ID}/workspace/worktree/create-jobs/${done.id}`,
      });
      expect(otherUser.statusCode).toBe(404);
    } finally {
      rmSync(join(repoDir, '.worktreeinclude'), { force: true });
      rmSync(join(repoDir, 'copy-me.txt'), { force: true });
      rmSync(join(repoDir, 'shared-deps'), { recursive: true, force: true });
    }
  });

  it('分支已存在时任务失败且保留原分支', async () => {
    seedSession();
    const existingBranch = 'already-exists-wt05';
    await git(['branch', existingBranch]);
    const started = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/workspace/worktree/create`,
      payload: { repoRoot: repoDir, branchName: existingBranch },
    });
    expect(started.statusCode).toBe(202);
    const jobId = started.json<{ job: WorktreeCreateModule.WorktreeCreateJob }>().job.id;
    const failed = await waitForJob(SESSION_ID, jobId, (job) => job.status === 'failed');
    expect(failed.errorCode).toBe('branch_exists');
    expect(failed.rollback).toBeNull();
    expect((await git(['rev-parse', '--verify', existingBranch])).length).toBeGreaterThan(0);
  });

  it('失败回滚：.worktreeinclude 物化抛错时清理目录与分支', async () => {
    seedSession();
    const job = await worktreeCreateModule.startWorktreeCreateJob(
      {
        sessionId: SESSION_ID,
        userId: USER_ID,
        repoRoot: repoDir,
        branchName: 'rollback-failed-branch',
      },
      {
        materializeIncludes: async () => {
          throw new Error('simulated include failure');
        },
      },
    );
    const failed = await waitForJob(
      SESSION_ID,
      job.id,
      (candidate) => candidate.status === 'failed' || candidate.status === 'cancelled',
    );
    expect(failed.status).toBe('failed');
    expect(failed.rollback).toMatchObject({
      attempted: true,
      removedWorktree: true,
      deletedBranch: true,
    });
    expect(existsSync(failed.path ?? '')).toBe(false);
    await expect(git(['rev-parse', '--verify', 'rollback-failed-branch'])).rejects.toThrow();
  });

  it('取消进行中的创建：中止后回滚目录与分支', async () => {
    seedSession();
    // 门闩用「有默认值的函数」而不是 `| null`：赋值发生在 Promise executor 回调里，
    // TS 的控制流收窄看不到跨闭包的赋值，会把本作用域内的 `releaseAdd` 判成恒为 null
    // （`?.()` 于是报 TS2349 "Type 'never' has no call signatures"）。
    let releaseAdd: () => void = () => undefined;
    let enteredAdd: () => void = () => undefined;
    const addEntered = new Promise<void>((resolveEntered) => {
      enteredAdd = resolveEntered;
    });
    const addGate = new Promise<void>((resolveGate) => {
      releaseAdd = resolveGate;
    });
    const { defaultGitRunner } = await import('../../workspace/git/executor.js');
    const runner = {
      async run(argv: readonly string[], options: Parameters<typeof defaultGitRunner.run>[1]) {
        if (argv[0] === 'worktree' && argv[1] === 'add') {
          enteredAdd();
          await addGate;
        }
        return defaultGitRunner.run(argv, options);
      },
    };
    const job = await worktreeCreateModule.startWorktreeCreateJob(
      {
        sessionId: SESSION_ID,
        userId: USER_ID,
        repoRoot: repoDir,
        branchName: 'cancel-me-branch',
      },
      { runner },
    );
    await addEntered;
    const cancelled = worktreeCreateModule.cancelWorktreeCreateJob({
      sessionId: SESSION_ID,
      userId: USER_ID,
      jobId: job.id,
    });
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.job.cancelRequested).toBe(true);
    releaseAdd();
    const done = await waitForJob(
      SESSION_ID,
      job.id,
      (candidate) => candidate.status === 'cancelled' || candidate.status === 'failed',
    );
    expect(done.status).toBe('cancelled');
    expect(done.rollback).toMatchObject({
      attempted: true,
      removedWorktree: true,
      deletedBranch: true,
    });
    expect(existsSync(done.path ?? '')).toBe(false);
    await expect(git(['rev-parse', '--verify', 'cancel-me-branch'])).rejects.toThrow();
  });

  it('目标路径经白名单内符号链接逃逸时拒绝创建且不落盘', async () => {
    seedSession();
    const outsideDir = join(baseDir, 'outside-escape-target');
    mkdirSync(outsideDir, { recursive: true });
    const linkPath = join(workspaceRoot, 'escape-link');
    symlinkSync(outsideDir, linkPath, 'dir');
    try {
      const job = await worktreeCreateModule.startWorktreeCreateJob({
        sessionId: SESSION_ID,
        userId: USER_ID,
        repoRoot: repoDir,
        targetPath: join(linkPath, 'wt-escape'),
        branchName: 'escape-branch',
      });
      const failed = await waitForJob(
        SESSION_ID,
        job.id,
        (candidate) => candidate.status === 'failed' || candidate.status === 'completed',
      );
      expect(failed.status).toBe('failed');
      expect(failed.errorCode).toBe('path_forbidden');
      expect(existsSync(join(outsideDir, 'wt-escape'))).toBe(false);
      await expect(git(['rev-parse', '--verify', 'escape-branch'])).rejects.toThrow();
    } finally {
      rmSync(linkPath, { force: true });
    }
  });

  it('绑定阶段取消：恢复会话 metadata 并回滚 worktree 与分支', async () => {
    seedSession();
    let releaseBind: () => void = () => undefined;
    let enteredBind: () => void = () => undefined;
    const bindEntered = new Promise<void>((resolveEntered) => {
      enteredBind = resolveEntered;
    });
    const bindGate = new Promise<void>((resolveGate) => {
      releaseBind = resolveGate;
    });
    const actualImport = worktreeModule.importSessionWorktree;
    const job = await worktreeCreateModule.startWorktreeCreateJob(
      {
        sessionId: SESSION_ID,
        userId: USER_ID,
        repoRoot: repoDir,
        branchName: 'cancel-bind-branch',
      },
      {
        importWorktree: async (args) => {
          const result = await actualImport(args);
          enteredBind();
          await bindGate;
          return result;
        },
      },
    );
    await bindEntered;
    const rowDuringBind = dbModule.sqliteGet<{ metadata_json: string }>(
      'SELECT metadata_json FROM sessions WHERE id = ?',
      [SESSION_ID],
    );
    expect(
      metadataModule.parseSessionMetadataJson(rowDuringBind?.metadata_json ?? '')['workspace'],
    ).toBeTruthy();
    const cancelled = worktreeCreateModule.cancelWorktreeCreateJob({
      sessionId: SESSION_ID,
      userId: USER_ID,
      jobId: job.id,
    });
    expect(cancelled.cancelled).toBe(true);
    releaseBind();
    const done = await waitForJob(
      SESSION_ID,
      job.id,
      (candidate) => candidate.status === 'cancelled' || candidate.status === 'failed',
    );
    expect(done.status).toBe('cancelled');
    expect(existsSync(done.path ?? '')).toBe(false);
    await expect(git(['rev-parse', '--verify', 'cancel-bind-branch'])).rejects.toThrow();
    const rowAfterCancel = dbModule.sqliteGet<{ metadata_json: string }>(
      'SELECT metadata_json FROM sessions WHERE id = ?',
      [SESSION_ID],
    );
    const metadataAfter = metadataModule.parseSessionMetadataJson(
      rowAfterCancel?.metadata_json ?? '',
    );
    expect(metadataAfter['workspace']).toBeUndefined();
    expect(metadataAfter['workingDirectory']).toBeUndefined();
  });

  it('已有任务进行中或会话已绑定工作区未 force 时拒绝启动', async () => {
    seedSession(SESSION_ID, { workingDirectory: repoDir });
    const needForce = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/workspace/worktree/create`,
      payload: { repoRoot: repoDir },
    });
    expect(needForce.statusCode).toBe(409);
    expect(needForce.json<{ code: string }>().code).toBe('workspace_immutable');

    seedSession(OTHER_SESSION_ID);
    // 门闩用「有默认值的函数」而不是 `| null`：赋值发生在 Promise executor 回调里，
    // TS 的控制流收窄看不到跨闭包的赋值，会把本作用域内的 `releaseAdd` 判成恒为 null
    // （`?.()` 于是报 TS2349 "Type 'never' has no call signatures"）。
    let releaseAdd: () => void = () => undefined;
    let enteredAdd: () => void = () => undefined;
    const addEntered = new Promise<void>((resolveEntered) => {
      enteredAdd = resolveEntered;
    });
    const addGate = new Promise<void>((resolveGate) => {
      releaseAdd = resolveGate;
    });
    const { defaultGitRunner } = await import('../../workspace/git/executor.js');
    const runner = {
      async run(argv: readonly string[], options: Parameters<typeof defaultGitRunner.run>[1]) {
        if (argv[0] === 'worktree' && argv[1] === 'add') {
          enteredAdd();
          await addGate;
        }
        return defaultGitRunner.run(argv, options);
      },
    };
    const first = await worktreeCreateModule.startWorktreeCreateJob(
      {
        sessionId: OTHER_SESSION_ID,
        userId: USER_ID,
        repoRoot: repoDir,
        branchName: 'conflict-active-branch',
      },
      { runner },
    );
    await addEntered;
    const conflict = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${OTHER_SESSION_ID}/workspace/worktree/create`,
      payload: { repoRoot: repoDir },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json<{ code: string }>().code).toBe('worktree_create_conflict');
    releaseAdd();
    await waitForJob(
      OTHER_SESSION_ID,
      first.id,
      (candidate) => candidate.status === 'completed' || candidate.status === 'failed',
    );
  });

  it('copyUncommitted 对齐 oaw：默认复制未提交改动与未跟踪文件，显式 baseRef 干净检出', async () => {
    seedSession(SESSION_ID);
    seedSession(OTHER_SESSION_ID);
    mkdirSync(join(repoDir, '.git', 'info'), { recursive: true });
    writeFileSync(join(repoDir, '.git', 'info', 'exclude'), 'ignored.tmp\n');
    writeFileSync(join(repoDir, 'tracked.txt'), 'dirty-tracked\n');
    writeFileSync(join(repoDir, 'notes.txt'), 'untracked-notes\n');
    writeFileSync(join(repoDir, 'ignored.tmp'), 'ignored\n');
    try {
      const job = await worktreeCreateModule.startWorktreeCreateJob({
        sessionId: SESSION_ID,
        userId: USER_ID,
        repoRoot: repoDir,
      });
      expect(job.copyUncommitted).toBe(true);
      const done = await waitForJob(
        SESSION_ID,
        job.id,
        (candidate) => candidate.status === 'completed' || candidate.status === 'failed',
      );
      expect(done.status).toBe('completed');
      expect(done.uncommittedCopy).toMatchObject({
        trackedPatchApplied: true,
        untrackedFilesCopied: 1,
      });
      expect(readFileSync(join(done.path ?? '', 'tracked.txt'), 'utf8')).toBe('dirty-tracked\n');
      expect(readFileSync(join(done.path ?? '', 'notes.txt'), 'utf8')).toBe('untracked-notes\n');
      expect(existsSync(join(done.path ?? '', 'ignored.tmp'))).toBe(false);

      const cleanJob = await worktreeCreateModule.startWorktreeCreateJob({
        sessionId: OTHER_SESSION_ID,
        userId: USER_ID,
        repoRoot: repoDir,
        baseRef: 'HEAD',
      });
      expect(cleanJob.copyUncommitted).toBe(false);
      const cleanDone = await waitForJob(
        OTHER_SESSION_ID,
        cleanJob.id,
        (candidate) => candidate.status === 'completed' || candidate.status === 'failed',
      );
      expect(cleanDone.status).toBe('completed');
      expect(cleanDone.uncommittedCopy).toBeNull();
      expect(readFileSync(join(cleanDone.path ?? '', 'tracked.txt'), 'utf8')).toBe('root\n');
      expect(existsSync(join(cleanDone.path ?? '', 'notes.txt'))).toBe(false);
    } finally {
      writeFileSync(join(repoDir, 'tracked.txt'), 'root\n');
      rmSync(join(repoDir, 'notes.txt'), { force: true });
      rmSync(join(repoDir, 'ignored.tmp'), { force: true });
    }
  });
});

describe('worktree GC 回收', () => {
  it('dryRun 只报告；回收过期干净自动 worktree 并保留分支', async () => {
    seedSession(SESSION_ID, { workingDirectory: repoDir });
    const auto = await addAutoWorktree('gc-old-clean');
    ageWorktree(auto.path);
    const dry = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: '/workspace/worktrees/gc',
      payload: { repoRoot: repoDir, dryRun: true },
    });
    expect(dry.statusCode).toBe(200);
    const dryBody = dry.json<{
      dryRun: boolean;
      entries: Array<{ path: string; action: string; reason: string | null }>;
    }>();
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.entries.find((entry) => entry.path === auto.path)).toMatchObject({
      action: 'would_remove',
      reason: 'expired_clean_merged',
    });
    expect(existsSync(auto.path)).toBe(true);

    const real = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: '/workspace/worktrees/gc',
      payload: { repoRoot: repoDir },
    });
    expect(real.statusCode).toBe(200);
    const realBody = real.json<{
      removed: number;
      entries: Array<{ path: string; action: string; reason: string | null }>;
    }>();
    expect(realBody.removed).toBeGreaterThanOrEqual(1);
    expect(realBody.entries.find((entry) => entry.path === auto.path)?.action).toBe('removed');
    expect(existsSync(auto.path)).toBe(false);
    expect((await git(['rev-parse', '--verify', auto.branch])).length).toBeGreaterThan(0);
  });

  it('保留非自动、脏、未合并、被会话绑定与未过期的 worktree', async () => {
    const nonAuto = await addWorktree();
    ageWorktree(nonAuto.path);
    const dirty = await addAutoWorktree('gc-dirty', { dirty: true });
    ageWorktree(dirty.path);
    const unmerged = await addAutoWorktree('gc-unmerged', { withCommit: true });
    ageWorktree(unmerged.path);
    const bound = await addAutoWorktree('gc-bound');
    ageWorktree(bound.path);
    seedSession(SESSION_ID, {
      workingDirectory: bound.path,
      workspace: {
        root: bound.path,
        kind: 'worktree',
        repoRoot: repoDir,
        branch: bound.branch,
      },
    });
    const fresh = await addAutoWorktree('gc-fresh');

    const response = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: '/workspace/worktrees/gc',
      payload: { repoRoot: repoDir },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      entries: Array<{ path: string; action: string; reason: string | null }>;
    }>();
    expect(body.entries.find((entry) => entry.path === nonAuto.path)).toBeUndefined();
    expect(body.entries.find((entry) => entry.path === dirty.path)).toMatchObject({
      action: 'kept',
      reason: 'dirty',
    });
    expect(body.entries.find((entry) => entry.path === unmerged.path)).toMatchObject({
      action: 'kept',
      reason: 'unmerged_commits:1',
    });
    expect(body.entries.find((entry) => entry.path === bound.path)).toMatchObject({
      action: 'kept',
      reason: 'bound_session',
    });
    expect(body.entries.find((entry) => entry.path === fresh.path)).toMatchObject({
      action: 'kept',
      reason: 'not_expired',
    });
    for (const worktreePath of [nonAuto.path, dirty.path, unmerged.path, bound.path, fresh.path]) {
      expect(existsSync(worktreePath)).toBe(true);
    }
  });

  it('GC 拒绝越权/非法仓库路径与未认证请求', async () => {
    const unauthenticated = await app.inject({
      method: 'POST',
      url: '/workspace/worktrees/gc',
      payload: { repoRoot: repoDir },
    });
    expect(unauthenticated.statusCode).toBe(401);
    const forbidden = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: '/workspace/worktrees/gc',
      payload: { repoRoot: '/outside/not-allowed' },
    });
    expect(forbidden.statusCode).toBe(400);
  });
});
