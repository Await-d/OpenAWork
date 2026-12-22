/**
 * 移动端 Provider 网关能力适配层。
 *
 * 负责调用 `createSettingsClient` 暴露的连通性自测 / 模型目录同步 / 上游模型拉取 /
 * Fast 模式 / 模型上下文覆盖接口，并把网关返回的自由 JSON 收敛为移动端可渲染的
 * 结构化结果。所有请求都在缺 token / 缺网关地址时优雅降级为结构化失败，不抛异常。
 */

import { createSettingsClient } from '@openAwork/web-client';
import type { ActiveSelection, AIProvider } from '@openAwork/agent-core';
import {
  MOBILE_DEFAULT_IMAGE_PROVIDER_ID,
  MOBILE_DEFAULT_MODEL_ID_BY_PROVIDER,
  MOBILE_IMAGE_MODEL_ID_BY_PROVIDER,
  MOBILE_PROVIDER_PRESETS,
  type MobileProviderPreset,
} from './providerPresets';

export const MAX_CONTEXT_WINDOW_OVERRIDE = 10_000_000;

export type ProviderTestStatus =
  'ok' | 'auth_error' | 'rate_limited' | 'timeout' | 'not_found' | 'error';

export type UpstreamModelsStatus =
  'ok' | 'auth_error' | 'rate_limited' | 'timeout' | 'not_found' | 'unsupported' | 'error';

export interface ProviderTestSummary {
  ok: boolean;
  status: ProviderTestStatus;
  message: string;
  latencyMs?: number;
  protocol?: string;
  baseUrl?: string;
  outputTokens?: number;
}

export interface SyncCatalogSummary {
  ok: boolean;
  providerCount?: number;
  modelCount?: number;
  removedModels?: number;
  message?: string;
}

export interface UpstreamModelSummary {
  id: string;
  label: string;
  ownedBy?: string;
}

export interface UpstreamModelsSummary {
  ok: boolean;
  status: UpstreamModelsStatus;
  message: string;
  models: UpstreamModelSummary[];
  count: number;
  providerId?: string;
  protocol?: string;
  baseUrl?: string;
  latencyMs?: number;
}

export interface FastModeUpdateSummary {
  ok: boolean;
  providerId: string;
  openaiFastMode: boolean;
  message?: string;
}

export interface ModelContextUpdateSummary {
  ok: boolean;
  providerId: string;
  modelId: string;
  contextWindowOverride: number | null;
  message?: string;
}

export interface ContextWindowValidationResult {
  valid: boolean;
  value: number | null;
  message?: string;
}

export interface DiscoveredProviderSummary {
  id: string;
  name: string;
  api?: string;
  modelCount: number;
  sampleModels?: Array<{ id: string; name: string }>;
}

export interface DiscoverProvidersSummary {
  ok: boolean;
  providers: DiscoveredProviderSummary[];
  message?: string;
}

export interface ImportProviderSummary {
  ok: boolean;
  importedProviderId?: string;
  importedProviderName?: string;
  providerCount?: number;
  message?: string;
}

export type CompactionStrategy = 'tail_keep' | 'full_replace';

export interface CompactionPolicy {
  auto: boolean;
  prune: boolean;
  recentMessagesKept: number;
  buffer?: string | number;
  strategy?: CompactionStrategy;
}

export const DEFAULT_COMPACTION_POLICY: CompactionPolicy = {
  auto: true,
  prune: true,
  recentMessagesKept: 6,
};

export interface CompactionSettingsSummary {
  ok: boolean;
  settings: CompactionPolicy;
  message?: string;
}

export interface CompactionBufferValidationResult {
  valid: boolean;
  value: string | number | undefined;
  message?: string;
}

export interface RecentMessagesKeptValidationResult {
  valid: boolean;
  value: number | null;
  message?: string;
}

export interface CompactionPolicyValidationResult {
  valid: boolean;
  value: CompactionPolicy | null;
  message?: string;
}

const COMPACTION_BUFFER_INVALID_MESSAGE =
  '压缩预留余量需为正整数 token 数，或 0 到 100% 之间的百分比。';
const RECENT_MESSAGES_KEPT_INVALID_MESSAGE = '近期原文保留条数需为不小于 0 的整数。';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readNonNegativeNumber(value: unknown): number | undefined {
  const parsed = readFiniteNumber(value);
  return parsed !== undefined && parsed >= 0 ? parsed : undefined;
}

function readNonNegativeInteger(value: unknown): number | undefined {
  const parsed = readFiniteNumber(value);
  return parsed !== undefined && Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function toErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message.length > 0) return message;
  }
  return fallback;
}

function isValidContextOverride(value: number | null): boolean {
  if (value === null) return true;
  return Number.isInteger(value) && value > 0 && value <= MAX_CONTEXT_WINDOW_OVERRIDE;
}

/** 解析模型上下文窗口覆盖输入：空字符串 = null（清除覆盖），否则必须是正整数。 */
export function validateContextWindowInput(input: string): ContextWindowValidationResult {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return { valid: true, value: null };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      valid: false,
      value: null,
      message: `上下文窗口需为正整数（留空表示清除覆盖）`,
    };
  }
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value <= 0 || value > MAX_CONTEXT_WINDOW_OVERRIDE) {
    return {
      valid: false,
      value: null,
      message: `上下文窗口需在 1–${MAX_CONTEXT_WINDOW_OVERRIDE} 之间`,
    };
  }
  return { valid: true, value };
}

const PROVIDER_TEST_STATUSES: readonly ProviderTestStatus[] = [
  'ok',
  'auth_error',
  'rate_limited',
  'timeout',
  'not_found',
  'error',
];

function normalizeProviderTestStatus(value: unknown, ok: boolean): ProviderTestStatus {
  if (typeof value === 'string' && PROVIDER_TEST_STATUSES.includes(value as ProviderTestStatus)) {
    return value as ProviderTestStatus;
  }
  return ok ? 'ok' : 'error';
}

