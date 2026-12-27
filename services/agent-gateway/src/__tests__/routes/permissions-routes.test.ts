import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import { registerErrorHandler } from '../../infra/error-handler.js';
import type * as PermissionsRoutesModule from '../../routes/permissions.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as TeamResumeContextModule from '../../team/team-resume-context.js';
import type * as WorkspaceSafetyModule from '../../workspace/workspace-safety.js';

const mocks = vi.hoisted(() => ({
  persistWorkspacePermanentPermission: vi.fn(),
  publishSessionRunEvent: vi.fn(),
  resumeApprovedPermissionRequest: vi.fn(),
  resumeRejectedPermissionRequest: vi.fn(),
  setPersistedSessionStateStatus: vi.fn(),
}));

vi.mock('../../workspace/workspace-safety.js', async () => {
  const actual = await vi.importActual<typeof WorkspaceSafetyModule>(
    '../../workspace/workspace-safety.js',
  );
  return {
    ...actual,
    persistWorkspacePermanentPermission: mocks.persistWorkspacePermanentPermission,
  };
});

vi.mock('../../session/session-run-events.js', () => ({
  publishSessionRunEvent: mocks.publishSessionRunEvent,
}));

vi.mock('../../routes/stream-runtime.js', () => ({
  resumeApprovedPermissionRequest: mocks.resumeApprovedPermissionRequest,
  resumeRejectedPermissionRequest: mocks.resumeRejectedPermissionRequest,
}));

vi.mock('../../routes/stream.js', () => ({
  setPersistedSessionStateStatus: mocks.setPersistedSessionStateStatus,
  streamRequestSchema: {
    parse: (value: unknown) => value,
  },
}));

process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'permissions-routes-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let authPlugin: typeof AuthModule.default;
let dbModule: typeof DbModule;
let permissionsModule: typeof PermissionsRoutesModule;
let permissionsRoutes: typeof PermissionsRoutesModule.permissionsRoutes;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let teamResumeContext: typeof TeamResumeContextModule;

const SESSION_ID = 'sess-permissions-routes';
const USER_ID = 'u-permissions-routes';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  registerErrorHandler(app);
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(permissionsRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance): string {
  return `Bearer ${app.jwt.sign({ sub: USER_ID, email: 'permissions@example.com' })}`;
}

function seedUser(id: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    `${id}@example.com`,
  ]);
}

