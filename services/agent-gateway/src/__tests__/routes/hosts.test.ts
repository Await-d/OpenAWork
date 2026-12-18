import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as ErrorHandlerModule from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as HostsRouteModule from '../../routes/hosts.js';
import type * as SshServiceModule from '../../ssh/ssh-service.js';
import type * as SshStoreModule from '../../ssh/ssh-store.js';
import type * as SshTargetModule from '../../ssh/ssh-session-target.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-hosts-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-hosts-ws-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'hosts-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const USER_ID = 'u-hosts';
const OTHER_USER_ID = 'u-hosts-other';
const SESSION_ID = 'sess-hosts';
const OTHER_SESSION_ID = 'sess-hosts-other';

let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let dbModule: typeof DbModule;
let registerErrorHandler: typeof ErrorHandlerModule.registerErrorHandler;
let registerHostsRoutes: typeof HostsRouteModule.registerHostsRoutes;
let sshServiceModule: typeof SshServiceModule;
let sshStore: typeof SshStoreModule;
let sshTargetModule: typeof SshTargetModule;
let app: FastifyInstance;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  registerErrorHandler = (await import('../../infra/error-handler.js')).registerErrorHandler;
  registerHostsRoutes = (await import('../../routes/hosts.js')).registerHostsRoutes;
  sshServiceModule = await import('../../ssh/ssh-service.js');
  sshStore = await import('../../ssh/ssh-store.js');
  sshTargetModule = await import('../../ssh/ssh-session-target.js');
  app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  registerErrorHandler(app);
  await app.register(registerHostsRoutes);
  await app.ready();
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM permission_requests');
  dbModule.sqliteRun('DELETE FROM question_requests');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'hosts@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'hosts-other@example.com',
  ]);
  sshStore.__resetSshStoreForTests();
});

afterAll(async () => {
  await app.close();
  sshServiceModule.__resetSshServiceForTests(null);
  await dbModule.closeDb();
});

function authHeaders(userId = USER_ID): { authorization: string } {
  return {
    authorization: `Bearer ${app.jwt.sign({ sub: userId, email: `${userId}@example.com` })}`,
  };
}

function createSshConnection(): string {
  return sshServiceModule.getSshService().createConnection(USER_ID, {
    name: 'dev-box',
    host: '10.0.0.8',
    port: 22,
    username: 'dev',
    authType: 'password',
  }).id;
}

function seedSession(sessionId: string, metadata: Record<string, unknown>, status = 'idle'): void {
  dbModule.sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, 's', ?, ?)",
    [sessionId, USER_ID, JSON.stringify(metadata), status],
  );
}

describe('GET /hosts', () => {
  it('聚合本机、SSH 连接与 remote gateway 配置，能力列表区分差异', async () => {
    const connectionId = createSshConnection();
    seedSession(SESSION_ID, {
      workingDirectory: join(workspaceRoot, 'local-app'),
    });
    seedSession(OTHER_SESSION_ID, {
      sshConnectionId: connectionId,
      workingDirectory: '/srv/app',
    });

    const response = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: `/hosts?remoteGatewayUrl=${encodeURIComponent('http://gw.example.test:3000/')}`,
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      ok: boolean;
      hosts: Array<{
        id: string;
        kind: string;
        label: string;
        status: string;
        workspaceRoots: string[];
        capabilities: string[];
        sshConnectionId?: string;
        gatewayUrl?: string;
      }>;
    }>();
    expect(body.ok).toBe(true);
    const local = body.hosts.find((host) => host.kind === 'local');
    expect(local).toMatchObject({ id: 'local', status: 'online' });
    expect(local?.workspaceRoots).toContain(join(workspaceRoot, 'local-app'));
    expect(local?.capabilities).toContain('run_code');

    const ssh = body.hosts.find((host) => host.kind === 'ssh');
    expect(ssh).toMatchObject({
      id: `ssh:${connectionId}`,
      label: 'dev-box',
      status: 'offline',
      sshConnectionId: connectionId,
    });
    expect(ssh?.workspaceRoots).toEqual(['/srv/app']);
    expect(ssh?.capabilities).toContain('files.read');
    expect(ssh?.capabilities).not.toContain('run_code');
    expect(ssh?.capabilities).not.toContain('files.patch');

    const remote = body.hosts.find((host) => host.kind === 'remote-gateway');
    expect(remote).toMatchObject({
      status: 'configured',
      gatewayUrl: 'http://gw.example.test:3000',
    });
  });

  it('未认证返回 401', async () => {
    const response = await app.inject({ method: 'GET', url: '/hosts' });
    expect(response.statusCode).toBe(401);
  });
});

