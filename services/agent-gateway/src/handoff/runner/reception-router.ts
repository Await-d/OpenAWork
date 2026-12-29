/**
 * 260518 · L1.2 b.router 实现
 *
 * 接待层意图路由：所有自然语言意图判断（路由路径 + 策略字段）统一由 AI 通过
 * 结构化工具调用返回，代码不再用关键词/正则猜测用户意图或策略。
 *
 * 路由结果：
 *   - 'direct'：极少数前台承接类消息（问候 / 致谢 / 简短状态确认），b 层直接答
 *   - 'light'：简单了解 / 解释 / 查看 / 只读检索 / 能力咨询，留在 reception 轻量回答
 *   - 'discuss'：方案讨论 / 评估 / 咨询；不创建 handoff，本轮以 clarify 模式只读承接
 *   - 'resume'：用户意图是续接上次未完成任务，不需要 PM1 重新规划
 *   - 'orchestrate'：实施任务，走 c→d→e/f/g 链路
 *   - 'grill'：高影响意图，先做多轮澄清拷问
 *   - 'clarify'：意图不清，b.companion 追问用户
 *   - 'cancel'：纯中止当前正在执行的团队任务
 *
 * 强约束：每条路由决策的策略字段均由 AI 显式传出（见 receptionDecisionSchema），
 * 便于审计与解释，禁止在代码里再按关键字二次判定。
 */

import { z } from 'zod';
import { depthForReadOnlyDecision, type OrchestrationDepth } from './orchestration-depth.js';

export type RouteDecision =
  'direct' | 'light' | 'discuss' | 'orchestrate' | 'clarify' | 'resume' | 'grill' | 'cancel';

/**
 * AI 给出的接待策略字段。这些决策过去由关键词/正则判定，现在统一由路由
 * AI 通过结构化工具调用传入，代码只消费字段。
 */
export interface ReceptionStrategy {
  /** 当前有进行中任务时，用户本条消息是否推翻/替换/否定当前方案与方向。 */
  supersedeActiveWork: boolean;
  /** 用户是否明确要求把浅编排升级为完整流程。 */
  upgradeToFullWorkflow: boolean;
  /** 用户是否要求继续/执行/完成现有任务或已有规划产物。 */
  continueExistingTask: boolean;
  /** 用户是否要求改变现有方案/技术栈/需求（为 true 时不得复用旧规划产物）。 */
  changeExistingPlan: boolean;
  /** 用户需求是否是对已有项目/服务执行直接运维操作（部署/启动/重启等）。 */
  directExecutionOperation: boolean;
}

export const DEFAULT_RECEPTION_STRATEGY: ReceptionStrategy = {
  supersedeActiveWork: false,
  upgradeToFullWorkflow: false,
  continueExistingTask: false,
  changeExistingPlan: false,
  directExecutionOperation: false,
};

export function emptyReceptionStrategy(
  overrides: Partial<ReceptionStrategy> = {},
): ReceptionStrategy {
  return { ...DEFAULT_RECEPTION_STRATEGY, ...overrides };
}

export interface RouteResult {
  decision: RouteDecision;
  /**
   * T-14 编排深度：`light`/`direct` 恒为 L0；`orchestrate` 由改动面判据给出
   * L1/L2/L3。未取到值时表示「待定」——`clarify`/`grill` 尚未成任务、
   * `resume` 继承被恢复任务的深度，均由 reception-orchestrator 决定。
   */
  orchestrationDepth?: OrchestrationDepth;
  /** 决策来源：确定性控制输入 or AI 结构化路由 */
  decisionSource: 'rule' | 'llm';
  /** 人类可读的决策理由（写入 audit log） */
  reason: string;
  /** AI 给出的策略字段（规则分支也统一填默认值，避免调用方出现 undefined 分叉）。 */
  strategy: ReceptionStrategy;
  clarifyKind?: 'empty' | 'too_short' | 'ambiguous';
  /** LLM 结构化路由的原始输出（仅 decisionSource='llm' 时有值） */
  llmRawOutput?: string;
  /**
   * 路由 LLM 调用失败 / 输出不可解析时的原始错误（仅降级结果带值）。
   *
   * 调用方据此区分「用户意图确实不明确（clarify）」与「路由模型本身不可用」：
   * 后者不应回一句「我需要更多信息」，而要明确告知路由调用失败。
   */
  llmError?: string;
}

export const RECEPTION_DECISION_TOOL_NAME = 'submit_reception_decision';

