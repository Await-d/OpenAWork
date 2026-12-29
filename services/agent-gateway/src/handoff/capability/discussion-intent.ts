/**
 * 「普通对话本轮是否只是在讨论方案」的 AI 判定。
 *
 * 过去这里是一组中文/英文关键词正则（讨论 / 方案 / 如何实现 / 先不实施…）。
 * 关键词无法理解上下文，也会把「不要改接口，帮我实现登录」误判成讨论。
 * 现在统一交给 AI 通过结构化工具调用返回 `{ discussOnly, reason }`，
 * 网关只消费布尔字段；调用失败 / 无模型配置时安全回落为 false（沿用请求自己的对话模式）。
 */

import { z } from 'zod';

export const DISCUSSION_MODE_TOOL_NAME = 'submit_discussion_mode_decision';

export const DISCUSSION_MODE_TOOL_DESCRIPTION =
  '提交对用户本轮消息是否仅为方案讨论/只读咨询的结构化判断。必须调用本工具。';

export const discussionModeDecisionSchema = z.object({
  discussOnly: z.boolean(),
  reason: z.string().min(1),
});

export type DiscussionModeDecision = z.infer<typeof discussionModeDecisionSchema>;

export const DISCUSSION_MODE_SYSTEM_PROMPT = `你是一个对话模式判定器。判断用户本轮消息是否**只是**在讨论方案、评估设计、咨询思路/可行性，而**没有**要求立即动手修改代码或落地实施。

- discussOnly=true：用户明确只想聊方案/评估/咨询，或说「先不实施 / 只讨论 / 不要改代码」，或只是询问「如何实现 / 怎么设计 / 方案是否可行」。讨论过程中的短确认（如「对」「可以」）若上下文只是认可讨论内容、未要求动手，也为 true。
- discussOnly=false：用户明确要求实施、修改、修复、开发、部署、执行，或问题与方案讨论无关（普通问答、排障、解释概念等）。

注意区分「帮我实现登录页面，不要修改现有接口」→ 要求实施，应 false；「先讨论一下登录方案，不要改代码」→ 讨论，应 true。拿不准时填 false。
只输出结构化字段，不要解释多余内容。`;

export type DiscussionDecisionCaller = (input: {
  system: string;
  prompt: string;
  toolName: string;
  toolDescription: string;
  schema: typeof discussionModeDecisionSchema;
  signal: AbortSignal;
}) => Promise<unknown>;

export interface DiscussionModeClassification {
  discussOnly: boolean;
  reason: string;
}

export async function classifyDiscussionModeByAi(input: {
  message: string;
  callDecision: DiscussionDecisionCaller;
  timeoutMs?: number;
}): Promise<DiscussionModeClassification> {
  const controller = new AbortController();
  const timeoutMs = input.timeoutMs ?? 8_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const output = await Promise.race([
      input.callDecision({
        system: DISCUSSION_MODE_SYSTEM_PROMPT,
        prompt: `用户消息：${input.message}`,
        toolName: DISCUSSION_MODE_TOOL_NAME,
        toolDescription: DISCUSSION_MODE_TOOL_DESCRIPTION,
        schema: discussionModeDecisionSchema,
        signal: controller.signal,
      }),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () =>
          reject(new Error(`discussion mode classifier timeout (${timeoutMs}ms)`)),
        );
      }),
    ]);
    const parsed = discussionModeDecisionSchema.safeParse(output);
    if (!parsed.success) {
      return { discussOnly: false, reason: '输出格式不匹配，保持原对话模式' };
    }
    return { discussOnly: parsed.data.discussOnly, reason: parsed.data.reason };
  } catch (err) {
    return {
      discussOnly: false,
      reason: `AI 判定不可用（${err instanceof Error ? err.message : 'unknown'}），保持原对话模式`,
    };
  } finally {
    clearTimeout(timer);
  }
}
