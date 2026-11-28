/**
 * 回归：上游失败时**只落一条终轮错误消息**，绝不回溯改写已成功的轮次。
 *
 * 现场（2026-11-26）：一次上游 `502: Proxy error` 让同一 `clientRequestId` 下
 * 15 个已成功的工具轮 + 全部 tool 行被
 * `updateSessionMessagesStatusByRequestScope({ roles: ['assistant', 'tool'] })`
 * 改写成 `status: 'error'`，客户端据此在**每条**工具卡片下面渲染红色「错误」——
 * 而工具其实全都执行成功了。真正的 502 反而因为 error chunk 分支不落库，
 * 刷新后完全看不到（只剩满屏无信息量的「错误」）。
 *
 * 两条不变量：
 *   1. 失败只新增一条 `clientRequestId` 精确等于请求根的 error 消息；
 *   2. 同一请求下已完成的中间轮（`<req>:assistant:<n>`）保持原状态。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as MessageV2AdapterModule from '../../message/message-v2-adapter.js';
import type * as StreamModelRoundModule from '../../routes/stream-model-round.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'stream-model-round-failure-persist-secret-123456';

let dbModule: typeof DbModule;
let adapter: typeof MessageV2AdapterModule;
let streamModelRound: typeof StreamModelRoundModule;

const USER_ID = 'u-failure-persist';
const SESSION_ID = 'sess-failure-persist';
const REQUEST_ID = 'req-failure';
const OTHER_REQUEST_ID = 'req-unrelated';
const BASE_TIME = 1_700_000_000_000;

beforeAll(async () => {
  vi.resetModules();
  dbModule = await import('../../infra/db.js');
  adapter = await import('../../message/message-v2-adapter.js');
  streamModelRound = await import('../../routes/stream-model-round.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  dbModule.sqliteRun('INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    USER_ID,
    'failure-persist@example.test',
    'x',
  ]);
  dbModule.sqliteRun(
    `INSERT OR IGNORE INTO sessions (id, user_id, messages_json, state_status, metadata_json, title)
     VALUES (?, ?, '[]', 'idle', '{}', ?)`,
    [SESSION_ID, USER_ID, SESSION_ID],
  );
});

afterAll(async () => {
  await dbModule.closeDb();
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM part_v2 WHERE session_id = ?', [SESSION_ID]);
  dbModule.sqliteRun('DELETE FROM message_v2 WHERE session_id = ?', [SESSION_ID]);
});

function appendAssistant(clientRequestId: string, text: string, createdAt: number): string {
  return adapter.appendSessionMessageV2({
    sessionId: SESSION_ID,
    userId: USER_ID,
    role: 'assistant',
    clientRequestId,
    createdAt,
    content: [{ type: 'text', text }],
  }).id;
}

interface StoredRow {
  id: string;
  clientRequestId: string;
  status: string;
  text: string;
}

function storedRows(): StoredRow[] {
  const rows = dbModule.sqliteAll<{ id: string; data: string }>(
    'SELECT id, data FROM message_v2 WHERE session_id = ? ORDER BY time_created ASC, id ASC',
    [SESSION_ID],
  );
  // 正文落在 `part_v2`（message_v2.data 只有元信息）。
  const partRows = dbModule.sqliteAll<{ message_id: string; data: string }>(
    'SELECT message_id, data FROM part_v2 WHERE session_id = ?',
    [SESSION_ID],
  );
  const textByMessage = new Map<string, string>();
  for (const partRow of partRows) {
    const part = JSON.parse(partRow.data) as Record<string, unknown>;
    if (part['type'] !== 'text') continue;
    const existing = textByMessage.get(partRow.message_id) ?? '';
    textByMessage.set(partRow.message_id, `${existing}${String(part['text'] ?? '')}`);
  }
  return rows.map((row) => {
    const info = JSON.parse(row.data) as Record<string, unknown>;
    return {
      id: row.id,
      clientRequestId: String(info['clientRequestId'] ?? ''),
      status: String(info['status'] ?? ''),
      text: textByMessage.get(row.id) ?? '',
    };
  });
}

function rowsWithRequest(clientRequestId: string): StoredRow[] {
  return storedRows().filter((row) => row.clientRequestId === clientRequestId);
}

function statusOf(id: string): string {
  return storedRows().find((row) => row.id === id)?.status ?? '';
}

describe('persistFailedRoundMessage', () => {
  it('只新增一条终轮错误消息，已成功的中间轮保持原状态', () => {
    const round1 = appendAssistant(`${REQUEST_ID}:assistant:1`, '第一轮工具', BASE_TIME);
    const round2 = appendAssistant(`${REQUEST_ID}:assistant:2`, '第二轮工具', BASE_TIME + 1);

    streamModelRound.persistFailedRoundMessage({
      sessionId: SESSION_ID,
      userId: USER_ID,
      clientRequestId: REQUEST_ID,
      code: 'V2_MODEL_ERROR',
      message: '模型服务返回 502，请稍后重试。',
      technicalDetail: '502: Proxy error',
      modelID: 'gpt-test',
      providerID: 'custom',
    });

    // 核心不变量：历史轮次不被回溯改写。
    expect(statusOf(round1)).not.toBe('error');
    expect(statusOf(round2)).not.toBe('error');

    // 失败轮只落一条，且落在请求根 id 上（客户端据 `status === 'error'` 渲染错误卡）。
    const terminal = rowsWithRequest(REQUEST_ID);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]?.status).toBe('error');
  });

  it('错误正文可被前端解析：带 [错误: CODE] 前缀与技术详情', () => {
    streamModelRound.persistFailedRoundMessage({
      sessionId: SESSION_ID,
      userId: USER_ID,
      clientRequestId: REQUEST_ID,
      code: 'V2_MODEL_ERROR',
      message: '模型服务返回 502，请稍后重试。',
      technicalDetail: '502: Proxy error',
      modelID: 'gpt-test',
    });

    const terminal = rowsWithRequest(REQUEST_ID);
    expect(terminal[0]?.text).toContain('[错误: V2_MODEL_ERROR]');
    expect(terminal[0]?.text).toContain('技术详情：502: Proxy error');
  });

  it('同一请求重复失败不会堆出第二条错误消息', () => {
    const input = {
      sessionId: SESSION_ID,
      userId: USER_ID,
      clientRequestId: REQUEST_ID,
      code: 'V2_MODEL_ERROR',
      message: '模型服务返回 502，请稍后重试。',
      technicalDetail: '502: Proxy error',
    } as const;

    streamModelRound.persistFailedRoundMessage(input);
    streamModelRound.persistFailedRoundMessage(input);

    expect(rowsWithRequest(REQUEST_ID)).toHaveLength(1);
  });

  it('不触碰其它请求族的消息', () => {
    const otherRound = appendAssistant(`${OTHER_REQUEST_ID}:assistant:1`, '别的请求', BASE_TIME);
    const otherRoot = appendAssistant(OTHER_REQUEST_ID, '别的终轮', BASE_TIME + 1);

    streamModelRound.persistFailedRoundMessage({
      sessionId: SESSION_ID,
      userId: USER_ID,
      clientRequestId: REQUEST_ID,
      code: 'V2_MODEL_ERROR',
      message: '模型服务返回 502，请稍后重试。',
    });

    expect(statusOf(otherRound)).not.toBe('error');
    expect(statusOf(otherRoot)).not.toBe('error');
    // 其它请求族的两条消息都还在（没有被删 / 没有被顶替）。
    expect(rowsWithRequest(OTHER_REQUEST_ID)).toHaveLength(1);
    expect(rowsWithRequest(`${OTHER_REQUEST_ID}:assistant:1`)).toHaveLength(1);
  });
});
