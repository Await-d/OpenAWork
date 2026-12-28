/**
 * 显示偏好路由（GET/PUT /settings/display-preferences）：
 * 覆盖全量回读、部分字段合并、缺行/损坏行容错、认证与校验错误契约、
 * 未知字段剥离（保证写入 `user_display_preferences_v1` 行的内容可控）。
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import { registerErrorHandler } from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as SettingsRoutesModule from '../../routes/settings.js';
import { userDisplayPreferencesPayloadSchema } from '../../user/user-display-preferences.js';

vi.mock('../../mcp/mcp-runtime.js', () => ({
  isMcpServerConnectedForUser: vi.fn(() => false),
  loadConfiguredMcpServersForUser: vi.fn(() => []),
  retryMcpConnectionForUser: vi.fn(),
}));

vi.mock('../../provider/auxiliary-llm-config.js', () => ({
  resolveAuxiliaryLlmConfig: vi.fn(async () => null),
  resolveAuxiliaryLlmConfigCandidates: vi.fn(async () => []),
}));

vi.mock('../../routes/workflow-llm.js', () => ({
  requestWorkflowLlmCompletion: vi.fn(),
}));

process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'settings-display-preferences-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let authPlugin: typeof AuthModule.default;
let dbModule: typeof DbModule;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let settingsRoutes: typeof SettingsRoutesModule.settingsRoutes;

const USER_ID = 'u-display-preferences';

/**
 * 客户端显示偏好的完整字段清单（手工台账）。
 *
 * 来源：`apps/web/src/stores/settings/display-preferences.ts` 的
 * `pickDisplayPreferenceValues`，加上 `uiState` 的 `workbenchLayoutMode` /
 * `pinnedSessions` / `titlebarTabSortMode` / `pinnedWorkspaces`。
 *
 * web 不反向依赖网关包、网关也不该 import web 的 store，所以只能手工维护。
 * 新增客户端显示偏好时**必须**同步这里与 schema —— 下面那条覆盖度断言是
 * 「客户端加了、网关忘了加」这类缺陷唯一的自动化防线。
 *
 * **刻意不写“共 N 项”**：数字靠手抄必然过期（此前注释里的 27 就已经与
 * 列表实际长度不一致），而这条断言只关心集合包含关系。
 */
const CLIENT_DISPLAY_PREFERENCE_KEYS = [
  'showMessageTimestamps',
  'showProviderLabel',
  'showModelName',
  'showDuration',
  'showStopReason',
  'showTokenBreakdown',
  'showEstimatedTokens',
  'showRequestIndex',
  'showToolCount',
  'showMetaLine',
  'metaLineScope',
  'executionTraceMode',
  'showPinnedQuestion',
  'foldLongMessages',
  'messageLayout',
  'chatColumnWidth',
  'showReasoningBlock',
  'reasoningExpandedByDefault',
  'toolCallsExpandedByDefault',
  'toolExpandedOverrides',
  'defaultDialogueMode',
  'showComposerStatsBar',
  'showVoiceInputButton',
  'showCommandPaletteButton',
  'showGatewayStatusIndicator',
  'showTerminalButton',
  'themeMode',
  'themeStyle',
  'fileIconTheme',
  'workbenchLayoutMode',
  'pinnedSessions',
  'titlebarTabSortMode',
  'pinnedWorkspaces',
] as const;

