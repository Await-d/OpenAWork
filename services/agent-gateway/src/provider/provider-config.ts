import type {
  AIModelConfig,
  AIProvider,
  ActiveSelection,
  ProviderType,
  UpstreamPrefixRule,
} from '@openAwork/agent-core';
import {
  MAX_PRICE_PER_MILLION,
  ProviderManagerImpl,
  PROVIDER_CATALOG,
  RECOMMENDED_UPSTREAM_PREFIX_RULES,
  cloneUpstreamPrefixRules,
  normalizeStoredUpstreamPrefixRules,
} from '@openAwork/agent-core';
import {
  DEFAULT_IMAGE_GENERATION_SIZE,
  IMAGE_GENERATION_COUNT_RANGE,
  IMAGE_GENERATION_OUTPUT_COMPRESSION_RANGE,
  normalizeImageGenerationSize,
  type ImageGenerationBackground,
  type ImageGenerationModeration,
  type ImageGenerationOutputFormat,
  type ImageGenerationQuality,
  validateImageGenerationSize,
} from '@openAwork/shared';
import { z } from 'zod';

// 由 catalog 派生内置平台类型 + 'custom'，新增平台无需改这里。
const PROVIDER_TYPE_SET: ReadonlySet<ProviderType> = new Set<ProviderType>([
  ...PROVIDER_CATALOG.map((entry) => entry.type),
  'custom',
]);

const providerTypeSchema = z.custom<ProviderType>(
  (value): value is ProviderType =>
    typeof value === 'string' && PROVIDER_TYPE_SET.has(value as ProviderType),
  { message: 'Unknown provider type' },
);

export const upstreamPrefixRuleSchema = z.object({
  prefix: z.string(),
  protocol: z.enum(['chat_completions', 'responses', 'anthropic_messages']),
  enabled: z.boolean(),
});

export const upstreamPrefixRulesSchema = z.array(upstreamPrefixRuleSchema);

const thinkingConfigSchema = z.object({
  enabled: z.boolean(),
  budgetTokens: z.number().int().positive().optional(),
  mode: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
});

const reasoningEffortSchema = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

const defaultThinkingEntrySchema = z.object({
  enabled: z.boolean(),
  effort: reasoningEffortSchema,
});

export const defaultThinkingSettingsSchema = z.object({
  chat: defaultThinkingEntrySchema,
  fast: defaultThinkingEntrySchema,
});

export type DefaultThinkingSettings = z.infer<typeof defaultThinkingSettingsSchema>;

const subagentModelModeSchema = z.enum(['auto', 'inherit-main']);
export const subagentModelPolicySchema = z.object({ modelMode: subagentModelModeSchema });
export type SubagentModelPolicy = z.infer<typeof subagentModelPolicySchema>;
export const DEFAULT_SUBAGENT_MODEL_POLICY: SubagentModelPolicy = { modelMode: 'auto' };

/**
 * 子代理数量限制的护栏（用户级设置可调，但不允许越过此范围）。
 *
 * - `maxActivePerRoot`：同一任务树中**同时活跃**的子代理上限（默认 4）——统计
 *   `state_status` 为 `running`（执行中）/ `paused`（未终结、可被 resume）的 task
 *   子会话；已完成 / 失败 / 取消（`idle`）**不占用**名额，下一次派发即复用；
 * - `maxNestingDepth`：子代理嵌套深度上限（主会话深度 0，默认 1，对齐上游
 *   `experimental.subagent_depth`）。
 *
 * 历史键 `maxRunningPerRoot`（仅 `running` 口径，无累计上限）在解析时回落为
 * `maxActivePerRoot`；原「任务树累计上限」`maxTotalPerRoot` 已移除——累计计数
 * 永不释放，已结束 / 不再使用的子代理会永久占用配额。
 */
export const SUBAGENT_LIMITS_GUARDRAILS = {
  maxActivePerRoot: { min: 1, max: 16 },
  maxNestingDepth: { min: 1, max: 8 },
  maxActiveTeamExecutors: { min: 1, max: 16 },
} as const;

