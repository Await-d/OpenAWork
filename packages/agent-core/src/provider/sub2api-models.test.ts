import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isDeprecatedSub2ApiEntry,
  isSub2ApiImageGenerationEntry,
  mapSub2ApiModel,
  mapSub2ApiModelsByProvider,
  normalizeSub2ApiModelId,
  resolveSub2ApiProviderType,
} from './sub2api-models.js';

describe('sub2api-models 元数据映射', () => {
  it('把 image_generation 条目映射为生图能力并带出价格与上下文', () => {
    const model = mapSub2ApiModel('gpt-image-2.6-flare', {
      mode: 'image_generation',
      litellm_provider: 'openai',
      supports_vision: true,
      input_cost_per_token: 0.000005,
      output_cost_per_token: 0.00002,
      cache_read_input_token_cost: 0.00000125,
      cache_creation_input_token_cost: 0.00000375,
      max_input_tokens: 65536,
      max_output_tokens: 32768,
      supported_endpoints: ['/v1/images/generations', '/v1/images/edits'],
    });

    expect(model).toMatchObject({
      id: 'gpt-image-2.6-flare',
      label: 'gpt-image-2.6-flare',
      enabled: true,
      supportsImageGeneration: true,
      supportsVision: true,
      inputPricePerMillion: 5,
      outputPricePerMillion: 20,
      cacheReadPricePerMillion: 1.25,
      cacheWritePricePerMillion: 3.75,
      contextWindow: 65536,
      maxOutputTokens: 32768,
      outputModalities: ['image'],
    });
  });

  it('通过 supported_endpoints / 输出模态识别生图能力', () => {
    expect(
      isSub2ApiImageGenerationEntry({
        mode: 'chat',
        supported_endpoints: ['/v1/images/generations'],
      }),
    ).toBe(true);
    expect(
      isSub2ApiImageGenerationEntry({
        mode: 'chat',
        supported_output_modalities: ['text', 'image'],
      }),
    ).toBe(true);
    expect(
      isSub2ApiImageGenerationEntry({
        mode: 'chat',
        supported_output_modalities: ['text'],
      }),
    ).toBe(false);
  });

  it('映射工具 / 视觉 / 思考 / reasoning effort 与模态', () => {
    const model = mapSub2ApiModel('gpt-6.3-astra', {
      mode: 'chat',
      litellm_provider: 'openai',
      max_input_tokens: 922000,
      max_output_tokens: 128000,
      supports_function_calling: true,
      supports_vision: false,
      supports_reasoning: true,
      supports_pdf_input: true,
      supports_response_schema: true,
      supports_temperature: true,
      reasoning_effort_levels: ['none', 'low', 'medium', 'high'],
      supported_modalities: ['text', 'image', 'video'],
      supported_output_modalities: ['text', 'audio'],
    });

    expect(model).toMatchObject({
      supportsImageGeneration: false,
      supportsTools: true,
      supportsVision: false,
      supportsThinking: true,
      supportsAttachments: true,
      supportsStructuredOutput: true,
      supportsTemperature: true,
      reasoningOptions: [{ type: 'effort', values: ['none', 'low', 'medium', 'high'] }],
      inputModalities: ['text', 'image', 'video'],
      outputModalities: ['text', 'audio'],
      supportsVideoInput: true,
      supportsAudioOutput: true,
    });
  });

  it('剥掉厂商命名空间前缀并映射 litellm_provider', () => {
    expect(normalizeSub2ApiModelId('openai/gpt-6.3-astra')).toBe('gpt-6.3-astra');
    expect(normalizeSub2ApiModelId('anthropic.claude-mythos-5')).toBe('claude-mythos-5');
    expect(normalizeSub2ApiModelId('plain-model')).toBe('plain-model');

    expect(resolveSub2ApiProviderType({ litellm_provider: 'openai' })).toBe('openai');
    expect(resolveSub2ApiProviderType({ litellm_provider: 'vertex_ai-language-models' })).toBe(
      'gemini',
    );
    expect(resolveSub2ApiProviderType({ litellm_provider: 'zai' })).toBe('zhipu');
    expect(resolveSub2ApiProviderType({ litellm_provider: 'unknown-vendor' })).toBeUndefined();
  });

  it('跳过非对话/生图模式与已过期条目，按 provider 分组去重', () => {
    const grouped = mapSub2ApiModelsByProvider({
      'gpt-6.3-astra': { mode: 'chat', litellm_provider: 'openai' },
      'openai/gpt-6.3-astra': { mode: 'chat', litellm_provider: 'openai' },
      'gpt-image-2.6-sunburst': { mode: 'image_generation', litellm_provider: 'openai' },
      'text-embedding-3-large': { mode: 'embedding', litellm_provider: 'openai' },
      'old-model': {
        mode: 'chat',
        litellm_provider: 'openai',
        deprecation_date: '2020-01-01',
      },
      'claude-mythos-5': { mode: 'responses', litellm_provider: 'anthropic' },
      'unknown-vendor-model': { mode: 'chat', litellm_provider: 'unknown-vendor' },
    });

    expect(grouped.openai?.map((model) => model.id)).toEqual([
      'gpt-6.3-astra',
      'gpt-image-2.6-sunburst',
    ]);
    expect(grouped.anthropic?.map((model) => model.id)).toEqual(['claude-mythos-5']);
    expect(isDeprecatedSub2ApiEntry({ deprecation_date: '2020-01-01' })).toBe(true);
    expect(isDeprecatedSub2ApiEntry({ deprecation_date: '2999-01-01' })).toBe(false);
  });
});

