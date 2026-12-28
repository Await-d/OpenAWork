import { describe, expect, it } from 'vitest';

import {
  BROWSER_AUTOMATION_NETWORK_MAPPING_LIMIT,
  BROWSER_AUTOMATION_NETWORK_PAIRING_LIMIT,
  pairNetworkRequests,
  trimPendingNetworkState,
  type PendingCdpRequest,
  type PendingNetworkMatch,
} from './network-pairing.js';

function cdpRequest(
  overrides: Partial<PendingCdpRequest> & { requestId: string },
): PendingCdpRequest {
  return {
    method: 'GET',
    url: 'https://example.test/api',
    receivedAt: 1000,
    claimed: false,
    ...overrides,
  };
}

function match(overrides: Partial<PendingNetworkMatch> = {}): PendingNetworkMatch {
  return { method: 'GET', url: 'https://example.test/api', startedAt: 1000, ...overrides };
}

describe('pairNetworkRequests', () => {
  it('CDP 事件晚于 Playwright 请求到达时仍能配对', () => {
    const cdp: PendingCdpRequest[] = [];
    const matches = new Map<string, PendingNetworkMatch>([['req-1', match()]]);
    const mapping = new Map<string, string>();

    // Playwright 先到：尚无可配对项。
    pairNetworkRequests(cdp, matches, mapping);
    expect(mapping.size).toBe(0);

    // CDP 后到：配对成功。
    cdp.push(cdpRequest({ requestId: 'cdp-1', receivedAt: 1050 }));
    pairNetworkRequests(cdp, matches, mapping);
    expect(mapping.get('req-1')).toBe('cdp-1');
    expect(matches.size).toBe(0);
    expect(cdp).toHaveLength(0);
  });

  it('CDP 事件先到、Playwright 请求后到时同样配对', () => {
    const cdp = [cdpRequest({ requestId: 'cdp-1' })];
    const matches = new Map<string, PendingNetworkMatch>();
    const mapping = new Map<string, string>();

    pairNetworkRequests(cdp, matches, mapping);
    expect(mapping.size).toBe(0);

    matches.set('req-1', match({ startedAt: 1200 }));
    pairNetworkRequests(cdp, matches, mapping);
    expect(mapping.get('req-1')).toBe('cdp-1');
  });

  it('同名并发请求按时间差最小者优先，且不会复用已配对条目', () => {
    const cdp = [
      cdpRequest({ requestId: 'cdp-early', receivedAt: 1000 }),
      cdpRequest({ requestId: 'cdp-late', receivedAt: 5000 }),
    ];
    const matches = new Map<string, PendingNetworkMatch>([
      ['req-late', match({ startedAt: 4950 })],
      ['req-early', match({ startedAt: 1010 })],
    ]);
    const mapping = new Map<string, string>();

    pairNetworkRequests(cdp, matches, mapping);
    expect(mapping.get('req-late')).toBe('cdp-late');
    expect(mapping.get('req-early')).toBe('cdp-early');
    expect(cdp).toHaveLength(0);
  });

  it('方法/URL 不同或时间偏差过大时不配对', () => {
    const cdp = [
      cdpRequest({ requestId: 'cdp-post', method: 'POST' }),
      cdpRequest({ requestId: 'cdp-other-url', url: 'https://example.test/other' }),
      cdpRequest({ requestId: 'cdp-too-old', receivedAt: 0 }),
    ];
    const matches = new Map<string, PendingNetworkMatch>([['req-1', match({ startedAt: 60_000 })]]);
    const mapping = new Map<string, string>();

    pairNetworkRequests(cdp, matches, mapping);
    expect(mapping.size).toBe(0);
    expect(matches.size).toBe(1);
  });

  it('待配对队列与映射均有上限', () => {
    const cdp: PendingCdpRequest[] = [];
    const matches = new Map<string, PendingNetworkMatch>();
    for (let i = 0; i < BROWSER_AUTOMATION_NETWORK_PAIRING_LIMIT + 10; i += 1) {
      cdp.push(cdpRequest({ requestId: `cdp-${i}` }));
      matches.set(`req-${i}`, match());
    }
    trimPendingNetworkState(cdp, matches);
    expect(cdp.length).toBe(BROWSER_AUTOMATION_NETWORK_PAIRING_LIMIT);
    expect(matches.size).toBe(BROWSER_AUTOMATION_NETWORK_PAIRING_LIMIT);
    expect(cdp[0]?.requestId).toBe('cdp-10');

    const mapping = new Map<string, string>();
    for (let i = 0; i < BROWSER_AUTOMATION_NETWORK_MAPPING_LIMIT + 5; i += 1) {
      mapping.set(`req-${i}`, `cdp-${i}`);
    }
    pairNetworkRequests([], new Map(), mapping);
    expect(mapping.size).toBe(BROWSER_AUTOMATION_NETWORK_MAPPING_LIMIT);
    expect(mapping.has('req-0')).toBe(false);
    expect(mapping.has(`req-${BROWSER_AUTOMATION_NETWORK_MAPPING_LIMIT + 4}`)).toBe(true);
  });
});
