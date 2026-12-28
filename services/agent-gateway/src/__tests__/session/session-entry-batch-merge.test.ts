import type { StreamChunk } from '@openAwork/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as SessionEntryStoreModule from '../../session/session-entry-store.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let dbModule: typeof DbModule;
let sessionEntryStore: typeof SessionEntryStoreModule;

const SESSION_ID = 'sess-entry-merge';
const USER_ID = 'u-entry-merge';
const CLIENT_REQUEST_ID = 'req-entry-merge';

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  sessionEntryStore = await import('../../session/session-entry-store.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM session_entry', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, 'session entry merge', '{}', 'idle')`,
    [SESSION_ID, USER_ID],
  );
});

afterAll(async () => {
  sessionEntryStore.__resetSessionEntryBatchingForTesting();
  await dbModule.closeDb();
});

function readEntryRows(): Array<{ type: string; data: string }> {
  return dbModule.sqliteAll<{ type: string; data: string }>(
    'SELECT type, data FROM session_entry WHERE session_id = ? ORDER BY seq ASC',
    [SESSION_ID],
  );
}

describe('session_entry batched flush', () => {
  it('同一批次的连续 reasoning.delta 合并为一行', () => {
    const state = sessionEntryStore.createStreamSessionEventState();
    for (const delta of ['先', '看', '日志']) {
      sessionEntryStore.persistStreamChunkAsSessionEvents({
        sessionId: SESSION_ID,
        userId: USER_ID,
        clientRequestId: CLIENT_REQUEST_ID,
        chunk: { type: 'thinking_delta', delta, itemId: 'item-1' } as StreamChunk,
        state,
      });
    }
    sessionEntryStore.flushSessionEntryQueue(SESSION_ID);

    const rows = readEntryRows();
    expect(rows.map((row) => row.type)).toEqual(['reasoning.started', 'reasoning.delta']);
    expect(JSON.parse(rows[1]!.data)).toEqual({ delta: '先看日志' });
  });

  it('同一批次的连续 text.delta 合并，且与 reasoning 之间不跨类型合并', () => {
    const state = sessionEntryStore.createStreamSessionEventState();
    const chunks: StreamChunk[] = [
      { type: 'thinking_delta', delta: '思', itemId: 'item-1' },
      { type: 'thinking_delta', delta: '考', itemId: 'item-1' },
      { type: 'text_delta', delta: '答' },
      { type: 'text_delta', delta: '案' },
    ] as StreamChunk[];
    for (const chunk of chunks) {
      sessionEntryStore.persistStreamChunkAsSessionEvents({
        sessionId: SESSION_ID,
        userId: USER_ID,
        clientRequestId: CLIENT_REQUEST_ID,
        chunk,
        state,
      });
    }
    sessionEntryStore.flushSessionEntryQueue(SESSION_ID);

    const rows = readEntryRows();
    expect(rows.map((row) => row.type)).toEqual([
      'reasoning.started',
      'reasoning.delta',
      'text.started',
      'text.delta',
    ]);
    expect(JSON.parse(rows[1]!.data)).toEqual({ delta: '思考' });
    expect(JSON.parse(rows[3]!.data)).toEqual({ delta: '答案' });
  });

  it('只合并同一 callID 的 tool.input.delta，不同 callID 保持独立', () => {
    const state = sessionEntryStore.createStreamSessionEventState();
    const chunks: StreamChunk[] = [
      { type: 'tool_call_delta', toolCallId: 'call-a', toolName: 'bash', inputDelta: '{"a":' },
      { type: 'tool_call_delta', toolCallId: 'call-a', toolName: 'bash', inputDelta: '1}' },
      { type: 'tool_call_delta', toolCallId: 'call-b', toolName: 'read', inputDelta: '{"p":' },
      { type: 'tool_call_delta', toolCallId: 'call-b', toolName: 'read', inputDelta: '"x"}' },
    ] as StreamChunk[];
    for (const chunk of chunks) {
      sessionEntryStore.persistStreamChunkAsSessionEvents({
        sessionId: SESSION_ID,
        userId: USER_ID,
        clientRequestId: CLIENT_REQUEST_ID,
        chunk,
        state,
      });
    }
    sessionEntryStore.flushSessionEntryQueue(SESSION_ID);

    const rows = readEntryRows();
    expect(rows.map((row) => row.type)).toEqual([
      'tool.input.started',
      'tool.input.delta',
      'tool.input.started',
      'tool.input.delta',
    ]);
    expect(JSON.parse(rows[1]!.data)).toEqual({ callID: 'call-a', delta: '{"a":1}' });
    expect(JSON.parse(rows[3]!.data)).toEqual({ callID: 'call-b', delta: '{"p":"x"}' });
  });

  it('重放聚合结果与逐条事件一致', () => {
    const state = sessionEntryStore.createStreamSessionEventState();
    const chunks: StreamChunk[] = [
      { type: 'thinking_delta', delta: '甲', itemId: 'item-1' },
      { type: 'thinking_delta', delta: '乙', itemId: 'item-1' },
      { type: 'text_delta', delta: '丙' },
      { type: 'text_delta', delta: '丁' },
    ] as StreamChunk[];
    for (const chunk of chunks) {
      sessionEntryStore.persistStreamChunkAsSessionEvents({
        sessionId: SESSION_ID,
        userId: USER_ID,
        clientRequestId: CLIENT_REQUEST_ID,
        chunk,
        state,
      });
    }
    sessionEntryStore.flushSessionEntryQueue(SESSION_ID);

    const events = sessionEntryStore.listSessionEvents({ sessionId: SESSION_ID });
    const deltas = events
      .filter((event) => event.type === 'reasoning.delta' || event.type === 'text.delta')
      .map((event) =>
        event.type === 'reasoning.delta' || event.type === 'text.delta' ? event.delta : '',
      );
    expect(deltas.join('')).toBe('甲乙丙丁');
  });
});