export const subagentLimitsSchema = z.object({
  maxActivePerRoot: z
    .number()
    .int()
    .min(SUBAGENT_LIMITS_GUARDRAILS.maxActivePerRoot.min)
    .max(SUBAGENT_LIMITS_GUARDRAILS.maxActivePerRoot.max),
  maxNestingDepth: z
    .number()
    .int()
    .min(SUBAGENT_LIMITS_GUARDRAILS.maxNestingDepth.min)
    .max(SUBAGENT_LIMITS_GUARDRAILS.maxNestingDepth.max),
  /**
   * 团队执行层（executor/reviewer）独立并发上限；不影响 chat / task 子代理的
   * `maxActivePerRoot`。旧客户端省略该字段时在保存路径保留已落库值。
   */
  maxActiveTeamExecutors: z
    .number()
    .int()
    .min(SUBAGENT_LIMITS_GUARDRAILS.maxActiveTeamExecutors.min)
    .max(SUBAGENT_LIMITS_GUARDRAILS.maxActiveTeamExecutors.max)
    .default(8),
});
export type SubagentLimits = z.infer<typeof subagentLimitsSchema>;

export const DEFAULT_SUBAGENT_LIMITS: SubagentLimits = {
  maxActivePerRoot: 4,
  maxNestingDepth: 1,
  maxActiveTeamExecutors: 8,
};

const imageGenerationSizeSchema = z
  .string()
  .trim()
  .superRefine((value, context) => {
    const validation = validateImageGenerationSize(value);
    if (!validation.valid) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: validation.message ?? 'Invalid image generation size',
      });
    }
  });
const imageGenerationQualitySchema = z.enum([
  'auto',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]) satisfies z.ZodType<ImageGenerationQuality>;
const imageGenerationOutputFormatSchema = z.enum([
  'png',
  'jpeg',
  'webp',
]) satisfies z.ZodType<ImageGenerationOutputFormat>;
const imageGenerationBackgroundSchema = z.enum([
  'auto',
  'opaque',
  'transparent',
]) satisfies z.ZodType<ImageGenerationBackground>;
const imageGenerationModerationSchema = z.enum([
  'auto',
  'low',
]) satisfies z.ZodType<ImageGenerationModeration>;
const imageGenerationOutputCompressionSchema = z
  .number()
  .int()
  .min(IMAGE_GENERATION_OUTPUT_COMPRESSION_RANGE.min)
  .max(IMAGE_GENERATION_OUTPUT_COMPRESSION_RANGE.max);

export const imageGenerationDefaultsSchema = z.object({
  size: imageGenerationSizeSchema,
  quality: imageGenerationQualitySchema,
  outputFormat: imageGenerationOutputFormatSchema,
  background: imageGenerationBackgroundSchema,
  /** 内容审核严格度；缺省时按官方默认 `auto`。 */
  moderation: imageGenerationModerationSchema.optional(),
  /** 压缩率（仅 jpeg / webp 生效）；缺省表示不发送该字段，由上游决定。 */
  outputCompression: imageGenerationOutputCompressionSchema.optional(),
  /** 单次生成张数（官方 `n`）；缺省为 1。 */
  count: z
    .number()
    .int()
    .min(IMAGE_GENERATION_COUNT_RANGE.min)
    .max(IMAGE_GENERATION_COUNT_RANGE.max)
    .optional(),
});

export type ImageGenerationDefaults = z.infer<typeof imageGenerationDefaultsSchema>;

export const DEFAULT_THINKING_SETTINGS: DefaultThinkingSettings = {
  chat: { enabled: false, effort: 'medium' },
  fast: { enabled: false, effort: 'medium' },
};

export const DEFAULT_IMAGE_GENERATION_DEFAULTS: ImageGenerationDefaults = {
  size: DEFAULT_IMAGE_GENERATION_SIZE,
  quality: 'medium',
  outputFormat: 'png',
  background: 'auto',
  moderation: 'auto',
};

