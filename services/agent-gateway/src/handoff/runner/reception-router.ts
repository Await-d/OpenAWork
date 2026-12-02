/**
 * 260518 · L1.2 b.router 实现
 *
 * b 层拆分为 router + companion + scheduler（L1.2.2）。
 * 本模块是 b.router：意图识别（直答 / 走 c / 续接 / 紧急直派）+ 路由决策。
 *
 * 路由策略（规则快速预筛 + LLM 上下文感知判断）：
 *   1. 规则预筛：只处理确定性场景（问候/致谢 → direct，只读了解 → light，空输入/极短 → clarify）
 *   2. LLM 判断：其余输入交给 LLM，LLM 同时看到用户输入和历史任务上下文，
 *      判断是 RESUME（续接上次任务）/ ORCHESTRATE（新任务）/ LIGHT（只读任务）/ DIRECT / CLARIFY
 *
 * 路由结果：
 *   - 'direct'：极少数前台承接类消息（问候 / 致谢 / 简短状态确认），b 层直接答
 *   - 'light'：简单了解 / 解释 / 查看 / 只读检索，留在 reception 轻量回答
 *   - 'resume'：用户意图是续接上次未完成任务，不需要 PM1 重新规划
 *   - 'orchestrate'：默认路径，大多数问题 / 需求都走 c→d→e/f/g 链路
 *   - 'clarify'：意图不清，b.companion 追问用户
 *
 * 强制约束（L1.2.3）：
 *   - 每次路由决策必须可被 audit log 解释
 *   - decision_source: 'rule' | 'llm'
 */

import { shouldGrillIntent } from '../capability/grill-intent.js';
import {
  assessOrchestrationDepthByRules,
  depthForReadOnlyDecision,
  parseOrchestrationDepthFromLlm,
  DEPTH_OUTPUT_INSTRUCTION,
  type OrchestrationDepth,
} from './orchestration-depth.js';

export type RouteDecision = 'direct' | 'light' | 'orchestrate' | 'clarify' | 'resume' | 'grill';

export interface RouteResult {
  decision: RouteDecision;
  /**
   * T-14 编排深度：`light`/`direct` 恒为 L0；`orchestrate` 由改动面判据给出
   * L1/L2/L3。未取到值时表示「待定」——`clarify`/`grill` 尚未成任务、
   * `resume` 继承被恢复任务的深度，均由 reception-orchestrator 决定。
   *
   * 该字段只增不改：不参与任何既有判定分支，避免动到路由语义。
   */
  orchestrationDepth?: OrchestrationDepth;
  /** 决策来源：规则代码 or LLM 兜底 */
  decisionSource: 'rule' | 'llm';
  /** 人类可读的决策理由（写入 audit log） */
  reason: string;
  clarifyKind?: 'empty' | 'too_short' | 'ambiguous';
  /** LLM 分类的原始输出（仅 decisionSource='llm' 时有值） */
  llmRawOutput?: string;
}

// ─── 规则引擎（优先级高于 LLM） ─────────────────────────────────────────────

/**
 * 直答关键词：仅保留真正适合前台当场承接的超轻量消息。
 * 团队模式下，问候等前台消息走 direct；只读知识问答由 light 路径承接。
 */
const DIRECT_ANSWER_PATTERNS: readonly RoutePattern[] = [
  [/^(你好|hi|hello|hey|嗨|早上好|晚上好|下午好)/i, '问候语'],
  [/^(谢谢|感谢|thanks|thank you)/i, '感谢语'],
  [/^(收到|好的|好嘞|ok|okay|明白了|在吗)[!！。?？\s]*$/i, '简短确认'],
  [/^(那个|之前的|上次|刚才).*(怎么样|进度|状态)/i, '进度查询'],
];

type RoutePattern = readonly [RegExp, string];

