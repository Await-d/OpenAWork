import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { test as base, type Page } from '@playwright/test';
import { MODEL_ID, startScriptedModel } from './scripted-model.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return port;
}

function startProcess(cwd: string, args: string[], env: NodeJS.ProcessEnv) {
  let log = '';
  const append = (chunk: Buffer | string) => {
    log = (log + chunk.toString()).slice(-100_000);
  };
  const child = spawn('bun', ['--no-env-file', ...args], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  let spawnError: Error | undefined;
  child.on('error', (error) => {
    spawnError = error;
    append(error.message);
  });
  return { child, log: () => log, spawnError: () => spawnError };
}

async function stopProcess(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
  await exited;
  clearTimeout(force);
}

async function waitForHttp(url: string, service: ReturnType<typeof startProcess>) {
  const deadline = performance.now() + 45_000;
  while (performance.now() < deadline) {
    const error = service.spawnError();
    if (error) throw error;
    if (service.child.exitCode !== null || service.child.signalCode !== null) break;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      await response.body?.cancel();
      if (response.ok) return;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
    }
    await delay(150);
  }
  throw new Error('Test server not ready: ' + url);
}

interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}

type GatewayApi = <T>(path: string, method?: string, data?: object) => Promise<T>;

export interface ChatApp {
  webUrl: string;
  gatewayUrl: string;
  api: GatewayApi;
  workspace: string;
  model: Awaited<ReturnType<typeof startScriptedModel>>;
  seedBrowser: (page: Page) => Promise<void>;
  logs: () => { gateway: string; web: string };
}

