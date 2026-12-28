export type DelegatedTaskReasoningEffort =
  'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const DEFAULT_DELEGATED_TASK_REASONING_EFFORT: DelegatedTaskReasoningEffort = 'medium';

const CATEGORY_REASONING_EFFORT: Record<string, DelegatedTaskReasoningEffort> = {
  quick: 'minimal',
  'unspecified-low': 'low',
  writing: 'medium',
  'visual-engineering': 'medium',
  deep: 'high',
  'unspecified-high': 'high',
  artistry: 'high',
  ultrabrain: 'xhigh',
};

/**
 * 自动创建的子代理的思考档位由任务强度决定，强度信号来自主代理（AI）判定的
 * `task` 工具 category。始终返回合法档位：无法识别时回落 medium。
 */
export function resolveDelegatedTaskReasoningEffort(
  category: string | undefined,
): DelegatedTaskReasoningEffort {
  const normalized = category?.trim().toLowerCase();
  if (!normalized || !Object.hasOwn(CATEGORY_REASONING_EFFORT, normalized)) {
    return DEFAULT_DELEGATED_TASK_REASONING_EFFORT;
  }
  return CATEGORY_REASONING_EFFORT[normalized] as DelegatedTaskReasoningEffort;
}

/**
 * 可逐级回退的思考档位（由低到高）。
 *
 * `none` 刻意不放进这个列表：跨厂商语义不一致（Anthropic 的
 * `output_config.effort` 不接受 `none`），最低档再往下统一由
 * `thinkingEnabled: false` 表达关闭，由各厂商的 disabled 分支处理。
 */
const REASONING_EFFORT_FALLBACK_LADDER: readonly DelegatedTaskReasoningEffort[] = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

export interface DelegatedTaskThinkingFallbackStep {
  /** 下一次请求是否启用思考。 */
  thinkingEnabled: boolean;
  /** 下一次请求的思考档位；关闭思考时缺省。 */
  reasoningEffort?: DelegatedTaskReasoningEffort;
}

function isDelegatedTaskReasoningEffort(value: string): value is DelegatedTaskReasoningEffort {
  return (
    value === 'none' || (REASONING_EFFORT_FALLBACK_LADDER as readonly string[]).includes(value)
  );
}

/**
 * 构造「思考等级回退」的逐级候选：只降档、不跳档，最低档之后关闭思考。
 *
 * 子代理创建时由 category 自动定档（如 `ultrabrain` → `xhigh`），但上游模型
 * 不一定支持该档位。首条消息被上游以「思考等级不支持」拒绝时，调用方按此列表
 * 逐级重试，尽量保留仍可用的最高思考强度。
 */
export function buildDelegatedTaskThinkingFallbackSteps(
  currentEffort: string | undefined,
): DelegatedTaskThinkingFallbackStep[] {
  const normalized = currentEffort?.trim().toLowerCase();
  if (!normalized || !isDelegatedTaskReasoningEffort(normalized)) return [];
  const currentIndex = REASONING_EFFORT_FALLBACK_LADDER.indexOf(normalized);
  const steps: DelegatedTaskThinkingFallbackStep[] = [];
  for (let index = currentIndex - 1; index >= 0; index -= 1) {
    const effort = REASONING_EFFORT_FALLBACK_LADDER[index];
    if (effort) {
      steps.push({ thinkingEnabled: true, reasoningEffort: effort });
    }
  }
  steps.push({ thinkingEnabled: false });
  return steps;
}

/**
 * 把一步回退应用到子代理请求体。
 *
 * 同时删掉 `thinking`（新版结构化参数优先级高于 `thinkingEnabled` /
 * `reasoningEffort`，不删会让回退值被旧字段覆盖）。
 */
export function applyDelegatedTaskThinkingFallbackStep(
  requestData: Record<string, unknown>,
  step: DelegatedTaskThinkingFallbackStep,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...requestData };
  delete next['thinking'];
  if (step.thinkingEnabled && step.reasoningEffort) {
    next['thinkingEnabled'] = true;
    next['reasoningEffort'] = step.reasoningEffort;
  } else {
    next['thinkingEnabled'] = false;
    delete next['reasoningEffort'];
  }
  return next;
}

const REASONING_EFFORT_FIELD_PATTERN =
  /(?:reasoning[\s._-]?(?:effort|level)|output_config\.effort|thinking[\s._-]?(?:level|budget|config|mode|type)|enable_thinking|\bthinking\b|\beffort\b|\b(?:xhigh|minimal)\b|思考(?:等级|档位|预算|深度|模式)|['"`](?:none|minimal|low|medium|high|xhigh|max)['"`])/i;

const REASONING_EFFORT_REJECTION_PATTERN =
  /(?:unsupported|not\s+supported|does\s+not\s+support|doesn['’]?t\s+support|not\s+allowed|disallowed|invalid|unrecognized|unknown|unexpected|must\s+be|should\s+be|expected\s+(?:one\s+of|to\s+be)|out\s+of\s+range|exceed(?:s|ed)?|too\s+(?:large|high|big)|不支持|无效|非法|不允许|不可用|超出|不合法|错误)/i;

/**
 * 判断上游错误是否在说「思考等级 / 思考参数不被支持」。
 *
 * 覆盖常见上游文案：OpenAI `Unsupported parameter: 'reasoning_effort'`、
 * `Model does not support parameter reasoningEffort`、Anthropic
 * `output_config.effort: Input should be ...`、Gemini `Invalid value at
 * '...thinking_level'`，以及中文中转的「不支持思考等级」等。只用于「新建子代理
 * 首条消息立刻报错」的窄场景，不匹配时保持原有错误路径。
 */
export function isUnsupportedReasoningEffortError(errorText: string): boolean {
  if (errorText.trim().length === 0) return false;
  return (
    REASONING_EFFORT_FIELD_PATTERN.test(errorText) &&
    REASONING_EFFORT_REJECTION_PATTERN.test(errorText)
  );
}
