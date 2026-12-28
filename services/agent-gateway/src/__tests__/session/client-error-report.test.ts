import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, connectDb, migrate, sqliteGet, sqliteRun } from '../../infra/db.js';
import { appendSessionMessageV2 } from '../../message/message-v2-adapter.js';
import { persistClientStreamErrorMessage } from '../../session/client-error-report.js';

const previousDatabasePath = process.env['OPENAWORK_DATABASE_PATH'];

const USER_ID = 'user-client-error-report';
const SESSION_ID = 'session-client-error-report';
const CLIENT_REQUEST_ID = 'req-client-error-report';

function countAssistantRows(): number {
  return (
    sqliteGet<{ n: number }>(
      "SELECT count(*) AS n FROM message_v2 WHERE session_id = ? AND role = 'assistant'",
      [SESSION_ID],
    )?.n ?? 0
  );
}

function countAssistantRowsByExactRequestId(clientRequestId: string): number {
  return (
    sqliteGet<{ n: number }>(
      "SELECT count(*) AS n FROM message_v2 WHERE session_id = ? AND role = 'assistant' AND client_request_id = ?",
      [SESSION_ID, clientRequestId],
    )?.n ?? 0
  );
}

beforeAll(async () => {
  await closeDb();
  process.env['OPENAWORK_DATABASE_PATH'] = ':memory:';
  await connectDb();
  await migrate();
});

afterAll(async () => {
  await closeDb();
  if (previousDatabasePath === undefined) delete process.env['OPENAWORK_DATABASE_PATH'];
  else process.env['OPENAWORK_DATABASE_PATH'] = previousDatabasePath;
});

beforeEach(() => {
  sqliteRun('DELETE FROM part_v2', []);
  sqliteRun('DELETE FROM message_v2', []);
  sqliteRun('DELETE FROM sessions', []);
  sqliteRun('DELETE FROM users', []);
  sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    USER_ID,
    'client-error-report@example.test',
    'test',
  ]);
  sqliteRun(
    'INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES (?, ?, ?, ?, ?)',
    [SESSION_ID, USER_ID, 'client error report', '{}', 'running'],
  );
});

describe('persistClientStreamErrorMessage', () => {
  it('请求作用域已有中间轮 assistant 消息时跳过客户端错误上报', () => {
    const intermediate = appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      content: [{ type: 'text', text: '正在读取文件' }],
      clientRequestId: `${CLIENT_REQUEST_ID}:assistant:1`,
      status: 'final',
    });

    const result = persistClientStreamErrorMessage({
      sessionId: SESSION_ID,
      userId: USER_ID,
      report: {
        clientRequestId: CLIENT_REQUEST_ID,
        code: 'SSE_ERROR',
        message: 'SSE 连接异常。',
        technicalDetail: '连接在收到 SSE 响应前中断。',
      },
    });

    expect(result.outcome).toBe('skipped_existing');
    expect(result.messageId).toBe(intermediate.id);
    // 不得把正在运行的请求写成 base 请求的 error 终轮：否则
    // `failedRequestBaseIds` 会把整族中间轮从模型上下文剔除并引发重复工具调用循环。
    expect(countAssistantRowsByExactRequestId(CLIENT_REQUEST_ID)).toBe(0);
    expect(countAssistantRows()).toBe(1);
  });

  it('请求作用域没有 assistant 消息时仍写入 error 终轮', () => {
    const result = persistClientStreamErrorMessage({
      sessionId: SESSION_ID,
      userId: USER_ID,
      report: {
        clientRequestId: CLIENT_REQUEST_ID,
        code: 'SSE_ERROR',
        message: 'SSE 连接异常。',
      },
    });

    expect(result.outcome).toBe('persisted');
    expect(countAssistantRowsByExactRequestId(CLIENT_REQUEST_ID)).toBe(1);
  });

  it('已有同一请求的 error 终轮时返回 deduplicated 且不重复写入', () => {
    const first = persistClientStreamErrorMessage({
      sessionId: SESSION_ID,
      userId: USER_ID,
      report: {
        clientRequestId: CLIENT_REQUEST_ID,
        code: 'SSE_ERROR',
        message: 'SSE 连接异常。',
      },
    });
    const second = persistClientStreamErrorMessage({
      sessionId: SESSION_ID,
      userId: USER_ID,
      report: {
        clientRequestId: CLIENT_REQUEST_ID,
        code: 'SSE_ERROR',
        message: 'SSE 连接异常。',
      },
    });

    expect(first.outcome).toBe('persisted');
    expect(second.outcome).toBe('deduplicated');
    expect(second.messageId).toBe(first.messageId);
    expect(countAssistantRowsByExactRequestId(CLIENT_REQUEST_ID)).toBe(1);
  });

  it('已有同一请求的 final 终轮时返回 skipped_existing', () => {
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role: 'assistant',
      content: [{ type: 'text', text: '已完成' }],
      clientRequestId: CLIENT_REQUEST_ID,
      status: 'final',
    });

    const result = persistClientStreamErrorMessage({
      sessionId: SESSION_ID,
      userId: USER_ID,
      report: {
        clientRequestId: CLIENT_REQUEST_ID,
        code: 'SSE_ERROR',
        message: 'SSE 连接异常。',
      },
    });

    expect(result.outcome).toBe('skipped_existing');
    expect(countAssistantRowsByExactRequestId(CLIENT_REQUEST_ID)).toBe(1);
  });
});
