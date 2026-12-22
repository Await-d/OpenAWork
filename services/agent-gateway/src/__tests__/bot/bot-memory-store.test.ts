import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as BotStoreModule from '../../bot/bot-store.js';
import type * as BotMemoryStoreModule from '../../bot/bot-memory-store.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-bot-memory-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'bot-memory-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;

const USER_ID = 'u-bot-memory';
const OTHER_USER_ID = 'u-bot-memory-other';

let dbModule: typeof DbModule;
let botStore: typeof BotStoreModule;
let memoryStore: typeof BotMemoryStoreModule;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  botStore = await import('../../bot/bot-store.js');
  memoryStore = await import('../../bot/bot-memory-store.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM bot_memory_revisions');
  dbModule.sqliteRun('DELETE FROM bot_who_can_ask');
  dbModule.sqliteRun('DELETE FROM bot_triggers');
  dbModule.sqliteRun('DELETE FROM bots');
  dbModule.sqliteRun('DELETE FROM team_audit_logs');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'bot-memory@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'bot-memory-other@example.com',
  ]);
});

afterAll(async () => {
  await dbModule.closeDb();
});

function createBot(memory = '初始记忆'): string {
  const bot = botStore.createBot(USER_ID, { name: '记忆助手', memory });
  return bot.id;
}

describe('bot-memory-store', () => {
  it('保存 / 列出 / 读取记忆历史，并按创建时间倒序', async () => {
    const botId = createBot('v1');
    const first = memoryStore.saveBotMemoryRevision({
      ownerUserId: USER_ID,
      botId,
      memory: 'v1',
      reason: '第一次快照',
    });
    expect(first).toMatchObject({ botId, memory: 'v1', reason: '第一次快照' });

    const second = memoryStore.saveBotMemoryRevision({
      ownerUserId: USER_ID,
      botId,
      memory: 'v2',
      reason: '第二次快照',
    });
    expect(second).not.toBeNull();

    const listed = memoryStore.listBotMemoryRevisions({ ownerUserId: USER_ID, botId, limit: 10 });
    expect(listed.map((item) => item.memory)).toEqual(['v2', 'v1']);
    expect(listed[0]?.reason).toBe('第二次快照');

    const fetched = memoryStore.getBotMemoryRevision({
      ownerUserId: USER_ID,
      botId,
      revisionId: first!.id,
    });
    expect(fetched?.memory).toBe('v1');

    // limit 上限 100、非法值被收敛
    expect(
      memoryStore.listBotMemoryRevisions({ ownerUserId: USER_ID, botId, limit: 0 }),
    ).toHaveLength(1);
  });

  it('恢复到历史版本并写入 bot_config 审计；不存在版本报错', () => {
    const botId = createBot('当前记忆');
    const revision = memoryStore.saveBotMemoryRevision({
      ownerUserId: USER_ID,
      botId,
      memory: '旧记忆',
      reason: '整理前快照',
    });
    botStore.updateBotMemory(USER_ID, botId, '新记忆');

    const restored = memoryStore.restoreBotMemoryRevision({
      ownerUserId: USER_ID,
      botId,
      revisionId: revision!.id,
    });
    expect(restored?.memory).toBe('旧记忆');
    expect(botStore.getBotById(USER_ID, botId)?.memory).toBe('旧记忆');

    const audit = dbModule.sqliteGet<{ count: number }>(
      `SELECT COUNT(*) AS count FROM team_audit_logs
        WHERE user_id = ? AND entity_type = 'bot' AND entity_id = ? AND action = 'bot_config'`,
      [USER_ID, botId],
    );
    expect(Number(audit?.count ?? 0)).toBeGreaterThan(0);

    expect(() =>
      memoryStore.restoreBotMemoryRevision({
        ownerUserId: USER_ID,
        botId,
        revisionId: 'missing-revision',
      }),
    ).toThrowError(expect.objectContaining({ code: 'bot_memory_revision_not_found' }));
  });

  it('按 owner 隔离：非归属不可保存 / 列出 / 读取 / 恢复', () => {
    const botId = createBot('v1');
    const saved = memoryStore.saveBotMemoryRevision({
      ownerUserId: USER_ID,
      botId,
      memory: 'v1',
      reason: '快照',
    });
    expect(saved).not.toBeNull();

    expect(
      memoryStore.saveBotMemoryRevision({
        ownerUserId: OTHER_USER_ID,
        botId,
        memory: 'hack',
        reason: '越权',
      }),
    ).toBeNull();
    expect(memoryStore.listBotMemoryRevisions({ ownerUserId: OTHER_USER_ID, botId })).toEqual([]);
    expect(
      memoryStore.getBotMemoryRevision({
        ownerUserId: OTHER_USER_ID,
        botId,
        revisionId: saved!.id,
      }),
    ).toBeNull();
    expect(
      memoryStore.restoreBotMemoryRevision({
        ownerUserId: OTHER_USER_ID,
        botId,
        revisionId: saved!.id,
      }),
    ).toBeNull();
    expect(botStore.getBotById(USER_ID, botId)?.memory).toBe('v1');
  });

  it('恢复历史版本前先保存当前记忆快照，保证恢复本身可 Undo', () => {
    const botId = createBot('当前记忆');
    const revision = memoryStore.saveBotMemoryRevision({
      ownerUserId: USER_ID,
      botId,
      memory: '旧记忆',
      reason: '整理前快照',
    });
    botStore.updateBotMemory(USER_ID, botId, '新记忆');

    memoryStore.restoreBotMemoryRevision({
      ownerUserId: USER_ID,
      botId,
      revisionId: revision!.id,
    });
    expect(botStore.getBotById(USER_ID, botId)?.memory).toBe('旧记忆');

    const revisions = memoryStore.listBotMemoryRevisions({ ownerUserId: USER_ID, botId });
    const snapshot = revisions.find((item) => item.memory === '新记忆');
    expect(snapshot).toBeTruthy();
    expect(snapshot?.reason).toContain('恢复前快照');

    // 用恢复前快照再恢复，能回到「新记忆」
    memoryStore.restoreBotMemoryRevision({
      ownerUserId: USER_ID,
      botId,
      revisionId: snapshot!.id,
    });
    expect(botStore.getBotById(USER_ID, botId)?.memory).toBe('新记忆');
  });

  it('记忆长度超过 100000 字符时拒绝保存', () => {
    const botId = createBot('v1');
    expect(() =>
      memoryStore.saveBotMemoryRevision({
        ownerUserId: USER_ID,
        botId,
        memory: 'x'.repeat(100_001),
        reason: '过长',
      }),
    ).toThrowError(expect.objectContaining({ code: 'bot_memory_too_long' }));
  });
});
