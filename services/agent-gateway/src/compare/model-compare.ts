/**
 * 只读多模型对比（COMPARE / CMP-01…04）。
 *
 * 只读语义：**不写工作区、不创建会话、不调用任何工具**，只把同一 prompt 并发发给
 * 多个模型并返回文本 / 耗时 / token / 成本估算。复用既有 Provider 层
 * （`getCatalog` / `getProviderForSelection` / `resolveModelRouteFromProvider` /
 * `runUpstreamGenerate`）。
 *
 * 四条不变量：
 * - 单个候选失败 / 超时不拖垮其它候选（`Promise.all` 内逐候选 catch）；
 * - 每个候选有独立超时；整个 run 可通过 `runId` 取消（或外部 signal 中止）；
 * - 调用前按模型价格 × 预估 token 做总成本上限预检（超限拒绝，不发起任何调用）；
 * - 只读对比绝不写文件；隔离竞赛（CMP-05）依赖 WT 自动创建，暂未实现。
 */

import { randomUUID } from 'node:crypto';
import { calculateTokenUsageCost } from '@openAwork/agent-core';
import type { AIProvider } from '@openAwork/agent-core';
import { TEXT_CHARS_PER_TOKEN } from '@openAwork/shared';
import { Effect } from 'effect';
import { getCatalog, getProviderForSelection } from '../provider/provider-catalog.js';
import { resolveModelRouteFromProvider } from '../provider/model-router.js';
import { loadGlobalUpstreamPrefixRules } from '../provider/upstream-prefix-rules-store.js';
import { runUpstreamGenerate } from '../v2-runtime/upstream/run-upstream-generate.js';

export const COMPARE_MAX_CANDIDATES = 4;
export const COMPARE_DEFAULT_TIMEOUT_MS = 30_000;
export const COMPARE_MAX_TIMEOUT_MS = 120_000;
export const COMPARE_DEFAULT_MAX_OUTPUT_TOKENS = 1024;
export const COMPARE_MAX_OUTPUT_TOKENS = 4096;

const DEFAULT_MAX_COST_USD = (() => {
  const raw = globalThis.process?.env?.['OPENAWORK_COMPARE_MAX_COST_USD'];
  if (!raw) return 2;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 2;
})();

export function getDefaultCompareMaxCostUsd(): number {
  return DEFAULT_MAX_COST_USD;
}

export interface CompareCandidate {
  providerId: string;
  modelId: string;
}

export interface CompareModelOption extends CompareCandidate {
  providerName: string;
  providerType: string;
  modelLabel: string;
  inputPricePerMillion: number | null;
  outputPricePerMillion: number | null;
  contextWindow: number | null;
  maxOutputTokens: number | null;
}

export interface CompareGenerationResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  finishReason: string;
}

export type CompareModelRunner = (input: {
  candidate: CompareCandidate;
  option: CompareModelOption;
  userId: string;
  prompt: string;
  system?: string;
  temperature: number;
  maxOutputTokens: number;
  timeoutMs: number;
  signal: AbortSignal;
}) => Promise<CompareGenerationResult>;

export type CompareCandidateStatus = 'ok' | 'error' | 'timeout' | 'cancelled';

export interface CompareCandidateResult extends CompareCandidate {
  status: CompareCandidateStatus;
  modelLabel: string | null;
  providerName: string | null;
  text: string | null;
  error: string | null;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  tokensEstimated: boolean;
  costUsd: number | null;
  estimatedCostUsd: number | null;
}

export interface CompareRunResult {
  runId: string;
  readonly: true;
  prompt: string;
  system: string | null;
  startedAt: string;
  completedAt: string;
  totalDurationMs: number;
  temperature: number;
  maxOutputTokens: number;
  timeoutMs: number;
  maxCostUsd: number;
  costEstimateComplete: boolean;
  estimatedTotalCostUsd: number | null;
  actualTotalCostUsd: number | null;
  candidates: CompareCandidateResult[];
  note: string;
}

export class CompareCostLimitError extends Error {
  readonly code = 'compare_cost_exceeds_limit';
  readonly estimatedCostUsd: number;
  readonly maxCostUsd: number;

  constructor(estimatedCostUsd: number, maxCostUsd: number) {
    super(
      `预估总成本 $${estimatedCostUsd.toFixed(4)} 超过上限 $${maxCostUsd.toFixed(4)}，已取消本次对比（未发起任何模型调用）。请减少候选模型、降低输出上限或提高 maxCostUsd。`,
    );
    this.name = 'CompareCostLimitError';
    this.estimatedCostUsd = estimatedCostUsd;
    this.maxCostUsd = maxCostUsd;
  }
}

