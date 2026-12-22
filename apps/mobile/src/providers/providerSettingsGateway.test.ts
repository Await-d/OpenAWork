import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSettingsClient } from '@openAwork/web-client';
import type { AIProvider } from '@openAwork/agent-core';
import {
  DEFAULT_COMPACTION_POLICY,
  buildProviderSavePayload,
  discoverProvidersOnGateway,
  extractOpenAiFastMode,
  fetchUpstreamModelsOnGateway,
  getCompactionSettingsOnGateway,
  importProviderFromModelsDevOnGateway,
  isMaskedProviderApiKey,
  loadGatewayProvidersOnGateway,
  mergeGatewayProvidersForSave,
  mergeProviderOptions,
  normalizeCompactionPolicy,
  parseCompactionSettingsResponse,
  parseDiscoverProvidersResult,
  parseFastModeResult,
  parseGatewayProvidersResponse,
  parseImportProviderResult,
  parseModelContextResult,
  parseProviderTestResult,
  parseSyncCatalogResult,
  parseUpstreamModelsResult,
  putCompactionSettingsOnGateway,
  putModelContextOnGateway,
  putProviderFastModeOnGateway,
  resolveMobileProviderDefaultModelId,
  resolveMobileProviderOption,
  saveProviderConfigOnGateway,
  syncModelsCatalogOnGateway,
  testProviderOnGateway,
  validateCompactionBufferInput,
  validateCompactionPolicy,
  validateContextWindowInput,
  validateRecentMessagesKeptInput,
} from './providerSettingsGateway';

vi.mock('@openAwork/web-client', () => ({
  createSettingsClient: vi.fn(),
}));

const mockedCreateSettingsClient = vi.mocked(createSettingsClient);

describe('validateContextWindowInput', () => {
  it('空字符串解析为 null（清除覆盖）', () => {
    expect(validateContextWindowInput('   ')).toEqual({ valid: true, value: null });
  });

  it('接受正整数并拒绝非正整数、超上限与小数', () => {
    expect(validateContextWindowInput('128000')).toEqual({ valid: true, value: 128000 });
    expect(validateContextWindowInput('0').valid).toBe(false);
    expect(validateContextWindowInput('-1').valid).toBe(false);
    expect(validateContextWindowInput('1.5').valid).toBe(false);
    expect(validateContextWindowInput('abc').valid).toBe(false);
    expect(validateContextWindowInput('10000001').valid).toBe(false);
  });
});

describe('parseProviderTestResult', () => {
  it('解析成功结果并保留耗时与协议信息', () => {
    expect(
      parseProviderTestResult({
        ok: true,
        status: 'ok',
        message: '连接正常',
        latencyMs: 321,
        protocol: 'responses',
        baseUrl: 'https://api.openai.com/v1',
        outputTokens: 3,
      }),
    ).toEqual({
      ok: true,
      status: 'ok',
      message: '连接正常',
      latencyMs: 321,
      protocol: 'responses',
      baseUrl: 'https://api.openai.com/v1',
      outputTokens: 3,
    });
  });

  it('业务失败结果保持结构化状态并补齐默认提示', () => {
    expect(
      parseProviderTestResult({ ok: false, status: 'auth_error', message: 'Key 无效' }),
    ).toEqual({
      ok: false,
      status: 'auth_error',
      message: 'Key 无效',
    });
    expect(parseProviderTestResult({ ok: false })).toEqual({
      ok: false,
      status: 'error',
      message: '检测失败',
    });
  });

  it('非法载荷返回结构化错误', () => {
    expect(parseProviderTestResult(null).ok).toBe(false);
    expect(parseProviderTestResult('oops').ok).toBe(false);
  });
});

describe('parseSyncCatalogResult', () => {
  it('解析成功的 provider/model 计数', () => {
    expect(
      parseSyncCatalogResult({ ok: true, providerCount: 42, modelCount: 1234, removedModels: 3 }),
    ).toEqual({ ok: true, providerCount: 42, modelCount: 1234, removedModels: 3 });
  });

  it('失败时保留服务端 message', () => {
    expect(parseSyncCatalogResult({ ok: false, message: 'models.dev 不可用' })).toEqual({
      ok: false,
      message: 'models.dev 不可用',
    });
  });
});

describe('parseUpstreamModelsResult', () => {
  it('解析模型条目、按 id 去重并计数', () => {
    const result = parseUpstreamModelsResult(
      {
        ok: true,
        status: 'ok',
        message: '已拉取上游模型。',
        providerId: 'openai',
        models: [
          { id: 'gpt-4o', label: 'GPT-4o', ownedBy: 'openai' },
          { id: 'GPT-4o', label: 'duplicate' },
          'gpt-4.1',
          { label: 'missing-id' },
        ],
      },
      'openai',
    );
    expect(result.ok).toBe(true);
    expect(result.count).toBe(2);
    expect(result.models).toEqual([
      { id: 'gpt-4o', label: 'GPT-4o', ownedBy: 'openai' },
      { id: 'gpt-4.1', label: 'gpt-4.1' },
    ]);
  });

  it('失败载荷返回空列表与错误状态', () => {
    const result = parseUpstreamModelsResult(
      { ok: false, status: 'timeout', message: '超时', models: [] },
      'qwen',
    );
    expect(result).toEqual({
      ok: false,
      status: 'timeout',
      message: '超时',
      models: [],
      count: 0,
      providerId: 'qwen',
    });
  });
});

describe('parseFastModeResult / parseModelContextResult', () => {
  it('解析 Fast 模式响应并在缺字段时回落', () => {
    expect(
      parseFastModeResult(
        { ok: true, providerId: 'openai', openaiFastMode: true },
        {
          providerId: 'openai',
          openaiFastMode: false,
        },
      ),
    ).toEqual({ ok: true, providerId: 'openai', openaiFastMode: true });
    expect(parseFastModeResult(null, { providerId: 'openai', openaiFastMode: false }).ok).toBe(
      false,
    );
  });

  it('解析模型上下文覆盖响应并区分 null 与数值', () => {
    expect(
      parseModelContextResult(
        { ok: true, providerId: 'openai', modelId: 'gpt-4o', contextWindowOverride: 128000 },
        { providerId: 'openai', modelId: 'gpt-4o', contextWindowOverride: null },
      ),
    ).toEqual({
      ok: true,
      providerId: 'openai',
      modelId: 'gpt-4o',
      contextWindowOverride: 128000,
    });
    expect(
      parseModelContextResult(
        { ok: true, providerId: 'openai', modelId: 'gpt-4o', contextWindowOverride: null },
        { providerId: 'openai', modelId: 'gpt-4o', contextWindowOverride: 128000 },
      ),
    ).toEqual({
      ok: true,
      providerId: 'openai',
      modelId: 'gpt-4o',
      contextWindowOverride: null,
    });
  });
});

