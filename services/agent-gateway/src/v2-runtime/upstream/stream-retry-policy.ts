import { Duration, Effect, Stream } from 'effect';
import * as OpenCodeLLM from '@openAwork/opencode-llm';
import { classifyUpstreamError } from '../../provider/retry-classify.js';
import {
  DEFAULT_UPSTREAM_RETRY_MAX_RETRIES,
  MAX_UPSTREAM_RETRY_MAX_RETRIES,
} from '../../provider/upstream-retry-policy.js';

// 与设置项 / provider 侧策略同源（默认 5、上限 10），避免两处常量漂移。
export const DEFAULT_UPSTREAM_STREAM_MAX_RETRIES = DEFAULT_UPSTREAM_RETRY_MAX_RETRIES;
export const MAX_UPSTREAM_STREAM_MAX_RETRIES = MAX_UPSTREAM_RETRY_MAX_RETRIES;
/**
 * 相邻两次自动重试之间的**固定**等待时间。
 *
 * 旧实现用指数退避（2s → 4s → 8s → 16s）：第三次、第四次重试要干等 8s / 16s，
 * 用户体感是「卡住不动」。现在每次重试都等同一个间隔，行为可预期；零可见输出时
 * 总等待窗口 = (maxRetries + NO_VISIBLE_OUTPUT_EXTRA_RETRIES) × 5s。
 */
export const UPSTREAM_STREAM_RETRY_INTERVAL_MS = 5_000;

/**
 * 「本轮还什么都没让用户看到」时额外给的韧性重试次数。
 *
 * 语义与设置项 `upstreamRetryMaxRetries` **不冲突**：设置项表达的是「基础重试次数」，
 * 这里是产品保证——用户一个字都没看到就被打断，重新要一次比把错误摊给他更有价值。
 * 固定间隔下额外一次只把窗口从 25s 拉到 30s（默认 5 次时），不会让「上游真的挂了」的场景无限等待。
 */
export const NO_VISIBLE_OUTPUT_EXTRA_RETRIES = 1;

/**
 * 上游事件里**真正会变成用户可见内容**的那几类。
 *
 * 其余事件（`step-start` / `text-start` / `text-end` / `reasoning-start` /
 * `reasoning-end` / `tool-input-start` / `tool-input-end` / `step-finish` /
 * `finish`）只是边界与心跳，用户一个像素都看不到。
 *
 * **为什么必须区分**：旧实现把「收到任意上游事件」当成「已经产出」，于是
 * 「响应头 200 → 先发 `step-start` → 随即 504 / 断流」这种最典型的中转故障
 * 会被判成「已产出」，一个 token 都没显示却直接放弃重试（现场：`HTTP 504:
 * 网络波动请继续任务` 必须在用户面前弹出，而上游只是抖了一下）。
 *
 * 可见输出出现之后不再「原样重跑」：那会让用户看到两遍答案、工具被执行两次。
 * 现在的做法见 `withUpstreamStreamRetry`：纯文本输出走**续写重试**；工具入参未定稿
 * （`tool-input-*`）时缓冲丢弃后重试，已定稿的工具调用（`tool-call`）之后保持不重试。
 */
const VISIBLE_UPSTREAM_EVENT_TYPES: ReadonlySet<string> = new Set([
  'text-delta',
  'reasoning-delta',
  'tool-input-delta',
  'tool-call',
  'tool-result',
  'tool-error',
  'tool-input-error',
]);

/**
 * 工具调用相关事件（**已提交给下游**之后不可续写）。
 *
 * 一旦这类事件已经流给下游，失败就不再重试：半截工具入参 JSON 无法让模型「接着
 * 写」（重新生成会让同一个工具调用出现两次，工具可能被执行两次）；`tool-call` /
 * `tool-result` 之后重跑同样会重复工具卡片。
 *
 * 注意：`tool-input-start` / `tool-input-delta` / `tool-input-end` 在 `tool-call`
 * 定稿之前会被 `withUpstreamStreamRetry` **缓冲**，不算「已提交」——定稿前断流
 * 可以把它们整段丢弃后重试（见 `isToolInputUpstreamEvent`）；只有冲刷给下游之后
 * 才由本判据阻止重试。
 */
