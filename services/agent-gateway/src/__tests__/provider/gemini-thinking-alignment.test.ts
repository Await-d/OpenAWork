/**
 * Regression coverage for the Gemini thinking-control alignment.
 *
 * Mirrors opencode #26279. The cases below lock in:
 *   - gemini-3 sub-model thinking_level subsets
 *   - gemini-2.5-pro 32_768 budget cap (vs. 24_576 elsewhere)
 *   - "thinking disabled" path: gemini-3 emits thinking_level (no
 *     thinking_budget=0), gemini-2.5-pro emits a non-zero floor (128)
 *     because the model rejects budget=0
 *   - GPT-5 effort clamp keeps existing OpenAI / OpenRouter cases working
 */

import { describe, expect, it } from 'vitest';
import {
  buildProviderOptions,
  type ExtendedThinkingConfig,
  type ReasoningEffort,
} from '../../v2-runtime/upstream/provider-options.js';

const baseThinking: ExtendedThinkingConfig = {
  config: { type: 'enabled', budgetTokens: 8192 },
  effort: 'medium',
  providerType: 'gemini',
  supportsThinking: true,
};

function geminiCfg(model: string, effort: ReasoningEffort, enabled = true) {
  const options = buildProviderOptions({
    thinking: {
      ...baseThinking,
      effort,
      config: enabled ? { type: 'enabled', budgetTokens: 8192 } : { type: 'disabled' },
    },
    model,
  });
  return options?.['gemini'] as
    { google?: { thinking_config?: Record<string, unknown> } } | undefined;
}

describe('buildProviderOptions — gemini-3 thinking_level subsets', () => {
  it('gemini-3-pro accepts low/medium/high; effort xhigh clamps to high', () => {
    expect(geminiCfg('gemini-3-pro', 'xhigh')?.google?.thinking_config).toMatchObject({
      include_thoughts: true,
      thinking_level: 'high',
    });
  });

  it('gemini-3-pro upgrades minimal to low (minimal not in subset)', () => {
    expect(geminiCfg('gemini-3-pro', 'minimal')?.google?.thinking_config).toMatchObject({
      thinking_level: 'low',
    });
  });

  it('gemini-3-flash supports the full minimal/low/medium/high subset', () => {
    expect(geminiCfg('gemini-3-flash', 'minimal')?.google?.thinking_config).toMatchObject({
      thinking_level: 'minimal',
    });
    expect(geminiCfg('gemini-3-flash', 'medium')?.google?.thinking_config).toMatchObject({
      thinking_level: 'medium',
    });
    // xhigh → high (Gemini level scale tops out at 'high')
    expect(geminiCfg('gemini-3-flash', 'xhigh')?.google?.thinking_config).toMatchObject({
      thinking_level: 'high',
    });
  });

  it('gemini-3-flash-image only accepts minimal / high', () => {
    // medium → minimal (largest supported ≤ medium is 'minimal')
    expect(geminiCfg('gemini-3-flash-image', 'medium')?.google?.thinking_config).toMatchObject({
      thinking_level: 'minimal',
    });
    expect(geminiCfg('gemini-3-flash-image', 'high')?.google?.thinking_config).toMatchObject({
      thinking_level: 'high',
    });
  });

  it('gemini-3-pro-image only accepts high', () => {
    expect(geminiCfg('gemini-3-pro-image', 'minimal')?.google?.thinking_config).toMatchObject({
      thinking_level: 'high',
    });
    expect(geminiCfg('gemini-3-pro-image', 'medium')?.google?.thinking_config).toMatchObject({
      thinking_level: 'high',
    });
  });
});

