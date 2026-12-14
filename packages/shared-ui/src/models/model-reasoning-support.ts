export type SupportedReasoningEffort =
  'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelReasoningOption {
  readonly type: string;
  readonly values?: readonly string[];
}

export function isSupportedReasoningEffort(value: string): value is SupportedReasoningEffort {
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

const DEFAULT_REASONING_EFFORTS = [
  'low',
  'medium',
  'high',
] as const satisfies readonly SupportedReasoningEffort[];

interface OpenAIReasoningSupportRule {
  efforts: readonly SupportedReasoningEffort[];
  matches: (modelId: string) => boolean;
}

// `gpt-5-pro` has fixed high reasoning and rejects an effort knob upstream.
// Versioned Pro models (`gpt-5.4-pro`, `gpt-5.5-pro`, ...) are configurable and
// use the separate medium/high/xhigh subset below.
const OPENAI_FIXED_PRO_MODEL_PATTERN = /^gpt-5-pro(?:[.-]|$)/;
const OPENAI_VERSIONED_PRO_MODEL_PATTERN = /^gpt-5[.-]\d+-pro(?:[.-]|$)/;

function isOpenAIProModel(modelId: string): boolean {
  return OPENAI_FIXED_PRO_MODEL_PATTERN.test(modelId);
}

// Moonshot 思考模型匹配——与后端 catalog.ts 的 isMoonshotThinkingModel 完全对齐。
// 按版本号数值比较（k-major.minor >= 2.5），覆盖 k2.5/k2p5/k2-5 等分隔符变体，
// 不需要每次发新版本（k2.6、k3...）都加一行硬编码。
function isMoonshotThinkingModel(modelId: string): boolean {
  const id = modelId.toLowerCase();
  if (id.includes('kimi-k2-thinking')) return true;
  const match = /kimi-k(\d+)(?:[.p-](\d+))?/.exec(id);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = match[2] !== undefined ? Number(match[2]) : 0;
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major > 2 || (major === 2 && minor >= 5);
}

// o 系列（o1/o3/o4/未来 o5...）统一用 `o\d+` 匹配，不逐个枚举代号。
const OPENAI_REASONING_MODEL_RE = /(?:^|\/)(?:gpt-5(?:[.-]|$)|o\d+(?:[.-]|$))/;

function isOpenAIReasoningModel(modelId: string): boolean {
  return OPENAI_REASONING_MODEL_RE.test(modelId.toLowerCase());
}

// Anthropic：opus/sonnet 系列 major >= 4 视为支持思考；3.7 是版本号之外的显式例外
// （3.x 系列里只有 3.7 支持，无法用数值区间泛化，需保留字符串匹配）。
function isAnthropicThinkingModel(modelId: string): boolean {
  const id = modelId.toLowerCase();
  if (id.includes('claude-3-7-sonnet')) return true;
  const match = /claude-(?:opus|sonnet)-(\d+)/.exec(id);
  if (!match) return false;
  const major = Number(match[1]);
  return Number.isFinite(major) && major >= 4;
}

// Gemini：major.minor >= 2.5 视为支持 thinking_config（2.5 / 3.x / 未来 4.x...）。
// minor 分隔符同时接受 `.` 与 `-`（`gemini-2-5-flash` 是中转/Vertex 常见写法），
// 与后端 catalog.ts 的 isGeminiThinkingModel 保持同口径。
function isGeminiThinkingModel(modelId: string): boolean {
  const id = modelId.toLowerCase();
  const match = /gemini-(\d+)(?:[.-](\d+))?/.exec(id);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = match[2] !== undefined ? Number(match[2]) : 0;
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major > 2 || (major === 2 && minor >= 5);
}

// OpenRouter reasoning 模型匹配——与后端 provider-options.ts 对齐。
// 注意：不要用裸 `gpt` 前缀，否则 gpt-4o / gpt-4.1 等非推理模型也会误开。
function isOpenRouterReasoningModel(modelId: string): boolean {
  const id = modelId.toLowerCase();
  return (
    isOpenAIReasoningModel(id) ||
    isAnthropicThinkingModel(id) ||
    isGeminiThinkingModel(id) ||
    id.includes('deepseek-r') ||
    id.includes('reasoner') ||
    id.includes('thinking')
  );
}

// Qwen：major >= 3（qwen3、未来 qwen4...）或 qwq / thinking / reasoner 关键字。
function isQwenThinkingModel(modelId: string): boolean {
  const id = modelId.toLowerCase();
  if (id.includes('qwq') || id.includes('thinking') || id.includes('reasoner')) return true;
  const match = /qwen-?(\d+)/.exec(id);
  if (!match) return false;
  const major = Number(match[1]);
  return Number.isFinite(major) && major >= 3;
}

// 智谱：glm major.minor >= 4.5（4.5/4.6/未来 4.7、5.0...）；glm-z1 是独立系列前缀，
// 无法数值化，保留字符串匹配。
function isZhipuThinkingModel(modelId: string): boolean {
  const id = modelId.toLowerCase();
  if (id.includes('glm-z1')) return true;
  const match = /glm-(\d+)[.-](\d+)/.exec(id);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major > 4 || (major === 4 && minor >= 5);
}

// 豆包 / 方舟：Seed major.minor >= 1.6（1.6/未来 1.7、2.0...），或显式
// thinking/reasoner 关键字兜底（已足够泛化，不依赖版本号）。
function isDoubaoThinkingModel(modelId: string): boolean {
  const id = modelId.toLowerCase();
  if (id.includes('doubao-1.5-thinking') || id.includes('doubao-thinking')) return true;
  if (
    (id.includes('doubao') || id.includes('seed')) &&
    (id.includes('thinking') || id.includes('reasoner'))
  ) {
    return true;
  }
  const match = /seed-(\d+)[.-](\d+)/.exec(id);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major > 1 || (major === 1 && minor >= 6);
}

// xAI：grok major >= 2（grok-2/3/4/未来 grok-5...）。
function isXaiThinkingModel(modelId: string): boolean {
  const id = modelId.toLowerCase();
  const match = /grok-(\d+)/.exec(id);
  if (!match) return false;
  const major = Number(match[1]);
  return Number.isFinite(major) && major >= 2;
}

function modelIdCandidates(modelId: string): string[] {
  const normalized = modelId.toLowerCase();
  const slash = normalized.indexOf('/');
  if (slash <= 0 || slash === normalized.length - 1) {
    return [normalized];
  }
  return [normalized, normalized.slice(slash + 1)];
}

function leafModelId(modelId: string): string {
  const [, actualModelId] = modelIdCandidates(modelId);
  return actualModelId ?? modelId.toLowerCase();
}

// 当用户通过 OpenAI 兼容代理（providerType='openai' 或 'custom'）使用非 OpenAI
// 模型时，通过 modelId 前缀推断真实厂商。与后端 catalog.ts 的
// resolveThinkingStyle(providerType, modelId) 逻辑对齐。
function inferVendorFromModelId(modelId: string): string | undefined {
  const candidates = modelIdCandidates(modelId);
  if (candidates.some((id) => id.startsWith('claude'))) return 'anthropic';
  if (candidates.some((id) => id.startsWith('deepseek'))) return 'deepseek';
  if (candidates.some((id) => id.startsWith('gemini'))) return 'gemini';
  if (candidates.some((id) => id.startsWith('qwen') || id.startsWith('qwq'))) return 'qwen';
  if (candidates.some((id) => id.startsWith('kimi') || id.startsWith('moonshot'))) {
    return 'moonshot';
  }
  if (candidates.some((id) => id.startsWith('mimo'))) return 'mimo';
  if (candidates.some((id) => id.startsWith('glm'))) return 'zhipu';
  if (candidates.some((id) => id.startsWith('doubao') || id.startsWith('ep-'))) return 'doubao';
  if (candidates.some((id) => id.startsWith('grok'))) return 'xai';
  if (candidates.some((id) => isOpenAIReasoningModel(id))) return 'openai';
  return undefined;
}

// 归一化 providerType：当是 openai/custom/siliconflow 时尝试通过 modelId 推断真实厂商。
function resolveEffectiveProviderType(providerType: string, modelId: string): string {
  // 别名归一化：`google` / `googlegemini` 是 catalog 里为 Gemini 声明的别名，
  // 不归一化会落到函数末尾的默认分支，档位表退化成三档（与后端不一致）。
  if (providerType === 'google' || providerType === 'googlegemini') {
    return 'gemini';
  }
  if (
    providerType === 'openai' ||
    providerType === 'custom' ||
    providerType === 'siliconflow' ||
    providerType === 'opencode-go'
  ) {
    return inferVendorFromModelId(modelId) ?? providerType;
  }
  return providerType;
}

/**
 * 推断某模型是否支持思考。当 `declaredSupportsThinking` 为 true 时直接返回 true；
 * 为 false 时，检查是否是因为用户通过 OpenAI 兼容代理使用非 OpenAI 模型（如
 * MiMo/Qwen/DeepSeek），此时 modelConfig 找不到导致 supportsThinking=false，
 * 但 modelId 推断出真实厂商后应视为支持思考。
 *
 * 前端 UI 在判断 `controlEnabled` 时应使用此函数而非直接读 `model.supportsThinking`。
 */
export function inferSupportsThinking(
  providerType: string | undefined,
  modelId: string | undefined,
  declaredSupportsThinking: boolean,
): boolean {
  if (declaredSupportsThinking) return true;
  if (!providerType || !modelId) return false;
  const actualModelId = leafModelId(modelId);

  // OpenAI/custom/siliconflow/opencode-go 兼容代理场景：通过 modelId 推断真实厂商。
  if (
    providerType === 'openai' ||
    providerType === 'custom' ||
    providerType === 'siliconflow' ||
    providerType === 'opencode-go'
  ) {
    const inferredVendor = inferVendorFromModelId(modelId);
    if (!inferredVendor) {
      return false;
    }
    if (inferredVendor === 'openai') {
      return isOpenAIReasoningModel(modelId);
    }
    if (inferredVendor === 'anthropic') {
      return isAnthropicThinkingModel(modelId);
    }
    if (inferredVendor === 'qwen') {
      return isQwenThinkingModel(actualModelId);
    }
    if (inferredVendor === 'moonshot') {
      return isMoonshotThinkingModel(actualModelId);
    }
    if (inferredVendor === 'zhipu') {
      return isZhipuThinkingModel(actualModelId);
    }
    if (inferredVendor === 'doubao') {
      return isDoubaoThinkingModel(actualModelId);
    }
    if (inferredVendor === 'xai') {
      return isXaiThinkingModel(actualModelId);
    }
    if (inferredVendor === 'deepseek') {
      // 与直连分支同口径：reasoner 模型自带思考，后端 `deepseek_thinking`
      // 分支会跳过下发，前端也不该显示可调开关。
      return !actualModelId.includes('reasoner');
    }
    // gemini / mimo：厂商级默认支持（具体模型细节由 canConfigure 再收窄）
    return true;
  }

  if (providerType === 'openrouter') {
    return isOpenRouterReasoningModel(modelId);
  }
  if (providerType === 'azure') {
    return isOpenAIReasoningModel(actualModelId);
  }
  if (providerType === 'xai') {
    return isXaiThinkingModel(actualModelId);
  }
  if (providerType === 'zhipu') {
    return isZhipuThinkingModel(actualModelId);
  }
  if (providerType === 'doubao') {
    return isDoubaoThinkingModel(actualModelId);
  }
  if (providerType === 'qwen') {
    return isQwenThinkingModel(actualModelId);
  }
  if (providerType === 'moonshot') {
    return isMoonshotThinkingModel(actualModelId);
  }
  if (providerType === 'mimo') {
    return true;
  }
  if (providerType === 'deepseek') {
    // reasoner 模型自带思考、后端会跳过下发（`deepseek_thinking` 分支），
    // 前端也不该显示可调开关——与 `canConfigureThinkingForModel` 同口径。
    return !actualModelId.includes('reasoner');
  }
  if (providerType === 'gemini' || providerType === 'google' || providerType === 'googlegemini') {
    return isGeminiThinkingModel(actualModelId);
  }
  if (providerType === 'anthropic' || providerType === 'claude') {
    return isAnthropicThinkingModel(actualModelId);
  }
  if (providerType === 'openai') {
    return isOpenAIReasoningModel(actualModelId);
  }

  return false;
}

const OPENAI_REASONING_SUPPORT_RULES: readonly OpenAIReasoningSupportRule[] = [
  {
    efforts: [],
    matches: (modelId) => isOpenAIProModel(modelId),
  },
  {
    efforts: ['medium', 'high', 'xhigh'],
    matches: (modelId) => OPENAI_VERSIONED_PRO_MODEL_PATTERN.test(modelId),
  },
  {
    efforts: ['medium', 'high', 'xhigh'],
    matches: (modelId) => modelId.includes('codex-max'),
  },
  // `gpt-5-*-chat` 系列只暴露 medium（网关 `GPT5_CHAT_EFFORTS` 同口径）。
  // 不加这条会落到下面的 `gpt-5` 兜底规则、给出 4 档，实际全被 clamp 成 medium。
  {
    efforts: ['medium'],
    matches: (modelId) => modelId.includes('-chat'),
  },
  // GPT-5.6 系列（Sol/Terra/Luna）及以上未来次版本：支持 none/low/medium/high/xhigh/max。
  // 未知的更高次版本（5.7、5.8...）继承已知最高档位，而不是掉回更窄的默认集合。
  {
    efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    matches: (modelId) => {
      const match = /^gpt-5[.-](\d+)(?=$|[^\d])/.exec(modelId);
      const minorRaw = match?.[1];
      if (!minorRaw) return false;
      const minor = Number.parseInt(minorRaw, 10);
      return Number.isFinite(minor) && minor >= 6;
    },
  },
  // GPT-5.5：支持 none/low/medium/high/xhigh。
  {
    efforts: ['none', 'low', 'medium', 'high', 'xhigh'],
    matches: (modelId) => /^gpt-5[.-]5\b/.test(modelId),
  },
  // GPT-5.2 及以上（含未来 5.7、5.8...）：规则数组按顺序匹配，5.5/5.6 已被上面
  // 更具体的规则先行捕获，这里作为开区间兜底，未来次版本不会掉回默认三档。
  {
    efforts: ['none', 'low', 'medium', 'high', 'xhigh'],
    matches: (modelId) => {
      const match = /^gpt-5[.-](\d+)(?=$|[^\d])/.exec(modelId);
      const minorRaw = match?.[1];
      if (!minorRaw) return false;
      const minor = Number.parseInt(minorRaw, 10);
      return Number.isFinite(minor) && minor >= 2;
    },
  },
  {
    efforts: ['none', 'low', 'medium', 'high'],
    matches: (modelId) => /^gpt-5[.-]1\b/.test(modelId),
  },
  {
    efforts: ['minimal', 'low', 'medium', 'high'],
    matches: (modelId) => modelId === 'gpt-5' || modelId.startsWith('gpt-5-'),
  },
];

export function canConfigureThinkingForModel(
  providerType: string | undefined,
  modelId: string | undefined,
  declaredSupportsThinking = false,
): boolean {
  // 用户在 provider 配置里显式声明 supportsThinking 时，哪怕缺 provider/model 信息
  // 也允许配置——否则下拉里的「思考」永远显示禁用，与模型信息标签自相矛盾。
  if (declaredSupportsThinking && (!providerType || !modelId)) {
    return !isOpenAIProModel(modelId ?? '');
  }
  if (!providerType || !modelId) {
    return false;
  }

  // 当用户通过 OpenAI 兼容代理使用非 OpenAI 模型时，通过 modelId 推断真实厂商。
  const effectiveType = resolveEffectiveProviderType(providerType, modelId);
  const actualModelId = leafModelId(modelId);

  // 用户显式勾选了 supportsThinking（例如从上游模型目录迁移过来的能力标记）后,
  // 一律视为可配置——否则任何未命中厂商规则的 provider 类型都会让控件永久禁用。
  // 唯一的例外仍是 gpt-5-pro:上游本身拒绝 effort 旋钮,勾选了也下发不了。
  if (declaredSupportsThinking) {
    return !isOpenAIProModel(actualModelId);
  }

  if (effectiveType === 'openai' || effectiveType === 'azure') {
    return isOpenAIReasoningModel(actualModelId) && !isOpenAIProModel(actualModelId);
  }

  // DeepSeek：后端 provider-options.ts 的 deepseek_thinking 分支会对非 reasoner
  // 模型下发 `body.thinking = { type: 'enabled' }`；reasoner 模型自带思考，后端
  // 会跳过（不额外下发），前端也应跳过配置。
  if (effectiveType === 'deepseek') {
    const result = !actualModelId.includes('reasoner');
    return result;
  }

  // Moonshot：与后端 catalog 的 isMoonshotThinkingMatcher 对齐。
  if (effectiveType === 'moonshot') {
    const result = isMoonshotThinkingModel(actualModelId);
    return result;
  }

  if (effectiveType === 'mimo') {
    return true;
  }

  if (effectiveType === 'anthropic' || effectiveType === 'claude') {
    const result = isAnthropicThinkingModel(actualModelId);
    return result;
  }

  if (effectiveType === 'gemini') {
    const result = isGeminiThinkingModel(actualModelId);
    return result;
  }
  if (effectiveType === 'qwen') {
    const result = isQwenThinkingModel(actualModelId);
    return result;
  }

  if (effectiveType === 'openrouter') {
    const result = isOpenRouterReasoningModel(modelId);
    return result;
  }

  if (effectiveType === 'xai') {
    const result = isXaiThinkingModel(actualModelId);
    return result;
  }

  if (effectiveType === 'zhipu') {
    const result = isZhipuThinkingModel(actualModelId);
    return result;
  }

  if (effectiveType === 'doubao') {
    const result = isDoubaoThinkingModel(actualModelId);
    return result;
  }

  return false;
}

const ANTHROPIC_REASONING_EFFORTS = [
  'low',
  'medium',
  'high',
  'xhigh',
] as const satisfies readonly SupportedReasoningEffort[];

const GEMINI_REASONING_EFFORTS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
] as const satisfies readonly SupportedReasoningEffort[];