const TOOL_ACTIVITY_UPSTREAM_EVENT_TYPES: ReadonlySet<string> = new Set([
  'tool-input-start',
  'tool-input-delta',
  'tool-call',
  'tool-result',
  'tool-error',
  'tool-input-error',
]);

/**
 * 该上游事件是否已经产生「用户看得见的内容」。
 *
 * 入参刻意是 `unknown`：本函数不需要绑定具体的 `LLMEvent` union（上游新增事件类型
 * 时不该在这里编译失败，未知类型按「非可见」处理即可，最坏结果是多重试一次）。
 */
export function isVisibleUpstreamEvent(event: unknown): boolean {
  if (event === null || typeof event !== 'object') return false;
  const type = (event as { readonly type?: unknown }).type;
  return typeof type === 'string' && VISIBLE_UPSTREAM_EVENT_TYPES.has(type);
}

/** 该上游事件是否属于工具调用相关事件（已提交给下游后不可续写）。 */
export function isToolActivityUpstreamEvent(event: unknown): boolean {
  if (event === null || typeof event !== 'object') return false;
  const type = (event as { readonly type?: unknown }).type;
  return typeof type === 'string' && TOOL_ACTIVITY_UPSTREAM_EVENT_TYPES.has(type);
}

/**
 * 工具入参「未定稿」事件：开始 / 增量 / 结束。
 *
 * 在 `tool-call`（入参 JSON 解析完成）到达之前，这些事件只缓冲在重试层内部，
 * 不发给下游。上游在生成工具入参途中断流（现场：`504: 上游流式响应长时间无数据
 * 返回，已终止本次请求` 就发生在 `tool-input-delta` 之后）时，重试可以把它们整段
 * 丢弃——既不会留下半截入参的幽灵工具调用，也不会让重试后的工具调用出现两次。
 */
const TOOL_INPUT_UPSTREAM_EVENT_TYPES: ReadonlySet<string> = new Set([
  'tool-input-start',
  'tool-input-delta',
  'tool-input-end',
]);

export function isToolInputUpstreamEvent(event: unknown): boolean {
  if (event === null || typeof event !== 'object') return false;
  const type = (event as { readonly type?: unknown }).type;
  return typeof type === 'string' && TOOL_INPUT_UPSTREAM_EVENT_TYPES.has(type);
}

/**
 * 取 `text-delta` 携带的文本增量（只有它构成续写用的「已输出正文」）。
 *
 * 思考（`reasoning-delta`）不参与续写上下文：思维链块带签名 / 加密元数据，不能
 * 安全地作为 assistant 消息回灌；正文为空时按原请求重试即可。
 */
export function extractUpstreamTextDelta(event: unknown): string | undefined {
  if (event === null || typeof event !== 'object') return undefined;
  const record = event as { readonly type?: unknown; readonly text?: unknown };
  if (record.type !== 'text-delta') return undefined;
  return typeof record.text === 'string' ? record.text : undefined;
}

/** 终止事件（`finish`）之后流在语义上已完成，不再重试。 */
export function isTerminalUpstreamEvent(event: unknown): boolean {
  if (event === null || typeof event !== 'object') return false;
  return (event as { readonly type?: unknown }).type === 'finish';
}

export function normalizeUpstreamStreamMaxRetries(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_UPSTREAM_STREAM_MAX_RETRIES;
  }
  return Math.min(MAX_UPSTREAM_STREAM_MAX_RETRIES, Math.max(0, Math.floor(value)));
}

export function isRetryableUpstreamStreamError(error: unknown): boolean {
  if (error instanceof OpenCodeLLM.LLMError) {
    return error.retryable || error.reason._tag === 'Transport';
  }
  return classifyUpstreamError(error).retryable;
}

