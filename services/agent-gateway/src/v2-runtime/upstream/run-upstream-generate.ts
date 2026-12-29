/**
 * OpenCode LLM non-streaming generate wrapper — Phase A façade for
 * single-shot upstream calls (session title generation, conversation
 * compaction, multimodal look-at, etc.).
 *
 * Why this layer exists:
 *   - Most ad-hoc upstream calls in OpenAWork are simple
 *     request/response cycles that do not need StreamChunk plumbing.
 *     They previously rolled their own fetch + JSON parsing per
 *     protocol (chat_completions / responses / anthropic_messages).
 *   - OpenCode LLM's native protocol routes speak the supported upstream
 *     dialects through a single Effect service. This wrapper keeps the
 *     gateway's existing vendor-agnostic request shape.
 *
 * What it intentionally does NOT do:
 *   - Tool execution or streaming — those live in `./stream-runner.ts`
 *     and the legacy stream-model-round path.
 *   - OpenAI Responses API state continuation (`previous_response_id`)
 *     — tracked in PROGRESS.md as a Phase D follow-up.
 *
 * Phase C.3 additions:
 *   - Optional `thinking` config produces native `providerOptions`
 *     (Anthropic budget, OpenAI reasoningEffort, vendor-specific
 *     thinking toggles) without requiring callers to know the
 *     mapping.
 *   - Native cache hints are applied automatically when the upstream is
 *     anthropic / openrouter, so the upstream hits the prompt cache without
 *     callers touching native message parts.
 *   - Native provider options carry the model's thinking configuration and
 *     provider-specific headers through the same request object.
 */

import { normalizeTokenCount, type RequestOverrides } from '@openAwork/agent-core';
import type { Message, SystemPart, ToolDefinition } from '@openAwork/opencode-llm';
import { Effect, Layer, Option } from 'effect';
import * as OpenCodeLLM from '@openAwork/opencode-llm';
import { buildNativeModel } from './native-model.js';
import type { UpstreamProtocolKind } from './native-model.js';
import {
  buildBaseProviderOptions,
  buildProviderOptions,
  mergeProviderOptions,
} from './provider-options.js';
import { applyProviderMessageTransforms } from './message-transforms.js';
import { sanitizeSurrogates } from './message-transforms.js';
import { guardNativeToolContext } from './tool-context-guard.js';
import { withOpencodeSessionHeader } from './session-affinity.js';
import { resolveToolContextPolicy } from '../../compaction/tool-context-policy.js';
import { dispatchChatParams, type ChatParamsOutput } from '../../runtime/plugin-host.js';
import {
  resolveGenerationFromChatParams,
  seedChatParamsOutput,
  resolveUpstreamToolDeclarations,
} from './stream-runner.js';