const requestOverridesSchema = z.object({
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().min(0).max(1).optional(),
  maxTokens: z.number().int().positive().optional(),
  frequencyPenalty: z.number().min(-2).max(2).optional(),
  presencePenalty: z.number().min(-2).max(2).optional(),
  timeoutMs: z.number().int().positive().optional(),
  omitBodyKeys: z.array(z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.record(z.string(), z.unknown()).optional(),
});

const oauthConfigSchema = z.object({
  enabled: z.boolean(),
  clientId: z.string().optional(),
  clientSecret: z.string().optional(),
  authorizeUrl: z.string().optional(),
  tokenUrl: z.string().optional(),
  revokeUrl: z.string().optional(),
  scope: z.string().optional(),
  audience: z.string().optional(),
  usePkce: z.boolean().optional(),
});

const nonNegativeIntegerMetadataSchema = z.number().int().nonnegative().optional();
const compactionRatioMetadataSchema = z.number().gt(0).lt(1).optional();

export const aiModelConfigSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  enabled: z.boolean(),
  description: z.string().optional(),
  family: z.string().optional(),
  releaseDate: z.string().optional(),
  lastUpdated: z.string().optional(),
  openWeights: z.boolean().optional(),
  knowledgeCutoff: z.string().optional(),
  providerNpm: z.string().optional(),
  providerApi: z.string().optional(),
  experimental: z.record(z.string(), z.unknown()).optional(),
  modelsDevOptions: z.record(z.string(), z.unknown()).optional(),
  contextWindow: nonNegativeIntegerMetadataSchema,
  contextWindowOverride: nonNegativeIntegerMetadataSchema,
  maxOutputTokens: nonNegativeIntegerMetadataSchema,
  autoCompactThresholdRatio: compactionRatioMetadataSchema,
  autoCompactTargetRatio: compactionRatioMetadataSchema,
  supportsTools: z.boolean().optional(),
  supportsVision: z.boolean().optional(),
  supportsImageGeneration: z.boolean().optional(),
  supportsImageGeneration4K: z.boolean().optional(),
  supportsAudioInput: z.boolean().optional(),
  supportsVideoInput: z.boolean().optional(),
  supportsAudioOutput: z.boolean().optional(),
  supportsVideoGeneration: z.boolean().optional(),
  supportsAttachments: z.boolean().optional(),
  supportsStructuredOutput: z.boolean().optional(),
  supportsTemperature: z.boolean().optional(),
  supportsInterleavedReasoning: z.boolean().optional(),
  reasoningContentField: z.string().optional(),
  supportsThinking: z.boolean().optional(),
  inputModalities: z.array(z.string()).optional(),
  outputModalities: z.array(z.string()).optional(),
  reasoningOptions: z
    .array(
      z.object({
        type: z.string(),
        values: z.array(z.string()).optional(),
      }),
    )
    .optional(),
  inputPricePerMillion: z.number().finite().min(0).max(MAX_PRICE_PER_MILLION).optional(),
  outputPricePerMillion: z.number().finite().min(0).max(MAX_PRICE_PER_MILLION).optional(),
  cacheReadPricePerMillion: z.number().finite().min(0).max(MAX_PRICE_PER_MILLION).optional(),
  cacheWritePricePerMillion: z.number().finite().min(0).max(MAX_PRICE_PER_MILLION).optional(),
  thinking: thinkingConfigSchema.optional(),
  requestOverrides: requestOverridesSchema.optional(),
});

export const aiProviderSchema = z
  .object({
    id: z.string().min(1),
    type: providerTypeSchema,
    name: z.string().min(1),
    enabled: z.boolean(),
    baseUrl: z.string().default(''),
    apiKey: z.string().optional(),
    apiKeyEnv: z.string().optional(),
    oauth: oauthConfigSchema.optional(),
    openaiFastMode: z.boolean().optional(),
    requestOverrides: requestOverridesSchema.optional(),
    upstreamProtocol: z.enum(['chat_completions', 'responses', 'anthropic_messages']).optional(),
    upstreamPrefixRules: upstreamPrefixRulesSchema.optional(),
    defaultModels: z.array(aiModelConfigSchema),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
  })
  .superRefine((provider, ctx) => {
    if (provider.type === 'custom' && provider.baseUrl.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['baseUrl'],
        message: 'Custom providers require a baseUrl.',
      });
    }
  });

