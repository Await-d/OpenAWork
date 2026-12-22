/**
 * Sub2API 社区模型目录（Wei-Shaw/model-price-repo，LiteLLM 兼容格式）——
 * models.dev 的补充数据源：更新更及时，且带 `mode` / `supported_endpoints` /
 * `supported_output_modalities` 等生图判别字段。数据为扁平「模型名 → 元数据」表，
 * 通过 `litellm_provider` 映射回 OpenAWork 的 ProviderType。
 *
 * 只读取公开的 MIT 仓库，不访问任何第三方 Sub2API 部署的管理员接口。
 * 与 models-dev.ts 共用同一套韧性约定：单飞请求、10s 超时、本地缓存、周期刷新、
 * 失败不阻塞启动。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { createPlatformAdapter } from '@openAwork/platform-adapter';
import type { AIModelConfig, ProviderType } from './types.js';
import { normalizeOptionalTokenPrice } from './utils.js';

const DEFAULT_MODELS_URLS = [
  'https://raw.githubusercontent.com/Wei-Shaw/model-price-repo/main/model_prices_and_context_window.json',
  'https://cdn.jsdelivr.net/gh/Wei-Shaw/model-price-repo@main/model_prices_and_context_window.json',
] as const;
const REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const MAX_MODELS = 2_000;

const SUPPORTED_MODES: ReadonlySet<string> = new Set(['chat', 'responses', 'image_generation']);

/** litellm_provider → OpenAWork 内置平台。未命中的厂商直接跳过。 */
const LITELLM_PROVIDER_TO_TYPE: Readonly<Record<string, ProviderType>> = {
  openai: 'openai',
  'text-completion-openai': 'openai',
  anthropic: 'anthropic',
  azure: 'azure',
  azure_ai: 'azure',
  deepseek: 'deepseek',
  gemini: 'gemini',
  google: 'gemini',
  vertex_ai: 'gemini',
  'vertex_ai-language-models': 'gemini',
  moonshot: 'moonshot',
  minimax: 'minimax',
  mistral: 'mistral',
  groq: 'groq',
  xai: 'xai',
  zai: 'zhipu',
  zhipu: 'zhipu',
  volcengine: 'doubao',
  doubao: 'doubao',
  qwen: 'qwen',
  dashscope: 'qwen',
  siliconflow: 'siliconflow',
  baichuan: 'baichuan',
  hunyuan: 'hunyuan',
  qianfan: 'qianfan',
  openrouter: 'openrouter',
};

/** 上游目录偶尔带厂商前缀/点号命名空间，剥掉以便与本地的模型 id 对齐。 */
const MODEL_ID_PREFIXES = [
  'anthropic.',
  'amazon.',
  'openai/',
  'azure/',
  'vertex_ai/',
  'bedrock/',
  'google/',
  'gemini/',
  'xai/',
  'deepseek/',
  'moonshot/',
  'minimax/',
  'zai/',
  'zhipu/',
  'volcengine/',
  'openrouter/',
] as const;

export interface Sub2ApiModelEntry {
  mode?: unknown;
  litellm_provider?: unknown;
  max_input_tokens?: unknown;
  max_output_tokens?: unknown;
  input_cost_per_token?: unknown;
  output_cost_per_token?: unknown;
  cache_read_input_token_cost?: unknown;
  cache_creation_input_token_cost?: unknown;
  supports_function_calling?: unknown;
  supports_vision?: unknown;
  supports_reasoning?: unknown;
  supports_pdf_input?: unknown;
  supports_response_schema?: unknown;
  supports_temperature?: unknown;
  reasoning_effort_levels?: unknown;
  supported_modalities?: unknown;
  supported_output_modalities?: unknown;
  supported_endpoints?: unknown;
  deprecation_date?: unknown;
  [key: string]: unknown;
}

export type Sub2ApiModelsData = Record<string, Sub2ApiModelEntry>;

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const strings = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
  return strings.length > 0 ? strings : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asPositiveInteger(value: unknown): number | undefined {
  const number = asFiniteNumber(value);
  if (number === undefined || number <= 0) {
    return undefined;
  }
  return Math.trunc(number);
}

function pricePerMillion(value: unknown): number | undefined {
  const perToken = asFiniteNumber(value);
  if (perToken === undefined || perToken < 0) {
    return undefined;
  }
  // 先乘 1e6 再收掉二进制浮点尾巴（0.0000004 * 1e6 → 0.399999…）
  return normalizeOptionalTokenPrice(Number((perToken * 1_000_000).toPrecision(12)));
}

function readMode(entry: Sub2ApiModelEntry): string | undefined {
  return typeof entry.mode === 'string' ? entry.mode.trim().toLowerCase() : undefined;
}

export function normalizeSub2ApiModelId(rawModelId: string): string {
  const trimmed = rawModelId.trim();
  const lower = trimmed.toLowerCase();
  for (const prefix of MODEL_ID_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return trimmed.slice(prefix.length).trim();
    }
  }
  return trimmed;
}

