import { createSshClient, type SSHConnectionEntry } from '@openAwork/web-client';

/**
 * SSH 配置候选的短时缓存。
 *
 * `@` 菜单每次打开都会拉取候选；`/ssh/connections` 虽是轻量查询，但在网关拥塞或
 * 浏览器连接池紧张时可能拖慢菜单。这里做 30s TTL 缓存 + 在途请求合并：反复开关
 * 菜单不再重复发请求，且多个输入框实例同时打开只共享一次请求。
 */
const SSH_CONNECTIONS_CACHE_TTL_MS = 30_000;

/**
 * 列表请求的客户端超时上限。
 *
 * `fetchWithTimeout` 默认 20s 是按读 JSON 接口定的；对菜单候选来说等待过久只会让
 * 用户以为卡死。5s 足够本地/内网网关返回，超时后菜单仍可正常用文件 / Bot 候选。
 */
const SSH_CONNECTIONS_TIMEOUT_MS = 5_000;

interface SshConnectionsCacheEntry {
  connections: SSHConnectionEntry[];
  fetchedAt: number;
}

const cache = new Map<string, SshConnectionsCacheEntry>();
const inFlight = new Map<string, Promise<SSHConnectionEntry[]>>();

/** 读取未过期的缓存列表；未命中 / 已过期返回 null。 */
export function getCachedSshConnections(gatewayUrl: string): SSHConnectionEntry[] | null {
  const entry = cache.get(gatewayUrl);
  if (!entry) return null;
  if (Date.now() - entry.fetchedAt >= SSH_CONNECTIONS_CACHE_TTL_MS) return null;
  return entry.connections;
}

/** 读取 SSH 连接列表：命中缓存直接返回，否则发起请求并合并同 key 在途请求。 */
export function loadSshConnections(
  gatewayUrl: string,
  token: string,
): Promise<SSHConnectionEntry[]> {
  const cached = getCachedSshConnections(gatewayUrl);
  if (cached) return Promise.resolve(cached);

  const running = inFlight.get(gatewayUrl);
  if (running) return running;

  const pending = createSshClient(gatewayUrl)
    .list(token, { timeoutMs: SSH_CONNECTIONS_TIMEOUT_MS })
    .then((connections) => {
      cache.set(gatewayUrl, { connections, fetchedAt: Date.now() });
      return connections;
    })
    .finally(() => {
      if (inFlight.get(gatewayUrl) === pending) {
        inFlight.delete(gatewayUrl);
      }
    });
  inFlight.set(gatewayUrl, pending);
  return pending;
}

/** 测试用：清空缓存与在途表。 */
export function invalidateSshConnectionsCache(): void {
  cache.clear();
  inFlight.clear();
}