export function parseProviderTestResult(raw: unknown): ProviderTestSummary {
  const root = asRecord(raw);
  if (!root) {
    return {
      ok: false,
      status: 'error',
      message: '网关返回了无效的连通性检测结果',
    };
  }
  const ok = root['ok'] === true;
  const status = normalizeProviderTestStatus(root['status'], ok);
  const message = readNonEmptyString(root['message']) ?? (ok ? '连接正常' : '检测失败');
  const latencyMs = readNonNegativeNumber(root['latencyMs']);
  const protocol = readNonEmptyString(root['protocol']);
  const baseUrl = readNonEmptyString(root['baseUrl']);
  const outputTokens = readNonNegativeNumber(root['outputTokens']);
  return {
    ok,
    status,
    message,
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...(protocol !== undefined ? { protocol } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  };
}

export function parseSyncCatalogResult(raw: unknown): SyncCatalogSummary {
  const root = asRecord(raw);
  if (!root) {
    return { ok: false, message: '网关返回了无效的模型目录同步结果' };
  }
  const ok = root['ok'] === true;
  const providerCount = readNonNegativeNumber(root['providerCount']);
  const modelCount = readNonNegativeNumber(root['modelCount']);
  const removedModels = readNonNegativeNumber(root['removedModels']);
  const message = readNonEmptyString(root['message']) ?? (ok ? undefined : '同步模型目录失败');
  return {
    ok,
    ...(providerCount !== undefined ? { providerCount } : {}),
    ...(modelCount !== undefined ? { modelCount } : {}),
    ...(removedModels !== undefined ? { removedModels } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

function parseSampleModels(raw: unknown): Array<{ id: string; name: string }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const samples: Array<{ id: string; name: string }> = [];
  for (const entry of raw) {
    if (samples.length >= 5) break;
    const record = asRecord(entry);
    if (!record) continue;
    const id = readNonEmptyString(record['id']);
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    samples.push({ id, name: readNonEmptyString(record['name']) ?? id });
  }
  return samples.length > 0 ? samples : undefined;
}

/** 解析 models.dev 可发现平台列表；跳过脏条目并按 id 去重。 */
export function parseDiscoverProvidersResult(raw: unknown): DiscoverProvidersSummary {
  const root = asRecord(raw);
  if (!root) {
    return { ok: false, providers: [], message: '网关返回了无效的平台发现结果' };
  }
  const rootMessage = readNonEmptyString(root['message']);
  const providersRaw = root['providers'];
  if (!Array.isArray(providersRaw)) {
    return {
      ok: false,
      providers: [],
      message: rootMessage ?? '网关返回了无效的平台发现结果',
    };
  }
  const seen = new Set<string>();
  const providers: DiscoveredProviderSummary[] = [];
  for (const entry of providersRaw) {
    const record = asRecord(entry);
    if (!record) continue;
    const id = readNonEmptyString(record['id']);
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const name = readNonEmptyString(record['name']) ?? id;
    const api = readNonEmptyString(record['api']);
    const modelCount = readNonNegativeInteger(record['modelCount']) ?? 0;
    const sampleModels = parseSampleModels(record['sampleModels']);
    providers.push({
      id,
      name,
      ...(api !== undefined ? { api } : {}),
      modelCount,
      ...(sampleModels !== undefined ? { sampleModels } : {}),
    });
  }
  return {
    ok: true,
    providers,
    ...(rootMessage !== undefined ? { message: rootMessage } : {}),
  };
}

/** 解析从 models.dev 导入平台后的 provider / providers 响应。 */
export function parseImportProviderResult(
  raw: unknown,
  fallbackProviderId?: string,
): ImportProviderSummary {
  const root = asRecord(raw);
  const fallbackId = readNonEmptyString(fallbackProviderId);
  if (!root) {
    return {
      ok: false,
      ...(fallbackId ? { importedProviderId: fallbackId } : {}),
      message: '网关返回了无效的平台导入结果',
    };
  }
  const rootMessage = readNonEmptyString(root['message']);
  if (root['ok'] === false) {
    return {
      ok: false,
      ...(fallbackId ? { importedProviderId: fallbackId } : {}),
      message: rootMessage ?? '导入平台失败',
    };
  }
  const providerRecord = asRecord(root['provider']);
  const providerId = readNonEmptyString(providerRecord?.['id']) ?? fallbackId;
  const providerName = readNonEmptyString(providerRecord?.['name']);
  const providersRaw = root['providers'];
  const providerCount = Array.isArray(providersRaw) ? providersRaw.length : undefined;
  const ok = providerRecord !== null || root['ok'] === true;
  if (!ok) {
    return {
      ok: false,
      ...(providerId ? { importedProviderId: providerId } : {}),
      message: rootMessage ?? '网关返回了无效的平台导入结果',
    };
  }
  return {
    ok: true,
    ...(providerId ? { importedProviderId: providerId } : {}),
    ...(providerName ? { importedProviderName: providerName } : {}),
    ...(providerCount !== undefined ? { providerCount } : {}),
    ...(rootMessage ? { message: rootMessage } : {}),
  };
}

const COMPACTION_STRATEGIES: readonly CompactionStrategy[] = ['tail_keep', 'full_replace'];

function normalizeCompactionStrategy(value: unknown): CompactionStrategy | undefined {
  return typeof value === 'string' && COMPACTION_STRATEGIES.includes(value as CompactionStrategy)
    ? (value as CompactionStrategy)
    : undefined;
}

function normalizeCompactionBuffer(value: unknown): string | number | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && Number.isSafeInteger(value) ? value : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const match = /^(\d{1,3}(?:\.\d+)?)%$/.exec(trimmed);
  if (!match) return undefined;
  const percent = Number(match[1]);
  return Number.isFinite(percent) && percent > 0 && percent < 100 ? trimmed : undefined;
}

/** 将任意原始压缩设置按 Web 默认值合并，并清理非法字段/旧 reserved。 */
export function normalizeCompactionPolicy(raw: unknown): CompactionPolicy {
  const record = asRecord(raw);
  const auto =
    typeof record?.['auto'] === 'boolean' ? record['auto'] : DEFAULT_COMPACTION_POLICY.auto;
  const prune =
    typeof record?.['prune'] === 'boolean' ? record['prune'] : DEFAULT_COMPACTION_POLICY.prune;
  const recentMessagesKept =
    readNonNegativeInteger(record?.['recentMessagesKept']) ??
    DEFAULT_COMPACTION_POLICY.recentMessagesKept;
  let buffer = normalizeCompactionBuffer(record?.['buffer']);
  if (buffer === undefined) {
    const reserved = readNonNegativeInteger(record?.['reserved']);
    if (reserved !== undefined && reserved > 0) {
      buffer = reserved;
    }
  }
  const strategy = normalizeCompactionStrategy(record?.['strategy']);
  return {
    auto,
    prune,
    recentMessagesKept,
    ...(buffer !== undefined ? { buffer } : {}),
    ...(strategy !== undefined ? { strategy } : {}),
  };
}

/** 解析 GET/PUT /settings/compaction 响应；支持 `{ settings }` 与直接设置对象。 */
export function parseCompactionSettingsResponse(raw: unknown): CompactionSettingsSummary {
  const root = asRecord(raw);
  if (!root) {
    return {
      ok: false,
      settings: { ...DEFAULT_COMPACTION_POLICY },
      message: '网关返回了无效的会话压缩设置',
    };
  }
  const settingsRecord = asRecord(root['settings']);
  if (settingsRecord) {
    return { ok: true, settings: normalizeCompactionPolicy(settingsRecord) };
  }
  const hasPolicyField = [
    'auto',
    'prune',
    'recentMessagesKept',
    'buffer',
    'reserved',
    'strategy',
  ].some((key) => key in root);
  if (hasPolicyField) {
    return { ok: true, settings: normalizeCompactionPolicy(root) };
  }
  return {
    ok: false,
    settings: { ...DEFAULT_COMPACTION_POLICY },
    message: readNonEmptyString(root['message']) ?? '网关返回了无效的会话压缩设置',
  };
}

/** 校验压缩预留余量输入：空 = 省略，允许正整数 token 或 0–100% 之间的百分比。 */
export function validateCompactionBufferInput(input: string): CompactionBufferValidationResult {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return { valid: true, value: undefined };
  }
  if (/^\d+$/.test(trimmed)) {
    const value = Number(trimmed);
    if (Number.isSafeInteger(value) && value > 0) {
      return { valid: true, value };
    }
    return { valid: false, value: undefined, message: COMPACTION_BUFFER_INVALID_MESSAGE };
  }
  const normalized = normalizeCompactionBuffer(trimmed);
  if (typeof normalized === 'string') {
    return { valid: true, value: normalized };
  }
  return { valid: false, value: undefined, message: COMPACTION_BUFFER_INVALID_MESSAGE };
}

/** 校验「近期原文保留条数」输入：必须为 >= 0 的整数。 */
export function validateRecentMessagesKeptInput(input: string): RecentMessagesKeptValidationResult {
  const trimmed = input.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { valid: false, value: null, message: RECENT_MESSAGES_KEPT_INVALID_MESSAGE };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) {
    return { valid: false, value: null, message: RECENT_MESSAGES_KEPT_INVALID_MESSAGE };
  }
  return { valid: true, value };
}