describe('sub2api-models fetch 韧性', () => {
  const OriginalFetch = globalThis.fetch;
  let dir: string;
  let prevXdgData: string | undefined;
  let prevLocalAppData: string | undefined;
  let prevOverride: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sub2api-models-test-'));
    prevXdgData = process.env['XDG_DATA_HOME'];
    prevLocalAppData = process.env['LOCALAPPDATA'];
    prevOverride = process.env['OPENAWORK_SUB2API_MODELS_URL'];
    process.env['XDG_DATA_HOME'] = dir;
    process.env['LOCALAPPDATA'] = dir;
    delete process.env['OPENAWORK_SUB2API_MODELS_URL'];
    vi.resetModules();
  });

  afterEach(() => {
    globalThis.fetch = OriginalFetch;
    vi.restoreAllMocks();
    if (prevXdgData === undefined) delete process.env['XDG_DATA_HOME'];
    else process.env['XDG_DATA_HOME'] = prevXdgData;
    if (prevLocalAppData === undefined) delete process.env['LOCALAPPDATA'];
    else process.env['LOCALAPPDATA'] = prevLocalAppData;
    if (prevOverride === undefined) delete process.env['OPENAWORK_SUB2API_MODELS_URL'];
    else process.env['OPENAWORK_SUB2API_MODELS_URL'] = prevOverride;
    rmSync(dir, { recursive: true, force: true });
  });

  it('主 URL 失败时回退到备用 URL', async () => {
    const payload = {
      'gpt-image-2.6-flare': { mode: 'image_generation', litellm_provider: 'openai' },
    };
    const fetchSpy = vi.fn((url: string) => {
      if (url.includes('raw.githubusercontent.com')) {
        return Promise.resolve(new Response('upstream error', { status: 502 }));
      }
      return Promise.resolve(
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const mod = await import('./sub2api-models.js');
    const data = await mod.refreshOrThrow();

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(data).toEqual(payload);
    expect(mod.getSync()).toEqual(payload);
  });

  it('并发 get() 冷启动只发一次网络请求，失败后释放单飞槽位', async () => {
    let resolveFetch: ((r: Response) => void) | null = null;
    const payload = { 'gpt-6.3-astra': { mode: 'chat', litellm_provider: 'openai' } };
    let calls = 0;
    const fetchSpy = vi.fn(
      (_url: string, _init?: RequestInit): Promise<Response> =>
        new Promise<Response>((resolve) => {
          calls += 1;
          if (calls === 1) {
            resolveFetch = resolve;
          } else {
            resolve(
              new Response(JSON.stringify(payload), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }),
            );
          }
        }),
    );
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const mod = await import('./sub2api-models.js');
    const a = mod.get();
    const b = mod.get();
    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
    (resolveFetch as ((r: Response) => void) | null)?.(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toEqual(payload);
    expect(rb).toEqual(payload);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // 失败刷新不阻塞下一次重试。
    vi.resetModules();
    let failedCalls = 0;
    globalThis.fetch = vi.fn(() => {
      failedCalls += 1;
      if (failedCalls <= 2) {
        return Promise.resolve(new Response('boom', { status: 500 }));
      }
      return Promise.resolve(
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }) as unknown as typeof fetch;
    const retryMod = await import('./sub2api-models.js');
    await expect(retryMod.refreshOrThrow()).rejects.toThrow('sub2api models fetch failed');
    await expect(retryMod.refreshOrThrow()).resolves.toEqual(payload);
    expect(failedCalls).toBeGreaterThanOrEqual(3);
  });
});
