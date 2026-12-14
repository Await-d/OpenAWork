/**
 * thinking-request-config.ts — 「本轮是否启用思考」的唯一判据。
 *
 * 为什么必须单独成一个叶子模块：
 *
 * 思考开关同时决定两处字节——
 *   1. **渲染时**：`runModelRound` 用它决定是否把 `thinkingLanguagePrompt` 放进
 *      stable system 段、以及是否给上游下发 `thinking` 参数；
 *   2. **写时快照**：`routes/stream.ts` 落用户消息时用它决定是否持久化
 *      `thinkingLanguageHint`（那条 `[如无其他语言要求，请用中文回复。]` 尾巴）。
 *
 * 两处判据一旦不同源，就会出现「渲染时注入提示、写库时没写」的错配：下一轮该提示
 * 在历史里消失，prompt-cache 前缀从那条消息起整段失效。历史实现只在写时认旧布尔
 * `thinkingEnabled`，而渲染时认新参数 `thinking` —— 客户端只传
 * `thinking: { type: 'enabled' }` 时正好踩中。
 *
 * 刻意不放在 `routes/stream-model-round.ts`：那个模块被多个路由测试整体 mock
 * （`vi.mock('.../stream-model-round.js', () => ({ runModelRound, MAX_CONTINUATION_ROUNDS }))`），
 * 从它再导出一个**写时**要用的纯函数，会让所有这类 mock 在 import 期就炸。
 * 本模块只依赖 `provider-options`，不引入任何路由层依赖。
 */

import {
  anthropicThinkingBudgetForEffort,
  type ThinkingConfig,
} from '../v2-runtime/upstream/provider-options.js';

/** 思考相关的请求字段（新旧两套参数并存）。 */
export interface ThinkingRequestFields {
  /** 新版结构化参数，优先级最高。 */
  thinking?: ThinkingConfig;
  /** 旧版布尔开关。 */
  thinkingEnabled?: boolean;
  /** 旧版档位（`none` / `low` / … / `max`）。 */
  reasoningEffort?: string;
}

/**
 * 从请求构造 `ThinkingConfig`：新参数优先，旧参数兜底。
 *
 * 旧参数下只有 `thinkingEnabled === false` 是显式关闭；只给 `reasoningEffort`
 * 也算表达思考意图（用 effort 反推 Anthropic 的 budgetTokens）。
 */
export function resolveThinkingConfig(
  requestData: ThinkingRequestFields,
): ThinkingConfig | undefined {
  if (requestData.thinking !== undefined) return requestData.thinking;
  if (requestData.thinkingEnabled === undefined && requestData.reasoningEffort === undefined) {
    return undefined;
  }
  if (requestData.thinkingEnabled === false) {
    return { type: 'disabled' as const };
  }
  // 从 effort 推断 budgetTokens（Anthropic 表，唯一定义在 provider-options）
  return {
    type: 'enabled' as const,
    budgetTokens: anthropicThinkingBudgetForEffort(requestData.reasoningEffort),
  };
}

/** 本轮是否启用思考（`disabled` / 未配置均为 false）。 */
export function resolveRoundThinkingEnabled(requestData: ThinkingRequestFields): boolean {
  const config = resolveThinkingConfig(requestData);
  return config?.type === 'adaptive' || config?.type === 'enabled';
}
