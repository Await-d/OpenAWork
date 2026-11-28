import { afterEach, describe, expect, it, vi } from 'vitest';

import { createWorkflowsClient } from './workflows.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('createWorkflowsClient.listTemplatesResult', () => {
  it('成功时返回模板列表', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: true,
        json: async () => [{ id: 'tpl-1', name: 'Template A', category: 'team-playbook' }],
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkflowsClient('http://localhost:3000');
    const result = await client.listTemplatesResult('token-1');

    expect(result).toMatchObject({
      ok: true,
      retryable: false,
      templates: [{ id: 'tpl-1', name: 'Template A' }],
    });
  });

  it('响应体不是数组时返回结构化失败，而不是把坏数据塞进状态', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkflowsClient('http://localhost:3000');
    const result = await client.listTemplatesResult('token-1');

    // 关键：templates 必须是数组（页面会直接 `templates.find(...)`），
    // 且这一路径要显式报错——静默返回空列表会把「网关契约坏了」伪装成「没有模板」。
    expect(result.ok).toBe(false);
    expect(result.retryable).toBe(true);
    expect(result.errorMessage).toBe('工作流模板响应格式异常（预期数组）。');
    expect(result.templates).toEqual([]);
    await expect(client.listTemplates('token-1')).rejects.toThrow('工作流模板响应格式异常');
  });

  it('HTTP 错误时返回结构化失败信息', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 503,
        json: async () => ({ error: 'templates unavailable' }),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkflowsClient('http://localhost:3000');
    const result = await client.listTemplatesResult('token-1');

    expect(result).toMatchObject({
      ok: false,
      retryable: true,
      errorMessage: 'templates unavailable',
      status: 503,
      templates: [],
    });
  });

  it('listTemplatesResult 会读取 ApiErrorResponse.data.message', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 400,
        json: async () => ({
          name: 'BadRequest',
          data: { message: '请求体参数无效。', kind: 'Body' },
        }),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkflowsClient('http://localhost:3000');
    const result = await client.listTemplatesResult('token-1');

    expect(result).toMatchObject({
      ok: false,
      retryable: false,
      errorMessage: '请求体参数无效。',
      status: 400,
      templates: [],
    });
  });
});

describe('createWorkflowsClient mutation error handling', () => {
  it('createTemplate 会保留后端 error 文案', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 409,
        json: async () => ({ error: 'template already exists' }),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkflowsClient('http://localhost:3000');

    await expect(
      client.createTemplate('token-1', {
        name: 'Template A',
        category: 'team-playbook',
        nodes: [],
        edges: [],
      }),
    ).rejects.toThrow('template already exists');
  });

  it('updateTemplate 网络异常时会转换成中文网络错误', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('Failed to fetch');
    }) as typeof fetch;

    const client = createWorkflowsClient('http://localhost:3000');

    await expect(
      client.updateTemplate('token-1', 'tpl-1', {
        name: 'Template B',
      }),
    ).rejects.toThrow('网络异常，更新工作流模板失败。');
  });

  it('removeTemplate 403 时会给出权限错误文案', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 403,
        json: async () => ({}),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkflowsClient('http://localhost:3000');

    await expect(client.removeTemplate('token-1', 'tpl-1')).rejects.toThrow(
      '认证失效或当前账号无权删除工作流模板。',
    );
  });

  it('optimizePrompt 会保留后端 error 文案', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 500,
        json: async () => ({
          code: 'upstream_unavailable',
          error: '上游模型暂时不可用，请稍后重试。',
          retryable: true,
        }),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkflowsClient('http://localhost:3000');

    await expect(
      client.optimizePrompt('token-1', {
        originalPrompt: 'summarize this',
      }),
    ).rejects.toMatchObject({
      message: '上游模型暂时不可用，请稍后重试。',
      data: {
        code: 'upstream_unavailable',
        retryable: true,
      },
      status: 500,
    });
  });

  it('translate 网络异常时会转换成中文网络错误', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('Failed to fetch');
    }) as typeof fetch;

    const client = createWorkflowsClient('http://localhost:3000');

    await expect(
      client.translate('token-1', [
        {
          id: 'task-1',
          content: 'hello',
          fileName: 'note.md',
          targetLanguage: 'zh-CN',
        },
      ]),
    ).rejects.toThrow('网络异常，翻译工作流任务失败。');
  });
});

describe('createWorkflowsClient AI 生成类接口的超时', () => {
  function mockOkFetch(onInit?: (init: RequestInit & { timeoutMs?: number }) => void): void {
    globalThis.fetch = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit & { timeoutMs?: number }) => {
        if (init) onInit?.(init);
        return {
          ok: true,
          status: 200,
          json: async () => ({ candidates: [], recommended: 'c1', rationale: '' }),
        } as unknown as Response;
      },
    ) as unknown as typeof fetch;
  }

  it('optimizePrompt 使用独立的等待上限而不是 fetch 默认 20s', async () => {
    let capturedTimeout: number | undefined;
    mockOkFetch((init) => {
      capturedTimeout = init.timeoutMs;
    });

    const client = createWorkflowsClient('http://localhost:3000');
    await client.optimizePrompt('token-1', { originalPrompt: '写一段总结' });

    // 默认 20s 等不到一次非流式 LLM 生成；这里必须用放宽后的上限。
    expect(capturedTimeout).toBe(90_000);
  });

  it('客户端等待上限触发时报「超时」并标记可重试，而不是「网络异常」', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('Request aborted: gateway timeout after 90000ms');
    }) as typeof fetch;

    const client = createWorkflowsClient('http://localhost:3000');

    await expect(
      client.optimizePrompt('token-1', { originalPrompt: '写一段总结' }),
    ).rejects.toMatchObject({
      message: '优化提示词超时：已等待 90 秒仍未返回结果，请稍后重试。',
      status: 504,
      data: { code: 'upstream_timeout', retryable: true },
    });
  });

  it('网关返回 504 upstream_timeout 时原样透出网关文案', async () => {
    globalThis.fetch = vi.fn(async () => {
      return {
        ok: false,
        status: 504,
        json: async () => ({
          code: 'upstream_timeout',
          error: '优化提示词超时：模型在 75 秒内没有返回结果，请稍后重试。',
          retryable: true,
        }),
      } as unknown as Response;
    }) as typeof fetch;

    const client = createWorkflowsClient('http://localhost:3000');

    await expect(
      client.optimizePrompt('token-1', { originalPrompt: '写一段总结' }),
    ).rejects.toMatchObject({
      message: '优化提示词超时：模型在 75 秒内没有返回结果，请稍后重试。',
      status: 504,
    });
  });

  it('真正的网络失败仍折叠为「网络异常」，不被误判成超时', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('Failed to fetch');
    }) as typeof fetch;

    const client = createWorkflowsClient('http://localhost:3000');

    await expect(
      client.optimizePrompt('token-1', { originalPrompt: '写一段总结' }),
    ).rejects.toThrow('网络异常，优化提示词失败。');
  });
});
