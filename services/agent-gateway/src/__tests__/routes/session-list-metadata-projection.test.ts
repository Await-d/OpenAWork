/**
 * `GET /sessions` 的 metadata 投影回归。
 *
 * 背景：`sessions.metadata_json` 里混着若干**仅网关内部自用、客户端零消费**的大字段
 * （`workspaceCtxSnapshot` 单条实测 96KB，压缩摘要各 20KB 量级）。它们此前随整列下发，
 * 真实环境实测 `GET /sessions?limit=100` 响应体 9.4MB、其中 99.6% 是这些键，而侧栏以
 * 该参数常态轮询——这是「列表接口非常慢」的主因。
 *
 * 本文件钉住四条不变量：
 *  1. 网关内部大字段不再出现在列表 / 单会话响应里；
 *  2. 前端真正消费的键一个都不能少（否则会话设置、工作区分组、审批档位全部失准）；
 *  3. 库里存的原值不变（裁剪只发生在出口投影，不是破坏性迁移）；
 *  4. 脏行（`metadata_json` 非法 JSON）不得让列表 500——`json_remove` 对非法输入会抛错，
 *     全靠 `json_valid` 守卫兜住。
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import { registerErrorHandler } from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as SessionsRoutesModule from '../../routes/sessions.js';
import type * as WorkspaceContextSnapshotModule from '../../session/workspace-context-snapshot.js';

const workspaceRoot = mkdtempSync(join(tmpdir(), 'openawork-list-projection-'));
const dataDir = mkdtempSync(join(tmpdir(), 'openawork-list-projection-data-'));
const USER_ID = 'u-list-projection';

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'list-projection-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
process.env['OPENAWORK_DATA_DIR'] = dataDir;
process.env['WORKSPACE_ACCESS_MODE'] = 'restricted';
process.env['WORKSPACE_ROOT'] = workspaceRoot;

let authPlugin: typeof AuthModule.default;
let dbModule: typeof DbModule;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let sessionsRoutes: typeof SessionsRoutesModule.sessionsRoutes;
let snapshotModule: typeof WorkspaceContextSnapshotModule;

/** 96KB 量级，与线上 `workspaceCtxSnapshot.content` 同数量级。 */
const BIG_CONTEXT = 'x'.repeat(96 * 1024);

/**
 * 前端 `parseSessionMetadata` / `useWorkspace` 实际读取的键。
 *
 * 刻意**不含** `teamWorkspaceId`：它会让 `excludeTeam=true` 把这行过滤掉，
 * 与「列表里必须有这条会话」的断言冲突；该键的保留单独在下面一条用例里验证。
 */
const CLIENT_REQUIRED_KEYS = {
  workingDirectory: '/repo/project',
  parentSessionId: 'parent-session-1',
  sshConnectionId: 'ssh-conn-1',
  dialogueMode: 'coding',
  permissionMode: 'ask',
  runCodeDisabled: true,
  source: 'chat',
  icon: 'spark',
  modelId: 'gpt-5',
  modelLabel: 'GPT-5',
  contextWindowOverride: 200000,
} as const;

/** 网关内部自用的大字段，必须从响应里消失。 */
const GATEWAY_ONLY_KEYS = [
  'workspaceCtxSnapshot',
  'lastCompactionSummary',
  'lastCompactionLlmSummary',
  'lastCompactionDerivedSummary',
  'compactionMemory',
  'toolInvokeAllowlist',
  'delegatedSystemPrompt',
  'pinnedSkillsSnapshot',
] as const;

function buildGatewayMetadata(): Record<string, unknown> {
  return {
    ...CLIENT_REQUIRED_KEYS,
    workspaceCtxSnapshot: {
      workspacePath: '/repo/project',
      content: BIG_CONTEXT,
      createdAt: 1_700_000_000_000,
    },
    lastCompactionSummary: 'y'.repeat(20 * 1024),
    lastCompactionLlmSummary: 'z'.repeat(20 * 1024),
    lastCompactionDerivedSummary: 'd'.repeat(2 * 1024),
    compactionMemory: 'm'.repeat(2 * 1024),
    toolInvokeAllowlist: ['bash', 'read', 'write'],
    delegatedSystemPrompt: 'p'.repeat(2 * 1024),
    pinnedSkillsSnapshot: { skills: ['a', 'b'] },
  };
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  registerErrorHandler(app);
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(sessionsRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance): string {
  return `Bearer ${app.jwt.sign({ sub: USER_ID, email: 'list-projection@example.com' })}`;
}

function seedUser(): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    'list-projection@example.com',
  ]);
}