/** 校验完整压缩策略并构造保存 payload（仅保留网关接受的字段，忽略旧 reserved）。 */
export function validateCompactionPolicy(policy: unknown): CompactionPolicyValidationResult {
  const record = asRecord(policy);
  if (!record) {
    return { valid: false, value: null, message: '会话压缩设置无效。' };
  }
  const auto = record['auto'];
  const prune = record['prune'];
  if (typeof auto !== 'boolean' || typeof prune !== 'boolean') {
    return { valid: false, value: null, message: '压缩开关配置无效。' };
  }
  const recentMessagesKept = record['recentMessagesKept'];
  if (
    typeof recentMessagesKept !== 'number' ||
    !Number.isInteger(recentMessagesKept) ||
    recentMessagesKept < 0 ||
    !Number.isSafeInteger(recentMessagesKept)
  ) {
    return { valid: false, value: null, message: RECENT_MESSAGES_KEPT_INVALID_MESSAGE };
  }
  let buffer: string | number | undefined;
  if (record['buffer'] !== undefined) {
    buffer = normalizeCompactionBuffer(record['buffer']);
    if (buffer === undefined) {
      return { valid: false, value: null, message: COMPACTION_BUFFER_INVALID_MESSAGE };
    }
  }
  let strategy: CompactionStrategy | undefined;
  if (record['strategy'] !== undefined) {
    strategy = normalizeCompactionStrategy(record['strategy']);
    if (strategy === undefined) {
      return { valid: false, value: null, message: '会话压缩策略无效。' };
    }
  }
  return {
    valid: true,
    value: {
      auto,
      prune,
      recentMessagesKept,
      ...(buffer !== undefined ? { buffer } : {}),
      ...(strategy !== undefined ? { strategy } : {}),
    },
  };
}

const UPSTREAM_MODELS_STATUSES: readonly UpstreamModelsStatus[] = [
  'ok',
  'auth_error',
  'rate_limited',
  'timeout',
  'not_found',
  'unsupported',
  'error',
];

function normalizeUpstreamModelsStatus(value: unknown, ok: boolean): UpstreamModelsStatus {
  if (
    typeof value === 'string' &&
    UPSTREAM_MODELS_STATUSES.includes(value as UpstreamModelsStatus)
  ) {
    return value as UpstreamModelsStatus;
  }
  return ok ? 'ok' : 'error';
}

function parseUpstreamModels(modelsRaw: unknown): UpstreamModelSummary[] {
  if (!Array.isArray(modelsRaw)) return [];
  const seen = new Set<string>();
  const models: UpstreamModelSummary[] = [];
  for (const entry of modelsRaw) {
    let id: string | undefined;
    let label: string | undefined;
    let ownedBy: string | undefined;
    if (typeof entry === 'string') {
      id = readNonEmptyString(entry);
    } else {
      const record = asRecord(entry);
      if (!record) continue;
      id = readNonEmptyString(record['id']);
      label = readNonEmptyString(record['label']) ?? readNonEmptyString(record['name']);
      ownedBy = readNonEmptyString(record['ownedBy']);
    }
    if (!id) continue;
    const dedupeKey = id.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    models.push({
      id,
      label: label ?? id,
      ...(ownedBy !== undefined ? { ownedBy } : {}),
    });
  }
  return models;
}

export function parseUpstreamModelsResult(
  raw: unknown,
  fallbackProviderId?: string,
): UpstreamModelsSummary {
  const root = asRecord(raw);
  if (!root) {
    return {
      ok: false,
      status: 'error',
      message: '网关返回了无效的上游模型列表结果',
      models: [],
      count: 0,
      ...(fallbackProviderId ? { providerId: fallbackProviderId } : {}),
    };
  }
  const ok = root['ok'] === true;
  const status = normalizeUpstreamModelsStatus(root['status'], ok);
  const models = parseUpstreamModels(root['models']);
  const message =
    readNonEmptyString(root['message']) ?? (ok ? '已拉取上游模型。' : '拉取上游模型列表失败');
  const providerId = readNonEmptyString(root['providerId']) ?? fallbackProviderId;
  const protocol = readNonEmptyString(root['protocol']);
  const baseUrl = readNonEmptyString(root['baseUrl']);
  const latencyMs = readNonNegativeNumber(root['latencyMs']);
  return {
    ok,
    status,
    message,
    models,
    count: models.length,
    ...(providerId ? { providerId } : {}),
    ...(protocol !== undefined ? { protocol } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(latencyMs !== undefined ? { latencyMs } : {}),
  };
}

export function parseFastModeResult(
  raw: unknown,
  fallback: { providerId: string; openaiFastMode: boolean },
): FastModeUpdateSummary {
  const root = asRecord(raw);
  if (!root) {
    return {
      ok: false,
      providerId: fallback.providerId,
      openaiFastMode: fallback.openaiFastMode,
      message: '网关返回了无效的 Fast 模式结果',
    };
  }
  const ok = root['ok'] === true;
  const providerId = readNonEmptyString(root['providerId']) ?? fallback.providerId;
  const openaiFastMode =
    typeof root['openaiFastMode'] === 'boolean' ? root['openaiFastMode'] : fallback.openaiFastMode;
  const message =
    readNonEmptyString(root['message']) ??
    readNonEmptyString(root['error']) ??
    (ok ? undefined : '切换 Fast 模式失败');
  return {
    ok,
    providerId,
    openaiFastMode,
    ...(message !== undefined ? { message } : {}),
  };
}

export function parseModelContextResult(
  raw: unknown,
  fallback: { providerId: string; modelId: string; contextWindowOverride: number | null },
): ModelContextUpdateSummary {
  const root = asRecord(raw);
  if (!root) {
    return {
      ok: false,
      providerId: fallback.providerId,
      modelId: fallback.modelId,
      contextWindowOverride: fallback.contextWindowOverride,
      message: '网关返回了无效的上下文覆盖结果',
    };
  }
  const ok = root['ok'] === true;
  const providerId = readNonEmptyString(root['providerId']) ?? fallback.providerId;
  const modelId = readNonEmptyString(root['modelId']) ?? fallback.modelId;
  const rawOverride = root['contextWindowOverride'];
  const contextWindowOverride =
    rawOverride === null
      ? null
      : typeof rawOverride === 'number' && isValidContextOverride(rawOverride)
        ? rawOverride
        : fallback.contextWindowOverride;
  const message =
    readNonEmptyString(root['message']) ??
    readNonEmptyString(root['error']) ??
    (ok ? undefined : '保存上下文覆盖失败');
  return {
    ok,
    providerId,
    modelId,
    contextWindowOverride,
    ...(message !== undefined ? { message } : {}),
  };
}

/**
 * 从 GET /settings/providers 载荷中读取 OpenAI Provider 的 fast mode 状态。
 * 未找到 OpenAI provider 时返回 null（表示网关尚未物化默认配置或返回异常）。
 */
export function extractOpenAiFastMode(payload: unknown): boolean | null {
  const root = asRecord(payload);
  if (!root) return null;
  const providersRaw = root['providers'];
  if (!Array.isArray(providersRaw)) return null;
  const records = providersRaw
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== null);
  const openaiProvider =
    records.find((record) => record['id'] === 'openai') ??
    records.find((record) => record['type'] === 'openai');
  if (!openaiProvider) return null;
  return openaiProvider['openaiFastMode'] === true;
}

