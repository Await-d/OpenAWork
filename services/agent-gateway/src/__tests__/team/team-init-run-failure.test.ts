import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as AuthModule from '../../infra/auth.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as TeamInitRoutesModule from '../../routes/team-init.js';
import type * as PlannerModule from '../../team/init/team-init-planner.js';
import type * as TeamInitStoreModule from '../../team/init/team-init-store.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';

// 无 LLM：全部走启发式兜底，聚焦「步骤抛错 → 部分失败」契约。
vi.mock('../../provider/auxiliary-llm-config.js', () => ({
  resolveAuxiliaryLlmConfig: async () => null,
  resolveAuxiliaryLlmConfigCandidates: async () => [],
}));

// 注入故障：bind-tools-per-layer 写回时抛错，模拟单步失败。
vi.mock('../../team/init/team-init-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof TeamInitStoreModule>();
  return {
    ...actual,
    finalizeTeamInitStep: (input: Parameters<typeof actual.finalizeTeamInitStep>[0]) => {
      if (input.stepKey === 'bind-tools-per-layer') {
        throw new Error('simulated bind failure');
      }
      return actual.finalizeTeamInitStep(input);
    },
  };
});

let dbModule: typeof DbModule;
let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let teamInitRoutes: typeof TeamInitRoutesModule.teamInitRoutes;
let planner: typeof PlannerModule;

const USER_ID = 'u-team-init-run-fail';
const TEAM_WORKSPACE_ID = 'tw-team-init-run-fail';
const SESSION_ID = 's-team-init-run-fail';
let workspaceRoots: string[] = [];

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(teamInitRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance): string {
  return `Bearer ${app.jwt.sign({ sub: USER_ID, email: `${USER_ID}@example.com` })}`;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  teamInitRoutes = (await import('../../routes/team-init.js')).teamInitRoutes;
  planner = await import('../../team/init/team-init-planner.js');
  workspaceRoots = [mkdtempSync(join(tmpdir(), 'openawork-team-init-run-fail-'))];
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM memory_revisions', []);
  dbModule.sqliteRun('DELETE FROM memory_proposals', []);
  dbModule.sqliteRun('DELETE FROM memories', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM team_audit_logs', []);
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
});

afterAll(async () => {
  await dbModule.closeDb();
  for (const root of workspaceRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('POST /init/run 部分失败', () => {
  it('单步抛错时返回 200，失败步骤标 failed，其余步骤保持 done', async () => {
    const dir = join(workspaceRoots[0]!, 'run-partial-failure');
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"name":"demo"}', 'utf8');
    const state = await planner.planTeamInit({
      workingRoot: dir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    dbModule.sqliteRun(
      `INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json, state_status, role_layer)
       VALUES (?, ?, 'team-init-route', ?, 'idle', 'reception')`,
      [
        SESSION_ID,
        USER_ID,
        JSON.stringify({
          teamWorkspaceId: TEAM_WORKSPACE_ID,
          workingDirectory: dir,
          teamInit: state,
        }),
      ],
    );

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/team/sessions/${SESSION_ID}/init/run`,
        headers: { authorization: bearer(app) },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        teamInit: {
          phase: string;
          steps: Array<{ key: string; status: string; error?: string | null }>;
          bindings: { architectureSummary?: string | null };
        };
        results: Array<{ stepKey: string; ok: boolean; reason?: string }>;
      };
      expect(body.results).toEqual([
        { stepKey: 'init-git-repo', ok: true },
        { stepKey: 'read-project-level1', ok: true },
        { stepKey: 'extract-project-memory', ok: true },
        { stepKey: 'understand-architecture', ok: true },
        { stepKey: 'bind-tools-per-layer', ok: false, reason: 'simulated bind failure' },
      ]);
      const steps = body.teamInit.steps;
      expect(steps.find((s) => s.key === 'read-project-level1')?.status).toBe('done');
      expect(steps.find((s) => s.key === 'extract-project-memory')?.status).toBe('done');
      expect(steps.find((s) => s.key === 'understand-architecture')?.status).toBe('done');
      const bindStep = steps.find((s) => s.key === 'bind-tools-per-layer');
      expect(bindStep?.status).toBe('failed');
      expect(bindStep?.error).toContain('simulated bind failure');
      expect(body.teamInit.bindings.architectureSummary).toContain('项目顶层目录');
      expect(body.teamInit.phase).toBe('in_progress');
    } finally {
      await app.close();
    }
  });

  it('再次调用默认批量执行时只重试 failed 步骤', async () => {
    const dir = join(workspaceRoots[0]!, 'run-partial-retry');
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"name":"demo"}', 'utf8');
    const state = await planner.planTeamInit({
      workingRoot: dir,
      teamWorkspaceId: TEAM_WORKSPACE_ID,
      userId: USER_ID,
    });
    dbModule.sqliteRun(
      `INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json, state_status, role_layer)
       VALUES (?, ?, 'team-init-route', ?, 'idle', 'reception')`,
      [
        SESSION_ID,
        USER_ID,
        JSON.stringify({
          teamWorkspaceId: TEAM_WORKSPACE_ID,
          workingDirectory: dir,
          teamInit: state,
        }),
      ],
    );

    const app = await buildApp();
    try {
      const first = await app.inject({
        method: 'POST',
        url: `/team/sessions/${SESSION_ID}/init/run`,
        headers: { authorization: bearer(app) },
      });
      expect(first.statusCode).toBe(200);

      const second = await app.inject({
        method: 'POST',
        url: `/team/sessions/${SESSION_ID}/init/run`,
        headers: { authorization: bearer(app) },
      });
      expect(second.statusCode).toBe(200);
      const body = second.json() as {
        results: Array<{ stepKey: string; ok: boolean; reason?: string }>;
      };
      expect(body.results).toEqual([
        { stepKey: 'bind-tools-per-layer', ok: false, reason: 'simulated bind failure' },
      ]);
    } finally {
      await app.close();
    }
  });
});
