import Fastify, { type FastifyInstance } from 'fastify';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import { registerErrorHandler } from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as WorkspaceRoutesModule from '../../routes/workspace.js';

const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-policy-routes-'));
const projectRoot = join(workspaceRoot, 'project');

process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'policy-route-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const USER_ID = 'u-policy-routes';
const SESSION_ID = 's-policy-routes';

let dbModule: typeof DbModule;
let workspaceRoutes: typeof WorkspaceRoutesModule.workspaceRoutes;
let workspaceFileSearchThrottle: typeof WorkspaceRoutesModule.workspaceFileSearchThrottle;
let largeFilePreviewGate: typeof WorkspaceRoutesModule.largeFilePreviewGate;

/** 断言 403 响应体是「策略文件」拒绝，而不是路径越界 / ignore 规则 / 审批。 */
function expectPolicyDenial(body: { error?: string }): void {
  expect(body.error).toBeDefined();
  expect(body.error).toContain('policy file');
  expect(body.error).toContain('自我提权');
}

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
  return `Bearer ${app.jwt.sign({ sub: USER_ID, email: 'policy@example.com' })}`;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  const routesModule = await import('../../routes/workspace.js');
  workspaceRoutes = routesModule.workspaceRoutes;
  workspaceFileSearchThrottle = routesModule.workspaceFileSearchThrottle;
  largeFilePreviewGate = routesModule.largeFilePreviewGate;
});

beforeEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
  mkdirSync(projectRoot, { recursive: true });
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'policy', ?, 'idle')`,
    [SESSION_ID, USER_ID, JSON.stringify({ workingDirectory: projectRoot })],
  );
  writeFileSync(join(projectRoot, '.agentignore'), '/deploy/\n', 'utf8');
  writeFileSync(join(projectRoot, '.openawork.permissions.json'), '{"rules":[]}', 'utf8');
  writeFileSync(join(projectRoot, 'normal.txt'), 'normal\n', 'utf8');
  workspaceFileSearchThrottle.reset();
  largeFilePreviewGate.reset();
});

afterAll(async () => {
  await dbModule.closeDb();
  rmSync(workspaceRoot, { recursive: true, force: true });
});

describe('工作区路由：策略文件写保护', () => {
  it('PUT /workspace/file 拒绝写 .agentignore', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'PUT',
        url: '/workspace/file',
        headers: { authorization: bearer(app) },
        payload: {
          path: join(projectRoot, '.agentignore'),
          content: '',
          sessionId: SESSION_ID,
        },
      });
      expect(response.statusCode).toBe(403);
      expectPolicyDenial(response.json());
    } finally {
      await app.close();
    }
  });

  it('PUT /workspace/file 拒绝写 .openawork.permissions.json', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'PUT',
        url: '/workspace/file',
        headers: { authorization: bearer(app) },
        payload: {
          path: join(projectRoot, '.openawork.permissions.json'),
          content: '{"rules":[]}',
          sessionId: SESSION_ID,
        },
      });
      expect(response.statusCode).toBe(403);
      expectPolicyDenial(response.json());
    } finally {
      await app.close();
    }
  });

  it('POST /workspace/file 拒绝创建策略文件', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/file',
        headers: { authorization: bearer(app) },
        payload: {
          path: join(projectRoot, 'nested', '.agentignore'),
          content: '',
          sessionId: SESSION_ID,
        },
      });
      expect(response.statusCode).toBe(403);
      expectPolicyDenial(response.json());
    } finally {
      await app.close();
    }
  });

  it('POST /workspace/directory 拒绝创建同名目录', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/directory',
        headers: { authorization: bearer(app) },
        payload: { path: join(projectRoot, '.agentignore'), sessionId: SESSION_ID },
      });
      expect(response.statusCode).toBe(403);
      expectPolicyDenial(response.json());
    } finally {
      await app.close();
    }
  });

  it('DELETE /workspace/entry 拒绝删除策略文件', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'DELETE',
        url: `/workspace/entry?path=${encodeURIComponent(join(projectRoot, '.agentignore'))}&sessionId=${SESSION_ID}`,
        headers: { authorization: bearer(app) },
      });
      expect(response.statusCode).toBe(403);
      expectPolicyDenial(response.json());
    } finally {
      await app.close();
    }
  });

  it('POST /workspace/rename 拒绝把普通文件改名为策略文件', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/rename',
        headers: { authorization: bearer(app) },
        payload: {
          oldPath: join(projectRoot, 'normal.txt'),
          newPath: join(projectRoot, '.agentignore'),
          sessionId: SESSION_ID,
        },
      });
      expect(response.statusCode).toBe(403);
      expectPolicyDenial(response.json());
    } finally {
      await app.close();
    }
  });

  it('POST /workspace/review/revert 拒绝回退策略文件', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/review/revert',
        headers: { authorization: bearer(app) },
        payload: { path: projectRoot, filePath: '.agentignore' },
      });
      expect(response.statusCode).toBe(403);
      expectPolicyDenial(response.json());
    } finally {
      await app.close();
    }
  });

  it('POST /workspace/entries/delete 对策略文件逐条报错，其余条目照常处理', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/entries/delete',
        headers: { authorization: bearer(app) },
        payload: {
          paths: [join(projectRoot, '.agentignore'), join(projectRoot, 'normal.txt')],
          sessionId: SESSION_ID,
        },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        ok: boolean;
        deleted: number;
        failed: number;
        results: Array<{ path: string; ok: boolean; error?: string }>;
      };
      expect(body.failed).toBe(1);
      expect(body.deleted).toBe(1);
      const blocked = body.results.find((entry) => !entry.ok);
      expect(blocked?.error).toContain('policy file');
      const deleted = body.results.find((entry) => entry.ok);
      expect(deleted?.path).toBe(join(projectRoot, 'normal.txt'));
    } finally {
      await app.close();
    }
  });

  it('普通文件仍可写（写保护不误伤）', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'PUT',
        url: '/workspace/file',
        headers: { authorization: bearer(app) },
        payload: {
          path: join(projectRoot, 'normal.txt'),
          content: 'updated\n',
          sessionId: SESSION_ID,
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ path: join(projectRoot, 'normal.txt') });
    } finally {
      await app.close();
    }
  });

  it('读策略文件仍可成功（写保护不阻断读）', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/workspace/file?path=${encodeURIComponent(join(projectRoot, '.agentignore'))}&sessionId=${SESSION_ID}`,
        headers: { authorization: bearer(app) },
      });
      expect(response.statusCode).toBe(200);
      expect((response.json() as { content: string }).content).toContain('/deploy/');
    } finally {
      await app.close();
    }
  });
});