type GatewayActionContext = {
  gatewayUrl: string | null | undefined;
  token: string | null | undefined;
};

function resolveGatewayContext(context: GatewayActionContext): {
  baseUrl: string;
  token: string;
} | null {
  const baseUrl = (context.gatewayUrl ?? '').trim();
  const token = (context.token ?? '').trim();
  if (!baseUrl || !token) return null;
  return { baseUrl, token };
}

function missingGatewayMessage(actionLabel: string): string {
  return `未登录或未配置网关地址，无法${actionLabel}。`;
}

export async function testProviderOnGateway(
  input: GatewayActionContext & { providerId: string; modelId: string },
): Promise<ProviderTestSummary> {
  const providerId = input.providerId.trim();
  const modelId = input.modelId.trim();
  if (!providerId) {
    return { ok: false, status: 'error', message: '请先选择 Provider。' };
  }
  if (!modelId) {
    return { ok: false, status: 'error', message: '请填写要检测的模型 ID。' };
  }
  const context = resolveGatewayContext(input);
  if (!context) {
    return { ok: false, status: 'error', message: missingGatewayMessage('进行连通性检测') };
  }
  try {
    const raw = await createSettingsClient(context.baseUrl).testProvider(context.token, {
      providerId,
      modelId,
    });
    return parseProviderTestResult(raw);
  } catch (error) {
    return {
      ok: false,
      status: 'error',
      message: toErrorMessage(error, '连通性检测失败'),
    };
  }
}

export async function syncModelsCatalogOnGateway(
  input: GatewayActionContext,
): Promise<SyncCatalogSummary> {
  const context = resolveGatewayContext(input);
  if (!context) {
    return { ok: false, message: missingGatewayMessage('同步模型目录') };
  }
  try {
    const raw = await createSettingsClient(context.baseUrl).syncModelsCatalog(context.token);
    return parseSyncCatalogResult(raw);
  } catch (error) {
    return { ok: false, message: toErrorMessage(error, '同步模型目录失败') };
  }
}

export async function fetchUpstreamModelsOnGateway(
  input: GatewayActionContext & { providerId: string },
): Promise<UpstreamModelsSummary> {
  const providerId = input.providerId.trim();
  if (!providerId) {
    return {
      ok: false,
      status: 'error',
      message: '请先选择 Provider。',
      models: [],
      count: 0,
    };
  }
  const context = resolveGatewayContext(input);
  if (!context) {
    return {
      ok: false,
      status: 'error',
      message: missingGatewayMessage('拉取上游模型列表'),
      models: [],
      count: 0,
      providerId,
    };
  }
  try {
    const raw = await createSettingsClient(context.baseUrl).fetchUpstreamModels(context.token, {
      providerId,
    });
    return parseUpstreamModelsResult(raw, providerId);
  } catch (error) {
    return {
      ok: false,
      status: 'error',
      message: toErrorMessage(error, '拉取上游模型列表失败'),
      models: [],
      count: 0,
      providerId,
    };
  }
}

export async function putProviderFastModeOnGateway(
  input: GatewayActionContext & { providerId: string; enabled: boolean },
): Promise<FastModeUpdateSummary> {
  const providerId = input.providerId.trim();
  const fallback = { providerId, openaiFastMode: input.enabled };
  if (!providerId) {
    return { ok: false, providerId, openaiFastMode: input.enabled, message: '缺少 Provider ID。' };
  }
  const context = resolveGatewayContext(input);
  if (!context) {
    return {
      ok: false,
      providerId,
      openaiFastMode: input.enabled,
      message: missingGatewayMessage('切换 Fast 模式'),
    };
  }
  try {
    const raw = await createSettingsClient(context.baseUrl).putProviderFastMode(context.token, {
      providerId,
      enabled: input.enabled,
    });
    return parseFastModeResult(raw, fallback);
  } catch (error) {
    return {
      ok: false,
      providerId,
      openaiFastMode: input.enabled,
      message: toErrorMessage(error, '切换 Fast 模式失败'),
    };
  }
}

export async function putModelContextOnGateway(
  input: GatewayActionContext & {
    providerId: string;
    modelId: string;
    contextWindowOverride: number | null;
  },
): Promise<ModelContextUpdateSummary> {
  const providerId = input.providerId.trim();
  const modelId = input.modelId.trim();
  const fallback = {
    providerId,
    modelId,
    contextWindowOverride: input.contextWindowOverride,
  };
  if (!providerId) {
    return { ok: false, ...fallback, message: '请先选择 Provider。' };
  }
  if (!modelId) {
    return { ok: false, ...fallback, message: '请填写模型 ID。' };
  }
  if (!isValidContextOverride(input.contextWindowOverride)) {
    return {
      ok: false,
      ...fallback,
      message: `上下文窗口需在 1–${MAX_CONTEXT_WINDOW_OVERRIDE} 之间，或留空清除覆盖。`,
    };
  }
  const context = resolveGatewayContext(input);
  if (!context) {
    return { ok: false, ...fallback, message: missingGatewayMessage('保存模型上下文覆盖') };
  }
  try {
    const raw = await createSettingsClient(context.baseUrl).putModelContext(context.token, {
      providerId,
      modelId,
      contextWindowOverride: input.contextWindowOverride,
    });
    return parseModelContextResult(raw, fallback);
  } catch (error) {
    return {
      ok: false,
      ...fallback,
      message: toErrorMessage(error, '保存模型上下文覆盖失败'),
    };
  }
}

export async function discoverProvidersOnGateway(
  input: GatewayActionContext,
): Promise<DiscoverProvidersSummary> {
  const context = resolveGatewayContext(input);
  if (!context) {
    return {
      ok: false,
      providers: [],
      message: missingGatewayMessage('发现可导入平台'),
    };
  }
  try {
    const raw = await createSettingsClient(context.baseUrl).discoverProviders(context.token);
    return parseDiscoverProvidersResult(raw);
  } catch (error) {
    return {
      ok: false,
      providers: [],
      message: toErrorMessage(error, '发现平台失败'),
    };
  }
}

export async function importProviderFromModelsDevOnGateway(
  input: GatewayActionContext & { modelsDevProviderId: string },
): Promise<ImportProviderSummary> {
  const modelsDevProviderId = input.modelsDevProviderId.trim();
  if (!modelsDevProviderId) {
    return { ok: false, message: '请选择要导入的平台。' };
  }
  const context = resolveGatewayContext(input);
  if (!context) {
    return {
      ok: false,
      importedProviderId: modelsDevProviderId,
      message: missingGatewayMessage('导入平台'),
    };
  }
  try {
    const raw = await createSettingsClient(context.baseUrl).importProviderFromModelsDev(
      context.token,
      { modelsDevProviderId },
    );
    return parseImportProviderResult(raw, modelsDevProviderId);
  } catch (error) {
    return {
      ok: false,
      importedProviderId: modelsDevProviderId,
      message: toErrorMessage(error, '导入平台失败'),
    };
  }
}

export async function getCompactionSettingsOnGateway(
  input: GatewayActionContext,
): Promise<CompactionSettingsSummary> {
  const context = resolveGatewayContext(input);
  if (!context) {
    return {
      ok: false,
      settings: { ...DEFAULT_COMPACTION_POLICY },
      message: missingGatewayMessage('读取会话压缩设置'),
    };
  }
  try {
    const raw = await createSettingsClient(context.baseUrl).getCompactionSettings(context.token);
    return parseCompactionSettingsResponse(raw);
  } catch (error) {
    return {
      ok: false,
      settings: { ...DEFAULT_COMPACTION_POLICY },
      message: toErrorMessage(error, '读取会话压缩设置失败'),
    };
  }
}

