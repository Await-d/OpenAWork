/**
 * CDP `Network.requestWillBeSent` 与 Playwright `page.on('request')` 的请求配对。
 *
 * 两条事件来自不同的 CDP session，到达顺序不保证，因此不能靠「谁先到谁出队」；
 * 这里按 `METHOD + URL` 与时间邻近度做双向配对，任一侧事件到达后都可推进，
 * 同时给待配对队列与 `recordId → requestId` 映射设上限，避免长期运行无界增长。
 */

export interface PendingCdpRequest {
  requestId: string;
  method: string;
  url: string;
  receivedAt: number;
  claimed: boolean;
}

export interface PendingNetworkMatch {
  readonly method: string;
  readonly url: string;
  readonly startedAt: number;
}

/** 待配对条目上限（CDP 侧与 Playwright 侧各自适用）。 */
export const BROWSER_AUTOMATION_NETWORK_PAIRING_LIMIT = 400;

/** `record.id → CDP requestId` 映射上限（大于网络记录环形缓冲上限）。 */
export const BROWSER_AUTOMATION_NETWORK_MAPPING_LIMIT = 500;

/** 两条事件通道允许的最大时间偏差。 */
const MAX_PAIRING_SKEW_MS = 10_000;

export function pairNetworkRequests(
  cdpRequests: PendingCdpRequest[],
  matches: Map<string, PendingNetworkMatch>,
  mapping: Map<string, string>,
): void {
  if (matches.size > 0 && cdpRequests.length > 0) {
    for (const [recordId, record] of matches) {
      let bestIndex = -1;
      let bestDelta = Number.POSITIVE_INFINITY;
      for (let index = 0; index < cdpRequests.length; index += 1) {
        const candidate = cdpRequests[index];
        if (!candidate || candidate.claimed) continue;
        if (candidate.method !== record.method || candidate.url !== record.url) continue;
        const delta = Math.abs(candidate.receivedAt - record.startedAt);
        if (delta <= MAX_PAIRING_SKEW_MS && delta < bestDelta) {
          bestDelta = delta;
          bestIndex = index;
        }
      }
      if (bestIndex >= 0) {
        const matched = cdpRequests[bestIndex];
        if (matched) {
          matched.claimed = true;
          mapping.set(recordId, matched.requestId);
          matches.delete(recordId);
        }
      }
    }

    for (let index = cdpRequests.length - 1; index >= 0; index -= 1) {
      if (cdpRequests[index]?.claimed) {
        cdpRequests.splice(index, 1);
      }
    }
  }

  while (mapping.size > BROWSER_AUTOMATION_NETWORK_MAPPING_LIMIT) {
    const oldest = mapping.keys().next().value;
    if (oldest === undefined) break;
    mapping.delete(oldest);
  }
}

export function trimPendingNetworkState(
  cdpRequests: PendingCdpRequest[],
  matches: Map<string, PendingNetworkMatch>,
): void {
  if (cdpRequests.length > BROWSER_AUTOMATION_NETWORK_PAIRING_LIMIT) {
    cdpRequests.splice(0, cdpRequests.length - BROWSER_AUTOMATION_NETWORK_PAIRING_LIMIT);
  }
  while (matches.size > BROWSER_AUTOMATION_NETWORK_PAIRING_LIMIT) {
    const oldest = matches.keys().next().value;
    if (oldest === undefined) break;
    matches.delete(oldest);
  }
}