export const RECEPTION_DECISION_TOOL_DESCRIPTION =
  '提交对用户输入的结构化接待决策：包含路由路径与所有策略字段。必须调用本工具，不要用自然语言回复。';

/**
 * 结构化接待决策协议。字段名就是网关后续消费的策略语义；
 * 不允许靠输出文本里的关键词兜底（调用失败/格式非法一律安全降级）。
 */
export const receptionDecisionSchema = z.object({
  decision: z.enum([
    'direct',
    'light',
    'discuss',
    'orchestrate',
    'clarify',
    'resume',
    'grill',
    'cancel',
  ]),
  reason: z.string().min(1),
  depth: z.enum(['L1', 'L2', 'L3']).nullable().optional(),
  supersedeActiveWork: z.boolean(),
  upgradeToFullWorkflow: z.boolean(),
  continueExistingTask: z.boolean(),
  changeExistingPlan: z.boolean(),
  directExecutionOperation: z.boolean(),
});

export type ReceptionDecision = z.infer<typeof receptionDecisionSchema>;

// ─── LLM 上下文感知路由 ─────────────────────────────────────────────────────

/**
 * 传给 LLM 路由器的任务上下文摘要。
 * 由 reception-orchestrator 在调用前构建，让 LLM 能看到历史任务状态。
 */
export interface RouteLlmContext {
  /**
   * 上次任务的摘要信息。为 null 表示没有历史任务（首次对话或上次任务已全部完成）。
   * LLM 会据此判断用户是否想续接，以及新输入是否推翻当前任务。
   */
  previousTaskSummary: string | null;
  /** 未完成任务数量（0 表示没有可续接的任务） */
  incompleteTaskCount: number;
  /**
   * 当前主对话的活跃历史（由 `buildReceptionConversationHistory` 生成）。
   *
   * 路由 / 改写都是辅助 LLM 单次调用，不共享会话模型的流式上下文；不注入这段
   * 历史时，「刚才那个改一下」「对，就这样」在 2~3 轮后就会失去指代对象。
   * 历史口径与普通会话一致（经过压缩边界投影），不再额外截取「最近 N 轮」。
   */
  conversationHistory?: string | null;
}

function buildContextBlock(context: RouteLlmContext | null): string {
  if (!context) {
    return '（无历史任务上下文）';
  }
  const sections: string[] = [];
  if (context.incompleteTaskCount === 0 || !context.previousTaskSummary) {
    sections.push('当前没有未完成的历史任务。');
  } else {
    sections.push(
      `当前有 ${context.incompleteTaskCount} 个未完成任务：\n${context.previousTaskSummary}`,
    );
  }
  const conversationHistory = context.conversationHistory?.trim();
  if (conversationHistory) {
    sections.push(conversationHistory);
  }
  return sections.join('\n\n');
}

