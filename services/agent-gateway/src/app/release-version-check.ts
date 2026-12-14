/**
 * Resolve the latest published app version from GitHub Releases.
 *
 * Historical bug: `/settings/version` queried
 * `https://registry.npmjs.org/@openAwork/agent-gateway/latest`, but the
 * package is `private: true` and has never been published. That made the
 * About / Settings "检查更新" button a no-op for every release build.
 *
 * The desktop installer already publishes Tauri updater manifests; this
 * helper reads the same channel endpoints from `@openAwork/shared`.
 */

import {
  normalizeUpdateChannel,
  RELEASE_ENDPOINTS,
  GITHUB_PROXIES,
  type UpdateChannel,
} from '@openAwork/shared';

export type { UpdateChannel };

export interface ReleaseVersionCheckResult {
  latestVersion: string | null;
  updateAvailable: boolean;
  checkError: string | null;
  /** Which endpoint produced the result (channel json or github-api). */
  source: UpdateChannel | 'github-api' | null;
  /** Requested / resolved channel used for this check. */
  channel: UpdateChannel;
}

export interface ReleaseVersionCheckOptions {
  currentVersion: string;
  /**
   * Desktop update channel. Defaults to `preview` (current active published
   * channel). When set, only that channel's latest.json is tried before the
   * GitHub API fallback — matching the channel-aware Tauri updater.
   */
  channel?: string | null;
  fetchImpl?: typeof fetch;
  /** 单次出站请求超时，默认 4s（见 `DEFAULT_ATTEMPT_TIMEOUT_MS`）。 */
  timeoutMs?: number;
  /**
   * 整次检查的总预算，默认 12s（见 `DEFAULT_TOTAL_BUDGET_MS`）。
   * 预算耗尽立即返回已有结论，绝不再起新请求。
   */
  totalBudgetMs?: number;
  /**
   * 结果缓存 TTL。默认 0（不缓存）——测试与自定义端点各自注入 fetchImpl，
   * 默认开启会让不同用例互相污染；HTTP 路由层显式传 60s 开启。
   */
  cacheTtlMs?: number;
  endpoints?: {
    previewLatestJson?: string;
    stableLatestJson?: string;
    githubLatestApi?: string;
  };
}

/** 一个可尝试的版本来源。 */
interface ReleaseCandidate {
  source: ReleaseVersionCheckResult['source'];
  url: string;
  parse: (payload: unknown) => string | null;
  accept?: string;
}

/**
 * 单次出站请求的默认超时。
 *
 * 原来是 5s；配合 12 个候选**串行**，最坏会把一次「检查更新」拖到 60s，
 * 而前端 `DEFAULT_FETCH_TIMEOUT_MS` 只有 20s —— 用户看到 499，网关却还在
 * 后台把剩余候选跑完。4s 是「慢网络也能出结果」与「不让用户干等」的折中。
 */
const DEFAULT_ATTEMPT_TIMEOUT_MS = 4_000;

/**
 * 整次检查的总预算：三批（直连 / 代理 latest.json / 代理 GitHub API）
 * 各最多 4s。候选列表以后怎么扩，单次调用都不会超过这个预算 ——
 * 这是 `/settings/version` 不再触发前端 20s 超时的硬保证。
 */
const DEFAULT_TOTAL_BUDGET_MS = 12_000;

/** 成功结果缓存 TTL：路由层复用这个值，避免两处各写一个数字。 */
export const RELEASE_VERSION_CACHE_TTL_MS = 60_000;

/** 失败结果缓存：网络不通时避免每次打开设置页都重跑一遍探测。 */
const FAILURE_CACHE_TTL_MS = 30_000;

interface ReleaseVersionCacheEntry {
  expiresAt: number;
  result: ReleaseVersionCheckResult;
}

const resultCache = new Map<string, ReleaseVersionCacheEntry>();