/**
 * 重试也不会恢复的确定性失败。命中时保持原路径（不转成可重试失败）：
 * - 上下文溢出 / 请求体过大：上层压缩恢复依赖 `overflow` 判定，包成
 *   `ProviderInternal` 会把它丢掉；
 * - 内容策略 / 认证 / 配额 / 无效请求：重试不会恢复，白等几轮没有意义。
 */
const NON_RETRYABLE_PROVIDER_ERROR_PATTERNS: ReadonlyArray<RegExp> = [
  /context[_ -]?(?:length|window|overflow)/i,
  /prompt (?:is )?too long/i,
  /content[-_ ]?policy|content_filter|safety/i,
  /invalid[_ ]?api[_ ]?key|unauthorized|authentication|permission denied/i,
  /insufficient[_ ]?quota|quota[_ ]?exceeded|free[_ ]?usage/i,
  /invalid[_ ]?request|bad request/i,
];

const MESSAGE_STATUS_PREFIX = /^\s*(?:http\s*)?([1-5]\d{2})\s*[:：]/i;

function isDeterministicProviderFailure(input: {
  readonly classification?: unknown;
  readonly message: string;
}): boolean {
  if (input.classification === 'context-overflow' || input.classification === 'payload-too-large') {
    return true;
  }
  const classification = classifyUpstreamError({ message: input.message });
  if (
    classification.category === 'context_overflow' ||
    classification.category === 'free_usage_exhausted'
  ) {
    return true;
  }
  if (NON_RETRYABLE_PROVIDER_ERROR_PATTERNS.some((pattern) => pattern.test(input.message))) {
    return true;
  }
  // `400: ...` / `HTTP 401: ...` 这类带确定性 4xx 状态码前缀的错误不重试；
  // 408 / 429 与 5xx 是瞬时错误，继续走重试。
  const statusMatch = MESSAGE_STATUS_PREFIX.exec(input.message);
  if (statusMatch !== null) {
    const status = Number(statusMatch[1]);
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) return true;
  }
  return false;
}

/**
 * 把流内 `provider-error` 事件转成 Effect 失败，与传输 / 状态码失败走同一条重试路径。
 *
 * 为什么必须有这一层：`provider-error`（Anthropic 的 `overloaded_error`、OpenAI 的
 * error payload、中转的 `{"type":"error"}` 帧都会走到这里）被 mapper 直接翻译成一条
 * 终态 `MODEL_ERROR` 错误块，整条流「正常结束」——**重试层看到的是成功**，于是这类
 * 失败一次都不会重试，直接落库 `[错误: V2_MODEL_ERROR]` 摊给用户。现场那条
 * `504: 上游流式响应长时间无数据返回，已终止本次请求` 就是这个形状。
 *
 * 放开策略：不再把协议层的 `retryable === false` 当成短路条件 —— 兼容网关 / 中转
 * 经常把 504、超时、断流这类瞬时失败默认标成 false。现在只有
 * `isDeterministicProviderFailure` 判定的确定性失败保持原路径，其余流内错误一律
 * 可重试。真正阻止重复输出的是上层 `withUpstreamStreamRetry` 的续写策略：
 * 已定稿的工具调用（`tool-call`）之后不重试（未定稿的工具入参在重试时丢弃），
 * 纯文本输出则带着已输出正文续写。
 */
export function inlineFailureFromUpstreamEvent(event: unknown): OpenCodeLLM.LLMError | undefined {
  if (event === null || typeof event !== 'object') return undefined;
  const record = event as {
    readonly type?: unknown;
    readonly message?: unknown;
    readonly classification?: unknown;
  };
  if (record.type !== 'provider-error') return undefined;

  const message = typeof record.message === 'string' ? record.message : 'Provider stream error';
  if (isDeterministicProviderFailure({ classification: record.classification, message })) {
    return undefined;
  }

  return new OpenCodeLLM.LLMError({
    module: 'UpstreamStream',
    method: 'stream',
    reason: new OpenCodeLLM.ProviderInternalReason({
      _tag: 'ProviderInternal',
      message,
      status: 502,
    }),
  });
}

