/**
 * 「方案讨论」与「明确实施」的轻量意图判定（规则层，不调用 LLM）。
 *
 * 解决的问题：用户新建团队会话或普通对话时，可能只想讨论方案 / 评估设计 / 询问思路，
 * 但「方案」「设计」「如何实现」等词过去会直接命中 orchestrate，启动完整实施链路。
 * 本模块只做保守的确定性识别：
 *   - 明确「先不实施 / 只讨论」或讨论、评估、方案咨询类表达 → 讨论；
 *   - 明确的实施指令（帮我实现 / 修复 / 开始实施 / 按方案落地等）→ 不拦截，继续实施；
 *   - 「如何实现…」「方案对比」等提问式表达 → 讨论而不是直接动手。
 *
 * 规则只用于「降低误实施风险」：拿不准时返回 false，交给上游既有路由（例如团队
 * 路由 LLM / 普通对话的模型与审批），不在此处扩大拦截范围。
 */

export interface DiscussionIntentClassification {
  isDiscussion: boolean;
  reason: string;
}

/** 以讨论 / 只讨论开头的排他信号：优先级最高，即使后文出现「再实现」也先停在讨论。 */
const LEADING_DISCUSSION_PATTERNS: readonly RegExp[] = [
  /^(?:先|我们)?(?:讨论|聊聊|聊一聊|探讨|商量)(?:一下|一)?(?:方案|这个|那个|需求|设计|思路)?/i,
  /(?:只|仅)(?:想|要|需|需要)?(?:讨论|聊|聊聊|聊一聊|探讨|商量|出方案|要方案|看方案|做方案|咨询)/i,
  /(?:方案讨论|纯讨论|只交流|先交流|仅方案)/i,
];

/** 先不实施 / 先不改等延后实施信号（明确不是当前轮动手）。 */
const DEFERRED_EXECUTION_PATTERNS: readonly RegExp[] = [
  /^(?:请|麻烦|帮我|帮忙)?\s*(?:先|暂|暂时|目前)?(?:不|不要|别|不用|无需|不需要)(?:急着|着急|马上|立刻|直接)?(?:改|动|写|实现|执行|落地|开发|修改|编辑|动手|实施|开始)/i,
  /(?:^|[，,。；;]\s*)(?:先|暂|暂时|目前)(?:不|不要|别|不用|无需|不需要)(?:急着|着急|马上|立刻|直接)?(?:改|动|写|实现|执行|落地|开发|修改|编辑|动手|实施|开始)/i,
];

/** 明确实施指令：命中后不判为讨论，避免把「帮我实现这个方案」误拦截成只读。 */
const STRONG_IMPLEMENTATION_PATTERNS: readonly RegExp[] = [
  /^(?:请|帮我|帮忙|麻烦|直接|马上|立即|立刻|现在|开始|动手|务必|一定要)\s*(?:把|将)?(?:(?!(?:不要|别|先不|暂不|不用|无需|不需要|不))[^。；;]){0,30}(?:实现|开发|编写|创建|构建|修复|重构|部署|上线|发布|修改|更改|改动|新增|添加|删除|移除|迁移|升级|替换|实施|执行|落地|运行|启动|停止|暂停|重启|重试|继续|改|做|写)/i,
  /(?:^|[，,。；;]\s*)(?:请|帮我|帮忙|麻烦|直接|马上|立即|立刻|现在|开始|动手|务必|一定要)\s*(?:把|将)?(?:(?!(?:不要|别|先不|暂不|不用|无需|不需要|不))[^。；;]){0,30}(?:实现|开发|编写|创建|构建|修复|重构|部署|上线|发布|修改|更改|改动|新增|添加|删除|移除|迁移|升级|替换|实施|执行|落地|运行|启动|停止|暂停|重启|重试|继续|改|做|写)/i,
  /^(?:实现|开发|编写|创建|构建|修复|重构|部署|上线|发布|修改|更改|改动|新增|添加|删除|移除|迁移|升级|替换|实施|执行|落地|做|改|写)(?:一下|这个|那个|它|这|该|此|吧|掉|完|完成|一|个|\s|$|把|将)/i,
  /^(?:实现|执行|落地|开发|实施|修复)(?:方案|计划|需求|任务|功能|项目|代码)/i,
  /(?:开始|立刻|马上|现在|直接|动手|确认)(?:实施|实现|执行|落地|开发|修改|改|做|写|开始)/i,
  /(?:按|按照|根据).{0,12}方案.{0,6}(?:实现|执行|落地|开发|开始|做)/i,
  /(?:并|然后|接着|同时)(?:实现|执行|落地|开发|修改|开始实施)/i,
  /(?:这个|那个|这份|上述)?方案.{0,8}(?:实现|执行|落地|开发|实施|做一下)/i,
  /^(?:please\s+)?(?:implement|fix|refactor|build|create|add|remove|update|modify|deploy|run|execute)\b/i,
  /\b(?:start implementing|go ahead and implement|please implement|make the change)\b/i,
];

