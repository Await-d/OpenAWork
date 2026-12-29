import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as AuthModule from '../../infra/auth.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as SessionsRoutesModule from '../../routes/sessions.js';
import type * as SessionReviewEventsBusModule from '../../session/session-review-events-bus.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';

let dbModule: typeof DbModule;
let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let sessionsRoutes: typeof SessionsRoutesModule.sessionsRoutes;
let reviewEventsBus: typeof SessionReviewEventsBusModule;

const OWNER_ID = 'u-tree-owner';
const VIEWER_ID = 'u-tree-viewer';
const OUTSIDER_ID = 'u-tree-outsider';
const ROOT_ID = 'sess-tree-root';
const CHILD_ID = 'sess-tree-child';
const UNRELATED_ID = 'sess-tree-unrelated';
const SHARE_MEMBER_ID = 'tm-tree-viewer';
const SHARE_ID = 'share-tree-1';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(sessionsRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance, userId = OWNER_ID): string {
  const token = app.jwt.sign({ sub: userId, email: `${userId}@example.com` });
  return `Bearer ${token}`;
}

function seedUser(id: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    `${id}@example.com`,
  ]);
}

function seedSession(input: {
  id: string;
  parentId?: string | null;
  userId?: string;
  metadataJson?: string;
}): void {
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO sessions
       (id, user_id, title, messages_json, metadata_json, state_status, team_parent_session_id)
     VALUES (?, ?, 'tree session', '[]', ?, 'idle', ?)`,
    [input.id, input.userId ?? OWNER_ID, input.metadataJson ?? '{}', input.parentId ?? null],
  );
}

function seedDiff(input: {
  sessionId: string;
  requestId: string;
  filePath: string;
  additions?: number;
  userId?: string;
}): void {
  dbModule.sqliteRun(
    `INSERT INTO session_file_diffs
       (session_id, user_id, client_request_id, request_id, tool_name, file_path, additions, deletions, status, source_kind, guarantee_level)
     VALUES (?, ?, ?, ?, 'edit', ?, ?, 1, 'modified', 'structured_tool_diff', 'medium')`,
    [
      input.sessionId,
      input.userId ?? OWNER_ID,
      input.requestId,
      input.requestId,
      input.filePath,
      input.additions ?? 1,
    ],
  );
}

function seedSharedAccess(): void {
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO team_members
      (id, user_id, name, email, role, avatar_url, status)
     VALUES (?, ?, 'viewer', ?, 'member', NULL, 'idle')`,
    [SHARE_MEMBER_ID, OWNER_ID, `${VIEWER_ID}@example.com`],
  );
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO session_shares
      (id, user_id, session_id, member_id, permission)
     VALUES (?, ?, ?, ?, 'operate')`,
    [SHARE_ID, OWNER_ID, ROOT_ID, SHARE_MEMBER_ID],
  );
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  const auth = await import('../../infra/auth.js');
  authPlugin = auth.default;
  const requestWorkflow = await import('../../runtime/request-workflow.js');
  requestWorkflowPlugin = requestWorkflow.default;
  const sessions = await import('../../routes/sessions.js');
  sessionsRoutes = sessions.sessionsRoutes;
  reviewEventsBus = await import('../../session/session-review-events-bus.js');
});

beforeEach(() => {
  reviewEventsBus.__clearSessionReviewEventsBusForTesting();
  dbModule.sqliteRun('DELETE FROM session_file_diffs', []);
  dbModule.sqliteRun('DELETE FROM session_file_review_decisions', []);
  dbModule.sqliteRun('DELETE FROM session_snapshots', []);
  dbModule.sqliteRun('DELETE FROM session_shares', []);
  dbModule.sqliteRun('DELETE FROM team_members', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  seedUser(OWNER_ID);
  seedUser(VIEWER_ID);
  seedUser(OUTSIDER_ID);
  seedSession({ id: ROOT_ID });
  seedSession({ id: CHILD_ID, parentId: ROOT_ID });
  seedSession({ id: UNRELATED_ID, userId: OUTSIDER_ID });
  seedDiff({ sessionId: ROOT_ID, requestId: 'req-root', filePath: 'root.ts', additions: 2 });
  seedDiff({ sessionId: CHILD_ID, requestId: 'req-child', filePath: 'child.ts', additions: 5 });
  seedDiff({
    sessionId: UNRELATED_ID,
    requestId: 'req-other',
    filePath: 'other.ts',
    userId: OUTSIDER_ID,
  });
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('GET /sessions/:sessionId/file-changes?includeDescendants=1', () => {
  it('合并根会话与后代会话的文件变更并标注 sessionId 归属', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/sessions/${ROOT_ID}/file-changes?includeText=true&includeDescendants=1`,
        headers: { authorization: bearer(app) },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        fileChanges: {
          fileDiffs: Array<{ file: string; sessionId?: string }>;
          summary: { totalFileDiffs: number };
        };
      };
      expect(body.fileChanges.summary.totalFileDiffs).toBe(2);
      expect(body.fileChanges.fileDiffs).toMatchObject(
        expect.arrayContaining([
          expect.objectContaining({ file: 'root.ts', sessionId: ROOT_ID }),
          expect.objectContaining({ file: 'child.ts', sessionId: CHILD_ID }),
        ]),
      );
      expect(body.fileChanges.fileDiffs.map((diff) => diff.file)).not.toContain('other.ts');
    } finally {
      await app.close();
    }
  });

  it('未传 includeDescendants 时保持只读当前会话（兼容旧行为）', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/sessions/${ROOT_ID}/file-changes?includeText=true`,
        headers: { authorization: bearer(app) },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        fileChanges: {
          fileDiffs: Array<{ file: string; sessionId?: string }>;
          summary: { totalFileDiffs: number };
        };
      };
      expect(body.fileChanges.summary.totalFileDiffs).toBe(1);
      expect(body.fileChanges.fileDiffs[0]?.file).toBe('root.ts');
      expect(body.fileChanges.fileDiffs[0]?.sessionId).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

describe('POST /sessions/:sessionId/file-changes/review 的 sourceSessionId 路由', () => {
  it('后代会话的变更按 sourceSessionId 落到实际会话，并可被合并视图读回审查状态', async () => {
    const app = await buildApp();
    try {
      const reviewRes = await app.inject({
        method: 'POST',
        url: `/sessions/${ROOT_ID}/file-changes/review`,
        headers: { authorization: bearer(app) },
        payload: {
          decision: 'accepted',
          filePath: 'child.ts',
          requestId: 'req-child',
          sourceSessionId: CHILD_ID,
        },
      });
      expect(reviewRes.statusCode).toBe(200);

      const decisionRow = dbModule.sqliteGet<{ session_id: string }>(
        'SELECT session_id FROM session_file_review_decisions WHERE request_id = ? AND file_path = ?',
        ['req-child', 'child.ts'],
      );
      expect(decisionRow?.session_id).toBe(CHILD_ID);

      const listRes = await app.inject({
        method: 'GET',
        url: `/sessions/${ROOT_ID}/file-changes?includeText=true&includeDescendants=1`,
        headers: { authorization: bearer(app) },
      });
      expect(listRes.statusCode).toBe(200);
      const body = listRes.json() as {
        fileChanges: {
          fileDiffs: Array<{ file: string; reviewStatus?: string }>;
        };
      };
      expect(body.fileChanges.fileDiffs.find((diff) => diff.file === 'child.ts')).toMatchObject({
        reviewStatus: 'accepted',
      });
    } finally {
      await app.close();
    }
  });

  it('sourceSessionId 不属于当前会话树时拒绝', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/sessions/${ROOT_ID}/file-changes/review`,
        headers: { authorization: bearer(app) },
        payload: {
          decision: 'accepted',
          filePath: 'other.ts',
          requestId: 'req-other',
          sourceSessionId: UNRELATED_ID,
        },
      });

      expect(res.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('不同会话复用同 requestId + 文件时审查状态不互相覆盖', async () => {
    seedDiff({ sessionId: ROOT_ID, requestId: 'req-shared', filePath: 'same.ts' });
    seedDiff({ sessionId: CHILD_ID, requestId: 'req-shared', filePath: 'same.ts' });
    const app = await buildApp();
    try {
      const reviewRes = await app.inject({
        method: 'POST',
        url: `/sessions/${ROOT_ID}/file-changes/review`,
        headers: { authorization: bearer(app) },
        payload: {
          decision: 'accepted',
          filePath: 'same.ts',
          requestId: 'req-shared',
          sourceSessionId: CHILD_ID,
        },
      });
      expect(reviewRes.statusCode).toBe(200);

      const listRes = await app.inject({
        method: 'GET',
        url: `/sessions/${ROOT_ID}/file-changes?includeDescendants=1`,
        headers: { authorization: bearer(app) },
      });
      expect(listRes.statusCode).toBe(200);
      const body = listRes.json() as {
        fileChanges: {
          fileDiffs: Array<{ file: string; sessionId?: string; reviewStatus?: string }>;
        };
      };
      const sameFileDiffs = body.fileChanges.fileDiffs.filter((diff) => diff.file === 'same.ts');
      expect(sameFileDiffs.find((diff) => diff.sessionId === CHILD_ID)?.reviewStatus).toBe(
        'accepted',
      );
      expect(
        sameFileDiffs.find((diff) => diff.sessionId === ROOT_ID)?.reviewStatus,
      ).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('合并视图审查后同时向根会话与子会话广播刷新事件', async () => {
    const publishedSessionIds: string[] = [];
    const unsubscribe = reviewEventsBus.subscribeToSessionReviewEvents((event) => {
      publishedSessionIds.push(event.sessionId);
    });
    const app = await buildApp();
    try {
      const reviewRes = await app.inject({
        method: 'POST',
        url: `/sessions/${ROOT_ID}/file-changes/review`,
        headers: { authorization: bearer(app) },
        payload: {
          decision: 'accepted',
          filePath: 'child.ts',
          requestId: 'req-child',
          sourceSessionId: CHILD_ID,
        },
      });
      expect(reviewRes.statusCode).toBe(200);
      expect(publishedSessionIds).toEqual(expect.arrayContaining([ROOT_ID, CHILD_ID]));
    } finally {
      unsubscribe();
      await app.close();
    }
  });
});

describe('共享会话的团队合并文件变更', () => {
  it('includeDescendants 合并子树并支持 sourceSessionId 审查', async () => {
    seedSharedAccess();
    const app = await buildApp();
    try {
      const listRes = await app.inject({
        method: 'GET',
        url: `/sessions/shared-with-me/${ROOT_ID}/file-changes?includeDescendants=1`,
        headers: { authorization: bearer(app, VIEWER_ID) },
      });
      expect(listRes.statusCode).toBe(200);
      const listBody = listRes.json() as {
        fileChanges: {
          fileDiffs: Array<{ file: string; sessionId?: string }>;
          summary: { totalFileDiffs: number };
        };
      };
      expect(listBody.fileChanges.summary.totalFileDiffs).toBe(2);
      expect(listBody.fileChanges.fileDiffs).toMatchObject(
        expect.arrayContaining([
          expect.objectContaining({ file: 'root.ts', sessionId: ROOT_ID }),
          expect.objectContaining({ file: 'child.ts', sessionId: CHILD_ID }),
        ]),
      );

      const reviewRes = await app.inject({
        method: 'POST',
        url: `/sessions/shared-with-me/${ROOT_ID}/file-changes/review`,
        headers: { authorization: bearer(app, VIEWER_ID) },
        payload: {
          decision: 'accepted',
          filePath: 'child.ts',
          requestId: 'req-child',
          sourceSessionId: CHILD_ID,
        },
      });
      expect(reviewRes.statusCode).toBe(200);
      const decisionRow = dbModule.sqliteGet<{ session_id: string }>(
        'SELECT session_id FROM session_file_review_decisions WHERE request_id = ? AND file_path = ?',
        ['req-child', 'child.ts'],
      );
      expect(decisionRow?.session_id).toBe(CHILD_ID);
    } finally {
      await app.close();
    }
  });
});
