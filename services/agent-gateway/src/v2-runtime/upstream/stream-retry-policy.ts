import { Duration, Effect, Schedule, Stream } from 'effect';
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
 * 总等待窗口 = (maxRetries + NO_VISIBLE_OUTPUT_EXTRA_RETRIES) × 2s。
 */
export const UPSTREAM_STREAM_RETRY_INTERVAL_MS = 2_000;

/**
 * 「本轮还什么都没让用户看到」时额外给的韧性重试次数。
 *
 * 语义与设置项 `upstreamRetryMaxRetries` **不冲突**：设置项表达的是「基础重试次数」，
 * 这里是产品保证——用户一个字都没看到就被打断，重新要一次比把错误摊给他更有价值。
 * 固定间隔下额外一次只把窗口从 10s 拉到 12s（默认 5 次时），不会让「上游真的挂了」的场景无限等待。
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
 * 可重试。真正阻止重复输出的仍是上层 `hasVisibleOutput` 硬约束。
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
 * 把「上游流」包成「失败可重试」的流。
 *
 * 重试**只在两种条件同时成立**时发生：
 * 1. 错误可重试（5xx / 429 / 连接阶段传输失败 / 流内非确定性 `provider-error`）；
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
    Schedule.spaced(Duration.millis(UPSTREAM_STREAM_RETRY_INTERVAL_MS)),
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