export const test = base.extend<{ chatPage: Page }, { chatApp: ChatApp }>({
  chatApp: [
    async ({}, use) => {
      const temp = await mkdtemp(join(await realpath(tmpdir()), 'openawork-web-e2e-'));
      const workspace = join(temp, 'workspace');
      const dataDir = join(temp, 'data');
      const email = 'chat-e2e@example.test';
      const password = randomUUID();
      const jwtSecret = randomUUID();
      const env: NodeJS.ProcessEnv = {
        PATH: process.env['PATH'],
        SystemRoot: process.env['SystemRoot'],
        HOME: temp,
        USERPROFILE: temp,
        XDG_CONFIG_HOME: join(temp, 'config'),
        XDG_DATA_HOME: join(temp, 'xdg-data'),
        XDG_CACHE_HOME: join(temp, 'cache'),
        XDG_DOCUMENTS_DIR: join(temp, 'documents'),
        OPENAWORK_APP_VERSION: '0.0.0-test',
      };
      let model: ChatApp['model'] | undefined;
      let gateway: ReturnType<typeof startProcess> | undefined;
      let web: ReturnType<typeof startProcess> | undefined;
      let tokens: AuthTokens | undefined;
      const redact = (text: string) => {
        for (const value of [password, jwtSecret, tokens?.accessToken, tokens?.refreshToken]) {
          if (value) text = text.replaceAll(value, '[redacted]');
        }
        return text.replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]');
      };
      const logs = () => ({ gateway: redact(gateway?.log() ?? ''), web: redact(web?.log() ?? '') });
      try {
        await Promise.all([mkdir(workspace), mkdir(dataDir)]);
        model = await startScriptedModel();
        const gatewayPort = await freePort();
        const gatewayUrl = 'http://127.0.0.1:' + gatewayPort;
        gateway = startProcess(
          join(root, 'services/agent-gateway'),
          [
            '--preload',
            fileURLToPath(new URL('./local-fetch.ts', import.meta.url)),
            'src/index.ts',
          ],
          {
            ...env,
            NODE_ENV: 'test',
            GATEWAY_HOST: '127.0.0.1',
            GATEWAY_PORT: String(gatewayPort),
            OPENAWORK_DATA_DIR: dataDir,
            OPENAWORK_DATABASE_PATH: join(dataDir, 'test.db'),
            OPENAWORK_BOOTSTRAP_PATH: join(temp, 'bootstrap.json'),
            OPENAWORK_ALLOW_INSECURE_LOCALHOST_PROVIDER: '1',
            OPENAWORK_DISABLE_HANDOFF_WATCHER: '1',
            CHAT_E2E_MODEL_ORIGIN: new URL(model.baseUrl).origin,
            WORKSPACE_ROOT: workspace,
            WORKSPACE_ACCESS_MODE: 'restricted',
            ADMIN_EMAIL: email,
            ADMIN_PASSWORD: password,
            JWT_SECRET: jwtSecret,
            JWT_EXPIRES_IN: '1h',
          },
        );
        await waitForHttp(gatewayUrl + '/health', gateway);

        const api: GatewayApi = async <T>(path: string, method = 'GET', data?: object) => {
          const response = await fetch(gatewayUrl + path, {
            method,
            headers: {
              ...(data ? { 'content-type': 'application/json' } : {}),
              ...(tokens ? { authorization: 'Bearer ' + tokens.accessToken } : {}),
            },
            ...(data ? { body: JSON.stringify(data) } : {}),
            signal: AbortSignal.timeout(10_000),
          });
          if (!response.ok)
            throw new Error(
              method + ' ' + path + ' → ' + response.status + ' ' + redact(await response.text()),
            );
          return (await response.json()) as T;
        };
        const auth = await api<AuthTokens>('/auth/login', 'POST', { email, password });
        if (!auth.accessToken || !auth.refreshToken)
          throw new Error('Test gateway did not issue login tokens');
        tokens = auth;
        const selection = { providerId: 'chat-e2e', modelId: MODEL_ID };
        await api('/settings/providers', 'PUT', {
          providers: [
            {
              id: selection.providerId,
              type: 'openai',
              name: 'Chat E2E',
              enabled: true,
              baseUrl: model.baseUrl,
              apiKey: 'loopback-e2e',
              upstreamProtocol: 'chat_completions',
              defaultModels: [{ id: MODEL_ID, label: MODEL_ID, enabled: true }],
            },
          ],
          activeSelection: { chat: selection, fast: selection },
        });

        const webPort = await freePort();
        const webUrl = 'http://127.0.0.1:' + webPort;
        web = startProcess(
          join(root, 'apps/web'),
          [
            'node_modules/vite/bin/vite.js',
            'preview',
            '--host',
            '127.0.0.1',
            '--port',
            String(webPort),
            '--strictPort',
          ],
          env,
        );
        await waitForHttp(webUrl, web);
        await use({
          webUrl,
          gatewayUrl,
          api,
          workspace,
          model,
          logs,
          async seedBrowser(page) {
            await page.route(
              (url) =>
                /^https?:$/.test(url.protocol) &&
                url.origin !== webUrl &&
                url.origin !== gatewayUrl,
              (route) => route.abort(),
            );
            // 令牌由真实登录签发；刷新走应用自己的恢复逻辑，不重新写入。
            await page.addInitScript(
              ({ origin, gatewayUrl, email, accessToken, refreshToken }) => {
                if (location.origin !== origin || localStorage.getItem('auth-store')) return;
                localStorage.setItem('onboarded', '1');
                localStorage.setItem('telemetry_consent_shown', '1');
                localStorage.setItem('telemetry_consent', 'declined');
                localStorage.setItem(
                  'auth-store',
                  JSON.stringify({
                    version: 0,
                    state: {
                      accessToken,
                      refreshToken,
                      email,
                      gatewayUrl,
                      tokenExpiresAt: Date.now() + 3_600_000,
                    },
                  }),
                );
              },
              { origin: webUrl, gatewayUrl, email, ...auth },
            );
          },
        });
      } catch (error) {
        const output = logs();
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${message}\nGateway:\n${output.gateway}\nWeb:\n${output.web}`);
      } finally {
        model?.close();
        await Promise.all([gateway && stopProcess(gateway.child), web && stopProcess(web.child)]);
        await rm(temp, { recursive: true, force: true });
      }
    },
    { scope: 'worker', timeout: 120_000 },
  ],
  chatPage: async ({ page, chatApp }, use, info) => {
    const browserErrors: string[] = [];
    page.on('pageerror', (error) => browserErrors.push(error.stack ?? error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') browserErrors.push('console: ' + message.text());
    });
    await chatApp.seedBrowser(page);
    await use(page);
    if (info.status !== info.expectedStatus) {
      const { gateway, web } = chatApp.logs();
      await info.attach('browser-errors', {
        body: browserErrors.join('\n'),
        contentType: 'text/plain',
      });
      await info.attach('gateway-redacted', { body: gateway, contentType: 'text/plain' });
      await info.attach('web-server', { body: web, contentType: 'text/plain' });
    }
  },
});
