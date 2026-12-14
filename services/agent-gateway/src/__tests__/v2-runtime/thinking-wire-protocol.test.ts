import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import * as OpenCodeLLM from '@openAwork/opencode-llm';
import {
  buildNativeModel,
  type UpstreamProtocolKind,
} from '../../v2-runtime/upstream/native-model.js';
import {
  buildBaseProviderOptions,
  buildProviderOptions,
  type ExtendedThinkingConfig,
} from '../../v2-runtime/upstream/provider-options.js';

interface PrepareThinkingRequestInput {
  readonly providerType: string;
  readonly upstreamProtocol: UpstreamProtocolKind;
  readonly model: string;
}

async function prepareWithUiThinking(input: PrepareThinkingRequestInput) {
  const thinking = {
    config: { type: 'enabled', budgetTokens: 16_384 },
    effort: 'high',
    providerType: input.providerType,
    supportsThinking: true,
  } satisfies ExtendedThinkingConfig;
  const model = buildNativeModel({
    ...input,
    apiKey: 'local-test-key',
  });
  const thinkingInput = {
    thinking,
    model: input.model,
    upstreamProtocol: input.upstreamProtocol,
  };
  const request = OpenCodeLLM.LLM.request({
    model,
    prompt: 'ping',
    providerOptions: buildProviderOptions(thinkingInput),
  });

  return Effect.runPromise(OpenCodeLLM.LLMClient.prepare(request));
}

async function prepareWithOpenAIFastMode(input: PrepareThinkingRequestInput) {
  const model = buildNativeModel({
    ...input,
    apiKey: 'local-test-key',
  });
  const request = OpenCodeLLM.LLM.request({
    model,
    prompt: 'ping',
    providerOptions: buildBaseProviderOptions({
      providerType: input.providerType,
      model: input.model,
      openaiFastMode: true,
    }),
  });

  return Effect.runPromise(OpenCodeLLM.LLMClient.prepare(request));
}

async function prepareWithDisabledThinking(input: PrepareThinkingRequestInput) {
  const thinking = {
    config: { type: 'disabled' },
    providerType: input.providerType,
    supportsThinking: true,
  } satisfies ExtendedThinkingConfig;
  const model = buildNativeModel({
    ...input,
    apiKey: 'local-test-key',
  });
  const request = OpenCodeLLM.LLM.request({
    model,
    prompt: 'ping',
    providerOptions: buildProviderOptions({
      thinking,
      model: input.model,
      upstreamProtocol: input.upstreamProtocol,
    }),
  });

  return Effect.runPromise(OpenCodeLLM.LLMClient.prepare(request));
}

