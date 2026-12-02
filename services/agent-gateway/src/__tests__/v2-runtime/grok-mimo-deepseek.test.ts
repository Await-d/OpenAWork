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

  it('maps MiMo thinking and reasoning effort', () => {
    const result = buildProviderOptions({
      thinking: thinking('mimo', true),
      model: 'mimo-v2.5-pro',
    });
    expect(result?.mimo).toMatchObject({
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
    });
  });

  it('maps DeepSeek thinking for chat models', () => {
    const result = buildProviderOptions({
      thinking: thinking('deepseek', true),
      model: 'deepseek-chat',
    });
    expect(result?.deepseek).toMatchObject({ thinking: { type: 'enabled' } });
  });

  // DeepSeek 官方（OpenAI 格式）把思考控制拆成两个独立参数：
  //   thinking: { type: 'enabled' | 'disabled' } —— 开关
  //   reasoning_effort: 'low' | 'high' | 'max'  —— 力度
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
    expect(result?.deepseek).toMatchObject({
      thinking: { type: 'enabled' },
      reasoning_effort: expected,
    });
  });

  it('omits explicit thinking for DeepSeek reasoner models', () => {
    const result = buildProviderOptions({
      thinking: thinking('deepseek', true),
      model: 'deepseek-reasoner',
    });
    expect(result).toBeUndefined();
  });
});
