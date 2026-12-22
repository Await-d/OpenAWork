import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as SettingsRoutesModule from '../../routes/settings.js';
import { hashPassword } from '../../infra/password-hash.js';
import { registerErrorHandler } from '../../infra/error-handler.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'settings-prefix-rules-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

const USER_ID = 'u-settings-prefix-rules';
const USER_EMAIL = 'settings-prefix-rules@example.com';
const USER_PASSWORD = 'password-123';

let authPlugin: typeof AuthModule.default;
let dbModule: typeof DbModule;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let settingsRoutes: typeof SettingsRoutesModule.settingsRoutes;

interface ProviderResponse {
  id: string;
  type: string;
  upstreamPrefixRules?: Array<{
    prefix: string;
    protocol: string;
    enabled: boolean;
  }>;
  defaultModels: Array<Record<string, unknown>>;
}

interface ProvidersResponse {
  providers: ProviderResponse[];
  activeSelection: unknown;
  upstreamPrefixRules: Array<{
    prefix: string;
    protocol: string;
    enabled: boolean;
  }>;
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  registerErrorHandler(app);
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(settingsRoutes);
  await app.ready();
  return app;
}

async function bearer(app: FastifyInstance): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: USER_EMAIL, password: USER_PASSWORD },
  });
  expect(response.statusCode).toBe(200);
  const payload = response.json() as { accessToken: string };
  return `Bearer ${payload.accessToken}`;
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
  dbModule.sqliteRun('DELETE FROM refresh_tokens', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun('INSERT OR REPLACE INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    USER_ID,
    USER_EMAIL,
    hashPassword(USER_PASSWORD),
  ]);
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('settings providers 前缀路由规则', () => {
  it('GET 未保存过全局规则时返回默认推荐规则', async () => {
    const app = await buildApp();
    try {
      const authorization = await bearer(app);
      const response = await app.inject({
        method: 'GET',
        url: '/settings/providers',
        headers: { authorization },
      });
      expect(response.statusCode).toBe(200);
      const payload = response.json() as ProvidersResponse;
      expect(payload.upstreamPrefixRules).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ prefix: 'gpt-', protocol: 'responses', enabled: true }),
          expect.objectContaining({
            prefix: 'claude',
            protocol: 'anthropic_messages',
            enabled: true,
          }),
        ]),
      );
    } finally {
      await app.close();
    }
  });

  it('PUT 空数组后 GET 保持为空（不被默认规则覆盖）', async () => {
    const app = await buildApp();
    try {
      const authorization = await bearer(app);
      const initialResponse = await app.inject({
        method: 'GET',
        url: '/settings/providers',
        headers: { authorization },
      });
      const initial = initialResponse.json() as ProvidersResponse;

      const putResponse = await app.inject({
        method: 'PUT',
        url: '/settings/providers',
        headers: { authorization },
        payload: {
          providers: initial.providers,
          activeSelection: initial.activeSelection,
          upstreamPrefixRules: [],
        },
      });
      expect(putResponse.statusCode).toBe(200);
      expect((putResponse.json() as ProvidersResponse).upstreamPrefixRules).toEqual([]);

      const readResponse = await app.inject({
        method: 'GET',
        url: '/settings/providers',
        headers: { authorization },
      });
      expect((readResponse.json() as ProvidersResponse).upstreamPrefixRules).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('全局规则与 Provider 覆盖规则一起落库并读回；省略全局规则时保留已存值', async () => {
    const app = await buildApp();
    try {
      const authorization = await bearer(app);
      const initial = (
        await app.inject({
          method: 'GET',
          url: '/settings/providers',
          headers: { authorization },
        })
      ).json() as ProvidersResponse;

      const globalRules = [
        { prefix: 'deepseek', protocol: 'responses', enabled: true },
        { prefix: 'glm', protocol: 'anthropic_messages', enabled: false },
      ];
      const providerRules = [{ prefix: 'deepseek', protocol: 'responses', enabled: true }];
      const providersWithOverrides = initial.providers.map((provider) =>
        provider.id === 'deepseek' ? { ...provider, upstreamPrefixRules: providerRules } : provider,
      );

      const putResponse = await app.inject({
        method: 'PUT',
        url: '/settings/providers',
        headers: { authorization },
        payload: {
          providers: providersWithOverrides,
          activeSelection: initial.activeSelection,
          upstreamPrefixRules: globalRules,
        },
      });
      expect(putResponse.statusCode).toBe(200);
      const putPayload = putResponse.json() as ProvidersResponse;
      expect(putPayload.upstreamPrefixRules).toEqual(globalRules);
      expect(
        putPayload.providers.find((provider) => provider.id === 'deepseek')?.upstreamPrefixRules,
      ).toEqual(providerRules);

      const readResponse = await app.inject({
        method: 'GET',
        url: '/settings/providers',
        headers: { authorization },
      });
      const readPayload = readResponse.json() as ProvidersResponse;
      expect(readPayload.upstreamPrefixRules).toEqual(globalRules);
      expect(
        readPayload.providers.find((provider) => provider.id === 'deepseek')?.upstreamPrefixRules,
      ).toEqual(providerRules);

      // 省略 upstreamPrefixRules 的保存请求（如移动端 / 旧客户端）不应重置全局规则。
      const putWithoutGlobal = await app.inject({
        method: 'PUT',
        url: '/settings/providers',
        headers: { authorization },
        payload: {
          providers: providersWithOverrides,
          activeSelection: initial.activeSelection,
        },
      });
      expect(putWithoutGlobal.statusCode).toBe(200);
      expect((putWithoutGlobal.json() as ProvidersResponse).upstreamPrefixRules).toEqual(
        globalRules,
      );
    } finally {
      await app.close();
    }
  });

  it('拒绝非法协议值', async () => {
    const app = await buildApp();
    try {
      const authorization = await bearer(app);
      const initial = (
        await app.inject({
          method: 'GET',
          url: '/settings/providers',
          headers: { authorization },
        })
      ).json() as ProvidersResponse;

      const response = await app.inject({
        method: 'PUT',
        url: '/settings/providers',
        headers: { authorization },
        payload: {
          providers: initial.providers,
          activeSelection: initial.activeSelection,
          upstreamPrefixRules: [{ prefix: 'gpt-', protocol: 'not-a-protocol', enabled: true }],
        },
      });
      expect(response.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
