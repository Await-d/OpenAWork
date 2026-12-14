/**
 * provider-options — translate OpenAWork's thinking /
 * reasoning-effort configuration into native OpenCode LLM provider options.
 *
 * The legacy upstream-request.ts hand-builds vendor-specific JSON
 * fields (`reasoning_effort`, `thinking: { type: 'enabled' }`,
 * `enable_thinking`, etc.) and merges them into the request body.
 * Native protocol adapters understand a subset of these via
 * `providerOptions.<vendor>.<field>`; for the long tail of
 * vendor-specific fields we retain a provider-scoped body record.
 * This module is the single mapping table.
 *
 * Coverage today (stay aligned with upstream-request.ts):
 *   - anthropic   → providerOptions.anthropic.thinking + sendReasoning
 *   - openai      → providerOptions.openai.reasoningEffort
 *                   (works for both OpenAI-compatible chat completions and
 *                   native OpenAI Responses models.)
 *   - openrouter  → providerOptions.openrouter.body.reasoning
 *   - deepseek    → providerOptions.deepseek.body.reasoning_effort
 *                   (开启不硬发 thinking；仅关闭时发 thinking.type='disabled')
 *   - gemini      → providerOptions.gemini.body.google.thinking_config
 *   - qwen        → providerOptions.qwen.body.enable_thinking + thinking_budget
 *   - moonshot    → providerOptions.moonshot.body.thinking
 *   - mimo        → providerOptions.mimo.body.reasoning_effort
 *                   (开启不硬发 thinking；仅关闭时发 thinking.type='disabled')
 *
 * 注：自 catalog 化后，这些分支由 `resolveThinkingStyle(providerType)` 派生的
 * 「风格」驱动(见 `agent-core/provider/catalog.ts`)，新增平台复用已有风格时
 * 不必在本文件新增分支。
 *
 * NOT covered yet:
 *   - OpenAI Responses API `previous_response_id` continuation.
 */

import type { ProviderOptions as NativeProviderOptions } from '@openAwork/opencode-llm';
import {
  getAllBuiltinPresets,
  PROVIDER_CATALOG,
  resolveThinkingStyle,
  catalogModelSupportsThinking,
} from '@openAwork/agent-core';
import type { UpstreamProtocolKind } from './native-model.js';

export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type ProviderReasoningEffort = ReasoningEffort;

export interface ModelReasoningOption {
  readonly type: string;
  readonly values?: readonly string[];
}

/**
 * 思考等级配置 — 对齐参考实现（claude-code）的设计
 *
 * 支持三种模式：
 *   1. `{ type: 'adaptive' }` — Anthropic 自适应思考（Claude 4.6+）
 *   2. `{ type: 'enabled'; budgetTokens: number }` — 显式思考预算
 *   3. `{ type: 'disabled' }` — 禁用思考
 */
export type ThinkingConfig =
  { type: 'adaptive' } | { type: 'enabled'; budgetTokens: number } | { type: 'disabled' };

/**
 * 扩展的思考配置（内部使用）— 在基础 ThinkingConfig 之上增加 Provider 元信息
 */
export interface ExtendedThinkingConfig {
  config: ThinkingConfig;
  effort?: ReasoningEffort;
  providerType: string;
  supportsThinking: boolean;
}

export interface ProviderOptionsModelInfo {
  providerID: string;
  id: string;
  api: {
    id: string;
    npm: string;
  };
}

export const ANTHROPIC_THINKING_BUDGETS: Record<ReasoningEffort, number> = {
  none: 0,
  minimal: 1024,
  low: 4096,
  medium: 8192,
  high: 16384,
  xhigh: 31999,
  max: 31999,
};

const GEMINI_THINKING_BUDGETS: Record<ReasoningEffort, number> = {
  none: 0,
  minimal: 1024,
  low: 4096,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 24576,
};

// Qwen DashScope thinking_budget 映射。Qwen3 系列支持 enable_thinking +
// thinking_budget（整数 Token 数）。QwQ 系列不响应这两个参数但也不会报错。
// 参考 https://help.aliyun.com/zh/model-studio/deep-thinking
const QWEN_THINKING_BUDGETS: Record<ReasoningEffort, number> = {
  none: 0,
  minimal: 512,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 32768,
  max: 32768,
};

// DeepSeek reasoning_effort 映射。
//
// 力度是唯一需要下发的字段：`reasoning_effort: 'low' | 'high' | 'max'`。
//
// 开启思考时**不硬发** `thinking: { type: 'enabled' }`：官方默认就是 enabled，
// 显式开启没有语义增量；而只认标准 OpenAI 字段的第三方中转会因此把请求判成
// 非标形态（实测中转回显 `x-ailm-thinking-type` 并据此改走不同路由）。
// 关闭语义仍由 `thinking: { type: 'disabled' }` 显式表达——那个必须发。
//
// **省略 `reasoning_effort` 不等于低档**：官方明确「thinking 默认开启，默认 effort
// 为 high」，所以把 minimal/low 映射成「省略」会让低档位实际拿到 high（方向相反）。
// 7 档按官方映射表收敛为三档：
//   minimal/low → low，medium/high → high，xhigh/max → max
// none 由 `thinking.type='disabled'` 表达，这里返回 undefined 不叠加力度。
// 参考 https://api-docs.deepseek.com/guides/thinking_mode
function deepseekReasoningEffort(effort: ReasoningEffort): string | undefined {
  switch (effort) {
    case 'none':
      // 关闭由 thinking: { type: 'disabled' } 表达，不叠加 reasoning_effort。
      return undefined;
    case 'minimal':
    case 'low':
      return 'low';
    case 'medium':
    case 'high':
      return 'high';
    case 'xhigh':
    case 'max':
      return 'max';
  }
}