/**
 * 一次「可见输出之后」的续写重试所需的上下文。
 *
 * `partialText` 是已经流给用户的可见正文（只取 `text-delta`，按到达顺序拼接）。
 * 重试时把它作为 assistant 消息补回请求，再附一条续写指令，让模型从中断处接着写，
 * 而不是从零重新生成（从零重跑会让用户看到两遍答案，工具还可能被执行两次）。
 */
export interface UpstreamStreamContinuation {
  readonly partialText: string;
}

/**
 * 把「上游流」包成「失败可重试」的流。
 *
 * 重试在以下条件同时成立时发生：
 * 1. 错误可重试（5xx / 429 / 连接与读流阶段传输失败 / 流内非确定性 `provider-error`）；
 * 2. 还没有收到 `finish`（终止事件之后重试没有意义）；
 * 3. 重试预算未用完：基础次数 `maxRetries`，从未产出可见输出时额外给
 *    `NO_VISIBLE_OUTPUT_EXTRA_RETRIES` 次（见该常量注释）。
 *
 * 已经产出可见输出之后的处理（关键）：
 * - **纯文本输出**（没有工具调用相关事件）：走「续写重试」——`makeSource` 收到
 *   `{ partialText }`，把已输出的正文作为 assistant 消息 + 一条续写指令重新请求，
 *   模型从中断处接着写；事件继续流进同一条流，客户端只会看到文字接上，不会看到
 *   两遍答案。
 * - **工具入参只流了一半**（`tool-input-start` / `tool-input-delta` / `tool-input-end`
 *   之后、`tool-call` 之前失败）：这些事件在 `tool-call` 定稿前只缓冲在重试层内部、
 *   不发给下游，失败时整段丢弃后照常重试（已输出正文走续写重试）——不会留下半截
 *   入参的幽灵工具调用，也不会让工具被执行两次。
 * - **已定稿的工具调用之后**（`tool-call` 已到达并冲刷给下游，或 `tool-result` /
 *   `tool-error` / `tool-input-error` 已出现）：不重试。重跑会让同一个工具调用出现
 *   两次（可能被执行两次）。
 * - **只输出过思考**（`reasoning-delta`，还没有正文）：没有可续写的正文，按原请求重试。
 *
 * `maxRetries` 是设置项给出的**基础**次数；「零可见输出」时额外再给
 * `NO_VISIBLE_OUTPUT_EXTRA_RETRIES` 次（见该常量注释）。`maxRetries <= 0` 表示
 * 用户显式关掉了重试，此时连额外次数也不给——显式关闭优先于产品默认。
 *
 * `retryIntervalMs` 默认 `UPSTREAM_STREAM_RETRY_INTERVAL_MS`（固定间隔），仅供
 * 测试 / 内部调用覆盖（集成测试用 0 避免真实等待）。
 */
