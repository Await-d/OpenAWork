import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import * as Chat from '../openai-chat.js';
import * as OpenAICompatibleChat from '../openai-compatible-chat.js';
import { LLMRequest } from '../../schema/index.js';

/**
 * 厂商专属 body 字段的展开边界（回归）。
 *
 * 背景：`lowerCompatibleProviderOptions` 过去只对 `openai-compatible-chat`
 * route 放行 providerOptions。当 providerType 是 `openai` 而 baseUrl 指向
 * Gemini / DeepSeek 等兼容端点时，`buildNativeModel` 走的是原生 `openai-chat`
 * route，`resolveThinkingStyle` 按 modelId 反推出的厂商 payload
 * （`google.thinking_config` 等）被整块丢弃 —— 上游收到的是「什么都没设」，
 * 表现为思考等级被静默剔除。
 *
 * 修复后：原生 `openai-chat` route 只挑厂商专属字段放行，OpenAI 语义字段
 * （`store` / `promptCacheKey` / `reasoningEffort` 等 camelCase）仍按原路径处理。
 */

const lower = async (input: {
  readonly route: typeof Chat.route | typeof OpenAICompatibleChat.route;
  readonly provider: string;
  readonly id: string;
  readonly baseURL?: string;
  readonly providerOptions?: Record<string, Record<string, unknown>>;
}) => {
  const route = input.route.with({
    provider: input.provider,
    ...(input.baseURL === undefined ? {} : { endpoint: { baseURL: input.baseURL } }),
  });
  const request = new LLMRequest({
    model: route.model({ id: input.id }),
    system: [],
    messages: [],
    tools: [],
    ...(input.providerOptions === undefined ? {} : { providerOptions: input.providerOptions }),
  });
  return Effect.runPromise(route.body.from(request)) as Promise<Record<string, unknown>>;
};

const GEMINI_THINKING = {
  google: { thinking_config: { include_thoughts: true, thinking_level: 'high' } },
};

describe('openai-chat — 原生 OpenAI route 的厂商字段放行', () => {
  it('type=openai + Gemini 模型：google.thinking_config 进入 body', async () => {
    const body = await lower({
      route: Chat.route,
      provider: 'openai',
      id: 'gemini-3-pro',
      baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
      providerOptions: { openai: GEMINI_THINKING },
    });
    expect(body['google']).toEqual(GEMINI_THINKING.google);
  });

  it('type=openai + DeepSeek 风格：thinking + reasoning_effort 一并进入 body', async () => {
    const body = await lower({
      route: Chat.route,
      provider: 'openai',
      id: 'deepseek-v4',
      baseURL: 'https://my-proxy.example.com/v1',
      providerOptions: {
        openai: { thinking: { type: 'enabled' }, reasoning_effort: 'high' },
      },
    });
    expect(body['thinking']).toEqual({ type: 'enabled' });
    expect(body['reasoning_effort']).toBe('high');
  });

  it('原生 OpenAI：camelCase 语义字段不会被当成厂商 body 字段展开', async () => {
    const body = await lower({
      route: Chat.route,
      provider: 'openai',
      id: 'gpt-5',
      baseURL: 'https://api.openai.com/v1',
      providerOptions: {
        openai: {
          reasoningEffort: 'high',
          reasoningSummary: 'auto',
          include: ['reasoning.encrypted_content'],
          promptCacheKey: 'session-1',
        },
      },
    });
    expect(body['google']).toBeUndefined();
    expect(body['thinking']).toBeUndefined();
    expect(body['promptCacheKey']).toBeUndefined();
    // reasoningEffort 仍由 lowerOptions 投影成 wire 字段。
    expect(body['reasoning_effort']).toBe('high');
  });

  it('无厂商字段时行为不变（body 不新增任何键）', async () => {
    const body = await lower({
      route: Chat.route,
      provider: 'openai',
      id: 'gpt-5',
      baseURL: 'https://api.openai.com/v1',
      providerOptions: { openai: { store: false } },
    });
    expect(body['google']).toBeUndefined();
    expect(body['thinking']).toBeUndefined();
  });
});

describe('openai-compatible-chat — 整条记录照旧展开', () => {
  it('gemini provider 的 google 字段进入 body', async () => {
    const body = await lower({
      route: OpenAICompatibleChat.route,
      provider: 'gemini',
      id: 'gemini-3-pro',
      baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
      providerOptions: { gemini: GEMINI_THINKING },
    });
    expect(body['google']).toEqual(GEMINI_THINKING.google);
  });

  it('qwen 的 enable_thinking / thinking_budget 进入 body', async () => {
    const body = await lower({
      route: OpenAICompatibleChat.route,
      provider: 'qwen',
      id: 'qwen3-max',
      baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      providerOptions: {
        qwen: { enable_thinking: true, thinking_budget: 16384 },
      },
    });
    expect(body['enable_thinking']).toBe(true);
    expect(body['thinking_budget']).toBe(16384);
  });
});