/** 清空版本检查缓存（测试与「强制刷新」共用）。 */
export function clearReleaseVersionCache(): void {
  resultCache.clear();
}

function cacheKeyFor(channel: UpdateChannel, currentVersion: string): string {
  return `${channel}|${currentVersion}`;
}

/**
 * 批内「首个成功即返回」。
 *
 * 不用 `Promise.all`：同一批里有 4 个镜像时，all 要等最慢的那个（最长 4s），
 * 而用户只关心第一个能用的结果。失败的请求不会被打断，最迟在各自的
 * `AbortSignal.timeout` 到点时自行结束（不阻塞返回）。
 */
function firstSuccess<T>(promises: Array<Promise<T | null>>): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    let pending = promises.length;
    let settled = false;
    if (pending === 0) {
      resolve(null);
      return;
    }

    const finish = (value: T | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    for (const promise of promises) {
      promise.then(
        (value) => {
          if (value !== null) {
            finish(value);
            return;
          }
          pending -= 1;
          if (pending === 0) finish(null);
        },
        () => {
          // `fetchJson` 内部已吞掉网络错误，这里只兜底意外 reject。
          pending -= 1;
          if (pending === 0) finish(null);
        },
      );
    }
  });
}

export function normalizeReleaseVersion(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  // Strip optional +build metadata (assembly informational versions) before compare/display.
  let trimmed = raw.trim();
  const plusIndex = trimmed.indexOf('+');
  if (plusIndex >= 0) {
    trimmed = trimmed.slice(0, plusIndex);
  }
  trimmed = trimmed.replace(/^v/i, '').trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseVersionParts(version: string): number[] {
  return version
    .trim()
    .replace(/^v/i, '')
    .split(/[.+-]/)
    .map((part) => {
      const match = part.match(/^\d+/);
      return match ? Number.parseInt(match[0], 10) : 0;
    });
}

/** Return true when `candidate` is strictly newer than `current`. */
export function isNewerReleaseVersion(candidate: string, current: string): boolean {
  const left = parseVersionParts(candidate);
  const right = parseVersionParts(current);
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const a = left[i] ?? 0;
    const b = right[i] ?? 0;
    if (a > b) return true;
    if (a < b) return false;
  }
  return false;
}