describe('parseDiscoverProvidersResult', () => {
  it('解析平台列表，跳过脏条目、按 id 去重并截断样例模型', () => {
    const result = parseDiscoverProvidersResult({
      providers: [
        {
          id: 'together',
          name: 'Together',
          api: 'https://api.together.xyz/v1',
          modelCount: 12,
          sampleModels: [
            { id: 'm1', name: 'Model 1' },
            { id: 'M1', name: 'duplicate' },
            { name: 'missing-id' },
            'bad',
            { id: 'm2' },
            { id: 'm3', name: '3' },
            { id: 'm4', name: '4' },
            { id: 'm5', name: '5' },
            { id: 'm6', name: '6' },
          ],
        },
        { id: 'TOGETHER', name: 'duplicate provider', modelCount: 1 },
        { id: 'fireworks', name: 'Fireworks', modelCount: -1 },
        { name: 'missing-id' },
        null,
        'oops',
      ],
    });
    expect(result).toEqual({
      ok: true,
      providers: [
        {
          id: 'together',
          name: 'Together',
          api: 'https://api.together.xyz/v1',
          modelCount: 12,
          sampleModels: [
            { id: 'm1', name: 'Model 1' },
            { id: 'm2', name: 'm2' },
            { id: 'm3', name: '3' },
            { id: 'm4', name: '4' },
            { id: 'm5', name: '5' },
          ],
        },
        { id: 'fireworks', name: 'Fireworks', modelCount: 0 },
      ],
    });
  });

  it('空列表仍为成功，畸形的 providers/载荷返回结构化错误', () => {
    expect(parseDiscoverProvidersResult({ providers: [] })).toEqual({ ok: true, providers: [] });
    expect(
      parseDiscoverProvidersResult({ providers: 'nope', message: 'models.dev 不可用' }),
    ).toEqual({ ok: false, providers: [], message: 'models.dev 不可用' });
    expect(parseDiscoverProvidersResult(null)).toMatchObject({ ok: false, providers: [] });
    expect(parseDiscoverProvidersResult('oops').ok).toBe(false);
  });
});

describe('parseImportProviderResult', () => {
  it('解析成功响应并回退 providerId', () => {
    expect(
      parseImportProviderResult(
        {
          provider: { id: 'custom-md-together-123', name: 'Together' },
          providers: [{}, {}],
          activeSelection: {},
        },
        'together',
      ),
    ).toEqual({
      ok: true,
      importedProviderId: 'custom-md-together-123',
      importedProviderName: 'Together',
      providerCount: 2,
    });
    expect(parseImportProviderResult({ provider: { name: 'OnlyName' } }, 'together')).toEqual({
      ok: true,
      importedProviderId: 'together',
      importedProviderName: 'OnlyName',
    });
  });

  it('失败或畸形载荷返回结构化错误', () => {
    expect(parseImportProviderResult({ ok: false, message: '已导入' })).toMatchObject({
      ok: false,
      message: '已导入',
    });
    expect(parseImportProviderResult({ providers: [] }, 'together')).toMatchObject({
      ok: false,
      importedProviderId: 'together',
    });
    expect(parseImportProviderResult(null).ok).toBe(false);
  });
});

describe('compaction settings helpers', () => {
  it('解析响应并合并默认值、映射旧 reserved、忽略非法字段', () => {
    expect(parseCompactionSettingsResponse({ settings: { auto: false } })).toEqual({
      ok: true,
      settings: { auto: false, prune: true, recentMessagesKept: 6 },
    });
    expect(
      parseCompactionSettingsResponse({
        settings: {
          auto: true,
          prune: false,
          recentMessagesKept: 3,
          reserved: 20000,
          strategy: 'full_replace',
        },
      }),
    ).toEqual({
      ok: true,
      settings: {
        auto: true,
        prune: false,
        recentMessagesKept: 3,
        buffer: 20000,
        strategy: 'full_replace',
      },
    });
    expect(
      parseCompactionSettingsResponse({
        settings: {
          auto: 'yes',
          prune: 1,
          recentMessagesKept: -2,
          buffer: '100%',
          reserved: 0,
          strategy: 'weird',
        },
      }),
    ).toEqual({
      ok: true,
      settings: { auto: true, prune: true, recentMessagesKept: 6 },
    });
  });

  it('接受合法 buffer 数值/百分比，并支持直接设置对象或错误兜底', () => {
    expect(
      normalizeCompactionPolicy({
        auto: false,
        prune: false,
        recentMessagesKept: 0,
        buffer: '20%',
      }),
    ).toEqual({ auto: false, prune: false, recentMessagesKept: 0, buffer: '20%' });
    expect(
      normalizeCompactionPolicy({ auto: true, prune: true, recentMessagesKept: 1, buffer: 32000 }),
    ).toEqual({ auto: true, prune: true, recentMessagesKept: 1, buffer: 32000 });
    expect(parseCompactionSettingsResponse({ auto: false, recentMessagesKept: 2 })).toEqual({
      ok: true,
      settings: { auto: false, prune: true, recentMessagesKept: 2 },
    });
    expect(parseCompactionSettingsResponse(null)).toEqual({
      ok: false,
      settings: { ...DEFAULT_COMPACTION_POLICY },
      message: '网关返回了无效的会话压缩设置',
    });
    expect(parseCompactionSettingsResponse({ settings: 'bad' })).toMatchObject({
      ok: false,
      settings: { ...DEFAULT_COMPACTION_POLICY },
    });
  });

  it('校验 buffer 输入：空值省略，允许正整数 token 或 0–100% 百分比', () => {
    expect(validateCompactionBufferInput('  ')).toEqual({ valid: true, value: undefined });
    expect(validateCompactionBufferInput('20000')).toEqual({ valid: true, value: 20000 });
    expect(validateCompactionBufferInput(' 20% ')).toEqual({ valid: true, value: '20%' });
    expect(validateCompactionBufferInput('0.5%')).toEqual({ valid: true, value: '0.5%' });
    for (const bad of ['0', '0%', '100%', '101%', '-5%', '1.5', 'abc', '20 %']) {
      expect(validateCompactionBufferInput(bad).valid).toBe(false);
    }
  });

  it('校验近期原文保留条数输入', () => {
    expect(validateRecentMessagesKeptInput('0')).toEqual({ valid: true, value: 0 });
    expect(validateRecentMessagesKeptInput(' 12 ')).toEqual({ valid: true, value: 12 });
    for (const bad of ['', '-1', '1.5', 'abc', ' ']) {
      expect(validateRecentMessagesKeptInput(bad).valid).toBe(false);
    }
  });

  it('校验完整策略并剥离旧 reserved', () => {
    expect(
      validateCompactionPolicy({
        auto: false,
        prune: true,
        recentMessagesKept: 0,
        buffer: '15%',
        reserved: 12345,
        strategy: 'tail_keep',
      }),
    ).toEqual({
      valid: true,
      value: {
        auto: false,
        prune: true,
        recentMessagesKept: 0,
        buffer: '15%',
        strategy: 'tail_keep',
      },
    });
    expect(validateCompactionPolicy({ auto: true, prune: true, recentMessagesKept: 0 })).toEqual({
      valid: true,
      value: { auto: true, prune: true, recentMessagesKept: 0 },
    });
    expect(
      validateCompactionPolicy({ auto: 'true', prune: true, recentMessagesKept: 0 }).valid,
    ).toBe(false);
    expect(
      validateCompactionPolicy({ auto: true, prune: true, recentMessagesKept: -1 }).valid,
    ).toBe(false);
    expect(
      validateCompactionPolicy({ auto: true, prune: true, recentMessagesKept: 1, buffer: '100%' })
        .valid,
    ).toBe(false);
    expect(
      validateCompactionPolicy({ auto: true, prune: true, recentMessagesKept: 1, buffer: 0 }).valid,
    ).toBe(false);
    expect(
      validateCompactionPolicy({
        auto: true,
        prune: true,
        recentMessagesKept: 1,
        strategy: 'bogus',
      }).valid,
    ).toBe(false);
    expect(validateCompactionPolicy(null).valid).toBe(false);
  });
});

