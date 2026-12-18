/**
 * thinking-request-config.ts — 「本轮是否启用思考」的唯一判据。
 *
 * 仅渲染路径（`runModelRound`）使用：决定是否给上游下发 `thinking` 参数，
 * 以及是否把 `thinkingLanguagePrompt` 放进 stable system 段。
 *
 * 刻意不放在 `routes/stream-model-round.ts`：那个模块被多个路由测试整体 mock
 * （`vi.mock('.../stream-model-round.js', () => ({ runModelRound, MAX_CONTINUATION_ROUNDS }))`），
 * 从它再导出纯函数会让所有这类 mock 在 import 期就炸。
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
