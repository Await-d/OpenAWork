import { Duration, Effect, Schedule, Stream } from 'effect';
import * as OpenCodeLLM from '@openAwork/opencode-llm';
import { classifyUpstreamError } from '../../provider/retry-classify.js';

export const DEFAULT_UPSTREAM_STREAM_MAX_RETRIES = 3;
export const MAX_UPSTREAM_STREAM_MAX_RETRIES = 3;
export const UPSTREAM_STREAM_RETRY_INITIAL_DELAY_MS = 2_000;

/**
 * 「本轮还什么都没让用户看到」时额外给的韧性重试次数。
 *
 * 语义与设置项 `upstreamRetryMaxRetries` **不冲突**：设置项表达的是「基础重试次数」，
 * 这里是产品保证——用户一个字都没看到就被打断，重新要一次比把错误摊给他更有价值。
 * 退避仍是同一条指数曲线（2s → 4s → 8s → 16s，共 30s 窗口），所以额外一次只把窗口
 * 从 14s 拉到 30s，不会让「上游真的挂了」的场景无限等待。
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
 * 网络波动请继续任务` 必须在用户面前弹出，而上游只是抖了一下）。边界事件置位
 * 不影响「真的吐过内容就不再重试」这条硬约束——重试仍会重复可见内容，那才是
 * 必须避免的。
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
 * 把「上游在**流内事件**里声明的可重试错误」转成 Effect 失败。
 *
 * 为什么必须有这一层：`provider-error`（Anthropic 的 `overloaded_error`、OpenAI 的
 * error payload、中转的 `{"type":"error"}` 帧都会走到这里）被 mapper 直接翻译成一条
 * 终态 `MODEL_ERROR` 错误块，整条流「正常结束」——**重试层看到的是成功**，于是这类
 * 失败一次都不会重试，直接落库 `[错误: V2_MODEL_ERROR]` 摊给用户。现场那条
 * `HTTP 504: 网络波动请继续任务` 就是这个形状。
 *
 * 只在事件自报可重试时转换：`retryable === false`，或分类为上下文溢出 / 内容策略等
 * 确定性失败时保持原路径——把它们包成 `ProviderInternal` 会让上层丢掉 `overflow`
 * 判定（压缩恢复依赖它），也会丢掉「重试不会恢复」的提示。
 */
export function inlineFailureFromUpstreamEvent(event: unknown): OpenCodeLLM.LLMError | undefined {
  if (event === null || typeof event !== 'object') return undefined;
  const record = event as {
    readonly type?: unknown;
    readonly message?: unknown;
    readonly retryable?: unknown;
  };
  if (record.type !== 'provider-error') return undefined;

  const message = typeof record.message === 'string' ? record.message : 'Provider stream error';
  if (record.retryable === false) return undefined;
  const retryable = record.retryable === true || classifyUpstreamError({ message }).retryable;
  if (!retryable) return undefined;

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
 * 把「上游流」包成「失败可重试」的流。
 *
 * 重试**只在两种条件同时成立**时发生：
 * 1. 错误可重试（5xx / 429 / 连接阶段传输失败 / 流内 `provider-error` 自报可重试）；
 * 2. 本次订阅还没有产出**可见内容**（`isVisibleUpstreamEvent`）。
 *
 * 第 2 条是硬约束，不是优化：流一旦吐过正文 / 思考 / 工具调用，重跑会把同一段内容
 * 再输出一遍（用户看到两遍答案，且工具可能被执行两次）。所以「已产出」之后无论
 * 错误多可重试都直接收尾，交给用户点「重试」。
 *
 * `maxRetries` 是设置项给出的**基础**次数；「零可见输出」时额外再给
 * `NO_VISIBLE_OUTPUT_EXTRA_RETRIES` 次（见该常量注释）。`maxRetries <= 0` 表示
 * 用户显式关掉了重试，此时连额外次数也不给——显式关闭优先于产品默认。
 */
export function withUpstreamStreamRetry<A, E, R>(
  source: Stream.Stream<A, E, R>,
  maxRetries: number,
  inlineFailureFrom?: (event: A) => E | undefined,
): Stream.Stream<A, E, R> {
  if (maxRetries <= 0) return source;

  const hasVisibleOutput = { value: false };
  const totalRetries = maxRetries + NO_VISIBLE_OUTPUT_EXTRA_RETRIES;

  const retrySchedule = Schedule.max([
    Schedule.exponential(Duration.millis(UPSTREAM_STREAM_RETRY_INITIAL_DELAY_MS)),
    Schedule.recurs(totalRetries),
  ]).pipe(
    Schedule.while(({ input }) => !hasVisibleOutput.value && isRetryableUpstreamStreamError(input)),
  );

  const tracked = source.pipe(
    Stream.mapEffect((event) => {
      // 流内 `provider-error` 必须转成 Effect 失败，否则它会作为「正常结束的流」
      // 直接变成终态错误块，重试层完全看不到这次失败。
      const inlineFailure = hasVisibleOutput.value ? undefined : inlineFailureFrom?.(event);
      if (inlineFailure !== undefined) return Effect.fail(inlineFailure);
      if (isVisibleUpstreamEvent(event)) {
        hasVisibleOutput.value = true;
      }
      return Effect.succeed(event);
    }),
  );

  return tracked.pipe(Stream.retry(retrySchedule));
}