// ---------------------------------------------------------------------------
// Gemini thinking-control alignment (mirrors opencode #26279).
//
// Gemini exposes two different thinking knobs depending on the model family:
//
//   gemini-2.5  → numeric `thinking_budget` token cap. Max 32_768 for the
//                 `pro` (non-flash) variant, 24_576 elsewhere. The flash and
//                 lite variants accept `thinking_budget: 0` to fully disable
//                 thinking; gemini-2.5-pro requires a non-zero budget so we
//                 send a tiny 128 to keep thinking nominally enabled.
//
//   gemini-3+   → string `thinking_level`. Each sub-model exposes a different
//                 subset:
//                   gemini-3-flash-image → ['minimal', 'high']
//                   gemini-3-pro-image   → ['high']
//                   gemini-3-flash       → ['minimal', 'low', 'medium', 'high']
//                   gemini-3 (other)     → ['low', 'medium', 'high']
//
// Sending a level outside the supported subset (e.g. `low` to pro-image, or
// `medium` to flash-image) produces a 400 from the upstream. The helpers
// below clamp the requested effort into the model's supported subset.
//
// Which knob applies is decided by the **parsed major version**, never by a
// `includes('gemini-3')` substring: `gemini-3.1-*`, `gemini-3-*` and future
// `gemini-4-*` all belong to the `thinking_level` family, while a name the
// heuristic fails to parse (custom deployment alias, preview codename) must
// stay on the 2.5 numeric path rather than emit a field upstream rejects.
// ---------------------------------------------------------------------------

type GeminiThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

const GEMINI_LEVEL_RANK: Record<GeminiThinkingLevel, number> = {
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
};

interface GeminiModelVersion {
  readonly major: number;
  readonly minor: number;
}

/**
 * 解析 Gemini 模型号里的版本（`gemini-3-pro` / `gemini-3.1-flash` /
 * `models/gemini-2.5-pro` / `google/gemini-2-5-flash`）。解析不出来时返回
 * `undefined`——调用方必须把「未知」当成「不是 3.x」，走保守的 2.5 分支。
 */
function googleModelVersion(apiId: string): GeminiModelVersion | undefined {
  // 字符类里的 `-` 放在末尾就是字面量，无需转义（`[.\-]` 会触发
  // `no-useless-escape`）。
  const match = /gemini-(\d+)(?:[.-](\d+))?/.exec(apiId.toLowerCase());
  if (!match) return undefined;
  const major = Number(match[1]);
  if (!Number.isFinite(major)) return undefined;
  const minorRaw = match[2];
  const minor = minorRaw === undefined ? 0 : Number(minorRaw);
  return { major, minor: Number.isFinite(minor) ? minor : 0 };
}

/** 3.x 及以上用字符串 `thinking_level`；2.5 及以下、以及无法解析的模型用数值预算。 */
function googleUsesThinkingLevel(apiId: string): boolean {
  return (googleModelVersion(apiId)?.major ?? 0) >= 3;
}

function googleThinkingLevels(apiId: string): readonly GeminiThinkingLevel[] {
  if (!googleUsesThinkingLevel(apiId)) {
    // gemini-2.5 and below — fallback when callers ask "what level subset?"
    return ['low', 'high'];
  }
  if (apiId.includes('flash-image')) return ['minimal', 'high'];
  if (apiId.includes('pro-image')) return ['high'];
  if (apiId.includes('flash')) return ['minimal', 'low', 'medium', 'high'];
  return ['low', 'medium', 'high'];
}

function googleThinkingBudgetMax(apiId: string): number {
  // gemini-2.5-pro (non-flash) accepts up to 32_768; everything else 24_576.
  const version = googleModelVersion(apiId);
  const id = apiId.toLowerCase();
  const is25Pro =
    version?.major === 2 && version.minor === 5 && id.includes('pro') && !id.includes('flash');
  return is25Pro ? 32_768 : 24_576;
}

function googleThinkingLevelForEffort(apiId: string, effort: ReasoningEffort): GeminiThinkingLevel {
  // `none`（用户把思考等级拉到关闭）在 Gemini 上没有「零思考」档位：gemini-3+
  // 只认 thinking_level 字符串，落到模型支持的最低档。此前 `none` 会掉进下面的
  // else 分支被判成 `high`——「关闭思考」反而发最高档。
  if (effort === 'none') return googleThinkingLowestLevel(apiId);
  const supported = googleThinkingLevels(apiId);
  // Map our 5-tier effort onto the 4-tier Gemini level scale.
  const requestedLevel: GeminiThinkingLevel =
    effort === 'minimal'
      ? 'minimal'
      : effort === 'low'
        ? 'low'
        : effort === 'medium'
          ? 'medium'
          : 'high'; // both 'high' and 'xhigh' map to 'high'
  if (supported.includes(requestedLevel)) return requestedLevel;
  const targetRank = GEMINI_LEVEL_RANK[requestedLevel];
  const sortedDesc = [...supported].sort((a, b) => GEMINI_LEVEL_RANK[b] - GEMINI_LEVEL_RANK[a]);
  for (const lv of sortedDesc) {
    if (GEMINI_LEVEL_RANK[lv] <= targetRank) return lv;
  }
  return sortedDesc[sortedDesc.length - 1] as GeminiThinkingLevel;
}

function googleThinkingBudgetForEffort(apiId: string, effort: ReasoningEffort): number {
  // `none` 用模型能接受的最小预算：gemini-2.5-pro 不接受 0（回落 128），
  // 其余 2.5 变体接受 0 作为「完全关闭」。直接查预算表会把 2.5-pro 发成 0，
  // 被上游拒。
  if (effort === 'none') return googleSmallThinkingBudget(apiId);
  const max = googleThinkingBudgetMax(apiId);
  if (effort === 'xhigh') return max;
  return Math.min(GEMINI_THINKING_BUDGETS[effort], max);
}

