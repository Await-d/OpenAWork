import type { ProviderPersistenceAdapter } from './persistence.js';

export type { ProviderPersistenceAdapter };

export type ProviderType =
  | 'anthropic'
  | 'openai'
  | 'deepseek'
  | 'gemini'
  | 'ollama'
  | 'openrouter'
  | 'qwen'
  | 'moonshot'
  | 'mimo'
  | 'mistral'
  | 'zhipu'
  | 'doubao'
  | 'groq'
  | 'siliconflow'
  | 'azure'
  | 'xai'
  | 'minimax'
  | 'baichuan'
  | 'hunyuan'
  | 'qianfan'
  | 'opencode-go'
  | 'openclaw'
  | 'custom';

export interface ThinkingConfig {
  enabled: boolean;
  budgetTokens?: number;
  mode?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
}

export interface RequestOverrides {
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  timeoutMs?: number;
  omitBodyKeys?: string[];
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
}

export interface OAuthConfig {
  enabled: boolean;
  clientId?: string;
  clientSecret?: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  revokeUrl?: string;
  scope?: string;
  audience?: string;
  usePkce?: boolean;
}

export type UpstreamProtocol = 'chat_completions' | 'responses' | 'anthropic_messages';

/**
 * 按模型 ID 前缀路由上游协议的规则（方案 C：全局规则 + Provider 覆盖）。
 *
 * - 匹配时模型 ID 与前缀都转为小写并做 `startsWith`；
 * - 同层内最长前缀优先，同长度按数组顺序；
 * - `enabled === false` 的规则跳过；
 * - 空前缀不参与匹配。
 */
export interface UpstreamPrefixRule {
  prefix: string;
  protocol: UpstreamProtocol;
  enabled: boolean;
}

export interface AIModelConfig {
  id: string;
  label: string;
  enabled: boolean;
  description?: string;
  family?: string;
  releaseDate?: string;
  lastUpdated?: string;
  openWeights?: boolean;
  knowledgeCutoff?: string;
  providerNpm?: string;
  providerApi?: string;
  experimental?: Record<string, unknown>;
  modelsDevOptions?: Record<string, unknown>;
  contextWindow?: number;
  contextWindowOverride?: number;
  maxOutputTokens?: number;
  autoCompactThresholdRatio?: number;
  autoCompactTargetRatio?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
  supportsImageGeneration?: boolean;
  /**
   * Set to `true` if this image-generation model is known to support 4K
   * resolutions (3840×2160 / 2160×3840) via the configured relay/provider.
   * When `false`, the gateway rejects 4K requests upfront and the UI hides
   * the 4K presets. When `undefined`, behavior falls back to the legacy
   * "best-effort" path (request is forwarded; relay decides).
   */
  supportsImageGeneration4K?: boolean;
  supportsAudioInput?: boolean;
  supportsVideoInput?: boolean;
  supportsAudioOutput?: boolean;
  supportsVideoGeneration?: boolean;
  supportsAttachments?: boolean;
  supportsStructuredOutput?: boolean;
  supportsTemperature?: boolean;
  supportsInterleavedReasoning?: boolean;
  reasoningContentField?: string;
  supportsThinking?: boolean;
  inputModalities?: string[];
  outputModalities?: string[];
  reasoningOptions?: Array<{
    type: string;
    values?: string[];
  }>;
  inputPricePerMillion?: number;
  outputPricePerMillion?: number;
  cacheReadPricePerMillion?: number;
  cacheWritePricePerMillion?: number;
  thinking?: ThinkingConfig;
  requestOverrides?: RequestOverrides;
}

export interface AIProvider {
  id: string;
  type: ProviderType;
  name: string;
  enabled: boolean;
  baseUrl: string;
  apiKey?: string;
  apiKeyEnv?: string;
  oauth?: OAuthConfig;
  openaiFastMode?: boolean;
  requestOverrides?: RequestOverrides;
  /** Override the auto-detected upstream protocol for this provider.
   *  When set, this takes priority over model-id and base-URL heuristics.
   *  - 'responses':     Use OpenAI Responses API (/v1/responses)
   *  - 'chat_completions': Use OpenAI Chat Completions API (/v1/chat/completions)
   *  - 'anthropic_messages': Use Anthropic native Messages API (/v1/messages)
   */
  upstreamProtocol?: UpstreamProtocol;
  /**
   * 该 Provider 的模型前缀协议覆盖规则。
   *
   * 优先级：显式 `upstreamProtocol` > 本字段（Provider 覆盖层）> 用户全局规则
   * > 内置插件 `resolve.protocol` > 通用启发式 > 默认 `chat_completions`。
   * Provider 覆盖层整层优先于全局层（不跨层比较前缀长度）。
   */
  upstreamPrefixRules?: UpstreamPrefixRule[];
  defaultModels: AIModelConfig[];
  createdAt: string;
  updatedAt: string;
}

export interface ActiveSelection {
  chat: {
    providerId: string;
    modelId: string;
  };
  fast: {
    providerId: string;
    modelId: string;
  };
  image?: {
    providerId: string;
    modelId: string;
  };
  compaction?: {
    providerId: string;
    modelId: string;
  };
}

export interface ProviderConfig {
  providers: AIProvider[];
  active: ActiveSelection;
}

export interface ProviderManager {
  listProviders(): AIProvider[];
  addProviderFromPreset(type: ProviderType, overrides?: Partial<AIProvider>): AIProvider;
  updateProvider(
    providerId: string,
    updates: Partial<Omit<AIProvider, 'id' | 'type' | 'defaultModels'>>,
  ): AIProvider;
  removeProvider(providerId: string): boolean;
  toggleProviderEnabled(providerId: string, enabled?: boolean): AIProvider;
  addModel(providerId: string, model: AIModelConfig): AIProvider;
  updateModel(providerId: string, modelId: string, updates: Partial<AIModelConfig>): AIProvider;
  removeModel(providerId: string, modelId: string): AIProvider;
  toggleModelEnabled(providerId: string, modelId: string, enabled?: boolean): AIProvider;
  setActiveChat(providerId: string, modelId: string): ActiveSelection;
  setActiveFast(providerId: string, modelId: string): ActiveSelection;
  applyActiveSelection(selection: ActiveSelection): ActiveSelection;
  getChatProviderConfig(): { provider: AIProvider; model: AIModelConfig };
  getFastProviderConfig(): { provider: AIProvider; model: AIModelConfig };
  syncBuiltinPresets(): AIProvider[];
  getConfig(): ProviderConfig;
  setPersistenceAdapter(adapter: ProviderPersistenceAdapter): void;
}