const providerModelSelectionSchema = z.object({
  providerId: z.string(),
  modelId: z.string(),
});

export const activeSelectionSchema = z.object({
  chat: providerModelSelectionSchema,
  fast: providerModelSelectionSchema,
  image: providerModelSelectionSchema.optional(),
  compaction: providerModelSelectionSchema.optional(),
});

/**
 * 请求体里的 subagentLimits 兼容旧客户端：`maxActiveTeamExecutors` 可省略，
 * 省略时由保存路由保留已落库值，不能把默认 8 覆盖到用户自定义配置上。
 */
const subagentLimitsBodySchema = subagentLimitsSchema.extend({
  maxActiveTeamExecutors: z
    .number()
    .int()
    .min(SUBAGENT_LIMITS_GUARDRAILS.maxActiveTeamExecutors.min)
    .max(SUBAGENT_LIMITS_GUARDRAILS.maxActiveTeamExecutors.max)
    .optional(),
});

export const providerSettingsBodySchema = z.object({
  providers: z.array(aiProviderSchema),
  activeSelection: activeSelectionSchema.optional(),
  defaultThinking: defaultThinkingSettingsSchema.optional(),
  imageGenerationDefaults: imageGenerationDefaultsSchema.optional(),
  subagentModelPolicy: subagentModelPolicySchema.optional(),
  subagentLimits: subagentLimitsBodySchema.optional(),
  upstreamPrefixRules: upstreamPrefixRulesSchema.optional(),
});

export const providerSettingsQuerySchema = z.object({
  enabledOnly: z
    .union([z.literal('true'), z.literal('false'), z.boolean()])
    .optional()
    .transform((value) => value === true || value === 'true'),
});

/**
 * 连通性自检请求体：支持两种来源——
 *   - `provider`(内联完整 provider 配置)：测「尚未保存」的设置页表单值；
 *   - `providerId`(已保存 provider 的 id)：测库里已有配置。
 * 二者必须提供其一，且都需要 `modelId` 指定要测哪个模型。
 */
export const providerConnectivityTestBodySchema = z
  .object({
    modelId: z.string().min(1),
    provider: aiProviderSchema.optional(),
    providerId: z.string().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.provider && !value.providerId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Either `provider` or `providerId` is required.',
      });
    }
  });

/**
 * 拉取上游模型列表请求体:支持两种来源——
 *   - `provider`(内联完整 provider 配置):拉「尚未保存」的设置页表单值对应上游;
 *   - `providerId`(已保存 provider 的 id):拉库里已有配置对应上游。
 * 二者必须提供其一。
 */
export const providerUpstreamModelsBodySchema = z
  .object({
    provider: aiProviderSchema.optional(),
    providerId: z.string().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.provider && !value.providerId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Either `provider` or `providerId` is required.',
      });
    }
  });

/**
 * 把单个内联 provider 规整为运行时 `AIProvider`(补 createdAt/updatedAt、
 * 清洗 apiKeyEnv)，供连通性自检直接使用。
 */
export const normalizeSingleProviderForTest = (
  provider: z.infer<typeof aiProviderSchema>,
): AIProvider => {
  const [normalized] = normalizeProviders([provider]);
  return normalized as AIProvider;
};

type ProviderInput = z.infer<typeof aiProviderSchema>;

// 由 catalog 的 apiKeyEnv 派生，新增平台无需改这里。
const ALLOWED_API_KEY_ENV_BY_TYPE: Partial<Record<ProviderType, string>> = Object.fromEntries(
  PROVIDER_CATALOG.filter((entry) => entry.apiKeyEnv).map((entry) => [
    entry.type,
    entry.apiKeyEnv as string,
  ]),
);