describe('extractOpenAiFastMode', () => {
  it('从 provider 列表读取 openaiFastMode', () => {
    expect(
      extractOpenAiFastMode({
        providers: [
          { id: 'anthropic', type: 'anthropic' },
          { id: 'openai', type: 'openai', openaiFastMode: true },
        ],
      }),
    ).toBe(true);
    expect(extractOpenAiFastMode({ providers: [{ id: 'openai', type: 'openai' }] })).toBe(false);
  });

  it('载荷缺少 providers 或 OpenAI 时返回 null', () => {
    expect(extractOpenAiFastMode(null)).toBeNull();
    expect(extractOpenAiFastMode({ providers: [{ id: 'custom', type: 'custom' }] })).toBeNull();
  });
});

describe('gateway actions', () => {
  beforeEach(() => {
    mockedCreateSettingsClient.mockReset();
  });

  it('缺少 token 或网关地址时优雅返回失败结果，不创建客户端', async () => {
    const testResult = await testProviderOnGateway({
      gatewayUrl: '',
      token: 'token',
      providerId: 'openai',
      modelId: 'gpt-4o',
    });
    expect(testResult.ok).toBe(false);
    expect(testResult.message).toContain('未登录或未配置网关地址');

    const syncResult = await syncModelsCatalogOnGateway({ gatewayUrl: 'http://gw', token: null });
    expect(syncResult.ok).toBe(false);

    const upstreamResult = await fetchUpstreamModelsOnGateway({
      gatewayUrl: 'http://gw',
      token: '',
      providerId: 'openai',
    });
    expect(upstreamResult).toMatchObject({ ok: false, models: [], count: 0 });

    const fastModeResult = await putProviderFastModeOnGateway({
      gatewayUrl: 'http://gw',
      token: null,
      providerId: 'openai',
      enabled: true,
    });
    expect(fastModeResult.ok).toBe(false);

    const contextResult = await putModelContextOnGateway({
      gatewayUrl: '',
      token: null,
      providerId: 'openai',
      modelId: 'gpt-4o',
      contextWindowOverride: 64000,
    });
    expect(contextResult.ok).toBe(false);
    expect(mockedCreateSettingsClient).not.toHaveBeenCalled();
  });

  it('按网关契约构造 payload 并解析响应', async () => {
    const testProvider = vi.fn().mockResolvedValue({
      ok: true,
      status: 'ok',
      message: '连接正常',
      latencyMs: 88,
    });
    const syncModelsCatalog = vi
      .fn()
      .mockResolvedValue({ ok: true, providerCount: 2, modelCount: 5 });
    const fetchUpstreamModels = vi.fn().mockResolvedValue({
      ok: true,
      status: 'ok',
      providerId: 'openai',
      models: [{ id: 'gpt-4o', label: 'gpt-4o' }],
    });
    const putProviderFastMode = vi.fn().mockResolvedValue({
      ok: true,
      providerId: 'openai',
      openaiFastMode: true,
    });
    const putModelContext = vi.fn().mockResolvedValue({
      ok: true,
      providerId: 'openai',
      modelId: 'gpt-4o',
      contextWindowOverride: 64000,
    });
    mockedCreateSettingsClient.mockReturnValue({
      testProvider,
      syncModelsCatalog,
      fetchUpstreamModels,
      putProviderFastMode,
      putModelContext,
    } as unknown as ReturnType<typeof createSettingsClient>);

    const testResult = await testProviderOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
      providerId: 'openai',
      modelId: 'gpt-4o',
    });
    expect(testResult.ok).toBe(true);
    expect(testProvider).toHaveBeenCalledWith('token', {
      providerId: 'openai',
      modelId: 'gpt-4o',
    });

    const syncResult = await syncModelsCatalogOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
    });
    expect(syncResult).toMatchObject({ ok: true, providerCount: 2, modelCount: 5 });

    const upstreamResult = await fetchUpstreamModelsOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
      providerId: 'openai',
    });
    expect(upstreamResult).toMatchObject({ ok: true, count: 1 });
    expect(fetchUpstreamModels).toHaveBeenCalledWith('token', { providerId: 'openai' });

    const fastResult = await putProviderFastModeOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
      providerId: 'openai',
      enabled: true,
    });
    expect(fastResult).toEqual({ ok: true, providerId: 'openai', openaiFastMode: true });
    expect(putProviderFastMode).toHaveBeenCalledWith('token', {
      providerId: 'openai',
      enabled: true,
    });

    const contextResult = await putModelContextOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
      providerId: 'openai',
      modelId: 'gpt-4o',
      contextWindowOverride: 64000,
    });
    expect(contextResult).toMatchObject({
      ok: true,
      providerId: 'openai',
      modelId: 'gpt-4o',
      contextWindowOverride: 64000,
    });
    expect(putModelContext).toHaveBeenCalledWith('token', {
      providerId: 'openai',
      modelId: 'gpt-4o',
      contextWindowOverride: 64000,
    });
  });

  it('网关抛错时转换为结构化失败信息', async () => {
    mockedCreateSettingsClient.mockReturnValue({
      testProvider: vi.fn().mockRejectedValue(new Error('HTTP 500：网关异常')),
    } as unknown as ReturnType<typeof createSettingsClient>);
    const result = await testProviderOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
      providerId: 'openai',
      modelId: 'gpt-4o',
    });
    expect(result).toEqual({ ok: false, status: 'error', message: 'HTTP 500：网关异常' });
  });
});

describe('discovery/import gateway actions', () => {
  beforeEach(() => {
    mockedCreateSettingsClient.mockReset();
  });

  it('缺少上下文或平台 ID 时优雅失败且不创建客户端', async () => {
    const discover = await discoverProvidersOnGateway({ gatewayUrl: '', token: 'token' });
    expect(discover).toMatchObject({ ok: false, providers: [] });
    expect(discover.message).toContain('未登录或未配置网关地址');

    const importResult = await importProviderFromModelsDevOnGateway({
      gatewayUrl: 'http://gw',
      token: null,
      modelsDevProviderId: 'together',
    });
    expect(importResult).toMatchObject({ ok: false, importedProviderId: 'together' });
    expect(importResult.message).toContain('未登录或未配置网关地址');

    const emptyId = await importProviderFromModelsDevOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
      modelsDevProviderId: '  ',
    });
    expect(emptyId).toEqual({ ok: false, message: '请选择要导入的平台。' });
    expect(mockedCreateSettingsClient).not.toHaveBeenCalled();
  });

  it('按契约调用 discover/import 并解析成功与错误响应', async () => {
    const discoverProviders = vi.fn().mockResolvedValue({
      providers: [{ id: 'together', name: 'Together', modelCount: 3 }],
    });
    const importProviderFromModelsDev = vi.fn().mockResolvedValue({
      provider: { id: 'custom-md-together-1', name: 'Together' },
      providers: [{ id: 'openai' }, { id: 'custom-md-together-1' }],
    });
    mockedCreateSettingsClient.mockReturnValue({
      discoverProviders,
      importProviderFromModelsDev,
    } as unknown as ReturnType<typeof createSettingsClient>);

    const discovered = await discoverProvidersOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
    });
    expect(discovered).toEqual({
      ok: true,
      providers: [{ id: 'together', name: 'Together', modelCount: 3 }],
    });
    expect(discoverProviders).toHaveBeenCalledWith('token');

    const imported = await importProviderFromModelsDevOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
      modelsDevProviderId: ' together ',
    });
    expect(imported).toEqual({
      ok: true,
      importedProviderId: 'custom-md-together-1',
      importedProviderName: 'Together',
      providerCount: 2,
    });
    expect(importProviderFromModelsDev).toHaveBeenCalledWith('token', {
      modelsDevProviderId: 'together',
    });

    importProviderFromModelsDev.mockRejectedValueOnce(new Error('该平台已导入，请勿重复添加。'));
    const duplicate = await importProviderFromModelsDevOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
      modelsDevProviderId: 'together',
    });
    expect(duplicate).toEqual({
      ok: false,
      importedProviderId: 'together',
      message: '该平台已导入，请勿重复添加。',
    });
  });
});

