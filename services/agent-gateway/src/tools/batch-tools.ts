import type { ToolDefinition } from '@openAwork/agent-core';
import { z } from 'zod';

const batchToolInputSchema = z.object({
  tool_calls: z
    .array(
      z.object({
        tool: z.string().min(1),
        parameters: z.record(z.unknown()),
      }),
    )
    .min(1),
});

const batchToolOutputSchema = z.object({
  results: z.array(
    z.object({
      tool: z.string(),
      /**
       * 子调用的身份指纹（`<tool>#<hash>`）。续跑时用它判断「这个子调用上一次
       * 是否已经跑完」，避免整批重放把已成功的 `write` / `edit` 再做一遍。
       */
      identity: z.string(),
      /** 终态。`pending` = 撞审批挂起（此前只能和 `error` 混在一起）。 */
      status: z.enum(['completed', 'error', 'skipped', 'pending']),
      isError: z.boolean(),
      output: z.unknown(),
      durationMs: z.number().optional(),
    }),
  ),
  total: z.number().int().min(0),
});

export const batchToolDefinition: ToolDefinition<
  typeof batchToolInputSchema,
  typeof batchToolOutputSchema
> = {
  name: 'batch',
  description: '并行执行多个运行时工具调用。仅用于相互独立、不要求严格顺序的调用。',
  inputSchema: batchToolInputSchema,
  outputSchema: batchToolOutputSchema,
  timeout: 120000,
  execute: async () => {
    throw new Error('batch must execute through the gateway-managed sandbox path');
  },
};

export const BATCH_TOOL_MAX_CALLS = 25;
export const BATCH_TOOL_DISALLOWED = new Set(['batch', 'mcp_call', 'mcp_list_tools']);

/**
 * 单个子结果允许回传的字符上限。
 *
 * 为什么必须在**结构内**裁剪：`tool-output-truncator` 的通用截断是「按行 + 按字节
 * 取头部」，作用在 `state.output` 这个**字符串**上。`batch` 的 output 是
 * `{results:[...]}` 的 JSON 序列化，被通用截断切一刀就成了非法 JSON —— 模型拿到
 * 半截结构只能猜，前端刷新后也解析不出来。
 *
 * 为什么是 6k：`BATCH_TOOL_MAX_CALLS = 25`，25 × 6k = 150k，仍在存储上限
 * 200k 字符之内；再大就会让整批结果先撞存储上限，同样是被硬切。
 *
 * 语义上这是对的：`batch` 是「并发跑 N 个独立调用」，模型需要的是**每条结果的
 * 头部**（够判断/够定位），不是某一条的全部。要全文就该单独调那个工具。
 */
export const BATCH_SUB_OUTPUT_MAX_CHARS = 6_000;

/** 单条子结果超限时的裁剪标记（中文，面向模型）。 */
export function buildBatchSubOutputTruncationNotice(input: {
  tool: string;
  originalChars: number;
}): string {
  return `\n\n[该子结果已截断：原始 ${input.originalChars} 字符，超过 batch 单条上限 ${BATCH_SUB_OUTPUT_MAX_CHARS} 字符。需要完整内容请单独调用 ${input.tool} —— batch 子结果只保留头部。]`;
}
