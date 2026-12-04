/**
 * Plugin UI routes (`src/routes/plugin-ui.ts` + `src/plugin/ui-registry.ts`).
 *
 * Pins down:
 *   1. `/plugins/ui` requires auth and projects registered overlays with
 *      absolute asset URLs.
 *   2. Unregistered install ids, traversal, non-whitelisted extensions and
 *      directories all 404.
 *   3. Whitelisted assets stream with the right headers and honour ETag.
 *   4. Oversized assets are rejected with 413.
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import { registerErrorHandler } from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as PluginUiRoutesModule from '../../routes/plugin-ui.js';
import type * as UiRegistryModule from '../../plugin/ui-registry.js';
import type { UiOverlaySpec } from '../../plugin/manifest.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'plugin-ui-routes-test-secret-1234567890';

const USER_ID = 'u-plugin-ui';

let authPlugin: typeof AuthModule.default;
let dbModule: typeof DbModule;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let pluginUiRoutes: typeof PluginUiRoutesModule.pluginUiRoutes;
let registry: typeof UiRegistryModule;

const tempDirs: string[] = [];
let installDir: string;

const OVERLAY: UiOverlaySpec = {
  id: 'pet',
  label: '桌宠',
  kind: 'image',
  anchor: 'bottom-right',
  size: { width: 160, height: 160 },
  states: {
    idle: { src: 'assets/idle.png', loop: true },
    thinking: { src: 'assets/thinking.webp', loop: true },
  },
  interaction: { draggable: true, clickBubble: false },
};

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  registerErrorHandler(app);
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(pluginUiRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance): string {
  return `Bearer ${app.jwt.sign({ sub: USER_ID, email: 'ui@example.com' })}`;
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  // `requireAuth` 会校验 token 的 `sub` 在 users 表里真实存在（孤儿令牌 401），
  // 所以测试用户必须先落库。
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  pluginUiRoutes = (await import('../../routes/plugin-ui.js')).pluginUiRoutes;
  registry = await import('../../plugin/ui-registry.js');

  installDir = await mkdtemp(join(tmpdir(), 'openawork-plugin-ui-assets-'));
  tempDirs.push(installDir);
  await mkdir(join(installDir, 'assets'), { recursive: true });
  await writeFile(join(installDir, 'assets', 'idle.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(
    join(installDir, 'assets', 'thinking.webp'),
    Buffer.from([0x52, 0x49, 0x46, 0x46]),
  );
  await writeFile(join(installDir, 'assets', 'evil.svg'), '<svg/>');
  // `truncate` 只能改已存在文件的大小；先建空文件再扩容（稀疏，不写盘）。
  await writeFile(join(installDir, 'assets', 'huge.png'), '');
  await truncate(join(installDir, 'assets', 'huge.png'), 8 * 1024 * 1024 + 1);
});

beforeEach(() => {
  registry._resetUiOverlayRegistryForTest();
});

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('GET /plugins/ui', () => {
  it('requires authentication', async () => {
    const app = await buildApp();
    const response = await app.inject({ method: 'GET', url: '/plugins/ui' });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it('returns an empty projection when nothing is registered', async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: 'GET',
      url: '/plugins/ui',
      headers: { authorization: bearer(app) },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ overlays: [] });
    await app.close();
  });

  it('projects overlays with absolute asset urls', async () => {
    registry.registerUiOverlays({
      installId: 'pet-plugin',
      pluginId: 'pet',
      pluginName: 'openawork-plugin-pet',
      installDir,
      overlays: [OVERLAY],
    });

    const app = await buildApp();
    const response = await app.inject({
      method: 'GET',
      url: '/plugins/ui',
      headers: { authorization: bearer(app) },
    });
    expect(response.statusCode).toBe(200);

    const body = response.json() as {
      overlays: Array<{
        installId: string;
        id: string;
        states: Record<string, { url: string; loop: boolean }>;
      }>;
    };
    expect(body.overlays).toHaveLength(1);
    expect(body.overlays[0]?.installId).toBe('pet-plugin');
    expect(body.overlays[0]?.id).toBe('pet');
    expect(body.overlays[0]?.states['idle']?.url).toBe(
      '/plugins/pet-plugin/assets/assets/idle.png',
    );
    expect(body.overlays[0]?.states['thinking']?.url).toBe(
      '/plugins/pet-plugin/assets/assets/thinking.webp',
    );
    await app.close();
  });

  it('drops overlays after unregister', async () => {
    registry.registerUiOverlays({
      installId: 'pet-plugin',
      pluginId: 'pet',
      pluginName: 'pet',
      installDir,
      overlays: [OVERLAY],
    });
    registry.unregisterUiOverlays('pet-plugin');

    const app = await buildApp();
    const response = await app.inject({
      method: 'GET',
      url: '/plugins/ui',
      headers: { authorization: bearer(app) },
    });
    expect(response.json()).toEqual({ overlays: [] });
    await app.close();
  });
});

describe('GET /plugins/:installId/assets/*', () => {
  async function appWithRegistration(): Promise<FastifyInstance> {
    registry.registerUiOverlays({
      installId: 'pet-plugin',
      pluginId: 'pet',
      pluginName: 'pet',
      installDir,
      overlays: [OVERLAY],
    });
    return buildApp();
  }

  it('streams a whitelisted asset with safe headers', async () => {
    const app = await appWithRegistration();
    const response = await app.inject({
      method: 'GET',
      url: '/plugins/pet-plugin/assets/assets/idle.png',
      headers: { authorization: bearer(app) },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('image/png');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['cache-control']).toBe('no-cache');
    expect(response.body.length).toBe(4);
    await app.close();
  });

  it('returns 304 for a matching ETag', async () => {
    const app = await appWithRegistration();
    const first = await app.inject({
      method: 'GET',
      url: '/plugins/pet-plugin/assets/assets/idle.png',
      headers: { authorization: bearer(app) },
    });
    const etag = first.headers['etag'];
    expect(typeof etag).toBe('string');

    const second = await app.inject({
      method: 'GET',
      url: '/plugins/pet-plugin/assets/assets/idle.png',
      headers: { authorization: bearer(app), 'if-none-match': String(etag) },
    });
    expect(second.statusCode).toBe(304);
    await app.close();
  });

  it('404s for an unregistered install id', async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: 'GET',
      url: '/plugins/unknown-plugin/assets/assets/idle.png',
      headers: { authorization: bearer(app) },
    });
    expect(response.statusCode).toBe(404);
    await app.close();
  });

  it('404s on traversal, non-whitelisted extensions and directories', async () => {
    const app = await appWithRegistration();

    const traversal = await app.inject({
      method: 'GET',
      // Percent-encoded so Fastify's own path normalisation cannot swallow it
      // before our realpath containment check runs.
      url: '/plugins/pet-plugin/assets/%2e%2e%2foutside.png',
      headers: { authorization: bearer(app) },
    });
    expect(traversal.statusCode).toBe(404);

    const svg = await app.inject({
      method: 'GET',
      url: '/plugins/pet-plugin/assets/assets/evil.svg',
      headers: { authorization: bearer(app) },
    });
    expect(svg.statusCode).toBe(404);

    const directory = await app.inject({
      method: 'GET',
      url: '/plugins/pet-plugin/assets/assets',
      headers: { authorization: bearer(app) },
    });
    expect(directory.statusCode).toBe(404);

    await app.close();
  });

  it('rejects assets over the size limit', async () => {
    const app = await appWithRegistration();
    const response = await app.inject({
      method: 'GET',
      url: '/plugins/pet-plugin/assets/assets/huge.png',
      headers: { authorization: bearer(app) },
    });
    expect(response.statusCode).toBe(413);
    await app.close();
  });
});