describe('compaction gateway actions', () => {
  beforeEach(() => {
    mockedCreateSettingsClient.mockReset();
  });

  it('缺少上下文或非法策略时优雅失败且不调用网关', async () => {
    const load = await getCompactionSettingsOnGateway({ gatewayUrl: '', token: 'token' });
    expect(load).toEqual({
      ok: false,
      settings: { ...DEFAULT_COMPACTION_POLICY },
      message: '未登录或未配置网关地址，无法读取会话压缩设置。',
    });

    const invalid = await putCompactionSettingsOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
      settings: { auto: true, prune: true, recentMessagesKept: -1 },
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.message).toContain('近期原文保留条数');

    const noToken = await putCompactionSettingsOnGateway({
      gatewayUrl: 'http://gw',
      token: '',
      settings: { auto: true, prune: false, recentMessagesKept: 6 },
    });
    expect(noToken).toEqual({
      ok: false,
      settings: { auto: true, prune: false, recentMessagesKept: 6 },
      message: '未登录或未配置网关地址，无法保存会话压缩设置。',
    });
    expect(mockedCreateSettingsClient).not.toHaveBeenCalled();
  });

  it('读取合并缺失字段，保存时省略 legacy reserved 并解析响应', async () => {
    const getCompactionSettings = vi.fn().mockResolvedValue({
      settings: { auto: false, recentMessagesKept: 2 },
    });
    const putCompactionSettings = vi.fn().mockResolvedValue({
      settings: {
        auto: false,
        prune: false,
        recentMessagesKept: 0,
        buffer: '20%',
        reserved: 100,
        strategy: 'full_replace',
      },
    });
    mockedCreateSettingsClient.mockReturnValue({
      getCompactionSettings,
      putCompactionSettings,
    } as unknown as ReturnType<typeof createSettingsClient>);

    const loaded = await getCompactionSettingsOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
    });
    expect(loaded).toEqual({
      ok: true,
      settings: { auto: false, prune: true, recentMessagesKept: 2 },
    });
    expect(getCompactionSettings).toHaveBeenCalledWith('token');

    const draftWithLegacyReserved = {
      auto: false,
      prune: false,
      recentMessagesKept: 0,
      buffer: '20%',
      strategy: 'full_replace' as const,
      reserved: 999,
    };
    const saved = await putCompactionSettingsOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
      settings: draftWithLegacyReserved,
    });
    expect(putCompactionSettings).toHaveBeenCalledWith('token', {
      auto: false,
      prune: false,
      recentMessagesKept: 0,
      buffer: '20%',
      strategy: 'full_replace',
    });
    expect(saved).toEqual({
      ok: true,
      settings: {
        auto: false,
        prune: false,
        recentMessagesKept: 0,
        buffer: '20%',
        strategy: 'full_replace',
      },
    });
  });

  it('网关异常转换为结构化错误，保存失败时保留草稿', async () => {
    mockedCreateSettingsClient.mockReturnValue({
      getCompactionSettings: vi.fn().mockRejectedValue(new Error('HTTP 500：boom')),
      putCompactionSettings: vi.fn().mockRejectedValue(new Error('认证失效')),
    } as unknown as ReturnType<typeof createSettingsClient>);

    const load = await getCompactionSettingsOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
    });
    expect(load).toEqual({
      ok: false,
      settings: { ...DEFAULT_COMPACTION_POLICY },
      message: 'HTTP 500：boom',
    });

    const draft = { auto: true, prune: false, recentMessagesKept: 4, buffer: '15%' };
    const save = await putCompactionSettingsOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
      settings: draft,
    });
    expect(save).toEqual({ ok: false, settings: draft, message: '认证失效' });
  });
});

// ---------------------------------------------------------------------------
// Gateway providers / dynamic selector / save merge
// ---------------------------------------------------------------------------

function makeProvider(
  overrides: Partial<AIProvider> & Pick<AIProvider, 'id' | 'type'>,
): AIProvider {
  const { id, type, ...rest } = overrides;
  return {
    id,
    type,
    name: id,
    enabled: true,
    baseUrl: 'https://example.com/v1',
    defaultModels: [{ id: `${id}-model`, label: `${id} Model`, enabled: true }],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...rest,
  };
}

describe('parseGatewayProvidersResponse', () => {
  it('保留自定义 Provider、模型元数据、额外字段与 activeSelection', () => {
    const parsed = parseGatewayProvidersResponse({
      providers: [
        {
          id: 'openai',
          type: 'openai',
          name: 'OpenAI',
          enabled: true,
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-live',
          openaiFastMode: true,
          upstreamProtocol: 'responses',
          requestOverrides: { headers: { 'x-test': '1' }, timeoutMs: 3000 },
          futureField: { nested: true },
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
          defaultModels: [
            {
              id: 'gpt-4o',
              label: 'GPT-4o',
              enabled: true,
              contextWindow: 128000,
              contextWindowOverride: 64000,
              supportsImageGeneration: true,
              inputModalities: ['text', 'image'],
            },
            { id: 'gpt-4o-mini', name: 'GPT-4o mini', enabled: false },
            { label: 'missing-id' },
            null,
          ],
        },
        {
          id: 'custom-md-together-1',
          type: 'custom',
          name: 'Together',
          enabled: false,
          baseUrl: 'https://api.together.xyz/v1',
          apiKey: 'together-key',
          defaultModels: [{ id: 'llama-3', label: 'Llama 3', enabled: true }],
        },
        { id: 'openai', type: 'openai', name: 'duplicate' },
        { id: '   ', type: 'custom' },
        null,
        'oops',
      ],
      activeSelection: {
        chat: { providerId: 'custom-md-together-1', modelId: 'llama-3' },
        fast: { providerId: 'openai', modelId: 'gpt-4o' },
        image: { providerId: 'openai', modelId: 'gpt-image-2' },
        compaction: { providerId: 'openai', modelId: 'gpt-4o-mini' },
      },
    });

    expect(parsed.ok).toBe(true);
    expect(parsed.providers).toHaveLength(2);

    const openai = parsed.providers[0]!;
    expect(openai).toMatchObject({
      id: 'openai',
      type: 'openai',
      name: 'OpenAI',
      enabled: true,
      apiKey: 'sk-live',
      openaiFastMode: true,
      upstreamProtocol: 'responses',
      requestOverrides: { headers: { 'x-test': '1' }, timeoutMs: 3000 },
    });
    expect((openai as unknown as Record<string, unknown>).futureField).toEqual({ nested: true });
    expect(openai.defaultModels).toEqual([
      {
        id: 'gpt-4o',
        label: 'GPT-4o',
        enabled: true,
        contextWindow: 128000,
        contextWindowOverride: 64000,
        supportsImageGeneration: true,
        inputModalities: ['text', 'image'],
      },
      { id: 'gpt-4o-mini', name: 'GPT-4o mini', label: 'GPT-4o mini', enabled: false },
    ]);

    expect(parsed.providers[1]).toMatchObject({
      id: 'custom-md-together-1',
      type: 'custom',
      name: 'Together',
      enabled: false,
      baseUrl: 'https://api.together.xyz/v1',
      apiKey: 'together-key',
    });

    expect(parsed.activeSelection).toEqual({
      chat: { providerId: 'custom-md-together-1', modelId: 'llama-3' },
      fast: { providerId: 'openai', modelId: 'gpt-4o' },
      image: { providerId: 'openai', modelId: 'gpt-image-2' },
      compaction: { providerId: 'openai', modelId: 'gpt-4o-mini' },
    });
  });

  it('补齐最小字段并容忍空列表 / 非法 activeSelection', () => {
    expect(parseGatewayProvidersResponse({ providers: [{ id: 'bare' }] })).toEqual({
      ok: true,
      providers: [
        {
          id: 'bare',
          type: 'custom',
          name: 'bare',
          enabled: true,
          baseUrl: '',
          defaultModels: [],
        },
      ],
    });
    expect(parseGatewayProvidersResponse({ providers: [] })).toEqual({ ok: true, providers: [] });

    const withBadSelection = parseGatewayProvidersResponse({
      providers: [{ id: 'custom-md-x', type: 'custom', name: 'X' }],
      activeSelection: { chat: { providerId: 'custom-md-x', modelId: 'm' } },
    });
    expect(withBadSelection.ok).toBe(true);
    expect(withBadSelection.activeSelection).toBeUndefined();
  });

  it('畸形载荷返回结构化失败', () => {
    expect(parseGatewayProvidersResponse(null)).toEqual({
      ok: false,
      providers: [],
      message: '网关返回了无效的 Provider 配置',
    });
    expect(parseGatewayProvidersResponse('oops')).toEqual({
      ok: false,
      providers: [],
      message: '网关返回了无效的 Provider 配置',
    });
    expect(parseGatewayProvidersResponse({ providers: 'nope', message: '网关错误' })).toEqual({
      ok: false,
      providers: [],
      message: '网关错误',
    });
    expect(parseGatewayProvidersResponse({ providers: [null, 'x', { id: '  ' }] })).toEqual({
      ok: false,
      providers: [],
      message: '网关返回了无效的 Provider 配置',
    });
  });
});