describe('buildProviderOptions — gemini version parsing decides the knob', () => {
  // 判档位必须按版本号，而不是 `includes('gemini-3')`：3.x 的次版本
  //（`gemini-3.1-*`）与未来的 4.x 都只认 `thinking_level`，一旦漏判就会
  // 发出上游不接受的 `thinking_budget`。
  it('gemini-3.1 sends thinking_level (not thinking_budget)', () => {
    const cfg = geminiCfg('gemini-3.1-pro', 'high')?.google?.thinking_config;
    expect(cfg).toMatchObject({ include_thoughts: true, thinking_level: 'high' });
    expect(cfg).not.toHaveProperty('thinking_budget');
  });

  it('future gemini-4 keeps the level knob', () => {
    const cfg = geminiCfg('gemini-4-flash', 'medium')?.google?.thinking_config;
    expect(cfg).toMatchObject({ thinking_level: 'medium' });
    expect(cfg).not.toHaveProperty('thinking_budget');
  });

  it('versioned / prefixed ids resolve the same way', () => {
    // 中转与 Vertex 常见前缀形态，解析时必须能认出 3.x。
    expect(geminiCfg('models/gemini-3-pro', 'low')?.google?.thinking_config).toMatchObject({
      thinking_level: 'low',
    });
    expect(geminiCfg('google/gemini-3.1-flash', 'high')?.google?.thinking_config).toMatchObject({
      thinking_level: 'high',
    });
  });

  it('unparseable model ids stay on the 2.5 numeric path', () => {
    // 解析不出主版本时保守走 budget 分支：乱发 thinking_level 会被上游 400。
    const cfg = geminiCfg('gemini-experimental-latest', 'high')?.google?.thinking_config;
    expect(cfg).toMatchObject({ thinking_budget: 16_384 });
    expect(cfg).not.toHaveProperty('thinking_level');
  });
});

describe('buildProviderOptions — gemini-2.5 thinking_budget caps', () => {
  it('gemini-2.5-pro caps xhigh at 32_768 (the higher pro-only ceiling)', () => {
    expect(geminiCfg('gemini-2.5-pro', 'xhigh')?.google?.thinking_config).toMatchObject({
      include_thoughts: true,
      thinking_budget: 32_768,
    });
  });

  it('gemini-2.5-flash xhigh caps at 24_576 (default ceiling)', () => {
    expect(geminiCfg('gemini-2.5-flash', 'xhigh')?.google?.thinking_config).toMatchObject({
      thinking_budget: 24_576,
    });
  });

  it('gemini-2.5-pro lower-tier budgets pass through unchanged', () => {
    expect(geminiCfg('gemini-2.5-pro', 'medium')?.google?.thinking_config).toMatchObject({
      thinking_budget: 8192,
    });
  });
});

describe('buildProviderOptions — gemini disabled path', () => {
  it('gemini-3 emits thinking_level (lowest supported) — never thinking_budget=0', () => {
    const cfg = geminiCfg('gemini-3-pro', 'medium', /* enabled */ false)?.google?.thinking_config;
    expect(cfg).toEqual({ thinking_level: 'low' });
    expect(cfg).not.toHaveProperty('thinking_budget');
  });

  it('gemini-3-flash-image disabled drops to minimal (its lowest)', () => {
    expect(geminiCfg('gemini-3-flash-image', 'medium', false)?.google?.thinking_config).toEqual({
      thinking_level: 'minimal',
    });
  });

  it('gemini-3-pro-image disabled stays at high (no lower option)', () => {
    expect(geminiCfg('gemini-3-pro-image', 'medium', false)?.google?.thinking_config).toEqual({
      thinking_level: 'high',
    });
  });

  it('gemini-2.5-pro disabled uses non-zero floor 128 (model rejects budget=0)', () => {
    expect(geminiCfg('gemini-2.5-pro', 'medium', false)?.google?.thinking_config).toEqual({
      thinking_budget: 128,
    });
  });

  it('gemini-2.5-flash disabled uses budget 0 (full off)', () => {
    expect(geminiCfg('gemini-2.5-flash', 'medium', false)?.google?.thinking_config).toEqual({
      thinking_budget: 0,
    });
  });
});

