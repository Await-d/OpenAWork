import { describe, expect, it, vi } from 'vitest';
import {
  checkLatestReleaseVersion,
  clearReleaseVersionCache,
  isNewerReleaseVersion,
  normalizeReleaseVersion,
} from '../../app/release-version-check.js';

describe('normalizeReleaseVersion', () => {
  it('strips leading v and trims', () => {
    expect(normalizeReleaseVersion(' v0.8.2 ')).toBe('0.8.2');
    expect(normalizeReleaseVersion('0.8.2')).toBe('0.8.2');
  });

  it('strips +build metadata', () => {
    expect(normalizeReleaseVersion('0.8.3+abc123')).toBe('0.8.3');
    expect(normalizeReleaseVersion('v0.8.3+git.sha')).toBe('0.8.3');
  });

  it('returns null for empty input', () => {
    expect(normalizeReleaseVersion('')).toBeNull();
    expect(normalizeReleaseVersion(null)).toBeNull();
  });
});

describe('isNewerReleaseVersion', () => {
  it('compares semver-ish dotted versions', () => {
    expect(isNewerReleaseVersion('0.8.3', '0.8.2')).toBe(true);
    expect(isNewerReleaseVersion('0.8.2', '0.8.2')).toBe(false);
    expect(isNewerReleaseVersion('0.7.9', '0.8.0')).toBe(false);
    expect(isNewerReleaseVersion('v0.9.0-preview', '0.8.9')).toBe(true);
  });
});

describe('checkLatestReleaseVersion', () => {
  it('uses preview latest.json when channel is preview', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).includes('desktop-latest-preview')) {
        return {
          ok: true,
          json: async () => ({ version: '0.8.3', platforms: {} }),
        };
      }
      throw new Error(`unexpected url ${url}`);
    }) as unknown as typeof fetch;

    const result = await checkLatestReleaseVersion({
      currentVersion: '0.8.0',
      channel: 'preview',
      fetchImpl,
    });

    expect(result).toEqual({
      latestVersion: '0.8.3',
      updateAvailable: true,
      checkError: null,
      source: 'preview',
      channel: 'preview',
    });
  });

  it('uses stable latest.json when channel is stable', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      const href = String(url);
      if (href.includes('desktop-latest-preview')) {
        throw new Error('should not hit preview for stable channel');
      }
      if (href.includes('/releases/latest/download/latest.json')) {
        return {
          ok: true,
          json: async () => ({ version: '0.8.0', platforms: {} }),
        };
      }
      throw new Error(`unexpected url ${url}`);
    }) as unknown as typeof fetch;

    const result = await checkLatestReleaseVersion({
      currentVersion: '0.7.9',
      channel: 'stable',
      fetchImpl,
    });

    expect(result).toEqual({
      latestVersion: '0.8.0',
      updateAvailable: true,
      checkError: null,
      source: 'stable',
      channel: 'stable',
    });
  });

  it('falls back to GitHub API when channel json fails', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (String(url).includes('api.github.com')) {
        return {
          ok: true,
          json: async () => ({ tag_name: 'v0.8.1', name: 'v0.8.1' }),
        };
      }
      return { ok: false, json: async () => ({}) };
    }) as unknown as typeof fetch;

    const result = await checkLatestReleaseVersion({
      currentVersion: '0.8.1',
      channel: 'preview',
      fetchImpl,
    });

    expect(result.latestVersion).toBe('0.8.1');
    expect(result.updateAvailable).toBe(false);
    expect(result.source).toBe('github-api');
    expect(result.channel).toBe('preview');
    expect(result.checkError).toBeNull();
  });

  it('returns a GitHub-oriented error when every endpoint fails', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch;

    const result = await checkLatestReleaseVersion({
      currentVersion: '0.8.0',
      fetchImpl,
    });

    expect(result).toEqual({
      latestVersion: null,
      updateAvailable: false,
      checkError: 'Unable to reach GitHub releases or mirrors',
      source: null,
      channel: 'preview',
    });
  });

  it('falls back to proxy latest.json when direct GitHub fails', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      const href = String(url);
      // Direct GitHub endpoints fail
      const isDirectGitHub =
        (href.includes('github.com') || href.includes('api.github.com')) &&
        !href.includes('gh.llkk.cc') &&
        !href.includes('gh.ddlc.top') &&
        !href.includes('ghproxy.net') &&
        !href.includes('gh-proxy.com');
      if (isDirectGitHub) {
        throw new Error('ETIMEDOUT');
      }
      // Proxy latest.json via gh.llkk.cc succeeds
      if (href.includes('gh.llkk.cc') && href.includes('latest.json')) {
        return {
          ok: true,
          json: async () => ({ version: '0.8.4', platforms: {} }),
        };
      }
      throw new Error(`unexpected url ${url}`);
    }) as unknown as typeof fetch;

    const result = await checkLatestReleaseVersion({
      currentVersion: '0.8.0',
      channel: 'preview',
      fetchImpl,
    });

    expect(result.latestVersion).toBe('0.8.4');
    expect(result.updateAvailable).toBe(true);
    expect(result.source).toBe('preview-proxy');
    expect(result.checkError).toBeNull();
  });

  it('falls back to proxy GitHub API when both direct and proxy latest.json fail', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      const href = String(url);
      // Direct GitHub endpoints fail (only match github.com / api.github.com, not proxy hosts)
      const isDirectGitHub =
        (href.includes('github.com') || href.includes('api.github.com')) &&
        !href.includes('gh.llkk.cc') &&
        !href.includes('gh.ddlc.top') &&
        !href.includes('ghproxy.net') &&
        !href.includes('gh-proxy.com');
      if (isDirectGitHub) {
        throw new Error('ETIMEDOUT');
      }
      // All proxy latest.json endpoints fail
      if (href.includes('latest.json')) {
        return { ok: false, json: async () => ({}) };
      }
      // Proxy GitHub API via ghproxy.net succeeds
      if (href.includes('ghproxy.net') && href.includes('api.github.com')) {
        return {
          ok: true,
          json: async () => ({ tag_name: 'v0.8.3' }),
        };
      }
      return { ok: false, json: async () => ({}) };
    }) as unknown as typeof fetch;

    const result = await checkLatestReleaseVersion({
      currentVersion: '0.8.0',
      channel: 'preview',
      fetchImpl,
    });

    expect(result.latestVersion).toBe('0.8.3');
    expect(result.updateAvailable).toBe(true);
    expect(result.source).toBe('github-api-proxy');
    expect(result.checkError).toBeNull();
  });
});