/**
 * Gemini 3.x 的 `thinking_level` 子集按子型号不同，与网关
 * `provider-options.ts` 的 `googleThinkingLevels` 一一对应：
 *
 *   gemini-3-*-flash-image → ['minimal', 'high']
 *   gemini-3-*-pro-image   → ['high']
 *   gemini-3-*-flash       → ['minimal', 'low', 'medium', 'high']
 *   gemini-3 其它           → ['low', 'medium', 'high']
 *
 * 两边必须同口径：滑块展示超出子集的档位时，网关会 clamp（或上游 400），
 * 用户看到的档位与实际生效的不一致。2.5 及以下走数值 budget（有 budget 表），
 * 保持 `GEMINI_REASONING_EFFORTS` 的五档。
 */
interface GeminiReasoningSupportRule {
  efforts: readonly SupportedReasoningEffort[];
  matches: (modelId: string) => boolean;
}

function isGemini3Model(modelId: string): boolean {
  const match = /gemini-(\d+)(?:[.-](\d+))?/.exec(modelId.toLowerCase());
  if (!match) return false;
  const major = Number(match[1]);
  return Number.isFinite(major) && major >= 3;
}

const GEMINI_REASONING_SUPPORT_RULES: readonly GeminiReasoningSupportRule[] = [
  {
    efforts: ['minimal', 'high'],
    matches: (modelId) => isGemini3Model(modelId) && modelId.includes('flash-image'),
  },
  {
    efforts: ['high'],
    matches: (modelId) => isGemini3Model(modelId) && modelId.includes('pro-image'),
  },
  {
    efforts: ['minimal', 'low', 'medium', 'high'],
    matches: (modelId) => isGemini3Model(modelId) && modelId.includes('flash'),
  },
  {
    efforts: ['low', 'medium', 'high'],
    matches: (modelId) => isGemini3Model(modelId),
  },
];