const EXPLICIT_ORCHESTRATE_PATTERNS: readonly RoutePattern[] = [
  [/(实现|开发|编写|创建|构建|build|implement|create|develop)/i, '开发任务'],
  [/(修复|fix|bug|修|解决.*问题|repair)/i, '修复任务'],
  [/(重构|refactor|优化.*代码|改进.*架构)/i, '重构任务'],
  [/(添加|新增|加上|add|增加.*功能)/i, '功能新增'],
  [/(删除|移除|remove|去掉|清理)/i, '删除/清理任务'],
  [/(测试|test|单元测试|集成测试|写.*测试)/i, '测试任务'],
  [/(部署|deploy|上线|发布|release)/i, '部署任务'],
  [/(迁移|migrate|升级.*版本|migration)/i, '迁移任务'],
  [/(设计|design|架构.*设计|方案)/i, '设计任务'],
  [
    /(处理|处置|排查|诊断|检查|核查|配置|改成|改为|切换|回滚|重置|授权|提交|合并|推送|排障)/i,
    '高风险操作/诊断任务',
  ],
  [
    /(执行|运行|跑一下|跑|开始|启动|停止|暂停|重试|再试一次|再来一次|重启|restart|run|start|stop|pause|retry)/i,
    '操作指令',
  ],
  [/^(撤销|回退|撤回|undo|取消上次)/i, '撤销/回退指令'],
  [/^(是|对的|对|可以|行|没问题|确认|同意|yes|yeah|yep|ok go|do it|确认执行)/i, '确认执行'],
  [/^(不是|不对|不行|不可以|算了|取消|不要|别|no|nope|cancel|abort)/i, '否定/取消指令'],
  [
    /^(这个|那个|上面|下面|之前|刚才).*(看|改|修|调|查|做|弄|处理|搞|弄一下|改一下|调一下)/i,
    '指代+动作指令',
  ],
  [/(修改|更改|改动|编辑|改一下|edit|change|update)/i, '修改任务'],
  [/^(重新|再来|再试|重做|重新来|重新做|重新开始|redo|try again)/i, '重新执行指令'],
];

const LIGHT_PATTERNS: readonly RoutePattern[] = [
  [
    /^(请(?:帮我)?|帮我)?(了解|熟悉|概览|查看|看一下|看看|阅读|读一下|浏览|查阅|查询|检索|搜索|查一下|找一下|解释|解释一下|介绍|介绍一下|说明|说明一下|什么是|为何|为什么|怎么|如何|对比|比较|区别|分析|评估)(?=.{2,})/i,
    '只读了解/解释/检索',
  ],
  [
    /^(please\s+)?(what is|what are|explain|tell me about|how does|how do|why|overview|understand|learn about|show me|look at|view|inspect|read|browse|search|look up|lookup|compare|difference between|analy[sz]e|evaluate)\b(?=.{2,})/i,
    '只读了解/解释/检索',
  ],
];

const GENERIC_QUESTION_PATTERN = {
  pattern: /(吗|么|呢|？|\?)/i,
  reason: '只读提问默认按轻量回答处理',
} as const;

function matchRoutePattern(
  patterns: readonly RoutePattern[],
  input: string,
  decision: RouteDecision,
): RouteResult | null {
  for (const [pattern, reason] of patterns) {
    if (pattern.test(input)) return { decision, decisionSource: 'rule', reason };
  }
  return null;
}

/** 澄清信号：输入太短或太模糊 */
const MIN_ORCHESTRATE_LENGTH = 8;
/**
 * 极短阈值：低于此长度且不匹配任何模式时，直接判 clarify（不浪费 LLM 调用）。
 * 1 字符输入（如"嗯"、"啊"）几乎无法通过 LLM 判断意图。
 */
const MIN_LLM_FALLBACK_LENGTH = 2;

// 实现已下沉到 capability/grill-intent（c 层也要用；c 直接 import b 层 runner 违反跨层禁令）。
export { shouldGrillIntent };