describe('buildProviderOptions — openai reasoningEffort clamp', () => {
  it('gpt-5.1 with effort xhigh downgrades to high', () => {
    const opts = buildProviderOptions({
      thinking: { ...baseThinking, providerType: 'openai', effort: 'xhigh' },
      model: 'gpt-5.1',
    });
    expect(opts?.['openai']).toMatchObject({ reasoningEffort: 'high' });
  });

  it('gpt-5-pro forces every effort to high', () => {
    const opts = buildProviderOptions({
      thinking: { ...baseThinking, providerType: 'openai', effort: 'minimal' },
      model: 'gpt-5-pro',
    });
    expect(opts?.['openai']).toMatchObject({ reasoningEffort: 'high' });
  });

  it('gpt-5-chat clamps high → medium (only medium is supported)', () => {
    const opts = buildProviderOptions({
      thinking: { ...baseThinking, providerType: 'openai', effort: 'high' },
      model: 'gpt-5-chat',
    });
    expect(opts?.['openai']).toMatchObject({ reasoningEffort: 'medium' });
  });

  it('non-GPT-5 OpenAI models are not clamped', () => {
    const opts = buildProviderOptions({
      thinking: { ...baseThinking, providerType: 'openai', effort: 'high' },
      model: 'gpt-4o',
    });
    expect(opts?.['openai']).toMatchObject({ reasoningEffort: 'high' });
  });
});

describe('buildProviderOptions — openrouter GPT-5 effort clamp', () => {
  it('openai/gpt-5.1 via OpenRouter downgrades xhigh to high', () => {
    const opts = buildProviderOptions({
      thinking: { ...baseThinking, providerType: 'openrouter', effort: 'xhigh' },
      model: 'openai/gpt-5.1',
    });
    const reasoning = (opts?.['openrouter'] as { reasoning?: { effort?: string } } | undefined)
      ?.reasoning;
    expect(reasoning?.effort).toBe('high');
  });

  it('claude via OpenRouter is not clamped (non-GPT-5)', () => {
    const opts = buildProviderOptions({
      thinking: { ...baseThinking, providerType: 'openrouter', effort: 'xhigh' },
      model: 'anthropic/claude-sonnet-4-5',
    });
    const reasoning = (opts?.['openrouter'] as { reasoning?: { effort?: string } } | undefined)
      ?.reasoning;
    expect(reasoning?.effort).toBe('xhigh');
  });
});

describe('buildProviderOptions — provider 别名归一化', () => {
  // catalog 给 Gemini 声明了 `aliases: ['google','googlegemini']`。`resolveThinkingStyle`
  // 过去用 `getCatalogEntry` 精确匹配 type、不走别名 → 别名配置被判成 `none`，
  // `buildProviderOptions` 直接返回 undefined，思考等级一个字节都不下发。
  it('google 别名与 gemini 等价（不再被静默剔除）', () => {
    const opts = buildProviderOptions({
      thinking: { ...baseThinking, providerType: 'google' },
      model: 'gemini-3-pro',
    });
    expect(opts?.['google']).toMatchObject({
      google: { thinking_config: { include_thoughts: true, thinking_level: 'medium' } },
    });
  });

  it('claude 别名仍走 anthropic_budget', () => {
    const opts = buildProviderOptions({
      thinking: { ...baseThinking, providerType: 'claude' },
      model: 'claude-opus-4-6',
    });
    expect(opts?.['anthropic']).toMatchObject({ thinking: { type: 'adaptive' } });
  });
});

