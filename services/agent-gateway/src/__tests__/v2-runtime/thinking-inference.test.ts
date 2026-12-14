import { describe, expect, it } from 'vitest';
import {
  buildProviderOptions,
  type ExtendedThinkingConfig,
} from '../../v2-runtime/upstream/provider-options.js';

const thinking = (
  providerType: string,
  model: string,
  supportsThinking: boolean,
  effort: ExtendedThinkingConfig['effort'] = 'medium',
): ExtendedThinkingConfig => ({
  config: { type: 'enabled', budgetTokens: 8192 },
  effort,
  providerType,
  supportsThinking,
});

describe('thinking inference for matcher-based platforms', () => {
  it('infers Qwen thinking from its catalog matcher', () => {
    const result = buildProviderOptions({
      thinking: thinking('qwen', 'qwen3-235b-a22b', false),
      model: 'qwen3-235b-a22b',
    });
    expect(result?.qwen).toMatchObject({ enable_thinking: true, thinking_budget: 8192 });
  });

  it('infers Moonshot thinking from its catalog matcher', () => {
    const result = buildProviderOptions({
      thinking: thinking('moonshot', 'kimi-k2.5', false, 'high'),
      model: 'kimi-k2.5',
    });
    expect(result?.moonshot).toMatchObject({ thinking: { type: 'enabled' } });
  });

  it('infers MiMo effort from its catalog matcher', () => {
    const result = buildProviderOptions({
      thinking: thinking('mimo', 'mimo-v2.5-pro', false),
      model: 'mimo-v2.5-pro',
    });
    // 开启思考只发力度，不硬发 `thinking: { type: 'enabled' }`（与 DeepSeek 一致）。
    expect(result?.mimo).not.toHaveProperty('thinking');
    expect(result?.mimo).toMatchObject({ reasoning_effort: 'medium' });
  });

  it('returns undefined for a model without thinking support', () => {
    expect(
      buildProviderOptions({
        thinking: thinking('qwen', 'qwen-turbo', false),
        model: 'qwen-turbo',
      }),
    ).toBeUndefined();
  });

  it('honors an explicit thinking support flag', () => {
    const result = buildProviderOptions({
      thinking: thinking('anthropic', 'claude-opus-4-0', true),
      model: 'claude-opus-4-0',
    });
    // Anthropic 只发官方形态：adaptive + effort（8192 预算折算成 medium 档），
    // 不再下发 `enabled` + `budgetTokens`，与模型号无关。
    expect(result?.anthropic).toMatchObject({ thinking: { type: 'adaptive' }, effort: 'medium' });
  });
});