export function resolveSub2ApiProviderType(entry: Sub2ApiModelEntry): ProviderType | undefined {
  if (typeof entry.litellm_provider !== 'string') {
    return undefined;
  }
  return LITELLM_PROVIDER_TO_TYPE[entry.litellm_provider.trim().toLowerCase()];
}

/** 仅保留对话 / Responses / 生图模型，跳过 embedding、音频、realtime 等。 */
export function isSupportedSub2ApiMode(entry: Sub2ApiModelEntry): boolean {
  const mode = readMode(entry);
  return mode !== undefined && SUPPORTED_MODES.has(mode);
}

/** `deprecation_date` 已过期的条目不作为新模型补进目录（已有条目仍可回填字段）。 */
export function isDeprecatedSub2ApiEntry(entry: Sub2ApiModelEntry, nowMs = Date.now()): boolean {
  if (typeof entry.deprecation_date !== 'string') {
    return false;
  }
  const timestamp = Date.parse(entry.deprecation_date);
  return Number.isFinite(timestamp) && timestamp <= nowMs;
}

export function isSub2ApiImageGenerationEntry(entry: Sub2ApiModelEntry): boolean {
  if (readMode(entry) === 'image_generation') {
    return true;
  }
  const endpoints = asStringArray(entry.supported_endpoints);
  if (
    endpoints?.some(
      (endpoint) => endpoint.includes('/images/generations') || endpoint.includes('/images/edits'),
    )
  ) {
    return true;
  }
  return asStringArray(entry.supported_output_modalities)?.includes('image') ?? false;
}

/**
 * 把单条 LiteLLM 风格条目映射为 AIModelConfig。仅映射有明确依据的字段，
 * 缺失的绝不臆造（保持 undefined，让上层合并逻辑回退）。
 */
export function mapSub2ApiModel(
  rawModelId: string,
  entry: Sub2ApiModelEntry,
): AIModelConfig | undefined {
  const id = normalizeSub2ApiModelId(rawModelId);
  if (id.length === 0) {
    return undefined;
  }
  const mode = readMode(entry);
  if (mode !== undefined && !SUPPORTED_MODES.has(mode)) {
    return undefined;
  }

  const inputModalities = asStringArray(entry.supported_modalities);
  const outputModalities =
    asStringArray(entry.supported_output_modalities) ??
    (mode === 'image_generation' ? ['image'] : undefined);
  const supportsImageGeneration = isSub2ApiImageGenerationEntry(entry);

  const model: AIModelConfig = {
    id,
    label: id,
    enabled: true,
    supportsImageGeneration,
  };

  const contextWindow = asPositiveInteger(entry.max_input_tokens);
  if (contextWindow !== undefined) model.contextWindow = contextWindow;
  const maxOutputTokens = asPositiveInteger(entry.max_output_tokens);
  if (maxOutputTokens !== undefined) model.maxOutputTokens = maxOutputTokens;

  const supportsTools = asBoolean(entry.supports_function_calling);
  if (supportsTools !== undefined) model.supportsTools = supportsTools;

  const supportsVision =
    asBoolean(entry.supports_vision) ?? (inputModalities?.includes('image') ? true : undefined);
  if (supportsVision !== undefined) model.supportsVision = supportsVision;

  const supportsThinking = asBoolean(entry.supports_reasoning);
  if (supportsThinking !== undefined) model.supportsThinking = supportsThinking;

  const supportsAttachments = asBoolean(entry.supports_pdf_input);
  if (supportsAttachments !== undefined) model.supportsAttachments = supportsAttachments;

  const supportsStructuredOutput = asBoolean(entry.supports_response_schema);
  if (supportsStructuredOutput !== undefined) {
    model.supportsStructuredOutput = supportsStructuredOutput;
  }

  const supportsTemperature = asBoolean(entry.supports_temperature);
  if (supportsTemperature !== undefined) model.supportsTemperature = supportsTemperature;

  if (inputModalities !== undefined) {
    model.inputModalities = inputModalities;
    if (inputModalities.includes('audio')) model.supportsAudioInput = true;
    if (inputModalities.includes('video')) model.supportsVideoInput = true;
  }
  if (outputModalities !== undefined) {
    model.outputModalities = outputModalities;
    if (outputModalities.includes('audio')) model.supportsAudioOutput = true;
    if (outputModalities.includes('video')) model.supportsVideoGeneration = true;
  }

  const reasoningEffortLevels = asStringArray(entry.reasoning_effort_levels);
  if (reasoningEffortLevels !== undefined) {
    model.reasoningOptions = [{ type: 'effort', values: reasoningEffortLevels }];
  }

  const inputPrice = pricePerMillion(entry.input_cost_per_token);
  if (inputPrice !== undefined) model.inputPricePerMillion = inputPrice;
  const outputPrice = pricePerMillion(entry.output_cost_per_token);
  if (outputPrice !== undefined) model.outputPricePerMillion = outputPrice;
  const cacheReadPrice = pricePerMillion(entry.cache_read_input_token_cost);
  if (cacheReadPrice !== undefined) model.cacheReadPricePerMillion = cacheReadPrice;
  const cacheWritePrice = pricePerMillion(entry.cache_creation_input_token_cost);
  if (cacheWritePrice !== undefined) model.cacheWritePricePerMillion = cacheWritePrice;

  return model;
}

