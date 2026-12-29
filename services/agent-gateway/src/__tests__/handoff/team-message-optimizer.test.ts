import { describe, expect, it, vi } from 'vitest';

const resolveAuxiliaryLlmConfig = vi.hoisted(() => vi.fn());
const requestWorkflowLlmCompletion = vi.hoisted(() => vi.fn());

vi.mock('../../provider/auxiliary-llm-config.js', () => ({ resolveAuxiliaryLlmConfig }));
vi.mock('../../routes/workflow-llm.js', () => ({ requestWorkflowLlmCompletion }));

describe('optimizeTeamDispatchContext', () => {
  it('无辅助模型时回退且不阻塞派发', async () => {
    resolveAuxiliaryLlmConfig.mockResolvedValue(null);
    const { optimizeTeamDispatchContext } =
      await import('../../handoff/capability/team-message-optimizer.js');

    const result = await optimizeTeamDispatchContext({
      userId: 'user-1',
      sessionId: 'session-1',
      targetLayer: 'executor',
      context: '[src/task.ts] 原始任务上下文',
    });

    expect(result.optimizedContext).toBeNull();
    expect(result.metadata.status).toBe('fallback');
    expect(result.metadata.reason).toBe('no-llm-config');
    expect(requestWorkflowLlmCompletion).not.toHaveBeenCalled();
  });

  it('空上下文不调用模型', async () => {
    const { optimizeTeamDispatchContext } =
      await import('../../handoff/capability/team-message-optimizer.js');

    const result = await optimizeTeamDispatchContext({
      userId: 'user-1',
      sessionId: 'session-1',
      targetLayer: 'reviewer',
      context: '  ',
    });

    expect(result.optimizedContext).toBeNull();
    expect(result.metadata.status).toBe('disabled');
    expect(result.metadata.reason).toBe('empty-context');
  });

  it('成功时只写优化稿，且保留原文中的文件路径', async () => {
    resolveAuxiliaryLlmConfig.mockResolvedValue({
      apiBaseUrl: 'https://example.test',
      apiKey: 'test-key',
      model: 'test-model',
    });
    requestWorkflowLlmCompletion.mockResolvedValue(
      JSON.stringify({
        text: '请执行 services/agent-gateway/src/task.ts 的既有任务，并按原上下文提交结果。',
      }),
    );
    const { optimizeTeamDispatchContext } =
      await import('../../handoff/capability/team-message-optimizer.js');

    const result = await optimizeTeamDispatchContext({
      userId: 'user-1',
      sessionId: 'session-1',
      targetLayer: 'executor',
      context: '请处理 services/agent-gateway/src/task.ts 的既有任务。',
    });

    expect(result.optimizedContext).toContain('services/agent-gateway/src/task.ts');
    expect(result.metadata.status).toBe('optimized');
    expect(result.metadata.requestId).toBeTruthy();
    expect(requestWorkflowLlmCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ temperature: 0.1, maxOutputTokens: 2048 }),
    );
  });

  it('优化结果新增事实时回退原文', async () => {
    resolveAuxiliaryLlmConfig.mockResolvedValue({
      apiBaseUrl: 'https://example.test',
      apiKey: 'test-key',
      model: 'test-model',
    });
    requestWorkflowLlmCompletion.mockResolvedValue(
      JSON.stringify({
        text: '请处理 services/agent-gateway/src/task.ts，并额外修改 src/other.ts。',
      }),
    );
    const { optimizeTeamDispatchContext } =
      await import('../../handoff/capability/team-message-optimizer.js');

    const result = await optimizeTeamDispatchContext({
      userId: 'user-1',
      sessionId: 'session-1',
      targetLayer: 'executor',
      context: '请处理 services/agent-gateway/src/task.ts。',
    });

    expect(result.optimizedContext).toBeNull();
    expect(result.metadata.reason).toBe('unsafe-result');
  });

  it('请求取消时向调用方传播 abort', async () => {
    resolveAuxiliaryLlmConfig.mockResolvedValue({
      apiBaseUrl: 'https://example.test',
      apiKey: 'test-key',
      model: 'test-model',
    });
    requestWorkflowLlmCompletion.mockRejectedValue(new DOMException('aborted', 'AbortError'));
    const { optimizeTeamDispatchContext } =
      await import('../../handoff/capability/team-message-optimizer.js');
    const controller = new AbortController();

    await expect(
      optimizeTeamDispatchContext({
        userId: 'user-1',
        sessionId: 'session-1',
        targetLayer: 'executor',
        context: '保留原始任务上下文。',
        signal: controller.signal,
      }),
    ).rejects.toThrow();
  });

  it('模型请求期间收到 abort 时传播取消', async () => {
    resolveAuxiliaryLlmConfig.mockResolvedValue({
      apiBaseUrl: 'https://example.test',
      apiKey: 'test-key',
      model: 'test-model',
    });
    requestWorkflowLlmCompletion.mockImplementation(
      async ({ signal }: { signal?: AbortSignal }) => {
        signal?.throwIfAborted();
        await new Promise((resolve) => setTimeout(resolve, 5));
        signal?.throwIfAborted();
        return JSON.stringify({ text: '保留原始任务上下文。' });
      },
    );
    const { optimizeTeamDispatchContext } =
      await import('../../handoff/capability/team-message-optimizer.js');
    const controller = new AbortController();
    const promise = optimizeTeamDispatchContext({
      userId: 'user-1',
      sessionId: 'session-1',
      targetLayer: 'executor',
      context: '保留原始任务上下文。',
      signal: controller.signal,
    });
    controller.abort();
    await expect(promise).rejects.toThrow();
  });

  it('模型配置异常时回退原文', async () => {
    resolveAuxiliaryLlmConfig.mockRejectedValue(new Error('settings unavailable'));
    const { optimizeTeamDispatchContext } =
      await import('../../handoff/capability/team-message-optimizer.js');

    const result = await optimizeTeamDispatchContext({
      userId: 'user-1',
      sessionId: 'session-1',
      targetLayer: 'executor',
      context: '保留原始任务上下文。',
    });

    expect(result.optimizedContext).toBeNull();
    expect(result.metadata.reason).toBe('Error');
  });
});