const OPENROUTER_REASONING_EFFORTS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
] as const satisfies readonly SupportedReasoningEffort[];

const DEEPSEEK_REASONING_EFFORTS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
] as const satisfies readonly SupportedReasoningEffort[];

const QWEN_REASONING_EFFORTS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
] as const satisfies readonly SupportedReasoningEffort[];

const MIMO_REASONING_EFFORTS = [
  'low',
  'medium',
  'high',
] as const satisfies readonly SupportedReasoningEffort[];

const XAI_REASONING_EFFORTS = [
  'low',
  'medium',
  'high',
] as const satisfies readonly SupportedReasoningEffort[];

const BINARY_TOGGLE_EFFORTS = ['medium'] as const satisfies readonly SupportedReasoningEffort[];

/** 思考强度从低到高的全局排序权重（none/minimal 表示「不开启 / 极少」）。 */
export const REASONING_EFFORT_RANK: Record<SupportedReasoningEffort, number> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

/** 把任意顺序的档位列表排成「从低到高」,用于滑块 / 分级控件。 */
export function sortSupportedReasoningEfforts(
  efforts: readonly SupportedReasoningEffort[],
): SupportedReasoningEffort[] {
  return efforts.toSorted((a, b) => REASONING_EFFORT_RANK[a] - REASONING_EFFORT_RANK[b]);
}