export async function putCompactionSettingsOnGateway(
  input: GatewayActionContext & { settings: CompactionPolicy },
): Promise<CompactionSettingsSummary> {
  const validation = validateCompactionPolicy(input.settings);
  if (!validation.valid || !validation.value) {
    return {
      ok: false,
      settings: normalizeCompactionPolicy(input.settings),
      message: validation.message ?? '会话压缩设置无效',
    };
  }
  const payload = validation.value;
  const context = resolveGatewayContext(input);
  if (!context) {
    return {
      ok: false,
      settings: payload,
      message: missingGatewayMessage('保存会话压缩设置'),
    };
  }
  try {
    const raw = await createSettingsClient(context.baseUrl).putCompactionSettings(
      context.token,
      payload,
    );
    const parsed = parseCompactionSettingsResponse(raw);
    if (!parsed.ok) {
      return {
        ok: false,
        settings: payload,
        message: parsed.message ?? '保存会话压缩设置失败',
      };
    }
    return parsed;
  } catch (error) {
    return {
      ok: false,
      settings: payload,
      message: toErrorMessage(error, '保存会话压缩设置失败'),
    };
  }
}

// ---------------------------------------------------------------------------
// Provider 动态选项 / 保存合并
// ---------------------------------------------------------------------------

export interface GatewayProvidersParseResult {
  ok: boolean;
  providers: AIProvider[];
  activeSelection?: ActiveSelection;
  message?: string;
}

function parseGatewayModelRecord(raw: unknown): AIProvider['defaultModels'][number] | null {
  const record = asRecord(raw);
  if (!record) return null;
  const id = readNonEmptyString(record['id']);
  if (!id) return null;
  const label = readNonEmptyString(record['label']) ?? readNonEmptyString(record['name']) ?? id;
  return {
    ...record,
    id,
    label,
    enabled: typeof record['enabled'] === 'boolean' ? record['enabled'] : true,
  };
}

function parseGatewayProviderRecord(raw: unknown): AIProvider | null {
  const record = asRecord(raw);
  if (!record) return null;
  const id = readNonEmptyString(record['id']);
  if (!id) return null;
  const modelsRaw = Array.isArray(record['defaultModels']) ? record['defaultModels'] : [];
  const defaultModels = modelsRaw
    .map(parseGatewayModelRecord)
    .filter((model): model is AIProvider['defaultModels'][number] => model !== null);
  return {
    ...record,
    id,
    type: readNonEmptyString(record['type']) ?? 'custom',
    name: readNonEmptyString(record['name']) ?? id,
    enabled: typeof record['enabled'] === 'boolean' ? record['enabled'] : true,
    baseUrl: typeof record['baseUrl'] === 'string' ? record['baseUrl'] : '',
    defaultModels,
  } as unknown as AIProvider;
}

function parseProviderModelSelection(raw: unknown): ActiveSelection['chat'] | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const providerId = readNonEmptyString(record['providerId']);
  const modelId = readNonEmptyString(record['modelId']);
  if (!providerId || !modelId) return undefined;
  return { providerId, modelId };
}

function parseActiveSelectionRecord(raw: unknown): ActiveSelection | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const chat = parseProviderModelSelection(record['chat']);
  const fast = parseProviderModelSelection(record['fast']);
  if (!chat || !fast) return undefined;
  const image = parseProviderModelSelection(record['image']);
  const compaction = parseProviderModelSelection(record['compaction']);
  return {
    chat,
    fast,
    ...(image ? { image } : {}),
    ...(compaction ? { compaction } : {}),
  };
}

/**
 * 防御性解析 GET/PUT /settings/providers 载荷。
 *
 * 保留供应商对象的全部字段（模型、requestOverrides、oauth、apiKey 等），仅补齐
 * 渲染/保存所需的最小结构；畸形条目跳过并按 id 去重。若 providers 数组非空但
 * 没有任何可解析条目，视为整体无效（避免保存时误清空网关配置）。
 */
export function parseGatewayProvidersResponse(raw: unknown): GatewayProvidersParseResult {
  const root = asRecord(raw);
  const rootMessage = root ? readNonEmptyString(root['message']) : undefined;
  const providersRaw = root?.['providers'];
  if (!root || !Array.isArray(providersRaw)) {
    return {
      ok: false,
      providers: [],
      message: rootMessage ?? '网关返回了无效的 Provider 配置',
    };
  }
  const seen = new Set<string>();
  const providers: AIProvider[] = [];
  for (const entry of providersRaw) {
    const provider = parseGatewayProviderRecord(entry);
    if (!provider) continue;
    if (seen.has(provider.id)) continue;
    seen.add(provider.id);
    providers.push(provider);
  }
  if (providersRaw.length > 0 && providers.length === 0) {
    return {
      ok: false,
      providers: [],
      message: rootMessage ?? '网关返回了无效的 Provider 配置',
    };
  }
  const activeSelection = parseActiveSelectionRecord(root['activeSelection']);
  return {
    ok: true,
    providers,
    ...(activeSelection ? { activeSelection } : {}),
  };
}

export interface MobileProviderOption {
  id: string;
  type: string;
  name: string;
  baseUrl: string;
  source: 'preset' | 'gateway' | 'local';
  isCustom: boolean;
  badge?: string;
  enabled: boolean;
  openaiFastMode: boolean;
  hasApiKey: boolean;
  apiKeyMasked: boolean;
  modelCount: number;
  modelIds: string[];
  /** 网关/本机持久化中的完整 provider 快照（保存时用于保留未展示字段）。 */
  gatewayProvider?: AIProvider;
}

export interface MobileImageProviderOption {
  id: string;
  name: string;
  baseUrl: string;
  /** 首个可用（启用且支持生图）模型 ID；回退 OpenAI 时为预设图片模型。 */
  modelId: string;
  modelLabel: string;
  /** 该 Provider 下可用（启用且支持生图）的模型数量。 */
  imageModelCount: number;
  /** true 表示网关不可用或缺少图片模型元数据，回退到 OpenAI 预设。 */
  isFallback: boolean;
}

const OPENAI_IMAGE_FALLBACK_LABEL = 'GPT Image 2';

function readImageCapableModels(
  option: MobileProviderOption,
): Array<{ id: string; label: string }> {
  const models = option.gatewayProvider?.defaultModels ?? [];
  const seen = new Set<string>();
  const result: Array<{ id: string; label: string }> = [];
  for (const model of models) {
    if (!model) continue;
    const id = readNonEmptyString(model.id);
    if (!id) continue;
    if (model.enabled === false) continue;
    if (model.supportsImageGeneration !== true) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ id, label: readNonEmptyString(model.label) ?? id });
  }
  return result;
}

function hasImageGenerationMetadata(options: readonly MobileProviderOption[]): boolean {
  for (const option of options) {
    const models = option?.gatewayProvider?.defaultModels ?? [];
    if (models.some((model) => model?.supportsImageGeneration === true)) return true;
  }
  return false;
}

/**
 * 从 Provider 选项推导移动端可选的图片生成 Provider：
 * - 仅包含已启用 Provider 的「启用且 supportsImageGeneration === true」模型；
 * - 每个 Provider 取首个可用模型，重复 Provider / 模型按 id（忽略大小写）去重；
 * - 网关不可用或旧载荷完全没有图片模型元数据时，回退到 OpenAI 预设（保持既有行为）。
 */
