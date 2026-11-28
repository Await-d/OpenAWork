/**
 * 非流式 workflow LLM 调用的超时错误。
 *
 * 为什么单独一个文件（而不是写在 `workflow-llm.ts` 里）：
 * `workflow-llm.ts` 会拉起 Effect / provider 工厂 / usage 上报等重依赖，而路由层与
 * 单测只需要拿到**同一个类身份**做 `instanceof` 判定。路由测试通常会把
 * `workflow-llm.js` 整个 mock 掉（只留 `requestWorkflowLlmCompletion`），从被 mock
 * 的模块里 import 一个类会拿到 `undefined`，`instanceof` 于是恒为 false —— 超时会被
 * 静默归到「上游模型暂时不可用」。把类放在独立的零依赖模块里，两侧都从它取。
 */

/** 上游在给定墙钟预算内没有返回结果。 */
export class WorkflowLlmTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`workflow LLM timeout (${timeoutMs}ms)`);
    this.name = 'WorkflowLlmTimeoutError';
  }
}

/**
 * 因果链最多向下看几层。
 *
 * `PromptOptimizerImpl` / `PromptEvaluationServiceImpl` / `TranslationWorkflowImpl`
 * 都会把底层 LLM 异常包进自己的 error（`PromptOptimizerUpstreamError` 用 `cause`），
 * 所以只看最外层会把「超时」误报成「上游模型暂时不可用」。层数设上限是为了避免
 * 病态对象图（自引用 cause）把判定拖成死循环。
 */
const MAX_CAUSE_DEPTH = 4;

/** 错误链上是否出现过 LLM 超时。 */
export function isWorkflowLlmTimeoutError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (current instanceof WorkflowLlmTimeoutError) {
      return true;
    }
    if (!(current instanceof Error)) {
      return false;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