describe('mergeProviderOptions / resolveMobileProviderOption', () => {
  const gatewayOpenAi = makeProvider({
    id: 'openai',
    type: 'openai',
    name: 'OpenAI Team',
    baseUrl: 'https://proxy.example.com/v1',
    apiKey: 'sk-***',
    openaiFastMode: true,
    defaultModels: [
      { id: 'gpt-4o', label: 'GPT-4o', enabled: true },
      { id: 'gpt-4.1', label: 'GPT-4.1', enabled: true },
    ],
  });
  const customTogether = makeProvider({
    id: 'custom-md-together-1',
    type: 'custom',
    name: 'Together',
    enabled: false,
    baseUrl: 'https://api.together.xyz/v1',
    defaultModels: [
      { id: 'llama-3', label: 'Llama 3', enabled: true },
      { id: 'mixtral', label: 'Mixtral', enabled: true },
    ],
  });
  const customOpenAiProxy = makeProvider({
    id: 'my-openai-proxy',
    type: 'openai',
    name: '',
    defaultModels: [{ id: 'proxy-model', label: 'Proxy Model', enabled: true }],
  });

  it('始终包含内置 6 预设，并追加网关自定义 Provider（含非预设 id 的 openai 类型）', () => {
    const options = mergeProviderOptions([gatewayOpenAi, customTogether, customOpenAiProxy]);

    expect(options).toHaveLength(8);
    expect(options.slice(0, 6).map((option) => option.id)).toEqual([
      'openai',
      'anthropic',
      'deepseek',
      'qwen',
      'zhipu',
      'custom',
    ]);

    expect(resolveMobileProviderOption(options, 'openai')).toMatchObject({
      id: 'openai',
      type: 'openai',
      name: 'OpenAI Team',
      baseUrl: 'https://proxy.example.com/v1',
      source: 'gateway',
      isCustom: false,
      enabled: true,
      openaiFastMode: true,
      hasApiKey: true,
      apiKeyMasked: true,
      modelCount: 2,
      modelIds: ['gpt-4o', 'gpt-4.1'],
    });

    const anthropic = resolveMobileProviderOption(options, 'anthropic');
    expect(anthropic).toMatchObject({
      id: 'anthropic',
      type: 'anthropic',
      name: 'Anthropic',
      baseUrl: 'https://api.anthropic.com',
      source: 'preset',
      isCustom: false,
      enabled: true,
      openaiFastMode: false,
      hasApiKey: false,
      apiKeyMasked: false,
      modelCount: 0,
      modelIds: [],
    });
    expect(anthropic?.gatewayProvider).toBeUndefined();

    const together = resolveMobileProviderOption(options, ' custom-md-together-1 ');
    expect(together).toMatchObject({
      id: 'custom-md-together-1',
      type: 'custom',
      name: 'Together',
      baseUrl: 'https://api.together.xyz/v1',
      source: 'gateway',
      isCustom: true,
      badge: '自定义',
      enabled: false,
      hasApiKey: false,
      modelCount: 2,
      modelIds: ['llama-3', 'mixtral'],
    });
    expect(together?.gatewayProvider).toBe(customTogether);

    // 非预设 id 的 openai 类型仍作为自定义 Provider 暴露，不被内置 OpenAI 预设吞掉。
    expect(resolveMobileProviderOption(options, 'my-openai-proxy')).toMatchObject({
      id: 'my-openai-proxy',
      type: 'openai',
      name: 'my-openai-proxy',
      isCustom: true,
      badge: '自定义',
      source: 'gateway',
      modelCount: 1,
    });
  });

  it('本地持久化回退复用同一投影并去重重复 id', () => {
    const options = mergeProviderOptions(
      [
        gatewayOpenAi,
        customTogether,
        makeProvider({ id: 'custom-md-together-1', type: 'custom', name: 'Duplicate' }),
      ],
      { source: 'local' },
    );
    expect(options.filter((option) => option.id === 'custom-md-together-1')).toHaveLength(1);
    expect(resolveMobileProviderOption(options, 'openai')?.source).toBe('local');
    expect(resolveMobileProviderOption(options, 'custom-md-together-1')?.source).toBe('local');
    expect(resolveMobileProviderOption(options, 'anthropic')?.source).toBe('preset');
  });

  it('解析默认模型：优先启用模型、其次首个模型，最终回退内置映射', () => {
    const custom = makeProvider({
      id: 'custom-md-models',
      type: 'custom',
      defaultModels: [
        { id: 'disabled-first', label: 'Disabled', enabled: false },
        { id: 'enabled-second', label: 'Enabled', enabled: true },
      ],
    });
    const options = mergeProviderOptions([custom]);
    const option = resolveMobileProviderOption(options, 'custom-md-models');
    expect(resolveMobileProviderDefaultModelId(option)).toBe('enabled-second');

    const allDisabled = makeProvider({
      id: 'custom-md-disabled',
      type: 'custom',
      defaultModels: [
        { id: 'first-disabled', label: 'First', enabled: false },
        { id: 'second-disabled', label: 'Second', enabled: false },
      ],
    });
    expect(
      resolveMobileProviderDefaultModelId(
        resolveMobileProviderOption(mergeProviderOptions([allDisabled]), 'custom-md-disabled'),
      ),
    ).toBe('first-disabled');

    expect(
      resolveMobileProviderDefaultModelId(
        resolveMobileProviderOption(mergeProviderOptions([]), 'openai'),
      ),
    ).toBe('gpt-4o');
    expect(
      resolveMobileProviderDefaultModelId(
        resolveMobileProviderOption(mergeProviderOptions([]), 'custom'),
      ),
    ).toBe('custom-model');
    expect(
      resolveMobileProviderDefaultModelId(resolveMobileProviderOption(options, 'missing')),
    ).toBeUndefined();
    expect(resolveMobileProviderDefaultModelId(null)).toBeUndefined();
    expect(resolveMobileProviderOption(options, '')).toBeUndefined();
  });
});

