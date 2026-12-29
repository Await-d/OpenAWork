import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const mocks = vi.hoisted(() => ({
  runUpstreamGenerateObject: vi.fn(),
  persistMonthlyUsageRecord: vi.fn(),
}));

vi.mock('../../v2-runtime/upstream/index.js', async (orig) => {
  type UpstreamModule = typeof UpstreamActual;
  const actual = (await orig()) as UpstreamModule;
  return { ...actual, runUpstreamGenerateObject: mocks.runUpstreamGenerateObject };
});

vi.mock('../../session/usage-records-store.js', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return { ...actual, persistMonthlyUsageRecord: mocks.persistMonthlyUsageRecord };
});

import { requestWorkflowLlmObject } from '../../routes/workflow-llm.js';
import type * as UpstreamActual from '../../v2-runtime/upstream/index.js';

const schema = z.object({
  decision: z.enum(['light', 'orchestrate']),
  reason: z.string(),
});

const baseInput = {
  apiBaseUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-test',
  model: 'gpt-4o-mini',
  prompt: '用户输入：是否可以操作浏览器',
  system: '你是意图路由分类器',
  schema,
  toolName: 'submit_reception_decision',
  toolDescription: '提交结构化接待决策',
  temperature: 0.1,
};

describe('requestWorkflowLlmObject — 通用结构化工具调用', () => {
  beforeEach(() => {
    mocks.runUpstreamGenerateObject.mockReset();
    mocks.persistMonthlyUsageRecord.mockReset();
  });

  it('把工具名/描述/JSON Schema 传给上游并返回通过 Zod 校验的对象', async () => {
    mocks.runUpstreamGenerateObject.mockReturnValueOnce(
      Effect.succeed({
        object: { decision: 'light', reason: '能力咨询' },
        text: '',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        finishReason: 'tool-calls',
      }),
    );

    await expect(requestWorkflowLlmObject(baseInput)).resolves.toEqual({
      decision: 'light',
      reason: '能力咨询',
    });
    const arg = mocks.runUpstreamGenerateObject.mock.calls[0]?.[0] as {
      toolName?: string;
      toolDescription?: string;
      jsonSchema?: { properties?: Record<string, unknown>; required?: string[] };
      system?: string;
      messages?: Array<{ content?: string }>;
      signal?: AbortSignal;
    };
    expect(arg.toolName).toBe('submit_reception_decision');
    expect(arg.toolDescription).toBe('提交结构化接待决策');
    expect(arg.jsonSchema?.properties?.['decision']).toBeTruthy();
    expect(arg.jsonSchema?.required).toContain('decision');
    expect(arg.system).toBe('你是意图路由分类器');
    expect(arg.messages?.[0]?.content).toBe('用户输入：是否可以操作浏览器');
    expect(arg.signal).toBeInstanceOf(AbortSignal);
  });

  it('模型返回对象不符合 Zod schema 时拒绝，不把非法策略透给调用方', async () => {
    mocks.runUpstreamGenerateObject.mockReturnValueOnce(
      Effect.succeed({
        object: { decision: 'unknown', reason: '' },
        text: '',
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        finishReason: 'tool-calls',
      }),
    );
    await expect(requestWorkflowLlmObject(baseInput)).rejects.toMatchObject({
      code: 'workflow-object-output',
      message: expect.stringContaining('workflow object schema mismatch'),
      rawObject: { decision: 'unknown', reason: '' },
    });
  });

  it('普通会话（layer=null）的结构化调用也会记录月度用量', async () => {
    mocks.runUpstreamGenerateObject.mockReturnValueOnce(
      Effect.succeed({
        object: { decision: 'light', reason: '能力咨询' },
        text: '',
        inputTokens: 12,
        outputTokens: 4,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        finishReason: 'tool-calls',
      }),
    );

    await requestWorkflowLlmObject({
      ...baseInput,
      usageContext: {
        userId: 'user-usage-test',
        sessionId: 'session-usage-test',
        layer: null,
      },
    });

    expect(mocks.persistMonthlyUsageRecord).toHaveBeenCalledTimes(1);
    expect(mocks.persistMonthlyUsageRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-usage-test',
        usage: expect.objectContaining({ inputTokens: 12, outputTokens: 4 }),
      }),
    );
  });
});