const FULL_PAYLOAD = {
  showMessageTimestamps: true,
  showProviderLabel: false,
  showModelName: true,
  showDuration: true,
  showStopReason: false,
  showTokenBreakdown: true,
  showEstimatedTokens: true,
  showRequestIndex: false,
  showToolCount: true,
  showMetaLine: true,
  metaLineScope: 'all',
  messageLayout: 'split',
  chatColumnWidth: { mode: 'fixed', px: 520 },
  showReasoningBlock: true,
  reasoningExpandedByDefault: true,
  toolCallsExpandedByDefault: false,
  toolExpandedOverrides: {
    bash: false,
    fileEdit: true,
    fileRead: false,
    mcp: true,
    skill: false,
    web: false,
    batch: false,
    other: true,
  },
  defaultDialogueMode: 'programmer',
  showComposerStatsBar: false,
  showVoiceInputButton: true,
  showCommandPaletteButton: true,
  showGatewayStatusIndicator: false,
  showTerminalButton: true,
  /**
   * 下面四项曾被 schema 漏掉：`executionTraceMode` / `showPinnedQuestion` 原先根本
   * 不在网关白名单里，PUT 被 zod 静默剥除、GET 永远拿不到，表现为「换设备后这两项
   * 自己变回默认」。下面用例的 `toEqual(FULL_PAYLOAD)` 就是它们的回归门——
   * 只要 schema 再次漏字段，这里会直接报差异。
   */
  executionTraceMode: 'minimal',
  showPinnedQuestion: false,
  foldLongMessages: true,
  themeMode: 'dark',
  themeStyle: 'ocean',
  fileIconTheme: 'minimal',
  workbenchLayoutMode: 'classic',
  titlebarTabSortMode: 'recency',
  pinnedWorkspaces: ['/repo/a'],
} as const;

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  registerErrorHandler(app);
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(settingsRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance): string {
  return `Bearer ${app.jwt.sign({ sub: USER_ID, email: `${USER_ID}@example.com` })}`;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  settingsRoutes = (await import('../../routes/settings.js')).settingsRoutes;
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM user_settings', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('settings display-preferences routes', () => {
  it('PUT 全量后 GET 回读一致', async () => {
    const app = await buildApp();
    try {
      const authorization = bearer(app);

      const putResponse = await app.inject({
        method: 'PUT',
        url: '/settings/display-preferences',
        headers: { authorization },
        payload: FULL_PAYLOAD,
      });

      expect(putResponse.statusCode).toBe(200);
      const putBody = putResponse.json() as {
        preferences: Record<string, unknown>;
        updatedAt: string;
      };
      expect(putBody.preferences).toMatchObject(FULL_PAYLOAD);
      expect(typeof putBody.updatedAt).toBe('string');

      const getResponse = await app.inject({
        method: 'GET',
        url: '/settings/display-preferences',
        headers: { authorization },
      });

      expect(getResponse.statusCode).toBe(200);
      const getBody = getResponse.json() as {
        preferences: Record<string, unknown>;
        updatedAt: string;
      };
      expect(getBody.preferences).toEqual(FULL_PAYLOAD);
      expect(getBody.updatedAt).toBe(putBody.updatedAt);
    } finally {
      await app.close();
    }
  });

  it('PUT 部分字段与已存字段合并（未提交字段保留）', async () => {
    const app = await buildApp();
    try {
      const authorization = bearer(app);

      await app.inject({
        method: 'PUT',
        url: '/settings/display-preferences',
        headers: { authorization },
        payload: { themeMode: 'dark', messageLayout: 'split' },
      });

      const putResponse = await app.inject({
        method: 'PUT',
        url: '/settings/display-preferences',
        headers: { authorization },
        payload: { themeStyle: 'ocean' },
      });

      expect(putResponse.statusCode).toBe(200);
      expect(putResponse.json()).toMatchObject({
        preferences: { themeMode: 'dark', messageLayout: 'split', themeStyle: 'ocean' },
      });

      const getResponse = await app.inject({
        method: 'GET',
        url: '/settings/display-preferences',
        headers: { authorization },
      });
      expect(getResponse.json()).toMatchObject({
        preferences: { themeMode: 'dark', messageLayout: 'split', themeStyle: 'ocean' },
      });
    } finally {
      await app.close();
    }
  });

  it('无记录时 GET 返回 preferences: null', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/settings/display-preferences',
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ preferences: null, updatedAt: null });
    } finally {
      await app.close();
    }
  });

  it('存储行损坏时 GET 返回 200 且 preferences: null，不 500', async () => {
    dbModule.sqliteRun(
      `INSERT OR REPLACE INTO user_settings (user_id, key, value) VALUES (?, 'user_display_preferences_v1', ?)`,
      [USER_ID, '{not valid json'],
    );

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/settings/display-preferences',
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ preferences: null, updatedAt: null });
    } finally {
      await app.close();
    }
  });

  it('单个字段非法时逐字段回收：置顶等合法字段照常回读，不整条作废', async () => {
    // 场景：某个枚举值随版本演进失效（例如主题风格被移除），但记录里其余字段都合法。
    // 整条 safeParse 会失败；若直接返回 null，客户端会把「无记录」当成新账号，
    // 用本机出厂默认值做种子覆盖——置顶列表与全部偏好一次抹掉。
    dbModule.sqliteRun(
      `INSERT OR REPLACE INTO user_settings (user_id, key, value) VALUES (?, 'user_display_preferences_v1', ?)`,
      [
        USER_ID,
        JSON.stringify({
          themeStyle: 'removed-style',
          themeMode: 'dark',
          pinnedSessions: ['s-1', 's-2'],
          updatedAt: '2026-10-12T00:00:00.000Z',
        }),
      ],
    );

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/settings/display-preferences',
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        preferences: Record<string, unknown> | null;
        updatedAt: string | null;
      };
      // 非法字段被丢弃，合法字段保留。
      expect(body.preferences).not.toBeNull();
      expect(body.preferences?.['themeStyle']).toBeUndefined();
      expect(body.preferences?.['themeMode']).toBe('dark');
      expect(body.preferences?.['pinnedSessions']).toEqual(['s-1', 's-2']);
      expect(body.updatedAt).toBe('2026-10-12T00:00:00.000Z');
    } finally {
      await app.close();
    }
  });

  it('无 token 时返回 401', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/settings/display-preferences',
      });

      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('非法枚举值返回 400 BadRequest', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'PUT',
        url: '/settings/display-preferences',
        headers: { authorization: bearer(app) },
        payload: { themeMode: 'neon' },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        name: 'BadRequest',
        data: { kind: 'Body' },
      });
    } finally {
      await app.close();
    }
  });

  it('未知字段被剥离，不落库', async () => {
    const app = await buildApp();
    try {
      const authorization = bearer(app);

      const putResponse = await app.inject({
        method: 'PUT',
        url: '/settings/display-preferences',
        headers: { authorization },
        payload: { themeMode: 'light', unknownField: 'should-be-dropped' },
      });

      expect(putResponse.statusCode).toBe(200);
      expect(putResponse.json()).toMatchObject({ preferences: { themeMode: 'light' } });
      expect(
        (putResponse.json() as { preferences: Record<string, unknown> }).preferences,
      ).not.toHaveProperty('unknownField');

      const row = dbModule.sqliteGet<{ value: string }>(
        `SELECT value FROM user_settings WHERE user_id = ? AND key = 'user_display_preferences_v1'`,
        [USER_ID],
      );
      expect(row?.value ?? '').not.toContain('unknownField');
    } finally {
      await app.close();
    }
  });

  it('置顶会话列表随显示偏好落库并整包回读（跨端恢复）', async () => {
    const app = await buildApp();
    try {
      const authorization = bearer(app);

      const putResponse = await app.inject({
        method: 'PUT',
        url: '/settings/display-preferences',
        headers: { authorization },
        payload: { pinnedSessions: ['s-1', 's-2'] },
      });

      expect(putResponse.statusCode).toBe(200);
      expect(putResponse.json()).toMatchObject({
        preferences: { pinnedSessions: ['s-1', 's-2'] },
      });

      const getResponse = await app.inject({
        method: 'GET',
        url: '/settings/display-preferences',
        headers: { authorization },
      });
      expect(getResponse.statusCode).toBe(200);
      expect(
        (getResponse.json() as { preferences: Record<string, unknown> }).preferences[
          'pinnedSessions'
        ],
      ).toEqual(['s-1', 's-2']);

      // 整包替换语义：取消置顶必须能被表达（空数组覆盖旧值）。
      const clearResponse = await app.inject({
        method: 'PUT',
        url: '/settings/display-preferences',
        headers: { authorization },
        payload: { pinnedSessions: [] },
      });
      expect(clearResponse.statusCode).toBe(200);
      expect(
        (clearResponse.json() as { preferences: Record<string, unknown> }).preferences[
          'pinnedSessions'
        ],
      ).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('置顶列表里的非字符串项被 schema 拒绝（不写脏数据）', async () => {
    const app = await buildApp();
    try {
      const authorization = bearer(app);

      const response = await app.inject({
        method: 'PUT',
        url: '/settings/display-preferences',
        headers: { authorization },
        payload: { pinnedSessions: ['s-1', 42] },
      });

      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('网关 schema 覆盖客户端全部显示偏好字段（漏字段的回归门）', () => {
    const schemaKeys = new Set(Object.keys(userDisplayPreferencesPayloadSchema.shape));
    const missing = CLIENT_DISPLAY_PREFERENCE_KEYS.filter((key) => !schemaKeys.has(key));
    // 缺一个就意味着：客户端会推、令牌没报错、PUT 回 200、字段被静默剥除，
    // 只会在换设备时表现为「这项设置自己变回默认」。
    expect(missing).toEqual([]);
  });
});