function googleThinkingLowestLevel(apiId: string): GeminiThinkingLevel {
  const supported = googleThinkingLevels(apiId);
  if (supported.includes('minimal')) return 'minimal';
  if (supported.includes('low')) return 'low';
  return 'high';
}

function googleSmallThinkingBudget(apiId: string): number {
  // gemini-2.5-pro doesn't support thinking_budget=0 — drop to the smallest
  // legal non-zero budget. Other 2.5 variants accept 0 as "off".
  return googleThinkingBudgetMax(apiId) === 32_768 ? 128 : 0;
}

/**
 * Gemini OpenAI 兼容层接受的 `reasoning_effort` 档位（官方把 effort 映射到
 * thinking_level / thinking_budget，但只暴露 low / medium / high 三档）。
 *
 * `minimal` 收敛到 low，`xhigh` / `max` 收敛到 high；`none` 返回 `undefined`——
 * 关闭语义由 `google.thinking_config` 的最低档表达，再发一个 effort 反而会把
 * 思考拉回来。
 *
 * 为什么要与 `google.thinking_config` **双发**：Gemini 官方端点两个字段都认，
 * 但第三方中转（one-api / new-api 系）普遍只解析标准 OpenAI 字段，会把 `google`
 * 这类顶层扩展静默丢掉。只发 `google` 时，中转后台会显示「未检测到思考档位」，
 * 转发给 Gemini 的请求也可能不带任何思考配置。两者同源同值，直连与中转都能拿到。
 */
function geminiReasoningEffort(effort: ReasoningEffort): 'low' | 'medium' | 'high' | undefined {
  switch (effort) {
    case 'none':
      return undefined;
    case 'minimal':
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
    case 'xhigh':
    case 'max':
      return 'high';
  }
}

// ---------------------------------------------------------------------------
// GPT-5 family reasoning_effort tier alignment (mirrors opencode #26268).
//
// OpenAI does not expose every effort tier on every GPT-5 sub-model; sending
// an effort outside the supported subset produces a 400 from the upstream.
// The mapping below tracks the subsets observed in OpenAI's model docs:
//
//   gpt-5-pro                         → ['high']  (no tunable knob)
//   gpt-5-{2+}-pro                    → ['medium', 'high', 'xhigh']
//   gpt-5-{x}-chat                    → ['medium']
//   gpt-5                              → ['minimal', 'low', 'medium', 'high']
//   gpt-5.1 / gpt-5-1                 → ['none', 'low', 'medium', 'high']
//   gpt-5.{2+} (incl. nano/mini)      → ['none', 'low', 'medium', 'high', 'xhigh']
//   gpt-5-{x}-codex (v ≥ 3)           → ['low', 'medium', 'high', 'xhigh']
//   gpt-5-{x}-codex-max / v ≥ 2       → ['low', 'medium', 'high', 'xhigh']
//   gpt-5-{x}-codex (default)         → ['low', 'medium', 'high']
//   any other GPT-5 (e.g. plain 'gpt-5') → ['minimal', 'low', 'medium', 'high']
//
// The clamp picks the largest supported effort ≤ the requested effort, falling
// back to the smallest supported effort when the request is below the model's
// floor.
// ---------------------------------------------------------------------------

const EFFORT_RANK: Record<ReasoningEffort, number> = {
  none: -1,
  minimal: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
};

function normalizeProviderReasoningEffort(effort: ProviderReasoningEffort): ReasoningEffort {
  return effort;
}

// GPT-5.5 / 5.6 use `none` and `max` directly as reasoning_effort values.
// No mapping needed — the effort values are passed through as-is.

const GPT5_FAMILY_RE = /(?:^|\/)gpt-5(?:[.-]|$)/;
const GPT5_VERSION_RE = /(?:^|\/)gpt-5[.-](\d+)(?:[.-]|$)/;
const GPT5_PRO_RE = /(?:^|\/)gpt-5[.-]?pro(?:[.-]|$)/;
const GPT5_VERSIONED_PRO_RE = /(?:^|\/)gpt-5[.-]\d+[.-]pro(?:[.-]|$)/;

const GPT5_PRO_EFFORTS: readonly ReasoningEffort[] = ['high'];
const GPT5_VERSIONED_PRO_EFFORTS: readonly ReasoningEffort[] = ['medium', 'high', 'xhigh'];
const GPT5_CHAT_EFFORTS: readonly ReasoningEffort[] = ['medium'];
const GPT5_1_EFFORTS: readonly ReasoningEffort[] = ['none', 'low', 'medium', 'high'];
const GPT5_2_PLUS_EFFORTS: readonly ReasoningEffort[] = ['none', 'low', 'medium', 'high', 'xhigh'];
const GPT5_5_EFFORTS: readonly ReasoningEffort[] = ['none', 'low', 'medium', 'high', 'xhigh'];
const GPT5_6_EFFORTS: readonly ReasoningEffort[] = [
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];
const GPT5_CODEX_3_PLUS_EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh'];
const GPT5_CODEX_XHIGH_EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh'];
const GPT5_CODEX_DEFAULT_EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high'];
const GPT5_DEFAULT_EFFORTS: readonly ReasoningEffort[] = ['minimal', 'low', 'medium', 'high'];

function gpt5Version(apiId: string): number | undefined {
  const match = GPT5_VERSION_RE.exec(apiId);
  if (!match) return undefined;
  const v = Number(match[1]);
  return Number.isFinite(v) ? v : undefined;
}

