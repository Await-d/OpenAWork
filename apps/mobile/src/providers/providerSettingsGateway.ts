/**
 * 移动端 Provider 网关能力适配层。
 *
 * 负责调用 `createSettingsClient` 暴露的连通性自测 / 模型目录同步 / 上游模型拉取 /
 * Fast 模式 / 模型上下文覆盖接口，并把网关返回的自由 JSON 收敛为移动端可渲染的
 * 结构化结果。所有请求都在缺 token / 缺网关地址时优雅降级为结构化失败，不抛异常。
 */

import { createSettingsClient } from '@openAwork/web-client';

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
