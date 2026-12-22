import type { UpstreamPrefixRule, UpstreamProtocol } from './types.js';

export const UPSTREAM_PROTOCOLS: readonly UpstreamProtocol[] = [
  'chat_completions',
  'responses',
  'anthropic_messages',
];

/**
 * 默认全局前缀规则（与设置页「推荐 · 厂商前缀映射」预设一致）。
 *
 * 新用户 / 尚未保存过全局规则的用户默认使用这套规则；保存空数组表示显式关闭全局规则。
 */
export const RECOMMENDED_UPSTREAM_PREFIX_RULES: readonly UpstreamPrefixRule[] = [
  { prefix: 'claude', protocol: 'anthropic_messages', enabled: true },
  { prefix: 'gpt-', protocol: 'responses', enabled: true },
  { prefix: 'o1', protocol: 'responses', enabled: true },
  { prefix: 'o3', protocol: 'responses', enabled: true },
  { prefix: 'o4', protocol: 'responses', enabled: true },
  { prefix: 'codex', protocol: 'responses', enabled: true },
  { prefix: 'gpt-5.6-luna', protocol: 'responses', enabled: true },
  { prefix: 'muse-spark-', protocol: 'responses', enabled: true },
  { prefix: 'grok-', protocol: 'responses', enabled: true },
  { prefix: 'minimax-', protocol: 'anthropic_messages', enabled: true },
  { prefix: 'qwen3.', protocol: 'anthropic_messages', enabled: true },
];

/**
 * 「跟随现有代码（保守）」预设：尽量贴近改造前各插件 / 启发式的前缀映射，
 * 不主动把 OpenAI 平台的 `gpt-*` 切到 Responses。
 */
export const CURRENT_UPSTREAM_PREFIX_RULES: readonly UpstreamPrefixRule[] = [
  { prefix: 'claude', protocol: 'anthropic_messages', enabled: true },
  { prefix: 'gpt-5.6-luna', protocol: 'responses', enabled: true },
  { prefix: 'muse-spark-', protocol: 'responses', enabled: true },
  { prefix: 'grok-', protocol: 'responses', enabled: true },
  { prefix: 'minimax-', protocol: 'anthropic_messages', enabled: true },
  { prefix: 'qwen3.', protocol: 'anthropic_messages', enabled: true },
];

export const EMPTY_UPSTREAM_PREFIX_RULES: readonly UpstreamPrefixRule[] = [];

export function cloneUpstreamPrefixRules(
  rules: readonly UpstreamPrefixRule[] | undefined,
): UpstreamPrefixRule[] {
  return (rules ?? []).map((rule) => ({
    prefix: rule.prefix,
    protocol: rule.protocol,
    enabled: rule.enabled,
  }));
}

function isUpstreamProtocol(value: unknown): value is UpstreamProtocol {
  return value === 'chat_completions' || value === 'responses' || value === 'anthropic_messages';
}

/**
 * 容错解析已落库的前缀规则数组：
 * - 非数组 → `undefined`（调用方决定回落默认值还是保留原值）；
 * - 数组内的脏条目跳过，非法协议回落 `chat_completions`，`enabled` 缺省视为启用；
 * - 空数组合法返回 `[]`（表示用户显式清空规则）。
 */
export function normalizeStoredUpstreamPrefixRules(raw: unknown): UpstreamPrefixRule[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const rules: UpstreamPrefixRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const prefix = typeof record['prefix'] === 'string' ? record['prefix'] : '';
    const protocol = isUpstreamProtocol(record['protocol'])
      ? record['protocol']
      : 'chat_completions';
    rules.push({
      prefix,
      protocol,
      enabled: record['enabled'] !== false,
    });
  }
  return rules;
}

export interface UpstreamPrefixRuleMatch {
  rule: UpstreamPrefixRule;
  normalizedPrefix: string;
}

/**
 * 在一层规则内寻找最佳匹配：最长前缀优先，同长度按数组顺序。
 */
export function findBestUpstreamPrefixRule(
  modelId: string,
  rules: readonly UpstreamPrefixRule[] | undefined,
): UpstreamPrefixRuleMatch | null {
  const normalizedModelId = String(modelId ?? '')
    .trim()
    .toLowerCase();
  if (!normalizedModelId || !rules || rules.length === 0) {
    return null;
  }

  let best: UpstreamPrefixRuleMatch | null = null;
  for (const rule of rules) {
    if (!rule || rule.enabled === false) continue;
    const normalizedPrefix = String(rule.prefix ?? '')
      .trim()
      .toLowerCase();
    if (!normalizedPrefix) continue;
    if (!normalizedModelId.startsWith(normalizedPrefix)) continue;
    if (!best || normalizedPrefix.length > best.normalizedPrefix.length) {
      best = { rule, normalizedPrefix };
    }
  }
  return best;
}

export interface ResolveUpstreamPrefixProtocolInput {
  modelId: string;
  providerRules?: readonly UpstreamPrefixRule[];
  globalRules?: readonly UpstreamPrefixRule[];
}

export interface ResolvedUpstreamPrefixProtocol {
  protocol: UpstreamProtocol;
  via: 'provider' | 'global';
  rule: UpstreamPrefixRule;
  normalizedPrefix: string;
}

/**
 * 方案 C：Provider 覆盖层整层优先于全局层（不跨层比较前缀长度）；
 * 未命中返回 `null`，由调用方继续走插件 hook / 通用启发式 / 默认协议。
 */
export function resolveUpstreamPrefixProtocol(
  input: ResolveUpstreamPrefixProtocolInput,
): ResolvedUpstreamPrefixProtocol | null {
  const providerMatch = findBestUpstreamPrefixRule(input.modelId, input.providerRules);
  if (providerMatch) {
    return {
      protocol: providerMatch.rule.protocol,
      via: 'provider',
      rule: providerMatch.rule,
      normalizedPrefix: providerMatch.normalizedPrefix,
    };
  }

  const globalMatch = findBestUpstreamPrefixRule(input.modelId, input.globalRules);
  if (globalMatch) {
    return {
      protocol: globalMatch.rule.protocol,
      via: 'global',
      rule: globalMatch.rule,
      normalizedPrefix: globalMatch.normalizedPrefix,
    };
  }

  return null;
}
