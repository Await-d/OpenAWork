import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../gateway/http.js';
import { createCompareClient } from './compare.js';

const BASE_URL = 'http://localhost:3000';
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function makeResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as unknown as Response;
}

function stubFetch(responder: (url: string, init?: RequestInit) => Response) {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, ...(init ? { init } : {}) });
    return Promise.resolve(responder(url, init));
  }) as typeof fetch;
  return requests;
}

describe('createCompareClient', () => {
  it('listModels 返回模型与限制', async () => {
    const requests = stubFetch(() =>
      makeResponse({
        ok: true,
        models: [
          {
            providerId: 'p1',
            providerName: 'P1',
            providerType: 'openai',
            modelId: 'm1',
            modelLabel: 'M1',
            inputPricePerMillion: 1,
            outputPricePerMillion: 2,
            contextWindow: 1000,
            maxOutputTokens: 100,
          },
        ],
        limits: {
          maxCandidates: 4,
          maxOutputTokens: 4096,
          maxTimeoutMs: 120000,
          defaultMaxCostUsd: 2,
        },
      }),
    );
    const client = createCompareClient(BASE_URL);
    const data = await client.listModels('token-1');
    expect(data.models).toHaveLength(1);
    expect(data.limits.maxCandidates).toBe(4);
    expect(requests[0]?.url).toBe(`${BASE_URL}/compare/models`);
    expect((requests[0]?.init?.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer token-1',
    );
  });

  it('run 发送候选与参数并返回 run', async () => {
    const requests = stubFetch(() =>
      makeResponse({
        ok: true,
        run: {
          runId: 'run-1',
          readonly: true,
          prompt: 'hi',
          system: null,
          startedAt: '2026-12-15T00:00:00.000Z',
          completedAt: '2026-12-15T00:00:01.000Z',
          totalDurationMs: 1000,
          temperature: 1,
          maxOutputTokens: 1024,
          timeoutMs: 30000,
          maxCostUsd: 2,
          costEstimateComplete: true,
          estimatedTotalCostUsd: 0.1,
          actualTotalCostUsd: 0.001,
          candidates: [],
          note: '只读',
        },
      }),
    );
    const client = createCompareClient(BASE_URL);
    const run = await client.run('token-1', {
      runId: 'run-1',
      prompt: 'hi',
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
      maxCostUsd: 2,
    });
    expect(run.runId).toBe('run-1');
    expect(JSON.parse(String(requests[0]?.init?.body))).toMatchObject({
      runId: 'run-1',
      prompt: 'hi',
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
    });
  });

  it('cancel 路径编码 runId 并返回 cancelled', async () => {
    const requests = stubFetch(() => makeResponse({ ok: true, cancelled: true }));
    const client = createCompareClient(BASE_URL);
    const result = await client.cancel('token-1', 'run/1');
    expect(result.cancelled).toBe(true);
    expect(requests[0]?.url).toBe(`${BASE_URL}/compare/runs/run%2F1/cancel`);
  });

  it('非 2xx 抛带服务端文案的 HttpError；网络异常折叠', async () => {
    stubFetch(() =>
      makeResponse({ code: 'compare_cost_exceeds_limit', error: '预估总成本超过上限' }, 400),
    );
    const client = createCompareClient(BASE_URL);
    const error = await client
      .run('token-1', { prompt: 'hi', candidates: [{ providerId: 'p1', modelId: 'm1' }] })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as Error).message).toBe('预估总成本超过上限');

    globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch;
    await expect(client.listModels('token-1')).rejects.toThrow('网络异常');
  });

  it('隔离竞赛：启动 / 查询 / 取消 / 选优 / 清理走对应端点', async () => {
    const competition = {
      id: 'comp-1',
      userId: 'u-1',
      repoRoot: '/ws/repo',
      baseRef: 'HEAD',
      prompt: 'task',
      system: null,
      permissionMode: 'yolo',
      timeoutMs: 600000,
      status: 'running',
      error: null,
      cancelRequested: false,
      chosenCandidateId: null,
      mergedAt: null,
      mergeCommit: null,
      mergeStatus: null,
      mergeNote: null,
      createdAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
      completedAt: null,
      candidates: [],
    };
    const requests: string[] = [];
    stubFetch((url, init) => {
      requests.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.endsWith('/cleanup')) {
        return makeResponse({
          ok: true,
          competition,
          removedCandidateIds: ['cand-2'],
          keptCandidateIds: ['cand-1'],
          errors: [],
        });
      }
      if (url.endsWith('/choose')) {
        return makeResponse({
          ok: true,
          merged: true,
          competition: { ...competition, chosenCandidateId: 'cand-1' },
          removedCandidateIds: [],
          keptCandidateIds: ['cand-1'],
          errors: [],
        });
      }
      if (url.endsWith('/cancel')) {
        return makeResponse({
          ok: true,
          cancelled: true,
          competition: { ...competition, cancelRequested: true },
        });
      }
      if (url.endsWith('/compare/competitions/comp-1')) {
        return makeResponse({ ok: true, competition });
      }
      if (
        url === `${BASE_URL}/compare/competitions` ||
        url.startsWith(`${BASE_URL}/compare/competitions?`)
      ) {
        if (init?.method === 'POST') return makeResponse({ ok: true, competition });
        return makeResponse({ ok: true, competitions: [competition] });
      }
      return makeResponse({ ok: true });
    });
    const client = createCompareClient(BASE_URL);
    const started = await client.startCompetition('token-1', {
      repoRoot: '/ws/repo',
      prompt: 'task',
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
    });
    expect(started.id).toBe('comp-1');
    expect((await client.listCompetitions('token-1', 5)).length).toBe(1);
    expect((await client.getCompetition('token-1', 'comp-1')).repoRoot).toBe('/ws/repo');
    expect((await client.cancelCompetition('token-1', 'comp-1')).cancelled).toBe(true);
    const chosen = await client.chooseCompetition('token-1', 'comp-1', {
      candidateId: 'cand-1',
      cleanupUnselected: true,
    });
    expect(chosen.merged).toBe(true);
    expect(chosen.competition.chosenCandidateId).toBe('cand-1');
    expect((await client.cleanupCompetition('token-1', 'comp-1', {})).removedCandidateIds).toEqual([
      'cand-2',
    ]);
    expect(requests).toEqual([
      `POST ${BASE_URL}/compare/competitions`,
      `GET ${BASE_URL}/compare/competitions?limit=5`,
      `GET ${BASE_URL}/compare/competitions/comp-1`,
      `POST ${BASE_URL}/compare/competitions/comp-1/cancel`,
      `POST ${BASE_URL}/compare/competitions/comp-1/choose`,
      `POST ${BASE_URL}/compare/competitions/comp-1/cleanup`,
    ]);
  });
});
