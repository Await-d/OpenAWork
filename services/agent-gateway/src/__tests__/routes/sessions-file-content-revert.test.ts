import Fastify, { type FastifyInstance } from 'fastify';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import { registerErrorHandler } from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as SessionsRoutesModule from '../../routes/sessions.js';
import type * as SessionFileDiffStoreModule from '../../session/session-file-diff-store.js';
import type * as SessionFileReviewDecisionStoreModule from '../../session/session-file-review-decision-store.js';

const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-revert-content-'));
const dataDir = mkdtempSync(join(tmpdir(), 'openawork-revert-content-data-'));
const SESSION_ID = 'sess-revert-content';
const USER_ID = 'u-revert-content';

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'revert-content-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

let authPlugin: typeof AuthModule.default;
let dbModule: typeof DbModule;
let fileDiffStore: typeof SessionFileDiffStoreModule;
let reviewDecisionStore: typeof SessionFileReviewDecisionStoreModule;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let sessionsRoutes: typeof SessionsRoutesModule.sessionsRoutes;

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  registerErrorHandler(app);
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(sessionsRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance): string {
  return `Bearer ${app.jwt.sign({ sub: USER_ID, email: 'revert-content@example.com' })}`;
}

function seedUser(id: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    `${id}@example.com`,
  ]);
}