describe('isMaskedProviderApiKey', () => {
  it('识别常见脱敏占位符，不误判真实密钥或空值', () => {
    expect(isMaskedProviderApiKey('[REDACTED]')).toBe(true);
    expect(isMaskedProviderApiKey('redacted-key')).toBe(true);
    expect(isMaskedProviderApiKey('sk-***')).toBe(true);
    expect(isMaskedProviderApiKey('sk-******')).toBe(true);
    expect(isMaskedProviderApiKey('•••')).toBe(true);
    expect(isMaskedProviderApiKey('sk-live-real-key')).toBe(false);
    expect(isMaskedProviderApiKey('')).toBe(false);
    expect(isMaskedProviderApiKey(undefined)).toBe(false);
    expect(isMaskedProviderApiKey(123)).toBe(false);
  });
});

describe('mergeGatewayProvidersForSave', () => {
  const gatewayOpenAi = makeProvider({
    id: 'openai',
    type: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-gateway',
    openaiFastMode: false,
    apiKeyEnv: 'OPENAI_API_KEY',
    upstreamProtocol: 'responses',
    requestOverrides: { headers: { 'x-keep': '1' }, timeoutMs: 2500 },
    defaultModels: [
      {
        id: 'gpt-4o',
        label: 'GPT-4o',
        enabled: true,
        contextWindow: 128000,
        contextWindowOverride: 64000,
        supportsVision: true,
      },
      {
        id: 'gpt-image-2',
        label: 'GPT Image 2',
        enabled: true,
        supportsImageGeneration: true,
      },
    ],
  });
  const gatewayCustom = makeProvider({
    id: 'custom-md-together-1',
    type: 'custom',
    name: 'Together',
    enabled: false,
    baseUrl: 'https://api.together.xyz/v1',
    apiKey: 'together-secret',
    requestOverrides: { headers: { Authorization: 'Bearer keep-me' } },
    defaultModels: [{ id: 'llama-3', label: 'Llama 3', enabled: true, contextWindow: 131072 }],
  });
  const localOpenAi = makeProvider({
    id: 'openai',
    type: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://local.example.com/v1',
    apiKey: 'sk-local-openai',
    defaultModels: [{ id: 'local-model', label: 'Local Model', enabled: true }],
  });
  const localAnthropic = makeProvider({
    id: 'anthropic',
    type: 'anthropic',
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'sk-ant-local',
  });
  const localCustomPreset = makeProvider({
    id: 'custom',
    type: 'custom',
    name: 'Custom',
    baseUrl: '',
    defaultModels: [],
  });

  it('保留网关自定义 Provider 与未展示字段，并把本地缺失预设补全', () => {
    const merged = mergeGatewayProvidersForSave({
      gatewayProviders: [gatewayOpenAi, gatewayCustom],
      localProviders: [localOpenAi, localAnthropic, localCustomPreset],
      selectedProviderId: 'openai',
      apiKey: ' sk-new-openai ',
      baseUrl: 'https://new-openai.example.com/v1',
      enabled: false,
      openaiFastMode: true,
    });

    expect(merged.map((provider) => provider.id)).toEqual([
      'openai',
      'custom-md-together-1',
      'anthropic',
      'custom',
    ]);

    const openai = merged[0]!;
    expect(openai).toMatchObject({
      id: 'openai',
      type: 'openai',
      apiKey: 'sk-new-openai',
      baseUrl: 'https://new-openai.example.com/v1',
      enabled: false,
      openaiFastMode: true,
      apiKeyEnv: 'OPENAI_API_KEY',
      upstreamProtocol: 'responses',
      requestOverrides: { headers: { 'x-keep': '1' }, timeoutMs: 2500 },
    });
    expect(openai.defaultModels).toEqual(gatewayOpenAi.defaultModels);
    expect(openai.createdAt).toBe(gatewayOpenAi.createdAt);
    expect(openai.updatedAt).toBe(gatewayOpenAi.updatedAt);

    const together = merged[1]!;
    expect(together).toEqual(gatewayCustom);
    expect(together.requestOverrides).toEqual({
      headers: { Authorization: 'Bearer keep-me' },
    });

    expect(merged[2]).toMatchObject({ id: 'anthropic', apiKey: 'sk-ant-local' });
    expect(merged[3]).toMatchObject({ id: 'custom', type: 'custom' });
  });

  it('密钥：仅在输入新密钥时覆盖；缺失/脱敏时用本机真实密钥补齐，否则保留原值', () => {
    const gatewayWithoutKey = makeProvider({
      id: 'openai',
      type: 'openai',
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
    });
    const localWithKey = makeProvider({
      id: 'openai',
      type: 'openai',
      apiKey: 'sk-local-openai',
    });

    const filled = mergeGatewayProvidersForSave({
      gatewayProviders: [gatewayWithoutKey],
      localProviders: [localWithKey],
      selectedProviderId: 'openai',
    });
    expect(filled[0]!.apiKey).toBe('sk-local-openai');

    const maskedGateway = makeProvider({
      id: 'openai',
      type: 'openai',
      apiKey: 'sk-***',
    });
    const recovered = mergeGatewayProvidersForSave({
      gatewayProviders: [maskedGateway],
      localProviders: [localWithKey],
      selectedProviderId: 'anthropic',
    });
    expect(recovered[0]!.apiKey).toBe('sk-local-openai');

    const unrecoverable = mergeGatewayProvidersForSave({
      gatewayProviders: [makeProvider({ id: 'openai', type: 'openai', apiKey: '[REDACTED]' })],
      selectedProviderId: 'anthropic',
    });
    expect(unrecoverable[0]!.apiKey).toBe('[REDACTED]');

    const realGatewayKey = mergeGatewayProvidersForSave({
      gatewayProviders: [makeProvider({ id: 'openai', type: 'openai', apiKey: 'sk-gateway-real' })],
      localProviders: [localWithKey],
      selectedProviderId: 'openai',
    });
    expect(realGatewayKey[0]!.apiKey).toBe('sk-gateway-real');

    const overridden = mergeGatewayProvidersForSave({
      gatewayProviders: [makeProvider({ id: 'openai', type: 'openai', apiKey: 'sk-gateway-real' })],
      localProviders: [localWithKey],
      selectedProviderId: 'openai',
      apiKey: '  sk-user-entered  ',
    });
    expect(overridden[0]!.apiKey).toBe('sk-user-entered');

    // 未选中的 Provider 不能丢掉网关真实密钥，也不能被其它 Provider 的新密钥污染。
    const untouched = mergeGatewayProvidersForSave({
      gatewayProviders: [gatewayOpenAi, gatewayCustom],
      selectedProviderId: 'custom-md-together-1',
      apiKey: 'sk-new-custom',
      baseUrl: 'https://custom-new.example.com/v1',
    });
    expect(untouched[0]!.apiKey).toBe('sk-gateway');
    expect(untouched[0]!.baseUrl).toBe('https://api.openai.com/v1');
    expect(untouched[1]).toMatchObject({
      id: 'custom-md-together-1',
      apiKey: 'sk-new-custom',
      baseUrl: 'https://custom-new.example.com/v1',
    });
    expect(untouched[1]!.requestOverrides).toEqual(gatewayCustom.requestOverrides);
  });

  it('本地快照缺失网关 Provider 时保留本地条目与密钥', () => {
    const merged = mergeGatewayProvidersForSave({
      gatewayProviders: [],
      localProviders: [localOpenAi, localAnthropic],
      selectedProviderId: 'anthropic',
      apiKey: 'sk-ant-new',
    });
    expect(merged.map((provider) => provider.id)).toEqual(['openai', 'anthropic']);
    expect(merged[0]!.apiKey).toBe('sk-local-openai');
    expect(merged[1]).toMatchObject({ id: 'anthropic', apiKey: 'sk-ant-new' });
  });

  it('自定义 Provider 密钥被网关省略/脱敏时用 localApiKeyByProvider 补齐', () => {
    const maskedCustom = makeProvider({
      id: 'custom-md-together-1',
      type: 'custom',
      name: 'Together',
      baseUrl: 'https://api.together.xyz/v1',
      apiKey: 'sk-***',
    });
    const merged = mergeGatewayProvidersForSave({
      gatewayProviders: [gatewayOpenAi, maskedCustom],
      localApiKeyByProvider: { 'custom-md-together-1': 'sk-local-custom' },
      selectedProviderId: 'custom-md-together-1',
    });
    expect(merged[0]!.apiKey).toBe('sk-gateway');
    expect(merged[1]).toMatchObject({
      id: 'custom-md-together-1',
      apiKey: 'sk-local-custom',
      baseUrl: maskedCustom.baseUrl,
    });

    const omittedCustom = makeProvider({
      id: 'custom-md-omitted',
      type: 'custom',
      name: 'Omitted',
      baseUrl: 'https://api.omitted.example/v1',
    });
    const filled = mergeGatewayProvidersForSave({
      gatewayProviders: [omittedCustom],
      localApiKeyByProvider: { 'custom-md-omitted': 'sk-local-omitted' },
      selectedProviderId: 'anthropic',
    });
    expect(filled[0]!.apiKey).toBe('sk-local-omitted');
  });
});

