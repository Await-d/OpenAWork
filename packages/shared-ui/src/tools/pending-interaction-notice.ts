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
 *   Tool "bash" requires approval before it can run. Permission request <id> has been created. Wait for the user to approve it; do not call this tool again. The system will resume automatically after approval.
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
 * 尾部「then resume the session」/ 审批等待后的引导句按词边界收口、不锚到结尾：
 * 网关文案可能微调措辞，但「Ask/Wait for the user to answer/approve it」这句引导语
 * 才是判据本身。旧的 `then retry` 文案仍需识别（历史消息 / 旧网关）。
 */
const PENDING_INTERACTION_NOTICE_PATTERNS: readonly RegExp[] = [
  // 提问（`question`）与计划确认（`exit_plan_mode` 复用提问通道）
  /^(?:Question request|Plan approval request) \S+ (?:has been created|is still pending)\. Ask the user to answer it\b/,
  // 工具审批（权限阶梯落 pending）。旧文案以「Ask the user to approve it, then retry.」
  // 结尾，新文案改为「Wait for the user to approve it; do not call this tool again.」——
  // 两种都必须识别，否则历史消息里的待审批卡会被误标成执行失败。
  /^Tool \S+ (?:requires approval before it can run|is waiting for approval)\. Permission request \S+ (?:has been created|is still pending)\. (?:Ask|Wait for) the user to approve it\b/,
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
 * 结构化信封里的子调用容器键。
 *
 * `run_code` 用 `calls`（`tools/sandbox/handlers/code.ts` 的 `settle`），`batch` 用
 * `results`（`handlers/batch.ts`）。两者都把「撞审批的子调用」标成 `status: 'pending'`
 * —— 这是**语义标记**，不是文案，因此上面的正则永远命中不了它。
 */
const SUB_CALL_CONTAINERS = ['calls', 'results'] as const;

function hasPendingSubCall(record: Record<string, unknown>): boolean {
  for (const key of SUB_CALL_CONTAINERS) {
    const list = record[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      if ((entry as Record<string, unknown>)['status'] === 'pending') return true;
    }
  }
  return false;
}

/** `run_code` 的失败归属：`failure.kind === 'pending-approval'` 表示「停在等批准」。 */
function hasPendingApprovalFailure(record: Record<string, unknown>): boolean {
  const failure = record['failure'];
  if (!failure || typeof failure !== 'object' || Array.isArray(failure)) return false;
  return (failure as Record<string, unknown>)['kind'] === 'pending-approval';
}

/**
 * `true` ⇒ 这条工具结果代表「正在等待用户交互」，不是失败。
 *
 * 两条判据覆盖两种形态，缺一不可：
 * 1. **文案形态**——普通工具（bash / write / …）撞审批时输出一句流程提示字符串；
 * 2. **结构化信封**——`run_code` / `batch` 的输出是对象（`{ ok, result, calls, failure }`），
 *    文案正则对它们永远不命中。漏掉这一条，PTC 卡片在等待审批时会显示成「失败」
 *    （`resolveToolVisualStatus` 只看 `isError === true`），而同一张卡上的子调用行
 *    却写着「待审批」——自相矛盾，用户据此以为脚本挂了。
 */
export function isPendingInteractionNoticeOutput(output: unknown): boolean {
  const text = unwrapNoticeText(output);
  if (text && PENDING_INTERACTION_NOTICE_PATTERNS.some((pattern) => pattern.test(text))) {
    return true;
  }
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const record = output as Record<string, unknown>;
    return hasPendingApprovalFailure(record) || hasPendingSubCall(record);
  }
  return false;
}