/**
 * 规则引擎路由判断（快速预筛）。
 * 返回 null 表示规则无法确定，需要 LLM 做上下文感知判断。
 *
 * 规则只处理确定性场景：
 *   - 空输入 / 极短无意义 → clarify
 *   - 问候 / 致谢 / 简短确认 → direct
 * 其余所有输入（包括"继续"）都返回 null 交给 LLM，
 * 因为是否需要续接上次任务取决于历史上下文，纯关键词无法判断。
 *
 * Fix #6: orchestrate 模式优先级高于 direct。
 * 例如"我想问一下怎么实现 OAuth" 同时匹配"怎么"（direct）和"实现"（orchestrate），
 * 应该走 orchestrate。
 */
/**
 * T-14：给规则判定结果补编排深度，**不改变任何 decision**。
 * 只读/前台直答 → L0；orchestrate → 改动面判据；其余决策保持「待定」。
 */
function attachRuleDepth(result: RouteResult, userIntent: string): RouteResult {
  const readOnly = depthForReadOnlyDecision(result.decision);
  if (readOnly) {
    return { ...result, orchestrationDepth: readOnly };
  }
  if (result.decision !== 'orchestrate') {
    return result;
  }
  const assessed = assessOrchestrationDepthByRules(userIntent);
  return assessed.kind === 'assessed' ? { ...result, orchestrationDepth: assessed.depth } : result;
}

/** 模型路径可用的深度：只读决策恒 L0，orchestrate 依次尝试模型输出与规则。 */
function resolveLlmPathDepth(
  decision: RouteDecision,
  userIntent: string,
  rawOutput: string,
): OrchestrationDepth | undefined {
  const readOnly = depthForReadOnlyDecision(decision);
  if (readOnly) return readOnly;
  if (decision !== 'orchestrate') return undefined;
  const fromLlm = parseOrchestrationDepthFromLlm(rawOutput);
  if (fromLlm) return fromLlm;
  const assessed = assessOrchestrationDepthByRules(userIntent);
  return assessed.kind === 'assessed' ? assessed.depth : undefined;
}

/** 规则路由（对外入口）：判定逻辑与改前完全一致，仅附加深度字段。 */
export function routeByRules(userIntent: string): RouteResult | null {
  const result = classifyByRules(userIntent);
  return result ? attachRuleDepth(result, userIntent) : null;
}

function classifyByRules(userIntent: string): RouteResult | null {
  const trimmed = userIntent.trim();

  // 空输入 → clarify
  if (trimmed.length === 0) {
    return {
      decision: 'clarify',
      decisionSource: 'rule',
      reason: '输入为空',
      clarifyKind: 'empty',
    };
  }

  if (trimmed.length < MIN_ORCHESTRATE_LENGTH) {
    const explicit = matchRoutePattern(EXPLICIT_ORCHESTRATE_PATTERNS, trimmed, 'orchestrate');
    if (explicit) return explicit;
    const light = matchRoutePattern(LIGHT_PATTERNS, trimmed, 'light');
    if (light) return light;
    const direct = matchRoutePattern(DIRECT_ANSWER_PATTERNS, trimmed, 'direct');
    if (direct) return direct;
    // 极短输入（≤1 字符）且不匹配任何模式 → 直接 clarify，不浪费 LLM 调用
    if (trimmed.length <= MIN_LLM_FALLBACK_LENGTH - 1) {
      return {
        decision: 'clarify',
        decisionSource: 'rule',
        reason: `输入过短（${trimmed.length} 字符），无法判断意图`,
        clarifyKind: 'too_short',
      };
    }
    // 2~7 字符且不匹配直答模式 → 返回 null 交给 LLM 兜底判断
    // 短输入可能承载延续/确认/指代等隐含意图，LLM 结合上下文能做更准确判断
    return null;
  }

  if (shouldGrillIntent(trimmed)) {
    return {
      decision: 'grill',
      decisionSource: 'rule',
      reason: '架构级/跨系统/高风险意图，需先澄清拷问',
      clarifyKind: 'ambiguous',
    };
  }

  const explicit = matchRoutePattern(EXPLICIT_ORCHESTRATE_PATTERNS, trimmed, 'orchestrate');
  if (explicit) return explicit;
  const light = matchRoutePattern(LIGHT_PATTERNS, trimmed, 'light');
  if (light) return light;
  const direct = matchRoutePattern(DIRECT_ANSWER_PATTERNS, trimmed, 'direct');
  if (direct) return direct;

  // 能走到这里说明不含任何修改/执行信号（EXPLICIT_ORCHESTRATE_PATTERNS 已提前返回），提问按只读处理
  if (GENERIC_QUESTION_PATTERN.pattern.test(trimmed)) {
    return {
      decision: 'light',
      decisionSource: 'rule',
      reason: GENERIC_QUESTION_PATTERN.reason,
    };
  }

  // 规则无法判断 → 交给 LLM
  return null;
}

