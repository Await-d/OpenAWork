import Fastify, { type FastifyInstance } from 'fastify';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import { registerErrorHandler } from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as SessionsRoutesModule from '../../routes/sessions.js';
import type * as SessionFileDiffStoreModule from '../../session/session-file-diff-store.js';
import type * as SessionReviewEventsBusModule from '../../session/session-review-events-bus.js';
import type * as TeamAuditStoreModule from '../../team/team-audit-store.js';

const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-shared-file-write-'));
const dataDir = mkdtempSync(join(tmpdir(), 'openawork-shared-file-write-data-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'shared-file-write-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const OWNER_ID = 'u-shared-write-owner';
const VIEWER_ID = 'u-shared-write-viewer';
const OUTSIDER_ID = 'u-shared-write-outsider';
const MEMBER_ID = 'tm-shared-write-viewer';
const SESSION_ID = 'sess-shared-write';

let authPlugin: typeof AuthModule.default;
let dbModule: typeof DbModule;
let fileDiffStore: typeof SessionFileDiffStoreModule;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let sessionsRoutes: typeof SessionsRoutesModule.sessionsRoutes;
let reviewEventsBus: typeof SessionReviewEventsBusModule;
let teamAuditStore: typeof TeamAuditStoreModule;

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  registerErrorHandler(app);
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(sessionsRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance, userId = VIEWER_ID): string {
  const token = app.jwt.sign({ sub: userId, email: `${userId}@example.com` });
  return `Bearer ${token}`;
}

function seedUser(id: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    `${id}@example.com`,
  ]);
}

