import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import * as OpenCodeLLM from '@openAwork/opencode-llm';
import { buildProviderOptions } from '../../v2-runtime/upstream/provider-options.js';
import { buildNativeModel } from '../../v2-runtime/upstream/native-model.js';

/**
 * 端到端回归：`providerType = 'openai'` 但 baseUrl 指向 Gemini 的 OpenAI 兼容端点。
 *
 * 这是用户最常见的「OpenAI 类型渠道接 Gemini」配置。修复前 `buildProviderOptions`
 * 已按 modelId 反推出 `gemini_thinking` 并生成 `google.thinking_config`，但协议层
 * `lowerCompatibleProviderOptions` 只对 `openai-compatible-chat` route 放行，原生
 * `openai-chat` route 把整块记录丢弃 —— 上游收到的请求里既没有 `google`，也没有
 * `reasoning_effort`，思考等级等于从未设置。
 */

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/openai';

const lowerBody = async (input: {
  readonly providerType: string;
  readonly model: string;
  readonly effort: 'low' | 'medium' | 'high' | 'xhigh';
  readonly baseURL?: string;
}) => {
  const providerOptions = buildProviderOptions({
    thinking: {
      config: { type: 'enabled', budgetTokens: 8192 },
      effort: input.effort,
      providerType: input.providerType,
      supportsThinking: true,
    },
    model: input.model,
    providerType: input.providerType,
  });
  const model = buildNativeModel({
    providerType: input.providerType,
    model: input.model,
    baseURL: input.baseURL ?? GEMINI_BASE,
    apiKey: 'test-key',
  });
  const request = OpenCodeLLM.LLM.request({
    model,
    prompt: 'hi',
    ...(providerOptions === undefined ? {} : { providerOptions }),
  });
  const body = (await Effect.runPromise(model.route.body.from(request))) as Record<string, unknown>;
  return { routeId: model.route.id, providerOptions, body };
};

describe('type=openai + Gemini 端点：思考等级必须到达上游 body', () => {
  it('gemini-3 系列：google.thinking_config 出现在 body 顶层', async () => {
    const { routeId, providerOptions, body } = await lowerBody({
      providerType: 'openai',
      model: 'gemini-3-pro',
      effort: 'high',
    });
    expect(routeId).toBe('openai-chat');
    // 上游层算出的 payload 形态不变（key 用的是 provider 名 `openai`）。
    expect(providerOptions).toMatchObject({
      openai: { google: { thinking_config: { thinking_level: 'high' } } },
    });
    expect(body['google']).toEqual({
      thinking_config: { include_thoughts: true, thinking_level: 'high' },
    });
  });

  it('gemini-2.5 系列：thinking_budget 出现在 body 顶层', async () => {
    const { body } = await lowerBody({
      providerType: 'openai',
      model: 'gemini-2.5-pro',
      effort: 'xhigh',
    });
    expect(body['google']).toEqual({
      thinking_config: { include_thoughts: true, thinking_budget: 32_768 },
    });
  });

  it('同时下发 reasoning_effort（第三方中转只解析标准 OpenAI 字段）', async () => {
    const { body } = await lowerBody({
      providerType: 'openai',
      model: 'gemini-3-pro',
      effort: 'high',
    });
    expect(body['reasoning_effort']).toBe('high');
  });

  it('自定义中转端点同样放行（不依赖 baseURL 命中官方域名）', async () => {
    const { body } = await lowerBody({
      providerType: 'openai',
      model: 'gemini-3-flash',
      effort: 'low',
      baseURL: 'https://my-proxy.example.com/v1',
    });
    expect(body['google']).toEqual({
      thinking_config: { include_thoughts: true, thinking_level: 'low' },
    });
  });

  it('原生 OpenAI（gpt-5）不受影响：只发 reasoning_effort，不发厂商字段', async () => {
    const { body } = await lowerBody({
      providerType: 'openai',
      model: 'gpt-5',
      effort: 'high',
      baseURL: 'https://api.openai.com/v1',
    });
    expect(body['reasoning_effort']).toBe('high');
    expect(body['google']).toBeUndefined();
    expect(body['thinking']).toBeUndefined();
    expect(body['enable_thinking']).toBeUndefined();
  });
});