function gpt5SupportedEfforts(apiId: string): readonly ReasoningEffort[] | undefined {
  if (!GPT5_FAMILY_RE.test(apiId)) return undefined;
  if (apiId.includes('-chat')) {
    // chat models only expose `medium`
    return GPT5_CHAT_EFFORTS;
  }
  if (GPT5_VERSIONED_PRO_RE.test(apiId)) return GPT5_VERSIONED_PRO_EFFORTS;
  if (GPT5_PRO_RE.test(apiId)) return GPT5_PRO_EFFORTS;
  if (apiId.includes('codex')) {
    const version = gpt5Version(apiId);
    if (version !== undefined && version >= 3) return GPT5_CODEX_3_PLUS_EFFORTS;
    if (apiId.includes('codex-max') || (version !== undefined && version >= 2)) {
      return GPT5_CODEX_XHIGH_EFFORTS;
    }
    return GPT5_CODEX_DEFAULT_EFFORTS;
  }
  const version = gpt5Version(apiId);
  if (version === 5) return GPT5_5_EFFORTS;
  if (version === 6) return GPT5_6_EFFORTS;
  // 未来次版本（5.7、5.8...）继承已知最高档位（5.6），而不是掉回更窄的默认集合。
  if (version !== undefined && version > 6) return GPT5_6_EFFORTS;
  if (version === 1) return GPT5_1_EFFORTS;
  if (version !== undefined && version >= 2) return GPT5_2_PLUS_EFFORTS;
  return GPT5_DEFAULT_EFFORTS;
}

/**
 * Clamp a requested {@link ReasoningEffort} to the subset supported by
 * `modelId`. Returns the requested effort unchanged when:
 *   - the model is not part of the GPT-5 family, or
 *   - the requested effort is already in the supported subset.
 *
 * Otherwise picks the largest supported effort that does not exceed the
 * requested effort (conservative downgrade), or the smallest supported
 * effort when the request is below the model's floor.
 *
 * Mirrors opencode #26268.
 */
export function clampReasoningEffortForModel(
  modelId: string,
  requested: ProviderReasoningEffort,
  reasoningOptions?: readonly ModelReasoningOption[],
): ReasoningEffort {
  const id = modelId.toLowerCase();
  const normalized = normalizeProviderReasoningEffort(requested);
  const supported = resolveSupportedReasoningEfforts(id, reasoningOptions);
  if (!supported || supported.length === 0) return normalized;
  if (supported.includes(normalized)) return normalized;
  const targetRank = EFFORT_RANK[normalized];
  const sortedDesc = [...supported].sort((a, b) => EFFORT_RANK[b] - EFFORT_RANK[a]);
  for (const eff of sortedDesc) {
    if (EFFORT_RANK[eff] <= targetRank) return eff;
  }
  // Requested is below every supported tier — return the smallest supported.
  return sortedDesc[sortedDesc.length - 1] as ReasoningEffort;
}

function resolveSupportedReasoningEfforts(
  modelId: string,
  reasoningOptions?: readonly ModelReasoningOption[],
): readonly ReasoningEffort[] | undefined {
  const declaredEfforts = reasoningOptions?.find((option) => option.type === 'effort')?.values;
  return (
    declaredEfforts?.filter(isReasoningEffort) ??
    (reasoningOptions === undefined ? resolveCatalogReasoningEfforts(modelId) : undefined) ??
    gpt5SupportedEfforts(modelId)
  );
}

function isReasoningEffort(value: string): value is ReasoningEffort {
  switch (value) {
    case 'none':
    case 'minimal':
    case 'low':
    case 'medium':
    case 'high':
    case 'xhigh':
    case 'max':
      return true;
    default:
      return false;
  }
}

/**
 * 旧版 `reasoningEffort` → `budgetTokens` 的兜底映射（Anthropic 表）。
 *
 * 仅 `anthropic_budget` 风格真正消费这个数值；其余风格会在
 * {@link buildProviderOptions} 内部按自身厂商的表重新推导预算，这里的值不参与
 * 下发。集中在本模块是为了避免调用方再复制一份预算表。
 */
export function anthropicThinkingBudgetForEffort(effort: string | undefined): number {
  const normalized = effort !== undefined && isReasoningEffort(effort) ? effort : 'medium';
  return ANTHROPIC_THINKING_BUDGETS[normalized];
}

function resolveCatalogReasoningEfforts(modelId: string): ReasoningEffort[] | undefined {
  for (const provider of Object.values(getAllBuiltinPresets())) {
    const model = provider.defaultModels.find(
      (candidate) => candidate.id.toLowerCase() === modelId,
    );
    const values = model?.reasoningOptions?.find((option) => option.type === 'effort')?.values;
    const efforts = values?.filter(isReasoningEffort);
    if (efforts && efforts.length > 0) return efforts;
  }
  return undefined;
}

// Anthropic opus/sonnet major >= 4 视为思考模型；3.7 是数值区间之外的显式例外。
function isAnthropicReasoningModel(id: string): boolean {
  if (id.includes('claude-3-7-sonnet')) return true;
  const match = /claude-(?:opus|sonnet)-(\d+)/.exec(id);
  if (!match) return false;
  const major = Number(match[1]);
  return Number.isFinite(major) && major >= 4;
}

// Gemini major.minor >= 2.5 视为思考模型（2.5 / 3.x / 未来 4.x...）。
function isGeminiReasoningModel(id: string): boolean {
  const version = googleModelVersion(id);
  if (!version) return false;
  return version.major > 2 || (version.major === 2 && version.minor >= 5);
}

function supportsOpenRouterReasoning(model: string): boolean {
  // 与 catalog / 前端 isOpenRouterReasoningModel 对齐：不要用裸 `gpt` 匹配。
  // o 系列用 `o\d+` 泛化匹配未来代号（o1/o3/o4/o5...）。
  const id = model.toLowerCase();
  return (
    /(?:^|\/)(?:gpt-5(?:[.-]|$)|o\d+(?:[.-]|$))/.test(id) ||
    isAnthropicReasoningModel(id) ||
    isGeminiReasoningModel(id) ||
    id.includes('deepseek-r') ||
    id.includes('reasoner') ||
    id.includes('thinking')
  );
}

