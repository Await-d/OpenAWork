/**
 * `GET /sessions/:sessionId/compaction-transcript` 路由测试。
 *
 * 重点在四条容易写错、且错了不会报错的边界：
 *   1. **必须读到被压缩掉的消息**——走任何投影（`filterCompacted`）都会得到「没有压缩」；
 *   2. **marker 的编解码参数必须与写入侧一致**——差一个字就静默返回空结果；
 *   3. **markdown 出口必须 `attachment`**——摘要是模型生成的任意文本，不能当页面渲染；
 *   4. **归属不符必须是 404**——403 会让会话 id 变成可探测的。
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as MessageModule from '../../message/message-v2-adapter.js';
import type * as TranscriptRoutesModule from '../../routes/session-compaction-transcript.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'compaction-transcript-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

const OWNER_ID = 'u-transcript-owner';
const OTHER_ID = 'u-transcript-other';
const SESSION_ID = 'sess-transcript-1';

let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let sessionCompactionTranscriptRoutes: typeof TranscriptRoutesModule.sessionCompactionTranscriptRoutes;
let dbModule: typeof DbModule;
let appendSessionMessageV2: typeof MessageModule.appendSessionMessageV2;
let appendCompactionMarkerMessageV2: typeof MessageModule.appendCompactionMarkerMessageV2;

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(sessionCompactionTranscriptRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance, userId = OWNER_ID): string {
  return `Bearer ${app.jwt.sign({ sub: userId, email: `${userId}@example.com` })}`;
}

function seedUser(userId: string): void {
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    userId,
    `${userId}@example.com`,
  ]);
}

function seedSession(): void {
  dbModule.sqliteRun('INSERT INTO sessions (id, user_id) VALUES (?, ?)', [SESSION_ID, OWNER_ID]);
}

function appendText(input: { id?: string; role: 'user' | 'assistant'; text: string }): string {
  const message = appendSessionMessageV2({
    sessionId: SESSION_ID,
    userId: OWNER_ID,
    role: input.role,
    content: [{ type: 'text', text: input.text }],
  });
  return message.id;
}

/**
 * 写入一条压缩标记。
 *
 * `tailStartMessageId` 指向「保留的 tail 起点」——**顺序无关**，因为段边界靠 id 定位
 * 而不是位置。这一点本身就是被测契约的一部分（见 `collectCompactionSegments`）。
 */
function appendMarker(input: {
  summary: string;
  tailStartMessageId?: string;
  trigger: string;
}): string {
  const message = appendCompactionMarkerMessageV2({
    sessionId: SESSION_ID,
    userId: OWNER_ID,
    summary: input.summary,
    trigger: input.trigger,
    ...(input.tailStartMessageId === undefined
      ? {}
      : { tailStartMessageId: input.tailStartMessageId }),
  });
  return message.id;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
  ({ appendSessionMessageV2, appendCompactionMarkerMessageV2 } =
    await import('../../message/message-v2-adapter.js'));
  ({ sessionCompactionTranscriptRoutes } =
    await import('../../routes/session-compaction-transcript.js'));
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM message_v2', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  seedUser(OWNER_ID);
  seedUser(OTHER_ID);
  seedSession();
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('GET /sessions/:sessionId/compaction-transcript', () => {
  it('未认证返回 401', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/sessions/${SESSION_ID}/compaction-transcript`,
      });
      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('会话不属于调用者时返回 404（不是 403，避免 id 可探测）', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/sessions/${SESSION_ID}/compaction-transcript`,
        headers: { authorization: bearer(app, OTHER_ID) },
      });
      expect(response.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('从未压缩过时给出空结果与明确提示', async () => {
    appendText({ role: 'user', text: '你好' });
    appendText({ role: 'assistant', text: '在' });

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/sessions/${SESSION_ID}/compaction-transcript`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const payload = response.json();
      expect(payload.segmentCount).toBe(0);
      expect(payload.segments).toEqual([]);
      expect(payload.messagesScanned).toBe(2);
      expect(payload.markdown).toContain('没有发生过上下文压缩');
    } finally {
      await app.close();
    }
  });

  it('读到被压缩掉的消息（不经过 filterCompacted 投影）', async () => {
    appendText({ role: 'user', text: '第一问' });
    appendText({ role: 'assistant', text: '第一答' });
    const tailId = appendText({ role: 'user', text: '压缩后保留的问题' });
    appendMarker({
      summary: '用户问了第一件事，助手回答了。',
      tailStartMessageId: tailId,
      trigger: 'token-threshold',
    });

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/sessions/${SESSION_ID}/compaction-transcript`,
        headers: { authorization: bearer(app) },
      });

      const payload = response.json();
      expect(payload.segmentCount).toBe(1);
      expect(payload.segments[0]).toMatchObject({
        coveredMessages: 2,
        index: 1,
        summary: '用户问了第一件事，助手回答了。',
        tailStartMessageId: tailId,
        toolCalls: 0,
        trigger: 'token-threshold',
      });
      // 被压缩掉的两条正文必须出现在 markdown 里——这是本接口存在的理由。
      expect(payload.markdown).toContain('第一问');
      expect(payload.markdown).toContain('第一答');
      // 保留的 tail 不在覆盖范围内。
      expect(payload.markdown).not.toContain('压缩后保留的问题');
    } finally {
      await app.close();
    }
  });

  it('markdown 出口是 attachment，不能被浏览器当页面渲染', async () => {
    appendText({ role: 'user', text: '触发一次压缩' });
    appendMarker({ summary: '摘要正文', trigger: 'manual' });

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/sessions/${SESSION_ID}/compaction-transcript?format=markdown`,
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/markdown');
      expect(response.headers['content-disposition']).toContain('attachment');
      expect(response.body).toContain('# 上下文压缩记录');
    } finally {
      await app.close();
    }
  });

  it('未知 format 返回 400（不静默回退成 json）', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/sessions/${SESSION_ID}/compaction-transcript?format=xml`,
        headers: { authorization: bearer(app) },
      });
      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
