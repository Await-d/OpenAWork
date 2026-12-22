/**
 * 回归：web @bot 绑定守卫（P0 补强）。
 *
 * 锁五条不变量：
 * 1. 普通会话 `@BotName` 命中自有 active Bot 时写 metadata.botId / botPersona，本轮模型拿到人设；
 * 2. 渠道 / cron 来源托管会话（metadata.source）忽略 @mention，不能绕过渠道触发器与 ACL；
 * 3. 一条消息 @ 多个 Bot 直接 400 `bot_mention_multiple`，不产生部分绑定；
 * 4. 已绑定其他 Bot 的会话 @ 新 Bot 返回 409 `bot_mention_conflict`，不覆盖原绑定；
 * 5. 显式 mentionBotIds 不可用 → 404 `bot_unavailable`；无 who-can-ask 权限 → 403 `bot_denied`。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RunEvent } from '@openAwork/shared';
import { closeDb, connectDb, migrate, sqliteGet, sqliteRun } from '../../infra/db.js';
import {
  handleStreamRequest,
  loadSessionContext,
  streamRequestSchema,
} from '../../routes/stream.js';
import {
  createBot,
  getBotById,
  bindBotToSession,
  updateBotMemory,
  deleteBot,
  updateBot,
} from '../../bot/bot-store.js';
import {
  createSseBody,
  startHttpSseStub,
  type HttpSseStub,
} from '../compaction/task-5-http-stub.fixture.js';

const USER_ID = 'stream-bot-mention-user';
const SESSION_ID = 'stream-bot-mention-session';
const MODEL_ID = 'stream-bot-mention-model';
const PROVIDER_ID = 'stream-bot-mention-provider';

let upstream: HttpSseStub;
let previousAllowInsecureLocalhost: string | undefined;

function seedBase(): void {
  const now = new Date().toISOString();
  sqliteRun('DELETE FROM team_audit_logs');
  sqliteRun('DELETE FROM bot_who_can_ask');
  sqliteRun('DELETE FROM bot_triggers');
  sqliteRun('DELETE FROM bots');
  sqliteRun('DELETE FROM sessions WHERE id = ?', [SESSION_ID]);
  sqliteRun('DELETE FROM users WHERE id = ?', [USER_ID]);
  sqliteRun('INSERT INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    USER_ID,
    `${USER_ID}@test`,
    'x',
  ]);
  sqliteRun('INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, ?, ?)', [
    SESSION_ID,
    USER_ID,
    'bot mention stream',
    '{}',
  ]);
  sqliteRun(
    `INSERT INTO user_settings (user_id, key, value) VALUES (?, 'providers', ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    [
      USER_ID,
      JSON.stringify([
        {
          id: PROVIDER_ID,
          type: 'custom',
          name: 'bot mention stream local HTTP',
          enabled: true,
          baseUrl: upstream.baseUrl,
          apiKey: 'bot-mention-stream-key',
          defaultModels: [
            {
              id: MODEL_ID,
              label: 'bot mention stream model',
              enabled: true,
              contextWindow: 200_000,
              maxOutputTokens: 256,
              supportsTools: true,
            },
          ],
          createdAt: now,
          updatedAt: now,
        },
      ]),
    ],
  );
  sqliteRun(
    `INSERT INTO user_settings (user_id, key, value) VALUES (?, 'active_selection', ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    [
      USER_ID,
      JSON.stringify({
        chat: { providerId: PROVIDER_ID, modelId: MODEL_ID },
        fast: { providerId: PROVIDER_ID, modelId: MODEL_ID },
      }),
    ],
  );
}

function readSessionMetadata(): Record<string, unknown> {
  const row = sqliteGet<{ metadata_json: string | null }>(
    'SELECT metadata_json FROM sessions WHERE id = ?',
    [SESSION_ID],
  );
  return JSON.parse(row?.metadata_json ?? '{}') as Record<string, unknown>;
}

async function runTurn(input: {
  message: string;
  mentionBotIds?: string[];
  clientRequestId: string;
}): Promise<{ chunks: RunEvent[]; result: Awaited<ReturnType<typeof handleStreamRequest>> }> {
  const sessionContext = loadSessionContext(SESSION_ID, USER_ID);
  if (!sessionContext) throw new Error('会话上下文未能从 SQLite 重载');
  const chunks: RunEvent[] = [];
  const result = await handleStreamRequest({
    headers: {},
    ip: '127.0.0.1',
    method: 'POST',
    path: `/sessions/${SESSION_ID}/stream`,
    requestData: streamRequestSchema.parse({
      clientRequestId: input.clientRequestId,
      message: input.message,
      ...(input.mentionBotIds ? { mentionBotIds: input.mentionBotIds } : {}),
      model: MODEL_ID,
      providerId: PROVIDER_ID,
      maxTokens: 64,
      temperature: 0,
    }),
    sessionContext,
    sessionId: SESSION_ID,
    transport: 'SSE',
    user: { email: `${USER_ID}@test`, sub: USER_ID },
    writeChunk: (chunk: RunEvent) => {
      chunks.push(chunk);
    },
  });
  return { chunks, result };
}

function errorChunkCode(chunks: RunEvent[]): string | undefined {
  const errorChunk = chunks.find(
    (chunk): chunk is Extract<RunEvent, { type: 'error' }> => chunk.type === 'error',
  );
  return errorChunk?.code;
}

beforeAll(async () => {
  previousAllowInsecureLocalhost = process.env['OPENAWORK_ALLOW_INSECURE_LOCALHOST_PROVIDER'];
  process.env['OPENAWORK_ALLOW_INSECURE_LOCALHOST_PROVIDER'] = '1';
  await connectDb();
  await migrate();
  upstream = await startHttpSseStub();
});

beforeEach(() => {
  upstream.requests.length = 0;
  upstream.enqueue({
    body: createSseBody('收到，已处理。'),
    contentType: 'text/event-stream',
    status: 200,
  });
  seedBase();
});

afterAll(async () => {
  await upstream.close();
  await closeDb();
  if (previousAllowInsecureLocalhost === undefined) {
    delete process.env['OPENAWORK_ALLOW_INSECURE_LOCALHOST_PROVIDER'];
  } else {
    process.env['OPENAWORK_ALLOW_INSECURE_LOCALHOST_PROVIDER'] = previousAllowInsecureLocalhost;
  }
});

describe('web @bot 绑定守卫', { timeout: 30_000 }, () => {
  it('普通会话 @BotName 命中 active Bot 时写 metadata 并把 Bot 人设注入本轮', async () => {
    const bot = createBot(USER_ID, {
      name: '值班助手',
      purpose: '巡检构建',
      persona: '说话简洁',
      memory: '记住用户偏好中文',
    });
    const { chunks, result } = await runTurn({
      message: '@值班助手 帮我看下构建',
      clientRequestId: 'bot-mention-ok',
    });
    expect(result.statusCode).toBe(200);
    expect(errorChunkCode(chunks)).toBeUndefined();
    const metadata = readSessionMetadata();
    expect(metadata['botId']).toBe(bot.id);
    expect(metadata['botName']).toBe('值班助手');
    const persona = metadata['botPersona'] as { content?: string };
    expect(persona.content).toContain('记住用户偏好中文');
    expect(persona.content).toContain('巡检构建');
    expect(upstream.requests.length).toBe(1);
    expect(upstream.requests[0]).toContain('记住用户偏好中文');
    const audit = sqliteGet<{ count: number }>(
      "SELECT COUNT(*) AS count FROM team_audit_logs WHERE action = 'bot_ask' AND entity_id = ?",
      [bot.id],
    );
    expect(Number(audit?.count ?? 0)).toBeGreaterThanOrEqual(1);
  });

  it('渠道来源托管会话忽略 @mention，不能通过 stream 改绑 Bot', async () => {
    createBot(USER_ID, { name: '值班助手', memory: '渠道专用记忆' });
    sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
      JSON.stringify({ source: 'channel' }),
      SESSION_ID,
    ]);
    const { result } = await runTurn({
      message: '@值班助手 帮我看下',
      clientRequestId: 'bot-mention-channel',
    });
    expect(result.statusCode).toBe(200);
    const metadata = readSessionMetadata();
    expect(metadata['botId']).toBeUndefined();
    expect(metadata['botPersona']).toBeUndefined();
  });

  it('一条消息 @ 多个 Bot 返回 400 bot_mention_multiple，不产生部分绑定', async () => {
    const first = createBot(USER_ID, { name: '值班助手' });
    createBot(USER_ID, { name: '巡检助手' });
    const { chunks, result } = await runTurn({
      message: '@值班助手 @巡检助手 你们一起看下',
      clientRequestId: 'bot-mention-multiple',
    });
    expect(result.statusCode).toBe(400);
    expect(result.errorCode).toBe('bot_mention_multiple');
    expect(errorChunkCode(chunks)).toBe('bot_mention_multiple');
    expect(readSessionMetadata()['botId']).toBeUndefined();
    expect(upstream.requests.length).toBe(0);
    expect(getBotById(USER_ID, first.id)?.id).toBe(first.id);
  });

  it('已绑定其他 Bot 的会话 @ 新 Bot 返回 409 bot_mention_conflict', async () => {
    const bound = createBot(USER_ID, { name: '旧助手' });
    createBot(USER_ID, { name: '新助手' });
    sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
      JSON.stringify({ botId: bound.id, botName: bound.name }),
      SESSION_ID,
    ]);
    const { chunks, result } = await runTurn({
      message: '@新助手 你好',
      clientRequestId: 'bot-mention-conflict',
    });
    expect(result.statusCode).toBe(409);
    expect(result.errorCode).toBe('bot_mention_conflict');
    expect(errorChunkCode(chunks)).toBe('bot_mention_conflict');
    expect(readSessionMetadata()['botId']).toBe(bound.id);
    expect(upstream.requests.length).toBe(0);
  });

  it('显式 mentionBotIds 不可用返回 404；无 who-can-ask 权限返回 403', async () => {
    const unavailable = await runTurn({
      message: '你好',
      mentionBotIds: ['missing-bot-id'],
      clientRequestId: 'bot-mention-unavailable',
    });
    expect(unavailable.result.statusCode).toBe(404);
    expect(unavailable.result.errorCode).toBe('bot_unavailable');

    const restricted = createBot(USER_ID, {
      name: '受限助手',
      whoCanAsk: [{ subjectType: 'user', subjectId: 'someone-else' }],
    });
    const denied = await runTurn({
      message: '@受限助手 你好',
      clientRequestId: 'bot-mention-denied',
    });
    expect(denied.result.statusCode).toBe(403);
    expect(denied.result.errorCode).toBe('bot_denied');
    expect(errorChunkCode(denied.chunks)).toBe('bot_denied');
    expect(readSessionMetadata()['botId']).toBeUndefined();
    const audit = sqliteGet<{ count: number }>(
      "SELECT COUNT(*) AS count FROM team_audit_logs WHERE action = 'bot_denied' AND entity_id = ?",
      [restricted.id],
    );
    expect(Number(audit?.count ?? 0)).toBe(1);
  });

  it('Bot 改名 / 更新记忆 / 删除会同步或清理已绑定会话 metadata', () => {
    const bot = createBot(USER_ID, {
      name: '值班助手',
      memory: '旧记忆',
      agentId: 'agent-1',
      providerId: 'provider-1',
      workspaceRoot: '/tmp/ws-a',
    });
    sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
      JSON.stringify({ source: 'web-home' }),
      SESSION_ID,
    ]);
    bindBotToSession({ bot, sessionId: SESSION_ID, userId: USER_ID });
    expect(readSessionMetadata()['botName']).toBe('值班助手');

    const renamed = updateBot(USER_ID, bot.id, { name: '新值班', memory: '新记忆' });
    expect(renamed).not.toBeNull();
    expect(readSessionMetadata()['botName']).toBe('新值班');
    expect((readSessionMetadata()['botPersona'] as { content?: string }).content).toContain(
      '新记忆',
    );

    updateBotMemory(USER_ID, bot.id, '更新后的记忆');
    expect((readSessionMetadata()['botPersona'] as { content?: string }).content).toContain(
      '更新后的记忆',
    );

    deleteBot(USER_ID, bot.id);
    const metadata = readSessionMetadata();
    expect(metadata['botId']).toBeUndefined();
    expect(metadata['botPersona']).toBeUndefined();
    expect(metadata['channelPersona']).toBeUndefined();
    expect(metadata['agentId']).toBeUndefined();
    expect(metadata['workingDirectory']).toBeUndefined();
  });

  it('bindBotToSession 切换 Bot 时清空上一个 Bot 残留的路由字段，首次绑定保留会话自有配置', () => {
    const first = createBot(USER_ID, {
      name: '带配置',
      agentId: 'agent-1',
      providerId: 'provider-1',
      workspaceRoot: '/tmp/ws-a',
    });
    const second = createBot(USER_ID, { name: '无配置' });
    // 普通会话自带工作目录 / agent 时，首次 @ 一个未配置这些字段的 Bot 不应被清空。
    sqliteRun('UPDATE sessions SET metadata_json = ? WHERE id = ?', [
      JSON.stringify({ workingDirectory: '/tmp/user-ws', agentId: 'user-agent' }),
      SESSION_ID,
    ]);
    bindBotToSession({ bot: second, sessionId: SESSION_ID, userId: USER_ID });
    const firstBindMetadata = readSessionMetadata();
    expect(firstBindMetadata['workingDirectory']).toBe('/tmp/user-ws');
    expect(firstBindMetadata['agentId']).toBe('user-agent');

    bindBotToSession({ bot: first, sessionId: SESSION_ID, userId: USER_ID });
    expect(readSessionMetadata()['agentId']).toBe('agent-1');
    bindBotToSession({ bot: second, sessionId: SESSION_ID, userId: USER_ID });
    const metadata = readSessionMetadata();
    expect(metadata['botId']).toBe(second.id);
    expect(metadata['agentId']).toBeUndefined();
    expect(metadata['providerId']).toBeUndefined();
    expect(metadata['workingDirectory']).toBeUndefined();
  });
});