const sanitizeProviderApiKeyEnv = (provider: ProviderInput): string | undefined => {
  const allowedEnv = ALLOWED_API_KEY_ENV_BY_TYPE[provider.type];
  if (!allowedEnv) {
    return undefined;
  }

  return provider.apiKeyEnv === allowedEnv ? allowedEnv : undefined;
};

const normalizeProviders = (providers: ProviderInput[]): AIProvider[] => {
  return providers.map((provider) => {
    const now = new Date().toISOString();
    return {
      ...provider,
      apiKeyEnv: sanitizeProviderApiKeyEnv(provider),
      createdAt: provider.createdAt ?? now,
      updatedAt: provider.updatedAt ?? now,
    };
  });
};

const parseStoredProviders = (rawProviders: unknown): AIProvider[] | undefined => {
  if (!Array.isArray(rawProviders)) {
    return undefined;
  }

  const validProviders: ProviderInput[] = [];
  for (const candidate of rawProviders) {
    const parsedProvider = aiProviderSchema.safeParse(candidate);
    if (parsedProvider.success) {
      validProviders.push(parsedProvider.data);
    }
  }

  if (validProviders.length === 0) {
    return undefined;
  }

  return normalizeProviders(validProviders);
};

const parseStoredActiveSelection = (rawActiveSelection: unknown): ActiveSelection | undefined => {
  const parsed = activeSelectionSchema.safeParse(rawActiveSelection);
  return parsed.success ? parsed.data : undefined;
};

export const parseStoredDefaultThinking = (
  rawDefaultThinking: unknown,
): DefaultThinkingSettings => {
  const parsed = defaultThinkingSettingsSchema.safeParse(rawDefaultThinking);
  if (parsed.success) {
    return parsed.data;
  }

  return {
    chat: { ...DEFAULT_THINKING_SETTINGS.chat },
    fast: { ...DEFAULT_THINKING_SETTINGS.fast },
  };
};

export const parseStoredImageGenerationDefaults = (
  rawImageGenerationDefaults: unknown,
): ImageGenerationDefaults => {
  const parsed = imageGenerationDefaultsSchema.safeParse(rawImageGenerationDefaults);
  if (parsed.success) {
    return {
      ...parsed.data,
      size: normalizeImageGenerationSize(parsed.data.size, DEFAULT_IMAGE_GENERATION_DEFAULTS.size),
    };
  }

  return { ...DEFAULT_IMAGE_GENERATION_DEFAULTS };
};

/**
 * 解析已落库的全局前缀规则：
 * - 非数组 / 缺失 → 默认推荐规则（新用户开箱即用）；
 * - 空数组 → 保持为空（用户显式关闭全局规则）。
 */
export const parseStoredGlobalUpstreamPrefixRules = (raw: unknown): UpstreamPrefixRule[] => {
  const normalized = normalizeStoredUpstreamPrefixRules(raw);
  if (normalized) {
    return normalized;
  }
  return cloneUpstreamPrefixRules(RECOMMENDED_UPSTREAM_PREFIX_RULES);
};

export const parseStoredSubagentModelPolicy = (raw: unknown): SubagentModelPolicy => {
  const parsed = subagentModelPolicySchema.safeParse(raw);
  return parsed.success
    ? { modelMode: parsed.data.modelMode }
    : { ...DEFAULT_SUBAGENT_MODEL_POLICY };
};

function readLimitNumber(value: unknown, bounds: { min: number; max: number }): number | undefined {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim().length > 0
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(parsed)) {
    return undefined;
  }
  // 越界值收敛到最近的边界（与历史 `subagent_depth` 的护栏收敛语义一致），
  // 只有完全无法解析的值才让调用方回落默认值。
  return Math.min(Math.max(Math.trunc(parsed), bounds.min), bounds.max);
}