describe('thinking wire protocol mapping', () => {
  it('forwards a UI high effort to DeepSeek Chat Completions', async () => {
    const input: PrepareThinkingRequestInput = {
      providerType: 'deepseek',
      upstreamProtocol: 'chat_completions',
      model: 'deepseek-chat',
    };

    const prepared = await prepareWithUiThinking(input);

    expect(prepared.route).toBe('openai-compatible-chat');
    // 官方映射表：UI `high` → `reasoning_effort: 'high'`（`max` 只保留给
    // xhigh / max 两档）。早期实现把 high 抬成 max，会让用户为最高档付费。
    //
    // 只发 `reasoning_effort`，不再硬发 `thinking: { type: 'enabled' }`：
    // DeepSeek 默认 thinking 就是 enabled，显式开启没有语义增量，反而会让只认
    // 标准 OpenAI 字段的第三方中转把请求判成非标形态。
    expect(prepared.body).toMatchObject({ reasoning_effort: 'high' });
    expect(prepared.body).not.toHaveProperty('thinking');
  });

  it('forwards a UI high effort to Gemini Chat Completions', async () => {
    const input: PrepareThinkingRequestInput = {
      providerType: 'gemini',
      upstreamProtocol: 'chat_completions',
      model: 'gemini-3-flash',
    };

    const prepared = await prepareWithUiThinking(input);

    expect(prepared.body).toMatchObject({
      google: {
        thinking_config: {
          include_thoughts: true,
          thinking_level: 'high',
        },
      },
    });
  });

  it('uses Anthropic thinking fields when the configured protocol is Anthropic Messages', async () => {
    const input: PrepareThinkingRequestInput = {
      providerType: 'openai',
      upstreamProtocol: 'anthropic_messages',
      model: 'claude-sonnet-4-5',
    };

    const prepared = await prepareWithUiThinking(input);

    expect(prepared.route).toBe('anthropic-messages');
    // Anthropic 只发官方形态：adaptive + `output_config.effort`。
    // 上层的 16384 预算折算成 `high` 档，不再下发 `budget_tokens`
    // （上游对不支持 budget 形态的模型会直接 400）。
    expect(prepared.body).toMatchObject({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    });
  });

  it('uses Responses reasoning fields when the configured protocol is Responses', async () => {
    const input: PrepareThinkingRequestInput = {
      providerType: 'anthropic',
      upstreamProtocol: 'responses',
      model: 'gpt-5.4',
    };

    const prepared = await prepareWithUiThinking(input);

    expect(prepared.route).toBe('openai-responses');
    expect(prepared.body).toMatchObject({ reasoning: { effort: 'high' } });
    expect(
      buildProviderOptions({
        thinking: {
          config: { type: 'enabled', budgetTokens: 16_384 },
          effort: 'high',
          providerType: 'anthropic',
          supportsThinking: true,
        },
        model: 'gpt-5.4',
        upstreamProtocol: 'responses',
      }),
    ).toMatchObject({
      openai: {
        reasoningEffort: 'high',
        reasoningSummary: 'auto',
        include: ['reasoning.encrypted_content'],
      },
    });
  });

  it('uses adaptive thinking only for MiniMax M3 on Anthropic Messages', async () => {
    const thinking = {
      config: { type: 'adaptive' },
      providerType: 'opencode-go',
      supportsThinking: true,
    } satisfies ExtendedThinkingConfig;
    const model = buildNativeModel({
      providerType: 'opencode-go',
      upstreamProtocol: 'anthropic_messages',
      model: 'minimax-m3',
      apiKey: 'local-test-key',
    });
    const request = OpenCodeLLM.LLM.request({
      model,
      prompt: 'ping',
      providerOptions: buildProviderOptions({
        thinking,
        model: 'minimax-m3',
        upstreamProtocol: 'anthropic_messages',
      }),
    });

    expect(request.providerOptions).toMatchObject({
      anthropic: { thinking: { type: 'adaptive' } },
    });
  });

  it('clamps opencode-go model effort through the real Responses request path', async () => {
    const prepared = await prepareWithUiThinking({
      providerType: 'opencode-go',
      upstreamProtocol: 'responses',
      model: 'kimi-k3',
    });

    expect(prepared.body).toMatchObject({
      reasoning: { effort: 'max' },
    });
  });

  it('forwards the OpenAI Fast mode setting to Chat Completions', async () => {
    const prepared = await prepareWithOpenAIFastMode({
      providerType: 'openai',
      upstreamProtocol: 'chat_completions',
      model: 'gpt-5.4',
    });

    expect(prepared.body).toMatchObject({ service_tier: 'priority' });
  });

  it('forwards the OpenAI Fast mode setting to Responses', async () => {
    const prepared = await prepareWithOpenAIFastMode({
      providerType: 'openai',
      upstreamProtocol: 'responses',
      model: 'gpt-5.4',
    });

    expect(prepared.body).toMatchObject({ service_tier: 'priority' });
  });

  it('forwards an explicit disabled toggle to DeepSeek (upstream defaults to enabled)', async () => {
    const prepared = await prepareWithDisabledThinking({
      providerType: 'deepseek',
      upstreamProtocol: 'chat_completions',
      model: 'deepseek-chat',
    });

    expect(prepared.body).toMatchObject({ thinking: { type: 'disabled' } });
    expect(prepared.body).not.toHaveProperty('reasoning_effort');
  });

  it('forwards an explicit disabled toggle to Anthropic Messages', async () => {
    const prepared = await prepareWithDisabledThinking({
      providerType: 'anthropic',
      upstreamProtocol: 'anthropic_messages',
      model: 'claude-sonnet-4-5',
    });

    expect(prepared.route).toBe('anthropic-messages');
    expect(prepared.body).toMatchObject({ thinking: { type: 'disabled' } });
  });

  it.each(['chat_completions', 'responses'] as const)(
    '支持 none 的模型在 %s 请求中显式关闭推理',
    async (upstreamProtocol) => {
      const prepared = await prepareWithDisabledThinking({
        providerType: 'openai',
        upstreamProtocol,
        model: 'gpt-5.1',
      });

      expect(
        buildProviderOptions({
          thinking: { type: 'disabled' },
          providerType: 'openai',
          upstreamProtocol,
          model: 'gpt-5.1',
        }),
      ).toMatchObject({ openai: { reasoningEffort: 'none' } });
      if (upstreamProtocol === 'responses') {
        expect(prepared.body).toMatchObject({ reasoning: { effort: 'none' } });
        expect(prepared.body).not.toHaveProperty('reasoning_effort');
      } else {
        expect(prepared.body).toMatchObject({ reasoning_effort: 'none' });
        expect(prepared.body).not.toHaveProperty('reasoning');
      }
    },
  );

  it('自定义模型明确声明支持 none 时下发关闭参数', () => {
    expect(
      buildProviderOptions({
        thinking: { config: { type: 'disabled' }, providerType: 'custom', supportsThinking: true },
        model: 'local-reasoner',
        reasoningOptions: [{ type: 'effort', values: ['none', 'high'] }],
      }),
    ).toMatchObject({ custom: { reasoning_effort: 'none' } });
  });

  it('模型声明不支持 none 时不能使用模型名称推断强行下发', () => {
    expect(
      buildProviderOptions({
        thinking: { config: { type: 'disabled' }, providerType: 'openai', supportsThinking: true },
        model: 'gpt-5.1',
        reasoningOptions: [{ type: 'effort', values: ['low', 'high'] }],
      }),
    ).toBeUndefined();
  });

  it.each(['gpt-5', 'gpt-5.1-codex', 'gpt-5.2-pro', 'unknown-reasoner'])(
    '不向不支持或未确认支持关闭的模型 %s 下发 none',
    (model) => {
      expect(
        buildProviderOptions({
          thinking: {
            config: { type: 'disabled' },
            providerType: 'openai',
            supportsThinking: true,
          },
          model,
        }),
      ).toBeUndefined();
    },
  );

  it('未声明关闭能力的旧版 OpenAI 模型保持省略参数', () => {
    expect(
      buildProviderOptions({
        thinking: { config: { type: 'disabled' }, providerType: 'openai', supportsThinking: true },
        model: 'gpt-5',
        upstreamProtocol: 'chat_completions',
      }),
    ).toBeUndefined();
  });
});