export function deriveImageProviderOptions(
  options: readonly MobileProviderOption[],
): MobileImageProviderOption[] {
  const result: MobileImageProviderOption[] = [];
  const seenProviders = new Set<string>();
  for (const option of options) {
    if (!option) continue;
    const id = readNonEmptyString(option.id);
    if (!id || seenProviders.has(id.toLowerCase())) continue;
    if (!option.enabled) continue;
    const imageModels = readImageCapableModels(option);
    if (imageModels.length === 0) continue;
    seenProviders.add(id.toLowerCase());
    const first = imageModels[0]!;
    result.push({
      id,
      name: readNonEmptyString(option.name) ?? id,
      baseUrl: typeof option.baseUrl === 'string' ? option.baseUrl : '',
      modelId: first.id,
      modelLabel: first.label,
      imageModelCount: imageModels.length,
      isFallback: false,
    });
  }
  if (result.length > 0 || hasImageGenerationMetadata(options)) {
    return result;
  }

  const fallbackModelId = normalizeOptionalText(
    MOBILE_IMAGE_MODEL_ID_BY_PROVIDER[MOBILE_DEFAULT_IMAGE_PROVIDER_ID],
  );
  if (!fallbackModelId) return [];
  const openaiOption = options.find(
    (option) => option && option.id === MOBILE_DEFAULT_IMAGE_PROVIDER_ID,
  );
  const preset = MOBILE_PROVIDER_PRESETS.find(
    (candidate) => candidate.id === MOBILE_DEFAULT_IMAGE_PROVIDER_ID,
  );
  if (!openaiOption && !preset) return [];
  const fallbackLabel =
    normalizeOptionalText(
      openaiOption?.gatewayProvider?.defaultModels?.find(
        (model) => readNonEmptyString(model?.id) === fallbackModelId,
      )?.label,
    ) ?? OPENAI_IMAGE_FALLBACK_LABEL;
  return [
    {
      id: MOBILE_DEFAULT_IMAGE_PROVIDER_ID,
      name: readNonEmptyString(openaiOption?.name) ?? preset?.name ?? 'OpenAI',
      baseUrl:
        typeof openaiOption?.baseUrl === 'string' ? openaiOption.baseUrl : (preset?.baseUrl ?? ''),
      modelId: fallbackModelId,
      modelLabel: fallbackLabel,
      imageModelCount: 1,
      isFallback: true,
    },
  ];
}

export interface ProviderBaseUrlValidationResult {
  valid: boolean;
  /** 去首尾空白后的规范化值；空字符串表示沿用现有 / 预设默认地址。 */
  value: string;
  message?: string;
}

/** 规范化 Provider baseUrl 输入：仅去除首尾空白，不擅自改动路径。 */
export function normalizeProviderBaseUrlInput(input: unknown): string {
  return typeof input === 'string' ? input.trim() : '';
}

/**
 * 校验 Provider baseUrl 输入。
 * - 空字符串：`allowEmpty` 为 true（内置预设已有默认地址）时合法，返回空串表示不覆盖；
 *   为 false（自定义 Provider）时返回校验错误。
 * - 非空：必须是合法的 http(s) URL，返回去空白后的值。
 */
export function validateProviderBaseUrlInput(
  input: string,
  options?: { allowEmpty?: boolean; requiredMessage?: string },
): ProviderBaseUrlValidationResult {
  const trimmed = normalizeProviderBaseUrlInput(input);
  if (trimmed.length === 0) {
    if (options?.allowEmpty === false) {
      return {
        valid: false,
        value: '',
        message: options.requiredMessage ?? '自定义 Provider 需填写 http(s) 基础地址。',
      };
    }
    return { valid: true, value: '' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, value: trimmed, message: '基础地址需为合法的 http(s) URL。' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, value: trimmed, message: '基础地址仅支持 http:// 或 https://。' };
  }
  if (parsed.hostname.trim().length === 0) {
    return { valid: false, value: trimmed, message: '基础地址需包含合法主机名。' };
  }
  return { valid: true, value: trimmed };
}

/** 判断当前 Provider 的 baseUrl 是否必须填写（自定义或无内置默认地址的预设）。 */
export function isProviderBaseUrlRequired(
  option: Pick<MobileProviderOption, 'id' | 'isCustom' | 'baseUrl'> | null | undefined,
): boolean {
  if (!option) return false;
  if (option.isCustom) return true;
  const preset = MOBILE_PROVIDER_PRESETS.find((candidate) => candidate.id === option.id);
  if (!preset) return true;
  if (preset.baseUrl.trim().length > 0) return false;
  return option.baseUrl.trim().length === 0;
}

/**
 * 检测网关返回的密钥是否已脱敏（如 `sk-***` / `[REDACTED]`）。
 *
 * 网关当前 GET /settings/providers 会原样返回落库的 apiKey；若未来改为脱敏返回，
 * 保存时不能把脱敏占位符当作真实密钥写回。此判定用于优先使用本机保存的真实密钥，
 * 或在无法恢复时原样保留脱敏值。
 */
export function isMaskedProviderApiKey(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (trimmed === '[REDACTED]' || /redacted/i.test(trimmed)) return true;
  if (/^[*•]+$/.test(trimmed) || /•/.test(trimmed)) return true;
  return /\*{3,}/.test(trimmed);
}

/**
 * 将网关 Provider 列表与内置预设合并为移动端选择器选项。
 *
 * - 内置 6 个预设始终出现（即使网关未返回对应平台），命中时合并网关状态；
 * - 网关中其它（非预设 id）Provider（含 models.dev 导入的 custom provider）追加展示；
 * - 本地持久化回退可通过 options.source = 'local' 复用同一投影逻辑。
 */
export function mergeProviderOptions(
  gatewayProviders: readonly AIProvider[],
  options?: {
    presets?: readonly MobileProviderPreset[];
    source?: 'gateway' | 'local';
  },
): MobileProviderOption[] {
  const presets = options?.presets ?? MOBILE_PROVIDER_PRESETS;
  const source = options?.source ?? 'gateway';
  const byId = new Map<string, AIProvider>();
  for (const provider of gatewayProviders) {
    if (!provider || typeof provider.id !== 'string') continue;
    const id = provider.id.trim();
    if (id.length === 0 || byId.has(id)) continue;
    byId.set(id, provider);
  }
  const presetIds = new Set(presets.map((preset) => preset.id));
  const presetOptions: MobileProviderOption[] = presets.map((preset) => {
    // 内置预设只按 id 匹配网关条目：非预设 id（例如自建的 openai 兼容渠道）
    // 必须原样作为 custom 选项出现，不能被同名 type 的内置预设吞掉。
    const gateway = byId.get(preset.id);
    const modelIds = (gateway?.defaultModels ?? [])
      .map((model) => readNonEmptyString(model?.id))
      .filter((id): id is string => id !== undefined);
    return {
      id: preset.id,
      type: readNonEmptyString(gateway?.type) ?? preset.type,
      name: readNonEmptyString(gateway?.name) ?? preset.name,
      baseUrl: gateway && typeof gateway.baseUrl === 'string' ? gateway.baseUrl : preset.baseUrl,
      source: gateway ? source : 'preset',
      isCustom: false,
      enabled: gateway ? gateway.enabled !== false : true,
      openaiFastMode: gateway?.openaiFastMode === true,
      hasApiKey: Boolean(
        gateway && typeof gateway.apiKey === 'string' && gateway.apiKey.trim().length > 0,
      ),
      apiKeyMasked: isMaskedProviderApiKey(gateway?.apiKey),
      modelCount: modelIds.length,
      modelIds,
      ...(gateway ? { gatewayProvider: gateway } : {}),
    };
  });

  const customOptions: MobileProviderOption[] = [];
  for (const [id, provider] of byId) {
    if (presetIds.has(id)) continue;
    const modelIds = (provider.defaultModels ?? [])
      .map((model) => readNonEmptyString(model?.id))
      .filter((id): id is string => id !== undefined);
    customOptions.push({
      id,
      type: readNonEmptyString(provider.type) ?? 'custom',
      name: readNonEmptyString(provider.name) ?? id,
      baseUrl: typeof provider.baseUrl === 'string' ? provider.baseUrl : '',
      source,
      isCustom: true,
      badge: '自定义',
      enabled: provider.enabled !== false,
      openaiFastMode: provider.openaiFastMode === true,
      hasApiKey: typeof provider.apiKey === 'string' && provider.apiKey.trim().length > 0,
      apiKeyMasked: isMaskedProviderApiKey(provider.apiKey),
      modelCount: modelIds.length,
      modelIds,
      gatewayProvider: provider,
    });
  }
  return [...presetOptions, ...customOptions];
}

