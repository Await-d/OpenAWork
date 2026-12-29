/**
 * Workflow non-streaming LLM caller — routes the upstream call through
 * the native `runUpstreamGenerate` wrapper
 * so the workflow / team / settings paths share the same provider
 * factory, retry surface, and provider middleware as the rest of the
 * gateway.
 *
 * Public surface kept stable for existing callers (workflows.ts,
 * team.ts, settings.ts):
 *   - `WorkflowLlmRequestConfig` (input shape).
 *   - `requestWorkflowLlmCompletion(config) -> Promise<string>`.
 *
 * Removed (dead after the migration; tracked in git history):
 *   - `WorkflowLlmRequest`, `buildWorkflowLlmRequest`,
 *     `extractWorkflowLlmText`, `extractWorkflowLlmTextNode`. These
 *     hand-built the wire payload and parsed responses across
 *     provider variants — `runUpstreamGenerate` does both.
 */

import type { AIProvider } from '@openAwork/agent-core';
import { calculateTokenUsageCost, inferProviderTypeFromHostname } from '@openAwork/agent-core';
import { Effect } from 'effect';
import type { UpstreamProtocolKind } from '../v2-runtime/upstream/native-model.js';
import { runUpstreamGenerate, runUpstreamGenerateObject } from '../v2-runtime/upstream/index.js';
import { zodSchemaToJsonSchema } from '../v2-runtime/upstream/tool-adapter.js';
import type { ZodType } from 'zod';
import { persistMonthlyUsageRecord } from '../session/usage-records-store.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { validateInlineInputImages } from '../message/input-image-resolver.js';
import type { InputImageContent } from '@openAwork/shared';
import { WorkflowLlmTimeoutError } from './workflow-llm-errors.js';

const WORKFLOW_MAX_OUTPUT_TOKENS = 2048;

export class WorkflowOutputError extends Error {
  constructor(
    readonly code: 'empty-output' | 'output-truncated',
    readonly finishReason: string,
    readonly outputTokens: number,
  ) {
    super(`workflow ${code}: finishReason=${finishReason}, outputTokens=${outputTokens}`);
    this.name = 'WorkflowOutputError';
  }
}

/**
 * 粗略 token 估算（~4 字符/token，与 compaction 的 estimateMessageTokens 同口径）。
 * 仅在 provider 不回 usage 时作为团队用量统计的兜底，保证度量面板有近似值可看，
 * 而不是因为缺 usage 就一直显示空。空串返回 0。
 */
function estimateTokensFromText(text: string | null | undefined): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

function hasUsagePricing(input: {
  inputPricePerMillion?: number;
  outputPricePerMillion?: number;
  cacheReadPricePerMillion?: number;
  cacheWritePricePerMillion?: number;
}): boolean {
  return (
    typeof input.inputPricePerMillion === 'number' ||
    typeof input.outputPricePerMillion === 'number' ||
    typeof input.cacheReadPricePerMillion === 'number' ||
    typeof input.cacheWritePricePerMillion === 'number'
  );
}

/**
 * Default wall-clock timeout for non-streaming workflow / team LLM
 * calls. The native request honours `abortSignal` but has no built-in
 * wall-clock deadline, so without this a hung upstream socket
 * would leave reception / pm1 / pm2 / quality-review calls pending
 * forever (and, via the in-flight dedup sets, wedge the whole runtime).
 */
export const DEFAULT_WORKFLOW_LLM_TIMEOUT_MS = 1_800_000;