function seedSession(metadata: Record<string, unknown> = {}): void {
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'session', ?, 'idle')`,
    [SESSION_ID, USER_ID, JSON.stringify(metadata)],
  );
}

function postRevertContent(
  app: FastifyInstance,
  payload: { blockIds?: string[]; filePath: string; nextContent: string; requestId: string },
) {
  return app.inject({
    method: 'POST',
    url: `/sessions/${SESSION_ID}/file-changes/revert-content`,
    headers: { authorization: bearer(app), 'content-type': 'application/json' },
    payload,
  });
}

function countDiffRows(): number {
  return (
    dbModule.sqliteGet<{ count: number }>(
      'SELECT COUNT(*) as count FROM session_file_diffs WHERE session_id = ?',
      [SESSION_ID],
    )?.count ?? 0
  );
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  sessionsRoutes = (await import('../../routes/sessions.js')).sessionsRoutes;
  fileDiffStore = await import('../../session/session-file-diff-store.js');
  reviewDecisionStore = await import('../../session/session-file-review-decision-store.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM session_file_review_decisions', []);
  dbModule.sqliteRun('DELETE FROM session_file_diffs', []);
  dbModule.sqliteRun('DELETE FROM session_file_backups', []);
  dbModule.sqliteRun('DELETE FROM session_snapshots', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  // sessions.user_id 引用 users(id)：不先播用户会直接 FOREIGN KEY 失败。
  seedUser(USER_ID);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /sessions/:sessionId/file-changes/revert-content', () => {
  it('局部回滚：写盘并落一条 manual_revert diff，不写审查决定', async () => {
    const projectRoot = join(workspaceRoot, 'revert-block');
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(join(projectRoot, 'a.txt'), 'a\nB\nc\nd\n', 'utf8');
    seedSession({ workingDirectory: projectRoot });
    await fileDiffStore.persistSessionFileDiffs({
      sessionId: SESSION_ID,
      userId: USER_ID,
      clientRequestId: 'req-block',
      requestId: 'req-block:tool:write',
      toolName: 'write',
      diffs: [
        {
          file: 'a.txt',
          before: 'a\nb\nc\nd\n',
          after: 'a\nB\nc\nd\n',
          additions: 1,
          deletions: 1,
          status: 'modified',
          sourceKind: 'structured_tool_diff',
          guaranteeLevel: 'strong',
        },
      ],
    });

    const app = await buildApp();
    try {
      const response = await postRevertContent(app, {
        blockIds: ['block:0'],
        filePath: 'a.txt',
        // 客户端把 block:0 换回 before 版本后的全文。
        nextContent: 'a\nb\nc\nd\n',
        requestId: 'req-block:tool:write',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        filePath: 'a.txt',
        revertClientRequestId: expect.stringMatching(/^file-block-revert-/),
      });
      expect(readFileSync(join(projectRoot, 'a.txt'), 'utf8')).toBe('a\nb\nc\nd\n');
      expect(countDiffRows()).toBe(2);

      // 局部回滚不是审查决定：决策表必须保持为空。
      expect(
        reviewDecisionStore.listReviewDecisions({ sessionId: SESSION_ID, userId: USER_ID }),
      ).toHaveLength(0);

      const revertRow = dbModule.sqliteGet<{ source_kind: string | null }>(
        'SELECT source_kind FROM session_file_diffs WHERE session_id = ? AND tool_name = ?',
        [SESSION_ID, 'file_content_revert'],
      );
      expect(revertRow?.source_kind).toBe('manual_revert');
    } finally {
      await app.close();
    }
  });

  it('磁盘内容与 diff 行的 after 不一致时返回 409 且不改文件', async () => {
    const projectRoot = join(workspaceRoot, 'revert-conflict');
    mkdirSync(projectRoot, { recursive: true });
    // 磁盘上是「别人后来改过的内容」，不是 diff 行记录的 after。
    writeFileSync(join(projectRoot, 'a.txt'), 'a\nEDITED\nc\nd\n', 'utf8');
    seedSession({ workingDirectory: projectRoot });
    await fileDiffStore.persistSessionFileDiffs({
      sessionId: SESSION_ID,
      userId: USER_ID,
      clientRequestId: 'req-conflict',
      requestId: 'req-conflict:tool:write',
      toolName: 'write',
      diffs: [
        {
          file: 'a.txt',
          before: 'a\nb\nc\nd\n',
          after: 'a\nB\nc\nd\n',
          additions: 1,
          deletions: 1,
          status: 'modified',
          sourceKind: 'structured_tool_diff',
          guaranteeLevel: 'strong',
        },
      ],
    });

    const app = await buildApp();
    try {
      const response = await postRevertContent(app, {
        filePath: 'a.txt',
        nextContent: 'a\nb\nc\nd\n',
        requestId: 'req-conflict:tool:write',
      });

      expect(response.statusCode).toBe(409);
      expect(readFileSync(join(projectRoot, 'a.txt'), 'utf8')).toBe('a\nEDITED\nc\nd\n');
      expect(countDiffRows()).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('目标内容与当前一致时不写盘也不追加 diff（幂等）', async () => {
    const projectRoot = join(workspaceRoot, 'revert-noop');
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(join(projectRoot, 'a.txt'), 'a\nB\nc\nd\n', 'utf8');
    seedSession({ workingDirectory: projectRoot });
    await fileDiffStore.persistSessionFileDiffs({
      sessionId: SESSION_ID,
      userId: USER_ID,
      clientRequestId: 'req-noop',
      requestId: 'req-noop:tool:write',
      toolName: 'write',
      diffs: [
        {
          file: 'a.txt',
          before: 'a\nb\nc\nd\n',
          after: 'a\nB\nc\nd\n',
          additions: 1,
          deletions: 1,
          status: 'modified',
          sourceKind: 'structured_tool_diff',
          guaranteeLevel: 'strong',
        },
      ],
    });

    const app = await buildApp();
    try {
      const response = await postRevertContent(app, {
        filePath: 'a.txt',
        nextContent: 'a\nB\nc\nd\n',
        requestId: 'req-noop:tool:write',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ filePath: 'a.txt', revertClientRequestId: null });
      expect(readFileSync(join(projectRoot, 'a.txt'), 'utf8')).toBe('a\nB\nc\nd\n');
      expect(countDiffRows()).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('目标 diff 行不存在时返回中文 400', async () => {
    const projectRoot = join(workspaceRoot, 'revert-missing');
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(join(projectRoot, 'a.txt'), 'a\n', 'utf8');
    seedSession({ workingDirectory: projectRoot });

    const app = await buildApp();
    try {
      const response = await postRevertContent(app, {
        filePath: 'a.txt',
        nextContent: 'b\n',
        requestId: 'req-unknown:tool:write',
      });

      expect(response.statusCode).toBe(400);
      // 错误体由 `registerErrorHandler` 统一包装成 `{ name, data: { message } }`。
      expect(response.json()).toMatchObject({
        data: { message: '目标文件变更记录不存在。' },
      });
    } finally {
      await app.close();
    }
  });

  it('原本是空文件时回滚到空内容只写空文件，不删文件', async () => {
    const projectRoot = join(workspaceRoot, 'revert-empty-file');
    mkdirSync(projectRoot, { recursive: true });
    const filePath = join(projectRoot, 'empty.txt');
    // 会话开始前它是**存在的空文件**（before = ''），agent 往里写了内容。
    writeFileSync(filePath, 'agent wrote\n', 'utf8');
    seedSession({ workingDirectory: projectRoot });
    await fileDiffStore.persistSessionFileDiffs({
      sessionId: SESSION_ID,
      userId: USER_ID,
      clientRequestId: 'req-empty',
      requestId: 'req-empty:tool:write',
      toolName: 'write',
      diffs: [
        {
          file: 'empty.txt',
          before: '',
          after: 'agent wrote\n',
          additions: 1,
          deletions: 0,
          status: 'modified',
          sourceKind: 'structured_tool_diff',
          guaranteeLevel: 'strong',
        },
      ],
    });

    const app = await buildApp();
    try {
      const response = await postRevertContent(app, {
        filePath: 'empty.txt',
        nextContent: '',
        requestId: 'req-empty:tool:write',
      });

      expect(response.statusCode).toBe(200);
      // 文件必须仍存在且内容为空——删掉它会让 git 看到一次删除，
      // 与「把内容回滚成空」不是一回事（判定必须看 beforeBackupId，不能看备份内容）。
      expect(existsSync(filePath)).toBe(true);
      expect(readFileSync(filePath, 'utf8')).toBe('');
    } finally {
      await app.close();
    }
  });
});
