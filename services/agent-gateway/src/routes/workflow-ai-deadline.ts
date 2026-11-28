/**
 * AI 生成类 workflow 路由的**总预算**（毫秒）。
 *
 * 三个数值必须成对看，任意一个单独调整都会把超时挪到另一层暴露出来：
 *
 * 1. `WORKFLOW_AI_REQUEST_BUDGET_MS`（本文件，75s）——网关侧总预算，
 *    到点由网关返回结构化 `504 upstream_timeout`；
 * 2. `WORKFLOW_AI_REQUEST_TIMEOUT_MS`（`@openAwork/web-client` 的
 *    `infra/workflows.ts`，90s）——客户端等待上限，必须**大于**网关预算，
 *    否则客户端会先被自己的定时器掐断，把「等太久」折叠成「网络异常」；
 * 3. 反向代理（`apps/web/nginx.conf`）的 `proxy_read_timeout`——Docker Web
 *    部署下它也不能小于客户端上限，否则连接会先被反代掐断。
 *
 * 为什么是「总预算」而不是「单次调用超时」：
 * - `/workflows/translate` 用 `Promise.all` 并发翻译，条数由请求体决定；
 * - `/workflows/assign-team-models` 会按候选池**串行**重试多个 provider；
 * - `/workflows/evaluate-prompt` 的 compare 载荷本身就可能很大。
 * 只约束单次调用时，这些路由的总耗时会随规模线性增长，客户端看到的仍然是超时。
 */

import type { FastifyReply } from 'fastify';
import { WorkflowLlmTimeoutError } from './workflow-llm-errors.js';

export const WORKFLOW_AI_REQUEST_BUDGET_MS = 75_000;

export interface WorkflowAiDeadline {
  /** 传给 `requestWorkflowLlmCompletion` 的 signal：总预算耗尽或客户端断开时 abort。 */
  readonly signal: AbortSignal;
  /** 剩余预算（ms）；已耗尽返回 0（`requestWorkflowLlmCompletion` 传入 0 表示不另设截止时间）。 */
  remainingMs(): number;
  /** 总预算是否已耗尽——区别于客户端主动断开。 */
  timedOut(): boolean;
  /** 客户端是否已断开（此时不应再写响应，只能 `reply.hijack()`）。 */
  abortedByClient(): boolean;
  /** 清掉定时器与 close 监听；必须在 `finally` 里调用，否则每个请求都会漏一条监听。 */
  dispose(): void;
}

/**
 * 为一次 AI 生成类请求建立总预算。
 *
 * 用 `performance.now()` 而不是 `Date.now()` 测耗时：墙上时钟会被系统时间调整影响，
 * 也会消耗测试里 `vi.spyOn(Date, 'now')` 的 mock 队列（见 agent-gateway 的测量约定）。
 */
export function createWorkflowAiDeadline(
  reply: FastifyReply,
  totalMs: number = WORKFLOW_AI_REQUEST_BUDGET_MS,
): WorkflowAiDeadline {
  const startedAtPerfMs = performance.now();
  const controller = new AbortController();
  let timedOut = false;
  let clientClosed = false;

  const timer = setTimeout(() => {
    timedOut = true;
    // 用带类型的错误作 abort reason：即便调用链把底层异常包了一层，
    // `isWorkflowLlmTimeoutError` 也能顺着 cause 认出这是超时。
    controller.abort(new WorkflowLlmTimeoutError(totalMs));
  }, totalMs);
  // 不要让这个截止时间单独把事件循环撑住。
  timer.unref?.();

  const onClose = (): void => {
    if (reply.raw.writableEnded) {
      // 正常收尾也会触发 close，不能当成客户端放弃。
      return;
    }
    clientClosed = true;
    controller.abort(new Error('workflow ai request aborted by client'));
  };
  reply.raw.once('close', onClose);

  return {
    signal: controller.signal,
    remainingMs: () => Math.max(0, totalMs - (performance.now() - startedAtPerfMs)),
    timedOut: () => timedOut,
    abortedByClient: () => clientClosed,
    dispose: () => {
      clearTimeout(timer);
      reply.raw.off('close', onClose);
    },
  };
}
