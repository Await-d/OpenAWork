import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as ErrorHandlerModule from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as CompareRouteModule from '../../routes/compare.js';
import type * as CompareModule from '../../compare/model-compare.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

const USER_ID = 'u-compare';

const MODELS: Array<{
  providerId: string;
  providerName: string;
  providerType: string;
  modelId: string;
  modelLabel: string;
  inputPricePerMillion: number | null;
  outputPricePerMillion: number | null;
  contextWindow: number | null;
  maxOutputTokens: number | null;
}> = [
  {
    providerId: 'p1',
    providerName: 'Provider 1',
    providerType: 'openai',
    modelId: 'm1',
    modelLabel: 'Model 1',
    inputPricePerMillion: 10,
    outputPricePerMillion: 20,
    contextWindow: 128000,
    maxOutputTokens: 4096,
  },
  {
    providerId: 'p1',
    providerName: 'Provider 1',
    providerType: 'openai',
    modelId: 'm2',
    modelLabel: 'Model 2',
    inputPricePerMillion: 10,
    outputPricePerMillion: 20,
    contextWindow: 128000,
    maxOutputTokens: 4096,
  },
  {
    providerId: 'p2',
    providerName: 'Provider 2',
    providerType: 'anthropic',
    modelId: 'm3',
    modelLabel: 'Model 3',
    inputPricePerMillion: 10,
    outputPricePerMillion: 20,
    contextWindow: 128000,
    maxOutputTokens: 4096,
  },
  {
    providerId: 'p2',
    providerName: 'Provider 2',
    providerType: 'anthropic',
    modelId: 'm4',
    modelLabel: 'Model 4',
    inputPricePerMillion: 10,
    outputPricePerMillion: 20,
    contextWindow: 128000,
    maxOutputTokens: 4096,
  },
];

let authPlugin: typeof AuthModule.default;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let registerErrorHandler: typeof ErrorHandlerModule.registerErrorHandler;
let createCompareRoutes: typeof CompareRouteModule.createCompareRoutes;
let compareModule: typeof CompareModule;
let app: FastifyInstance;

beforeAll(async () => {
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  registerErrorHandler = (await import('../../infra/error-handler.js')).registerErrorHandler;
  createCompareRoutes = (await import('../../routes/compare.js')).createCompareRoutes;
  compareModule = await import('../../compare/model-compare.js');
  app = Fastify();
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  registerErrorHandler(app);
  await app.register(
    createCompareRoutes({
      listModels: async () => MODELS,
      runCompare: async (input) => ({
        runId: input.runId ?? 'run-fake',
        readonly: true,
        prompt: input.prompt,
        system: null,
        startedAt: new Date(1000).toISOString(),
        completedAt: new Date(1010).toISOString(),
        totalDurationMs: 10,
        temperature: 1,
        maxOutputTokens: input.maxOutputTokens ?? 1024,
        timeoutMs: input.timeoutMs ?? 30000,
        maxCostUsd: input.maxCostUsd ?? 2,
        costEstimateComplete: true,
        estimatedTotalCostUsd: 0.001,
        actualTotalCostUsd: 0,
        candidates: input.candidates.map((candidate) => ({
          ...candidate,
          status: 'ok' as const,
          modelLabel: candidate.modelId,
          providerName: candidate.providerId,
          text: 'ok',
          error: null,
          durationMs: 5,
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          tokensEstimated: false,
          costUsd: 0,
          estimatedCostUsd: 0.001,
        })),
        note: '只读对比',
      }),
      cancelRun: vi.fn(() => true),
    }),
  );
  await app.ready();
});

beforeEach(() => {
  vi.clearAllMocks();
});

afterAll(async () => {
  await app.close();
});

function authHeaders(): { authorization: string } {
  return {
    authorization: `Bearer ${app.jwt.sign({ sub: USER_ID, email: 'compare@example.com' })}`,
  };
}

