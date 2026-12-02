import { describe, expect, it } from 'vitest';
import {
  materializeProviderConfig,
  materializeProviderConfigForStorage,
} from '../../provider/provider-config.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'provider-config-storage-test-secret-1234567890';

describe('materializeProviderConfigForStorage', () => {
  it('落库保留自定义模型，丢弃与 catalog 一致的模型', async () => {
    const catalog = await materializeProviderConfig(undefined, undefined);
    const catalogProvider = catalog.providers.find((provider) => provider.type === 'deepseek');
    expect(catalogProvider).toBeDefined();
    expect(catalogProvider?.defaultModels.length ?? 0).toBeGreaterThan(0);

    const customModel = { id: 'relay-only-model', label: 'Relay Only Model', enabled: true };
    const { providers } = await materializeProviderConfigForStorage(
      [
        {
          ...catalogProvider,
          id: 'deepseek',
          defaultModels: [...(catalogProvider?.defaultModels ?? []), customModel],
        },
      ],
      null,
    );

    expect(providers[0]?.defaultModels).toEqual([customModel]);
  });

  it('custom 类型 provider 无 catalog 对应项时原样保留', async () => {
    const customProvider = {
      id: 'custom-relay',
      type: 'custom' as const,
      name: 'Custom Relay',
      enabled: true,
      baseUrl: 'https://relay.example/v1',
      defaultModels: [{ id: 'relay-model', label: 'Relay Model', enabled: true }],
    };

    const { providers } = await materializeProviderConfigForStorage([customProvider], null);

    expect(providers.find((provider) => provider.id === 'custom-relay')?.defaultModels).toEqual(
      customProvider.defaultModels,
    );
  });

  it('同 type 的第二个 provider（用户自建渠道）不参与 catalog 去重，导入的模型必须保留', async () => {
    const catalog = await materializeProviderConfig(undefined, undefined);
    const builtin = catalog.providers.find((provider) => provider.type === 'anthropic');
    const catalogModel = builtin?.defaultModels[0];
    expect(builtin).toBeDefined();
    expect(catalogModel).toBeDefined();
    if (!builtin || !catalogModel) return;

    // 用户自建的同 type 渠道（如「kiro渠道」）：id 与内置实例不同，而模型与 catalog
    // **逐字段一致**——「导入上游模型」时前端正是把本地同名模型（catalog 派生值）铺平
    // 进导入项。修复前这里会被判定成「与 catalog 相同的冗余」而剔除，落库 0 个模型，
    // 读取时 syncFromCatalog 又只补全同 type 的第一个 provider，于是导入永远不成功。
    const relayProvider = {
      ...builtin,
      id: 'anthropic-relay',
      name: 'kiro渠道',
      baseUrl: 'https://relay.example/v1',
      defaultModels: [{ ...catalogModel }],
    };

    const { providers } = await materializeProviderConfigForStorage([builtin, relayProvider], null);

    // 内置实例（同 type 的第一个）仍按 catalog 去重：读取时会被 syncFromCatalog 补回。
    expect(providers.find((provider) => provider.id === builtin.id)?.defaultModels).toEqual([]);
    // 自建渠道必须原样保留（它没有任何 catalog 补全路径）。
    expect(
      providers
        .find((provider) => provider.id === 'anthropic-relay')
        ?.defaultModels.map((model) => model.id),
    ).toEqual([catalogModel.id]);
  });

  it('落库后读回不丢失指向 catalog 派生模型的默认选择', async () => {
    const catalog = await materializeProviderConfig(undefined, undefined);
    const provider = catalog.providers.find(
      (item) => item.enabled && item.defaultModels.some((model) => model.enabled),
    );
    expect(provider).toBeDefined();
    const model = provider?.defaultModels.find((item) => item.enabled);
    expect(model).toBeDefined();

    const selection = {
      chat: { providerId: provider?.id ?? '', modelId: model?.id ?? '' },
      fast: { providerId: provider?.id ?? '', modelId: model?.id ?? '' },
    };

    // 落库只保留覆盖项：catalog 派生模型不会写回，读取时必须等目录同步补回
    // 模型清单后再校验选择，否则会误判失效并静默回退到 fallback。
    const stored = await materializeProviderConfigForStorage(catalog.providers, selection);
    expect(stored.activeSelection.chat).toEqual(selection.chat);

    const readBack = await materializeProviderConfig(stored.providers, stored.activeSelection);
    expect(readBack.activeSelection.chat).toEqual(selection.chat);
    expect(readBack.activeSelection.fast).toEqual(selection.fast);
  });

  it('openclaw 平台可落库，且用户追加的 openclaw/<agentId> 不会被 catalog 去重丢掉', async () => {
    const catalog = await materializeProviderConfig(undefined, undefined);
    const openclaw = catalog.providers.find((provider) => provider.type === 'openclaw');
    expect(openclaw).toBeDefined();
    if (!openclaw) {
      throw new Error('openclaw preset missing from catalog');
    }

    // 默认关闭，且默认上游指向 Gateway 的 OpenAI 兼容端点。
    expect(openclaw.enabled).toBe(false);
    expect(openclaw.baseUrl).toBe('http://127.0.0.1:18789/v1');
    expect(openclaw.upstreamProtocol).toBe('chat_completions');
    expect(openclaw.apiKeyEnv).toBe('OPENCLAW_GATEWAY_TOKEN');
    expect(openclaw.defaultModels.map((model) => model.id)).toEqual(['openclaw/default']);

    // 多智能体场景：用户自己加 openclaw/<agentId>。它不在 catalog 清单里，
    // 落库时必须作为「自定义模型」保留，不能被 catalog 去重掉。
    const agentModel = { id: 'openclaw/research', label: 'Research agent', enabled: true };
    const { providers } = await materializeProviderConfigForStorage(
      [{ ...openclaw, defaultModels: [...openclaw.defaultModels, agentModel] }],
      null,
    );

    expect(providers[0]?.type).toBe('openclaw');
    expect(providers[0]?.defaultModels).toEqual([agentModel]);
  });
});