/**
 * 容错解析已落库的子代理限制：
 * - 字段缺失 / 无法解析 → 用 `options.fallbackNestingDepth`（深度，兼容历史
 *   `subagent_depth` 键）或默认值；
 * - 活跃上限兼容历史键 `maxRunningPerRoot`（仅 running 口径），升级后自动迁移；
 * - 越界值收敛到最近的护栏边界（与历史深度设置的收敛语义一致）。
 *
 * 不使用 schema 的 `safeParse` 整体拒绝：单字段损坏不应把用户其余合法设置重置。
 */
export const parseStoredSubagentLimits = (
  raw: unknown,
  options?: { fallbackNestingDepth?: unknown },
): SubagentLimits => {
  const record =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : undefined;

  const maxActivePerRoot =
    readLimitNumber(record?.['maxActivePerRoot'], SUBAGENT_LIMITS_GUARDRAILS.maxActivePerRoot) ??
    readLimitNumber(record?.['maxRunningPerRoot'], SUBAGENT_LIMITS_GUARDRAILS.maxActivePerRoot) ??
    DEFAULT_SUBAGENT_LIMITS.maxActivePerRoot;
  const fallbackNestingDepth =
    readLimitNumber(options?.fallbackNestingDepth, SUBAGENT_LIMITS_GUARDRAILS.maxNestingDepth) ??
    DEFAULT_SUBAGENT_LIMITS.maxNestingDepth;
  const maxNestingDepth =
    readLimitNumber(record?.['maxNestingDepth'], SUBAGENT_LIMITS_GUARDRAILS.maxNestingDepth) ??
    fallbackNestingDepth;
  const maxActiveTeamExecutors =
    readLimitNumber(
      record?.['maxActiveTeamExecutors'],
      SUBAGENT_LIMITS_GUARDRAILS.maxActiveTeamExecutors,
    ) ?? DEFAULT_SUBAGENT_LIMITS.maxActiveTeamExecutors;

  return {
    maxActivePerRoot,
    maxNestingDepth,
    maxActiveTeamExecutors,
  };
};

export const resolveStoredDefaultThinkingMode = (
  rawDefaultThinking: unknown,
  mode: keyof DefaultThinkingSettings,
): DefaultThinkingSettings['chat'] => {
  const parsed = parseStoredDefaultThinking(rawDefaultThinking);
  return { ...parsed[mode] };
};

/** 在模型清单完备后套用已落库的选择；缺失/损坏的选择保持管理器当前状态。 */
export const applyStoredActiveSelection = (
  manager: InstanceType<typeof ProviderManagerImpl>,
  rawActiveSelection: unknown,
): void => {
  const active = parseStoredActiveSelection(rawActiveSelection);
  if (active) {
    manager.applyActiveSelection(active);
  }
};

const createProviderManager = async (
  rawProviders: unknown,
  rawActiveSelection: unknown,
  options: { syncModelsDev?: boolean } = {},
): Promise<InstanceType<typeof ProviderManagerImpl>> => {
  const providers = parseStoredProviders(rawProviders);
  // 不在构造期传 selection：落库只存用户覆写项，catalog 派生模型要等目录同步
  // 才补回；提前校验会把指向这些模型的选择误判为失效并静默回退（保存后读回即
  // 变成 fallback）。统一在模型清单补齐后再套用选择。
  const manager = providers ? new ProviderManagerImpl({ providers }) : new ProviderManagerImpl();

  if (options.syncModelsDev !== false) {
    await manager.syncFromModelsDev();
  }
  applyStoredActiveSelection(manager, rawActiveSelection);

  return manager;
};

/**
 * 与 ModelManager 的编辑项保持一致：只有这些字段的差异才算用户覆写。
 * 其余字段（label/价格/模态等）由 catalog 派生，落库时应丢弃，否则陈旧同步值会长期滞留。
 */
const USER_EDITABLE_MODEL_FIELDS = [
  'enabled',
  'contextWindowOverride',
  'autoCompactThresholdRatio',
  'autoCompactTargetRatio',
  'supportsTools',
  'supportsVision',
  'supportsThinking',
  'supportsImageGeneration',
  'supportsImageGeneration4K',
] as const;