export const ROUTER_CLASSIFICATION_SYSTEM_PROMPT = `你是一个团队接待层的意图路由分类器。你需要根据用户输入**以及历史任务上下文**，调用工具返回结构化决策。

decision 字段必须使用小写枚举值：direct / light / discuss / orchestrate / clarify / resume / grill / cancel（下面条目的大写名称只是分类标签，不是输出值）。

各 decision 的含义：
- DISCUSS：用户在讨论方案、评估设计、征询思路/建议/可行性，或单纯询问「如何实现/怎么设计/方案是否可行」，尚未要求立即动手改动；包括方案讨论过程中的裸确认（如「对」「可以」「嗯」，结合上下文是在认可讨论内容而非确认执行）。此时只做只读了解与方案讨论，不触发实施或创建执行链；即使出现「方案/设计/实现」字样，只要没有明确实施指令也选 DISCUSS。
- RESUME：用户想继续、接着、恢复上次未完成的任务。结合历史任务上下文判断，而不是看字面词：历史有未完成任务 + 用户表达延续 → RESUME；但历史有未完成任务 + 用户提出全新且与上次任务无关的需求 → 按新需求选择（不选 RESUME）。
- DIRECT：只限问候、致谢、极简寒暄、简短状态确认。这类消息由接待层前台承接即可。
- LIGHT：简单了解、解释、查看、只读检索、对比，或**能力/功能咨询**（例如询问是否能操作浏览器、是否支持某能力、可以做什么、有哪些工具、会不会某操作）。这类问题留在 reception 由 AI 直接回答，不创建任何 handoff。明确修改、执行、部署或其他高风险意图不能选 LIGHT。
- ORCHESTRATE：用户**明确要求实施/修改/执行/部署/开发/修复**，或已确认开始动手时交给团队下游层处理。不要把「讨论/评估/如何实现/设计一个方案」或能力咨询判成 ORCHESTRATE。新需求即使用户说了"继续"也走这里（因为与上次任务无关）。
- GRILL：架构级/跨系统重构、数据库迁移、权限/安全高风险或删除生产数据等高影响改动，且影响范围尚未确认，需要先澄清方案再进入实施。选中后由接待层以 clarify 模式结合项目现状，用 AskUserQuestion 工具交互式提问并邀请方案审批，用户批准方案后才进入实施。
- CLARIFY：核心目标缺失、自相矛盾、缺少用户专属输入，或无法确认是只读了解还是修改/执行任务时使用；可安全推断的细节仍由下游补全。
- CANCEL：用户要求停止、取消、中止当前正在执行的任务，且没有提出新的任务目标。如果用户一边终止旧任务一边提出新目标，按新目标选择 decision，并把 supersedeActiveWork 设为 true。

策略字段（必须逐一给出布尔值，它们决定网关的系统行为，必须严格按语义判断）：
- supersedeActiveWork：结合历史任务上下文，判断用户这条新输入是否**推翻、替换、否定或与当前进行中的任务目标冲突**（换方案、改技术栈、改主意、否定旧方向、新目标与当前任务冲突等）。没有进行中的任务、或只是补充细节/追加不冲突需求/提问/催进度时填 false；纯取消用 CANCEL，不需要置 true。
- upgradeToFullWorkflow：用户是否明确要求把浅编排升级为完整流程（例如「升级流程」「升级为完整流程」「走完整流程」）。注意不要把它和「升级依赖版本」「升级 Node」这类开发任务混淆。
- continueExistingTask：用户是否要求继续、完成、执行**已有**任务或既有规划/任务产物，且没有提出会改变原规划范围的新需求。全新目标填 false。
- changeExistingPlan：用户是否要求改变已有方案、技术栈或需求方向，或在现有任务上新增 / 添加 / 删除 / 移除 / 替换 / 迁移 / 升级 / 重构 / 改写等会改变原规划范围的内容（包括「改用 X」「不要用 Y」「再加上 Z」）。为 true 时下游不得复用旧规划/任务清单，必须按新范围重新规划。
- directExecutionOperation：用户需求是否是对已有项目/服务执行**直接运维操作**（本地或远程部署、启动、重启、停止、运行容器/服务、compose up 等），且核心目标就是执行该操作。提问（「为什么没启动」）、实现脚本、讨论部署方案、修复部署 bug、补文档、研发改造等一律为 false。
- depth：当且仅当 decision=ORCHESTRATE 时给出实际改动面深度（L1/L2/L3）：
  - L1：单文件或单函数的小改动，且不涉及 schema、数据库迁移、权限/鉴权、构建或发布配置
  - L2：2–5 个文件、同一模块内的功能改动
  - L3：跨包/跨模块/架构级改动，或涉及 schema、迁移、权限、构建配置
  无法判断时按更深的深度给出；其他 decision 可省略或填 null。

判断原则：
- 出现「讨论 / 方案评估 / 可行性 / 建议 / 如何实现 / 怎么设计 / 先不实施」等表达且没有明确实施指令 → DISCUSS（不得创建实施 handoff）
- 能力/功能咨询（是否支持、能否操作、会不会、可以做什么等）→ LIGHT，直接回答即可，绝不派发给 PM1
- 只有明确的实施指令（如「帮我实现 / 修复这个 bug / 开始实施 / 按这个方案落地 / 确认执行」）才选 ORCHESTRATE
- 优先看历史上下文：有未完成任务 + 用户意图指向延续上次工作 → RESUME
- 用户输入与上次任务明显无关（即使包含"继续"等词）→ ORCHESTRATE
- 没有未完成任务时，即使表达像"继续" → 按新需求处理（ORCHESTRATE）
- 短输入（如"继续"、"对"、"嗯"）必须结合历史上下文判断其指代和意图
- 明确修改/执行意图优先于 LIGHT；无法确认只读或修改意图时选 CLARIFY，不要猜测
- 不要依赖单个词做决定：结合整句语义与对话上下文判断`;

export const ROUTER_LLM_TIMEOUT_MS = 20_000;

export type ReceptionDecisionCaller = (input: {
  system: string;
  prompt: string;
  toolName: string;
  toolDescription: string;
  schema: typeof receptionDecisionSchema;
  signal: AbortSignal;
}) => Promise<unknown>;