/**
 * 把整份 Sub2API 目录按 OpenAWork ProviderType 分组。
 * 用于给内置目录补充新模型；只保留可映射的厂商与受支持模式。
 */
export function mapSub2ApiModelsByProvider(
  data: Sub2ApiModelsData,
): Partial<Record<ProviderType, AIModelConfig[]>> {
  const grouped = new Map<ProviderType, AIModelConfig[]>();
  const seen = new Map<ProviderType, Set<string>>();
  let total = 0;

  for (const [rawModelId, entry] of Object.entries(data)) {
    if (total >= MAX_MODELS) {
      break;
    }
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    if (!isSupportedSub2ApiMode(entry) || isDeprecatedSub2ApiEntry(entry)) {
      continue;
    }
    const providerType = resolveSub2ApiProviderType(entry);
    if (!providerType) {
      continue;
    }
    const model = mapSub2ApiModel(rawModelId, entry);
    if (!model) {
      continue;
    }
    const providerSeen = seen.get(providerType) ?? new Set<string>();
    const key = model.id.toLowerCase();
    if (providerSeen.has(key)) {
      continue;
    }
    providerSeen.add(key);
    seen.set(providerType, providerSeen);
    const list = grouped.get(providerType) ?? [];
    list.push(model);
    grouped.set(providerType, list);
    total += 1;
  }

  return Object.fromEntries(grouped);
}

function resolveModelsUrls(): readonly string[] {
  const override = globalThis.process?.env?.['OPENAWORK_SUB2API_MODELS_URL']?.trim();
  return override && override.length > 0 ? [override] : DEFAULT_MODELS_URLS;
}

function getCacheFilePath(): string {
  const adapter = createPlatformAdapter();
  return path.join(adapter.getDataDir(), 'models-sub2api.json');
}

let _cache: Sub2ApiModelsData | null = null;
let _timer: ReturnType<typeof setInterval> | null = null;
let _inFlightFetch: Promise<Sub2ApiModelsData> | null = null;

async function readLocalCache(): Promise<Sub2ApiModelsData | null> {
  try {
    const filePath = getCacheFilePath();
    if (!existsSync(filePath)) return null;
    const raw = await readFile(filePath, 'utf-8');
    return JSON.parse(raw) as Sub2ApiModelsData;
  } catch {
    return null;
  }
}

async function writeLocalCache(data: Sub2ApiModelsData): Promise<void> {
  try {
    const filePath = getCacheFilePath();
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, JSON.stringify(data), 'utf-8');
  } catch (err) {
    console.warn('[sub2api-models] failed to write local cache', err);
  }
}

function isValidModelsPayload(value: unknown): value is Sub2ApiModelsData {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function fetchData(): Promise<Sub2ApiModelsData> {
  let lastError: unknown;
  for (const url of resolveModelsUrls()) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(10_000),
        headers: { 'User-Agent': 'OpenAWork/1.0' },
      });
      if (!res.ok) {
        throw new Error(`sub2api models fetch failed: ${res.status}`);
      }
      const payload = (await res.json()) as unknown;
      if (!isValidModelsPayload(payload)) {
        throw new Error('sub2api models payload is not an object');
      }
      return payload;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('sub2api models fetch failed');
}

async function fetchAndCache(): Promise<Sub2ApiModelsData> {
  if (_inFlightFetch) return _inFlightFetch;
  _inFlightFetch = (async () => {
    try {
      const data = await fetchData();
      _cache = data;
      await writeLocalCache(data);
      return data;
    } finally {
      _inFlightFetch = null;
    }
  })();
  return _inFlightFetch;
}

/** 后台定时刷新用：失败只 warn，不抛出。 */
export async function refresh(): Promise<void> {
  try {
    await fetchAndCache();
  } catch (err) {
    console.warn('[sub2api-models] refresh failed', err);
  }
}

/** 用户手动「同步模型目录」用：失败必须上抛，避免把旧缓存误报为成功。 */
export async function refreshOrThrow(): Promise<Sub2ApiModelsData> {
  return fetchAndCache();
}

export async function get(): Promise<Sub2ApiModelsData> {
  if (_cache) return _cache;
  const local = await readLocalCache();
  if (local) {
    _cache = local;
    return _cache;
  }
  try {
    return await fetchAndCache();
  } catch {
    _cache = {};
  }
  return _cache;
}

export function getSync(): Sub2ApiModelsData | null {
  return _cache;
}

export function startPeriodicRefresh(): void {
  if (_timer) return;
  void get();
  _timer = setInterval(() => {
    void refresh();
  }, REFRESH_INTERVAL_MS);
  if (typeof _timer === 'object' && _timer !== null && 'unref' in _timer) {
    _timer.unref();
  }
}

export function stopPeriodicRefresh(): void {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
  }
}