describe('buildProviderSavePayload', () => {
  const gatewayOpenAi = makeProvider({
    id: 'openai',
    type: 'openai',
    name: 'OpenAI',
    defaultModels: [{ id: 'gpt-4o', label: 'GPT-4o', enabled: true }],
  });
  const gatewayCustom = makeProvider({
    id: 'custom-md-together-1',
    type: 'custom',
    name: 'Together',
    baseUrl: 'https://api.together.xyz/v1',
    defaultModels: [
      { id: 'disabled-model', label: 'Disabled', enabled: false },
      { id: 'llama-3', label: 'Llama 3', enabled: true },
    ],
  });

  it('选中动态 Provider 时生成对应 chat/fast 选择并保留网关 image/compaction', () => {
    const payload = buildProviderSavePayload({
      gatewayProviders: [gatewayOpenAi, gatewayCustom],
      gatewayActiveSelection: {
        chat: { providerId: 'openai', modelId: 'gpt-4o' },
        fast: { providerId: 'openai', modelId: 'gpt-4o' },
        image: { providerId: 'previous-image-provider', modelId: 'previous-image-model' },
        compaction: { providerId: 'openai', modelId: 'gpt-4o' },
      },
      selectedProviderId: 'custom-md-together-1',
      imageProviderId: 'openai',
    });

    expect(payload.providers.map((provider) => provider.id)).toEqual([
      'openai',
      'custom-md-together-1',
    ]);
    expect(payload.activeSelection).toEqual({
      chat: { providerId: 'custom-md-together-1', modelId: 'llama-3' },
      fast: { providerId: 'custom-md-together-1', modelId: 'llama-3' },
      image: { providerId: 'openai', modelId: 'gpt-image-2' },
      compaction: { providerId: 'openai', modelId: 'gpt-4o' },
    });
  });

  it('优先使用显式模型 ID，支持映射缺失时沿用原图片选择与内置模型回退', () => {
    const explicit = buildProviderSavePayload({
      gatewayProviders: [gatewayOpenAi, gatewayCustom],
      selectedProviderId: 'custom-md-together-1',
      modelId: ' explicit-model ',
    });
    expect(explicit.activeSelection.chat).toEqual({
      providerId: 'custom-md-together-1',
      modelId: 'explicit-model',
    });
    expect(explicit.activeSelection.fast).toEqual({
      providerId: 'custom-md-together-1',
      modelId: 'explicit-model',
    });
    expect(explicit.activeSelection.image).toBeUndefined();

    const preservedImage = buildProviderSavePayload({
      gatewayProviders: [gatewayOpenAi, gatewayCustom],
      gatewayActiveSelection: {
        chat: { providerId: 'openai', modelId: 'gpt-4o' },
        fast: { providerId: 'openai', modelId: 'gpt-4o' },
        image: { providerId: 'previous-image-provider', modelId: 'previous-image-model' },
      },
      selectedProviderId: 'openai',
      imageProviderId: 'previous-image-provider',
      imageModelIdByProvider: {},
    });
    expect(preservedImage.activeSelection.image).toEqual({
      providerId: 'previous-image-provider',
      modelId: 'previous-image-model',
    });

    const fallbackModel = buildProviderSavePayload({
      gatewayProviders: [makeProvider({ id: 'openai', type: 'openai', defaultModels: [] })],
      selectedProviderId: 'openai',
    });
    expect(fallbackModel.activeSelection.chat).toEqual({
      providerId: 'openai',
      modelId: 'gpt-4o',
    });
  });
});

