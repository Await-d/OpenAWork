import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ModelsDevModule from './models-dev.js';
import type * as Sub2ApiModelsModule from './sub2api-models.js';

const getModelsDevData = vi.fn();
const getSub2ApiModelsData = vi.fn();

vi.mock('./models-dev.js', async (importOriginal) => {
  const original = await importOriginal<typeof ModelsDevModule>();
  return {
    ...original,
    get: getModelsDevData,
    getSync: () => null,
  };
});

vi.mock('./sub2api-models.js', async (importOriginal) => {
  const original = await importOriginal<typeof Sub2ApiModelsModule>();
  return {
    ...original,
    get: getSub2ApiModelsData,
    getSync: () => null,
  };
});

describe('ProviderManagerImpl models.dev 同步', () => {
  beforeEach(() => {
    getModelsDevData.mockReset();
    getSub2ApiModelsData.mockReset();
    getSub2ApiModelsData.mockResolvedValue({});
  });

  it('通过 models.dev provider 标识解析内置别名并同步完整能力', async () => {
    getModelsDevData.mockResolvedValue({
      zhipuai: {
        id: 'zhipuai',
        name: 'Zhipu AI',
        models: {
          'glm-5.3-flash': {
            id: 'glm-5.3-flash',
            name: 'GLM-5.3-Flash',
            description: 'Native multimodal GLM model',
            family: 'glm',
            attachment: true,
            knowledge: '2026-01',
            reasoning: true,
            reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
            tool_call: true,
            interleaved: { field: 'reasoning_content' },
            structured_output: true,
            temperature: true,
            release_date: '2026-08-26',
            last_updated: '2026-08-26',
            modalities: {
              input: ['text', 'image', 'video', 'pdf'],
              output: ['text'],
            },
            open_weights: false,
            experimental: { modes: { fast: { enabled: true } } },
            options: { region: 'cn' },
            limit: { context: 1_000_000, output: 131_072 },
            cost: { input: 0.075, output: 0.25, cache_read: 0.015, cache_write: 0 },
          },
        },
      },
    });

    const { ProviderManagerImpl } = await import('./manager.js');
    const manager = new ProviderManagerImpl();

    await manager.syncFromModelsDev();

    const zhipu = manager.listProviders().find((provider) => provider.type === 'zhipu');
    const model = zhipu?.defaultModels.find((item) => item.id === 'glm-5.3-flash');
    expect(model).toMatchObject({
      label: 'GLM-5.3-Flash',
      description: 'Native multimodal GLM model',
      family: 'glm',
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      supportsAttachments: true,
      supportsTools: true,
      supportsVision: true,
      supportsVideoInput: true,
      supportsThinking: true,
      supportsStructuredOutput: true,
      supportsTemperature: true,
      supportsInterleavedReasoning: true,
      reasoningContentField: 'reasoning_content',
      releaseDate: '2026-08-26',
      lastUpdated: '2026-08-26',
      openWeights: false,
      knowledgeCutoff: '2026-01',
      experimental: { modes: { fast: { enabled: true } } },
      modelsDevOptions: { region: 'cn' },
      inputModalities: ['text', 'image', 'video', 'pdf'],
      outputModalities: ['text'],
      reasoningOptions: [{ type: 'effort', values: ['low', 'high', 'max'] }],
      inputPricePerMillion: 0.075,
      outputPricePerMillion: 0.25,
      cacheReadPricePerMillion: 0.015,
      cacheWritePricePerMillion: 0,
    });
  });

  it.each([
    ['gemini', 'google'],
    ['qwen', 'alibaba-cn'],
    ['moonshot', 'moonshotai-cn'],
    ['mimo', 'xiaomi'],
    ['doubao', 'volcengine'],
  ])('将内置 %s 映射到 models.dev 的 %s', async (type, modelsDevId) => {
    const modelId = `synced-${type}`;
    getModelsDevData.mockResolvedValue({
      [modelsDevId]: {
        id: modelsDevId,
        name: modelsDevId,
        models: {
          [modelId]: { id: modelId, name: modelId },
        },
      },
    });

    const { ProviderManagerImpl } = await import('./manager.js');
    const manager = new ProviderManagerImpl();

    await manager.syncFromModelsDev();

    const provider = manager.listProviders().find((item) => item.type === type);
    expect(provider?.defaultModels.some((item) => item.id === modelId)).toBe(true);
  });

  it('按 models.dev 输出模态回填生图能力，不误标纯文本模型', async () => {
    getModelsDevData.mockResolvedValue({
      openai: {
        id: 'openai',
        name: 'OpenAI',
        models: {
          'image-only-test': {
            id: 'image-only-test',
            name: 'Image Only',
            modalities: { input: ['text'], output: ['image'] },
          },
          'text-only-test': {
            id: 'text-only-test',
            name: 'Text Only',
            modalities: { input: ['text'], output: ['text'] },
          },
        },
      },
    });

    const { ProviderManagerImpl } = await import('./manager.js');
    const manager = new ProviderManagerImpl();

    await manager.syncFromModelsDev();

    const openai = manager.listProviders().find((provider) => provider.type === 'openai');
    const imageModel = openai?.defaultModels.find((item) => item.id === 'image-only-test');
    const textModel = openai?.defaultModels.find((item) => item.id === 'text-only-test');

    expect(imageModel?.supportsImageGeneration).toBe(true);
    expect(textModel?.supportsImageGeneration).toBe(false);
  });

  it('models.dev 未声明输出模态时不覆盖内置生图标记', async () => {
    getModelsDevData.mockResolvedValue({
      openai: {
        id: 'openai',
        name: 'OpenAI',
        models: {
          'gpt-image-2': { id: 'gpt-image-2', name: 'GPT Image 2' },
        },
      },
    });

    const { ProviderManagerImpl } = await import('./manager.js');
    const manager = new ProviderManagerImpl();

    await manager.syncFromModelsDev();

    const openai = manager.listProviders().find((provider) => provider.type === 'openai');
    const imageModel = openai?.defaultModels.find((item) => item.id === 'gpt-image-2');

    expect(imageModel?.supportsImageGeneration).toBe(true);
  });

  it('按 Sub2API 目录补入新型号并标记生图能力与元数据', async () => {
    getModelsDevData.mockResolvedValue({
      openai: { id: 'openai', name: 'OpenAI', models: {} },
      anthropic: { id: 'anthropic', name: 'Anthropic', models: {} },
    });
    getSub2ApiModelsData.mockResolvedValue({
      'gpt-image-2.6-flare': {
        mode: 'image_generation',
        litellm_provider: 'openai',
        supports_vision: true,
        input_cost_per_token: 0.000005,
        output_cost_per_token: 0.00003,
        supported_endpoints: ['/v1/images/generations', '/v1/images/edits'],
      },
      'gpt-6.3-astra': {
        mode: 'chat',
        litellm_provider: 'openai',
        max_input_tokens: 922_000,
        max_output_tokens: 128_000,
        supports_function_calling: true,
        supports_vision: true,
        supports_reasoning: true,
        reasoning_effort_levels: ['none', 'low', 'medium', 'high'],
        supported_modalities: ['text', 'image'],
        supported_output_modalities: ['text'],
      },
      'claude-mythos-5': {
        mode: 'chat',
        litellm_provider: 'anthropic',
        max_input_tokens: 1_000_000,
      },
      'embed-1': { mode: 'embedding', litellm_provider: 'openai' },
      'mystery-model': { mode: 'chat', litellm_provider: 'some-unknown-vendor' },
    });

    const { ProviderManagerImpl } = await import('./manager.js');
    const manager = new ProviderManagerImpl();

    await manager.syncFromModelsDev();

    const openai = manager.listProviders().find((provider) => provider.type === 'openai');
    const imageModel = openai?.defaultModels.find((item) => item.id === 'gpt-image-2.6-flare');
    expect(imageModel).toMatchObject({
      enabled: true,
      supportsImageGeneration: true,
      supportsVision: true,
      inputPricePerMillion: 5,
      outputPricePerMillion: 30,
    });

    const chatModel = openai?.defaultModels.find((item) => item.id === 'gpt-6.3-astra');
    expect(chatModel).toMatchObject({
      contextWindow: 922_000,
      maxOutputTokens: 128_000,
      supportsTools: true,
      supportsThinking: true,
      supportsVision: true,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      reasoningOptions: [{ type: 'effort', values: ['none', 'low', 'medium', 'high'] }],
    });

    expect(openai?.defaultModels.some((item) => item.id === 'embed-1')).toBe(false);
    expect(openai?.defaultModels.some((item) => item.id === 'mystery-model')).toBe(false);

    const anthropic = manager.listProviders().find((provider) => provider.type === 'anthropic');
    expect(anthropic?.defaultModels.some((item) => item.id === 'claude-mythos-5')).toBe(true);
  });

  it('同名模型只补缺失字段，不覆盖 models.dev 已有值且生图能力取或', async () => {
    getModelsDevData.mockResolvedValue({
      openai: {
        id: 'openai',
        name: 'OpenAI',
        models: {
          'gpt-image-2': {
            id: 'gpt-image-2',
            name: 'GPT Image 2',
            modalities: { input: ['text'], output: ['image'] },
            limit: { context: 1_000, output: 200 },
          },
          'relay-image-test': {
            id: 'relay-image-test',
            name: 'Relay Image Test',
            modalities: { input: ['text'], output: ['text'] },
          },
        },
      },
    });
    getSub2ApiModelsData.mockResolvedValue({
      'gpt-image-2': {
        mode: 'image_generation',
        litellm_provider: 'openai',
        max_input_tokens: 999_999,
        max_output_tokens: 888_888,
      },
      'relay-image-test': {
        mode: 'image_generation',
        litellm_provider: 'openai',
        max_input_tokens: 512_000,
      },
    });

    const { ProviderManagerImpl } = await import('./manager.js');
    const manager = new ProviderManagerImpl();

    await manager.syncFromModelsDev();

    const openai = manager.listProviders().find((provider) => provider.type === 'openai');
    const existingImage = openai?.defaultModels.find((item) => item.id === 'gpt-image-2');
    expect(existingImage?.contextWindow).toBe(1_000);
    expect(existingImage?.maxOutputTokens).toBe(200);

    const relayImage = openai?.defaultModels.find((item) => item.id === 'relay-image-test');
    expect(relayImage?.supportsImageGeneration).toBe(true);
    expect(relayImage?.contextWindow).toBe(512_000);
  });
});
