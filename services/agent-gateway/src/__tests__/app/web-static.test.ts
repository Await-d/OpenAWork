/**
 * web-static 与根 404 处理器的组合回归测试。
 *
 * 历史故障：`registerErrorHandler` 与 `webStaticPlugin` 各自在根封装上下文调用
 * `setNotFoundHandler`，Fastify 对同一前缀的重复注册直接抛
 * `FST_ERR_NOT_FOUND_HANDLER_ALREADY_SET`。异常沿启动链路冒泡把网关进程打挂，
 * 桌面端 sidecar 因此永远等不到健康检查（表现为网关启动失败、托盘红点）。
 *
 * 本文件锁定两条不变量：
 * 1. 根 404 处理器只注册一次，SPA 兜底经注入点合入，两者共存不再抛错；
 * 2. 静态托管这类可选能力不可用时降级为 API-only，不连带网关启动一起失败。
 *
 * **第 2 条的两条降级路径，覆盖是不对称的（改动前必读）**：
 * - `index.html` 缺失 → warn `skipping static handler` → 返回。**已覆盖**，见最后一个用例。
 * - `app.register(fastifyStatic)` 抛错 → catch → warn `初始化失败，降级为 API-only` → 返回。
 *   **未覆盖，这是有意的。**
 *
 * catch 分支当前**无法构造真实触发条件**：实现已不在插件内调用 `setNotFoundHandler`
 * （SPA 兜底改由根 404 处理器统一实现），而 `resolveWebDistPath` 已保证 `root` 是存在的
 * 目录，`@fastify/static` 在正常输入下不会抛。要覆盖它只能 mock 模块、并按用例切换行为，
 * 会牵连同文件另外三个用例 —— 收益与风险不成比例。
 *
 * 它保留为**纯防御代码**：一旦将来有新增的 register 期异常（例如又有谁想在这个插件里
 * 注册 404 处理器），catch 会把「插件注册失败」降级成 API-only，而不是打挂 sidecar。
 * 改动这段逻辑时请手工验证一次，**不要以为它被测着**。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename, dirname } from 'node:path';
import { registerErrorHandler } from '../../infra/error-handler.js';
import webStaticPlugin from '../../app/web-static.js';

const INDEX_HTML = '<!doctype html><html><body>OpenAWork SPA</body></html>';

const LEVEL_WARN = 40;

interface LogEntry {
  level: number;
  msg: string;
}

interface TestApp {
  app: FastifyInstance;
  entries: LogEntry[];
}

let webDistDir = '';
let previousWebDist: string | undefined;

beforeEach(async () => {
  webDistDir = await mkdtemp(join(tmpdir(), 'openawork-web-static-'));
  await mkdir(join(webDistDir, 'assets'));
  await writeFile(join(webDistDir, 'index.html'), INDEX_HTML);
  await writeFile(join(webDistDir, 'assets', 'app.js'), 'console.log("app");');
  previousWebDist = process.env['OPENAWORK_WEB_DIST'];
  process.env['OPENAWORK_WEB_DIST'] = webDistDir;
});

afterEach(async () => {
  if (previousWebDist === undefined) {
    delete process.env['OPENAWORK_WEB_DIST'];
  } else {
    process.env['OPENAWORK_WEB_DIST'] = previousWebDist;
  }
  await rm(webDistDir, { recursive: true, force: true });
});

async function buildApp(): Promise<TestApp> {
  const entries: LogEntry[] = [];
  const app = Fastify({
    logger: {
      level: 'trace',
      stream: {
        write: (line: string): void => {
          try {
            entries.push(JSON.parse(line) as LogEntry);
          } catch {
            // 非 JSON 行（异常路径下的兜底输出）不参与断言。
          }
        },
      },
    },
  });
  const spaFallback = registerErrorHandler(app);
  await app.register(webStaticPlugin, { spaFallback });
  await app.ready();
  return { app, entries };
}

describe('webStaticPlugin 与根 404 处理器共存', () => {
  it('同时注册不再抛错，HTML 导航交给 SPA 兜底', async () => {
    const { app } = await buildApp();

    const response = await app.inject({
      method: 'GET',
      url: '/sessions/some-session-id',
      headers: { accept: 'text/html,application/xhtml+xml' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.body).toBe(INDEX_HTML);
    await app.close();
  });

  it('API 型 404 维持 JSON 形状与 x-request-id，并留下 warn 记录', async () => {
    const { app, entries } = await buildApp();

    const response = await app.inject({
      method: 'GET',
      url: '/never-registered',
      headers: { accept: 'application/json' },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ statusCode: 404, error: 'Not Found' });
    expect(response.headers['x-request-id']).toBeTruthy();
    expect(
      entries.some((entry) => entry.level === LEVEL_WARN && entry.msg.includes('路由未命中')),
    ).toBe(true);
    await app.close();
  });

  it('静态资源仍按文件返回', async () => {
    const { app } = await buildApp();

    const response = await app.inject({ method: 'GET', url: '/assets/app.js' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('console.log');
    await app.close();
  });

  it('缺少 index.html 时降级为 API-only，不拖垮启动', async () => {
    // 只有 `assets/` 没有 `index.html`：资源能托管但没有 SPA 入口，深链接刷新会 404。
    // 插件据此跳过静态 handler 并降级为 API-only。
    //
    // **不要**再用「把 index.html 改成目录」来造错：实现早已不读它的内容（只把**路径**
    // 注入根 404 处理器，让前端重建后无需重启网关即可生效），而 `existsSync` 对目录同样
    // 返回 true —— 那条 fixture 会走「正常注册」分支，测不到任何降级。
    await rm(join(webDistDir, 'index.html'), { force: true });

    const { app, entries } = await buildApp();
    const response = await app.inject({
      method: 'GET',
      url: '/some-page',
      headers: { accept: 'text/html' },
    });

    expect(
      entries.some(
        (entry) => entry.level === LEVEL_WARN && entry.msg.includes('skipping static handler'),
      ),
    ).toBe(true);
    // 降级后回到 JSON 404（无 SPA 兜底），而不是把 HTML 或异常抛给客户端。
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toContain('application/json');
    await app.close();
  });
});

describe('webStaticPlugin — 上一版前端 chunk 回退', () => {
  function previousDirPath(): string {
    return join(dirname(webDistDir), `.openawork-web-${basename(webDistDir)}.previous`);
  }

  it('当前产物缺失的旧 hash chunk 从 .previous 回退返回，当前产物同名文件优先', async () => {
    const previousDir = previousDirPath();
    await mkdir(join(previousDir, 'assets'), { recursive: true });
    await writeFile(join(previousDir, 'assets', 'ChatPage-old.js'), 'console.log("old chunk");');
    await writeFile(join(previousDir, 'assets', 'app.js'), 'console.log("old app");');
    try {
      const { app } = await buildApp();

      const stale = await app.inject({ method: 'GET', url: '/assets/ChatPage-old.js' });
      expect(stale.statusCode).toBe(200);
      expect(stale.body).toContain('old chunk');

      const current = await app.inject({ method: 'GET', url: '/assets/app.js' });
      expect(current.statusCode).toBe(200);
      expect(current.body).toContain('console.log("app")');
      expect(current.body).not.toContain('old app');

      await app.close();
    } finally {
      await rm(previousDir, { recursive: true, force: true });
    }
  });

  it('两版都不存在的资源仍返回 404 并记录 warn', async () => {
    const { app, entries } = await buildApp();

    const response = await app.inject({ method: 'GET', url: '/assets/missing.js' });

    expect(response.statusCode).toBe(404);
    expect(
      entries.some((entry) => entry.level === LEVEL_WARN && entry.msg.includes('路由未命中')),
    ).toBe(true);
    await app.close();
  });
});
