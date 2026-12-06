import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as db from '../../infra/db.js';
import { compactChannelConversation } from '../../channels/channel-sessions.js';
import {
  buildChannelSessionKey,
  findChannelSessionId,
} from '../../channels/channel-session-store.js';
import type { ChannelInstance } from '../../channels/types.js';

const USER_ID = 'compaction-boundary-user';
const CHAT_ID = 'compaction-boundary-chat';
const CHANNEL_ID = 'compaction-boundary-channel';
const SESSION_ID = 'compaction-boundary-session';

let previousDatabasePath: string | undefined;
let temporaryDatabaseDirectory = '';

function countSessions(): number {
  return db.sqliteGet<{ n: number }>('SELECT COUNT(*) AS n FROM sessions')?.n ?? 0;
}

function seedUser(): void {
  db.sqliteRun('DELETE FROM sessions WHERE user_id = ?', [USER_ID]);
  db.sqliteRun('DELETE FROM users WHERE id = ?', [USER_ID]);
  db.sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    USER_ID,
    `${USER_ID}@example.test`,
    'test',
  ]);
}

function seedChannelSession(): void {
  db.sqliteRun(
    'INSERT INTO sessions (id, user_id, title, messages_json, state_status, metadata_json) VALUES (?, ?, ?, ?, ?, ?)',
    [SESSION_ID, USER_ID, buildChannelSessionKey(CHANNEL_ID, CHAT_ID), '[]', 'idle', '{}'],
  );
}

const channel = { id: CHANNEL_ID, ownerUserId: USER_ID } as unknown as ChannelInstance;

beforeAll(async () => {
  previousDatabasePath = process.env['OPENAWORK_DATABASE_PATH'];
  temporaryDatabaseDirectory = await mkdtemp(join(tmpdir(), 'openawork-compaction-boundary-'));
  await db.closeDb();
  process.env['OPENAWORK_DATABASE_PATH'] = join(temporaryDatabaseDirectory, 'gateway.sqlite');
  await db.connectDb();
  await db.migrate();
});

beforeEach(seedUser);

afterAll(async () => {
  await db.closeDb();
  if (previousDatabasePath === undefined) {
    delete process.env['OPENAWORK_DATABASE_PATH'];
  } else {
    process.env['OPENAWORK_DATABASE_PATH'] = previousDatabasePath;
  }
  await rm(temporaryDatabaseDirectory, { force: true, recursive: true });
  await db.connectDb();
});

describe('压缩的主会话边界', () => {
  it('渠道 /compact 在没有既有会话时不创建会话', async () => {
    expect(countSessions()).toBe(0);
    expect(
      findChannelSessionId({
        sessionKey: buildChannelSessionKey(CHANNEL_ID, CHAT_ID),
        userId: USER_ID,
      }),
    ).toBeNull();

    const result = await compactChannelConversation({
      channel,
      chatId: CHAT_ID,
      replyLanguage: 'zh-CN',
    });

    // 回归主断言：压缩不得 INSERT 新 sessions 行。历史实现用 `upsertChannelSession`，
    // 没有会话时会建一条空会话 —— 表现为「点一次压缩就多出一个会话」，正是
    // 「压缩另起会话」的机制级成因。
    expect(countSessions()).toBe(0);
    expect(result.content).toContain('无会话');
  });

  it('已有会话时压缩只落在该会话内，不新增会话', async () => {
    seedChannelSession();
    expect(countSessions()).toBe(1);
    expect(
      findChannelSessionId({
        sessionKey: buildChannelSessionKey(CHANNEL_ID, CHAT_ID),
        userId: USER_ID,
      }),
    ).toBe(SESSION_ID);

    const result = await compactChannelConversation({
      channel,
      chatId: CHAT_ID,
      replyLanguage: 'zh-CN',
    });

    // 消息不足 6 条 → 早退为「暂不需要」，关键不变量仍是会话数不变。
    expect(countSessions()).toBe(1);
    expect(result.content).toContain('暂不需要');
  });

  it('findChannelSessionId 是只读查找，永不写入', () => {
    const before = countSessions();
    for (let i = 0; i < 3; i += 1) {
      expect(
        findChannelSessionId({
          sessionKey: buildChannelSessionKey(CHANNEL_ID, `missing-chat-${i}`),
          userId: USER_ID,
        }),
      ).toBeNull();
    }
    expect(countSessions()).toBe(before);
  });
});
