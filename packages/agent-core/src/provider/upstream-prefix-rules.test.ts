import { describe, expect, it } from 'vitest';
import type { UpstreamPrefixRule } from './types.js';
import {
  CURRENT_UPSTREAM_PREFIX_RULES,
  RECOMMENDED_UPSTREAM_PREFIX_RULES,
  findBestUpstreamPrefixRule,
  normalizeStoredUpstreamPrefixRules,
  resolveUpstreamPrefixProtocol,
} from './upstream-prefix-rules.js';

const rule = (
  prefix: string,
  protocol: UpstreamPrefixRule['protocol'],
  enabled = true,
): UpstreamPrefixRule => ({ prefix, protocol, enabled });

describe('findBestUpstreamPrefixRule', () => {
  it('同一层内最长前缀优先（大小写不敏感）', () => {
    const match = findBestUpstreamPrefixRule('GPT-5.6-LUNA', [
      rule('gpt-', 'chat_completions'),
      rule('gpt-5.6-luna', 'responses'),
    ]);
    expect(match?.rule.protocol).toBe('responses');
    expect(match?.normalizedPrefix).toBe('gpt-5.6-luna');
  });

  it('同长度前缀按列表顺序取第一条', () => {
    const match = findBestUpstreamPrefixRule('gpt-4o', [
      rule('gpt-', 'responses'),
      rule('gpt-', 'chat_completions'),
    ]);
    expect(match?.rule.protocol).toBe('responses');
  });

  it('跳过禁用规则与空前缀规则', () => {
    const disabled = findBestUpstreamPrefixRule('gpt-4o', [
      rule('gpt-', 'responses', false),
      rule('gpt-', 'chat_completions', true),
    ]);
    expect(disabled?.rule.protocol).toBe('chat_completions');

    const blank = findBestUpstreamPrefixRule('gpt-4o', [
      rule('   ', 'responses', true),
      rule('', 'responses', true),
    ]);
    expect(blank).toBeNull();
  });

  it('空模型 ID 或空规则返回 null', () => {
    expect(findBestUpstreamPrefixRule('   ', [rule('gpt-', 'responses')])).toBeNull();
    expect(findBestUpstreamPrefixRule('gpt-4o', [])).toBeNull();
    expect(findBestUpstreamPrefixRule('gpt-4o', undefined)).toBeNull();
  });

  it('前后空白不影响匹配', () => {
    const match = findBestUpstreamPrefixRule('  claude-opus-4-0 ', [
      rule('  claude  ', 'anthropic_messages'),
    ]);
    expect(match?.rule.protocol).toBe('anthropic_messages');
  });
});

describe('resolveUpstreamPrefixProtocol（方案 C：Provider 覆盖 + 全局）', () => {
  it('Provider 覆盖层整层优先于全局层（不跨层比较长度）', () => {
    const resolved = resolveUpstreamPrefixProtocol({
      modelId: 'gpt-5.6-luna',
      providerRules: [rule('gpt-', 'responses')],
      globalRules: [rule('gpt-5.6-luna', 'chat_completions')],
    });
    expect(resolved).toMatchObject({
      protocol: 'responses',
      via: 'provider',
      normalizedPrefix: 'gpt-',
    });
  });

  it('Provider 未命中时回退全局规则', () => {
    const resolved = resolveUpstreamPrefixProtocol({
      modelId: 'qwen3.8-max',
      providerRules: [rule('gpt-', 'responses')],
      globalRules: [rule('qwen3.', 'anthropic_messages')],
    });
    expect(resolved).toMatchObject({
      protocol: 'anthropic_messages',
      via: 'global',
      normalizedPrefix: 'qwen3.',
    });
  });

  it('Provider 规则全部禁用时回退全局规则', () => {
    const resolved = resolveUpstreamPrefixProtocol({
      modelId: 'qwen3.8-max',
      providerRules: [rule('qwen3.', 'responses', false)],
      globalRules: [rule('qwen3.', 'anthropic_messages')],
    });
    expect(resolved).toMatchObject({
      protocol: 'anthropic_messages',
      via: 'global',
    });
  });

  it('两层都未命中时返回 null（交给插件 / 启发式）', () => {
    expect(
      resolveUpstreamPrefixProtocol({
        modelId: 'deepseek-chat',
        providerRules: [rule('gpt-', 'responses')],
        globalRules: [rule('claude', 'anthropic_messages')],
      }),
    ).toBeNull();
  });
});

describe('normalizeStoredUpstreamPrefixRules', () => {
  it('非数组返回 undefined', () => {
    expect(normalizeStoredUpstreamPrefixRules(undefined)).toBeUndefined();
    expect(normalizeStoredUpstreamPrefixRules(null)).toBeUndefined();
    expect(normalizeStoredUpstreamPrefixRules('bad')).toBeUndefined();
  });

  it('空数组保持为空（用户显式关闭）', () => {
    expect(normalizeStoredUpstreamPrefixRules([])).toEqual([]);
  });

  it('跳过脏条目并把非法协议回落 chat_completions', () => {
    expect(
      normalizeStoredUpstreamPrefixRules([
        null,
        'bad',
        { prefix: 'claude', protocol: 'anthropic_messages', enabled: true },
        { prefix: 'gpt-', protocol: 'unknown', enabled: false },
        { prefix: 123, protocol: 'responses' },
      ]),
    ).toEqual([
      { prefix: 'claude', protocol: 'anthropic_messages', enabled: true },
      { prefix: 'gpt-', protocol: 'chat_completions', enabled: false },
      { prefix: '', protocol: 'responses', enabled: true },
    ]);
  });
});

describe('默认规则集', () => {
  it('推荐集覆盖厂商前缀映射', () => {
    const resolve = (modelId: string) =>
      resolveUpstreamPrefixProtocol({
        modelId,
        globalRules: RECOMMENDED_UPSTREAM_PREFIX_RULES,
      })?.protocol;
    expect(resolve('gpt-5.4')).toBe('responses');
    expect(resolve('o3-mini')).toBe('responses');
    expect(resolve('codex-mini')).toBe('responses');
    expect(resolve('claude-opus-4-0')).toBe('anthropic_messages');
    expect(resolve('minimax-m3')).toBe('anthropic_messages');
    expect(resolve('qwen3.8-max')).toBe('anthropic_messages');
    expect(resolve('deepseek-chat')).toBeUndefined();
  });

  it('保守集不主动切换 gpt-*', () => {
    expect(
      resolveUpstreamPrefixProtocol({
        modelId: 'gpt-4o',
        globalRules: CURRENT_UPSTREAM_PREFIX_RULES,
      }),
    ).toBeNull();
    expect(
      resolveUpstreamPrefixProtocol({
        modelId: 'gpt-5.6-luna',
        globalRules: CURRENT_UPSTREAM_PREFIX_RULES,
      })?.protocol,
    ).toBe('responses');
  });
});