const isModelEqualToCatalog = (catalogModel: AIModelConfig, userModel: AIModelConfig): boolean => {
  const catalogRecord = catalogModel as unknown as Record<string, unknown>;
  const userRecord = userModel as unknown as Record<string, unknown>;
  const hasNovelField = Object.entries(userRecord).some(
    ([key, value]) => value !== undefined && !(key in catalogRecord),
  );
  if (hasNovelField) {
    return false;
  }
  return USER_EDITABLE_MODEL_FIELDS.every(
    (field) => JSON.stringify(userRecord[field]) === JSON.stringify(catalogRecord[field]),
  );
};

/**
 * 落库只存覆盖项；完整清单由读取路径的 `mergeBuiltinModels` 以 catalog 为底重新派生。
 *
 * **「剔除与 catalog 一致的模型」只对读取时会被 catalog 补全的那个 provider 成立**：
 * `syncFromCatalog` 对每个内置 type 只处理**第一个**同 type 的 provider
 * （`Array.from(providerMap.values()).find((provider) => provider.type === type)`），
 * 其余同 type 的 provider——用户自建的 anthropic / openai 兼容渠道（如「kiro渠道」）——
 * 既不会参与目录合并，也拿不到任何补全。对它们做去重等于把模型**永久删掉**。
 *
 * 这条路径上尤其致命：导入上游模型时前端会把「本地同名模型」的元数据铺平进导入项
 * （`toUpstreamModelConfigs`），而那些元数据本身就源自 models.dev catalog，字段与
 * catalog 逐字相同 → `isModelEqualToCatalog` 判定为「冗余」→ 落库 0 个模型，而读取
 * 时又补不回来。现场表现就是「导入上游模型永远不成功，且没有任何报错」。
 *
 * 因此判据必须与 `syncFromCatalog` 的选择逻辑**逐字同口径**：同 type 只认第一个。
 */
const reduceProvidersToUserOverrides = (
  providers: AIProvider[],
  catalogProviders: AIProvider[],
): AIProvider[] => {
  // 与 syncFromCatalog 的 `find` 同口径：每个 type 只有第一个 provider 会被 catalog 补全。
  const catalogBackedTypes = new Set<ProviderType>();
  return providers.map((provider) => {
    const catalogProvider = catalogProviders.find((item) => item.type === provider.type);
    if (!catalogProvider) {
      return provider;
    }
    const isCatalogBacked = !catalogBackedTypes.has(provider.type);
    catalogBackedTypes.add(provider.type);
    if (!isCatalogBacked) {
      return provider;
    }
    const catalogModels = new Map(catalogProvider.defaultModels.map((model) => [model.id, model]));
    const overrides = provider.defaultModels.filter((model) => {
      const catalogModel = catalogModels.get(model.id);
      return !catalogModel || !isModelEqualToCatalog(catalogModel, model);
    });
    return { ...provider, defaultModels: overrides };
  });
};

export const materializeProviderConfig = (
  rawProviders: unknown,
  rawActiveSelection: unknown,
): Promise<{ providers: AIProvider[]; activeSelection: ActiveSelection }> =>
  createProviderManager(rawProviders, rawActiveSelection).then((manager) => {
    const config = manager.getConfig();

    return {
      providers: config.providers,
      activeSelection: config.active,
    };
  });

/** 落库专用：不合并 models.dev，避免把同步来的模型写回用户配置（对比读路径 {@link materializeProviderConfig}）。 */
export const materializeProviderConfigForStorage = async (
  rawProviders: unknown,
  rawActiveSelection: unknown,
): Promise<{ providers: AIProvider[]; activeSelection: ActiveSelection }> => {
  const manager = await createProviderManager(rawProviders, rawActiveSelection, {
    syncModelsDev: false,
  });
  const catalog = await createProviderManager(undefined, undefined);
  const config = manager.getConfig();

  return {
    providers: reduceProvidersToUserOverrides(config.providers, catalog.getConfig().providers),
    activeSelection: config.active,
  };
};

