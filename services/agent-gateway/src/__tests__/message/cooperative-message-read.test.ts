import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Message } from '@openAwork/shared';
import { closeDb, connectDb, migrate, sqliteRun } from '../../infra/db.js';
import {
  appendSessionMessageV2,
  listSessionMessagesV2,
  listSessionMessagesV2Cooperative,
} from '../../message/message-v2-adapter.js';
import {
  listPartRowsByMessageIds,
  listPartRowsByMessageIdsCooperative,
} from '../../message/message-store-v2.js';
import type { MessageID } from '../../message/message-v2-schema.js';
import {
  slimMessagesForRecovery,
  slimMessagesForRecoveryCooperative,
} from '../../routes/session-route-helpers.js';

const previousDatabasePath = process.env['OPENAWORK_DATABASE_PATH'];
const USER_ID = 'user-coop-message-read';
const SESSION_ID = 'session-coop-message-read';

beforeAll(async () => {
  await closeDb();
  process.env['OPENAWORK_DATABASE_PATH'] = ':memory:';
  await connectDb();
  await migrate();
  sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    USER_ID,
    'coop-message-read@example.test',
    'test',
  ]);
  sqliteRun('INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, ?, ?)', [
    SESSION_ID,
    USER_ID,
    'coop-message-read',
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
  // 24 条带大正文的 assistant 消息（合计约 1.9MB）+ 3 条 user 消息：足够跨过
  // 多个 512KB part 读取批次与 16 条消息的转换批次，验证合作式读取的让出行为。
  const largeBody = 'x'.repeat(80_000);
  for (let turn = 1; turn <= 3; turn += 1) {
    append('user', `u${turn}`);
    for (let index = 1; index <= 8; index += 1) {
      append('assistant', `a${turn}-${index}-${largeBody}`);
    }
  }
});

afterAll(async () => {
  await closeDb();
  if (previousDatabasePath === undefined) delete process.env['OPENAWORK_DATABASE_PATH'];
  else process.env['OPENAWORK_DATABASE_PATH'] = previousDatabasePath;
});

describe('cooperative message reads', () => {
  it('listSessionMessagesV2Cooperative 与同步版逐字段一致（含 turnLimit / maxMessages / limit）', async () => {
    const variants = [{ turnLimit: 10 }, { turnLimit: 2, maxMessages: 5 }, { limit: 4 }] as const;
    for (const variant of variants) {
      const sync = listSessionMessagesV2({ sessionId: SESSION_ID, userId: USER_ID, ...variant });
      const cooperative = await listSessionMessagesV2Cooperative({
        sessionId: SESSION_ID,
        userId: USER_ID,
        ...variant,
      });
      expect(cooperative).toEqual(sync);
    }
  });

  it('listPartRowsByMessageIdsCooperative 与同步版顺序和内容一致', async () => {
    const messages = listSessionMessagesV2({ sessionId: SESSION_ID, userId: USER_ID });
    const messageIds = messages.map((message) => message.id) as MessageID[];
    const sync = listPartRowsByMessageIds(SESSION_ID, messageIds);
    const cooperative = await listPartRowsByMessageIdsCooperative(SESSION_ID, messageIds);
    expect(cooperative.map((row) => row.id)).toEqual(sync.map((row) => row.id));
    expect(cooperative).toEqual(sync);
  });

  it('读取大消息时会分块让出事件循环', async () => {
    let immediateRan = false;
    const pending = listSessionMessagesV2Cooperative({
      sessionId: SESSION_ID,
      userId: USER_ID,
      turnLimit: 10,
    });
    setImmediate(() => {
      immediateRan = true;
    });
    await pending;
    expect(immediateRan).toBe(true);
  });

  it('slimMessagesForRecoveryCooperative 与同步版一致，slim=false 时原样返回', async () => {
    const hugeOutput = 'y'.repeat(120_000);
    const messages: Message[] = [
      {
        id: 'm-tool',
        role: 'tool',
        createdAt: 1,
        content: [
          {
            type: 'tool_result',
            toolCallId: 'call-1',
            output: hugeOutput,
            rawOutput: hugeOutput,
            isError: false,
          },
        ],
      },
      {
        id: 'm-assistant',
        role: 'assistant',
        createdAt: 2,
        content: [{ type: 'text', text: 'plain' }],
      },
    ];
    const sync = slimMessagesForRecovery(messages, true);
    const cooperative = await slimMessagesForRecoveryCooperative(messages, true);
    expect(cooperative).toEqual(sync);
    expect(await slimMessagesForRecoveryCooperative(messages, false)).toBe(messages);
  });
});