export interface RunUpstreamGenerateInput {
  /** OpenAWork-side provider type (`openai`, `anthropic`, `gemini`, ...). */
  providerType: string;
  /**
   * Per-provider explicit upstream protocol override. When the user
   * has configured a provider with a specific `upstreamProtocol`
   * (e.g. `'responses'` for an OpenAI-compatible relay that exposes
   * `/responses`, or `'anthropic_messages'` for an Anthropic-shaped
   * gateway), callers should forward it here so the native provider
   * factory routes through the matching adapter instead of falling
   * back to `chat_completions` based on `providerType` alone.
   */
  upstreamProtocol?: UpstreamProtocolKind;
  /** Upstream API key, when applicable. */
  apiKey?: string;
  /** Upstream base URL — required for non-OpenAI vendors / proxies. */
  baseURL?: string;
  allowInsecureLocalhost?: boolean;
  openaiFastMode?: boolean;
  /** Optional headers (e.g. `OpenAI-Project`, `anthropic-version`). */
  headers?: Record<string, string>;
  /** Model identifier passed to the native OpenCode provider route. */
  model: string;
  sessionId?: string;
  /** Declarations only; generate does not dispatch tools. */
  tools?: Record<string, ToolDefinition>;
  preserveRequestPrefix?: boolean;
  /**
   * Optional system prompt(s). Supports a plain string (single prompt)
   * or an array of native system parts (multi-segment prompts).
   * When provided, these are passed via the native request's dedicated `system`
   * parameter rather than embedded in the `messages` array.
   */
  system?: string | SystemPart | SystemPart[];
  messages: ReadonlyArray<
    | Message
    | {
        readonly role: Message['role'];
        readonly content: OpenCodeLLM.Message.ContentInput;
      }
  >;
  /** Sampling parameters forwarded to the native generation options. */
  temperature?: number;
  maxOutputTokens?: number;
  topP?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  /**
   * OpenAWork `RequestOverrides` — only `omitBodyKeys` is honored to
   * suppress incompatible params (e.g. GPT-5 family rejects
   * `temperature`). Vendor-specific `body` extras still need to be
   * passed via `providerOptions` (use `buildProviderOptions`).
   */
  requestOverrides?: RequestOverrides;
  /**
   * Optional thinking / reasoning configuration. When present we
   * derive native `providerOptions` automatically.
   */
  thinking?: Parameters<typeof buildProviderOptions>[0]['thinking'];
  /** Abort signal forwarded to the native Effect runtime. */
  signal?: AbortSignal;
  /**
   * Optional wall-clock timeout (ms) for this single generate call, combined
   * with `signal` via `AbortSignal.any`. Defaults to
   * `DEFAULT_UPSTREAM_GENERATE_TIMEOUT_MS` (env-overridable); pass `<=0` to
   * disable the intrinsic backstop. Callers that already supply their own,
   * tighter deadline can leave this unset — whichever signal fires first wins.
   */
  timeoutMs?: number;
  /**
   * 传输层超时（区别于 `timeoutMs` 的 Effect 层预算）。
   *
   * - `totalMs`：整次请求硬墙（`request.http.timeout`），默认无限；
   * - `chunkMs`：相邻响应帧的间隔上限（`request.http.chunkTimeout`）——**这是
   *   「上游卡死」的正确判据**：只要上游还在发帧（含 `reasoning-delta`）就不会
   *   触发，真正静默超过 `chunkMs` 才判失败。
   *
   * 对推理模型尤其重要：思考期间没有 `text-delta`，但从外部看与「挂死」无法区分，
   * 只有帧间隔能把两者分开。
   */
  httpTimeouts?: { totalMs?: number; chunkMs?: number };
  contextWindowTokens?: number;
  contextWindowOverrideTokens?: number;
}

export interface RunUpstreamGenerateResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  finishReason: string;
  /** Raw native response — surfaced for callers that need provider metadata. */
  raw: UpstreamGenerateTextResult;
}

type UpstreamGenerateTextResult = OpenCodeLLM.LLMResponse;

const normalizeMessages = (
  messages: ReadonlyArray<
    | Message
    | {
        readonly role: Message['role'];
        readonly content: OpenCodeLLM.Message.ContentInput;
      }
  >,
): Message[] => messages.map((message) => OpenCodeLLM.Message.make(message));

export class UpstreamGenerateTimeoutError extends Error {
  override readonly name = 'UpstreamGenerateTimeoutError';

  constructor(timeoutMs: number) {
    super(`upstream generate timeout (${timeoutMs}ms)`);
  }
}

export class UpstreamGenerateAbortError extends Error {
  override readonly name = 'AbortError';

  constructor() {
    super('upstream generate aborted');
  }
}

export class UpstreamGenerateOutputError extends Error {
  override readonly name = 'UpstreamGenerateOutputError';
}

function makeAbortSignalEffect(
  signal: AbortSignal,
): Effect.Effect<never, UpstreamGenerateAbortError> {
  return Effect.callback<never, UpstreamGenerateAbortError>((resume) => {
    const abort = () => resume(Effect.fail(new UpstreamGenerateAbortError()));
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    return Effect.sync(() => signal.removeEventListener('abort', abort));
  });
}

export type RunUpstreamGenerateError =
  | OpenCodeLLM.LLMError
  | UpstreamGenerateTimeoutError
  | UpstreamGenerateAbortError
  | UpstreamGenerateOutputError;

const nativeGenerateLayer = OpenCodeLLM.LLMClient.layer.pipe(
  Layer.provide(OpenCodeLLM.RequestExecutor.fetchLayer),
);