export interface WorkflowLlmRequestConfig {
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  prompt: string;
  inputParts?: InputImageContent[];
  system?: string;
  /** Planning callers must not accept empty or truncated documents. */
  requireCompleteOutput?: boolean;
  temperature: number;
  /**
   * OpenAWork provider type (`openai`, `anthropic`, ...) — when the
   * caller already knows the configured provider type, forward it so
   * we skip the lossy hostname-based inference below. The hostname
   * fallback only sees the public OpenAI/Anthropic/etc. endpoints and
   * defaults custom relays to OpenAI-compatible.
   */
  providerType?: AIProvider['type'];
  /**
   * Per-provider explicit upstream protocol override (e.g. when the
   * configured provider uses Responses or anthropic_messages instead
   * of chat_completions). Forwarded straight to the native provider
   * factory.
   */
  upstreamProtocol?: UpstreamProtocolKind;
  openaiFastMode?: boolean;
  /**
   * Session this request belongs to. Forwarded upstream so the call gets a
   * stable prompt cache key (and the OpenCode Go session-affinity header).
   * Falls back to `usageContext.sessionId` when omitted.
   */
  sessionId?: string;
  /**
   * Override the default output token budget (`WORKFLOW_MAX_OUTPUT_TOKENS`).
   * Structured-JSON callers with many items (e.g. team model assignment over
   * a large pool / many layers, especially on reasoning models that also emit
   * thinking tokens) can raise this to avoid the response being truncated
   * mid-JSON.
   */
  maxOutputTokens?: number;
  /**
   * Wall-clock timeout in milliseconds. Defaults to
   * `DEFAULT_WORKFLOW_LLM_TIMEOUT_MS`. Pass `0` (or a non-finite value)
   * to disable the internal deadline — callers that already wrap the
   * call with their own timeout signal may opt out this way.
   */
  timeoutMs?: number;
  /**
   * Optional caller abort signal. Combined with the internal timeout so
   * either source can abort the upstream request.
   */
  signal?: AbortSignal;
  /**
   * 团队用量统计上下文。提供时，本次调用拿到 usage 后会发一条 `team_usage`
   * 事件给团队度量面板（按层聚合 token / 费用 / 调用次数）。
   *
   * 不提供时（chat 端 prompt-optimizer / translator 等非团队场景）行为不变，
   * 不发任何事件。这样团队的 reception / pm1 / pm2 链路也能被正确统计——
   * 此前它们走非流式 workflow caller，usage 被直接丢弃。
   */
  usageContext?: {
    userId: string;
    sessionId: string;
    /** 角色层级（reception/pm1/pm2/...）。空则不发事件。 */
    layer: string | null | undefined;
    agentId?: string | null;
    /** 调用方已知的回合键；无父 handoff 的会话（reception）用它兜底归属回合。 */
    clientRequestId?: string | null;
    /** 每百万输入 token 单价（USD），用于估算成本；缺省则成本记 0。 */
    inputPricePerMillion?: number;
    /** 每百万输出 token 单价（USD）。 */
    outputPricePerMillion?: number;
    cacheReadPricePerMillion?: number;
    cacheWritePricePerMillion?: number;
  };
}

function inferWorkflowProviderType(
  apiBaseUrl: string,
  model: string,
): AIProvider['type'] | undefined {
  const hostname = parseHostname(apiBaseUrl);
  if (hostname) {
    // 由 catalog 的 hostnames 反推，新增平台无需在此加 case。
    const fromCatalog = inferProviderTypeFromHostname(hostname);
    if (fromCatalog) {
      return fromCatalog as AIProvider['type'];
    }
  }
  return model.startsWith('claude') ? 'anthropic' : undefined;
}