describe('load/save gateway providers actions', () => {
  beforeEach(() => {
    mockedCreateSettingsClient.mockReset();
  });

  const gatewayOpenAi = makeProvider({
    id: 'openai',
    type: 'openai',
    name: 'OpenAI',
    apiKey: 'sk-gateway',
    openaiFastMode: false,
  });
  const gatewayCustom = makeProvider({
    id: 'custom-md-together-1',
    type: 'custom',
    name: 'Together',
    baseUrl: 'https://api.together.xyz/v1',
    apiKey: 'together-secret',
    defaultModels: [
      { id: 'llama-3', label: 'Llama 3', enabled: true },
      { id: 'mixtral', label: 'Mixtral', enabled: true },
    ],
  });
  const gatewayActiveSelection = {
    chat: { providerId: 'openai', modelId: 'openai-model' },
    fast: { providerId: 'openai', modelId: 'openai-model' },
    compaction: { providerId: 'openai', modelId: 'openai-model' },
  };

  it('缺少上下文或选中 Provider 时优雅失败且不创建客户端', async () => {
    const noContext = await loadGatewayProvidersOnGateway({ gatewayUrl: '', token: null });
    expect(noContext).toMatchObject({ ok: false, providers: [] });
    expect(noContext.message).toContain('未登录或未配置网关地址');

    const noSelection = await saveProviderConfigOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
      localProviders: [],
      selectedProviderId: '  ',
    });
    expect(noSelection).toEqual({ ok: false, message: '请先选择 Provider。' });

    const noToken = await saveProviderConfigOnGateway({
      gatewayUrl: 'http://gw',
      token: null,
      localProviders: [],
      selectedProviderId: 'openai',
    });
    expect(noToken.ok).toBe(false);
    expect(noToken.message).toContain('未登录或未配置网关地址');
    expect(mockedCreateSettingsClient).not.toHaveBeenCalled();
  });

  it('读取网关 Provider 列表并解析自定义 Provider', async () => {
    const getProviders = vi.fn().mockResolvedValue({
      providers: [gatewayOpenAi, gatewayCustom],
      activeSelection: gatewayActiveSelection,
    });
    mockedCreateSettingsClient.mockReturnValue({
      getProviders,
    } as unknown as ReturnType<typeof createSettingsClient>);

    const result = await loadGatewayProvidersOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
    });
    expect(result.ok).toBe(true);
    expect(result.providers.map((provider) => provider.id)).toEqual([
      'openai',
      'custom-md-together-1',
    ]);
    expect(result.activeSelection).toEqual(gatewayActiveSelection);
    expect(getProviders).toHaveBeenCalledWith('token');
  });

  it('保存时先 GET 再 PUT 合并后的完整数组，保留自定义 Provider 与字段', async () => {
    const getProviders = vi.fn().mockResolvedValue({
      providers: [gatewayOpenAi, gatewayCustom],
      activeSelection: gatewayActiveSelection,
    });
    const putProviders = vi
      .fn()
      .mockImplementation(async (_token: string, body: Record<string, unknown>) => ({
        providers: body.providers,
        activeSelection: body.activeSelection,
      }));
    mockedCreateSettingsClient.mockReturnValue({
      getProviders,
      putProviders,
    } as unknown as ReturnType<typeof createSettingsClient>);

    const localProviders = [
      makeProvider({
        id: 'openai',
        type: 'openai',
        apiKey: 'sk-local-openai',
      }),
      makeProvider({
        id: 'anthropic',
        type: 'anthropic',
        apiKey: 'sk-ant-local',
      }),
    ];
    const imageGenerationDefaults = {
      size: '1024x1024',
      quality: 'medium',
      outputFormat: 'png',
      background: 'auto',
      moderation: 'auto',
      count: 1,
    };

    const result = await saveProviderConfigOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
      localProviders,
      selectedProviderId: 'custom-md-together-1',
      apiKey: ' sk-new-custom ',
      modelId: 'llama-3',
      openaiFastMode: true,
      imageProviderId: 'openai',
      imageGenerationDefaults,
    });

    expect(result.ok).toBe(true);
    expect(getProviders).toHaveBeenCalledWith('token');
    expect(putProviders).toHaveBeenCalledTimes(1);

    const sent = putProviders.mock.calls[0]?.[1] as {
      providers: AIProvider[];
      activeSelection: typeof gatewayActiveSelection;
      imageGenerationDefaults: typeof imageGenerationDefaults;
    };
    expect(sent.providers.map((provider) => provider.id)).toEqual([
      'openai',
      'custom-md-together-1',
      'anthropic',
    ]);
    expect(sent.providers[0]).toMatchObject({ id: 'openai', apiKey: 'sk-gateway' });
    expect(sent.providers[1]).toMatchObject({
      id: 'custom-md-together-1',
      type: 'custom',
      baseUrl: 'https://api.together.xyz/v1',
      apiKey: 'sk-new-custom',
    });
    expect(sent.providers[1]!.defaultModels).toEqual(gatewayCustom.defaultModels);
    expect(sent.providers[2]).toMatchObject({ id: 'anthropic', apiKey: 'sk-ant-local' });
    expect(sent.activeSelection).toEqual({
      chat: { providerId: 'custom-md-together-1', modelId: 'llama-3' },
      fast: { providerId: 'custom-md-together-1', modelId: 'llama-3' },
      image: { providerId: 'openai', modelId: 'gpt-image-2' },
      compaction: { providerId: 'openai', modelId: 'openai-model' },
    });
    expect(sent.imageGenerationDefaults).toEqual(imageGenerationDefaults);
    expect(result.providers?.map((provider) => provider.id)).toEqual([
      'openai',
      'custom-md-together-1',
      'anthropic',
    ]);
  });

  it('选中 OpenAI 时更新 Fast 模式与密钥，同时保留自定义 Provider', async () => {
    const getProviders = vi.fn().mockResolvedValue({
      providers: [gatewayOpenAi, gatewayCustom],
      activeSelection: gatewayActiveSelection,
    });
    const putProviders = vi
      .fn()
      .mockImplementation(async (_token: string, body: Record<string, unknown>) => ({
        providers: body.providers,
        activeSelection: body.activeSelection,
      }));
    mockedCreateSettingsClient.mockReturnValue({
      getProviders,
      putProviders,
    } as unknown as ReturnType<typeof createSettingsClient>);

    const result = await saveProviderConfigOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
      localProviders: [makeProvider({ id: 'openai', type: 'openai', apiKey: 'sk-local' })],
      selectedProviderId: 'openai',
      apiKey: 'sk-new-openai',
      baseUrl: 'https://new-openai.example.com/v1',
      modelId: 'gpt-4o',
      openaiFastMode: true,
      imageProviderId: 'openai',
    });

    expect(result.ok).toBe(true);
    const sent = putProviders.mock.calls[0]?.[1] as { providers: AIProvider[] };
    expect(sent.providers[0]).toMatchObject({
      id: 'openai',
      apiKey: 'sk-new-openai',
      baseUrl: 'https://new-openai.example.com/v1',
      openaiFastMode: true,
    });
    expect(sent.providers.find((provider) => provider.id === 'custom-md-together-1')).toEqual(
      gatewayCustom,
    );
  });

  it('GET 失败 / 畸形载荷时不 PUT，PUT 失败返回结构化错误', async () => {
    const putProviders = vi.fn();
    const getProviders = vi.fn().mockResolvedValueOnce(null);
    mockedCreateSettingsClient.mockReturnValue({
      getProviders,
      putProviders,
    } as unknown as ReturnType<typeof createSettingsClient>);

    const malformed = await saveProviderConfigOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
      localProviders: [],
      selectedProviderId: 'openai',
    });
    expect(malformed.ok).toBe(false);
    expect(malformed.message).toContain('无效的 Provider 配置');
    expect(putProviders).not.toHaveBeenCalled();

    getProviders.mockResolvedValueOnce({
      providers: [gatewayOpenAi, gatewayCustom],
      activeSelection: gatewayActiveSelection,
    });
    putProviders.mockRejectedValueOnce(new Error('HTTP 500：保存失败'));
    const failed = await saveProviderConfigOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
      localProviders: [],
      selectedProviderId: 'openai',
    });
    expect(failed).toEqual({ ok: false, message: 'HTTP 500：保存失败' });
  });

  it('保存时用 localApiKeyByProvider 补齐网关省略的自定义 Provider 密钥', async () => {
    const customWithoutKey = makeProvider({
      id: 'custom-md-no-key',
      type: 'custom',
      name: 'NoKey',
      baseUrl: 'https://api.nokey.example/v1',
    });
    const getProviders = vi.fn().mockResolvedValue({
      providers: [gatewayOpenAi, customWithoutKey],
      activeSelection: gatewayActiveSelection,
    });
    const putProviders = vi
      .fn()
      .mockImplementation(async (_token: string, body: Record<string, unknown>) => ({
        providers: body.providers,
        activeSelection: body.activeSelection,
      }));
    mockedCreateSettingsClient.mockReturnValue({
      getProviders,
      putProviders,
    } as unknown as ReturnType<typeof createSettingsClient>);

    const result = await saveProviderConfigOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
      localProviders: [],
      localApiKeyByProvider: { 'custom-md-no-key': 'sk-local-custom' },
      selectedProviderId: 'custom-md-no-key',
      modelId: 'custom-md-no-key-model',
    });
    expect(result.ok).toBe(true);
    const sent = putProviders.mock.calls[0]?.[1] as { providers: AIProvider[] };
    expect(sent.providers.find((provider) => provider.id === 'openai')?.apiKey).toBe('sk-gateway');
    expect(sent.providers.find((provider) => provider.id === 'custom-md-no-key')?.apiKey).toBe(
      'sk-local-custom',
    );
  });

  it('读取抛错时转为结构化失败', async () => {
    mockedCreateSettingsClient.mockReturnValue({
      getProviders: vi.fn().mockRejectedValue(new Error('网络中断')),
    } as unknown as ReturnType<typeof createSettingsClient>);

    const result = await loadGatewayProvidersOnGateway({
      gatewayUrl: 'http://gw',
      token: 'token',
    });
    expect(result).toEqual({ ok: false, providers: [], message: '网络中断' });
  });
});