export class CompareRunConflictError extends Error {
  readonly code = 'compare_run_conflict';

  constructor(runId: string) {
    super(`对比任务 ${runId} 正在运行中。`);
    this.name = 'CompareRunConflictError';
  }
}

export class CompareModelUnavailableError extends Error {
  readonly code = 'compare_model_unavailable';

  constructor(providerId: string, modelId: string) {
    super(`模型不可用或未配置：${providerId} / ${modelId}`);
    this.name = 'CompareModelUnavailableError';
  }
}

const activeCompareRuns = new Map<string, AbortController>();

function runKey(userId: string, runId: string): string {
  return `${userId}\u0000${runId}`;
}

function candidateKey(candidate: CompareCandidate): string {
  return `${candidate.providerId}\u0000${candidate.modelId}`;
}

/** 取消一个进行中的对比 run；返回是否命中（不存在 / 已结束返回 false）。 */
export function cancelCompareRun(userId: string, runId: string): boolean {
  const controller = activeCompareRuns.get(runKey(userId, runId));
  if (!controller) return false;
  controller.abort();
  return true;
}

export function activeCompareRunCountForTests(): number {
  return activeCompareRuns.size;
}

/** 从 provider 列表构造可选模型清单（纯函数，便于测试）。 */
export function buildCompareModelOptions(providers: readonly AIProvider[]): CompareModelOption[] {
  const options: CompareModelOption[] = [];
  for (const provider of providers) {
    if (!provider.enabled) continue;
    for (const model of provider.defaultModels) {
      if (model.enabled === false) continue;
      options.push({
        providerId: provider.id,
        providerName: provider.name,
        providerType: provider.type,
        modelId: model.id,
        modelLabel: model.label || model.id,
        inputPricePerMillion:
          typeof model.inputPricePerMillion === 'number' ? model.inputPricePerMillion : null,
        outputPricePerMillion:
          typeof model.outputPricePerMillion === 'number' ? model.outputPricePerMillion : null,
        contextWindow: typeof model.contextWindow === 'number' ? model.contextWindow : null,
        maxOutputTokens: typeof model.maxOutputTokens === 'number' ? model.maxOutputTokens : null,
      });
    }
  }
  return options;
}

export async function listCompareModelOptions(userId: string): Promise<CompareModelOption[]> {
  const catalog = await getCatalog(userId);
  return buildCompareModelOptions(catalog.providers);
}

function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / TEXT_CHARS_PER_TOKEN);
}

function hasBothPrices(option: CompareModelOption): boolean {
  return option.inputPricePerMillion !== null && option.outputPricePerMillion !== null;
}

export function estimateCompareCandidateCost(input: {
  option: CompareModelOption;
  prompt: string;
  system?: string;
  maxOutputTokens: number;
}): number | null {
  if (!hasBothPrices(input.option)) return null;
  const inputTokens = estimateTokens(`${input.system ?? ''}${input.prompt}`);
  return calculateTokenUsageCost({
    inputTokens,
    outputTokens: input.maxOutputTokens,
    inputPricePerMillion: input.option.inputPricePerMillion ?? 0,
    outputPricePerMillion: input.option.outputPricePerMillion ?? 0,
  });
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value)));
}

export const defaultCompareModelRunner: CompareModelRunner = async (input) => {
  const selected = await getProviderForSelection(
    input.userId,
    { providerId: input.candidate.providerId, modelId: input.candidate.modelId },
    { fallbackToChat: false, honorRequestedModel: true },
  );
  if (!selected) {
    throw new CompareModelUnavailableError(input.candidate.providerId, input.candidate.modelId);
  }
  const route = resolveModelRouteFromProvider(
    selected.provider,
    selected.modelId,
    {
      temperature: input.temperature,
      maxTokens: input.maxOutputTokens,
      ...(input.system ? { systemPrompt: input.system } : {}),
    },
    { globalUpstreamPrefixRules: loadGlobalUpstreamPrefixRules(input.userId) },
  );
  const result = await Effect.runPromise(
    runUpstreamGenerate({
      providerType: route.providerType ?? 'openai',
      upstreamProtocol: route.upstreamProtocol,
      ...(route.openaiFastMode === true ? { openaiFastMode: true } : {}),
      apiKey: route.apiKey,
      baseURL: route.apiBaseUrl,
      model: route.model,
      ...(input.system ? { system: input.system } : {}),
      messages: [{ role: 'user', content: input.prompt }],
      temperature: input.temperature,
      maxOutputTokens: input.maxOutputTokens,
      requestOverrides: route.requestOverrides,
      signal: input.signal,
      timeoutMs: input.timeoutMs,
    }),
  );
  return {
    text: result.text,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    cacheReadTokens: result.cacheReadTokens,
    cacheWriteTokens: result.cacheWriteTokens,
    finishReason: result.finishReason,
  };
};

function isTimeoutFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'UpstreamGenerateTimeoutError' || error.name === 'WorkflowLlmTimeoutError') {
    return true;
  }
  return /timeout|timed out/i.test(error.message);
}

function abortError(): Error {
  const error = new Error('compare candidate aborted');
  error.name = 'AbortError';
  return error;
}

async function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortError();
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export interface ExecuteCompareRunInput {
  userId: string;
  runId?: string;
  prompt: string;
  system?: string;
  candidates: CompareCandidate[];
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  maxCostUsd?: number;
  signal?: AbortSignal;
  options?: {
    models?: readonly CompareModelOption[];
    runner?: CompareModelRunner;
    now?: () => number;
  };
}

export async function executeCompareRun(input: ExecuteCompareRunInput): Promise<CompareRunResult> {
  const prompt = input.prompt;
  if (!prompt || prompt.trim().length === 0) {
    throw new Error('对比 prompt 不能为空。');
  }
  const seen = new Set<string>();
  const candidates: CompareCandidate[] = [];
  for (const candidate of input.candidates) {
    const key = candidateKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ providerId: candidate.providerId, modelId: candidate.modelId });
  }
  if (candidates.length === 0) {
    throw new Error('至少选择一个模型候选。');
  }
  if (candidates.length > COMPARE_MAX_CANDIDATES) {
    throw new Error(`最多选择 ${COMPARE_MAX_CANDIDATES} 个模型候选。`);
  }

  const runId = input.runId?.trim() || randomUUID();
  const key = runKey(input.userId, runId);
  if (activeCompareRuns.has(key)) {
    throw new CompareRunConflictError(runId);
  }

  const now = input.options?.now ?? (() => Date.now());
  const timeoutMs = normalizeNonNegativeInt(
    input.timeoutMs,
    COMPARE_DEFAULT_TIMEOUT_MS,
    COMPARE_MAX_TIMEOUT_MS,
  );
  const maxOutputTokens = normalizeNonNegativeInt(
    input.maxOutputTokens,
    COMPARE_DEFAULT_MAX_OUTPUT_TOKENS,
    COMPARE_MAX_OUTPUT_TOKENS,
  );
  const temperature =
    typeof input.temperature === 'number' && Number.isFinite(input.temperature)
      ? Math.min(2, Math.max(0, input.temperature))
      : 1;
  const maxCostUsd =
    typeof input.maxCostUsd === 'number' &&
    Number.isFinite(input.maxCostUsd) &&
    input.maxCostUsd > 0
      ? input.maxCostUsd
      : DEFAULT_MAX_COST_USD;

  const modelOptions = input.options?.models ?? (await listCompareModelOptions(input.userId));
  const optionByKey = new Map(modelOptions.map((option) => [candidateKey(option), option]));
  const runner = input.options?.runner ?? defaultCompareModelRunner;

  const estimatedByCandidate = candidates.map((candidate) => {
    const option = optionByKey.get(candidateKey(candidate));
    const estimate = option
      ? estimateCompareCandidateCost({
          option,
          prompt,
          ...(input.system ? { system: input.system } : {}),
          maxOutputTokens,
        })
      : null;
    return { candidate, option, estimate };
  });
  const knownEstimates = estimatedByCandidate
    .map((entry) => entry.estimate)
    .filter((estimate): estimate is number => estimate !== null);
  const costEstimateComplete =
    estimatedByCandidate.length > 0 &&
    estimatedByCandidate.every((entry) => entry.estimate !== null);
  const estimatedTotalCostUsd =
    knownEstimates.length > 0 ? knownEstimates.reduce((a, b) => a + b, 0) : null;
  const estimatedKnownSum = knownEstimates.reduce((sum, value) => sum + value, 0);
  if (estimatedKnownSum > maxCostUsd) {
    throw new CompareCostLimitError(estimatedKnownSum, maxCostUsd);
  }

  const runController = new AbortController();
  activeCompareRuns.set(key, runController);
  const onExternalAbort = (): void => {
    runController.abort();
  };
  if (input.signal) {
    if (input.signal.aborted) {
      runController.abort();
    } else {
      input.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const startedAtMs = now();
  try {
    const results = await Promise.all(
      estimatedByCandidate.map(async ({ candidate, option }): Promise<CompareCandidateResult> => {
        const base = {
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          modelLabel: option?.modelLabel ?? null,
          providerName: option?.providerName ?? null,
        };
        const candidateStart = now();
        if (!option) {
          return {
            ...base,
            status: 'error',
            text: null,
            error: `模型不可用或未配置：${candidate.providerId} / ${candidate.modelId}`,
            durationMs: Math.max(0, now() - candidateStart),
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            tokensEstimated: false,
            costUsd: null,
            estimatedCostUsd: null,
          };
        }
        const estimate = estimateCompareCandidateCost({
          option,
          prompt,
          ...(input.system ? { system: input.system } : {}),
          maxOutputTokens,
        });
        const candidateController = new AbortController();
        const onRunAbort = (): void => candidateController.abort();
        runController.signal.addEventListener('abort', onRunAbort, { once: true });
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          candidateController.abort();
        }, timeoutMs);
        timer.unref?.();
        try {
          const promise = Promise.resolve().then(() =>
            runner({
              candidate,
              option,
              userId: input.userId,
              prompt,
              ...(input.system ? { system: input.system } : {}),
              temperature,
              maxOutputTokens,
              timeoutMs,
              signal: candidateController.signal,
            }),
          );
          // 即使 runner 不响应 signal，也在 abort 时让本次候选按时收口；底层请求保留
          // rejected handler 防止未处理 rejection。
          promise.catch(() => undefined);
          const generated = await awaitWithAbort(promise, candidateController.signal);
          const durationMs = Math.max(0, now() - candidateStart);
          const providerUsagePresent =
            generated.inputTokens > 0 ||
            generated.outputTokens > 0 ||
            generated.cacheReadTokens > 0 ||
            generated.cacheWriteTokens > 0;
          const inputTokens = providerUsagePresent
            ? generated.inputTokens
            : estimateTokens(`${input.system ?? ''}${prompt}`);
          const outputTokens = providerUsagePresent
            ? generated.outputTokens
            : estimateTokens(generated.text);
          const tokensEstimated = !providerUsagePresent;
          const costUsd = hasBothPrices(option)
            ? calculateTokenUsageCost({
                inputTokens,
                outputTokens,
                cacheReadTokens: generated.cacheReadTokens,
                cacheWriteTokens: generated.cacheWriteTokens,
                inputPricePerMillion: option.inputPricePerMillion ?? 0,
                outputPricePerMillion: option.outputPricePerMillion ?? 0,
              })
            : null;
          return {
            ...base,
            status: 'ok',
            text: generated.text,
            error: null,
            durationMs,
            inputTokens,
            outputTokens,
            totalTokens: inputTokens + outputTokens,
            tokensEstimated,
            costUsd,
            estimatedCostUsd: estimate,
          };
        } catch (error) {
          const durationMs = Math.max(0, now() - candidateStart);
          const cancelled = runController.signal.aborted && !timedOut;
          const timedOutResult = timedOut || isTimeoutFailure(error);
          const status: CompareCandidateStatus = cancelled
            ? 'cancelled'
            : timedOutResult
              ? 'timeout'
              : 'error';
          const message = cancelled
            ? '已取消'
            : timedOutResult
              ? `超时（${timeoutMs}ms）`
              : error instanceof Error
                ? error.message
                : String(error);
          return {
            ...base,
            status,
            text: null,
            error: message,
            durationMs,
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            tokensEstimated: false,
            costUsd: null,
            estimatedCostUsd: estimate,
          };
        } finally {
          clearTimeout(timer);
          runController.signal.removeEventListener('abort', onRunAbort);
        }
      }),
    );

    const completedAtMs = now();
    const actualCosts = results
      .map((result) => result.costUsd)
      .filter((cost): cost is number => cost !== null);
    const actualTotalCostUsd =
      actualCosts.length > 0 ? actualCosts.reduce((sum, value) => sum + value, 0) : null;
    return {
      runId,
      readonly: true,
      prompt,
      system: input.system ?? null,
      startedAt: new Date(startedAtMs).toISOString(),
      completedAt: new Date(completedAtMs).toISOString(),
      totalDurationMs: Math.max(0, completedAtMs - startedAtMs),
      temperature,
      maxOutputTokens,
      timeoutMs,
      maxCostUsd,
      costEstimateComplete,
      estimatedTotalCostUsd,
      actualTotalCostUsd,
      candidates: results,
      note: '只读对比：不写工作区、不调用工具。不同模型的 system prompt / 工具面未对齐，结果仅供参考。',
    };
  } finally {
    if (input.signal) input.signal.removeEventListener('abort', onExternalAbort);
    if (activeCompareRuns.get(key) === runController) {
      activeCompareRuns.delete(key);
    }
  }
}
