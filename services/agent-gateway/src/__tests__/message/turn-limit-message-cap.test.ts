import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, connectDb, migrate, sqliteRun } from '../../infra/db.js';
import { appendSessionMessageV2, listSessionMessagesV2 } from '../../message/message-v2-adapter.js';
import {
  listMessagesByTurnLimit,
  listMessagesWithPartsByTurnLimit,
} from '../../message/message-store-v2.js';

const previousDatabasePath = process.env['OPENAWORK_DATABASE_PATH'];
const USER_ID = 'user-turn-limit-cap';
const SESSION_ID = 'session-turn-limit-cap';

beforeAll(async () => {
  await closeDb();
  process.env['OPENAWORK_DATABASE_PATH'] = ':memory:';
  await connectDb();
  await migrate();
  sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    USER_ID,
    'turn-limit-cap@example.test',
    'test',
  ]);
  sqliteRun('INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, ?, ?)', [
    SESSION_ID,
    USER_ID,
    'turn-limit-cap',
    '{}',
  ]);

  let createdAt = 1_700_000_000_000;
  const append = (role: 'user' | 'assistant', text: string) => {
    createdAt += 1;
    appendSessionMessageV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      role,
      content: [{ type: 'text', text }],
      createdAt,
    });
  };
  // 3 个 user 回合共 16 条消息：工具型/团队子会话常见形态是「user 消息少、工具消息多」，
  // 这里验证 turnLimit 不足时不会再退化成整段无界历史。
  append('user', 'u1');
  append('assistant', 'a1-1');
  append('assistant', 'a1-2');
  append('assistant', 'a1-3');
  append('assistant', 'a1-4');
  append('user', 'u2');
  append('assistant', 'a2-1');
  append('assistant', 'a2-2');
  append('assistant', 'a2-3');
  append('assistant', 'a2-4');
  append('assistant', 'a2-5');
  append('assistant', 'a2-6');
  append('user', 'u3');
  append('assistant', 'a3-1');
  append('assistant', 'a3-2');
  append('assistant', 'a3-3');
});

afterAll(async () => {
  await closeDb();
  if (previousDatabasePath === undefined) delete process.env['OPENAWORK_DATABASE_PATH'];
  else process.env['OPENAWORK_DATABASE_PATH'] = previousDatabasePath;
});

function messageTexts(
  messages: Array<{ content: Array<{ type: string; text?: string }> }>,
): string[] {
  return messages.flatMap((message) =>
    message.content.flatMap((part) =>
      part.type === 'text' && typeof part.text === 'string' ? [part.text] : [],
    ),
  );
}

describe('listMessagesByTurnLimit maxMessages cap', () => {
  it('user 回合数不足 turnLimit 时，maxMessages 返回最新 N 条且保持时间升序', () => {
    const messages = listMessagesByTurnLimit({
      sessionId: SESSION_ID,
      userId: USER_ID,
      turnLimit: 10,
      maxMessages: 4,
    });
    expect(messages).toHaveLength(4);
    // 仅检查 id 顺序无法识别内容；再通过 parts 读取文本验证是末尾 4 条。
    const withParts = listMessagesWithPartsByTurnLimit({
      sessionId: SESSION_ID,
      userId: USER_ID,
      turnLimit: 10,
      maxMessages: 4,
    });
    expect(withParts.map((message) => message.info.id)).toEqual(
      messages.map((message) => message.id),
    );
    const texts = messageTexts(
      withParts.map((message) => ({
        content: message.parts
          .filter((part) => part.type === 'text')
          .map((part) => ({ type: 'text', text: part.type === 'text' ? part.text : '' })),
      })),
    );
    expect(texts).toEqual(['u3', 'a3-1', 'a3-2', 'a3-3']);
  });

  it('turnLimit 命中边界时，maxMessages 在同一窗口内再取最新 N 条', () => {
    const messages = listMessagesByTurnLimit({
      sessionId: SESSION_ID,
      userId: USER_ID,
      turnLimit: 2,
      maxMessages: 3,
    });
    expect(messages).toHaveLength(3);
    // 第 2 轮边界之后是 u2..a3-3；取最新 3 条应为 a3-1, a3-2, a3-3。
    const withParts = listMessagesWithPartsByTurnLimit({
      sessionId: SESSION_ID,
      userId: USER_ID,
      turnLimit: 2,
      maxMessages: 3,
    });
    const texts = messageTexts(
      withParts.map((message) => ({
        content: message.parts
          .filter((part) => part.type === 'text')
          .map((part) => ({ type: 'text', text: part.type === 'text' ? part.text : '' })),
      })),
    );
    expect(texts).toEqual(['a3-1', 'a3-2', 'a3-3']);
  });

  it('不传 maxMessages 时保持既有语义：返回 turnLimit 窗口内全部消息', () => {
    expect(
      listMessagesByTurnLimit({ sessionId: SESSION_ID, userId: USER_ID, turnLimit: 10 }),
    ).toHaveLength(16);
    expect(
      listMessagesByTurnLimit({ sessionId: SESSION_ID, userId: USER_ID, turnLimit: 2 }),
    ).toHaveLength(11);
  });

  it('listSessionMessagesV2 透传 maxMessages', () => {
    const messages = listSessionMessagesV2({
      sessionId: SESSION_ID,
      userId: USER_ID,
      turnLimit: 10,
      maxMessages: 2,
    });
    expect(messageTexts(messages)).toEqual(['a3-2', 'a3-3']);
  });
});