function seedSession(sessionId: string): void {
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'permission session', '{}', 'idle')`,
    [sessionId, USER_ID],
  );
}

function seedPendingPermissionRequest(
  requestId: string,
  requestPayload?: Record<string, unknown>,
): void {
  dbModule.sqliteRun(
    `INSERT INTO permission_requests
      (id, session_id, tool_name, scope, reason, risk_level, preview_action, request_payload_json, expires_at, always_json, status)
     VALUES (?, ?, 'bash', 'ls -la', 'inspect workspace', 'medium', 'ls -la', ?, NULL, '["ls *"]', 'pending')`,
    [requestId, SESSION_ID, JSON.stringify(requestPayload ?? {})],
  );
}

function seedPermissionRequestRow(input: {
  id: string;
  scope: string;
  toolName?: string;
  always?: string[];
  requestPayload?: Record<string, unknown>;
}): void {
  dbModule.sqliteRun(
    `INSERT INTO permission_requests
      (id, session_id, tool_name, scope, reason, risk_level, preview_action, request_payload_json, expires_at, always_json, status)
     VALUES (?, ?, ?, ?, 'reason', 'medium', NULL, ?, NULL, ?, 'pending')`,
    [
      input.id,
      SESSION_ID,
      input.toolName ?? 'bash',
      input.scope,
      JSON.stringify(input.requestPayload ?? {}),
      input.always ? JSON.stringify(input.always) : null,
    ],
  );
}

function seedExpiredPermissionRequest(id: string): void {
  dbModule.sqliteRun(
    `INSERT INTO permission_requests
      (id, session_id, tool_name, scope, reason, risk_level, preview_action, request_payload_json, expires_at, always_json, status)
     VALUES (?, ?, 'bash', 'ls -la', 'reason', 'medium', NULL, '{}', ?, NULL, 'pending')`,
    [id, SESSION_ID, Date.now() - 1_000],
  );
}

function readPermissionRow(id: string): { status: string; decision: string | null } | undefined {
  return dbModule.sqliteGet<{ status: string; decision: string | null }>(
    `SELECT status, decision FROM permission_requests WHERE id = ?`,
    [id],
  );
}

function repliedRequestIds(): string[] {
  const calls = mocks.publishSessionRunEvent.mock.calls as unknown[][];
  return calls
    .map((call) => call[1] as { type?: string; requestId?: string } | undefined)
    .filter((event) => event?.type === 'permission_replied')
    .map((event) => event?.requestId ?? '');
}

function buildPermissionResumePayload(clientRequestId: string): Record<string, unknown> {
  return {
    clientRequestId,
    nextRound: 1,
    rawInput: { command: 'ls -la' },
    requestData: {
      clientRequestId,
      message: '恢复团队会话',
    },
    toolCallId: 'tool-call-1',
  };
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  permissionsModule = await import('../../routes/permissions.js');
  permissionsRoutes = permissionsModule.permissionsRoutes;
  teamResumeContext = await import('../../team/team-resume-context.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM permission_grants', []);
  dbModule.sqliteRun('DELETE FROM permission_decision_logs', []);
  dbModule.sqliteRun('DELETE FROM permission_requests', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  seedUser(USER_ID);
  seedSession(SESSION_ID);
  mocks.persistWorkspacePermanentPermission.mockReset();
  mocks.publishSessionRunEvent.mockReset();
  mocks.resumeApprovedPermissionRequest.mockReset();
  mocks.resumeApprovedPermissionRequest.mockResolvedValue(undefined);
  mocks.resumeRejectedPermissionRequest.mockReset();
  mocks.resumeRejectedPermissionRequest.mockResolvedValue(undefined);
  mocks.setPersistedSessionStateStatus.mockReset();
  delete process.env['OPENAWORK_CONTINUE_ON_DENY'];
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('过期收敛（软约束）', () => {
  it('到期行只作废一次，第二次既不计数也不重复发布事件', () => {
    seedExpiredPermissionRequest('perm-expired-1');
    seedExpiredPermissionRequest('perm-expired-2');

    expect(permissionsModule.expirePendingPermissionRequests({ sessionId: SESSION_ID })).toBe(2);
    expect(repliedRequestIds().sort()).toEqual(['perm-expired-1', 'perm-expired-2']);

    mocks.publishSessionRunEvent.mockReset();
    expect(permissionsModule.expirePendingPermissionRequests({ sessionId: SESSION_ID })).toBe(0);
    expect(mocks.publishSessionRunEvent).not.toHaveBeenCalled();
    expect(readPermissionRow('perm-expired-1')?.status).toBe('rejected');
  });

  it('没有时限的请求不会被过期收敛动到', () => {
    seedPendingPermissionRequest('perm-no-deadline');

    expect(permissionsModule.expirePendingPermissionRequests({ sessionId: SESSION_ID })).toBe(0);
    expect(readPermissionRow('perm-no-deadline')?.status).toBe('pending');
  });
});

describe('待审批列表包含 deciding', () => {
  it('GET /permissions/pending 返回 deciding 请求（前端展示「正在裁决」而非清掉弹窗）', async () => {
    seedPendingPermissionRequest('perm-deciding');
    dbModule.sqliteRun(
      "UPDATE permission_requests SET status = 'deciding' WHERE id = 'perm-deciding'",
      [],
    );

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/sessions/${SESSION_ID}/permissions/pending`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const requests = response.json().requests as Array<{ requestId: string; status: string }>;
      expect(requests).toEqual([
        expect.objectContaining({ requestId: 'perm-deciding', status: 'deciding' }),
      ]);
    } finally {
      await app.close();
    }
  });
});

