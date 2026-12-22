import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as ErrorHandlerModule from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as CompareRouteModule from '../../routes/compare.js';
import type * as CompetitionModule from '../../compare/isolated-competition.js';
import * as competitionOperationLock from '../../compare/competition-operation-lock.js';
import { defaultGitRunner } from '../../workspace/git/executor.js';
import type { GitRunOptions, GitRunResult, GitRunner } from '../../workspace/git/types.js';

const execFileAsync = promisify(execFile);
const baseDir = mkdtempSync(join(tmpdir(), 'openawork-competition-'));
const dataDir = join(baseDir, 'data');
const workspaceRoot = join(baseDir, 'ws');
mkdirSync(dataDir, { recursive: true });
mkdirSync(workspaceRoot, { recursive: true });

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'competition-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const USER_ID = 'u-competition';
const OTHER_USER_ID = 'u-competition-other';

const MODELS: Array<{
  providerId: string;
  providerName: string;
  providerType: string;
  modelId: string;
  modelLabel: string;
  inputPricePerMillion: number | null;
  outputPricePerMillion: number | null;
  contextWindow: number | null;
  maxOutputTokens: number | null;
}> = [
  {
    providerId: 'p1',
    providerName: 'Provider 1',
    providerType: 'openai',
    modelId: 'm1',
    modelLabel: 'Model 1',
    inputPricePerMillion: 1,
    outputPricePerMillion: 2,
    contextWindow: 128000,
    maxOutputTokens: 4096,
  },
  {
    providerId: 'p1',
    providerName: 'Provider 1',
    providerType: 'openai',
    modelId: 'm2',
    modelLabel: 'Model 2',
    inputPricePerMillion: 1,
    outputPricePerMillion: 2,
    contextWindow: 128000,
    maxOutputTokens: 4096,
  },
];

let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let dbModule: typeof DbModule;
let registerErrorHandler: typeof ErrorHandlerModule.registerErrorHandler;
let createCompareRoutes: typeof CompareRouteModule.createCompareRoutes;
let competitionModule: typeof CompetitionModule;
let app: FastifyInstance;
let repoDir = '';
let repoSeed = 0;

let runnerBehavior: (
  input: CompetitionModule.CompetitionCandidateRunInput,
) => Promise<CompetitionModule.CompetitionCandidateRunOutput>;

async function git(args: string[], cwd = repoDir): Promise<string> {
  const result = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return result.stdout.trim();
}

async function createTempRepo(): Promise<string> {
  repoSeed += 1;
  const dir = join(workspaceRoot, `repo-${repoSeed}`);
  mkdirSync(dir, { recursive: true });
  await git(['init', '-q'], dir);
  await git(['config', 'user.email', 'competition-test@example.com'], dir);
  await git(['config', 'user.name', 'Competition Test'], dir);
  writeFileSync(join(dir, 'tracked.txt'), 'base\n');
  await git(['add', 'tracked.txt'], dir);
  await git(['commit', '-qm', 'initial'], dir);
  return dir;
}

function authHeaders(userId = USER_ID): { authorization: string } {
  return {
    authorization: `Bearer ${app.jwt.sign({ sub: userId, email: `${userId}@example.com` })}`,
  };
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function createBlockingRunner(
  block: (argv: readonly string[], options: GitRunOptions) => Promise<void> | void,
): GitRunner {
  return {
    async run(argv: readonly string[], options: GitRunOptions): Promise<GitRunResult> {
      await block(argv, options);
      return defaultGitRunner.run(argv, options);
    },
  };
}

async function waitForCompetition(
  competitionId: string,
  predicate: (record: CompetitionModule.CompetitionRecord) => boolean,
): Promise<CompetitionModule.CompetitionRecord> {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const record = competitionModule.getIsolatedCompetition(USER_ID, competitionId);
    if (predicate(record)) return record;
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  throw new Error(`等待竞赛状态超时：${competitionId}`);
}

async function startCompetition(payload: Record<string, unknown>): Promise<{
  statusCode: number;
  body: {
    ok?: boolean;
    code?: string;
    name?: string;
    error?: string;
    competition?: CompetitionModule.CompetitionRecord;
  };
}> {
  const response = await app.inject({
    headers: authHeaders(),
    method: 'POST',
    url: '/compare/competitions',
    payload,
  });
  return { statusCode: response.statusCode, body: response.json() };
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  registerErrorHandler = (await import('../../infra/error-handler.js')).registerErrorHandler;
  createCompareRoutes = (await import('../../routes/compare.js')).createCompareRoutes;
  competitionModule = await import('../../compare/isolated-competition.js');
  runnerBehavior = async (input) => {
    writeFileSync(join(input.worktreePath, 'tracked.txt'), `model-${input.modelId}\n`);
    writeFileSync(join(input.worktreePath, `${input.modelId}.txt`), 'created\n');
    return { ok: true, text: `done ${input.modelId}` };
  };
  app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  registerErrorHandler(app);
  await app.register(
    createCompareRoutes({
      listModels: async () => MODELS,
      competitionDeps: {
        modelOptions: MODELS,
        runCandidate: (input) => runnerBehavior(input),
      },
    }),
  );
  await app.ready();
});

