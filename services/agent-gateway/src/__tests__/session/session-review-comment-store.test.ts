import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as DeleteStatementsModule from '../../session/session-delete-recovery-statements.js';
import type * as StoreModule from '../../session/session-review-comment-store.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-review-comment-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-review-comment-ws-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'review-comment-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const SESSION_ID = 'sess-review-comment';
const USER_ID = 'u-review-comment';
const OTHER_USER_ID = 'u-review-comment-other';
const ANCHOR_HASH = 'a'.repeat(64);

let dbModule: typeof DbModule;
let store: typeof StoreModule;
let deleteStatements: typeof DeleteStatementsModule;

type CreateInput = Parameters<typeof StoreModule.createSessionReviewComment>[0];

function seedUser(id: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    `${id}@example.com`,
  ]);
}

function seedSession(id: string, userId: string): void {
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'session', '{}', 'idle')`,
    [id, userId],
  );
}

function createComment(overrides: Partial<CreateInput> = {}) {
  return store.createSessionReviewComment({
    sessionId: SESSION_ID,
    userId: USER_ID,
    requestId: 'req-1',
    filePath: 'src/a.ts',
    side: 'new',
    lineStart: 3,
    lineEnd: 4,
    anchorHash: ANCHOR_HASH,
    anchorText: 'const a = 1;\nconst b = 2;',
    body: '这里应该判空。',
    ...overrides,
  });
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  store = await import('../../session/session-review-comment-store.js');
  deleteStatements = await import('../../session/session-delete-recovery-statements.js');
  dbModule.sqliteRun('PRAGMA foreign_keys = ON');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM session_review_comments');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM users');
  seedUser(USER_ID);
  seedUser(OTHER_USER_ID);
  seedSession(SESSION_ID, USER_ID);
});

describe('session-review-comment-store', () => {
  it('创建后可按会话读取，默认 open / ok / 未发送', () => {
    const created = createComment();

    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.status).toBe('open');
    expect(created.anchorStatus).toBe('ok');
    expect(created.sentAt).toBeNull();
    expect(created.resolvedAt).toBeNull();

    const list = store.listSessionReviewComments({ sessionId: SESSION_ID, userId: USER_ID });
    expect(list).toHaveLength(1);
    expect(list[0]?.filePath).toBe('src/a.ts');
    expect(list[0]?.body).toBe('这里应该判空。');
  });

  it('按文件与状态过滤，并按行号排序', () => {
    createComment({ filePath: 'src/b.ts', lineStart: 10, lineEnd: 10 });
    createComment({ filePath: 'src/a.ts', lineStart: 8, lineEnd: 8 });
    createComment({ filePath: 'src/a.ts', lineStart: 2, lineEnd: 2 });
    const resolved = createComment({ filePath: 'src/a.ts', lineStart: 5, lineEnd: 5 });
    store.updateSessionReviewComment({
      commentId: resolved.id,
      sessionId: SESSION_ID,
      userId: USER_ID,
      status: 'resolved',
    });

    const aComments = store.listSessionReviewComments({
      filePath: 'src/a.ts',
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    expect(aComments.map((comment) => comment.lineStart)).toEqual([2, 5, 8]);

    const openComments = store.listSessionReviewComments({
      sessionId: SESSION_ID,
      status: 'open',
      userId: USER_ID,
    });
    expect(openComments).toHaveLength(3);
    expect(openComments.every((comment) => comment.status === 'open')).toBe(true);

    const limited = store.listSessionReviewComments({
      limit: 2,
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    expect(limited).toHaveLength(2);
  });

  it('跨用户不可见，也不能更新或删除', () => {
    const created = createComment();

    expect(
      store.getSessionReviewComment({
        commentId: created.id,
        sessionId: SESSION_ID,
        userId: OTHER_USER_ID,
      }),
    ).toBeNull();
    expect(
      store.listSessionReviewComments({ sessionId: SESSION_ID, userId: OTHER_USER_ID }),
    ).toHaveLength(0);
    expect(
      store.updateSessionReviewComment({
        commentId: created.id,
        sessionId: SESSION_ID,
        userId: OTHER_USER_ID,
        body: '越权修改',
      }),
    ).toBeNull();
    expect(
      store.deleteSessionReviewComment({
        commentId: created.id,
        sessionId: SESSION_ID,
        userId: OTHER_USER_ID,
      }),
    ).toBe(false);
  });

  it('resolve 写入 resolved_at / resolved_by，reopen 清空', () => {
    const created = createComment();

    const resolved = store.updateSessionReviewComment({
      commentId: created.id,
      sessionId: SESSION_ID,
      userId: USER_ID,
      status: 'resolved',
    });
    expect(resolved?.status).toBe('resolved');
    expect(resolved?.resolvedAt).not.toBeNull();
    expect(resolved?.resolvedBy).toBe(USER_ID);

    const reopened = store.updateSessionReviewComment({
      commentId: created.id,
      sessionId: SESSION_ID,
      userId: USER_ID,
      status: 'open',
    });
    expect(reopened?.status).toBe('open');
    expect(reopened?.resolvedAt).toBeNull();
    expect(reopened?.resolvedBy).toBeNull();
  });

  it('更新行范围时拒绝非法顺序', () => {
    const created = createComment();

    expect(() =>
      store.updateSessionReviewComment({
        commentId: created.id,
        sessionId: SESSION_ID,
        userId: USER_ID,
        lineStart: 8,
        lineEnd: 2,
      }),
    ).toThrow('评论行范围无效。');
  });

  it('删除只影响指定评论', () => {
    const first = createComment();
    const second = createComment({ lineStart: 7, lineEnd: 7 });

    expect(
      store.deleteSessionReviewComment({
        commentId: first.id,
        sessionId: SESSION_ID,
        userId: USER_ID,
      }),
    ).toBe(true);
    expect(
      store
        .listSessionReviewComments({ sessionId: SESSION_ID, userId: USER_ID })
        .map((comment) => comment.id),
    ).toEqual([second.id]);

    expect(
      store.deleteSessionReviewComment({
        commentId: first.id,
        sessionId: SESSION_ID,
        userId: USER_ID,
      }),
    ).toBe(false);
  });

  it('markSent 只标记指定 id，并返回实际更新数', () => {
    const first = createComment();
    const second = createComment({ lineStart: 9, lineEnd: 9 });
    const third = createComment({ lineStart: 12, lineEnd: 12 });

    const changes = store.markSessionReviewCommentsSent({
      commentIds: [first.id, second.id, first.id, ' '],
      sessionId: SESSION_ID,
      userId: USER_ID,
    });
    expect(changes).toBe(2);

    const list = store.listSessionReviewComments({ sessionId: SESSION_ID, userId: USER_ID });
    expect(list.find((comment) => comment.id === first.id)?.sentAt).not.toBeNull();
    expect(list.find((comment) => comment.id === second.id)?.sentAt).not.toBeNull();
    expect(list.find((comment) => comment.id === third.id)?.sentAt).toBeNull();
  });

  it('拒绝空评论、非法 side 与非法行号', () => {
    expect(() => createComment({ body: '   ' })).toThrow('评论内容不能为空。');
    expect(() => createComment({ side: 'both' as never })).toThrow(
      '评论必须指定 old 或 new 一侧。',
    );
    expect(() => createComment({ lineStart: 0, lineEnd: 1 })).toThrow('评论行范围无效。');
    expect(() => createComment({ lineStart: 4, lineEnd: 1 })).toThrow('评论行范围无效。');
  });

  it('删除会话时级联删除评论', () => {
    createComment();
    expect(
      dbModule.sqliteGet<{ count: number }>(
        'SELECT COUNT(*) AS count FROM session_review_comments WHERE session_id = ?',
        [SESSION_ID],
      )?.count,
    ).toBe(1);

    dbModule.sqliteRun('DELETE FROM sessions WHERE id = ?', [SESSION_ID]);

    expect(
      dbModule.sqliteGet<{ count: number }>(
        'SELECT COUNT(*) AS count FROM session_review_comments WHERE session_id = ?',
        [SESSION_ID],
      )?.count,
    ).toBe(0);
  });

  it('会话删除恢复语句包含新表', () => {
    const statements = deleteStatements.SESSION_DELETE_RECOVERY_STATEMENTS.map(
      (statement) => statement.sql,
    );
    expect(statements).toContain(
      'DELETE FROM session_review_comments WHERE session_id = ? AND user_id = ?',
    );
  });
});