describe('permissions routes error contracts', () => {
  it('审计写入失败时不保留已批准状态，允许用户安全重试', async () => {
    seedPendingPermissionRequest('perm-audit-failure');
    dbModule.sqliteRun(
      `CREATE TRIGGER fail_permission_audit BEFORE INSERT ON permission_decision_logs
       BEGIN SELECT RAISE(ABORT, 'audit write failed'); END`,
      [],
    );
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/permissions/reply`,
        headers: { authorization: bearer(app) },
        payload: { requestId: 'perm-audit-failure', decision: 'once' },
      });
      expect(response.statusCode).toBe(500);
      expect(readPermissionRow('perm-audit-failure')).toEqual({
        status: 'pending',
        decision: null,
      });
      expect(mocks.resumeApprovedPermissionRequest).not.toHaveBeenCalled();
    } finally {
      dbModule.sqliteRun('DROP TRIGGER fail_permission_audit', []);
      await app.close();
    }
  });

  it('第二条永久授权写入失败时回滚状态、审计与先前授权', async () => {
    seedPermissionRequestRow({
      id: 'perm-grant-failure',
      scope: 'ls -la',
      always: ['ls *', 'pwd *'],
    });
    dbModule.sqliteRun(
      `CREATE TRIGGER fail_permission_grant BEFORE INSERT ON permission_grants
       WHEN NEW.scope = 'pwd *'
       BEGIN SELECT RAISE(ABORT, 'grant write failed'); END`,
      [],
    );
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/permissions/reply`,
        headers: { authorization: bearer(app) },
        payload: { requestId: 'perm-grant-failure', decision: 'permanent' },
      });
      expect(response.statusCode).toBe(500);
      expect(readPermissionRow('perm-grant-failure')).toEqual({
        status: 'pending',
        decision: null,
      });
      expect(dbModule.sqliteAll('SELECT id FROM permission_grants')).toEqual([]);
      expect(dbModule.sqliteAll('SELECT id FROM permission_decision_logs')).toEqual([]);
      expect(mocks.persistWorkspacePermanentPermission).not.toHaveBeenCalled();
    } finally {
      dbModule.sqliteRun('DROP TRIGGER fail_permission_grant', []);
      await app.close();
    }
  });

  it('workspace 镜像失败仍完成已提交永久授权的通知和恢复', async () => {
    seedPendingPermissionRequest('perm-1', buildPermissionResumePayload('mirror-failure'));
    mocks.persistWorkspacePermanentPermission.mockImplementation(() => {
      throw new Error('disk full');
    });

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/permissions/reply`,
        headers: {
          authorization: bearer(app),
          'content-type': 'application/json',
        },
        payload: {
          requestId: 'perm-1',
          decision: 'permanent',
        },
      });

      expect(response.statusCode).toBe(200);
      expect(readPermissionRow('perm-1')).toEqual({ status: 'approved', decision: 'permanent' });
      expect(repliedRequestIds()).toContain('perm-1');
      expect(mocks.resumeApprovedPermissionRequest).toHaveBeenCalledTimes(1);
      expect(dbModule.sqliteAll('SELECT id FROM permission_grants')).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('continue-on-deny 级联拒绝同 clientRequestId 的 pending 权限时保留内部恢复登记', async () => {
    process.env['OPENAWORK_CONTINUE_ON_DENY'] = 'true';
    const clientRequestId = teamResumeContext.buildTeamResumeClientRequestId(SESSION_ID);
    const resumePayload = buildPermissionResumePayload(clientRequestId);
    seedPendingPermissionRequest('perm-primary', resumePayload);
    seedPendingPermissionRequest('perm-secondary', resumePayload);
    teamResumeContext.rememberInternalTeamResumeRequest({
      clientRequestId,
      rootSessionId: SESSION_ID,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/permissions/reply`,
        headers: {
          authorization: bearer(app),
          'content-type': 'application/json',
        },
        payload: {
          requestId: 'perm-primary',
          decision: 'reject',
          feedback: '请换一种方式',
        },
      });

      expect(response.statusCode).toBe(200);
      expect(
        teamResumeContext.getInternalTeamResumeRootSessionId({
          clientRequestId,
          sessionId: SESSION_ID,
          userId: USER_ID,
        }),
      ).toBe(SESSION_ID);
      expect(mocks.resumeRejectedPermissionRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          feedback: '请换一种方式',
          sessionId: SESSION_ID,
          userId: USER_ID,
          payload: expect.objectContaining({
            clientRequestId,
            toolCallId: 'tool-call-1',
            toolName: 'bash',
          }),
        }),
      );
      expect(mocks.setPersistedSessionStateStatus).toHaveBeenCalledWith({
        sessionId: SESSION_ID,
        status: 'running',
        userId: USER_ID,
      });
    } finally {
      teamResumeContext.clearInternalTeamResumeRequest(clientRequestId);
      delete process.env['OPENAWORK_CONTINUE_ON_DENY'];
      await app.close();
    }
  });
});