// ─── LLM 上下文感知路由 ─────────────────────────────────────────────────────

/**
 * 传给 LLM 路由器的任务上下文摘要。
 * 由 reception-orchestrator 在调用前构建，让 LLM 能看到历史任务状态。
 */
export interface RouteLlmContext {
  /**
   * 上次任务的摘要信息。为 null 表示没有历史任务（首次对话或上次任务已全部完成）。
   * LLM 会据此判断用户是否想续接。
   */
  previousTaskSummary: string | null;
  /** 未完成任务数量（0 表示没有可续接的任务） */
  incompleteTaskCount: number;
}

function buildContextBlock(context: RouteLlmContext | null): string {
  if (!context) {
    return '（无历史任务上下文）';
  }
  if (context.incompleteTaskCount === 0 || !context.previousTaskSummary) {
    return '当前没有未完成的历史任务。';
  }
  return `当前有 ${context.incompleteTaskCount} 个未完成任务：\n${context.previousTaskSummary}`;
}

export const ROUTER_CLASSIFICATION_SYSTEM_PROMPT = `你是一个意图路由分类器。你需要根据用户输入**以及历史任务上下文**判断应该走哪条路径。

分类规则：
- RESUME：用户想继续、接着、恢复上次未完成的任务。判断依据不只是"继续"等关键词，而是结合用户输入和历史任务上下文综合判断。例如：历史有未完成任务 + 用户说"上次的那个弄完它"、"还有没搞定的继续吧"、"接着来" → RESUME。但如果历史有未完成任务 + 用户提出了一个全新的、与上次任务无关的需求 → ORCHESTRATE。如果用户输入明确指向"继续做上次的事"但历史没有未完成任务 → ORCHESTRATE（当作新需求处理）。
- DIRECT：只限问候、致谢、极简确认、简短进度确认。这类消息由接待层前台承接即可。
- LIGHT：简单了解、解释、查看、只读检索或对比，留在 reception 轻量回答，不创建完整 handoff。明确修改、执行、部署或其他高风险意图不能选 LIGHT。
- ORCHESTRATE：需要修改、执行、部署、开发、修 bug、重构、设计方案或其他高风险操作时交给团队下游层处理。新需求即使用户说了"继续"也走这里（因为与上次任务无关）。
- CLARIFY：核心目标缺失、自相矛盾、缺少用户专属输入，或无法确认是只读了解还是修改/执行任务时使用；可安全推断的细节仍由下游补全

判断原则：
- 优先看历史上下文：有未完成任务 + 用户意图指向延续上次工作 → RESUME
- 用户输入与上次任务明显无关（即使包含"继续"等词）→ ORCHESTRATE
- 没有未完成任务时，即使匹配"继续"关键词 → ORCHESTRATE
- 短输入（如"继续"、"对"、"嗯"）需结合上下文判断
- 明确修改/执行意图优先于 LIGHT；无法确认只读或修改意图时选 CLARIFY，不要猜测

严格按以下格式输出：
DECISION: RESUME|DIRECT|LIGHT|ORCHESTRATE|CLARIFY
REASON: <一句话理由>

判定为 ORCHESTRATE 时追加一行：
${DEPTH_OUTPUT_INSTRUCTION}`;