/**
 * 预算与缓存。
 *
 * 背景：候选端点共 12 个（2 直连 + 4 代理 × 2），原来是纯串行、每个 5s，
 * 最坏 60s；而前端 `DEFAULT_FETCH_TIMEOUT_MS` 只有 20s —— `/settings/version`
 * 在无外网环境下稳定 499。下面三个用例钉住修复后的三个不变式。
 */
describe('checkLatestReleaseVersion budget and cache', () => {
  it('starts no request at all when the total budget is already exhausted', async () => {
    const fetchImplMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ version: '0.9.0', platforms: {} }),
    }));
    const fetchImpl = fetchImplMock as unknown as typeof fetch;

    const result = await checkLatestReleaseVersion({
      currentVersion: '0.8.0',
      fetchImpl,
      totalBudgetMs: 0,
    });

    expect(result.checkError).toBe('Unable to check for updates');
    expect(fetchImplMock).not.toHaveBeenCalled();
  });

  it('never runs the full candidate list when every endpoint hangs', async () => {
    const fetchImplMock = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });
    const fetchImpl = fetchImplMock as unknown as typeof fetch;

    const startedAt = Date.now();
    const result = await checkLatestReleaseVersion({
      currentVersion: '0.8.0',
      fetchImpl,
      timeoutMs: 5_000,
      totalBudgetMs: 60,
    });
    const elapsed = Date.now() - startedAt;

    expect(result.checkError).toBe('Unable to reach GitHub releases or mirrors');
    // 12 个候选全部串行跑完是 60s；预算生效时最多只到第 1–2 批。
    expect(fetchImplMock.mock.calls.length).toBeLessThan(12);
    expect(elapsed).toBeLessThan(1_000);
  });

  it('returns the fastest successful candidate inside a batch', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      const href = String(url);
      if (href.includes('api.github.com')) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { ok: true, json: async () => ({ tag_name: 'v0.9.1' }) };
      }
      // 同一批里更慢的 channel latest.json：不应拖住返回。
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { ok: true, json: async () => ({ version: '0.9.0', platforms: {} }) };
    }) as unknown as typeof fetch;

    const startedAt = Date.now();
    const result = await checkLatestReleaseVersion({ currentVersion: '0.8.0', fetchImpl });
    const elapsed = Date.now() - startedAt;

    expect(result.latestVersion).toBe('0.9.1');
    expect(result.source).toBe('github-api');
    expect(elapsed).toBeLessThan(200);
  });

  it('reuses a cached result instead of hitting the network again', async () => {
    const fetchImplMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ version: '0.9.0', platforms: {} }),
    }));
    const fetchImpl = fetchImplMock as unknown as typeof fetch;

    const first = await checkLatestReleaseVersion({
      currentVersion: '0.8.0',
      channel: 'preview',
      fetchImpl,
      cacheTtlMs: 60_000,
    });
    const callsAfterFirst = fetchImplMock.mock.calls.length;

    const second = await checkLatestReleaseVersion({
      currentVersion: '0.8.0',
      channel: 'preview',
      fetchImpl,
      cacheTtlMs: 60_000,
    });

    expect(second).toEqual(first);
    expect(fetchImplMock.mock.calls.length).toBe(callsAfterFirst);
    clearReleaseVersionCache();
  });
});
