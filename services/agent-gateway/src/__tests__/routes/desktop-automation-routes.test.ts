import Fastify, { type FastifyInstance } from 'fastify';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DesktopAutomationRoutesModule from '../../routes/desktop-automation.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';
/**
 * 两个开关都要显式关掉，缺一不可。
 *
 * `browser-live/manager.ts` 的判定是
 * `OPENAWORK_BROWSER_LIVE === '1' || DESKTOP_AUTOMATION === '1'`：专用开关是
 * `OPENAWORK_BROWSER_LIVE`，`DESKTOP_AUTOMATION` 只是桌面端 sidecar 一直在用的
 * 兼容别名。这里原先只关别名，一旦宿主环境里设了专用开关（本仓库开发用的 `.env`
 * 就是如此），`liveView` 仍会报告 available=true / engine=chromium，本文件
 * 「disabled runtime」那条断言就会失败 —— 而且只在带 `.env` 的机器上失败，
 * CI 上反而是绿的，极难排查。
 *
 * 注意必须在 `beforeAll` 的动态 import 之前赋值：`browserLiveManager` 是模块级
 * 单例，`enabled` 在模块求值时就取了一次 `process.env` 快照，之后再改环境变量
 * 不会生效。
 */
process.env['DESKTOP_AUTOMATION'] = '0';
process.env['OPENAWORK_BROWSER_LIVE'] = '0';

const desktopAutomationMocks = vi.hoisted(() => ({
  back: vi.fn(),
  click: vi.fn(),
  content: vi.fn(),
  forward: vi.fn(),
  goto: vi.fn(),
  press: vi.fn(),
  probeBrowser: vi.fn(),
  reload: vi.fn(),
  screenshot: vi.fn(),
  scroll: vi.fn(),
  snapshot: vi.fn(),
  start: vi.fn(),
  status: vi.fn(),
  type: vi.fn(),
  wait: vi.fn(),
}));

vi.mock('../../tools/desktop-automation.js', () => ({
  desktopAutomationManager: desktopAutomationMocks,
  probeDesktopAutomationBrowserAvailability: desktopAutomationMocks.probeBrowser,
}));

let authPlugin: typeof AuthModule.default;
let desktopAutomationRoutes: typeof DesktopAutomationRoutesModule.desktopAutomationRoutes;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let seedDesktopUser: () => void;

const DESKTOP_USER_ID = 'u-desktop-route';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(desktopAutomationRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance): string {
  return `Bearer ${app.jwt.sign({ sub: DESKTOP_USER_ID, email: 'desktop@example.com' })}`;
}

beforeAll(async () => {
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  desktopAutomationRoutes = (await import('../../routes/desktop-automation.js'))
    .desktopAutomationRoutes;
  // requireAuth 现在校验 token.sub 是否存在于 users 表（孤儿令牌 → 401）。
  // 本测试用共享内存 DB，先确保连接；种用户放到 beforeEach 以抵御兄弟测试的
  // DELETE FROM users（共享 DB 无隔离）。
  const db = await import('../../infra/db.js');
  await db.connectDb();
  await db.migrate();
  seedDesktopUser = () =>
    db.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
      DESKTOP_USER_ID,
      'desktop@example.com',
    ]);
});

beforeEach(() => {
  seedDesktopUser();
  desktopAutomationMocks.status.mockReset();
  desktopAutomationMocks.probeBrowser.mockReset();
  desktopAutomationMocks.start.mockReset();
  desktopAutomationMocks.goto.mockReset();
  desktopAutomationMocks.back.mockReset();
  desktopAutomationMocks.forward.mockReset();
  desktopAutomationMocks.reload.mockReset();
  desktopAutomationMocks.click.mockReset();
  desktopAutomationMocks.type.mockReset();
  desktopAutomationMocks.press.mockReset();
  desktopAutomationMocks.scroll.mockReset();
  desktopAutomationMocks.wait.mockReset();
  desktopAutomationMocks.content.mockReset();
  desktopAutomationMocks.snapshot.mockReset();
  desktopAutomationMocks.screenshot.mockReset();

  desktopAutomationMocks.status.mockResolvedValue({ enabled: true, started: false });
  desktopAutomationMocks.probeBrowser.mockResolvedValue({
    available: false,
    engine: null,
    reason: 'browser-missing',
    installable: true,
    source: null,
    expectedRevision: null,
    executablePath: null,
  });
  desktopAutomationMocks.start.mockResolvedValue(undefined);
  desktopAutomationMocks.goto.mockResolvedValue(undefined);
  desktopAutomationMocks.back.mockResolvedValue(undefined);
  desktopAutomationMocks.forward.mockResolvedValue(undefined);
  desktopAutomationMocks.reload.mockResolvedValue(undefined);
  desktopAutomationMocks.click.mockResolvedValue(undefined);
  desktopAutomationMocks.type.mockResolvedValue(undefined);
  desktopAutomationMocks.press.mockResolvedValue(undefined);
  desktopAutomationMocks.scroll.mockResolvedValue(undefined);
  desktopAutomationMocks.wait.mockResolvedValue(undefined);
  desktopAutomationMocks.content.mockResolvedValue('<html lang="zh"></html>');
  desktopAutomationMocks.snapshot.mockResolvedValue({
    currentPageId: 'page-1',
    openPages: ['page-1'],
    url: 'https://example.com/',
    title: 'Example',
  });
  desktopAutomationMocks.screenshot.mockResolvedValue('base64-image');
});