describe('permission reply · always 回溯放行', () => {
  it('permanent：放行同会话同类别中已被 always 模式覆盖的 pending，未覆盖的保持 pending', async () => {
    seedPermissionRequestRow({ id: 'p-primary', scope: 'ls -la', always: ['ls *'] });
    seedPermissionRequestRow({ id: 'p-covered', scope: 'ls /tmp' });
    seedPermissionRequestRow({ id: 'p-unrelated', scope: 'git status' });

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/permissions/reply`,
        headers: { authorization: bearer(app), 'content-type': 'application/json' },
        payload: { requestId: 'p-primary', decision: 'permanent' },
      });

      expect(response.statusCode).toBe(200);
      expect(readPermissionRow('p-primary')).toMatchObject({
        status: 'approved',
        decision: 'permanent',
      });
      expect(readPermissionRow('p-covered')).toMatchObject({
        status: 'approved',
        decision: 'permanent',
      });
      expect(readPermissionRow('p-unrelated')).toMatchObject({ status: 'pending', decision: null });
      expect(repliedRequestIds()).toContain('p-covered');
    } finally {
      await app.close();
    }
  });

  it('session：回溯放行同会话被覆盖的 pending（decision=session）', async () => {
    seedPermissionRequestRow({ id: 's-primary', scope: 'ls -la', always: ['ls *'] });
    seedPermissionRequestRow({ id: 's-covered', scope: 'ls -a' });

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/permissions/reply`,
        headers: { authorization: bearer(app), 'content-type': 'application/json' },
        payload: { requestId: 's-primary', decision: 'session' },
      });

      expect(response.statusCode).toBe(200);
      expect(readPermissionRow('s-covered')).toMatchObject({
        status: 'approved',
        decision: 'session',
      });
    } finally {
      await app.close();
    }
  });

  it('reject：不触发放行级联，被覆盖的 pending 一并拒绝', async () => {
    seedPermissionRequestRow({ id: 'r-primary', scope: 'ls -la', always: ['ls *'] });
    seedPermissionRequestRow({ id: 'r-covered', scope: 'ls /tmp' });

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/permissions/reply`,
        headers: { authorization: bearer(app), 'content-type': 'application/json' },
        payload: { requestId: 'r-primary', decision: 'reject' },
      });

      expect(response.statusCode).toBe(200);
      expect(readPermissionRow('r-covered')).toMatchObject({
        status: 'rejected',
        decision: 'reject',
      });
    } finally {
      await app.close();
    }
  });

  it('alwaysOverride 收窄授权范围：未被收窄模式覆盖的 pending 不级联放行', async () => {
    seedPermissionRequestRow({ id: 'o-primary', scope: 'ls -la', always: ['ls *'] });
    seedPermissionRequestRow({ id: 'o-covered', scope: 'ls /tmp' });

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/permissions/reply`,
        headers: { authorization: bearer(app), 'content-type': 'application/json' },
        payload: { requestId: 'o-primary', decision: 'permanent', alwaysOverride: ['ls -la'] },
      });

      expect(response.statusCode).toBe(200);
      expect(readPermissionRow('o-primary')).toMatchObject({
        status: 'approved',
        decision: 'permanent',
      });
      expect(readPermissionRow('o-covered')).toMatchObject({ status: 'pending', decision: null });
    } finally {
      await app.close();
    }
  });
});

describe('权限回复保留持久化类别', () => {
  it.each([
    ['channel', 'session'],
    ['channel', 'permanent'],
    ['lsp', 'session'],
    ['lsp', 'permanent'],
    ['task', 'session'],
  ] as const)('%s / %s 不扩大到其它类别', async (category, decision) => {
    seedPermissionRequestRow({
      id: 'category-primary',
      toolName: category,
      scope: 'first',
      always: ['*'],
    });
    seedPermissionRequestRow({ id: 'category-covered', toolName: category, scope: 'second' });
    seedPermissionRequestRow({ id: 'custom-unrelated', toolName: 'custom', scope: 'media' });
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/sessions/${SESSION_ID}/permissions/reply`,
        headers: { authorization: bearer(app) },
        payload: { requestId: 'category-primary', decision },
      });
      expect(response.statusCode).toBe(200);
      expect(readPermissionRow('category-covered')).toMatchObject({ status: 'approved', decision });
      expect(readPermissionRow('custom-unrelated')).toMatchObject({ status: 'pending' });
      if (decision === 'permanent') {
        expect(mocks.persistWorkspacePermanentPermission).toHaveBeenCalledWith({
          sessionId: SESSION_ID,
          toolName: category,
          scope: '*',
        });
      } else {
        expect(
          dbModule.sqliteAll<{ tool_name: string }>(
            "SELECT tool_name FROM permission_requests WHERE scope = '*' AND status = 'approved'",
            [],
          ),
        ).toEqual([{ tool_name: category }]);
      }
    } finally {
      await app.close();
    }
  });
});
