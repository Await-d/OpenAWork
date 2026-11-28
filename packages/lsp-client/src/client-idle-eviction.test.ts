import { describe, expect, it } from 'vitest';
import { selectIdleClientsToEvict } from './client-idle-eviction.js';

const MINUTE = 60 * 1000;
type FakeClient = { id: string; lastUsedAt: number };

function clientsOf(...lastUsedAtList: number[]): FakeClient[] {
  return lastUsedAtList.map((lastUsedAt, index) => ({ id: `c${index}`, lastUsedAt }));
}

function lastUsedMap(clients: FakeClient[]): Map<FakeClient, number> {
  return new Map(clients.map((client) => [client, client.lastUsedAt]));
}

function ids(clients: FakeClient[]): string[] {
  return clients.map((client) => client.id);
}

describe('selectIdleClientsToEvict', () => {
  it('空列表不淘汰任何东西', () => {
    expect(
      selectIdleClientsToEvict({
        clients: [],
        lastUsedAt: new Map(),
        now: 0,
        idleTtlMs: MINUTE,
        maxLive: 4,
      }),
    ).toEqual([]);
  });

  it('超过数量上限时淘汰最久未使用的那几组', () => {
    const now = 1000 * MINUTE;
    const clients = clientsOf(
      now - 1 * MINUTE,
      now - 2 * MINUTE,
      now - 3 * MINUTE,
      now - 4 * MINUTE,
      now - 5 * MINUTE,
    );

    const victims = selectIdleClientsToEvict({
      clients,
      lastUsedAt: lastUsedMap(clients),
      now,
      idleTtlMs: 0,
      maxLive: 4,
    });

    // 只多出 1 个，且必须是最久未使用的那个（id = c4，最后使用在 5 分钟前）
    expect(ids(victims)).toEqual(['c4']);
  });

  it('空闲超过 TTL 的 client 被淘汰，即使总量没超上限', () => {
    const now = 100 * MINUTE;
    const clients = clientsOf(now - 1 * MINUTE, now - 40 * MINUTE);

    const victims = selectIdleClientsToEvict({
      clients,
      lastUsedAt: lastUsedMap(clients),
      now,
      idleTtlMs: 30 * MINUTE,
      maxLive: 4,
    });

    expect(ids(victims)).toEqual(['c1']);
  });

  it('刚刚 spawn 出来的 client（lastUsedAt === now）不会被自己触发的这轮淘汰掉', () => {
    const now = 100 * MINUTE;
    const clients = clientsOf(now, now - 10 * MINUTE, now - 20 * MINUTE);

    const victims = selectIdleClientsToEvict({
      clients,
      lastUsedAt: lastUsedMap(clients),
      now,
      idleTtlMs: 30 * MINUTE,
      maxLive: 2,
    });

    // 只按数量上限淘汰排名第 3 的旧 client，新 client 保留
    expect(ids(victims)).toEqual(['c2']);
  });

  it('maxLive 与 idleTtlMs 都 <= 0 时完全关闭淘汰（排障用的旧行为）', () => {
    const now = 1000 * MINUTE;
    const clients = clientsOf(now - 999 * MINUTE, now - 500 * MINUTE, now - 1 * MINUTE);

    expect(
      selectIdleClientsToEvict({
        clients,
        lastUsedAt: lastUsedMap(clients),
        now,
        idleTtlMs: 0,
        maxLive: 0,
      }),
    ).toEqual([]);
  });

  it('两条判据同时命中时不会重复同一个 client', () => {
    const now = 1000 * MINUTE;
    const clients = clientsOf(now - 1 * MINUTE, now - 2 * MINUTE, now - 60 * MINUTE);

    const victims = selectIdleClientsToEvict({
      clients,
      lastUsedAt: lastUsedMap(clients),
      now,
      idleTtlMs: 30 * MINUTE,
      maxLive: 2,
    });

    expect(ids(victims)).toEqual(['c2']);
    expect(new Set(ids(victims)).size).toBe(victims.length);
  });
});
