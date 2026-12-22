/**
 * 移动端内置 Provider 预设与默认模型映射（单一来源）。
 *
 * 此模块不依赖 Expo / 网关客户端，供 store 持久化与 provider 网关适配层共同引用，
 * 避免两处维护出不同的预设列表或默认模型映射。
 */

export interface MobileProviderPreset {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly baseUrl: string;
}

export const MOBILE_PROVIDER_PRESETS = [
  { id: 'openai', type: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  {
    id: 'anthropic',
    type: 'anthropic',
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
  },
  {
    id: 'deepseek',
    type: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
  },
  {
    id: 'qwen',
    type: 'qwen',
    name: 'Qwen (阿里云)',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  },
  {
    id: 'zhipu',
    type: 'custom',
    name: '智谱 AI',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
  },
  { id: 'custom', type: 'custom', name: 'Custom', baseUrl: '' },
] as const satisfies readonly MobileProviderPreset[];

export const MOBILE_DEFAULT_MODEL_ID_BY_PROVIDER: Record<string, string> = {
  openai: 'gpt-4o',
  anthropic: 'claude-3-5-sonnet-20241022',
  deepseek: 'deepseek-chat',
  qwen: 'qwen-max',
  zhipu: 'glm-4',
  custom: 'custom-model',
};

export const MOBILE_IMAGE_MODEL_ID_BY_PROVIDER: Record<string, string> = {
  openai: 'gpt-image-2',
};

export const MOBILE_DEFAULT_IMAGE_PROVIDER_ID = 'openai';
