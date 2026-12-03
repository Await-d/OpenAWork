import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AuthModule from '../../infra/auth.js';
import type * as DbModule from '../../infra/db.js';
import { registerErrorHandler } from '../../infra/error-handler.js';
import type * as RequestWorkflowModule from '../../runtime/request-workflow.js';
import type * as WorkflowRoutesModule from '../../routes/workflows.js';
import { WORKFLOW_AI_REQUEST_BUDGET_MS } from '../../routes/workflow-ai-deadline.js';
import { WorkflowLlmTimeoutError } from '../../routes/workflow-llm-errors.js';

const mocks = vi.hoisted(() => ({
  requestWorkflowLlmCompletion: vi.fn(),
  resolveAuxiliaryLlmConfig: vi.fn(),
}));

vi.mock('../../routes/workflow-llm.js', () => ({
  requestWorkflowLlmCompletion: mocks.requestWorkflowLlmCompletion,
}));

vi.mock('../../provider/auxiliary-llm-config.js', () => ({
  resolveAuxiliaryLlmConfig: mocks.resolveAuxiliaryLlmConfig,
}));

process.env['AI_API_BASE_URL'] = '';
process.env['AI_API_KEY'] = '';
process.env['AI_DEFAULT_MODEL'] = '';
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'workflow-optimize-test-secret-1234567890';
process.env['OPENAWORK_APP_VERSION'] = '0.0.0-test';

let authPlugin: typeof AuthModule.default;
let dbModule: typeof DbModule;
let requestWorkflowPlugin: typeof RequestWorkflowModule.default;
let workflowRoutes: typeof WorkflowRoutesModule.workflowRoutes;

const USER_ID = 'u-workflow-optimize-routes';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  registerErrorHandler(app);
  await app.register(requestWorkflowPlugin);
  await app.register(authPlugin);
  await app.register(workflowRoutes);
  await app.ready();
  return app;
}

function bearer(app: FastifyInstance, userId = USER_ID): string {
  return `Bearer ${app.jwt.sign({ sub: userId, email: `${userId}@example.com` })}`;
}