function parseHostname(value: string): string | null {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

async function buildWorkflowImageContent(
  prompt: string,
  images: readonly InputImageContent[],
  signal: AbortSignal,
) {
  if (!(await validateInlineInputImages(images, signal))) {
    throw new Error('图片无法读取，请重新上传后重试。');
  }
  return [
    { type: 'text' as const, text: prompt },
    ...images.map((image) => ({
      type: 'media' as const,
      mediaType: image.mimeType ?? /^data:([^;]+);/i.exec(image.imageUrl!)?.[1] ?? 'image/png',
      data: image.imageUrl!,
    })),
  ];
}

interface WorkflowGenerateSummary {
  text: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

async function publishWorkflowLlmUsage(
  input: WorkflowLlmRequestConfig,
  providerType: string,
  result: WorkflowGenerateSummary,
): Promise<void> {
  // 提供 usageContext 时始终记录用户月度用量；仅当带有团队层级（layer）时
  // 额外发布团队度量事件。best-effort——统计失败不影响主返回。
  const usageContext = input.usageContext;
  if (!usageContext) return;
  try {
    // 兜底：部分 OpenAI 兼容中转 / 自建 provider 在非流式响应里不回 usage，
    // 此时 result.inputTokens/outputTokens 为 0，会导致用量「永远统计不到」。
    // 用 ~4 字符/token 的粗略口径从 prompt / 响应文本估算，保证度量面板看得到
    // 近似真实用量（标注为估算），而不是一片空白。
    const cacheReadTokens = result.cacheReadTokens;
    const cacheWriteTokens = result.cacheWriteTokens;
    const hasProviderUsage =
      result.inputTokens > 0 ||
      result.outputTokens > 0 ||
      cacheReadTokens > 0 ||
      cacheWriteTokens > 0;
    const inputTokens =
      result.inputTokens > 0 || hasProviderUsage
        ? result.inputTokens
        : estimateTokensFromText(input.prompt);
    const outputTokens =
      result.outputTokens > 0 || hasProviderUsage
        ? result.outputTokens
        : estimateTokensFromText(result.text);
    const costUsd = hasUsagePricing(usageContext)
      ? calculateTokenUsageCost({
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          inputPricePerMillion: usageContext.inputPricePerMillion,
          outputPricePerMillion: usageContext.outputPricePerMillion,
          cacheReadPricePerMillion: usageContext.cacheReadPricePerMillion,
          cacheWritePricePerMillion: usageContext.cacheWritePricePerMillion,
        })
      : undefined;
    try {
      persistMonthlyUsageRecord({
        userId: usageContext.userId,
        inputPricePerMillion: usageContext.inputPricePerMillion,
        outputPricePerMillion: usageContext.outputPricePerMillion,
        cacheReadPricePerMillion: usageContext.cacheReadPricePerMillion,
        cacheWritePricePerMillion: usageContext.cacheWritePricePerMillion,
        usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens },
      });
    } catch (err) {
      logGatewayWarn(
        `[workflow-llm] persist monthly usage 失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!usageContext.layer) return;
    const { publishTeamWorkflowUsageEvent } = await import('./stream-team-events.js');
    publishTeamWorkflowUsageEvent({
      userId: usageContext.userId,
      sessionId: usageContext.sessionId,
      layer: usageContext.layer,
      agentId: usageContext.agentId ?? null,
      clientRequestId: usageContext.clientRequestId ?? null,
      provider: providerType,
      model: input.model,
      inputTokens,
      outputTokens,
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
    });
  } catch (err) {
    logGatewayWarn(
      `[workflow-llm] publish workflow usage 失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

interface WorkflowCallRuntime {
  providerType: string;
  timeoutMs: number;
  useTimeout: boolean;
  sessionId: string | undefined;
  signal: AbortSignal;
  cleanup: () => void;
  wasTimedOut: () => boolean;
}

function createWorkflowCallRuntime(input: WorkflowLlmRequestConfig): WorkflowCallRuntime {
  // Prefer the caller-supplied provider type (sourced from the user's
  // configured provider record) so we do not lose vendor information
  // for custom relays that share a host with the public OpenAI API.
  // Vendor inference is kept as a fallback for legacy callers that
  // only know the base URL.
  const providerType =
    input.providerType ?? inferWorkflowProviderType(input.apiBaseUrl, input.model) ?? 'openai';
  const timeoutMs = input.timeoutMs ?? DEFAULT_WORKFLOW_LLM_TIMEOUT_MS;
  const useTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  const sessionId = input.sessionId ?? input.usageContext?.sessionId;

  const timeoutController = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (useTimeout) {
    timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, timeoutMs);
    // Do not keep the event loop alive solely for this deadline.
    timer.unref?.();
  }
  const signal: AbortSignal = input.signal
    ? AbortSignal.any([timeoutController.signal, input.signal])
    : timeoutController.signal;
  return {
    providerType,
    timeoutMs,
    useTimeout,
    sessionId,
    signal,
    cleanup: () => {
      if (timer) clearTimeout(timer);
    },
    wasTimedOut: () => timedOut,
  };
}

function mapWorkflowTimeoutError(err: unknown, runtime: WorkflowCallRuntime): never {
  if (
    runtime.wasTimedOut() ||
    (runtime.useTimeout && err instanceof Error && err.name === 'UpstreamGenerateTimeoutError')
  ) {
    throw new WorkflowLlmTimeoutError(runtime.timeoutMs);
  }
  throw err;
}

export async function requestWorkflowLlmCompletion(
  input: WorkflowLlmRequestConfig,
): Promise<string> {
  const runtime = createWorkflowCallRuntime(input);
  try {
    const result = await Effect.runPromise(
      runUpstreamGenerate({
        providerType: runtime.providerType,
        ...(input.upstreamProtocol ? { upstreamProtocol: input.upstreamProtocol } : {}),
        ...(input.openaiFastMode === true ? { openaiFastMode: true } : {}),
        apiKey: input.apiKey,
        baseURL: input.apiBaseUrl,
        model: input.model,
        ...(runtime.sessionId ? { sessionId: runtime.sessionId } : {}),
        messages: [
          {
            role: 'user',
            content: input.inputParts?.length
              ? await buildWorkflowImageContent(input.prompt, input.inputParts, runtime.signal)
              : input.prompt,
          },
        ],
        ...(input.system ? { system: input.system } : {}),
        temperature: input.temperature,
        maxOutputTokens:
          typeof input.maxOutputTokens === 'number' && input.maxOutputTokens > 0
            ? input.maxOutputTokens
            : WORKFLOW_MAX_OUTPUT_TOKENS,
        // 显式给出业务超时的调用方（如规划层 8 分钟）必须同步透传给上游
        // generate，否则会被 180s 的兜底超时提前杀掉（表现为
        // `upstream generate timeout (180000ms)`，与业务预算数字对不上）。
        ...(typeof input.timeoutMs === 'number' && input.timeoutMs > 0
          ? { timeoutMs: input.timeoutMs }
          : {}),
        signal: runtime.signal,
      }),
    );

    await publishWorkflowLlmUsage(input, runtime.providerType, result);

    if (input.requireCompleteOutput) {
      if (
        ['length', 'max_tokens', 'max_output_tokens', 'incomplete'].includes(result.finishReason)
      ) {
        throw new WorkflowOutputError('output-truncated', result.finishReason, result.outputTokens);
      }
      if (!result.text.trim()) {
        throw new WorkflowOutputError('empty-output', result.finishReason, result.outputTokens);
      }
    }
    return result.text;
  } catch (err) {
    mapWorkflowTimeoutError(err, runtime);
  } finally {
    runtime.cleanup();
  }
}

export class WorkflowObjectOutputError extends Error {
  override readonly name = 'WorkflowObjectOutputError';
  readonly code = 'workflow-object-output';

  constructor(
    message: string,
    readonly rawObject: unknown,
  ) {
    super(message);
  }
}

export interface WorkflowLlmObjectRequestConfig<T> extends WorkflowLlmRequestConfig {
  /** Zod schema used to describe the forced tool input and validate the returned object. */
  schema: ZodType<T>;
  /** Forced tool name exposed to the model. */
  toolName: string;
  /** Forced tool description (explains what decision/fields the model must return). */
  toolDescription: string;
}

/**
 * Generic structured-output workflow call.
 *
 * Uses OpenCode LLM's `generateObject` (a forced synthetic tool call) so every
 * provider returns a typed object, then validates it against the caller's Zod
 * schema. This is the single seam for AI-decided routing / strategy: the
 * gateway reads explicit named fields instead of parsing free-form keywords.
 */
export async function requestWorkflowLlmObject<T>(
  input: WorkflowLlmObjectRequestConfig<T>,
): Promise<T> {
  const runtime = createWorkflowCallRuntime(input);
  try {
    const jsonSchema = zodSchemaToJsonSchema(input.schema);
    const result = await Effect.runPromise(
      runUpstreamGenerateObject({
        providerType: runtime.providerType,
        ...(input.upstreamProtocol ? { upstreamProtocol: input.upstreamProtocol } : {}),
        ...(input.openaiFastMode === true ? { openaiFastMode: true } : {}),
        apiKey: input.apiKey,
        baseURL: input.apiBaseUrl,
        model: input.model,
        ...(runtime.sessionId ? { sessionId: runtime.sessionId } : {}),
        messages: [
          {
            role: 'user',
            content: input.inputParts?.length
              ? await buildWorkflowImageContent(input.prompt, input.inputParts, runtime.signal)
              : input.prompt,
          },
        ],
        ...(input.system ? { system: input.system } : {}),
        temperature: input.temperature,
        maxOutputTokens:
          typeof input.maxOutputTokens === 'number' && input.maxOutputTokens > 0
            ? input.maxOutputTokens
            : WORKFLOW_MAX_OUTPUT_TOKENS,
        ...(typeof input.timeoutMs === 'number' && input.timeoutMs > 0
          ? { timeoutMs: input.timeoutMs }
          : {}),
        signal: runtime.signal,
        jsonSchema,
        toolName: input.toolName,
        toolDescription: input.toolDescription,
      }),
    );

    await publishWorkflowLlmUsage(input, runtime.providerType, {
      ...result,
      text: result.text.trim().length > 0 ? result.text : JSON.stringify(result.object),
    });

    const parsed = input.schema.safeParse(result.object);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
      throw new WorkflowObjectOutputError(
        `workflow object schema mismatch: ${detail}`,
        result.object,
      );
    }
    return parsed.data;
  } catch (err) {
    mapWorkflowTimeoutError(err, runtime);
  } finally {
    runtime.cleanup();
  }
}
