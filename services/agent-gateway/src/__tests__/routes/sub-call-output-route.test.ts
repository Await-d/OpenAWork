import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ─── Hoisted mocks ────────────────────────────────────────────────────
// 只隔离「谁在调用」与「会话属于谁」两件事：spill 的落盘 / 读取走**真实实现**
// （这是本路由的核心契约 —— 键格式、类型标记、坏文件降级都不该被 mock 掉）。
const mocks = vi.hoisted(() => ({
  sqliteGet: vi.fn(),
  sqliteRun: vi.fn(),
  requireAuth: vi.fn(),
}));

vi.mock('../../infra/db.js', () => ({
  sqliteGet: mocks.sqliteGet,
  sqliteRun: mocks.sqliteRun,
}));

vi.mock('../../session/session-workspace-metadata.js', () => ({
  parseSessionMetadataJson: (raw: string) => JSON.parse(raw) as Record<string, unknown>,
}));

vi.mock('../../infra/auth.js', () => ({
  requireAuth: mocks.requireAuth,
}));

import { subCallOutputRoutes } from '../../routes/sub-call-output.js';
import { spillSubCallOutput, subCallSpillKey } from '../../tools/sandbox/sub-call-output-spill.js';
import { resolveToolOutputSpillPath } from '../../tools/tool-output-spill.js';

const SESSION_ID = 'sess-1';
const OWNER_ID = 'user-1';
const TOOL_CALL_ID = 'call_abc';
const PREVIOUS_DATA_DIR = process.env['OPENAWORK_DATA_DIR'];
let dataDir = '';

function setSessionOwner(userId: string | null): void {
  mocks.sqliteGet.mockReturnValue(userId === null ? undefined : { user_id: userId });
}

async function createApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(subCallOutputRoutes);
  return app;
}

function buildUrl(input: { index: string; sessionId?: string; toolCallId?: string }): string {
  return (
    `/sessions/${input.sessionId ?? SESSION_ID}` +
    `/sub-call-outputs/${input.toolCallId ?? TOOL_CALL_ID}/${encodeURIComponent(input.index)}`
  );
}

describe('GET /sessions/:sessionId/sub-call-outputs/:toolCallId/:index', () => {
  beforeAll(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sub-call-output-route-'));
    process.env['OPENAWORK_DATA_DIR'] = dataDir;
  });

  afterAll(() => {
    if (PREVIOUS_DATA_DIR === undefined) {
      delete process.env['OPENAWORK_DATA_DIR'];
    } else {
      process.env['OPENAWORK_DATA_DIR'] = PREVIOUS_DATA_DIR;
    }
    rmSync(dataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    mocks.sqliteGet.mockReset();
    mocks.sqliteRun.mockReset();
    mocks.requireAuth.mockReset();
    mocks.requireAuth.mockImplementation(async (request: { user?: unknown }) => {
      request.user = { email: 'test@openAwork.local', sub: OWNER_ID };
    });
    setSessionOwner(OWNER_ID);
  });

  it('字符串型落盘原样回传，kind 为 string', async () => {
    spillSubCallOutput({
      index: 0,
      output: 'line-1\nline-2',
      sessionId: SESSION_ID,
      toolCallId: TOOL_CALL_ID,
    });

    const app = await createApp();
    const response = await app.inject({ method: 'GET', url: buildUrl({ index: '0' }) });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ kind: 'string', text: 'line-1\nline-2' });

    await app.close();
  });

  it('对象型落盘回传 JSON.stringify 结果，kind 为 json', async () => {
    spillSubCallOutput({
      index: 2,
      output: { content: 'body', ok: true },
      sessionId: SESSION_ID,
      toolCallId: TOOL_CALL_ID,
    });

    const app = await createApp();
    const response = await app.inject({ method: 'GET', url: buildUrl({ index: '2' }) });

    expect(response.statusCode).toBe(200);
    // 客户端要能靠 kind 还原「原值是对象」这一事实，所以出口必须是结构化 JSON 文本。
    expect(response.json()).toEqual({
      kind: 'json',
      text: JSON.stringify({ content: 'body', ok: true }),
    });

    await app.close();
  });

  it('没有落盘时 404（而不是 500）：spill 是可丢弃数据，缺文件是正常状态', async () => {
    const app = await createApp();
    const response = await app.inject({ method: 'GET', url: buildUrl({ index: '7' }) });

    expect(response.statusCode).toBe(404);
    expect(typeof response.json().error).toBe('string');

    await app.close();
  });

  it('归属不符与「没有落盘」返回完全相同的 404，不可用于探测会话是否存在', async () => {
    setSessionOwner('another-user');
    spillSubCallOutput({
      index: 0,
      output: 'secret',
      sessionId: SESSION_ID,
      toolCallId: TOOL_CALL_ID,
    });

    const app = await createApp();
    const notOwned = await app.inject({ method: 'GET', url: buildUrl({ index: '0' }) });
    // 同一会话 + 同一 index，但根本没有落盘文件。
    const missing = await app.inject({
      method: 'GET',
      url: buildUrl({ index: '0', toolCallId: 'call_never_spilled' }),
    });

    expect(notOwned.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    // 状态码 + 文案逐字一致：任何差异都是存在性泄漏面。
    expect(notOwned.json()).toEqual(missing.json());
    // 未拥有会话时不得读到内容。
    expect(notOwned.body).not.toContain('secret');

    await app.close();
  });

  it('会话不存在时同样 404', async () => {
    setSessionOwner(null);

    const app = await createApp();
    const response = await app.inject({ method: 'GET', url: buildUrl({ index: '0' }) });

    expect(response.statusCode).toBe(404);

    await app.close();
  });

  // 逐个覆盖「看着像数字但其实不是」的写法：`parseInt` / `Number` 会把它们悄悄
  // 收敛到另一条 spill 文件（`1.5`→1、`' 1'`→1），等于用非法输入读到了别的结果。
  it.each(['abc', '-1', '1.5', ' 1', '+1', '1e3', '0x10'])(
    '序号 %j 非法时 400',
    async (rawIndex) => {
      const app = await createApp();
      const response = await app.inject({ method: 'GET', url: buildUrl({ index: rawIndex }) });

      expect(response.statusCode).toBe(400);

      await app.close();
    },
  );

  it('落盘文件被截断/损坏时不抛错，按 404 处理', async () => {
    const spillPath = resolveToolOutputSpillPath(SESSION_ID, subCallSpillKey(TOOL_CALL_ID, 5));
    if (spillPath === null) {
      throw new Error('spill 路径应当可解析');
    }
    writeFileSync(spillPath, '{"v":1,"kind":"json","tex', 'utf8');

    const app = await createApp();
    const response = await app.inject({ method: 'GET', url: buildUrl({ index: '5' }) });

    expect(response.statusCode).toBe(404);

    await app.close();
  });

  it('未携带凭据时由 requireAuth 拦下（不会被路由自身放行）', async () => {
    mocks.requireAuth.mockImplementation(async (_request: unknown, reply: unknown) => {
      const target = reply as { status: (code: number) => { send: (body: unknown) => void } };
      target.status(401).send({ error: 'unauthorized' });
    });

    const app = await createApp();
    const response = await app.inject({ method: 'GET', url: buildUrl({ index: '0' }) });

    expect(response.statusCode).toBe(401);

    await app.close();
  });
});
