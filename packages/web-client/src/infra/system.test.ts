import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_FETCH_TIMEOUT_MS, HttpError } from '../gateway/http.js';
import { createGatewayStorageClient } from './system.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('createGatewayStorageClient', () => {
  it('read 请求 /sessions/system/storage 并透传服务端路径', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('http://localhost:3000/sessions/system/storage');
      expect((init?.headers as Record<string, string> | undefined)?.['Authorization']).toBe(
        'Bearer token-1',
      );
      return {
        ok: true,
        status: 200,
        json: async () => ({
          dataDir: '/var/lib/openawork',
          dataDirSource: 'env',
          databasePath: '/var/lib/openawork/openAwork.db',
          databasePathSource: 'default',
          containerized: true,
          platform: 'linux',
        }),
      } as unknown as Response;
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const client = createGatewayStorageClient('http://localhost:3000');
    const result = await client.read('token-1');

    expect(result.dataDir).toBe('/var/lib/openawork');
    expect(result.dataDirSource).toBe('env');
    expect(result.containerized).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('401 时给出认证失效提示', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 401,
        json: async () => ({ error: 'unauthorized' }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const client = createGatewayStorageClient('http://localhost:3000');
    await expect(client.read('token-1')).rejects.toBeInstanceOf(HttpError);
    await expect(client.read('token-1')).rejects.toThrow('认证失效');
  });

  it('404 时提示升级网关（旧网关没有这个接口）', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 404,
        json: async () => ({}),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const client = createGatewayStorageClient('http://localhost:3000');
    await expect(client.read('token-1')).rejects.toThrow('不支持存储信息接口');
  });

  it('网络异常归一成可读错误，而不是裸 fetch failed', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;

    const client = createGatewayStorageClient('http://localhost:3000');
    await expect(client.read('token-1')).rejects.toThrow('网络异常');
  });

  it('readConfig 用 GET 读 /sessions/system/config', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('http://localhost:3000/sessions/system/config');
      expect(init?.method ?? 'GET').toBe('GET');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          bootstrap: { port: 4100 },
          bootstrapPath: '/etc/openawork/gateway-bootstrap.json',
          bootstrapPersistent: true,
          effective: { port: 3000, dataDir: '/var/lib/openawork', dataDirSource: 'env' },
          pendingKeys: ['port'],
        }),
      } as unknown as Response;
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const config = await createGatewayStorageClient('http://localhost:3000').readConfig('token-1');
    expect(config.effective.port).toBe(3000);
    expect(config.pendingKeys).toEqual(['port']);
  });

  it('updateConfig 用 PUT 提交端口，null 表示删除该键', async () => {
    const bodies: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('http://localhost:3000/sessions/system/config');
      expect(init?.method).toBe('PUT');
      bodies.push(String(init?.body ?? ''));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          bootstrap: null,
          bootstrapPath: '/etc/openawork/gateway-bootstrap.json',
          bootstrapPersistent: true,
          effective: { port: 3000, dataDir: '/var/lib/openawork', dataDirSource: 'env' },
          pendingKeys: [],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const client = createGatewayStorageClient('http://localhost:3000');
    await client.updateConfig('token-1', { port: 4100 });
    await client.updateConfig('token-1', { port: null });

    expect(JSON.parse(bodies[0] ?? '{}')).toEqual({ port: 4100 });
    // `null` 必须原样发出：服务端靠它区分「不改」与「删除回落到 env」。
    expect(JSON.parse(bodies[1] ?? '{}')).toEqual({ port: null });
  });

  it('migrate 用 POST 提交目标目录并透传结果', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('http://localhost:3000/sessions/system/storage/migrate');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body ?? '{}'))).toEqual({ targetDir: '/data/new' });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          from: '/var/lib/openawork',
          to: '/data/new',
          filesCopied: 12,
          bytesCopied: 2048,
          databaseSnapshotBytes: 1024,
          previousDirRetained: true,
          restartRequired: true,
          storage: {
            dataDir: '/data/new',
            dataDirSource: 'bootstrap',
            databasePath: '/var/lib/openawork/openAwork.db',
            databasePathSource: 'default',
            containerized: true,
            platform: 'linux',
            bootedDataDir: '/var/lib/openawork',
            pendingRestart: true,
            bootstrapPath: '/etc/openawork/gateway-bootstrap.json',
            bootstrapPersistent: true,
          },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const result = await createGatewayStorageClient('http://localhost:3000').migrate(
      'token-1',
      '/data/new',
    );
    expect(result.filesCopied).toBe(12);
    expect(result.restartRequired).toBe(true);
    // 迁移响应里带最新 storage，调用方不必再拉一次。
    expect(result.storage.pendingRestart).toBe(true);
  });

  it('rollback 用 POST 且不带 body（目标由服务端从引导配置读）', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('http://localhost:3000/sessions/system/storage/rollback');
      expect(init?.method).toBe('POST');
      // 关键：不传 body。回滚目标是「上一次迁移前的目录」，由服务端决定；
      // 让客户端指定就变成「再迁移一次」。
      expect(init?.body).toBeUndefined();
      return {
        ok: true,
        status: 200,
        json: async () => ({
          from: '/data/new',
          to: '/var/lib/openawork',
          rolledBackTo: '/var/lib/openawork',
          filesCopied: 12,
          bytesCopied: 2048,
          databaseSnapshotBytes: 1024,
          previousDirRetained: true,
          restartRequired: true,
          storage: {
            dataDir: '/var/lib/openawork',
            dataDirSource: 'bootstrap',
            databasePath: '/var/lib/openawork/openAwork.db',
            databasePathSource: 'default',
            containerized: false,
            platform: 'linux',
            bootedDataDir: '/data/new',
            pendingRestart: true,
            bootstrapPath: '/etc/openawork/gateway-bootstrap.json',
            bootstrapPersistent: true,
          },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const result = await createGatewayStorageClient('http://localhost:3000').rollback('token-1');
    expect(result.rolledBackTo).toBe('/var/lib/openawork');
    expect(result.to).toBe('/var/lib/openawork');
  });

  it('写操作的 401 文案与读操作区分开（用户要知道是哪一步失败）', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 401,
        json: async () => ({ error: 'unauthorized' }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const client = createGatewayStorageClient('http://localhost:3000');
    await expect(client.readConfig('token-1')).rejects.toThrow('无权读取');
    await expect(client.updateConfig('token-1', { port: 4100 })).rejects.toThrow('无权修改');
    await expect(client.migrate('token-1', '/data/new')).rejects.toThrow('无权修改');
  });

  it('写操作 404 提示升级网关，而不是「存储信息接口」', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 404,
        json: async () => ({}),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const client = createGatewayStorageClient('http://localhost:3000');
    await expect(client.updateConfig('token-1', { port: 4100 })).rejects.toThrow('不支持配置接口');
  });

  /**
   * 迁移 / 回滚会**同步**拷完整个数据目录（实测真实目录 19GB / 84728 个文件），
   * 耗时是分钟级。若用 `fetchWithTimeout` 的默认 20s，浏览器会先 abort 报「网络异常」
   * **而网关侧仍在继续拷**；用户重试时目标目录已非空，撞上 409「目标目录必须为空」
   * ——数据其实拷好了，用户看到的是连续两次失败。
   *
   * 这条用例直接钉住「不被 20s 默认值 abort」这个行为：推进 21s，请求必须仍挂着。
   * 只断言「传了 timeoutMs」不够——参数传错了位置（比如 set 到 init 外面）同样会挂。
   */
  it('迁移请求不被默认 20s 超时取消（大目录必然超过它）', async () => {
    vi.useFakeTimers();
    try {
      let resolveFetch: ((value: Response) => void) | undefined;
      globalThis.fetch = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      ) as unknown as typeof fetch;

      const client = createGatewayStorageClient('http://localhost:3000');
      const pending = client.migrate('token-1', '/data/new');
      let settled = false;
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );

      await vi.advanceTimersByTimeAsync(DEFAULT_FETCH_TIMEOUT_MS + 1000);
      expect(settled).toBe(false);

      resolveFetch?.({
        ok: true,
        status: 200,
        json: async () => ({ from: '/data/old', to: '/data/new' }),
      } as unknown as Response);
      await vi.advanceTimersByTimeAsync(0);
      await expect(pending).resolves.toMatchObject({ to: '/data/new' });
    } finally {
      vi.useRealTimers();
    }
  });
});