export const filterEnabledProviderConfig = ({
  providers,
  activeSelection,
}: {
  providers: AIProvider[];
  activeSelection: ActiveSelection;
}): {
  providers: AIProvider[];
  activeSelection: ActiveSelection;
} => {
  return {
    providers: providers
      .filter((provider) => provider.enabled)
      .map((provider) => ({
        ...provider,
        defaultModels: provider.defaultModels.filter((model) => model.enabled),
      }))
      .filter((provider) => provider.defaultModels.length > 0),
    activeSelection,
  };
};

export const getActiveChatProviderConfig = (
  rawProviders: unknown,
  rawActiveSelection: unknown,
): Promise<{ provider: AIProvider; modelId: string } | null> =>
  createProviderManager(rawProviders, rawActiveSelection)
    .then((manager) => {
      const { provider, model } = manager.getChatProviderConfig();
      return {
        provider,
        modelId: model.id,
      };
    })
    .catch(() => null);

export const getProviderConfigForSelection = (
  rawProviders: unknown,
  rawActiveSelection: unknown,
  selectionOverride?: { providerId?: string; modelId?: string },
  options: { fallbackToChat?: boolean } = {},
): Promise<{ provider: AIProvider; modelId: string } | null> =>
  createProviderManager(rawProviders, rawActiveSelection)
    .then((manager) => {
      const fallbackToChat = options.fallbackToChat !== false;
      if (!selectionOverride?.providerId || !selectionOverride.modelId) {
        if (!fallbackToChat) return null;
        const { provider, model } = manager.getChatProviderConfig();
        return { provider, modelId: model.id };
      }

      const config = manager.getConfig();
      const provider = config.providers.find(
        (item) => item.id === selectionOverride.providerId && item.enabled,
      );
      const model = provider?.defaultModels.find(
        (item) => item.id === selectionOverride.modelId && item.enabled,
      );
      if (!provider || !model) {
        if (!fallbackToChat) return null;
        const fallback = manager.getChatProviderConfig();
        return { provider: fallback.provider, modelId: fallback.model.id };
      }

      return { provider, modelId: model.id };
    })
    .catch(() => null);

export const getCompactionProviderConfig = (
  rawProviders: unknown,
  rawActiveSelection: unknown,
): Promise<{ provider: AIProvider; modelId: string } | null> =>
  createProviderManager(rawProviders, rawActiveSelection)
    .then((manager) => {
      const config = manager.getConfig();
      const selection = config.active.compaction;
      if (!selection) {
        return null;
      }

      const provider = config.providers.find(
        (item) => item.id === selection.providerId && item.enabled,
      );
      const model = provider?.defaultModels.find(
        (item) => item.id === selection.modelId && item.enabled,
      );
      if (!provider || !model) {
        return null;
      }

      return { provider, modelId: model.id };
    })
    .catch(() => null);

export const getFastProviderConfig = (
  rawProviders: unknown,
  rawActiveSelection: unknown,
): Promise<{ provider: AIProvider; modelId: string } | null> =>
  createProviderManager(rawProviders, rawActiveSelection)
    .then((manager) => {
      const active = manager.getConfig().active;
      if (!active?.fast?.providerId || !active?.fast?.modelId) {
        return null;
      }
      const { provider, model } = manager.getFastProviderConfig();
      return { provider, modelId: model.id };
    })
    .catch(() => null);

export const getImageProviderConfig = (
  rawProviders: unknown,
  rawActiveSelection: unknown,
): Promise<{
  provider: AIProvider;
  modelId: string;
  model: AIProvider['defaultModels'][number];
} | null> =>
  createProviderManager(rawProviders, rawActiveSelection)
    .then((manager) => {
      const config = manager.getConfig();
      const selection = config.active.image;
      if (!selection) {
        return null;
      }

      const provider = config.providers.find(
        (item) => item.id === selection.providerId && item.enabled,
      );
      const model = provider?.defaultModels.find(
        (item) =>
          item.id === selection.modelId && item.enabled && item.supportsImageGeneration === true,
      );
      if (!provider || !model) {
        return null;
      }

      return { provider, modelId: model.id, model };
    })
    .catch(() => null);
