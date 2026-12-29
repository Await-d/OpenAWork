/**
 * T-15 编排深度判据（AI 结构化输出）。
 *
 * 权威定义见 `docs/architecture/team-orchestration-depth.md`：
 *   - L0 只读/问答，不产生变更
 *   - L1 单文件/单函数且不触碰 schema·迁移·权限·构建配置
 *   - L2 2–5 文件同一模块
 *   - L3 跨包/架构级，或触碰高风险面
 *
 * 设计约束：
 *   1. 深度只由 AI 根据实际改动面判断，不再用关键词/正则信号表；
 *   2. AI 通过结构化工具调用返回 `{ depth, reason }`；
 *   3. AI 缺失、超时或输出非法时保守取更深的 L2 并标注 `degraded`，绝不静默降级为 L1。
 */

import { z } from 'zod';

export const ORCHESTRATION_DEPTHS = ['L0', 'L1', 'L2', 'L3'] as const;

export type OrchestrationDepth = (typeof ORCHESTRATION_DEPTHS)[number];

/** 仅 `light` / `direct` 这类只读或前台直答决策可以直接判为 L0。 */
const READ_ONLY_DECISIONS = new Set(['light', 'direct', 'discuss']);

export function isOrchestrationDepth(value: unknown): value is OrchestrationDepth {
  return typeof value === 'string' && (ORCHESTRATION_DEPTHS as readonly string[]).includes(value);
}

export function depthForReadOnlyDecision(decision: string): OrchestrationDepth | null {
  return READ_ONLY_DECISIONS.has(decision) ? 'L0' : null;
}

export const ORCHESTRATION_DEPTH_TOOL_NAME = 'submit_orchestration_depth';

export const ORCHESTRATION_DEPTH_TOOL_DESCRIPTION =
  '提交对本次需求实际改动面和编排深度的结构化判断。必须调用本工具。';

export const orchestrationDepthDecisionSchema = z.object({
  depth: z.enum(['L1', 'L2', 'L3']),
  reason: z.string().min(1),
});

export type OrchestrationDepthDecision = z.infer<typeof orchestrationDepthDecisionSchema>;

export const ORCHESTRATION_DEPTH_SYSTEM_PROMPT = `你是一个改动面与编排复杂度判据模型。你需要判断用户需求的实际改动面，并调用工具返回结构化结果。

深度定义：
- L1：单文件或单函数的小改动，且不涉及 schema、数据库迁移、权限/鉴权、构建或发布配置
- L2：2–5 个文件、同一模块内的功能改动
- L3：跨包/跨模块/架构级改动，或涉及 schema、迁移、权限/鉴权、构建配置、发布配置

判断原则：
- 只看需求的实际改动面，不按措辞长度或语气推断；
- 参考历史上下文判断改动范围（如是否已有规划、涉及哪些模块）；
- 无法判断时按更深的深度输出，不要猜测为 L1。`;

export interface ResolvedOrchestrationDepth {
  depth: OrchestrationDepth;
  source: 'llm' | 'degraded';
  reason: string;
}

export type OrchestrationDepthDecisionCaller = (input: {
  system: string;
  prompt: string;
  toolName: string;
  toolDescription: string;
  schema: typeof orchestrationDepthDecisionSchema;
  signal: AbortSignal;
}) => Promise<unknown>;

/**
 * 解析编排深度：始终由 AI 结构化判断；调用缺失 / 超时 / 输出非法时保守降级到 L2
 * 并标注 `degraded`，让调用方可以记录可观测事件，而不是静默把任务当成小改动。
 */
export async function resolveOrchestrationDepth(input: {
  intent: string;
  /** 传给模型的完整需求文本；缺省沿用 `intent`（长输入落盘时传文件索引文本）。 */
  promptIntent?: string;
  callDecision?: OrchestrationDepthDecisionCaller;
  timeoutMs?: number;
}): Promise<ResolvedOrchestrationDepth> {
  if (!input.callDecision) {
    return { depth: 'L2', source: 'degraded', reason: '无可用深度判据模型' };
  }

  const controller = new AbortController();
  const timeoutMs = input.timeoutMs ?? 8_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const output = await Promise.race([
      input.callDecision({
        system: ORCHESTRATION_DEPTH_SYSTEM_PROMPT,
        prompt: `需求：${input.promptIntent ?? input.intent}`,
        toolName: ORCHESTRATION_DEPTH_TOOL_NAME,
        toolDescription: ORCHESTRATION_DEPTH_TOOL_DESCRIPTION,
        schema: orchestrationDepthDecisionSchema,
        signal: controller.signal,
      }),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () =>
          reject(new Error(`depth LLM timeout (${timeoutMs}ms)`)),
        );
      }),
    ]);
    const parsed = orchestrationDepthDecisionSchema.safeParse(output);
    if (parsed.success) {
      return { depth: parsed.data.depth, source: 'llm', reason: parsed.data.reason };
    }
    return { depth: 'L2', source: 'degraded', reason: '模型未返回合法深度' };
  } catch (err) {
    return {
      depth: 'L2',
      source: 'degraded',
      reason: `模型判据失败（${err instanceof Error ? err.message : 'unknown'}）`,
    };
  } finally {
    clearTimeout(timer);
  }
}