export function resolveMobileProviderOption(
  options: readonly MobileProviderOption[],
  providerId: string | null | undefined,
): MobileProviderOption | undefined {
  const id = normalizeOptionalText(providerId);
  if (!id) return undefined;
  return options.find((option) => option.id === id);
}

/** 解析某个 Provider 选项的默认模型：优先网关启用模型，其次内置默认映射。 */
export function resolveMobileProviderDefaultModelId(
  option: MobileProviderOption | null | undefined,
): string | undefined {
  if (!option) return undefined;
  const models = option.gatewayProvider?.defaultModels ?? [];
  const enabledModel = models.find(
    (model) => model && readNonEmptyString(model.id) && model.enabled !== false,
  );
  const firstModel = enabledModel ?? models.find((model) => model && readNonEmptyString(model.id));
  const modelId = firstModel ? readNonEmptyString(firstModel.id) : undefined;
  if (modelId) return modelId;
  if (option.modelIds.length > 0 && option.modelIds[0]?.trim()) return option.modelIds[0].trim();
  return MOBILE_DEFAULT_MODEL_ID_BY_PROVIDER[option.id];
}

function normalizeOptionalText(value: unknown): string | undefined {
  return readNonEmptyString(value);
}

export interface ProviderSaveMergeInput {
  gatewayProviders: readonly AIProvider[];
  /** 本地预设配置（含本机安全存储里的密钥），用于补齐网关缺失的预设与密钥。 */
  localProviders?: readonly AIProvider[];
  /**
   * 按 providerId 提供的本机密钥（如安全存储中的自定义 Provider 密钥）。
   * 仅用于在网关省略/脱敏 apiKey 时补齐，不覆盖网关已返回的真实密钥。
   */
  localApiKeyByProvider?: Readonly<Record<string, string | undefined>>;
  selectedProviderId: string;
  /** 用户新输入的非空密钥；留空/省略表示不覆盖网关已有密钥。 */
  apiKey?: string;
  /** 仅在显式提供非空值时覆盖所选 Provider 的 baseUrl。 */
  baseUrl?: string;
  /** 仅在显式提供时覆盖所选 Provider 的 enabled 开关。 */
  enabled?: boolean;
  openaiFastMode?: boolean;
}

function mergeProviderRecord(
  base: AIProvider,
  edits: {
    selected: boolean;
    apiKeyOverride?: string;
    localApiKey?: string;
    baseUrlOverride?: string;
    enabledOverride?: boolean;
    openaiFastMode?: boolean;
  },
): AIProvider {
  const next: AIProvider = { ...base };
  const currentApiKey = typeof base.apiKey === 'string' ? base.apiKey : undefined;
  const currentApiKeyTrimmed = normalizeOptionalText(currentApiKey);
  const localApiKey = normalizeOptionalText(edits.localApiKey);
  const usableLocalApiKey =
    localApiKey && !isMaskedProviderApiKey(localApiKey) ? localApiKey : undefined;

  if (edits.apiKeyOverride) {
    next.apiKey = edits.apiKeyOverride;
  } else if (currentApiKeyTrimmed && !isMaskedProviderApiKey(currentApiKeyTrimmed)) {
    // 网关已返回真实密钥：未输入新密钥时原样保留，避免误覆盖。
  } else if (usableLocalApiKey) {
    // 网关省略/脱敏了密钥时，用本机安全存储中的真实密钥补齐，避免 PUT 后清空。
    next.apiKey = usableLocalApiKey;
  } else if (currentApiKey !== undefined) {
    // 无法恢复真实密钥时保留网关原值（包含脱敏占位符），不要写空。
    next.apiKey = currentApiKey;
  }

  if (edits.selected && edits.baseUrlOverride) {
    next.baseUrl = edits.baseUrlOverride;
  }
  if (edits.selected && edits.enabledOverride !== undefined) {
    next.enabled = edits.enabledOverride;
  }
  if (edits.selected && edits.openaiFastMode !== undefined && base.type === 'openai') {
    if (edits.openaiFastMode) {
      next.openaiFastMode = true;
    } else {
      delete next.openaiFastMode;
    }
  }
  const nextModels = Array.isArray(next.defaultModels) ? next.defaultModels : [];
  next.defaultModels = nextModels;
  return next;
}

/**
 * 合并"网关当前配置 + 移动端本地编辑"，生成可安全 PUT /settings/providers 的
 * 完整 providers 数组。
 *
 * 关键语义：
 * - 以网关 providers 为基线，保留所有未展示字段（默认模型、requestOverrides、
 *   oauth/apiKeyEnv/upstreamProtocol 以及未来新增字段）；
 * - 网关自定义 Provider 原样保留，不因移动端只认识 6 个预设而被抹掉；
 * - 本地预设仅对网关缺失的 id 追加；命中网关已有 id 时不覆盖 enabled/models/baseUrl；
 * - 密钥：用户为所选 Provider 输入新密钥时覆盖；否则保留网关返回值；网关省略或
 *   脱敏时用本地安全存储密钥补齐；
 * - openaiFastMode 仅对所选且 type === 'openai' 的 Provider 按表单开关更新。
 */