function seedSharedSession(
  input: {
    metadata?: Record<string, unknown>;
    permission?: 'view' | 'comment' | 'operate';
    stateStatus?: string;
  } = {},
): void {
  const permission = input.permission ?? 'operate';
  const stateStatus = input.stateStatus ?? 'idle';
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'shared title', ?, ?)`,
    [SESSION_ID, OWNER_ID, JSON.stringify(input.metadata ?? {}), stateStatus],
  );
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO team_members
      (id, user_id, name, email, role, avatar_url, status)
     VALUES (?, ?, 'viewer', ?, 'member', NULL, 'idle')`,
    [MEMBER_ID, OWNER_ID, `${VIEWER_ID}@example.com`],
  );
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO session_shares
      (id, user_id, session_id, member_id, permission)
     VALUES ('share-write-1', ?, ?, ?, ?)`,
    [OWNER_ID, SESSION_ID, MEMBER_ID, permission],
  );
}

async function seedDiffFixture(input: {
  clientRequestId: string;
  filePath: string;
  before: string;
  after: string;
}): Promise<void> {
  await fileDiffStore.persistSessionFileDiffs({
    sessionId: SESSION_ID,
    userId: OWNER_ID,
    clientRequestId: input.clientRequestId,
    requestId: `${input.clientRequestId}:tool:write`,
    toolName: 'write',
    diffs: [
      {
        file: input.filePath,
        before: input.before,
        after: input.after,
        additions: 1,
        deletions: 1,
        status: 'modified',
        sourceKind: 'structured_tool_diff',
        guaranteeLevel: 'strong',
      },
    ],
  });
}

function postReview(app: FastifyInstance, userId: string, payload: Record<string, unknown>) {
  return app.inject({
    method: 'POST',
    url: `/sessions/shared-with-me/${SESSION_ID}/file-changes/review`,
    headers: { authorization: bearer(app, userId), 'content-type': 'application/json' },
    payload,
  });
}

function postRevertContent(app: FastifyInstance, userId: string, payload: Record<string, unknown>) {
  return app.inject({
    method: 'POST',
    url: `/sessions/shared-with-me/${SESSION_ID}/file-changes/revert-content`,
    headers: { authorization: bearer(app, userId), 'content-type': 'application/json' },
    payload,
  });
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  sessionsRoutes = (await import('../../routes/sessions.js')).sessionsRoutes;
  fileDiffStore = await import('../../session/session-file-diff-store.js');
  reviewEventsBus = await import('../../session/session-review-events-bus.js');
  teamAuditStore = await import('../../team/team-audit-store.js');
});

beforeEach(() => {
  reviewEventsBus.__clearSessionReviewEventsBusForTesting();
  dbModule.sqliteRun('DELETE FROM team_audit_logs', []);
  dbModule.sqliteRun('DELETE FROM session_file_review_decisions', []);
  dbModule.sqliteRun('DELETE FROM session_file_diffs', []);
  dbModule.sqliteRun('DELETE FROM session_file_backups', []);
  dbModule.sqliteRun('DELETE FROM session_snapshots', []);
  dbModule.sqliteRun('DELETE FROM session_shares', []);
  dbModule.sqliteRun('DELETE FROM team_members', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  seedUser(OWNER_ID);
  seedUser(VIEWER_ID);
  seedUser(OUTSIDER_ID);
  seedSharedSession();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('POST /sessions/shared-with-me/:sessionId/file-changes/review', () => {
  it('非共享接收者返回 404 且不泄漏会话存在性', async () => {
    const app = await buildApp();
    try {
      const res = await postReview(app, OUTSIDER_ID, {
        decision: 'accepted',
        filePath: 'src/a.ts',
        requestId: 'req-1',
      });

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ error: '目标共享会话不存在。' });
    } finally {
      await app.close();
    }
  });

  it('view 权限的接收者提交审查决定返回 403', async () => {
    dbModule.sqliteRun(
      "UPDATE session_shares SET permission = 'view' WHERE id = 'share-write-1'",
      [],
    );
    const app = await buildApp();
    try {
      const res = await postReview(app, VIEWER_ID, {
        decision: 'accepted',
        filePath: 'src/a.ts',
        requestId: 'req-1',
      });

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: '当前共享权限不足，无法执行该操作。' });
    } finally {
      await app.close();
    }
  });

  it('operate 接收者接受变更：决定落在 owner 名下，并写一条审计与一条广播', async () => {
    await seedDiffFixture({
      clientRequestId: 'req-accept',
      filePath: 'src/a.ts',
      before: 'a\nb\n',
      after: 'a\nB\n',
    });
    const published: Array<{ reason: string; sessionId: string; userId: string }> = [];
    const unsubscribe = reviewEventsBus.subscribeToSessionReviewEvents((event) => {
      published.push({ reason: event.reason, sessionId: event.sessionId, userId: event.userId });
    });

    const app = await buildApp();
    try {
      const res = await postReview(app, VIEWER_ID, {
        decision: 'accepted',
        filePath: 'src/a.ts',
        requestId: 'req-accept:tool:write',
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        decision: {
          decision: 'accepted',
          filePath: 'src/a.ts',
          requestId: 'req-accept:tool:write',
        },
        revertClientRequestId: null,
      });

      // 决策行必须落在会话 owner 名下（不是提交者），否则 owner 面板看不到。
      const decisionRow = dbModule.sqliteGet<{ user_id: string }>(
        'SELECT user_id FROM session_file_review_decisions WHERE session_id = ? AND file_path = ?',
        [SESSION_ID, 'src/a.ts'],
      );
      expect(decisionRow?.user_id).toBe(OWNER_ID);

      const audits = teamAuditStore.listTeamAuditLogs({ limit: 20, userId: OWNER_ID });
      expect(audits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: 'shared_file_review_decided',
            actorEmail: `${VIEWER_ID}@example.com`,
            actorUserId: VIEWER_ID,
            entityType: 'file_change',
            sessionId: SESSION_ID,
          }),
        ]),
      );

      // 广播扇出到 owner 与共享接收者，且不带内容。
      expect(published).toEqual(
        expect.arrayContaining([
          { reason: 'review_decided', sessionId: SESSION_ID, userId: OWNER_ID },
          { reason: 'review_decided', sessionId: SESSION_ID, userId: VIEWER_ID },
        ]),
      );
    } finally {
      unsubscribe();
      await app.close();
    }
  });
});

describe('POST /sessions/shared-with-me/:sessionId/file-changes/revert-content', () => {
  it('view 权限的接收者回滚块返回 403 且不改文件', async () => {
    const projectRoot = join(workspaceRoot, 'shared-revert-view');
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(join(projectRoot, 'a.txt'), 'a\nB\nc\n', 'utf8');
    dbModule.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
      JSON.stringify({ workingDirectory: projectRoot }),
      SESSION_ID,
    ]);
    await seedDiffFixture({
      clientRequestId: 'req-view',
      filePath: 'a.txt',
      before: 'a\nb\nc\n',
      after: 'a\nB\nc\n',
    });
    dbModule.sqliteRun(
      "UPDATE session_shares SET permission = 'view' WHERE id = 'share-write-1'",
      [],
    );

    const app = await buildApp();
    try {
      const res = await postRevertContent(app, VIEWER_ID, {
        blockIds: ['block:0'],
        filePath: 'a.txt',
        nextContent: 'a\nb\nc\n',
        requestId: 'req-view:tool:write',
      });

      expect(res.statusCode).toBe(403);
      expect(readFileSync(join(projectRoot, 'a.txt'), 'utf8')).toBe('a\nB\nc\n');
    } finally {
      await app.close();
    }
  });

  it('operate 接收者回滚块：写盘落到 owner 工作区并写审计', async () => {
    const projectRoot = join(workspaceRoot, 'shared-revert-operate');
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(join(projectRoot, 'a.txt'), 'a\nB\nc\n', 'utf8');
    dbModule.sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
      JSON.stringify({ workingDirectory: projectRoot }),
      SESSION_ID,
    ]);
    await seedDiffFixture({
      clientRequestId: 'req-operate',
      filePath: 'a.txt',
      before: 'a\nb\nc\n',
      after: 'a\nB\nc\n',
    });

    const app = await buildApp();
    try {
      const res = await postRevertContent(app, VIEWER_ID, {
        blockIds: ['block:0'],
        filePath: 'a.txt',
        nextContent: 'a\nb\nc\n',
        requestId: 'req-operate:tool:write',
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        filePath: 'a.txt',
        revertClientRequestId: expect.stringMatching(/^file-block-revert-/),
      });
      expect(readFileSync(join(projectRoot, 'a.txt'), 'utf8')).toBe('a\nb\nc\n');

      const audits = teamAuditStore.listTeamAuditLogs({ limit: 20, userId: OWNER_ID });
      expect(audits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: 'shared_file_content_reverted',
            actorEmail: `${VIEWER_ID}@example.com`,
            entityType: 'file_change',
            sessionId: SESSION_ID,
          }),
        ]),
      );
    } finally {
      await app.close();
    }
  });
});
