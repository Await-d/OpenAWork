import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as BotRequestStoreModule from '../../bot/bot-request-store.js';
import type * as BotStoreModule from '../../bot/bot-store.js';
import type * as DbModule from '../../infra/db.js';

const dataDir = mkdtempSync(join(tmpdir(), 'openawork-bot-requests-'));
const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-bot-requests-ws-'));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'bot-requests-store-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

const USER_ID = 'u-bot-requests';
const OTHER_USER_ID = 'u-bot-requests-other';

let dbModule: typeof DbModule;
let botStore: typeof BotStoreModule;
let store: typeof BotRequestStoreModule;

function createTestBot(ownerUserId: string, name: string) {
  return botStore.createBot(ownerUserId, { name });
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  botStore = await import('../../bot/bot-store.js');
  store = await import('../../bot/bot-request-store.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM bot_requests');
  dbModule.sqliteRun('DELETE FROM bot_who_can_ask');
  dbModule.sqliteRun('DELETE FROM bot_triggers');
  dbModule.sqliteRun('DELETE FROM bots');
  dbModule.sqliteRun('DELETE FROM sessions');
  dbModule.sqliteRun('DELETE FROM team_audit_logs');
  dbModule.sqliteRun('DELETE FROM users');
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'bot-requests@example.com',
  ]);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OTHER_USER_ID,
    'bot-requests-other@example.com',
  ]);
  dbModule.sqliteRun(
    "INSERT INTO sessions (id, user_id, title, metadata_json, state_status) VALUES ('sess-origin', ?, 'origin', '{}', 'idle')",
    [USER_ID],
  );
  store.setBotRequestRunnerForTesting(null);
});

