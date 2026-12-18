/**
 * 流式错误条上两个动作（「继续对话」/「重试」）的可用态判定。
 *
 * 刻意抽成纯函数：移动端没有 `@testing-library/react-native` / `react-test-renderer`，
 * 组件级渲染测试写不了，判定逻辑放在组件里就等于没有回归守卫（见 apps/mobile/AGENTS.md
 * 的「测试现状」）。判定只有这一处，`stream-error-bar.tsx` 不再自己算。
 */

export interface StreamErrorBarActionState {
  /** 「继续对话」是否禁用：发的是固定文本「继续」，不需要草稿，只要不在忙态即可点。 */
  readonly continueDisabled: boolean;
  /** 「重试」是否禁用：它重放上一次文本请求，没有草稿时无事可做。 */
  readonly retryDisabled: boolean;
}

export interface StreamErrorBarActionInput {
  /** 上一次可重试的文本请求是否存在（`lastTextRequestRef`）。 */
  readonly hasRetryDraft: boolean;
  /** 图片生成进行中：与对话轮次互斥，`startTextStream` 会直接丢弃。 */
  readonly imageGenerationBusy: boolean;
  readonly sending: boolean;
}

export function resolveStreamErrorBarActions(
  input: StreamErrorBarActionInput,
): StreamErrorBarActionState {
  // 两个动作都经 `startTextStream`，它在 `sending || imageGenerationBusy` 时静默 return
  // ——按钮此时必须禁用，否则用户点了没有任何反馈。
  const busy = input.sending || input.imageGenerationBusy;
  return {
    continueDisabled: busy,
    retryDisabled: busy || !input.hasRetryDraft,
  };
}