function buildGenerationOptions(
  input: RunUpstreamGenerateInput,
  omittedKeys: string[] | undefined,
): OpenCodeLLM.GenerationOptions | undefined {
  const options = {
    temperature:
      typeof input.temperature === 'number' && !shouldOmit(omittedKeys, 'temperature')
        ? input.temperature
        : undefined,
    maxTokens:
      typeof input.maxOutputTokens === 'number' &&
      !shouldOmit(omittedKeys, 'max_tokens', 'max_output_tokens', 'maxOutputTokens')
        ? input.maxOutputTokens
        : undefined,
    topP:
      typeof input.topP === 'number' && !shouldOmit(omittedKeys, 'top_p', 'topP')
        ? input.topP
        : undefined,
    frequencyPenalty:
      typeof input.frequencyPenalty === 'number' &&
      !shouldOmit(omittedKeys, 'frequency_penalty', 'frequencyPenalty')
        ? input.frequencyPenalty
        : undefined,
    presencePenalty:
      typeof input.presencePenalty === 'number' &&
      !shouldOmit(omittedKeys, 'presence_penalty', 'presencePenalty')
        ? input.presencePenalty
        : undefined,
  };
  return Object.values(options).some((value) => value !== undefined)
    ? new OpenCodeLLM.GenerationOptions(options)
    : undefined;
}

/**
 * Resolve which params should be omitted given OpenAWork
 * `requestOverrides.omitBodyKeys`. The list uses upstream wire-format
 * names (e.g. `temperature`, `max_tokens`, `top_p`); we map them to AI
 * SDK option keys here so callers do not need to reason about both
 * naming surfaces.
 */
function shouldOmit(upstreamKeys: string[] | undefined, ...candidates: string[]): boolean {
  if (!upstreamKeys || upstreamKeys.length === 0) return false;
  return candidates.some((k) => upstreamKeys.includes(k));
}

/**
 * Intrinsic wall-clock backstop for a single non-streaming upstream call. The
 * The native Effect request honours the caller signal but has no built-in
 * deadline, and a request-scoped signal only fires on client disconnect — not when
 * an upstream socket connects-but-hangs. The streaming sibling
 * `runUpstreamStream` already bounds that with an idle watchdog; this gives the
 * non-streaming path an equivalent floor so a forgetful / future caller cannot
 * leave a half-open upstream call pending forever.
 *
 * 180s 只是「忘了传 timeoutMs」的兜底，**不是业务预算**。任何预计会超过它的
 * 调用方（压缩单批 300s、总上限 600s）必须显式传 `timeoutMs`，否则兜底会先于
 * 业务预算触发 —— 那种情况下错误是 `upstream generate timeout (180000ms)`，
 * 与调用方自己设的预算数字对不上，极容易误判。
 * Override via `OPENAWORK_UPSTREAM_GENERATE_TIMEOUT_MS`; `<=0` disables.
 */