/**
 * Anthropic 思考只按官方线格式下发，**不按模型号分支**。
 *
 * 上游对 `claude-opus-5-5` 的报错原文：「requires adaptive thinking; omit
 * thinking or use thinking.type=adaptive and output_config.effort」。网关曾用
 * 模型名白名单判定「是否支持 adaptive」，于是 opus-5-5 被判成不支持、降级成
 * `enabled` + budget_tokens，整轮直接 400。
 *
 * 这里的用例刻意**混入不支持 adaptive 的老模型与未知模型 id**：判定标准是
 * 「同一个 id 之外的任何模型都产出同一份官方形态」，而不是「哪些模型支持」。
 */
describe('Anthropic thinking 只按官方格式下发', () => {
  /** 故意跨代：4.5（不支持 adaptive）、4.6、5.x、老命名、非 Claude 自定义 id。 */
  const ANY_MODEL = [
    'claude-opus-5-5',
    'claude-opus-5-1',
    'claude-opus-4-6',
    'claude-sonnet-4-5',
    'claude-3-7-sonnet',
    'some-custom-model',
  ];

  async function prepareAnthropic(
    model: string,
    config: ExtendedThinkingConfig['config'],
    effort?: ExtendedThinkingConfig['effort'],
  ) {
    const nativeModel = buildNativeModel({
      providerType: 'anthropic',
      upstreamProtocol: 'anthropic_messages',
      model,
      apiKey: 'local-test-key',
    });
    const request = OpenCodeLLM.LLM.request({
      model: nativeModel,
      prompt: 'ping',
      providerOptions: buildProviderOptions({
        thinking: {
          config,
          ...(effort === undefined ? {} : { effort }),
          providerType: 'anthropic',
          supportsThinking: true,
        },
        model,
        upstreamProtocol: 'anthropic_messages',
      }),
    });

    return Effect.runPromise(OpenCodeLLM.LLMClient.prepare(request));
  }

  it.each(ANY_MODEL)('%s：adaptive → adaptive + output_config.effort', async (model) => {
    const prepared = await prepareAnthropic(model, { type: 'adaptive' });

    expect(prepared.body).toMatchObject({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
    });
  });

  it.each(ANY_MODEL)('%s：显式 effort 原样进 output_config', async (model) => {
    const prepared = await prepareAnthropic(model, { type: 'adaptive' }, 'high');

    expect(prepared.body).toMatchObject({ output_config: { effort: 'high' } });
  });

  it.each(ANY_MODEL)('%s：enabled 的预算折算成 effort，不再发 budget_tokens', async (model) => {
    const prepared = await prepareAnthropic(model, {
      type: 'enabled',
      budgetTokens: 16_384,
    });

    expect(prepared.body).toMatchObject({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    });
    expect(prepared.body).not.toHaveProperty('thinking.budget_tokens');
  });

  it.each(ANY_MODEL)('%s：disabled 下发官方的 disabled 形态', async (model) => {
    const prepared = await prepareAnthropic(model, { type: 'disabled' });

    expect(prepared.body).toMatchObject({ thinking: { type: 'disabled' } });
  });

  it('providerOptions 层：任何模型都只产出 adaptive / disabled 两种 thinking.type', () => {
    const thinkingOf = (options: ReturnType<typeof buildProviderOptions>) =>
      (options as { anthropic?: { thinking?: { type?: string } } } | undefined)?.anthropic
        ?.thinking;

    for (const model of ANY_MODEL) {
      for (const config of [
        { type: 'adaptive' as const },
        { type: 'enabled' as const, budgetTokens: 8_192 },
      ]) {
        const options = buildProviderOptions({
          thinking: { config, providerType: 'anthropic', supportsThinking: true },
          model,
        });
        expect(options).toBeDefined();
        expect(thinkingOf(options)?.type).toBe('adaptive');
      }

      const disabledOptions = buildProviderOptions({
        thinking: {
          config: { type: 'disabled' },
          providerType: 'anthropic',
          supportsThinking: true,
        },
        model,
      });
      expect(thinkingOf(disabledOptions)?.type).toBe('disabled');
    }
  });
});