function parseRouteDecision(raw: string): RouteDecision | null {
  const normalized = raw.toUpperCase();
  if (normalized === 'RESUME') return 'resume';
  if (normalized === 'DIRECT') return 'direct';
  if (normalized === 'LIGHT') return 'light';
  if (normalized === 'ORCHESTRATE') return 'orchestrate';
  if (normalized === 'CLARIFY') return 'clarify';
  return null;
}

function hasExplicitOrchestrateIntent(userIntent: string): boolean {
  return EXPLICIT_ORCHESTRATE_PATTERNS.some(([pattern]) => pattern.test(userIntent.trim()));
}

function hasExplicitLightIntent(userIntent: string): boolean {
  return LIGHT_PATTERNS.some(([pattern]) => pattern.test(userIntent.trim()));
}

function buildLlmFallbackResult(
  userIntent: string,
  reason: string,
  llmRawOutput?: string,
): RouteResult {
  const decision = hasExplicitOrchestrateIntent(userIntent)
    ? 'orchestrate'
    : hasExplicitLightIntent(userIntent)
      ? 'light'
      : 'clarify';
  const fallbackReason =
    decision === 'orchestrate'
      ? '检测到明确修改/执行或高风险意图，降级走编排'
      : decision === 'light'
        ? '检测到明确只读意图，降级走轻量回答'
        : '未检测到明确只读或修改意图，要求补充目标';
  // 降级路径没有可靠的模型深度输出，但只读决策仍恒为 L0；
  // orchestrate 回退到改动面规则，规则不确定时保持待定由编排层兜底。
  const orchestrationDepth = resolveLlmPathDepth(decision, userIntent, llmRawOutput ?? '');
  return {
    decision,
    decisionSource: 'llm',
    reason: `${reason}，${fallbackReason}`,
    ...(decision === 'clarify' ? { clarifyKind: 'ambiguous' as const } : {}),
    ...(llmRawOutput === undefined ? {} : { llmRawOutput }),
    ...(orchestrationDepth ? { orchestrationDepth } : {}),
  };
}

/**
 * LLM 上下文感知路由。当规则引擎无法判断时调用。
 * LLM 同时看到用户输入和历史任务上下文，能准确判断是否需要续接。
 * 如果 LLM 也失败，按明确只读、明确修改或意图不明分别选择 light、orchestrate 或 clarify。
 * 超时设为 8s：注入历史任务上下文后 prompt 变长，3s 经常不够用；
 * 路由分类是简单单次调用，8s 已足够，不会显著影响用户体验。
 */
export async function routeByLlm(
  userIntent: string,
  callLlm: (prompt: string, signal: AbortSignal) => Promise<string>,
  context?: RouteLlmContext | null,
): Promise<RouteResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const contextBlock = buildContextBlock(context ?? null);
    const fullPrompt = `${ROUTER_CLASSIFICATION_SYSTEM_PROMPT}\n\n历史任务上下文：\n${contextBlock}\n\n用户输入：${userIntent}`;
    const output = await Promise.race([
      callLlm(fullPrompt, controller.signal),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () =>
          reject(new Error('router LLM timeout (8s)')),
        );
      }),
    ]);

    const decisionMatch = /DECISION:\s*(RESUME|DIRECT|LIGHT|ORCHESTRATE|CLARIFY)/i.exec(output);
    const reasonMatch = /REASON:\s*(.+)/i.exec(output);

    if (decisionMatch) {
      const raw = decisionMatch[1];
      const decision = raw ? parseRouteDecision(raw) : null;
      if (decision) {
        const orchestrationDepth = resolveLlmPathDepth(decision, userIntent, output);
        return {
          decision,
          decisionSource: 'llm',
          reason: reasonMatch?.[1]?.trim() ?? 'LLM 分类',
          llmRawOutput: output,
          ...(orchestrationDepth ? { orchestrationDepth } : {}),
        };
      }
    }

    return buildLlmFallbackResult(userIntent, 'LLM 输出格式不匹配', output);
  } catch (err) {
    return buildLlmFallbackResult(
      userIntent,
      `LLM 路由失败（${err instanceof Error ? err.message : 'unknown'}）`,
    );
  } finally {
    clearTimeout(timeout);
  }
}