afterEach(() => {
  store.setBotRequestRunnerForTesting(null);
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('bot-request-store', () => {
  it('question 唤醒接收方（注入 runner，不触发 LLM）并创建带请求上下文的 Bot 会话', () => {
    const fromBot = createTestBot(USER_ID, '值班助手');
    const toBot = createTestBot(USER_ID, '巡检助手');
    const runnerCalls: BotRequestStoreModule.BotRequestRunInput[] = [];

    const result = store.createBotRequest({
      ownerUserId: USER_ID,
      fromBotId: fromBot.id,
      toBotId: toBot.id,
      kind: 'question',
      subject: '检查构建',
      body: '请检查最新构建状态',
      fromSessionId: 'sess-origin',
      runner: (input) => {
        runnerCalls.push(input);
      },
    });

    expect(result.duplicate).toBe(false);
    expect(result.request).toMatchObject({
      fromBotId: fromBot.id,
      toBotId: toBot.id,
      fromBotName: '值班助手',
      toBotName: '巡检助手',
      kind: 'question',
      subject: '检查构建',
      body: '请检查最新构建状态',
      status: 'pending',
      chainDepth: 1,
      fromSessionId: 'sess-origin',
    });
    expect(result.request.id).toBeTruthy();

    expect(runnerCalls).toHaveLength(1);
    const run = runnerCalls[0]!;
    expect(run.userId).toBe(USER_ID);
    expect(run.requestData['clientRequestId']).toBe(`bot-request:${result.request.id}`);
    const message = String(run.requestData['message']);
    expect(message).toContain(`[bot_request:${result.request.id}]`);
    expect(message).toContain('from=@值班助手');
    expect(message).toContain('kind=question');
    expect(message).toContain('请检查最新构建状态');
    expect(message).toContain('bot_reply');

    const sessionRow = dbModule.sqliteGet<{ metadata_json: string }>(
      'SELECT metadata_json FROM sessions WHERE id = ?',
      [run.sessionId],
    );
    expect(sessionRow).toBeTruthy();
    const metadata = JSON.parse(sessionRow?.metadata_json ?? '{}') as Record<string, unknown>;
    expect(metadata['botId']).toBe(toBot.id);
    expect(metadata['botRequestId']).toBe(result.request.id);

    const audit = dbModule.sqliteGet<{ action: string }>(
      "SELECT action FROM team_audit_logs WHERE action = 'bot_request_sent' AND entity_id = ? LIMIT 1",
      [result.request.id],
    );
    expect(audit?.action).toBe('bot_request_sent');
  });

  it('handoff 也会唤醒接收方；status 只落库不唤醒', () => {
    const fromBot = createTestBot(USER_ID, '值班助手');
    const toBot = createTestBot(USER_ID, '巡检助手');
    const runnerCalls: BotRequestStoreModule.BotRequestRunInput[] = [];
    const runner = (input: BotRequestStoreModule.BotRequestRunInput) => {
      runnerCalls.push(input);
    };

    const handoff = store.createBotRequest({
      ownerUserId: USER_ID,
      fromBotId: fromBot.id,
      toBotId: toBot.id,
      kind: 'handoff',
      subject: '移交任务',
      body: '请接手',
      runner,
    });
    expect(handoff.request.kind).toBe('handoff');
    expect(runnerCalls).toHaveLength(1);

    const status = store.createBotRequest({
      ownerUserId: USER_ID,
      fromBotId: fromBot.id,
      toBotId: toBot.id,
      kind: 'status',
      subject: '进度同步',
      body: '已处理完毕',
      runner,
    });
    expect(status.request.kind).toBe('status');
    // status 不唤醒：runner 仍只有 handoff 那一次调用。
    expect(runnerCalls).toHaveLength(1);

    const statusSessions = dbModule.sqliteGet<{ count: number }>(
      "SELECT COUNT(*) AS count FROM sessions WHERE json_extract(metadata_json, '$.botRequestId') = ?",
      [status.request.id],
    );
    expect(statusSessions?.count).toBe(0);
  });

  it('相同 dedupe_key 的 pending 请求返回 duplicate 且不重复唤醒', () => {
    const fromBot = createTestBot(USER_ID, '值班助手');
    const toBot = createTestBot(USER_ID, '巡检助手');
    const runnerCalls: BotRequestStoreModule.BotRequestRunInput[] = [];
    const runner = (input: BotRequestStoreModule.BotRequestRunInput) => {
      runnerCalls.push(input);
    };
    const base = {
      ownerUserId: USER_ID,
      fromBotId: fromBot.id,
      toBotId: toBot.id,
      kind: 'question' as const,
      subject: '重复主题',
      body: '重复正文',
      fromSessionId: 'sess-origin',
      runner,
    };

    const first = store.createBotRequest(base);
    const second = store.createBotRequest(base);

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.request.id).toBe(first.request.id);
    expect(runnerCalls).toHaveLength(1);

    const count = dbModule.sqliteGet<{ count: number }>(
      'SELECT COUNT(*) AS count FROM bot_requests',
    );
    expect(count?.count).toBe(1);
  });

  it('链深上限 4：第 4 层允许，第 5 层拒绝 bot_request_depth_exceeded', () => {
    const fromBot = createTestBot(USER_ID, '值班助手');
    const toBot = createTestBot(USER_ID, '巡检助手');

    let parentRequestId: string | undefined;
    let depth4Id = '';
    for (let depth = 1; depth <= 4; depth += 1) {
      // 真实调用链：每一层的发件方是上一层请求的接收方（A→B→A→B→A）。
      const layerFromBot = depth % 2 === 1 ? fromBot : toBot;
      const layerToBot = depth % 2 === 1 ? toBot : fromBot;
      const result = store.createBotRequest({
        ownerUserId: USER_ID,
        fromBotId: layerFromBot.id,
        toBotId: layerToBot.id,
        kind: 'question',
        subject: `链深 ${depth}`,
        body: `第 ${depth} 层`,
        skipWakeup: true,
        ...(parentRequestId ? { parentRequestId } : {}),
      });
      expect(result.request.chainDepth).toBe(depth);
      parentRequestId = result.request.id;
      if (depth === 4) depth4Id = result.request.id;
    }

    let caught: unknown;
    try {
      store.createBotRequest({
        ownerUserId: USER_ID,
        fromBotId: fromBot.id,
        toBotId: toBot.id,
        kind: 'question',
        subject: '链深 5',
        body: '第 5 层',
        parentRequestId: depth4Id,
        skipWakeup: true,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(store.BotRequestError);
    expect((caught as InstanceType<typeof store.BotRequestError>).code).toBe(
      'bot_request_depth_exceeded',
    );
  });

  it('只记录首次 outcome：仅接收方 Bot 可回复，后续回复不覆盖答案', () => {
    const fromBot = createTestBot(USER_ID, '值班助手');
    const toBot = createTestBot(USER_ID, '巡检助手');
    const { request } = store.createBotRequest({
      ownerUserId: USER_ID,
      fromBotId: fromBot.id,
      toBotId: toBot.id,
      kind: 'question',
      subject: '首次回复',
      body: '请回复',
      skipWakeup: true,
    });

    const first = store.answerBotRequest({
      ownerUserId: USER_ID,
      botId: toBot.id,
      requestId: request.id,
      body: '第一次回复',
    });
    expect(first.alreadyAnswered).toBe(false);
    expect(first.request.status).toBe('answered');
    expect(first.request.answer).toBe('第一次回复');
    expect(first.request.answeredAt).toBeTruthy();

    const second = store.answerBotRequest({
      ownerUserId: USER_ID,
      botId: toBot.id,
      requestId: request.id,
      body: '第二次回复',
    });
    expect(second.alreadyAnswered).toBe(true);
    expect(second.request.answer).toBe('第一次回复');

    expect(() =>
      store.answerBotRequest({
        ownerUserId: USER_ID,
        botId: fromBot.id,
        requestId: request.id,
        body: '非接收方回复',
      }),
    ).toThrowError(/接收方/);

    const answeredAuditCount = dbModule.sqliteGet<{ count: number }>(
      "SELECT COUNT(*) AS count FROM team_audit_logs WHERE action = 'bot_request_answered' AND entity_id = ?",
      [request.id],
    );
    expect(answeredAuditCount?.count).toBe(1);
  });

  it('TTL 惰性过期：pending 超过 24h 转 expired，过期后不覆盖且不再 dedupe', () => {
    const fromBot = createTestBot(USER_ID, '值班助手');
    const toBot = createTestBot(USER_ID, '巡检助手');
    const base = {
      ownerUserId: USER_ID,
      fromBotId: fromBot.id,
      toBotId: toBot.id,
      kind: 'question' as const,
      subject: '过期主题',
      body: '过期正文',
      fromSessionId: 'sess-origin',
      skipWakeup: true,
    };
    const { request } = store.createBotRequest(base);
    dbModule.sqliteRun(
      "UPDATE bot_requests SET created_at = datetime('now', '-25 hours') WHERE id = ?",
      [request.id],
    );

    const inbox = store.listBotRequests({
      ownerUserId: USER_ID,
      botId: toBot.id,
      direction: 'inbox',
    });
    expect(inbox).toHaveLength(1);
    expect(inbox[0]?.status).toBe('expired');

    const lateReply = store.answerBotRequest({
      ownerUserId: USER_ID,
      botId: toBot.id,
      requestId: request.id,
      body: '迟到回复',
    });
    expect(lateReply.alreadyAnswered).toBe(true);
    expect(lateReply.request.status).toBe('expired');
    expect(lateReply.request.answer).toBeNull();

    const again = store.createBotRequest(base);
    expect(again.duplicate).toBe(false);
    expect(again.request.id).not.toBe(request.id);
  });

  it('跨 owner 拒绝并写 denied 审计；目标不存在报 not_found', () => {
    const fromBot = createTestBot(USER_ID, '值班助手');
    const foreignBot = createTestBot(OTHER_USER_ID, '外部助手');

    let denied: unknown;
    try {
      store.createBotRequest({
        ownerUserId: USER_ID,
        fromBotId: fromBot.id,
        toBotId: foreignBot.id,
        kind: 'status',
        subject: '跨账号',
        body: '不应允许',
      });
    } catch (error) {
      denied = error;
    }
    expect(denied).toBeInstanceOf(store.BotRequestError);
    expect((denied as InstanceType<typeof store.BotRequestError>).code).toBe('bot_request_denied');
    const deniedAudit = dbModule.sqliteGet<{ action: string }>(
      "SELECT action FROM team_audit_logs WHERE action = 'bot_request_denied' LIMIT 1",
    );
    expect(deniedAudit?.action).toBe('bot_request_denied');

    let notFound: unknown;
    try {
      store.createBotRequest({
        ownerUserId: USER_ID,
        fromBotId: fromBot.id,
        toBotId: 'missing-bot',
        kind: 'status',
        subject: '不存在',
        body: '不存在',
      });
    } catch (error) {
      notFound = error;
    }
    expect(notFound).toBeInstanceOf(store.BotRequestError);
    expect((notFound as InstanceType<typeof store.BotRequestError>).code).toBe(
      'bot_request_not_found',
    );
  });

  it('拒绝非 active / 自请求 / 伪造父请求；唤醒失败标记 expired', async () => {
    const active = createTestBot(USER_ID, '甲');
    const paused = createTestBot(USER_ID, '乙');
    const third = createTestBot(USER_ID, '丙');
    botStore.updateBot(USER_ID, paused.id, { status: 'paused' });

    const expectDenied = (fn: () => unknown): void => {
      let caught: unknown;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(store.BotRequestError);
      expect((caught as InstanceType<typeof store.BotRequestError>).code).toBe(
        'bot_request_denied',
      );
    };

    // 目标 paused
    expectDenied(() =>
      store.createBotRequest({
        ownerUserId: USER_ID,
        fromBotId: active.id,
        toBotId: paused.id,
        kind: 'status',
        subject: '不可用目标',
        body: 'x',
        skipWakeup: true,
      }),
    );
    // 自请求
    expectDenied(() =>
      store.createBotRequest({
        ownerUserId: USER_ID,
        fromBotId: active.id,
        toBotId: active.id,
        kind: 'question',
        subject: '问自己',
        body: 'x',
        skipWakeup: true,
      }),
    );
    // 父请求接收方不是当前发件 Bot（甲→丙，却由甲继续以它为父）
    const parent = store.createBotRequest({
      ownerUserId: USER_ID,
      fromBotId: active.id,
      toBotId: third.id,
      kind: 'question',
      subject: '甲问丙',
      body: 'x',
      skipWakeup: true,
    }).request;
    expectDenied(() =>
      store.createBotRequest({
        ownerUserId: USER_ID,
        fromBotId: active.id,
        toBotId: paused.id,
        kind: 'question',
        subject: '伪造链',
        body: 'x',
        parentRequestId: parent.id,
        skipWakeup: true,
      }),
    );

    // 唤醒失败：请求不长期悬在 pending
    const failing = store.createBotRequest({
      ownerUserId: USER_ID,
      fromBotId: active.id,
      toBotId: third.id,
      kind: 'question',
      subject: '唤醒失败',
      body: 'x',
      runner: async () => {
        throw new Error('runner boom');
      },
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(
      store.getBotRequest({ ownerUserId: USER_ID, requestId: failing.request.id })?.status,
    ).toBe('expired');
  });
});