/** 提问式开头：仅当同时涉及方案/设计/实现/配置等主题时才视为方案讨论。 */
const QUESTION_FORM_PATTERN =
  /^(?:请问|想问|我想问|想了解|请教)?\s*(?:(?:如何|怎么|怎样|为什么|为何|是否|能不能|可不可以|要不要|该不该|有没有|哪个|哪种|有哪些)|(?:how|what|why|should|can|could|would|is it|which)\b)/i;

const QUESTION_TOPIC_PATTERN =
  /(实现|设计|方案|架构|选型|技术栈|配置|改成|改为|改用|开发|搭建|落地|实施|迁移|升级|修复|重构|代码|项目结构|模块|接口|系统|implement|design|architecture|approach|plan|config|refactor|migrate|build)/i;

/** 讨论 / 方案咨询线索（方案、评估、思路、建议、对比等）。 */
const DISCUSSION_CUE_PATTERN =
  /(讨论|探讨|聊聊|聊一聊|聊一下|商量|咨询|请教|可行性|思路|想法|建议|意见|评估|评审|权衡|对比|方案|架构设计|技术选型|选型|设计.{0,8}(?:是否|如何|怎么|吗|[？?]))|(\bdiscuss(?:ion)?\b|\bdesign proposal\b|\btrade[- ]?offs?\b|\bevaluate\b|\bsuggest(?:ion)?\b|\bpros and cons\b)/i;

export function classifyDiscussionIntent(rawIntent: string): DiscussionIntentClassification {
  const text = rawIntent.trim();
  if (text.length === 0) return { isDiscussion: false, reason: '空输入' };

  if (LEADING_DISCUSSION_PATTERNS.some((pattern) => pattern.test(text))) {
    return { isDiscussion: true, reason: '用户明确只讨论 / 方案讨论' };
  }
  if (STRONG_IMPLEMENTATION_PATTERNS.some((pattern) => pattern.test(text))) {
    return { isDiscussion: false, reason: '明确实施指令' };
  }
  if (DEFERRED_EXECUTION_PATTERNS.some((pattern) => pattern.test(text))) {
    return { isDiscussion: true, reason: '用户明确先不实施' };
  }
  if (QUESTION_FORM_PATTERN.test(text) && QUESTION_TOPIC_PATTERN.test(text)) {
    return { isDiscussion: true, reason: '方案 / 实现咨询类提问' };
  }
  if (
    /(?:方案|设计|架构|实现|做法).{0,10}(?:可行吗|怎么样|有什么建议|有哪些风险|是否合理|如何选择|怎么选)/i.test(
      text,
    )
  ) {
    return { isDiscussion: true, reason: '方案 / 实现咨询类提问' };
  }
  if (DISCUSSION_CUE_PATTERN.test(text)) {
    return { isDiscussion: true, reason: '方案讨论 / 评估类意图' };
  }
  return { isDiscussion: false, reason: '未命中讨论意图' };
}

export function isDiscussionOnlyIntent(rawIntent: string): boolean {
  return classifyDiscussionIntent(rawIntent).isDiscussion;
}

/**
 * 裸确认（仅「对 / 可以 / 确认 / 同意」等，无任何具体动作词）。
 *
 * 在团队接待层里这类短句很容易出现在方案讨论过程中（例如同意某个澄清选项），
 * 不能再按「确认执行」直接触发 orchestrate；实施必须经 ExitPlanMode 审批。
 */
export function isBareConfirmationIntent(rawIntent: string): boolean {
  const text = rawIntent.trim();
  if (text.length === 0) return false;
  return /^(?:是|是的|对的?|对|可以|行|没问题|确认|同意)[!！。.?\s]*$/i.test(text);
}
