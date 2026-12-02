/**
 * 自动压缩失败提醒（actionable 铃铛）。
 *
 * 三条要锁住的行为：
 * 1. 失败按原因给出**不同**的标题与指引（上游不可用 / 压缩请求过长 / 空摘要），
 *    文案混用会把用户引到无效操作上；
 * 2. 同一会话反复失败只刷新同一条未读项（`dedupe_key`），不堆成历史；
 * 3. 收口只在「LLM 摘要重新成功」时发生，且不抛错、不影响调用方。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as NotificationStoreModule from '../../session/notification-store.js';
import type * as FailureNoticeModule from '../../session/compaction-failure-notification.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;
let notificationStore: typeof NotificationStoreModule;
let notice: typeof FailureNoticeModule;

const USER = 'u-compaction-failure';
const OTHER_USER = 'u-compaction-failure-other';
const SESSION = 'sess-compaction-failure';
const OTHER_SESSION = 'sess-compaction-failure-other';

function seed(): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER,
    'compaction-failure@example.com',
  ]);
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER,
    'compaction-failure-other@example.com',
  ]);
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'compaction', '{}', 'idle')`,
    [SESSION, USER],
  );
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'compaction-other', '{}', 'idle')`,
    [OTHER_SESSION, OTHER_USER],
  );
}

interface NoticeRow {
  body: string;
  kind: string;
  status: string;
  title: string;
}

function rowsOf(userId = USER, sessionId = SESSION): NoticeRow[] {
  return dbModule.sqliteAll<NoticeRow>(
    `SELECT title, body, kind, status FROM notifications
      WHERE user_id = ? AND session_id = ? AND event_type = 'compaction_failed'
      ORDER BY rowid ASC`,
    [userId, sessionId],
  );
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  notificationStore = await import('../../session/notification-store.js');
  notice = await import('../../session/compaction-failure-notification.js');
});

beforeEach(() => {
  notificationStore.__resetNotificationPruneStateForTesting();
  notificationStore.__setNotificationRetentionForTesting(null);
  dbModule.sqliteRun('DELETE FROM notifications', []);
  seed();
});

afterAll(async () => {
  notificationStore.__setNotificationRetentionForTesting(null);
  notificationStore.__resetNotificationPruneStateForTesting();
  await dbModule.closeDb();
});

describe('自动压缩失败提醒', () => {
  it('上游不可用：投递 actionable 未读项并带下次重试时间', () => {
    const nextRetryAt = Date.now() + 45_000;
    notice.syncCompactionFailureNotification({
      message: 'upstream unavailable: 503 service unavailable',
      nextRetryAt,
      sessionId: SESSION,
      userId: USER,
    });

    const rows = rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe('actionable');
    expect(rows[0]?.status).toBe('unread');
    expect(rows[0]?.title).toContain('上游不可用');
    expect(rows[0]?.body).toContain('秒后自动重试');
    // 原始错误必须留在正文里，否则排障只能靠猜。
    expect(rows[0]?.body).toContain('503');
  });

  it('同一会话反复失败只刷新同一条未读项', () => {
    notice.syncCompactionFailureNotification({
      message: 'upstream unavailable',
      sessionId: SESSION,
      userId: USER,
    });
    notice.syncCompactionFailureNotification({
      message: 'upstream unavailable again',
      sessionId: SESSION,
      userId: USER,
    });

    const rows = rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body).toContain('upstream unavailable again');
  });

  it('三类原因给出不同标题（不可混用）', () => {
    notice.syncCompactionFailureNotification({
      message: 'prompt is too long: 200000 tokens > 128000 maximum',
      sessionId: SESSION,
      userId: USER,
    });
    expect(rowsOf()[0]?.title).toContain('压缩请求过长');

    dbModule.sqliteRun('DELETE FROM notifications', []);
    notice.syncCompactionFailureNotification({
      message: 'Compaction LLM returned empty summary',
      sessionId: SESSION,
      userId: USER,
    });
    expect(rowsOf()[0]?.title).toContain('空摘要');

    dbModule.sqliteRun('DELETE FROM notifications', []);
    notice.syncCompactionFailureNotification({
      message: 'something unexpected',
      sessionId: SESSION,
      userId: USER,
    });
    expect(rowsOf()[0]?.title).toBe('自动压缩失败');
  });

  it('超长错误只截取前 300 字符，不把整段堆进通知', () => {
    notice.syncCompactionFailureNotification({
      message: `upstream unavailable ${'x'.repeat(1_000)}`,
      sessionId: SESSION,
      userId: USER,
    });

    const body = rowsOf()[0]?.body ?? '';
    expect(body).toContain('…');
    expect(body.length).toBeLessThan(500);
  });

  it('手动压缩失败：标题用「手动」且不提自动重试', () => {
    notice.syncCompactionFailureNotification({
      message: '503 service unavailable',
      nextRetryAt: Date.now() + 45_000,
      sessionId: SESSION,
      trigger: 'manual',
      userId: USER,
    });

    const rows = rowsOf();
    expect(rows[0]?.title).toBe('手动压缩失败 · 上游不可用');
    expect(rows[0]?.body).toContain('本次压缩已中止');
    // 手动压缩不会自己重试：写下「自动重试」是假的。
    expect(rows[0]?.body).not.toContain('自动重试');
  });

  it('手动压缩因「请求过长」失败时不再建议先手动压缩（那是循环）', () => {
    notice.syncCompactionFailureNotification({
      message: 'prompt is too long: 200000 tokens > 128000 maximum',
      sessionId: SESSION,
      trigger: 'manual',
      userId: USER,
    });

    const body = rowsOf()[0]?.body ?? '';
    expect(body).toContain('调低该模型的上下文挡位');
    // 用户刚刚手动压过且失败了：再让他「先手动压缩」只会让人觉得提醒是坏的。
    expect(body).not.toContain('先手动压缩');
  });

  it('自动压缩因「请求过长」失败时仍保留「先手动压缩」的建议', () => {
    notice.syncCompactionFailureNotification({
      message: 'prompt is too long: 200000 tokens > 128000 maximum',
      sessionId: SESSION,
      userId: USER,
    });

    expect(rowsOf()[0]?.body ?? '').toContain('先手动压缩');
  });

  it('恢复后收口为 expired，且重复收口不抛错', () => {
    notice.syncCompactionFailureNotification({
      message: 'upstream unavailable',
      sessionId: SESSION,
      userId: USER,
    });
    notice.clearCompactionFailureNotification({ sessionId: SESSION, userId: USER });
    expect(rowsOf()[0]?.status).toBe('expired');

    expect(() =>
      notice.clearCompactionFailureNotification({ sessionId: SESSION, userId: USER }),
    ).not.toThrow();
  });

  it('只收口自己的会话，不碰其他用户 / 会话的提醒', () => {
    notice.syncCompactionFailureNotification({
      message: 'upstream unavailable',
      sessionId: SESSION,
      userId: USER,
    });
    notice.syncCompactionFailureNotification({
      message: 'upstream unavailable',
      sessionId: OTHER_SESSION,
      userId: OTHER_USER,
    });

    notice.clearCompactionFailureNotification({ sessionId: SESSION, userId: USER });

    expect(rowsOf(USER, SESSION)[0]?.status).toBe('expired');
    expect(rowsOf(OTHER_USER, OTHER_SESSION)[0]?.status).toBe('unread');
  });
});