const SLUG_OVERRIDES: Record<string, string> = {
  amazon: 'bedrock',
};

function nativeProviderKey(npm: string): string | undefined {
  switch (npm) {
    case 'copilot':
      return 'copilot';
    case 'azure':
      return 'azure';
    case 'openai':
      return 'openai';
    case 'bedrock':
      return 'bedrock';
    case 'anthropic':
    case 'vertex-anthropic':
      return 'anthropic';
    case 'vertex':
      return 'vertex';
    case 'google':
      return 'google';
    case 'gateway':
      return 'gateway';
    default:
      return undefined;
  }
}

function nativeProviderKeyForType(providerType: string): string {
  if (providerType === 'anthropic' || providerType === 'claude') {
    return 'anthropic';
  }
  if (providerType === 'azure') {
    return 'azure';
  }
  if (providerType === 'copilot' || providerType === 'github-copilot') {
    return 'copilot';
  }
  if (providerType.includes('bedrock')) {
    return 'bedrock';
  }
  if (providerType === 'gateway') {
    return 'gateway';
  }
  if (providerType === 'openai') return 'openai';
  return 'openai-compatible';
}

export function buildProviderOptionsModelInfo(input: {
  providerType: string;
  model: string;
  sdkNpmOverride?: string;
}): ProviderOptionsModelInfo {
  const providerID = input.providerType.toLowerCase();
  return {
    providerID,
    id: input.model,
    api: {
      id: input.model,
      npm: input.sdkNpmOverride ?? nativeProviderKeyForType(providerID),
    },
  };
}

function shouldUseOpenAICompatibleBodyFlatten(
  providerType: string,
  style: ReturnType<typeof resolveThinkingStyle>,
): boolean {
  if (providerType !== 'openai') {
    return false;
  }
  return (
    style === 'openrouter_reasoning' ||
    style === 'deepseek_thinking' ||
    style === 'gemini_thinking' ||
    style === 'qwen_enable_thinking' ||
    style === 'body_thinking_type'
  );
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type ProviderOptionsRecord = Record<string, unknown>;

function isRecord(value: unknown): value is ProviderOptionsRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mergeDeep(
  target: ProviderOptionsRecord,
  source: ProviderOptionsRecord,
): ProviderOptionsRecord {
  const result: ProviderOptionsRecord = { ...target };
  for (const [key, value] of Object.entries(source)) {
    const current = result[key];
    result[key] = isRecord(current) && isRecord(value) ? mergeDeep(current, value) : value;
  }
  return result;
}

export function mergeProviderOptions(
  ...items: Array<NativeProviderOptions | undefined>
): NativeProviderOptions | undefined {
  const merged = items.reduce<ProviderOptionsRecord>((acc, item) => {
    if (!item) return acc;
    return mergeDeep(acc, item);
  }, {});
  const native = Object.fromEntries(
    Object.entries(merged).filter((entry): entry is [string, ProviderOptionsRecord] =>
      isRecord(entry[1]),
    ),
  );
  return Object.keys(native).length > 0 ? native : undefined;
}

export function providerOptions(
  model: ProviderOptionsModelInfo,
  options: Record<string, unknown>,
): NativeProviderOptions {
  if (model.api.npm === 'gateway') {
    const i = model.api.id.indexOf('/');
    const rawSlug = i > 0 ? model.api.id.slice(0, i) : undefined;
    const slug = rawSlug ? (SLUG_OVERRIDES[rawSlug] ?? rawSlug) : undefined;
    const gateway = options['gateway'];
    const rest: Record<string, unknown> = Object.fromEntries(
      Object.entries(options).filter(([key]) => key !== 'gateway'),
    );
    const has = Object.keys(rest).length > 0;

    const result: Record<string, Record<string, unknown>> = {};
    if (isRecord(gateway)) result['gateway'] = gateway;

    if (has) {
      if (slug) {
        result[slug] = rest;
      } else if (isJsonRecord(gateway)) {
        result['gateway'] = { ...gateway, ...rest };
      } else {
        result['gateway'] = rest;
      }
    }

    return result;
  }

  const usesDotSplitOptions =
    model.api.npm === 'openai-compatible' ||
    model.api.npm === 'openai' ||
    model.api.npm === 'anthropic';
  const key =
    nativeProviderKey(model.api.npm) ??
    (usesDotSplitOptions ? (model.providerID.split('.')[0] ?? model.providerID) : model.providerID);

  if (model.api.npm === 'azure') {
    return { openai: options, azure: options };
  }

  // Native OpenAI-compatible routes expect provider-scoped fields directly,
  // so flatten the legacy body envelope before returning them.
  if (model.api.npm === 'openai-compatible' && 'body' in options) {
    const { body, ...rest } = options;
    const merged = { ...(isRecord(body) ? body : {}), ...rest };
    return { [key]: merged };
  }

  return { [key]: options };
}

/**
 * adaptive 形态下「思考多深」的唯一表达通道是 `output_config.effort`
 * （`budget_tokens` 不再下发）。
 *
 * 力度来源按优先级：调用方显式 effort → 把 `budgetTokens` 折算回最接近的档位
 * → `medium`。折算而不是直接丢弃，是为了让「用户设了 16384 预算」这类意图在
 * 切到 adaptive 后仍然保留。
 */
function resolveAnthropicAdaptiveEffort(
  explicitEffort: ReasoningEffort | undefined,
  budgetTokens: number | undefined,
): ReasoningEffort {
  if (explicitEffort !== undefined) return explicitEffort;
  if (budgetTokens === undefined) return 'medium';
  let best: ReasoningEffort = 'medium';
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const [tier, budget] of Object.entries(ANTHROPIC_THINKING_BUDGETS) as Array<
    [ReasoningEffort, number]
  >) {
    // `none` 在 adaptive 形态下没有对应档位（关闭由 `type: 'disabled'` 表达）。
    if (tier === 'none') continue;
    const delta = Math.abs(budget - budgetTokens);
    if (delta < bestDelta) {
      best = tier;
      bestDelta = delta;
    }
  }
  return best;
}