describe('buildCompareModelOptions', () => {
  it('过滤 disabled provider / model 并保留价格与上下文', () => {
    const options = compareModule.buildCompareModelOptions([
      {
        id: 'disabled',
        type: 'openai',
        name: 'Disabled',
        enabled: false,
        baseUrl: '',
        defaultModels: [],
        createdAt: '',
        updatedAt: '',
      },
      {
        id: 'enabled',
        type: 'openai',
        name: 'Enabled Provider',
        enabled: true,
        baseUrl: '',
        defaultModels: [
          {
            id: 'off',
            label: 'Off',
            enabled: false,
            inputPricePerMillion: 1,
            outputPricePerMillion: 2,
          },
          {
            id: 'on',
            label: 'On',
            enabled: true,
            inputPricePerMillion: 3,
            outputPricePerMillion: 4,
            contextWindow: 128000,
            maxOutputTokens: 8192,
          },
        ],
        createdAt: '',
        updatedAt: '',
      },
    ]);
    expect(options).toHaveLength(1);
    expect(options[0]).toMatchObject({
      providerId: 'enabled',
      providerName: 'Enabled Provider',
      modelId: 'on',
      modelLabel: 'On',
      inputPricePerMillion: 3,
      outputPricePerMillion: 4,
      contextWindow: 128000,
      maxOutputTokens: 8192,
    });
  });
});