describe('desktop automation routes', () => {
  it('GET /desktop-automation/status 返回 manager 状态', async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: 'GET',
      url: '/desktop-automation/status',
      headers: { authorization: bearer(app) },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      enabled: true,
      started: false,
      pluginEnabled: false,
      supported: false,
    });
    expect(response.json().liveView).toMatchObject({
      available: false,
      engine: null,
      screencast: false,
      reason: 'browser live view is disabled in this runtime',
    });
    await app.close();
  });

  it('GET /desktop-automation/status 读取当前用户的浏览器自动化插件开关', async () => {
    const db = await import('../../infra/db.js');
    db.sqliteRun(
      `INSERT INTO user_settings (user_id, key, value) VALUES (?, 'plugin_settings', ?)
       ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value`,
      [DESKTOP_USER_ID, JSON.stringify({ desktopAutomation: { enabled: true } })],
    );

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/desktop-automation/status',
        headers: { authorization: bearer(app) },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        enabled: true,
        started: false,
        pluginEnabled: true,
        // 运行环境已启用且插件已开启，但本测试环境下浏览器不可用。
        supported: false,
      });
    } finally {
      db.sqliteRun("DELETE FROM user_settings WHERE user_id = ? AND key = 'plugin_settings'", [
        DESKTOP_USER_ID,
      ]);
      await app.close();
    }
  });

  it('POST /desktop-automation/start 在 disabled runtime 时返回 503 + 结构化错误', async () => {
    desktopAutomationMocks.start.mockRejectedValueOnce(
      new Error('desktop-only automation is disabled in this runtime'),
    );

    const app = await buildApp();
    const response = await app.inject({
      method: 'POST',
      url: '/desktop-automation/start',
      headers: {
        authorization: bearer(app),
        'content-type': 'application/json',
      },
      payload: {},
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      error: '当前运行环境未启用桌面自动化。',
      code: 'desktop_automation_disabled',
    });
    await app.close();
  });

  it('POST /desktop-automation/click 在未知异常时返回 500 + 原始消息', async () => {
    desktopAutomationMocks.click.mockRejectedValueOnce(new Error('selector not found'));

    const app = await buildApp();
    const response = await app.inject({
      method: 'POST',
      url: '/desktop-automation/click',
      headers: {
        authorization: bearer(app),
        'content-type': 'application/json',
      },
      payload: { selector: '#submit' },
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({
      error: 'selector not found',
      code: 'desktop_automation_failed',
    });
    await app.close();
  });

  it('POST /desktop-automation/press 会把 selector 与 key 转给 manager', async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: 'POST',
      url: '/desktop-automation/press',
      headers: {
        authorization: bearer(app),
        'content-type': 'application/json',
      },
      payload: { selector: '#query', key: 'Enter' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect(desktopAutomationMocks.press).toHaveBeenCalledWith('#query', 'Enter');
    await app.close();
  });

  it('POST /desktop-automation/scroll 会使用默认向下滚动方向', async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: 'POST',
      url: '/desktop-automation/scroll',
      headers: {
        authorization: bearer(app),
        'content-type': 'application/json',
      },
      payload: { amount: 600 },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect(desktopAutomationMocks.scroll).toHaveBeenCalledWith('down', 600);
    await app.close();
  });

  it('POST /desktop-automation/content 返回页面 HTML 内容', async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: 'POST',
      url: '/desktop-automation/content',
      headers: { authorization: bearer(app) },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ content: '<html lang="zh"></html>' });
    await app.close();
  });

  it('POST /desktop-automation/snapshot 返回当前页面快照', async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: 'POST',
      url: '/desktop-automation/snapshot',
      headers: { authorization: bearer(app) },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      snapshot: {
        currentPageId: 'page-1',
        openPages: ['page-1'],
        url: 'https://example.com/',
        title: 'Example',
      },
    });
    await app.close();
  });
});