function seedSession(input: { id: string; metadata: Record<string, unknown> }): void {
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, '会话', ?, 'idle')`,
    [input.id, USER_ID, JSON.stringify(input.metadata)],
  );
}

/** 直接写坏行：绕过业务层，模拟崩溃中断写入 / 手工改库。 */
function seedCorruptSession(input: { id: string; metadataJson: string }): void {
  dbModule.sqliteRun(
    `INSERT INTO sessions (id, user_id, title, metadata_json, state_status)
     VALUES (?, ?, '坏行', ?, 'idle')`,
    [input.id, USER_ID, input.metadataJson],
  );
}

function parseMetadata(row: { metadata_json?: string }): Record<string, unknown> {
  expect(typeof row.metadata_json).toBe('string');
  return JSON.parse(row.metadata_json ?? '{}') as Record<string, unknown>;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  sessionsRoutes = (await import('../../routes/sessions.js')).sessionsRoutes;
  snapshotModule = await import('../../session/workspace-context-snapshot.js');
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM session_file_diffs', []);
  dbModule.sqliteRun('DELETE FROM session_snapshots', []);
  dbModule.sqliteRun('DELETE FROM permission_requests', []);
  dbModule.sqliteRun('DELETE FROM question_requests', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  seedUser();
});

afterAll(async () => {
  await dbModule.closeDb();
  rmSync(workspaceRoot, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

describe('GET /sessions 的 metadata 投影', () => {
  /**
   * `excludeTeam=true` 的 team 判定必须按 **JSON 路径**，不能按键名字符串匹配。
   *
   * 现场缺陷：`teamInstructionSnapshot.teamWorkspaceId` 在**普通 chat 会话**上恒为
   * `null`，而旧口径是 `metadata_json NOT LIKE '%"teamWorkspaceId"%'` —— 只认键名
   * 不认值，于是「新建的会话」（最近才开始写这个快照字段）全被当成 team 会话排除，
   * 侧栏怎么刷新都看不到；旧会话没有该字段，一切正常。
   */
  it('带 teamInstructionSnapshot（teamWorkspaceId=null）的普通会话不会被 excludeTeam 过滤', async () => {
    seedSession({
      id: 'sess-plain-with-team-snapshot',
      metadata: {
        ...CLIENT_REQUIRED_KEYS,
        teamInstructionSnapshot: {
          workspacePath: '/repo/project',
          teamWorkspaceId: null,
          roleLayer: null,
          forceApplyTag: 'never',
          content: '<team-instruction />',
          createdAt: 1_700_000_000_000,
        },
      },
    });
    // 真 team 会话：必须仍被排除，否则列表会混进团队节点。
    seedSession({
      id: 'sess-real-team',
      metadata: { ...CLIENT_REQUIRED_KEYS, teamWorkspaceId: 'ws-team-1' },
    });

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/sessions?limit=100&excludeTeam=true',
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as { sessions: Array<{ id: string }> };
      const ids = body.sessions.map((session) => session.id);
      expect(ids).toContain('sess-plain-with-team-snapshot');
      expect(ids).not.toContain('sess-real-team');
    } finally {
      await app.close();
    }
  });

  it('列表不下发网关内部大字段，前端所需键一个不少', async () => {
    seedSession({ id: 'sess-proj-1', metadata: buildGatewayMetadata() });
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/sessions?limit=100&excludeTeam=true',
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as { sessions: Array<{ metadata_json?: string }> };
      expect(body.sessions).toHaveLength(1);

      const metadata = parseMetadata(body.sessions[0]!);
      for (const key of GATEWAY_ONLY_KEYS) {
        expect(metadata, `网关内部字段 ${key} 不应下发`).not.toHaveProperty(key);
      }
      // 反向校验：前端消费的键必须逐字保留（少一个都会让会话设置 / 工作区分组失准）。
      for (const [key, expected] of Object.entries(CLIENT_REQUIRED_KEYS)) {
        expect(metadata[key], `前端字段 ${key} 丢失`).toEqual(expected);
      }
    } finally {
      await app.close();
    }
  });

  it('响应体不随大字段增长（96KB 快照不得进入列表出口）', async () => {
    seedSession({ id: 'sess-proj-big', metadata: buildGatewayMetadata() });
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/sessions?limit=100',
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      // 96KB 快照 + 40KB 摘要若被下发，body 至少 130KB；裁剪后只剩千字节级小键。
      expect(Buffer.byteLength(response.body)).toBeLessThan(8 * 1024);
    } finally {
      await app.close();
    }
  });

  it('库里存的原值不被改写（裁剪只发生在出口）', async () => {
    seedSession({ id: 'sess-proj-store', metadata: buildGatewayMetadata() });
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/sessions?limit=100',
        headers: { authorization: bearer(app) },
      });
      expect(response.statusCode).toBe(200);

      // 网关内部读取器必须仍能拿到完整快照，否则 prompt cache 冻结会静默失效。
      const snapshot = snapshotModule.readWorkspaceContextSnapshot('sess-proj-store', USER_ID);
      expect(snapshot?.workspacePath).toBe('/repo/project');
      expect(snapshot?.content).toHaveLength(BIG_CONTEXT.length);

      const stored = dbModule.sqliteGet<{ metadata_json: string }>(
        'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ?',
        ['sess-proj-store', USER_ID],
      );
      const storedMetadata = JSON.parse(stored?.metadata_json ?? '{}') as Record<string, unknown>;
      expect(storedMetadata).toHaveProperty('workspaceCtxSnapshot');
      expect(storedMetadata).toHaveProperty('lastCompactionLlmSummary');
    } finally {
      await app.close();
    }
  });

  it('单会话详情同样裁剪（共用同一份投影）', async () => {
    seedSession({ id: 'sess-proj-single', metadata: buildGatewayMetadata() });
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/sessions/sess-proj-single?messages=false',
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      // 单会话详情的响应是 `{ session: ... }` 包装，不是裸行。
      const metadata = parseMetadata(
        (response.json() as { session: { metadata_json?: string } }).session,
      );
      for (const key of GATEWAY_ONLY_KEYS) {
        expect(metadata).not.toHaveProperty(key);
      }
      expect(metadata['workingDirectory']).toBe('/repo/project');
    } finally {
      await app.close();
    }
  });

  /**
   * 写路径的守卫。
   *
   * `PATCH /sessions/:id` 走的是**硬编码** `SELECT id, metadata_json FROM sessions`，
   * 读的是原列、合并后整体写回。一旦有人把这条查询换成 `buildSafeSessionSelectColumns()`，
   * 合并写回就会把 `workspaceCtxSnapshot` 永久抹掉——会话的 prompt cache 冻结静默失效，
   * 而且没有任何报错。这条用例就是为了让那次改动立刻变红。
   */
  it('PATCH 元数据后库里的大字段仍在（写路径不得使用投影列）', async () => {
    seedSession({ id: 'sess-proj-patch', metadata: buildGatewayMetadata() });
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'PATCH',
        url: '/sessions/sess-proj-patch',
        headers: {
          authorization: bearer(app),
          'content-type': 'application/json',
        },
        payload: { metadata: { dialogueMode: 'programmer' } },
      });
      expect(response.statusCode).toBe(200);

      const stored = dbModule.sqliteGet<{ metadata_json: string }>(
        'SELECT metadata_json FROM sessions WHERE id = ? AND user_id = ?',
        ['sess-proj-patch', USER_ID],
      );
      const storedMetadata = JSON.parse(stored?.metadata_json ?? '{}') as Record<string, unknown>;

      // 改动的键生效……
      expect(storedMetadata['dialogueMode']).toBe('programmer');
      // ……但网关内部大字段一个都不能丢。
      expect(storedMetadata).toHaveProperty('workspaceCtxSnapshot');
      expect(storedMetadata).toHaveProperty('lastCompactionLlmSummary');
      const snapshot = snapshotModule.readWorkspaceContextSnapshot('sess-proj-patch', USER_ID);
      expect(snapshot?.content).toHaveLength(BIG_CONTEXT.length);
    } finally {
      await app.close();
    }
  });

  it('metadata_json 非法时列表仍返回 200，坏行原样透出', async () => {
    const corrupt = '{"workspaceCtxSnapshot": {broken';
    seedCorruptSession({ id: 'sess-proj-corrupt', metadataJson: corrupt });
    seedSession({ id: 'sess-proj-healthy', metadata: buildGatewayMetadata() });

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/sessions?limit=100',
        headers: { authorization: bearer(app) },
      });

      // `json_remove` 对非法 JSON 会抛 "malformed JSON"——这里必须由 json_valid 守卫拦住。
      expect(response.statusCode).toBe(200);
      const body = response.json() as { sessions: Array<{ id: string; metadata_json?: string }> };
      const corruptRow = body.sessions.find((row) => row.id === 'sess-proj-corrupt');
      expect(corruptRow?.metadata_json).toBe(corrupt);

      const healthyRow = body.sessions.find((row) => row.id === 'sess-proj-healthy');
      const healthyMetadata = parseMetadata(healthyRow!);
      expect(healthyMetadata).not.toHaveProperty('workspaceCtxSnapshot');
      expect(healthyMetadata['workingDirectory']).toBe('/repo/project');
    } finally {
      await app.close();
    }
  });

  it('teamWorkspaceId 在不带 excludeTeam 时保留（团队页需要它）', async () => {
    seedSession({
      id: 'sess-proj-team-keep',
      metadata: { ...buildGatewayMetadata(), teamWorkspaceId: 'team-ws-keep' },
    });
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/sessions?limit=100',
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as { sessions: Array<{ metadata_json?: string }> };
      const metadata = parseMetadata(body.sessions[0]!);
      expect(metadata['teamWorkspaceId']).toBe('team-ws-keep');
      expect(metadata).not.toHaveProperty('workspaceCtxSnapshot');
    } finally {
      await app.close();
    }
  });

  it('excludeTeam 过滤仍作用于原列（不被投影掩盖）', async () => {
    seedSession({ id: 'sess-proj-chat', metadata: buildGatewayMetadata() });
    seedSession({
      id: 'sess-proj-team',
      metadata: { ...buildGatewayMetadata(), teamWorkspaceId: 'team-ws-hidden' },
    });

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/sessions?limit=100&excludeTeam=true',
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as { sessions: Array<{ id: string }> };
      expect(body.sessions.map((row) => row.id)).toEqual(['sess-proj-chat']);
    } finally {
      await app.close();
    }
  });
});