export function mergeGatewayProvidersForSave(input: ProviderSaveMergeInput): AIProvider[] {
  const selectedProviderId = normalizeOptionalText(input.selectedProviderId);
  const apiKeyOverride = normalizeOptionalText(input.apiKey);
  const baseUrlOverride = normalizeOptionalText(input.baseUrl);
  const localById = new Map<string, AIProvider>();
  for (const provider of input.localProviders ?? []) {
    const id = normalizeOptionalText(provider?.id);
    if (provider && id) {
      localById.set(id, provider);
    }
  }

  const result: AIProvider[] = [];
  const seen = new Set<string>();
  for (const provider of input.gatewayProviders) {
    if (!provider || typeof provider !== 'object') continue;
    const id = normalizeOptionalText(provider.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const local = localById.get(id);
    const selected = id === selectedProviderId;
    result.push(
      mergeProviderRecord(provider, {
        selected,
        apiKeyOverride: selected ? apiKeyOverride : undefined,
        localApiKey: local?.apiKey ?? input.localApiKeyByProvider?.[id],
        baseUrlOverride: selected ? baseUrlOverride : undefined,
        enabledOverride: selected ? input.enabled : undefined,
        openaiFastMode: selected ? input.openaiFastMode : undefined,
      }),
    );
  }

  for (const local of input.localProviders ?? []) {
    if (!local || typeof local !== 'object') continue;
    const id = normalizeOptionalText(local.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const selected = id === selectedProviderId;
    result.push(
      mergeProviderRecord(local, {
        selected,
        apiKeyOverride: selected ? apiKeyOverride : undefined,
        localApiKey: local.apiKey ?? input.localApiKeyByProvider?.[id],
        baseUrlOverride: selected ? baseUrlOverride : undefined,
        enabledOverride: selected ? input.enabled : undefined,
        openaiFastMode: selected ? input.openaiFastMode : undefined,
      }),
    );
  }

  return result;
}

export interface ProviderSavePayloadInput extends ProviderSaveMergeInput {
  modelId?: string;
  imageProviderId?: string;
  imageModelIdByProvider?: Record<string, string>;
  gatewayActiveSelection?: ActiveSelection | null;
}

export interface ProviderSavePayload {
  providers: AIProvider[];
  activeSelection: ActiveSelection;
}

/** 构造 PUT /settings/providers 的 providers + activeSelection（保留网关已有 image/compaction 选择）。 */
export function buildProviderSavePayload(input: ProviderSavePayloadInput): ProviderSavePayload {
  const providers = mergeGatewayProvidersForSave(input);
  const selectedProviderId = normalizeOptionalText(input.selectedProviderId);
  const selectedProvider =
    providers.find((provider) => provider.id === selectedProviderId) ?? providers[0];
  const providerId = selectedProvider?.id ?? selectedProviderId ?? MOBILE_PROVIDER_PRESETS[0].id;
  const explicitModelId = normalizeOptionalText(input.modelId);
  const enabledModel = selectedProvider?.defaultModels?.find(
    (model) => model && readNonEmptyString(model.id) && model.enabled !== false,
  );
  const firstModel =
    enabledModel ??
    selectedProvider?.defaultModels?.find((model) => model && readNonEmptyString(model.id));
  const modelId =
    explicitModelId ??
    (firstModel ? readNonEmptyString(firstModel.id) : undefined) ??
    MOBILE_DEFAULT_MODEL_ID_BY_PROVIDER[providerId] ??
    'default-model';

  const previous = input.gatewayActiveSelection ?? undefined;
  let image: ActiveSelection['image'];
  const imageProviderId = normalizeOptionalText(input.imageProviderId);
  if (imageProviderId) {
    const imageModelMap = input.imageModelIdByProvider ?? MOBILE_IMAGE_MODEL_ID_BY_PROVIDER;
    let mappedModelId = normalizeOptionalText(imageModelMap[imageProviderId]);
    if (!mappedModelId) {
      // 动态 Provider 没有静态映射时，优先取合并后 Provider 里首个启用的生图模型。
      const imageProvider = providers.find((provider) => provider.id === imageProviderId);
      const imageModel = imageProvider?.defaultModels?.find(
        (model) =>
          model &&
          readNonEmptyString(model.id) &&
          model.enabled !== false &&
          model.supportsImageGeneration === true,
      );
      mappedModelId = imageModel ? readNonEmptyString(imageModel.id) : undefined;
    }
    if (mappedModelId) {
      image = { providerId: imageProviderId, modelId: mappedModelId };
    } else if (previous?.image?.providerId === imageProviderId) {
      image = previous.image;
    }
  }
  const imageSelection = image ?? previous?.image;
  const activeSelection: ActiveSelection = {
    ...(previous ?? {}),
    chat: { providerId, modelId },
    fast: { providerId, modelId },
    ...(imageSelection ? { image: imageSelection } : {}),
    ...(previous?.compaction ? { compaction: previous.compaction } : {}),
  };
  return { providers, activeSelection };
}

/** 读取网关 Provider 配置（GET /settings/providers），缺上下文/失败时返回结构化结果。 */
export async function loadGatewayProvidersOnGateway(
  input: GatewayActionContext,
): Promise<GatewayProvidersParseResult> {
  const context = resolveGatewayContext(input);
  if (!context) {
    return {
      ok: false,
      providers: [],
      message: missingGatewayMessage('加载 Provider 配置'),
    };
  }
  try {
    const raw = await createSettingsClient(context.baseUrl).getProviders(context.token);
    return parseGatewayProvidersResponse(raw);
  } catch (error) {
    return {
      ok: false,
      providers: [],
      message: toErrorMessage(error, '加载 Provider 配置失败'),
    };
  }
}

export interface SaveProviderConfigOnGatewayInput extends GatewayActionContext {
  localProviders: readonly AIProvider[];
  /** 网关省略/脱敏密钥时的本机安全存储密钥兜底（按 providerId）。 */
  localApiKeyByProvider?: Readonly<Record<string, string | undefined>>;
  selectedProviderId: string;
  apiKey?: string;
  baseUrl?: string;
  /** 显式覆盖所选 Provider 的启用开关。 */
  enabled?: boolean;
  modelId?: string;
  openaiFastMode?: boolean;
  imageProviderId?: string;
  /** 动态图片 Provider 的 providerId -> 可用生图模型 ID 映射。 */
  imageModelIdByProvider?: Record<string, string>;
  imageGenerationDefaults?: unknown;
}

export interface SaveProviderConfigSummary {
  ok: boolean;
  providers?: AIProvider[];
  activeSelection?: ActiveSelection;
  message?: string;
}

/**
 * 保存 Provider 配置到网关：先读取当前网关 providers，合并本地编辑与完整字段后
 * 再 PUT 全量数组，避免把 models.dev 导入的 custom provider 覆盖掉。
 */
export async function saveProviderConfigOnGateway(
  input: SaveProviderConfigOnGatewayInput,
): Promise<SaveProviderConfigSummary> {
  const selectedProviderId = input.selectedProviderId.trim();
  if (!selectedProviderId) {
    return { ok: false, message: '请先选择 Provider。' };
  }
  const context = resolveGatewayContext(input);
  if (!context) {
    return { ok: false, message: missingGatewayMessage('同步 Provider 配置') };
  }
  try {
    const client = createSettingsClient(context.baseUrl);
    const rawCurrent = await client.getProviders(context.token);
    const current = parseGatewayProvidersResponse(rawCurrent);
    if (!current.ok) {
      return { ok: false, message: current.message ?? '读取网关 Provider 配置失败' };
    }
    const payload = buildProviderSavePayload({
      gatewayProviders: current.providers,
      gatewayActiveSelection: current.activeSelection ?? null,
      localProviders: input.localProviders,
      localApiKeyByProvider: input.localApiKeyByProvider,
      selectedProviderId,
      apiKey: input.apiKey,
      baseUrl: input.baseUrl,
      enabled: input.enabled,
      modelId: input.modelId,
      openaiFastMode: input.openaiFastMode,
      imageProviderId: input.imageProviderId,
      imageModelIdByProvider: input.imageModelIdByProvider,
    });
    const rawResult = await client.putProviders(context.token, {
      providers: payload.providers,
      activeSelection: payload.activeSelection,
      ...(input.imageGenerationDefaults !== undefined
        ? { imageGenerationDefaults: input.imageGenerationDefaults }
        : {}),
    });
    const saved = parseGatewayProvidersResponse(rawResult);
    return {
      ok: true,
      providers: saved.ok && saved.providers.length > 0 ? saved.providers : payload.providers,
      activeSelection:
        saved.ok && saved.activeSelection ? saved.activeSelection : payload.activeSelection,
    };
  } catch (error) {
    return {
      ok: false,
      message: toErrorMessage(error, '同步 Provider 配置失败'),
    };
  }
}