async function fetchJson(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  accept = 'application/json',
): Promise<unknown> {
  try {
    const response = await fetchImpl(url, {
      headers: {
        Accept: accept,
        'User-Agent': 'OpenAWork-gateway-version-check',
      },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    });
    if (!response.ok) return null;
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}

function versionFromUpdaterJson(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const version = (payload as { version?: unknown }).version;
  return typeof version === 'string' ? normalizeReleaseVersion(version) : null;
}

function versionFromGithubReleaseApi(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as { tag_name?: unknown; name?: unknown };
  return (
    normalizeReleaseVersion(typeof record.tag_name === 'string' ? record.tag_name : null) ??
    normalizeReleaseVersion(typeof record.name === 'string' ? record.name : null)
  );
}

/**
 * Check GitHub release manifests for a version newer than `currentVersion`.
 *
 * Channel-aware: tries the requested channel's latest.json first, then GitHub
 * Releases API. This matches the desktop updater's channel selection so the
 * About status card and install path stay consistent.
 */
export async function checkLatestReleaseVersion(
  options: ReleaseVersionCheckOptions,
): Promise<ReleaseVersionCheckResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const attemptTimeoutMs = options.timeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
  const totalBudgetMs = options.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS;
  const channel = normalizeUpdateChannel(options.channel, 'preview');
  const endpoints = {
    previewLatestJson: options.endpoints?.previewLatestJson ?? RELEASE_ENDPOINTS.previewLatestJson,
    stableLatestJson: options.endpoints?.stableLatestJson ?? RELEASE_ENDPOINTS.stableLatestJson,
    githubLatestApi: options.endpoints?.githubLatestApi ?? RELEASE_ENDPOINTS.githubLatestApi,
  };

  const currentVersion = normalizeReleaseVersion(options.currentVersion) ?? options.currentVersion;
  const channelLatestJson =
    channel === 'preview' ? endpoints.previewLatestJson : endpoints.stableLatestJson;

  // 自定义端点意味着调用方在做定向探测（测试 / 自建镜像），缓存会串结果。
  const cacheEnabled = (options.cacheTtlMs ?? 0) > 0 && options.endpoints === undefined;
  const cacheTtlMs = options.cacheTtlMs ?? 0;
  const cacheKey = cacheKeyFor(channel, currentVersion);
  if (cacheEnabled) {
    const cached = resultCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.result;
    }
  }

  const remember = (result: ReleaseVersionCheckResult): ReleaseVersionCheckResult => {
    if (cacheEnabled) {
      const ttl =
        result.checkError === null ? cacheTtlMs : Math.min(cacheTtlMs, FAILURE_CACHE_TTL_MS);
      resultCache.set(cacheKey, { expiresAt: Date.now() + ttl, result });
    }
    return result;
  };

  const directCandidates: ReleaseCandidate[] = [
    {
      source: channel,
      url: channelLatestJson,
      parse: versionFromUpdaterJson,
    },
    {
      source: 'github-api',
      url: endpoints.githubLatestApi,
      parse: versionFromGithubReleaseApi,
      accept: 'application/vnd.github+json',
    },
  ];

  // When direct GitHub access fails (China mainland / firewall), fall back to
  // proxy/mirror services that cache GitHub release assets. Proxy latest.json
  // and proxy GitHub API stay in separate batches: the API route is the least
  // likely to work through a release-asset mirror, so it only runs after the
  // cheap route has been exhausted.
  const proxyLatestCandidates: ReleaseCandidate[] = GITHUB_PROXIES.map((proxy) => ({
    source: `${channel}-proxy` as ReleaseVersionCheckResult['source'],
    url: `${proxy.prefix}${channelLatestJson}`,
    parse: versionFromUpdaterJson,
  }));

  const proxyApiCandidates: ReleaseCandidate[] = GITHUB_PROXIES.map((proxy) => ({
    source: 'github-api-proxy' as ReleaseVersionCheckResult['source'],
    url: `${proxy.prefix}${endpoints.githubLatestApi}`,
    parse: versionFromGithubReleaseApi,
    accept: 'application/vnd.github+json',
  }));

  // 批次内并发、批次间串行：同一批里最快的成功者直接胜出，
  // 最坏耗时 = 批数 × 单次超时，与候选总数无关。
  const batches: ReleaseCandidate[][] = [
    directCandidates,
    proxyLatestCandidates,
    proxyApiCandidates,
  ];

  const deadline = Date.now() + totalBudgetMs;
  let sawNetworkAttempt = false;

  for (const batch of batches) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const perAttemptMs = Math.max(1, Math.min(attemptTimeoutMs, remaining));
    sawNetworkAttempt = true;

    const hit = await firstSuccess(
      batch.map(async (candidate) => {
        const payload = await fetchJson(
          candidate.url,
          fetchImpl,
          perAttemptMs,
          candidate.accept ?? 'application/json',
        );
        if (payload == null) return null;
        const latestVersion = candidate.parse(payload);
        return latestVersion ? { candidate, latestVersion } : null;
      }),
    );

    if (hit) {
      return remember({
        latestVersion: hit.latestVersion,
        updateAvailable: isNewerReleaseVersion(hit.latestVersion, currentVersion),
        checkError: null,
        source: hit.candidate.source,
        channel,
      });
    }
  }

  return remember({
    latestVersion: null,
    updateAvailable: false,
    checkError: sawNetworkAttempt
      ? 'Unable to reach GitHub releases or mirrors'
      : 'Unable to check for updates',
    source: null,
    channel,
  });
}
