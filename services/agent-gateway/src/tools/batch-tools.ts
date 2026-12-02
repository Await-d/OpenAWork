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
  // 描述是模型侧的第一道提示：给出可直接照抄的形状，并点名 legacy 键，避免模型
  // 凭记忆拼 `{ recipient_name, parameters }`。注意这里只负责**引导**——那几个键
  // 在 handler 侧仍会被归一化接受（见 `resolveBatchEntryToolName`），描述不承担
  // 拒绝职责，所以错误文案里不再重复「不是 recipient_name」这种已经为假的断言。
  description:
    '并行执行多个运行时工具调用。**仅用于彼此独立、且你需要逐条看到每个子结果的调用**。' +
    '如果这些调用的结果还要被筛选 / 比较 / 汇总 / 去重 / 决定下一步，改用 `run_code` —— ' +
    '它能在代码里消费完整输出，只把结论回传，而本工具会把所有子结果全量塞回你的上下文。' +
    '入参形状：{ "tool_calls": [{ "tool": "<工具名>", "parameters": { ... } }] }。' +
    '子调用的工具名写在 tool 字段（不是 recipient_name / function / name），parameters 必须是对象。',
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
 * 子调用里可能承载工具名的 legacy 键（按优先级）。
 *
 * 为什么要兼容：`{ recipient_name, parameters }` 不是随机幻觉，而是 OpenAI
 * ChatGPT 插件时代的 legacy function-calling 形状——与 `functions.` 前缀同源。
 * 那一半我们早已在 dispatch 前剥掉（`legacy-tool-name-rewrite.ts`，注释写明
 * "legacy OpenAI function-calling payloads"），只认前缀、不认字段名会让同一份
 * 载荷半通半废：实测（2026-11-30）7 条子调用里 3 条用 `tool` 成功、4 条用
 * `recipient_name` 全废，整批白跑一轮；下一轮模型只改对第 1 条，又废一轮。
 *
 * 兼容范围必须**有界**：只接受下面这些「值是非空字符串、语义就是工具名」的键。
 * 其余未知键仍走 `buildBatchEntryShapeError`——那里不枚举键名，只把实际收到的
 * 键告诉模型，因为键名可以无限幻觉，枚举不完。
 */
const BATCH_TOOL_NAME_ALIAS_KEYS = ['recipient_name', 'tool_name', 'toolName', 'name'] as const;

/**
 * 解析子调用条目里的工具名，兼容 legacy 键名。
 *
 * 命中别名时**不改变任何后续语义**：工具名与 parameters 照原样进入
 * `executeNestedTool`，权限阶梯 / 审批 / 执行全部按内层工具走，因此兼容的只是
 * 「名字写在哪个键上」，不是权限。
 */
export function resolveBatchEntryToolName(entry: Record<string, unknown>): {
  tool: string;
  /** 命中的 legacy 键名；用规范键 `tool` 时为空。仅用于日志与测试断言。 */
  aliasedKey?: string;
} {
  const direct = entry['tool'];
  if (typeof direct === 'string' && direct.length > 0) {
    return { tool: direct };
  }
  for (const key of BATCH_TOOL_NAME_ALIAS_KEYS) {
    const value = entry[key];
    if (typeof value === 'string' && value.length > 0) {
      return { tool: value, aliasedKey: key };
    }
  }
  return { tool: '' };
}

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

/**
 * 子调用字段不合契约时的错误文案。
 *
 * 必须同时交代「实际收到了什么」与「正确形状是什么」。旧文案只有
 * `requires tool and object-shaped parameters` 一句：模型据此无法判断自己错在
 * 哪个字段，只能原样重试。实测（2026-11-30 排障）模型连续两次把子调用写成
 * OpenAI legacy function-calling 的 `{ recipient_name, parameters }` 形态 ——
 * 第一次 5/5 全废，第二次只把第 1 条改成 `tool`（5/6 仍废），两次 batch
 * 调用完全白跑。
 *
 * 判据按「缺什么」分叉，不按具体错误键名分叉：键名是模型幻觉出来的，枚举不完；
 * 把实际收到的键列出来，模型自己就能对上号。
 */
export function buildBatchEntryShapeError(input: {
  index: number;
  entry: Record<string, unknown>;
}): string {
  const { index, entry } = input;
  const keys = Object.keys(entry);
  const hasTool = typeof entry.tool === 'string' && entry.tool.length > 0;
  const rawParameters = entry.parameters;
  const hasParameters = typeof rawParameters === 'object' && rawParameters !== null;
  const example = '正确形状：{"tool":"grep","parameters":{"pattern":"x","path":"src"}}。';

  if (hasTool && !hasParameters) {
    const actualKind = rawParameters === null ? 'null' : typeof rawParameters;
    return `Batch entry ${index} 的 parameters 必须是对象，实际是 ${actualKind}。${example}`;
  }

  const actualKeys = keys.length > 0 ? keys.join(', ') : '空对象';
  return (
    `Batch entry ${index} 的字段不合契约：需要 { tool: string, parameters: object }，` +
    `实际收到 [${actualKeys}]。子调用的工具名写在 tool 字段。` +
    example
  );
}