describe('POST /sessions/:sessionId/host', () => {
  it('空闲会话可本地 ↔ SSH 切换，写入绑定与审计历史', async () => {
    const connectionId = createSshConnection();
    const localRoot = join(workspaceRoot, 'project-a');
    seedSession(SESSION_ID, { workingDirectory: localRoot });

    const toSsh = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/host`,
      payload: { hostId: `ssh:${connectionId}`, workingDirectory: '/srv/app' },
    });
    expect(toSsh.statusCode).toBe(200);
    expect(toSsh.json()).toMatchObject({
      ok: true,
      changed: true,
      hostId: `ssh:${connectionId}`,
      workingDirectory: '/srv/app',
      sshConnectionId: connectionId,
    });
    expect(sshTargetModule.resolveSshSessionTarget(SESSION_ID, USER_ID)).toEqual({
      connectionId,
      workingDirectory: '/srv/app',
    });
    const rowAfterSsh = dbModule.sqliteGet<{ metadata_json: string }>(
      'SELECT metadata_json FROM sessions WHERE id = ?',
      [SESSION_ID],
    );
    const metadataAfterSsh = JSON.parse(rowAfterSsh?.metadata_json ?? '{}') as {
      hostBindingHistory?: Array<Record<string, unknown>>;
      workspaceWarpHistory?: Array<Record<string, unknown>>;
    };
    expect(metadataAfterSsh.hostBindingHistory).toMatchObject([
      {
        fromHostId: 'local',
        toHostId: `ssh:${connectionId}`,
        fromWorkingDirectory: localRoot,
        toWorkingDirectory: '/srv/app',
      },
    ]);
    expect(metadataAfterSsh.workspaceWarpHistory?.length).toBe(1);

    const toLocal = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/host`,
      payload: { hostId: 'local', workingDirectory: localRoot },
    });
    expect(toLocal.statusCode).toBe(200);
    expect(toLocal.json()).toMatchObject({
      ok: true,
      changed: true,
      hostId: 'local',
      workingDirectory: localRoot,
      sshConnectionId: null,
    });
    expect(sshTargetModule.resolveSshSessionTarget(SESSION_ID, USER_ID)).toBeNull();
    const rowAfterLocal = dbModule.sqliteGet<{ metadata_json: string }>(
      'SELECT metadata_json FROM sessions WHERE id = ?',
      [SESSION_ID],
    );
    const metadataAfterLocal = JSON.parse(rowAfterLocal?.metadata_json ?? '{}') as {
      sshConnectionId?: unknown;
      hostBindingHistory?: Array<Record<string, unknown>>;
    };
    expect(metadataAfterLocal.sshConnectionId).toBeUndefined();
    expect(metadataAfterLocal.hostBindingHistory?.length).toBe(2);
  });

  it('运行中 / 等待审批的会话拒绝切换并说明原因', async () => {
    const connectionId = createSshConnection();
    seedSession(SESSION_ID, {}, 'running');
    const running = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/host`,
      payload: { hostId: `ssh:${connectionId}`, workingDirectory: '/srv/app' },
    });
    expect(running.statusCode).toBe(409);
    expect(running.json<{ code: string }>().code).toBe('session_busy');

    dbModule.sqliteRun('DELETE FROM sessions WHERE id = ?', [SESSION_ID]);
    seedSession(SESSION_ID, {});
    dbModule.sqliteRun(
      `INSERT INTO permission_requests (id, session_id, tool_name, scope, reason, risk_level, status)
       VALUES ('perm-1', ?, 'bash', 'bash *', '需要批准', 'high', 'pending')`,
      [SESSION_ID],
    );
    const pending = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/host`,
      payload: { hostId: 'local', workingDirectory: workspaceRoot },
    });
    expect(pending.statusCode).toBe(409);
    expect(pending.json<{ code: string }>().code).toBe('session_busy');
  });

  it('拒绝 remote-gateway 会话绑定、未知 host、非法远端目录与非归属会话', async () => {
    const connectionId = createSshConnection();
    seedSession(SESSION_ID, {});

    const remote = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/host`,
      payload: { hostId: 'remote-gateway:http://gw.example.test:3000' },
    });
    expect(remote.statusCode).toBe(409);
    expect(remote.json<{ code: string }>().code).toBe('remote_gateway_not_bindable');

    const unknown = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/host`,
      payload: { hostId: 'ssh:missing-connection', workingDirectory: '/srv/app' },
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json<{ code: string }>().code).toBe('host_not_found');

    const missingDir = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/host`,
      payload: { hostId: `ssh:${connectionId}` },
    });
    expect(missingDir.statusCode).toBe(400);
    expect(missingDir.json<{ code: string }>().code).toBe('working_directory_required');

    const badDir = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/host`,
      payload: { hostId: `ssh:${connectionId}`, workingDirectory: 'relative/path' },
    });
    expect(badDir.statusCode).toBe(400);
    expect(badDir.json<{ code: string }>().code).toBe('working_directory_invalid');

    const notOwned = await app.inject({
      headers: authHeaders(OTHER_USER_ID),
      method: 'POST',
      url: `/sessions/${SESSION_ID}/host`,
      payload: { hostId: 'local', workingDirectory: workspaceRoot },
    });
    expect(notOwned.statusCode).toBe(404);
  });
});