/**
 * Build the native `providerOptions` payload for a given thinking
 * config + model. Returns `undefined` when no provider-specific tuning
 * is required (most callers will then omit the field entirely).
 */
/**
 * OpenCode Go 是否为该模型声明了 reasoning 控制面（官方 models.dev 的
 * `reasoning_options`）。官方对没声明的模型（minimax-m2.7/m2.5、mimo-v2.5 等）
 * 完全不发 reasoning 参数，而 /messages 与 anthropic 共用 providerType，
 * 光靠 providerType 无法区分，故这里显式查 opencode-go 目录条目。
 */
function opencodeGoDeclaresReasoningOptions(modelId: string): boolean {
  const entry = PROVIDER_CATALOG.find((catalogEntry) => catalogEntry.type === 'opencode-go');
  const model = entry?.defaultModels.find(
    (candidate) => candidate.id.toLowerCase() === modelId.toLowerCase(),
  );
  return (model?.reasoningOptions?.length ?? 0) > 0;
}

export function buildProviderOptions(input: {
  thinking?: ThinkingConfig | ExtendedThinkingConfig;
  model: string;
  providerType?: string;
  upstreamProtocol?: UpstreamProtocolKind;
  reasoningOptions?: readonly ModelReasoningOption[];
}): NativeProviderOptions | undefined {
  const { thinking } = input;
  if (!thinking) {
    return undefined;
  }

  // 判断是新版 ThinkingConfig 还是旧版 ExtendedThinkingConfig
  const isExtendedConfig = 'config' in thinking;
  const thinkingConfig: ThinkingConfig = isExtendedConfig ? thinking.config : thinking;
  const configuredProviderType = isExtendedConfig
    ? thinking.providerType
    : (input.providerType ?? 'anthropic');
  const providerType =
    input.upstreamProtocol === 'anthropic_messages'
      ? 'anthropic'
      : input.upstreamProtocol === 'responses'
        ? 'openai'
        : configuredProviderType;
  const supportsThinking = isExtendedConfig ? thinking.supportsThinking : true;

  // 对于新版 ThinkingConfig，通过 catalog 推断支持情况
  const styleProviderType =
    configuredProviderType === 'opencode-go' && input.upstreamProtocol === 'responses'
      ? configuredProviderType
      : providerType;
  const inferredStyle = resolveThinkingStyle(styleProviderType, input.model);
  const catalogSupports = catalogModelSupportsThinking(styleProviderType, input.model);

  const effectiveSupportsThinking =
    supportsThinking === true || (inferredStyle !== 'none' && catalogSupports);

  if (!effectiveSupportsThinking) {
    return undefined;
  }

  if (
    configuredProviderType === 'opencode-go' &&
    input.upstreamProtocol === 'anthropic_messages' &&
    !opencodeGoDeclaresReasoningOptions(input.model)
  ) {
    return undefined;
  }

  const model = input.model.toLowerCase();
  const style = inferredStyle;
  const normalizedProviderType = providerType.toLowerCase();
  const modelInfo = buildProviderOptionsModelInfo({
    providerType,
    model: input.model,
    ...(shouldUseOpenAICompatibleBodyFlatten(normalizedProviderType, style)
      ? { sdkNpmOverride: 'openai-compatible' }
      : {}),
  });

  switch (style) {
    case 'anthropic_budget': {
      // 官方形态只有两种，与模型号无关：
      //   1. 开 → `thinking: { type: 'adaptive' }` + `output_config.effort`
      //   2. 关 → `thinking: { type: 'disabled' }`
      //
      // 旧版的 `thinking: { type: 'enabled', budget_tokens }` 不再下发：上层仍用
      // `budgetTokens` 表达力度，这里按预算表折算成最接近的 effort 档位
      // （`anthropic.effort` 由协议层投影成 `output_config.effort`，见
      // anthropic-messages.ts 的 requestedEffort）。
      //
      // **不要在这里按模型号 / 版本区间分支**：能力白名单永远追不上下一个模型，
      // 而判错一次就会发出必然被上游拒的形态。`claude-opus-5-5` 就是这样挂的——
      // 被「名字里带 opus 但不是 4-6」判成不支持 adaptive，降级成 enabled +
      // budget_tokens，上游 400：`requires adaptive thinking; omit thinking or use
      // thinking.type=adaptive and output_config.effort`。官方格式本身对任何模型
      // 都合法，判定只该由上游报错来纠正，不该由网关猜。
      const anthropic: Record<string, unknown> = {
        // We always send reasoning back to upstream so multi-turn
        // tool flows preserve thinking continuity (matches the
        // legacy renderer's behaviour for Anthropic/Claude routes).
        sendReasoning: true,
      };

      if (thinkingConfig.type === 'disabled') {
        anthropic['thinking'] = { type: 'disabled' };
        return providerOptions(modelInfo, anthropic);
      }

      anthropic['thinking'] = { type: 'adaptive' };
      anthropic['effort'] = resolveAnthropicAdaptiveEffort(
        isExtendedConfig ? thinking.effort : undefined,
        thinkingConfig.type === 'enabled' ? thinkingConfig.budgetTokens : undefined,
      );
      return providerOptions(modelInfo, anthropic);
    }

    case 'openai_effort': {
      const disabled = thinkingConfig.type === 'disabled';
      if (
        disabled &&
        !resolveSupportedReasoningEfforts(model, input.reasoningOptions)?.includes('none')
      ) {
        return undefined;
      }
      const effort: ReasoningEffort = disabled
        ? 'none'
        : thinkingConfig.type === 'adaptive'
          ? 'medium'
          : isExtendedConfig && thinking.effort
            ? thinking.effort
            : 'medium';
      // GPT-5 sub-models accept different reasoning_effort subsets;
      // clamp before send to avoid 400s on e.g. gpt-5.1 (no `minimal`),
      // gpt-5-pro (only `high`), gpt-5-chat (only `medium`).
      // GPT-5.5/5.6 use `none`/`max` as native effort values.

      const clampedEffort = clampReasoningEffortForModel(
        input.model,
        effort,
        input.reasoningOptions,
      );

      // Chat Completions API 和 Responses API 需要不同的参数传递方式：
      //
      // 1. Chat Completions (native OpenAI-compatible route):
      //    providerOptions[name] 下的字段直接作为请求体顶层字段。
      //    例如：{ openai: { reasoning_effort: 'high' } } → body 中 reasoning_effort='high'
      //
      // 2. Responses API uses the native OpenAI provider key.
      if (modelInfo.api.npm === 'openai') {
        return providerOptions(modelInfo, {
          reasoningEffort: clampedEffort,
          reasoningSummary: 'auto',
          include: ['reasoning.encrypted_content'],
        });
      }

      // Chat Completions API: pass the native reasoning field directly.
      return providerOptions(modelInfo, {
        reasoning_effort: clampedEffort,
      });
    }

    case 'openrouter_reasoning': {
      if (!supportsOpenRouterReasoning(model)) {
        return undefined;
      }
      if (thinkingConfig.type === 'disabled') {
        return providerOptions(modelInfo, {
          body: { reasoning: { enabled: false } },
        });
      }
      // OpenRouter routes GPT-5 traffic to OpenAI; the same per-model
      // effort subset rules apply when the upstream is GPT-5.
      const effort: ReasoningEffort =
        thinkingConfig.type === 'adaptive'
          ? 'medium'
          : isExtendedConfig && thinking.effort
            ? thinking.effort
            : 'medium';
      const openRouterEffort = clampReasoningEffortForModel(
        input.model,
        effort,
        input.reasoningOptions,
      );
      return providerOptions(modelInfo, {
        body: {
          reasoning: { effort: openRouterEffort },
        },
      });
    }

    case 'deepseek_thinking': {
      // DeepSeek-Reasoner exposes thinking via the model id; only
      // non-reasoner deepseek models need the explicit toggle.
      if (model.includes('reasoner')) {
        return undefined;
      }
      // DeepSeek API 默认 thinking=enabled。用户关闭时需要显式下发
      // thinking: { type: 'disabled' } 才能真正关闭思考。
      if (thinkingConfig.type === 'disabled') {
        return providerOptions(modelInfo, {
          body: { thinking: { type: 'disabled' } },
        });
      }
      // 力度：`reasoning_effort` 是唯一需要下发的字段。
      //
      // **不再硬发 `thinking: { type: 'enabled' }`**：DeepSeek 官方默认 thinking
      // 就是 enabled，显式开启没有语义增量；反而会让「只认标准 OpenAI 字段」的
      // 第三方中转把请求判成非标形态（实测中转会回显 `x-ailm-thinking-type`，
      // 并据此走不同的路由/计费路径）。关闭语义仍由上面的
      // `thinking: { type: 'disabled' }` 显式表达——那个必须发，否则上游按默认
      // 开启处理，用户关不掉。
      const effort: ReasoningEffort =
        thinkingConfig.type === 'adaptive'
          ? 'medium'
          : isExtendedConfig && thinking.effort
            ? thinking.effort
            : 'medium';
      const effortParam = deepseekReasoningEffort(effort);
      if (effortParam === undefined) {
        return undefined;
      }
      return providerOptions(modelInfo, {
        body: { reasoning_effort: effortParam },
      });
    }

    case 'gemini_thinking': {
      // Gemini 通过 OpenAI 兼容端点接入时，thinking_config 直接作为请求体
      // 顶层字段 google.thinking_config 传递。注意：extra_body 是旧 OpenAI 客户端库
      // 客户端库的概念，原生 HTTP 请求不应包含 extra_body 包裹层。
      if (thinkingConfig.type === 'disabled') {
        if (googleUsesThinkingLevel(model)) {
          // gemini-3 only accepts thinking_level (string), not numeric
          // thinking_budget. Use the lowest supported level for "off".
          return providerOptions(modelInfo, {
            body: {
              google: {
                thinking_config: { thinking_level: googleThinkingLowestLevel(model) },
              },
            },
          });
        }
        return providerOptions(modelInfo, {
          body: {
            google: { thinking_config: { thinking_budget: googleSmallThinkingBudget(model) } },
          },
        });
      }
      // 力度来源优先级：显式 effort > 缺省 medium。
      // `adaptive` 只是「开关形态」，不该吞掉用户选的具体档位——此前它被硬编码成
      // `medium`，用户设 xhigh / high 时会被静默降成 medium（表现为「设了没生效」）。
      const effort: ReasoningEffort = (isExtendedConfig ? thinking.effort : undefined) ?? 'medium';
      // 与 `google.thinking_config` 双发：第三方中转只解析标准 OpenAI 字段，
      // 只发 `google` 会被中转丢掉（实测中转回显的顶层键里有 `google`，
      // 但它的档位解析为空）。两者同源同值，直连与中转都能拿到档位。
      const reasoningEffort = geminiReasoningEffort(effort);
      if (googleUsesThinkingLevel(model)) {
        return providerOptions(modelInfo, {
          body: {
            google: {
              thinking_config: {
                include_thoughts: true,
                thinking_level: googleThinkingLevelForEffort(model, effort),
              },
            },
            ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
          },
        });
      }
      return providerOptions(modelInfo, {
        body: {
          google: {
            thinking_config: {
              include_thoughts: true,
              thinking_budget: googleThinkingBudgetForEffort(model, effort),
            },
          },
          ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
        },
      });
    }

    case 'qwen_enable_thinking': {
      // Qwen3 系列：enable_thinking 开关 + thinking_budget 力度控制。
      // QwQ 系列不响应这两个参数但也不会报错，所以统一下发即可。
      if (thinkingConfig.type === 'disabled') {
        return providerOptions(modelInfo, {
          body: { enable_thinking: false },
        });
      }
      const effort: ReasoningEffort =
        thinkingConfig.type === 'adaptive'
          ? 'medium'
          : isExtendedConfig && thinking.effort
            ? thinking.effort
            : 'medium';
      return providerOptions(modelInfo, {
        body: {
          enable_thinking: true,
          thinking_budget: QWEN_THINKING_BUDGETS[effort],
        },
      });
    }

    case 'body_thinking_type': {
      // body.thinking = { type: 'enabled' | 'disabled' } —— Moonshot / 小米 MiMo
      // 等使用这种 chat-completions body 字段。部分平台仅特定模型支持(如
      // Moonshot 仅 kimi-k2.5 系列)，由 catalog 的 thinkingModelMatcher 决定。
      if (!catalogModelSupportsThinking(providerType, model)) {
        return undefined;
      }
      // MiMo V2.5+ 支持 reasoning_effort 参数（low/medium/high）。
      //
      // 与 DeepSeek 同一处理：**只发力度，不硬发 `thinking: { type: 'enabled' }`**。
      // 开关字段冗余，且会让「只认标准 OpenAI 字段」的第三方中转把请求判成非标
      // 形态。关闭语义仍由下面通用分支的 `thinking: { type: 'disabled' }` 表达。
      if (providerType === 'mimo' && thinkingConfig.type !== 'disabled') {
        const effort: ReasoningEffort =
          thinkingConfig.type === 'adaptive'
            ? 'medium'
            : isExtendedConfig && thinking.effort
              ? thinking.effort
              : 'medium';
        const mimoSupported: ReasoningEffort[] = ['low', 'medium', 'high'];
        const mimoEffort = mimoSupported.includes(effort)
          ? effort
          : (() => {
              const rank = EFFORT_RANK[effort];
              const sorted = [...mimoSupported].sort((a, b) => EFFORT_RANK[a] - EFFORT_RANK[b]);
              for (const eff of [...sorted].reverse()) {
                if (EFFORT_RANK[eff] <= rank) return eff;
              }
              return sorted[0] as ReasoningEffort;
            })();
        return providerOptions(modelInfo, {
          body: { reasoning_effort: mimoEffort },
        });
      }
      return providerOptions(modelInfo, {
        body: {
          thinking: { type: thinkingConfig.type === 'disabled' ? 'disabled' : 'enabled' },
        },
      });
    }

    case 'none':
    default:
      return undefined;
  }
}

