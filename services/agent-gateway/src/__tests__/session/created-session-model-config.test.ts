/**
 * `resolveCreatedSessionModelConfig` —— 新建会话的模型绑定。
 *
 * 核心不变量：**客户端上报的选型优先于服务端全局默认**。
 *
 * 客户端传上来的就是输入框里当时显示的那个模型（前端用
 * `resolveEffectiveChatModelSelection` 解析）。过去这里在 `useDefaultModel: true` 时
 * 完全忽略 metadata、强制换成 `activeSelection.chat`，结果就是「界面显示 A、
 * 首条消息用 B」，而 B 可能压根没配凭据 —— 用户看到的是「新对话第一条必报错，
 * 重选一次模型才好」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const catalogMocks = vi.hoisted(() => ({
  getCatalog: vi.fn(),
}));
const thinkingMocks = vi.hoisted(() => ({
  readUserChatThinkingSettings: vi.fn(() => ({ enabled: false, effort: 'medium' })),
}));

// 被测模块只从这两个模块各取一个符号，因此只替换那一个导出即可 ——
// 不要写成 `importOriginal<typeof import(...)>()`：`consistent-type-imports`
// 的 `disallowTypeAnnotations` 默认开启，内联 `import()` 类型注解会被 lint 拒绝。
vi.mock('../../provider/provider-catalog.js', () => ({
  getCatalog: catalogMocks.getCatalog,
}));
vi.mock('../../user/user-thinking-defaults.js', () => ({
  readUserChatThinkingSettings: thinkingMocks.readUserChatThinkingSettings,
}));

import { resolveCreatedSessionModelConfig } from '../../session/created-session-model-config.js';

type Provider = {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
  defaultModels: { id: string; label: string; enabled: boolean }[];
};

function provider(input: Partial<Provider> & { id: string }): Provider {
  return {
    name: input.id,
    type: 'openai',
    enabled: true,
    defaultModels: [],
    ...input,
  };
}

function mockCatalog(input: {
  providers: Provider[];
  chatProviderId: string;
  chatModelId: string;
}): void {
  catalogMocks.getCatalog.mockResolvedValue({
    manager: {},
    providers: input.providers,
    activeSelection: {
      chat: { providerId: input.chatProviderId, modelId: input.chatModelId },
    },
    builtAt: Date.now(),
  });
}

/** `SessionMetadataPatch` 只在 service 内部由 schema 产出，测试里给最小形状即可。 */
function metadata(input: Record<string, unknown>): never {
  return input as never;
}

beforeEach(() => {
  catalogMocks.getCatalog.mockReset();
  thinkingMocks.readUserChatThinkingSettings.mockReturnValue({ enabled: false, effort: 'medium' });
});

describe('resolveCreatedSessionModelConfig — 客户端选型优先', () => {
  it('未手选时，metadata 里有效且 enabled 的模型仍优先于全局默认', async () => {
    mockCatalog({
      providers: [
        provider({
          id: 'provider-a',
          defaultModels: [{ id: 'model-a', label: 'Model A', enabled: true }],
        }),
        provider({
          id: 'provider-b',
          defaultModels: [{ id: 'model-b', label: 'Model B', enabled: true }],
        }),
      ],
      chatProviderId: 'provider-a',
      chatModelId: 'model-a',
    });

    const config = await resolveCreatedSessionModelConfig(
      'user-1',
      metadata({ providerId: 'provider-b', modelId: 'model-b' }),
      { useDefaultModel: true, useDefaultThinking: true },
    );

    expect(config).toMatchObject({ providerId: 'provider-b', modelId: 'model-b' });
  });

  it('客户端模型已 disabled 时退回全局默认（目录已变，不能按陈旧值建会话）', async () => {
    mockCatalog({
      providers: [
        provider({
          id: 'provider-a',
          defaultModels: [{ id: 'model-a', label: 'Model A', enabled: true }],
        }),
        provider({
          id: 'provider-b',
          defaultModels: [{ id: 'model-b', label: 'Model B', enabled: false }],
        }),
      ],
      chatProviderId: 'provider-a',
      chatModelId: 'model-a',
    });

    const config = await resolveCreatedSessionModelConfig(
      'user-1',
      metadata({ providerId: 'provider-b', modelId: 'model-b' }),
      { useDefaultModel: true, useDefaultThinking: true },
    );

    expect(config).toMatchObject({ providerId: 'provider-a', modelId: 'model-a' });
  });

  it('手选允许 catalog 未收录的模型（与 stream 路由的显式选择口径一致）', async () => {
    mockCatalog({
      providers: [
        provider({
          id: 'provider-a',
          defaultModels: [{ id: 'model-a', label: 'Model A', enabled: true }],
        }),
        provider({ id: 'provider-b', defaultModels: [] }),
      ],
      chatProviderId: 'provider-a',
      chatModelId: 'model-a',
    });

    const config = await resolveCreatedSessionModelConfig(
      'user-1',
      metadata({ providerId: 'provider-b', modelId: 'model-not-in-catalog' }),
      { useDefaultModel: false, useDefaultThinking: true },
    );

    expect(config).toMatchObject({ providerId: 'provider-b', modelId: 'model-not-in-catalog' });
  });

  it('客户端没给选型时才用全局默认', async () => {
    mockCatalog({
      providers: [
        provider({
          id: 'provider-a',
          defaultModels: [{ id: 'model-a', label: 'Model A', enabled: true }],
        }),
      ],
      chatProviderId: 'provider-a',
      chatModelId: 'model-a',
    });

    const config = await resolveCreatedSessionModelConfig('user-1', metadata({}), {
      useDefaultModel: true,
      useDefaultThinking: true,
    });

    expect(config).toMatchObject({ providerId: 'provider-a', modelId: 'model-a' });
  });
});
