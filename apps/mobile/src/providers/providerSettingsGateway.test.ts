import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSettingsClient } from '@openAwork/web-client';
import {
  extractOpenAiFastMode,
  fetchUpstreamModelsOnGateway,
  parseFastModeResult,
  parseModelContextResult,
  parseProviderTestResult,
  parseSyncCatalogResult,
  parseUpstreamModelsResult,
  putModelContextOnGateway,
  putProviderFastModeOnGateway,
  syncModelsCatalogOnGateway,
  testProviderOnGateway,
  validateContextWindowInput,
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