function seedUser(id: string): void {
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    id,
    `${id}@example.com`,
  ]);
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  authPlugin = (await import('../../infra/auth.js')).default;
  requestWorkflowPlugin = (await import('../../runtime/request-workflow.js')).default;
  workflowRoutes = (await import('../../routes/workflows.js')).workflowRoutes;
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM users', []);
  seedUser(USER_ID);
  mocks.resolveAuxiliaryLlmConfig.mockReset();
  mocks.requestWorkflowLlmCompletion.mockReset();
  mocks.resolveAuxiliaryLlmConfig.mockResolvedValue({
    apiBaseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'gpt-5-mini',
    providerType: 'openai',
    upstreamProtocol: 'responses',
  });
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('workflow optimize prompt route', () => {
  it('上游错误时返回脱敏后的稳定中文提示', async () => {
    mocks.requestWorkflowLlmCompletion.mockRejectedValueOnce(
      new Error('AI_APICallError: 401 https://secret.example.com/token'),
    );

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workflows/optimize-prompt',
        headers: {
          authorization: bearer(app),
          'content-type': 'application/json',
        },
        payload: {
          originalPrompt: '优化这个提示词',
        },
      });

      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        code: 'upstream_unavailable',
        error: '优化提示词失败：上游模型暂时不可用，请稍后重试。',
        retryable: true,
      });
    } finally {
      await app.close();
    }
  });

  it('模型返回无效结果时返回稳定格式错误提示', async () => {
    mocks.requestWorkflowLlmCompletion.mockResolvedValueOnce('not-json-response');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workflows/optimize-prompt',
        headers: {
          authorization: bearer(app),
          'content-type': 'application/json',
        },
        payload: {
          originalPrompt: '优化这个提示词',
        },
      });

      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        code: 'invalid_response',
        error: '优化提示词失败：模型返回结果格式无效，请重试。',
        // 解析失败是「这次采样没按格式来」，重试有意义——前端靠这个字段
        // 决定是否渲染「重试」，false 会让文案里的「请重试」无处可点。
        retryable: true,
      });
    } finally {
      await app.close();
    }
  });

  it('输出被截断时给出「减少候选数量」的具体指引，而不是笼统的格式错误', async () => {
    mocks.requestWorkflowLlmCompletion.mockResolvedValueOnce(
      '{"candidates":[{"id":"c1","text":"优化后的提示词写到一半就被截断了',
    );

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workflows/optimize-prompt',
        headers: {
          authorization: bearer(app),
          'content-type': 'application/json',
        },
        payload: { originalPrompt: '优化这个提示词' },
      });

      expect(response.statusCode).toBe(502);
      const body = response.json() as { code: string; error: string; retryable: boolean };
      expect(body.code).toBe('invalid_response');
      expect(body.error).toContain('截断');
      expect(body.error).toContain('减少候选数量');
      expect(body.retryable).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('模型直接返回纯文本提示词时按单候选返回 200，而不是报格式无效', async () => {
    const plainText =
      '## 角色\n你是一位资深前端工程师。\n\n## 工作流程\n1. 先阅读现有实现；\n2. 再给出最小改动方案。';
    mocks.requestWorkflowLlmCompletion.mockResolvedValueOnce(plainText);

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workflows/optimize-prompt',
        headers: {
          authorization: bearer(app),
          'content-type': 'application/json',
        },
        payload: { originalPrompt: '优化这个提示词' },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        candidates: Array<{ id: string; text: string }>;
        recommended: string;
      };
      expect(body.candidates).toHaveLength(1);
      expect(body.candidates[0]?.text).toBe(plainText);
      expect(body.recommended).toBe('candidate-1');
    } finally {
      await app.close();
    }
  });

  it('给结构化输出留足够的 token 预算（2048 对多候选不够，会截断 JSON）', async () => {
    let captured: { maxOutputTokens?: number } | undefined;
    mocks.requestWorkflowLlmCompletion.mockImplementationOnce(
      async (input: { maxOutputTokens?: number }) => {
        captured = input;
        return JSON.stringify({
          candidates: [{ text: '优化后的提示词', improvements: ['消除歧义'] }],
        });
      },
    );

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workflows/optimize-prompt',
        headers: {
          authorization: bearer(app),
          'content-type': 'application/json',
        },
        payload: { originalPrompt: '优化这个提示词', candidateCount: 3 },
      });

      expect(response.statusCode).toBe(200);
      expect(captured?.maxOutputTokens).toBeGreaterThanOrEqual(4096);
    } finally {
      await app.close();
    }
  });

  it('上游超时时返回 504 upstream_timeout，而不是「模型暂时不可用」', async () => {
    // 优化器会把底层异常包进 PromptOptimizerUpstreamError（cause 链），
    // 因此这里断言的是「顺着 cause 认出超时」，而不是最外层的类型。
    mocks.requestWorkflowLlmCompletion.mockRejectedValueOnce(
      new WorkflowLlmTimeoutError(WORKFLOW_AI_REQUEST_BUDGET_MS),
    );

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workflows/optimize-prompt',
        headers: {
          authorization: bearer(app),
          'content-type': 'application/json',
        },
        payload: { originalPrompt: '优化这个提示词' },
      });

      expect(response.statusCode).toBe(504);
      expect(response.json()).toMatchObject({
        code: 'upstream_timeout',
        retryable: true,
      });
      expect(response.json().error).toContain('超时');
    } finally {
      await app.close();
    }
  });

  it('把总预算与客户端断开信号一起传给 LLM 调用', async () => {
    let captured: { signal?: AbortSignal; timeoutMs?: number } | undefined;
    mocks.requestWorkflowLlmCompletion.mockImplementationOnce(
      async (input: { signal?: AbortSignal; timeoutMs?: number }) => {
        captured = input;
        return JSON.stringify({
          candidates: [{ id: 'c1', text: '优化后的提示词', improvements: ['消除歧义'] }],
          recommended: 'c1',
          rationale: '更精确',
        });
      },
    );

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workflows/optimize-prompt',
        headers: {
          authorization: bearer(app),
          'content-type': 'application/json',
        },
        payload: { originalPrompt: '优化这个提示词' },
      });

      expect(response.statusCode).toBe(200);
      expect(captured?.signal).toBeInstanceOf(AbortSignal);
      // 剩余预算不能超过总预算，也不能是 0（0 在 requestWorkflowLlmCompletion
      // 里表示「不设截止时间」，等于把兜底关掉）。
      expect(captured?.timeoutMs).toBeGreaterThan(0);
      expect(captured?.timeoutMs).toBeLessThanOrEqual(WORKFLOW_AI_REQUEST_BUDGET_MS);
    } finally {
      await app.close();
    }
  });
});