function buildLlmFallbackResult(
  reason: string,
  llmRawOutput: string | undefined,
  llmError: string | undefined,
  failureKind: 'parse' | 'error',
): RouteResult {
  // 不用关键词猜意图：
  // - 输出无法解析 → light，交回接待层由 AI 直接承接；
  // - 路由调用故障 → clarify + llmError，明确告知用户路由失败（不擅自升级编排）。
  const decision: RouteDecision = failureKind === 'error' ? 'clarify' : 'light';
  const fallbackReason =
    decision === 'clarify'
      ? '路由模型调用失败，无法判定意图'
      : '路由模型输出无法解析，交回接待层直接承接';
  return {
    decision,
    decisionSource: 'llm',
    reason: `${reason}，${fallbackReason}`,
    strategy: emptyReceptionStrategy(),
    ...(decision === 'clarify' ? { clarifyKind: 'ambiguous' as const } : {}),
    ...(llmRawOutput === undefined ? {} : { llmRawOutput }),
    ...(llmError === undefined ? {} : { llmError }),
  };
}

function mapReceptionDecision(decision: ReceptionDecision): RouteResult {
  const readOnlyDepth = depthForReadOnlyDecision(decision.decision);
  const orchestrationDepth =
    readOnlyDepth ??
    (decision.decision === 'orchestrate' ? (decision.depth ?? undefined) : undefined);
  return {
    decision: decision.decision,
    decisionSource: 'llm',
    reason: decision.reason.trim() || 'AI 结构化路由分类',
    ...(orchestrationDepth ? { orchestrationDepth } : {}),
    strategy: {
      supersedeActiveWork: decision.supersedeActiveWork,
      upgradeToFullWorkflow: decision.upgradeToFullWorkflow,
      continueExistingTask: decision.continueExistingTask,
      changeExistingPlan: decision.changeExistingPlan,
      directExecutionOperation: decision.directExecutionOperation,
    },
    llmRawOutput: JSON.stringify(decision),
  };
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * AI 结构化意图路由。
 *
 * `callDecision` 在生产由 `requestWorkflowLlmObject` 实现（强制工具调用 + Zod 校验），
 * 测试可直接返回符合协议的普通对象。任何输出非法 / 调用失败都安全降级，
 * 绝不回退到关键词升级编排。
 */
export async function routeByLlm(
  userIntent: string,
  callDecision: ReceptionDecisionCaller,
  context?: RouteLlmContext | null,
  promptUserIntent?: string,
): Promise<RouteResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ROUTER_LLM_TIMEOUT_MS);
  try {
    const contextBlock = buildContextBlock(context ?? null);
    const prompt = `历史任务上下文：\n${contextBlock}\n\n用户输入：${promptUserIntent ?? userIntent}`;
    const output = await Promise.race([
      callDecision({
        system: ROUTER_CLASSIFICATION_SYSTEM_PROMPT,
        prompt,
        toolName: RECEPTION_DECISION_TOOL_NAME,
        toolDescription: RECEPTION_DECISION_TOOL_DESCRIPTION,
        schema: receptionDecisionSchema,
        signal: controller.signal,
      }),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () =>
          reject(new Error(`router LLM timeout (${ROUTER_LLM_TIMEOUT_MS / 1000}s)`)),
        );
      }),
    ]);

    const parsed = receptionDecisionSchema.safeParse(output);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
      return buildLlmFallbackResult(
        `LLM 输出格式不匹配（${detail}）`,
        safeStringify(output),
        `LLM 输出格式不匹配：${detail}`,
        'parse',
      );
    }

    return mapReceptionDecision(parsed.data);
  } catch (err) {
    if (
      typeof err === 'object' &&
      err !== null &&
      (err as { code?: unknown }).code === 'workflow-object-output'
    ) {
      const message = err instanceof Error ? err.message : 'LLM 输出格式不匹配';
      return buildLlmFallbackResult(
        `LLM 输出格式不匹配（${message}）`,
        safeStringify((err as { rawObject?: unknown }).rawObject),
        message,
        'parse',
      );
    }
    const message = controller.signal.aborted
      ? `router LLM timeout (${ROUTER_LLM_TIMEOUT_MS / 1000}s)`
      : err instanceof Error
        ? err.message
        : 'unknown';
    return buildLlmFallbackResult(`LLM 路由失败（${message}）`, undefined, message, 'error');
  } finally {
    clearTimeout(timeout);
  }
}
