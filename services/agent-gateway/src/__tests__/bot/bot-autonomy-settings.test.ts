import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as BotStoreModule from '../../bot/bot-store.js';
import type * as BotAutonomySettingsModule from '../../bot/bot-autonomy-settings.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-bot-settings-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'bot-settings-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;

const USER_ID = 'u-bot-settings';
const OTHER_USER_ID = 'u-bot-settings-other';

let dbModule: typeof DbModule;
let botStore: typeof BotStoreModule;
let settings: typeof BotAutonomySettingsModule;

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  botStore = await import('../../bot/bot-store.js');
  settings = await import('../../bot/bot-autonomy-settings.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM bot_autonomy_settings');
  dbModule.sqliteRun('DELETE FROM bot_memory_revisions');
  dbModule.sqliteRun('DELETE FROM bot_who_can_ask');
  dbModule.sqliteRun('DELETE FROM bot_triggers');
  dbModule.sqliteRun('DELETE FROM bots');
  dbModule.sqliteRun('DELETE FROM team_audit_logs');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'bot-settings@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'bot-settings-other@example.com',
  ]);
});

afterAll(async () => {
  await dbModule.closeDb();
});

function createBot(status: 'active' | 'paused' | 'archived' = 'active') {
  return botStore.createBot(USER_ID, { name: '自治助手', status });
}

describe('bot-autonomy-settings', () => {
  it('默认关闭且使用默认间隔', () => {
    const bot = createBot();
    const current = settings.getBotAutonomySettings(USER_ID, bot.id);
    expect(current).toMatchObject({
      botId: bot.id,
      ownerUserId: USER_ID,
      memoryUpkeepEnabled: false,
      memoryUpkeepIntervalMs: settings.DEFAULT_MEMORY_UPKEEP_INTERVAL_MS,
      lookAroundEnabled: false,
      lookAroundIntervalMs: settings.DEFAULT_LOOK_AROUND_INTERVAL_MS,
      lastMemoryUpkeepAt: null,
      lastLookAroundAt: null,
    });
  });

  it('upsert 局部更新并持久化，写入 bot_config 审计', () => {
    const bot = createBot();
    const first = settings.upsertBotAutonomySettings(USER_ID, bot.id, {
      memoryUpkeepEnabled: true,
      memoryUpkeepIntervalMs: 120_000,
    });
    expect(first.memoryUpkeepEnabled).toBe(true);
    expect(first.memoryUpkeepIntervalMs).toBe(120_000);
    expect(first.lookAroundEnabled).toBe(false);

    const second = settings.upsertBotAutonomySettings(USER_ID, bot.id, {
      lookAroundEnabled: true,
      lookAroundIntervalMs: 300_000,
    });
    expect(second.memoryUpkeepEnabled).toBe(true);
    expect(second.memoryUpkeepIntervalMs).toBe(120_000);
    expect(second.lookAroundEnabled).toBe(true);
    expect(second.lookAroundIntervalMs).toBe(300_000);

    const audits = dbModule.sqliteAll<{ action: string }>(
      `SELECT action FROM team_audit_logs
        WHERE entity_id = ? AND summary LIKE '更新 Bot 自治配置%'`,
      [bot.id],
    );
    expect(audits.filter((row) => row.action === 'bot_config')).toHaveLength(2);
  });

  it('非法间隔与非归属 Bot 分别抛 bot_autonomy_invalid_interval / bot_not_found', () => {
    const bot = createBot();
    expect(() =>
      settings.upsertBotAutonomySettings(USER_ID, bot.id, { memoryUpkeepIntervalMs: 1_000 }),
    ).toThrow(settings.BotAutonomySettingsError);
    try {
      settings.upsertBotAutonomySettings(USER_ID, bot.id, {
        lookAroundIntervalMs: settings.BOT_AUTONOMY_MAX_INTERVAL_MS + 1,
      });
      throw new Error('expected to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(settings.BotAutonomySettingsError);
      expect((error as InstanceType<typeof settings.BotAutonomySettingsError>).code).toBe(
        'bot_autonomy_invalid_interval',
      );
    }
    try {
      settings.upsertBotAutonomySettings(OTHER_USER_ID, bot.id, { memoryUpkeepEnabled: true });
      throw new Error('expected to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(settings.BotAutonomySettingsError);
      expect((error as InstanceType<typeof settings.BotAutonomySettingsError>).code).toBe(
        'bot_not_found',
      );
    }
  });

  it('listDueBotAutonomyRuns 只返回已开启且到期的 active Bot', () => {
    const enabledBot = createBot();
    const pausedBot = createBot('paused');
    const disabledBot = createBot();
    settings.upsertBotAutonomySettings(USER_ID, enabledBot.id, {
      memoryUpkeepEnabled: true,
      memoryUpkeepIntervalMs: 60_000,
    });
    settings.upsertBotAutonomySettings(USER_ID, pausedBot.id, {
      memoryUpkeepEnabled: true,
      memoryUpkeepIntervalMs: 60_000,
    });
    // disabledBot 没有任何设置行。
    void disabledBot;

    const now = Date.UTC(2026, 0, 1, 0, 0, 0);
    expect(settings.listDueBotAutonomyRuns(now)).toEqual([
      { ownerUserId: USER_ID, botId: enabledBot.id, kind: 'memory_upkeep' },
    ]);

    // 记录刚跑过 → 未到间隔不再到期；超过间隔后再次到期。
    settings.markBotAutonomyRun(
      USER_ID,
      enabledBot.id,
      'memory_upkeep',
      new Date(now).toISOString(),
    );
    expect(settings.listDueBotAutonomyRuns(now + 30_000)).toEqual([]);
    expect(settings.listDueBotAutonomyRuns(now + 60_000)).toEqual([
      { ownerUserId: USER_ID, botId: enabledBot.id, kind: 'memory_upkeep' },
    ]);

    // 同时开启 look-around 后两类任务各自独立判断到期。
    settings.upsertBotAutonomySettings(USER_ID, enabledBot.id, {
      lookAroundEnabled: true,
      lookAroundIntervalMs: 60_000,
    });
    expect(settings.listDueBotAutonomyRuns(now + 60_000)).toEqual([
      { ownerUserId: USER_ID, botId: enabledBot.id, kind: 'memory_upkeep' },
      { ownerUserId: USER_ID, botId: enabledBot.id, kind: 'look_around' },
    ]);
  });
});
