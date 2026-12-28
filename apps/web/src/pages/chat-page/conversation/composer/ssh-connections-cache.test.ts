// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SSHConnectionEntry } from '@openAwork/web-client';
import {
  getCachedSshConnections,
  invalidateSshConnectionsCache,
  loadSshConnections,
} from './ssh-connections-cache.js';

const originalFetch = globalThis.fetch;

function makeConnection(id: string): SSHConnectionEntry {
  return {
    id,
    name: id,
    host: 'example.com',
    port: 22,
    username: 'deploy',
    status: 'connected',
  };
}

function mockSshFetch(connections: SSHConnectionEntry[]) {
  const fetchSpy = vi.fn(() =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: async () => ({ connections }),
    } as unknown as Response),
  );
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
  return fetchSpy;
}

afterEach(() => {
  invalidateSshConnectionsCache();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('ssh-connections-cache', () => {
  it('并发加载共享同一次请求，并在 TTL 内命中缓存', async () => {
    const fetchSpy = mockSshFetch([makeConnection('conn-1')]);

    const [first, second] = await Promise.all([
      loadSshConnections('http://gateway.test', 'token-1'),
      loadSshConnections('http://gateway.test', 'token-1'),
    ]);
    expect(first).toEqual(second);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(getCachedSshConnections('http://gateway.test')?.map((item) => item.id)).toEqual([
      'conn-1',
    ]);

    await loadSshConnections('http://gateway.test', 'token-1');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('TTL 过期后重新请求并刷新缓存', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const fetchSpy = mockSshFetch([makeConnection('conn-1')]);

    await loadSshConnections('http://gateway.test', 'token-1');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    now += 31_000;
    expect(getCachedSshConnections('http://gateway.test')).toBeNull();
    await loadSshConnections('http://gateway.test', 'token-1');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('按 gatewayUrl 隔离缓存', async () => {
    mockSshFetch([makeConnection('conn-1')]);

    await loadSshConnections('http://gateway-a.test', 'token-1');
    expect(getCachedSshConnections('http://gateway-b.test')).toBeNull();
  });
});