export function withUpstreamStreamRetry<A, E, R>(
  makeSource: (continuation: UpstreamStreamContinuation | undefined) => Stream.Stream<A, E, R>,
  maxRetries: number,
  inlineFailureFrom?: (event: A) => E | undefined,
  retryIntervalMs: number = UPSTREAM_STREAM_RETRY_INTERVAL_MS,
): Stream.Stream<A, E, R> {
  if (maxRetries <= 0) return makeSource(undefined);

  const state = {
    /** 跨尝试累积的可见正文（续写请求里的 assistant 内容）。 */
    accumulatedText: '',
    /** 是否曾经产出过可见输出（跨尝试）。 */
    everVisible: false,
    /** 当前尝试是否已把工具调用相关事件提交给下游（提交后不可续写）。 */
    attemptToolActivity: false,
    /** 是否已经收到 `finish`：收到后流逻辑上已完成，不再重试。 */
    sawFinish: false,
    /** 已消耗的重试次数。 */
    retriesUsed: 0,
  };

  const retryBudget = (): number =>
    maxRetries + (state.everVisible ? 0 : NO_VISIBLE_OUTPUT_EXTRA_RETRIES);

  const canRetry = (error: E): boolean => {
    if (state.sawFinish) return false;
    if (!isRetryableUpstreamStreamError(error)) return false;
    // 工具调用相关事件出现过就不再重试（不论有没有正文输出）。
    if (state.attemptToolActivity) return false;
    return state.retriesUsed < retryBudget();
  };

  const intervalMs =
    Number.isFinite(retryIntervalMs) && retryIntervalMs >= 0
      ? retryIntervalMs
      : UPSTREAM_STREAM_RETRY_INTERVAL_MS;

  const attempt = (continuation: UpstreamStreamContinuation | undefined): Stream.Stream<A, E, R> =>
    Stream.suspend(() => {
      state.attemptToolActivity = false;
      /**
       * 本次尝试里「已开始、还没定稿」的工具入参事件（`tool-input-start` /
       * `tool-input-delta` / `tool-input-end`）。
       *
       * 在 `tool-call` 到达（或流正常收尾 / 出现别的非工具事件）之前只留在缓冲里，
       * 不发给下游。尝试因可重试错误失败时整段丢弃——重试后不会出现半截入参的
       * 幽灵工具调用，也不会把同一次工具调用发给下游两次。
       */
      let pendingToolInput: A[] = [];

      const commit = (event: A): void => {
        if (isTerminalUpstreamEvent(event)) state.sawFinish = true;
        if (isToolActivityUpstreamEvent(event)) state.attemptToolActivity = true;
        if (isVisibleUpstreamEvent(event)) state.everVisible = true;
        const text = extractUpstreamTextDelta(event);
        if (text !== undefined && text.length > 0) state.accumulatedText += text;
      };

      const flushPendingToolInput = (): A[] => {
        if (pendingToolInput.length === 0) return [];
        const flushed = pendingToolInput;
        pendingToolInput = [];
        for (const event of flushed) commit(event);
        return flushed;
      };

      const body = makeSource(continuation).pipe(
        Stream.mapEffect((event): Effect.Effect<readonly A[], E> => {
          // 流内 `provider-error` 必须转成 Effect 失败，否则它会作为「正常结束的流」
          // 直接变成终态错误块，重试层完全看不到这次失败。
          // 只有「这次失败确实还能重试」时才转：预算耗尽 / 已提交工具调用之后保持
          // 原路径（事件继续流向 mapper，按原有 MODEL_ERROR 形态收尾）。
          const inlineFailure = inlineFailureFrom?.(event);
          if (inlineFailure !== undefined && canRetry(inlineFailure)) {
            return Effect.fail(inlineFailure);
          }
          // 工具入参未定稿（`tool-call` 还没到）：先攒着，不发给下游。
          if (isToolInputUpstreamEvent(event)) {
            pendingToolInput.push(event);
            return Effect.succeed<readonly A[]>([]);
          }
          // 其它事件到达说明这段入参已经不能再整段丢弃：先按到达顺序冲刷缓冲。
          const flushed = flushPendingToolInput();
          commit(event);
          return Effect.succeed(flushed.length === 0 ? [event] : [...flushed, event]);
        }),
        Stream.flattenIterable,
      );

      // 流正常收尾（没失败、没等到 `tool-call`）时把缓冲原样冲刷给下游，
      // 保持与「不缓冲」时相同的输出；失败路径不会走到这里（缓冲随之丢弃）。
      const withTrailingFlush = Stream.concat(
        body,
        Stream.suspend(() => Stream.fromIterable(flushPendingToolInput())),
      );

      return withTrailingFlush.pipe(
        Stream.catch((error) => {
          if (!canRetry(error)) return Stream.fail(error);
          state.retriesUsed += 1;
          const next: UpstreamStreamContinuation | undefined =
            state.accumulatedText.length > 0 ? { partialText: state.accumulatedText } : undefined;
          return Stream.unwrap(
            Effect.sleep(Duration.millis(intervalMs)).pipe(Effect.map(() => attempt(next))),
          );
        }),
      );
    });

  return attempt(undefined);
}
