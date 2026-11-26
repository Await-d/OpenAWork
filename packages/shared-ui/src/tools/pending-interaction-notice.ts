/**
 * 「等待用户交互」流程提示的识别 —— 状态层的唯一真相源。
 *
 * 背景
 * ----
 * 交互类工具（提问 / 计划确认 / 工具审批）在**等待用户响应**时，网关会把工具结果写成一条
 * `is_error = 1` 的流程提示，同时把控制权交回用户：
 *
 *   Question request <id> has been created. Ask the user to answer it, then resume the session.
 *   Plan approval request <id> has been created. Ask the user to answer it, then resume the session.
 *   Tool "bash" requires approval before it can run. Permission request <id> has been created. Ask the user to approve it, then retry.
 *
 * 这里的 `is_error` 是**控制流信号**（让本回合结算、会话转入 `paused`），不是执行失败。
 * 但 `resolveToolVisualStatus` 原先只看 `isError === true` 就返回 `failed`，于是消息流里
 * 出现红色的「执行失败」——而此时提问面板正等在 composer 上方、会话随时准备续跑。
 * 用户据此判断「提交流程失败了」，是这个误标真正的代价。
 *
 * 判据
 * ----
 * 只按**已知文案结构**精确匹配，不做关键词模糊推断：`question` 工具在入参 schema 校验
 * 失败时同样返回 `isError: true`，那是真失败，必须继续走 `failed`。因此识别的是
 * 「枚举前缀 + 固定引导句」，而不是出现 `request` 之类的词。
 *
 * 尾部「then resume the session」/「then retry」按词边界收口、不锚到结尾：网关文案可能微调
 * 措辞，但「Ask the user to answer/approve it」这句引导语才是判据本身。
 */
const PENDING_INTERACTION_NOTICE_PATTERNS: readonly RegExp[] = [
  // 提问（`question`）与计划确认（`exit_plan_mode` 复用提问通道）
  /^(?:Question request|Plan approval request) \S+ (?:has been created|is still pending)\. Ask the user to answer it\b/,
  // 工具审批（权限阶梯落 pending）
  /^Tool \S+ (?:requires approval before it can run|is waiting for approval)\. Permission request \S+ (?:has been created|is still pending)\. Ask the user to approve it\b/,
  // 本地化流程提示形态：`等待审批：bash 需要用户授权后重试`。
  // 历史实现用裸关键词（「等待权限 / 等待审批 / 等待回答 / 等待确认」）`includes` 兜住过
  // 这类文案，收口时必须保留覆盖，否则等于删掉一个真实场景。这里只认「标签 + 冒号」的
  // 前缀形态，且不锚定开头（输出可能是 `{"output":"等待审批：…"}` 这类信封的序列化），
  // 而不再采用裸关键词全串搜索——那才是把 `permission request` 误判成等待的根因。
  /等待(?:权限|审批|回答|确认)[：:]/,
];

function unwrapNoticeText(output: unknown): string | null {
  if (typeof output === 'string') {
    const trimmed = output.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  // 存储层会把超限输出序列化成 `{ output }` 形态，历史消息重新加载时拿到的就是它。
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const candidate = (output as Record<string, unknown>)['output'];
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
  }
  return null;
}

/**
 * `true` ⇒ 这条工具结果代表「正在等待用户交互」，不是失败。
 */
export function isPendingInteractionNoticeOutput(output: unknown): boolean {
  const text = unwrapNoticeText(output);
  if (!text) return false;
  return PENDING_INTERACTION_NOTICE_PATTERNS.some((pattern) => pattern.test(text));
}
