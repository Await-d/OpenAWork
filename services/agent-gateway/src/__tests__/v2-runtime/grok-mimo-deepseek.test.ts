import { describe, expect, it } from 'vitest';
import {
  buildProviderOptions,
  type ExtendedThinkingConfig,
} from '../../v2-runtime/upstream/provider-options.js';

const thinking = (
  providerType: string,
  supportsThinking: boolean,
  effort: ExtendedThinkingConfig['effort'] = 'high',
): ExtendedThinkingConfig => ({
  config: { type: 'enabled', budgetTokens: 8192 },
  effort,
  providerType,
  supportsThinking,
});

describe('native provider thinking options', () => {
  it('maps xAI reasoning to its native provider scope', () => {
    const result = buildProviderOptions({
      thinking: thinking('xai', true),
      model: 'grok-3',
    });
    expect(result?.xai).toMatchObject({ reasoning_effort: 'high' });
  });

  it('maps MiMo reasoning effort without the redundant toggle', () => {
    const result = buildProviderOptions({
      thinking: thinking('mimo', true),
      model: 'mimo-v2.5-pro',
    });
    // 与 DeepSeek 同一处理：开启思考只发力度，不硬发 `thinking: { type: 'enabled' }`。
    expect(result?.mimo).not.toHaveProperty('thinking');
    expect(result?.mimo).toMatchObject({ reasoning_effort: 'high' });
  });

  it('maps DeepSeek thinking for chat models', () => {
    const result = buildProviderOptions({
      thinking: thinking('deepseek', true),
      model: 'deepseek-chat',
    });
    // 开启思考时**不再硬发** `thinking: { type: 'enabled' }`：DeepSeek 默认就是
    // enabled，显式开启没有语义增量，反而会让只认标准 OpenAI 字段的第三方中转
    // 把请求判成非标形态。关闭语义仍由 disabled 分支显式表达。
    expect(result?.deepseek).not.toHaveProperty('thinking');
    expect(result?.deepseek).toMatchObject({ reasoning_effort: 'high' });
  });

  // DeepSeek 官方（OpenAI 格式）用 `reasoning_effort: 'low' | 'high' | 'max'` 控力度。
  // 关键：省略 reasoning_effort 不等于低档，官方默认 effort 是 high，
  // 所以 minimal/low 必须显式下发 low，否则低档位实际拿到 high。
  it.each([
    ['minimal', 'low'],
    ['low', 'low'],
    ['medium', 'high'],
    ['high', 'high'],
    ['xhigh', 'max'],
    ['max', 'max'],
  ] as const)('maps DeepSeek effort %s to reasoning_effort %s', (effort, expected) => {
    const result = buildProviderOptions({
      thinking: thinking('deepseek', true, effort),
      model: 'deepseek-chat',
    });
    expect(result?.deepseek).toMatchObject({ reasoning_effort: expected });
    expect(result?.deepseek).not.toHaveProperty('thinking');
  });

  it('omits explicit thinking for DeepSeek reasoner models', () => {
    const result = buildProviderOptions({
      thinking: thinking('deepseek', true),
      model: 'deepseek-reasoner',
    });
    expect(result).toBeUndefined();
  });
});