const DEFAULT_UPSTREAM_GENERATE_TIMEOUT_MS = 180_000;
function resolveUpstreamGenerateTimeoutMs(): number {
  const raw = globalThis.process?.env?.['OPENAWORK_UPSTREAM_GENERATE_TIMEOUT_MS'];
  if (raw === undefined || raw === null || raw.trim() === '') {
    return DEFAULT_UPSTREAM_GENERATE_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.floor(parsed);
}

/**
 * Drive a native OpenCode LLM generate request against the configured provider
 * and return the assistant text plus token usage.
 *
 * Throws on transport errors, upstream HTTP failures, or empty
 * responses — callers may decide whether to retry / fall back.
 */
const prepareGenerateRequest = Effect.fn('UpstreamGenerate.prepare')(function* (
  input: RunUpstreamGenerateInput,
) {
  const omit = input.requestOverrides?.omitBodyKeys;

  const transformedMessages = applyProviderMessageTransforms(
    guardNativeToolContext(normalizeMessages(input.messages), {
      maxTotalToolCostChars: resolveToolContextPolicy({
        ...(input.contextWindowTokens ? { contextWindowTokens: input.contextWindowTokens } : {}),
        ...(input.contextWindowOverrideTokens
          ? { contextWindowOverrideTokens: input.contextWindowOverrideTokens }
          : {}),
      }).maxTotalToolCostChars,
    }),
    {
      providerType: input.providerType,
      model: input.model,
    },
  );

  const systemMessages: SystemPart[] =
    input.system === undefined
      ? []
      : (typeof input.system === 'string'
          ? [{ type: 'text', text: input.system }]
          : Array.isArray(input.system)
            ? input.system
            : [input.system]
        ).map((message) => ({
          ...message,
          type: 'text' as const,
          text: sanitizeSurrogates(message.text),
        }));
  const providerOptions = mergeProviderOptions(
    buildBaseProviderOptions({
      providerType: input.providerType,
      model: input.model,
      sessionId: input.sessionId,
      openaiFastMode: input.openaiFastMode,
    }),
    buildProviderOptions({
      ...(input.thinking ? { thinking: input.thinking } : {}),
      providerType: input.providerType,
      ...(input.upstreamProtocol ? { upstreamProtocol: input.upstreamProtocol } : {}),
      model: input.model,
    }),
  );

  const timeoutMs = input.timeoutMs ?? resolveUpstreamGenerateTimeoutMs();
  // Invariant: every outbound model request must run the same `chat.params`
  // hook chain as the streaming runner — non-streaming callers (compaction,
  // titles, workflow, look-at, memory extraction) must not bypass plugins.
  const chatParamsOutput: ChatParamsOutput = { options: {} };
  seedChatParamsOutput(buildGenerationOptions(input, omit), chatParamsOutput);
  yield* Effect.promise(() =>
    dispatchChatParams(
      { sessionID: input.sessionId ?? '', modelId: input.model },
      chatParamsOutput,
    ),
  );
  const generation = resolveGenerationFromChatParams(chatParamsOutput);
  const body = input.requestOverrides?.body;
  const headers = withOpencodeSessionHeader(input.requestOverrides?.headers, {
    providerType: input.providerType,
    baseUrl: input.baseURL,
    sessionId: input.sessionId,
  });
  const httpTimeouts = input.httpTimeouts;
  const http =
    body === undefined && headers === undefined && httpTimeouts === undefined
      ? undefined
      : new OpenCodeLLM.HttpOptions({
          ...(body === undefined ? {} : { body }),
          ...(headers === undefined ? {} : { headers }),
          ...(httpTimeouts?.totalMs === undefined ? {} : { timeout: httpTimeouts.totalMs }),
          ...(httpTimeouts?.chunkMs === undefined ? {} : { chunkTimeout: httpTimeouts.chunkMs }),
        });
  const model = buildNativeModel(input);
  const promptCacheKey =
    input.preserveRequestPrefix && input.sessionId ? input.sessionId : undefined;
  return {
    model,
    systemMessages,
    transformedMessages,
    timeoutMs,
    generation,
    providerOptions,
    http,
    promptCacheKey,
  };
});

function withGenerateDeadline<A, E>(
  effect: Effect.Effect<A, E>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Effect.Effect<A, E | UpstreamGenerateTimeoutError | UpstreamGenerateAbortError> {
  const bounded =
    timeoutMs > 0
      ? effect.pipe(
          Effect.timeoutOption(`${timeoutMs} millis`),
          Effect.flatMap((value) =>
            Option.isSome(value)
              ? Effect.succeed(value.value)
              : Effect.fail(new UpstreamGenerateTimeoutError(timeoutMs)),
          ),
        )
      : effect;
  return signal ? Effect.raceFirst(bounded, makeAbortSignalEffect(signal)) : bounded;
}

function toGenerateResult(result: OpenCodeLLM.LLMResponse): RunUpstreamGenerateResult {
  return {
    text: result.text,
    inputTokens: normalizeTokenCount(
      result.usage?.nonCachedInputTokens ?? result.usage?.inputTokens,
    ),
    outputTokens: normalizeTokenCount(result.usage?.outputTokens),
    cacheReadTokens: normalizeTokenCount(result.usage?.cacheReadInputTokens),
    cacheWriteTokens: normalizeTokenCount(result.usage?.cacheWriteInputTokens),
    finishReason: result.finishReason.normalized,
    raw: result,
  } satisfies RunUpstreamGenerateResult;
}

/**
 * Drive a native OpenCode LLM generate request against the configured provider
 * and return the assistant text plus token usage.
 *
 * Throws on transport errors, upstream HTTP failures, or empty
 * responses — callers may decide whether to retry / fall back.
 */
export function runUpstreamGenerate(
  input: RunUpstreamGenerateInput,
): Effect.Effect<RunUpstreamGenerateResult, RunUpstreamGenerateError> {
  return Effect.gen(function* () {
    const {
      model,
      systemMessages,
      transformedMessages,
      timeoutMs,
      generation,
      providerOptions,
      http,
      promptCacheKey,
    } = yield* prepareGenerateRequest(input);
    const request = new OpenCodeLLM.LLMRequest({
      model,
      system: systemMessages,
      messages: transformedMessages,
      ...(generation === undefined ? {} : { generation }),
      ...(providerOptions ? { providerOptions } : {}),
      ...(http ? { http } : {}),
      ...(promptCacheKey ? { promptCacheKey } : {}),
      tools: input.preserveRequestPrefix
        ? resolveUpstreamToolDeclarations(input, transformedMessages)
        : [],
    });
    const generated = OpenCodeLLM.LLMClient.generate(request).pipe(
      Effect.provide(nativeGenerateLayer),
    );
    const result = yield* withGenerateDeadline(generated, timeoutMs, input.signal);
    return toGenerateResult(result);
  });
}

export interface RunUpstreamGenerateObjectInput extends RunUpstreamGenerateInput {
  /** JSON Schema describing the object the model must return through the forced tool call. */
  jsonSchema: OpenCodeLLM.JsonSchema;
  /** Tool name the model must call (generic structured-decision tool). */
  toolName: string;
  /** Tool description shown to the model. */
  toolDescription: string;
}

export interface RunUpstreamGenerateObjectResult extends RunUpstreamGenerateResult {
  /** Structured object returned by the model (already decoded against `jsonSchema`). */
  object: unknown;
}

/**
 * Like `runUpstreamGenerate`, but forces a synthetic `generate_object` tool call
 * and returns the decoded object. Uniform across providers (no native JSON mode).
 */
export function runUpstreamGenerateObject(
  input: RunUpstreamGenerateObjectInput,
): Effect.Effect<RunUpstreamGenerateObjectResult, RunUpstreamGenerateError> {
  return Effect.gen(function* () {
    const {
      model,
      systemMessages,
      transformedMessages,
      timeoutMs,
      generation,
      providerOptions,
      http,
      promptCacheKey,
    } = yield* prepareGenerateRequest(input);
    const request = new OpenCodeLLM.LLMRequest({
      model,
      system: systemMessages,
      messages: transformedMessages,
      ...(generation === undefined ? {} : { generation }),
      ...(providerOptions ? { providerOptions } : {}),
      ...(http ? { http } : {}),
      ...(promptCacheKey ? { promptCacheKey } : {}),
      tools: [
        new OpenCodeLLM.ToolDefinition({
          name: input.toolName,
          description: input.toolDescription,
          inputSchema: input.jsonSchema,
        }),
      ],
      toolChoice: new OpenCodeLLM.ToolChoice({ type: 'tool', name: input.toolName }),
    });
    const generated = OpenCodeLLM.LLMClient.generate(request).pipe(
      Effect.provide(nativeGenerateLayer),
    );
    const result = yield* withGenerateDeadline(generated, timeoutMs, input.signal);
    const call = result.toolCalls.find((event) => event.name === input.toolName);
    if (!call) {
      return yield* Effect.fail(
        new UpstreamGenerateOutputError(
          `upstream generate object: model did not call forced tool \`${input.toolName}\``,
        ),
      );
    }
    let object: unknown = call.input;
    if (typeof object === 'string') {
      try {
        object = JSON.parse(object);
      } catch {
        return yield* Effect.fail(
          new UpstreamGenerateOutputError(
            `upstream generate object: tool \`${input.toolName}\` input is not valid JSON`,
          ),
        );
      }
    }
    return {
      ...toGenerateResult(result),
      object,
    };
  });
}