export function buildBaseProviderOptions(input: {
  providerType?: string;
  model: string;
  sessionId?: string;
  openaiFastMode?: boolean;
}): NativeProviderOptions | undefined {
  const providerType = (input.providerType ?? '').toLowerCase();
  if (!providerType) return undefined;
  const modelInfo = buildProviderOptionsModelInfo({
    providerType,
    model: input.model,
  });
  const model = input.model.toLowerCase();

  if (input.openaiFastMode === true && providerType !== 'openai') {
    return providerOptions(
      buildProviderOptionsModelInfo({ providerType: 'openai', model: input.model }),
      { serviceTier: 'priority' },
    );
  }

  if (providerType === 'openai') {
    // OpenAI's prompt cache hits are keyed by `prompt_cache_key`. Without
    // it, concurrent sessions in the same org evict each other's prefix
    // cache entries (matches opencode `transform.ts` `options()`).
    // Deliberately per-session: a child (subagent) session runs the
    // subagent's own system prompt with its own tools and an empty history,
    // so it shares no cacheable prefix with the parent. Do NOT copy opencode
    // v2.0.13's `parentID ?? fork?.sessionID ?? id` affinity here — it would
    // only put a different prefix on the parent's cache shard.
    return providerOptions(modelInfo, {
      store: false,
      ...(input.sessionId ? { promptCacheKey: input.sessionId } : {}),
      ...(input.openaiFastMode === true ? { serviceTier: 'priority' } : {}),
    });
  }

  if (providerType === 'azure') {
    return providerOptions(modelInfo, {
      store: false,
      ...(input.sessionId ? { promptCacheKey: input.sessionId } : {}),
    });
  }

  if (providerType === 'copilot' || providerType === 'github-copilot') {
    return providerOptions(modelInfo, { store: false });
  }

  if (providerType === 'openrouter' || providerType === 'llmgateway') {
    return providerOptions(modelInfo, {
      usage: { include: true },
      // OpenRouter expects snake_case `prompt_cache_key`.
      ...(input.sessionId ? { prompt_cache_key: input.sessionId } : {}),
      ...(googleUsesThinkingLevel(model) ? { reasoning: { effort: 'high' } } : {}),
    });
  }

  if (providerType === 'venice') {
    return providerOptions(modelInfo, {
      ...(input.sessionId ? { promptCacheKey: input.sessionId } : {}),
    });
  }

  if (providerType === 'gateway') {
    // Vercel AI Gateway exposes its own caching toggle.
    return providerOptions(modelInfo, { gateway: { caching: 'auto' } });
  }

  return undefined;
}