export function getSupportedReasoningEffortsForModel(
  providerType: string | undefined,
  modelId: string | undefined,
  reasoningOptions?: readonly ModelReasoningOption[],
): readonly SupportedReasoningEffort[] {
  if (!providerType || !modelId) {
    return DEFAULT_REASONING_EFFORTS;
  }

  const declaredEfforts = reasoningOptions?.find((option) => option.type === 'effort')?.values;
  if (declaredEfforts && declaredEfforts.length > 0) {
    const supported = declaredEfforts.filter(isSupportedReasoningEffort);
    if (supported.length > 0) return supported;
  }

  const effectiveType = resolveEffectiveProviderType(providerType, modelId);
  const actualModelId = leafModelId(modelId);

  if (effectiveType === 'openai' || effectiveType === 'azure') {
    const matchedRule = OPENAI_REASONING_SUPPORT_RULES.find((rule) => rule.matches(actualModelId));
    return matchedRule?.efforts ?? DEFAULT_REASONING_EFFORTS;
  }

  if (effectiveType === 'anthropic' || effectiveType === 'claude') {
    return ANTHROPIC_REASONING_EFFORTS;
  }

  if (effectiveType === 'gemini') {
    const matchedRule = GEMINI_REASONING_SUPPORT_RULES.find((rule) => rule.matches(actualModelId));
    return matchedRule?.efforts ?? GEMINI_REASONING_EFFORTS;
  }

  if (effectiveType === 'openrouter') {
    return OPENROUTER_REASONING_EFFORTS;
  }

  if (effectiveType === 'deepseek') {
    return DEEPSEEK_REASONING_EFFORTS;
  }

  if (effectiveType === 'qwen') {
    return QWEN_REASONING_EFFORTS;
  }

  if (effectiveType === 'moonshot') {
    return BINARY_TOGGLE_EFFORTS;
  }

  if (effectiveType === 'mimo') {
    return MIMO_REASONING_EFFORTS;
  }

  if (effectiveType === 'xai') {
    return XAI_REASONING_EFFORTS;
  }

  if (effectiveType === 'zhipu' || effectiveType === 'doubao') {
    return BINARY_TOGGLE_EFFORTS;
  }

  // 自定义渠道声明思考但无法推断厂商时，默认三档 effort。
  if (providerType === 'custom') {
    return DEFAULT_REASONING_EFFORTS;
  }

  return DEFAULT_REASONING_EFFORTS;
}

export function describeReasoningEffort(level: SupportedReasoningEffort): string {
  switch (level) {
    case 'none':
      return '不进行推理';
    case 'minimal':
      return '最少推理开销';
    case 'low':
      return '更快返回结果';
    case 'medium':
      return '平衡速度与质量';
    case 'high':
      return '更充分的深度推理';
    case 'xhigh':
      return '最高推理强度';
    case 'max':
      return '最高推理强度（GPT-5.6 系列）';
  }
}