describe('executeCompareRun', () => {
  it('并发返回文本 / 耗时 / token / 成本；单候选失败不影响其他', async () => {
    const result = await compareModule.executeCompareRun({
      userId: USER_ID,
      runId: 'run-1',
      prompt: '请解释闭包',
      candidates: [
        { providerId: 'p1', modelId: 'm1' },
        { providerId: 'p1', modelId: 'm2' },
        { providerId: 'p2', modelId: 'm3' },
      ],
      maxOutputTokens: 100,
      options: {
        models: MODELS,
        now: (() => {
          let t = 1000;
          return () => (t += 10);
        })(),
        runner: async ({ candidate }) => {
          if (candidate.modelId === 'm2') throw new Error('上游 502');
          if (candidate.modelId === 'm3') {
            return {
              text: '',
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              finishReason: 'stop',
            };
          }
          return {
            text: `answer from ${candidate.modelId}`,
            inputTokens: 10,
            outputTokens: 20,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            finishReason: 'stop',
          };
        },
      },
    });
    expect(result.readonly).toBe(true);
    expect(result.candidates).toHaveLength(3);
    const ok = result.candidates.find((item) => item.modelId === 'm1');
    expect(ok).toMatchObject({
      status: 'ok',
      text: 'answer from m1',
      inputTokens: 10,
      outputTokens: 20,
      totalTokens: 30,
      tokensEstimated: false,
      costUsd: (10 * 10 + 20 * 20) / 1_000_000,
    });
    const failed = result.candidates.find((item) => item.modelId === 'm2');
    expect(failed).toMatchObject({ status: 'error', text: null, error: '上游 502' });
    const emptyUsage = result.candidates.find((item) => item.modelId === 'm3');
    expect(emptyUsage?.status).toBe('ok');
    expect(emptyUsage?.tokensEstimated).toBe(true);
    expect(result.actualTotalCostUsd).toBeGreaterThan(0);
    expect(result.completedAt >= result.startedAt).toBe(true);
  });

  it('单候选超时返回 timeout，其他候选仍成功', async () => {
    const result = await compareModule.executeCompareRun({
      userId: USER_ID,
      runId: 'run-timeout',
      prompt: 'hi',
      candidates: [
        { providerId: 'p1', modelId: 'm1' },
        { providerId: 'p1', modelId: 'm2' },
      ],
      timeoutMs: 20,
      options: {
        models: MODELS,
        runner: async ({ candidate, signal }) => {
          if (candidate.modelId === 'm2') {
            await new Promise<void>((resolve, reject) => {
              signal.addEventListener(
                'abort',
                () => {
                  reject(new Error('aborted'));
                  resolve();
                },
                { once: true },
              );
            });
          }
          return {
            text: 'ok',
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            finishReason: 'stop',
          };
        },
      },
    });
    expect(result.candidates.find((item) => item.modelId === 'm1')?.status).toBe('ok');
    expect(result.candidates.find((item) => item.modelId === 'm2')?.status).toBe('timeout');
  });

  it('可通过 cancelCompareRun 取消进行中的 run', async () => {
    const promise = compareModule.executeCompareRun({
      userId: USER_ID,
      runId: 'run-cancel',
      prompt: 'slow',
      candidates: [{ providerId: 'p1', modelId: 'm1' }],
      timeoutMs: 5000,
      options: {
        models: MODELS,
        runner: async ({ signal }) => {
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          throw new Error('aborted by signal');
        },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(compareModule.activeCompareRunCountForTests()).toBe(1);
    expect(compareModule.cancelCompareRun(USER_ID, 'run-cancel')).toBe(true);
    const result = await promise;
    expect(result.candidates[0]?.status).toBe('cancelled');
    expect(result.candidates[0]?.error).toBe('已取消');
    expect(compareModule.activeCompareRunCountForTests()).toBe(0);
  });

  it('预估成本超上限时拒绝且不调用任何模型', async () => {
    const runner = vi.fn();
    await expect(
      compareModule.executeCompareRun({
        userId: USER_ID,
        runId: 'run-cost',
        prompt: 'x'.repeat(400),
        candidates: [{ providerId: 'p1', modelId: 'm1' }],
        maxOutputTokens: 1000,
        maxCostUsd: 0.001,
        options: { models: MODELS, runner },
      }),
    ).rejects.toMatchObject({ code: 'compare_cost_exceeds_limit' });
    expect(runner).not.toHaveBeenCalled();
  });

  it('模型不在候选列表时返回 model unavailable，不调 runner', async () => {
    const runner = vi.fn();
    const result = await compareModule.executeCompareRun({
      userId: USER_ID,
      runId: 'run-missing',
      prompt: 'hi',
      candidates: [
        { providerId: 'p1', modelId: 'm1' },
        { providerId: 'missing', modelId: 'nope' },
      ],
      options: { models: MODELS, runner },
    });
    expect(runner).toHaveBeenCalledTimes(1);
    expect(result.candidates.find((item) => item.providerId === 'missing')).toMatchObject({
      status: 'error',
      modelLabel: null,
    });
  });
});

describe('compare routes', () => {
  it('GET /compare/models 返回模型与限制；POST /compare/run 转发并返回结果', async () => {
    const models = await app.inject({
      headers: authHeaders(),
      method: 'GET',
      url: '/compare/models',
    });
    expect(models.statusCode).toBe(200);
    const modelsBody = models.json<{
      ok: boolean;
      models: Array<{ modelId: string }>;
      limits: { maxCandidates: number };
    }>();
    expect(modelsBody.ok).toBe(true);
    expect(modelsBody.models).toHaveLength(4);
    expect(modelsBody.limits.maxCandidates).toBe(4);

    const run = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: '/compare/run',
      payload: {
        prompt: 'hello',
        candidates: [
          { providerId: 'p1', modelId: 'm1' },
          { providerId: 'p2', modelId: 'm3' },
        ],
        maxCostUsd: 0.01,
      },
    });
    expect(run.statusCode).toBe(200);
    const runBody = run.json<{ ok: boolean; run: { readonly: boolean; candidates: unknown[] } }>();
    expect(runBody.ok).toBe(true);
    expect(runBody.run.readonly).toBe(true);
    expect(runBody.run.candidates).toHaveLength(2);

    const cancelled = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: '/compare/runs/run-1/cancel',
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toEqual({ ok: true, cancelled: true });
  });

  it('成本超限返回 400；非法候选数 400；未认证 401', async () => {
    const limitedApp = Fastify();
    await limitedApp.register(requestWorkflowPlugin);
    await limitedApp.register(authPlugin);
    registerErrorHandler(limitedApp);
    await limitedApp.register(
      createCompareRoutes({
        runCompare: async () => {
          throw new compareModule.CompareCostLimitError(0.5, 0.1);
        },
      }),
    );
    await limitedApp.ready();
    try {
      const token = limitedApp.jwt.sign({ sub: USER_ID, email: 'compare@example.com' });
      const response = await limitedApp.inject({
        headers: { authorization: `Bearer ${token}` },
        method: 'POST',
        url: '/compare/run',
        payload: {
          prompt: 'hello',
          candidates: [{ providerId: 'p1', modelId: 'm1' }],
        },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json<{ code: string }>().code).toBe('compare_cost_exceeds_limit');
    } finally {
      await limitedApp.close();
    }

    const tooMany = await app.inject({
      headers: authHeaders(),
      method: 'POST',
      url: '/compare/run',
      payload: {
        prompt: 'hello',
        candidates: Array.from({ length: 5 }, (_, index) => ({
          providerId: 'p1',
          modelId: `m${index}`,
        })),
      },
    });
    expect(tooMany.statusCode).toBe(400);

    const unauth = await app.inject({ method: 'GET', url: '/compare/models' });
    expect(unauth.statusCode).toBe(401);
  });
});