beforeEach(async () => {
  competitionModule.__resetCompetitionsForTests();
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM session_runtime_threads');
  dbModule.sqliteRun('DELETE FROM permission_requests');
  dbModule.sqliteRun('DELETE FROM question_requests');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'competition@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'competition-other@example.com',
  ]);
  repoDir = await createTempRepo();
  dbModule.sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES ('seed-repo-session', ?, 'seed', ?, 'idle')",
    [USER_ID, JSON.stringify({ workingDirectory: repoDir })],
  );
  runnerBehavior = async (input) => {
    writeFileSync(join(input.worktreePath, 'tracked.txt'), `model-${input.modelId}\n`);
    writeFileSync(join(input.worktreePath, `${input.modelId}.txt`), 'created\n');
    return { ok: true, text: `done ${input.modelId}` };
  };
});

afterAll(async () => {
  competitionModule.__resetCompetitionsForTests();
  await app.close();
  await dbModule.closeDb();
  rmSync(baseDir, { recursive: true, force: true });
});

describe('隔离竞赛（CMP-05）', () => {
  it('每个候选在独立 worktree 执行并产出 diff；选优合并后可一键清理未选中', async () => {
    const started = await startCompetition({
      repoRoot: repoDir,
      prompt: '实现 tracked.txt 的改动',
      candidates: [
        { providerId: 'p1', modelId: 'm1' },
        { providerId: 'p1', modelId: 'm2' },
      ],
    });
    expect(started.statusCode).toBe(202);
    const competitionId = started.body.competition?.id ?? '';
    expect(competitionId.length).toBeGreaterThan(0);
    await competitionModule.__waitForCompetitionForTests(competitionId);

    const detail = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/compare/competitions/${competitionId}`,
    });
    expect(detail.statusCode).toBe(200);
    const record = detail.json<{ competition: CompetitionModule.CompetitionRecord }>().competition;
    expect(record.status).toBe('completed');
    expect(record.candidates).toHaveLength(2);
    for (const candidate of record.candidates) {
      expect(candidate.status).toBe('completed');
      expect(candidate.sessionId).toBeTruthy();
      expect(candidate.worktreePath).toBeTruthy();
      expect(candidate.branch).toBeTruthy();
      expect(candidate.resultText).toBe(`done ${candidate.modelId}`);
      expect(candidate.diff?.filesChanged).toBe(2);
      expect(candidate.diff?.additions).toBeGreaterThan(0);
      expect(candidate.diff?.files.map((file) => file.path)).toContain(`${candidate.modelId}.txt`);
      expect(existsSync(candidate.worktreePath ?? '')).toBe(true);
      const sessionRow = dbModule.sqliteGet<{ metadata_json: string }>(
        'SELECT metadata_json FROM sessions WHERE id = ?',
        [candidate.sessionId],
      );
      const metadata = JSON.parse(sessionRow?.metadata_json ?? '{}') as {
        source?: string;
        workspace?: { kind?: string; root?: string; branch?: string };
        permissionMode?: string;
      };
      expect(metadata.source).toBe('compare_competition');
      expect(metadata.workspace).toMatchObject({
        kind: 'worktree',
        root: candidate.worktreePath,
        branch: candidate.branch,
      });
      expect(metadata.permissionMode).toBe('yolo');
    }
    const distinctPaths = new Set(record.candidates.map((candidate) => candidate.worktreePath));
    expect(distinctPaths.size).toBe(2);

    const otherUserDetail = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'GET',
      url: `/compare/competitions/${competitionId}`,
    });
    expect(otherUserDetail.statusCode).toBe(404);

    const winner = record.candidates[0];
    const loser = record.candidates[1];
    const chosen = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/choose`,
      payload: { candidateId: winner?.id, cleanupUnselected: true },
    });
    expect(chosen.statusCode).toBe(200);
    const chosenBody = chosen.json<{
      ok: boolean;
      merged: boolean;
      removedCandidateIds: string[];
      competition: CompetitionModule.CompetitionRecord;
    }>();
    expect(chosenBody.merged).toBe(true);
    expect(chosenBody.removedCandidateIds).toContain(loser?.id);
    expect(chosenBody.competition.chosenCandidateId).toBe(winner?.id);
    expect(chosenBody.competition.mergeStatus).toBe('merged');
    expect(chosenBody.competition.mergeCommit).toBeTruthy();
    expect(readFileSync(join(repoDir, 'tracked.txt'), 'utf8')).toBe(`model-${winner?.modelId}\n`);
    expect(readFileSync(join(repoDir, `${winner?.modelId}.txt`), 'utf8')).toBe('created\n');
    expect(existsSync(loser?.worktreePath ?? '')).toBe(false);
    await expect(git(['rev-parse', '--verify', loser?.branch ?? ''])).rejects.toThrow();
    expect(existsSync(winner?.worktreePath ?? '')).toBe(true);
    expect((await git(['status', '--porcelain'])).length).toBe(0);

    const chooseAgainOther = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/choose`,
      payload: { candidateId: loser?.id },
    });
    expect(chooseAgainOther.statusCode).toBe(409);
    expect(chooseAgainOther.json<{ code: string }>().code).toBe('competition_already_chosen');

    const cleanupChosen = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/cleanup`,
      payload: { includeChosen: true },
    });
    expect(cleanupChosen.statusCode).toBe(200);
    expect(existsSync(winner?.worktreePath ?? '')).toBe(false);
    await expect(git(['rev-parse', '--verify', winner?.branch ?? ''])).rejects.toThrow();
  });

  it('候选在 worktree 内自行 commit 时仍能收集完整 diff 并合并', async () => {
    runnerBehavior = async (input) => {
      writeFileSync(join(input.worktreePath, 'tracked.txt'), 'self-committed\n');
      await git(['add', 'tracked.txt'], input.worktreePath);
      await git(
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '-qm',
          'self commit',
        ],
        input.worktreePath,
      );
      return { ok: true, text: 'committed' };
    };
    const started = await startCompetition({
      repoRoot: repoDir,
      prompt: '测试候选自行 commit',
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
    });
    const competitionId = started.body.competition?.id ?? '';
    await competitionModule.__waitForCompetitionForTests(competitionId);
    const record = competitionModule.getIsolatedCompetition(USER_ID, competitionId);
    const candidate = record.candidates[0];
    expect(candidate?.status).toBe('completed');
    expect(candidate?.diff?.files.map((file) => file.path)).toContain('tracked.txt');
    expect(candidate?.diff?.additions).toBe(1);
    const chosen = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/choose`,
      payload: { candidateId: candidate?.id, cleanupUnselected: true },
    });
    expect(chosen.statusCode).toBe(200);
    expect(chosen.json<{ merged: boolean }>().merged).toBe(true);
    expect(readFileSync(join(repoDir, 'tracked.txt'), 'utf8')).toBe('self-committed\n');
  });

  it('.worktreeinclude 共享目录链接不计入候选 diff', async () => {
    writeFileSync(join(repoDir, '.worktreeinclude'), 'shared:shared-deps\n');
    mkdirSync(join(repoDir, 'shared-deps'), { recursive: true });
    writeFileSync(join(repoDir, 'shared-deps', 'dep.txt'), 'dep');
    const started = await startCompetition({
      repoRoot: repoDir,
      prompt: '测试共享链接排除',
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
    });
    const competitionId = started.body.competition?.id ?? '';
    await competitionModule.__waitForCompetitionForTests(competitionId);
    const record = competitionModule.getIsolatedCompetition(USER_ID, competitionId);
    const candidate = record.candidates[0];
    expect(candidate?.status).toBe('completed');
    expect(candidate?.diff?.files.map((file) => file.path)).not.toContain('shared-deps');
    expect(candidate?.diff?.filesChanged).toBe(2);
    expect(
      readFileSync(join(candidate?.worktreePath ?? '', 'shared-deps', 'dep.txt'), 'utf8'),
    ).toBe('dep');
    const chosen = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/choose`,
      payload: { candidateId: candidate?.id, cleanupUnselected: true },
    });
    expect(chosen.statusCode).toBe(200);
    expect((await git(['ls-files', 'shared-deps'])).length).toBe(0);
  });

  it('合并失败后候选分支提交保留，解决阻碍后可重试合并', async () => {
    runnerBehavior = async (input) => {
      writeFileSync(join(input.worktreePath, 'new-file.txt'), 'from-candidate\n');
      return { ok: true, text: 'done' };
    };
    const started = await startCompetition({
      repoRoot: repoDir,
      prompt: '测试合并失败重试',
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
    });
    const competitionId = started.body.competition?.id ?? '';
    await competitionModule.__waitForCompetitionForTests(competitionId);
    const candidate = competitionModule.getIsolatedCompetition(USER_ID, competitionId)
      .candidates[0];
    expect(candidate?.status).toBe('completed');
    writeFileSync(join(repoDir, 'new-file.txt'), 'from-main-untracked\n');
    const failed = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/choose`,
      payload: { candidateId: candidate?.id },
    });
    expect(failed.statusCode).toBe(409);
    expect(failed.json<{ code: string }>().code).toBe('competition_merge_failed');
    expect(
      competitionModule.getIsolatedCompetition(USER_ID, competitionId).chosenCandidateId,
    ).toBeNull();
    expect(readFileSync(join(repoDir, 'new-file.txt'), 'utf8')).toBe('from-main-untracked\n');

    rmSync(join(repoDir, 'new-file.txt'), { force: true });
    const retried = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/choose`,
      payload: { candidateId: candidate?.id, cleanupUnselected: true },
    });
    expect(retried.statusCode).toBe(200);
    expect(retried.json<{ merged: boolean }>().merged).toBe(true);
    expect(readFileSync(join(repoDir, 'new-file.txt'), 'utf8')).toBe('from-candidate\n');
    expect(competitionModule.getIsolatedCompetition(USER_ID, competitionId).chosenCandidateId).toBe(
      candidate?.id,
    );
  });

  it('单候选失败不影响其它候选，竞赛仍完成并保留各自结果', async () => {
    runnerBehavior = async (input) => {
      if (input.modelId === 'm1') {
        throw new Error('m1 模拟失败');
      }
      writeFileSync(join(input.worktreePath, 'm2.txt'), 'ok\n');
      return { ok: true, text: 'm2 done' };
    };
    const started = await startCompetition({
      repoRoot: repoDir,
      prompt: '测试失败隔离',
      candidates: [
        { providerId: 'p1', modelId: 'm1' },
        { providerId: 'p1', modelId: 'm2' },
      ],
    });
    expect(started.statusCode).toBe(202);
    const competitionId = started.body.competition?.id ?? '';
    await competitionModule.__waitForCompetitionForTests(competitionId);
    const record = competitionModule.getIsolatedCompetition(USER_ID, competitionId);
    expect(record.status).toBe('completed');
    const failed = record.candidates.find((candidate) => candidate.modelId === 'm1');
    const ok = record.candidates.find((candidate) => candidate.modelId === 'm2');
    expect(failed?.status).toBe('failed');
    expect(failed?.error).toContain('m1 模拟失败');
    expect(ok?.status).toBe('completed');
    expect(ok?.diff?.files[0]?.path).toBe('m2.txt');

    const cleanup = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/cleanup`,
      payload: {},
    });
    expect(cleanup.statusCode).toBe(200);
    expect(cleanup.json<{ removedCandidateIds: string[] }>().removedCandidateIds).toHaveLength(2);
  });

  it('单候选超时被标记 timeout，其它候选不受影响', async () => {
    runnerBehavior = async (input) => {
      if (input.modelId === 'm1') {
        return new Promise((_, reject) => {
          input.signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      writeFileSync(join(input.worktreePath, 'm2.txt'), 'ok\n');
      return { ok: true, text: 'm2 done' };
    };
    const started = await startCompetition({
      repoRoot: repoDir,
      prompt: '测试超时隔离',
      timeoutMs: 1000,
      candidates: [
        { providerId: 'p1', modelId: 'm1' },
        { providerId: 'p1', modelId: 'm2' },
      ],
    });
    const competitionId = started.body.competition?.id ?? '';
    await competitionModule.__waitForCompetitionForTests(competitionId);
    const record = competitionModule.getIsolatedCompetition(USER_ID, competitionId);
    const timedOut = record.candidates.find((candidate) => candidate.modelId === 'm1');
    const ok = record.candidates.find((candidate) => candidate.modelId === 'm2');
    expect(timedOut?.status).toBe('timeout');
    expect(timedOut?.error).toContain('1000ms');
    expect(ok?.status).toBe('completed');
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/cleanup`,
      payload: {},
    });
  });

  it('取消进行中的竞赛会中止候选；清理可移除全部候选 worktree', async () => {
    runnerBehavior = async (input) => {
      return new Promise((_, reject) => {
        input.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    };
    const started = await startCompetition({
      repoRoot: repoDir,
      prompt: '测试取消',
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
    });
    expect(started.statusCode).toBe(202);
    const competitionId = started.body.competition?.id ?? '';
    const running = await waitForCompetition(
      competitionId,
      (record) =>
        record.candidates[0]?.status === 'running' && record.candidates[0]?.worktreePath !== null,
    );
    const cancelled = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/cancel`,
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json<{ cancelled: boolean }>().cancelled).toBe(true);
    await competitionModule.__waitForCompetitionForTests(competitionId);
    const record = competitionModule.getIsolatedCompetition(USER_ID, competitionId);
    expect(record.status).toBe('cancelled');
    expect(record.candidates[0]?.status).toBe('cancelled');
    const cleanup = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/cleanup`,
      payload: {},
    });
    expect(cleanup.statusCode).toBe(200);
    expect(existsSync(running.candidates[0]?.worktreePath ?? '')).toBe(false);
  });

  it('主仓库脏或合并冲突时拒绝选优并保持主仓库原状', async () => {
    const started = await startCompetition({
      repoRoot: repoDir,
      prompt: '测试脏工作区与冲突',
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
    });
    const competitionId = started.body.competition?.id ?? '';
    await competitionModule.__waitForCompetitionForTests(competitionId);
    const candidate = competitionModule.getIsolatedCompetition(USER_ID, competitionId)
      .candidates[0];
    expect(candidate?.status).toBe('completed');

    writeFileSync(join(repoDir, 'tracked.txt'), 'dirty\n');
    const dirty = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/choose`,
      payload: { candidateId: candidate?.id },
    });
    expect(dirty.statusCode).toBe(409);
    expect(dirty.json<{ code: string }>().code).toBe('competition_workspace_dirty');

    writeFileSync(join(repoDir, 'tracked.txt'), 'main-change\n');
    await git(['add', 'tracked.txt']);
    await git(['commit', '-qm', 'main change']);
    const conflict = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/choose`,
      payload: { candidateId: candidate?.id },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json<{ code: string }>().code).toBe('competition_merge_conflict');
    expect(readFileSync(join(repoDir, 'tracked.txt'), 'utf8')).toBe('main-change\n');
    expect(existsSync(join(repoDir, '.git', 'MERGE_HEAD'))).toBe(false);
    expect((await git(['status', '--porcelain'])).length).toBe(0);
    const cleanupAfterFailure = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/cleanup`,
      payload: {},
    });
    expect(cleanupAfterFailure.statusCode).toBe(200);
  });

  it('进行中的 choose 阻止并发 choose / cleanup（409），完成后释放 guard', async () => {
    const started = await startCompetition({
      repoRoot: repoDir,
      prompt: '测试并发操作互斥',
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
    });
    expect(started.statusCode).toBe(202);
    const competitionId = started.body.competition?.id ?? '';
    await competitionModule.__waitForCompetitionForTests(competitionId);
    const candidate = competitionModule.getIsolatedCompetition(USER_ID, competitionId)
      .candidates[0];
    expect(candidate?.status).toBe('completed');

    const entered = createDeferred();
    const gate = createDeferred();
    const blockingRunner = createBlockingRunner(async (argv) => {
      if (argv[0] === 'status') {
        entered.resolve();
        await gate.promise;
      }
    });

    const choosePromise = competitionModule.chooseIsolatedCompetitionCandidate({
      userId: USER_ID,
      competitionId,
      candidateId: candidate?.id ?? '',
      runner: blockingRunner,
    });
    await entered.promise;

    const concurrentCleanup = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/cleanup`,
      payload: {},
    });
    expect(concurrentCleanup.statusCode).toBe(409);
    expect(concurrentCleanup.json<{ code: string }>().code).toBe(
      'competition_operation_in_progress',
    );

    const concurrentChoose = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/choose`,
      payload: { candidateId: candidate?.id },
    });
    expect(concurrentChoose.statusCode).toBe(409);
    expect(concurrentChoose.json<{ code: string }>().code).toBe(
      'competition_operation_in_progress',
    );

    gate.resolve();
    const chosen = await choosePromise;
    expect(chosen.merged).toBe(true);
    expect(readFileSync(join(repoDir, 'tracked.txt'), 'utf8')).toBe(
      `model-${candidate?.modelId}\n`,
    );

    const cleanupAfterRelease = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/cleanup`,
      payload: { includeChosen: true },
    });
    expect(cleanupAfterRelease.statusCode).toBe(200);
    expect(existsSync(candidate?.worktreePath ?? '')).toBe(false);
  });

  it('候选模型不可用时在创建 worktree / 会话前拒绝且无副作用', async () => {
    const sessionsBefore = dbModule.sqliteGet<{ count: number }>(
      'SELECT COUNT(*) AS count FROM sessions WHERE user_id = ?',
      [USER_ID],
    )?.count;
    let runnerCalls = 0;
    runnerBehavior = async () => {
      runnerCalls += 1;
      return { ok: true, text: 'should not run' };
    };

    const failed = await startCompetition({
      repoRoot: repoDir,
      prompt: '不可用模型',
      candidates: [
        { providerId: 'p1', modelId: 'm1' },
        { providerId: 'missing', modelId: 'nope' },
      ],
    });
    expect(failed.statusCode).toBe(400);
    expect(failed.body.code).toBe('competition_candidate_unavailable');
    expect(failed.body.error).toContain('missing / nope');
    expect(runnerCalls).toBe(0);
    expect(competitionModule.listIsolatedCompetitions(USER_ID)).toHaveLength(0);

    const sessionsAfter = dbModule.sqliteGet<{ count: number }>(
      'SELECT COUNT(*) AS count FROM sessions WHERE user_id = ?',
      [USER_ID],
    )?.count;
    expect(sessionsAfter).toBe(sessionsBefore);
    const worktreeList = await git(['worktree', 'list', '--porcelain']);
    expect(worktreeList.match(/^worktree /gm) ?? []).toHaveLength(1);
    expect(await git(['branch', '--list', 'openawork/competition-*'])).toBe('');

    const compareModule = await import('../../compare/model-compare.js');
    const disabledModelOptions = compareModule.buildCompareModelOptions([
      {
        id: 'disabled-provider',
        type: 'openai',
        name: 'Disabled',
        enabled: false,
        baseUrl: '',
        defaultModels: [
          {
            id: 'disabled-model',
            label: 'Disabled Model',
            enabled: true,
          },
        ],
        createdAt: '',
        updatedAt: '',
      },
    ]);
    await expect(
      competitionModule.startIsolatedCompetition({
        userId: USER_ID,
        repoRoot: repoDir,
        prompt: '禁用模型',
        candidates: [{ providerId: 'disabled-provider', modelId: 'disabled-model' }],
        deps: {
          modelOptions: disabledModelOptions,
          runner: defaultGitRunner,
          runCandidate: async () => {
            runnerCalls += 1;
            return { ok: true, text: 'should not run' };
          },
        },
      }),
    ).rejects.toMatchObject({
      code: 'competition_candidate_unavailable',
      statusCode: 400,
    });
    expect(runnerCalls).toBe(0);
    expect(competitionModule.listIsolatedCompetitions(USER_ID)).toHaveLength(0);
  });

  it('.worktreeinclude 的 shared:<glob> 在 git add 中按 glob 排除', async () => {
    writeFileSync(join(repoDir, '.worktreeinclude'), 'shared:shared-*\n');
    mkdirSync(join(repoDir, 'shared-a'), { recursive: true });
    writeFileSync(join(repoDir, 'shared-a', 'dep.txt'), 'dep');
    runnerBehavior = async (input) => {
      mkdirSync(join(input.worktreePath, 'shared-a'), { recursive: true });
      writeFileSync(join(input.worktreePath, 'shared-a', 'generated.txt'), 'generated');
      writeFileSync(join(input.worktreePath, 'tracked.txt'), 'changed\n');
      return { ok: true, text: 'done' };
    };
    const started = await startCompetition({
      repoRoot: repoDir,
      prompt: '测试共享目录 glob 排除',
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
    });
    expect(started.statusCode).toBe(202);
    const competitionId = started.body.competition?.id ?? '';
    await competitionModule.__waitForCompetitionForTests(competitionId);
    const candidate = competitionModule.getIsolatedCompetition(USER_ID, competitionId)
      .candidates[0];
    expect(candidate?.status).toBe('completed');
    const paths = candidate?.diff?.files.map((file) => file.path) ?? [];
    expect(paths).toContain('tracked.txt');
    expect(paths.some((path) => path.startsWith('shared-a'))).toBe(false);

    const chosen = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/choose`,
      payload: { candidateId: candidate?.id, cleanupUnselected: true },
    });
    expect(chosen.statusCode).toBe(200);
    expect(readFileSync(join(repoDir, 'tracked.txt'), 'utf8')).toBe('changed\n');
    expect(await git(['ls-files', 'shared-a'])).toBe('');
    expect(existsSync(join(repoDir, 'shared-a', 'generated.txt'))).toBe(false);
  });

  it('进行中的竞赛数量达到上限时拒绝启动', async () => {
    runnerBehavior = async (input) => {
      return new Promise((_, reject) => {
        input.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    };
    const first = await startCompetition({
      repoRoot: repoDir,
      prompt: '占用一',
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
    });
    const second = await startCompetition({
      repoRoot: repoDir,
      prompt: '占用二',
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
    });
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(202);
    const third = await startCompetition({
      repoRoot: repoDir,
      prompt: '超限',
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
    });
    expect(third.statusCode).toBe(409);
    expect(third.body.code).toBe('competition_active_limit');
    for (const competition of [first.body.competition, second.body.competition]) {
      if (!competition) continue;
      await app.inject({
        headers: authHeaders(),
        method: 'POST',
        url: `/compare/competitions/${competition.id}/cancel`,
      });
      await competitionModule.__waitForCompetitionForTests(competition.id);
      await app.inject({
        headers: authHeaders(),
        method: 'POST',
        url: `/compare/competitions/${competition.id}/cleanup`,
        payload: {},
      });
    }
  });

  it('另一进程已持有该仓库的 COMPARE 操作锁时，choose / cleanup 返回 409 且不等待', async () => {
    const started = await startCompetition({
      repoRoot: repoDir,
      prompt: '跨进程互斥',
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
    });
    expect(started.statusCode).toBe(202);
    const competitionId = started.body.competition?.id ?? '';
    await competitionModule.__waitForCompetitionForTests(competitionId);
    const candidate = competitionModule.getIsolatedCompetition(USER_ID, competitionId)
      .candidates[0];
    expect(candidate?.status).toBe('completed');

    // 模拟「另一个 gateway 进程」已持有该 repo 的跨进程锁（同机 pid 视为存活）。
    const foreignLock = competitionOperationLock.acquireCompetitionCrossProcessLock({
      keys: [`repo:${repoDir}`],
      repoRoot: repoDir,
      operation: 'choose',
      host: 'foreign-host',
      pid: process.pid,
      isProcessAlive: () => true,
    });
    try {
      const chooseBlocked = await app.inject({
        headers: authHeaders(),
        method: 'POST',
        url: `/compare/competitions/${competitionId}/choose`,
        payload: { candidateId: candidate?.id },
      });
      expect(chooseBlocked.statusCode).toBe(409);
      expect(chooseBlocked.json<{ code: string }>().code).toBe('competition_operation_in_progress');

      const cleanupBlocked = await app.inject({
        headers: authHeaders(),
        method: 'POST',
        url: `/compare/competitions/${competitionId}/cleanup`,
        payload: {},
      });
      expect(cleanupBlocked.statusCode).toBe(409);
      expect(cleanupBlocked.json<{ code: string }>().code).toBe(
        'competition_operation_in_progress',
      );
    } finally {
      foreignLock.release();
    }

    // 锁释放后同一操作可以成功
    const chosen = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/choose`,
      payload: { candidateId: candidate?.id },
    });
    expect(chosen.statusCode).toBe(200);
  });

  it('竞赛记录持久化：清空内存后仍可列出 / 查看 / 选优合并 / 清理', async () => {
    const started = await startCompetition({
      repoRoot: repoDir,
      prompt: '持久化测试',
      candidates: [
        { providerId: 'p1', modelId: 'm1' },
        { providerId: 'p1', modelId: 'm2' },
      ],
    });
    expect(started.statusCode).toBe(202);
    const competitionId = started.body.competition?.id ?? '';
    await competitionModule.__waitForCompetitionForTests(competitionId);

    const persistedRow = dbModule.sqliteGet<{ status: string; record_json: string }>(
      'SELECT status, record_json FROM compare_competitions WHERE id = ?',
      [competitionId],
    );
    expect(persistedRow?.status).toBe('completed');

    // 模拟网关重启：丢掉进程内 Map（DB 记录保留）。
    competitionModule.__dropCompetitionMemoryForTests();

    const listed = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: '/compare/competitions',
    });
    expect(listed.statusCode).toBe(200);
    const listBody = listed.json<{ competitions: CompetitionModule.CompetitionRecord[] }>();
    expect(listBody.competitions.map((item) => item.id)).toContain(competitionId);

    const detail = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/compare/competitions/${competitionId}`,
    });
    expect(detail.statusCode).toBe(200);
    const record = detail.json<{ competition: CompetitionModule.CompetitionRecord }>().competition;
    expect(record.status).toBe('completed');
    expect(record.candidates).toHaveLength(2);

    const winner = record.candidates[0];
    const loser = record.candidates[1];
    const chosen = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/choose`,
      payload: { candidateId: winner?.id, cleanupUnselected: true },
    });
    expect(chosen.statusCode).toBe(200);
    const chosenBody = chosen.json<{
      merged: boolean;
      removedCandidateIds: string[];
      competition: CompetitionModule.CompetitionRecord;
    }>();
    expect(chosenBody.merged).toBe(true);
    expect(chosenBody.removedCandidateIds).toContain(loser?.id);
    expect(chosenBody.competition.chosenCandidateId).toBe(winner?.id);

    // 选优结果也落库：再次丢内存后仍能看到 chosenCandidateId / mergeStatus。
    competitionModule.__dropCompetitionMemoryForTests();
    const reloaded = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/compare/competitions/${competitionId}`,
    });
    const reloadedRecord = reloaded.json<{ competition: CompetitionModule.CompetitionRecord }>()
      .competition;
    expect(reloadedRecord.chosenCandidateId).toBe(winner?.id);
    expect(reloadedRecord.mergeStatus).toBe('merged');
  });

  it('重启后仍为 running 的持久化记录收敛为 failed，不自动重跑', async () => {
    const started = await startCompetition({
      repoRoot: repoDir,
      prompt: '中断恢复测试',
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
    });
    expect(started.statusCode).toBe(202);
    const competitionId = started.body.competition?.id ?? '';
    await competitionModule.__waitForCompetitionForTests(competitionId);

    // 伪造「崩溃时仍在 running」的持久化快照。
    const row = dbModule.sqliteGet<{ record_json: string }>(
      'SELECT record_json FROM compare_competitions WHERE id = ?',
      [competitionId],
    );
    const snapshot = JSON.parse(row?.record_json ?? '{}') as CompetitionModule.CompetitionRecord;
    snapshot.status = 'running';
    snapshot.completedAt = null;
    snapshot.candidates = snapshot.candidates.map((candidate) => ({
      ...candidate,
      status: 'running',
      completedAt: null,
    }));
    dbModule.sqliteRun('UPDATE compare_competitions SET status = ?, record_json = ? WHERE id = ?', [
      'running',
      JSON.stringify(snapshot),
      competitionId,
    ]);

    competitionModule.__dropCompetitionMemoryForTests();

    const detail = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/compare/competitions/${competitionId}`,
    });
    expect(detail.statusCode).toBe(200);
    const record = detail.json<{ competition: CompetitionModule.CompetitionRecord }>().competition;
    expect(record.status).toBe('failed');
    expect(record.error).toContain('重启');
    expect(record.candidates.every((candidate) => candidate.status === 'failed')).toBe(true);

    // 收敛结果已写回 DB（不是只在返回里改）。
    const afterRow = dbModule.sqliteGet<{ status: string }>(
      'SELECT status FROM compare_competitions WHERE id = ?',
      [competitionId],
    );
    expect(afterRow?.status).toBe('failed');
  });

  it('运行中累计成本超过预算时熔断全部候选', async () => {
    let abortedCount = 0;
    runnerBehavior = async (input) => {
      // 每候选报一次高额用量（价格：input 1 USD/M、output 2 USD/M）。
      input.onUsage?.({ inputTokens: 1_000_000, outputTokens: 1_000_000 });
      // 真实 runner 至少经过一个异步边界才会看到 abort；这里也先让出一次微任务。
      await Promise.resolve();
      return new Promise((_, reject) => {
        if (input.signal.aborted) {
          abortedCount += 1;
          reject(new Error('aborted'));
          return;
        }
        input.signal.addEventListener('abort', () => {
          abortedCount += 1;
          reject(new Error('aborted'));
        });
      });
    };
    const started = await startCompetition({
      repoRoot: repoDir,
      prompt: '预算熔断',
      maxCostUsd: 0.5,
      candidates: [
        { providerId: 'p1', modelId: 'm1' },
        { providerId: 'p1', modelId: 'm2' },
      ],
    });
    expect(started.statusCode).toBe(202);
    expect(started.body.competition?.maxCostUsd).toBe(0.5);
    const competitionId = started.body.competition?.id ?? '';
    await competitionModule.__waitForCompetitionForTests(competitionId);
    const record = competitionModule.getIsolatedCompetition(USER_ID, competitionId);
    expect(record.status).toBe('failed');
    expect(record.error).toContain('预算');
    expect(record.totalCostUsd).toBeGreaterThan(0.5);
    // 第一个触发的候选中止；另一个若尚未进入 runner 会在入口处直接收敛为 failed。
    expect(abortedCount).toBeGreaterThanOrEqual(1);
    for (const candidate of record.candidates) {
      expect(candidate.status).toBe('failed');
      expect(candidate.error).toContain('预算');
    }
    // 触发熔断的那个候选已累计成本；在入口处即被中止的候选可能尚未产生用量。
    expect(record.candidates.some((candidate) => candidate.costUsd !== null)).toBe(true);
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/cleanup`,
      payload: {},
    });
  });

  it('取消竞赛默认自动清理候选 worktree；cleanupOnCancel=false 时保留供手动清理', async () => {
    runnerBehavior = async (input) => {
      return new Promise((_, reject) => {
        input.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    };
    const started = await startCompetition({
      repoRoot: repoDir,
      prompt: '取消自动清理',
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
    });
    expect(started.statusCode).toBe(202);
    const competitionId = started.body.competition?.id ?? '';
    const running = await waitForCompetition(
      competitionId,
      (record) =>
        record.candidates[0]?.status === 'running' && record.candidates[0]?.worktreePath !== null,
    );
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${competitionId}/cancel`,
    });
    await competitionModule.__waitForCompetitionForTests(competitionId);
    const record = competitionModule.getIsolatedCompetition(USER_ID, competitionId);
    expect(record.status).toBe('cancelled');
    expect(record.candidates[0]?.worktreeCleanedAt).toBeTruthy();
    expect(existsSync(running.candidates[0]?.worktreePath ?? '')).toBe(false);

    // cleanupOnCancel=false：取消后 worktree 保留，可手动清理。
    const kept = await startCompetition({
      repoRoot: repoDir,
      prompt: '取消不自动清理',
      cleanupOnCancel: false,
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
    });
    expect(kept.statusCode).toBe(202);
    const keptId = kept.body.competition?.id ?? '';
    const keptRunning = await waitForCompetition(
      keptId,
      (item) =>
        item.candidates[0]?.status === 'running' && item.candidates[0]?.worktreePath !== null,
    );
    await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${keptId}/cancel`,
    });
    await competitionModule.__waitForCompetitionForTests(keptId);
    const keptRecord = competitionModule.getIsolatedCompetition(USER_ID, keptId);
    expect(keptRecord.candidates[0]?.worktreeCleanedAt).toBeNull();
    expect(existsSync(keptRunning.candidates[0]?.worktreePath ?? '')).toBe(true);
    const manualCleanup = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/compare/competitions/${keptId}/cleanup`,
      payload: {},
    });
    expect(manualCleanup.statusCode).toBe(200);
    expect(existsSync(keptRunning.candidates[0]?.worktreePath ?? '')).toBe(false);
  });

  it('非法 maxCostUsd 在创建前被拒绝（400）', async () => {
    const rejected = await startCompetition({
      repoRoot: repoDir,
      prompt: '非法预算',
      maxCostUsd: -1,
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.body.name).toBe('BadRequest');
  });
});