describe('buildProviderOptions — gemini effort 边界', () => {
  // `none` 是 UI 上的「关闭思考」。旧实现里 `googleThinkingLevelForEffort` 把
  // 所有非 minimal/low/medium 的档位都判成 `high`，于是「关闭」在 gemini-3 上
  // 反而发最高档；2.5-pro 则会发出它不接受的 thinking_budget=0。
  it('effort=none 在 gemini-3 上落到最低支持档', () => {
    expect(geminiCfg('gemini-3-pro', 'none')?.google?.thinking_config).toMatchObject({
      thinking_level: 'low',
    });
    expect(geminiCfg('gemini-3-flash', 'none')?.google?.thinking_config).toMatchObject({
      thinking_level: 'minimal',
    });
    expect(geminiCfg('gemini-3-pro-image', 'none')?.google?.thinking_config).toMatchObject({
      thinking_level: 'high',
    });
  });

  it('effort=none 在 2.5 上使用最小合法预算', () => {
    expect(geminiCfg('gemini-2.5-pro', 'none')?.google?.thinking_config).toMatchObject({
      thinking_budget: 128,
    });
    expect(geminiCfg('gemini-2.5-flash', 'none')?.google?.thinking_config).toMatchObject({
      thinking_budget: 0,
    });
  });

  // `adaptive` 只是开关形态，不该吞掉用户选的具体档位。
  it('adaptive + 显式 effort 保留档位（不再硬编码 medium）', () => {
    const cfg = (
      buildProviderOptions({
        thinking: { ...baseThinking, config: { type: 'adaptive' }, effort: 'xhigh' },
        model: 'gemini-3-pro',
      })?.['gemini'] as { google?: { thinking_config?: Record<string, unknown> } } | undefined
    )?.google?.thinking_config;
    expect(cfg).toMatchObject({ thinking_level: 'high' });
  });

  it('adaptive 且无显式 effort 时回退 medium', () => {
    const cfg = (
      buildProviderOptions({
        thinking: {
          config: { type: 'adaptive' },
          providerType: 'gemini',
          supportsThinking: true,
        },
        model: 'gemini-3-pro',
      })?.['gemini'] as { google?: { thinking_config?: Record<string, unknown> } } | undefined
    )?.google?.thinking_config;
    expect(cfg).toMatchObject({ thinking_level: 'medium' });
  });
});

describe('buildProviderOptions — 中转兼容双发', () => {
  // 第三方中转（one-api / new-api 系）只解析标准 OpenAI 字段，会把 `google`
  // 这类顶层扩展静默丢掉：上游回显的顶层键里有 `google`，但档位解析为空。
  // 因此与 `google.thinking_config` 同时下发同源同值的 `reasoning_effort`。
  const geminiBody = (model: string, effort: ReasoningEffort) =>
    buildProviderOptions({
      thinking: { ...baseThinking, effort },
      model,
    })?.['gemini'] as
      | { google?: { thinking_config?: Record<string, unknown> }; reasoning_effort?: string }
      | undefined;

  it('gemini-3：thinking_level 与 reasoning_effort 同源同值', () => {
    const body = geminiBody('gemini-3-pro', 'high');
    expect(body?.google?.thinking_config).toMatchObject({ thinking_level: 'high' });
    expect(body?.reasoning_effort).toBe('high');
  });

  it('gemini-2.5：thinking_budget 与 reasoning_effort 并存', () => {
    const body = geminiBody('gemini-2.5-pro', 'medium');
    expect(body?.google?.thinking_config).toMatchObject({ thinking_budget: 8192 });
    expect(body?.reasoning_effort).toBe('medium');
  });

  it('effort 收敛到 Gemini 的三档（minimal→low，xhigh/max→high）', () => {
    expect(geminiBody('gemini-3-pro', 'minimal')?.reasoning_effort).toBe('low');
    expect(geminiBody('gemini-3-pro', 'low')?.reasoning_effort).toBe('low');
    expect(geminiBody('gemini-3-pro', 'xhigh')?.reasoning_effort).toBe('high');
    expect(geminiBody('gemini-3-pro', 'max')?.reasoning_effort).toBe('high');
  });

  it('effort=none 不发 reasoning_effort（避免把思考拉回来）', () => {
    expect(geminiBody('gemini-3-pro', 'none')?.reasoning_effort).toBeUndefined();
    expect(geminiBody('gemini-2.5-flash', 'none')?.reasoning_effort).toBeUndefined();
  });

  it('disabled 分支同样不发 reasoning_effort', () => {
    const body = buildProviderOptions({
      thinking: { ...baseThinking, config: { type: 'disabled' } },
      model: 'gemini-3-pro',
    })?.['gemini'] as { reasoning_effort?: string } | undefined;
    expect(body?.reasoning_effort).toBeUndefined();
  });
});
