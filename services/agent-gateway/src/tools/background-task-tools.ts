import type { ToolDefinition } from '@openAwork/agent-core';
import { z } from 'zod';

const backgroundOutputInputSchema = z
  .object({
    task_id: z.string().min(1).optional(),
    taskId: z.string().min(1).optional(),
    runId: z.string().min(1).optional(),
    session_id: z.string().min(1).optional(),
    sessionId: z.string().min(1).optional(),
    block: z.boolean().optional().default(false),
    full_session: z.boolean().optional().default(false),
    include_thinking: z.boolean().optional().default(false),
    include_tool_results: z.boolean().optional().default(false),
    message_limit: z.number().int().min(1).max(100).optional().default(20),
    since_message_id: z.string().min(1).optional(),
    thinking_max_chars: z.number().int().min(1).max(20000).optional().default(2000),
    timeout: z.number().int().min(1).max(600000).optional().default(60000),
  })
  .superRefine((value, context) => {
    if (!value.task_id && !value.taskId && !value.runId && !value.session_id && !value.sessionId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'task_id / taskId / runId / session_id / sessionId is required',
        path: ['task_id'],
      });
    }
  })
  .transform((value) => ({
    task_id:
      value.runId ?? value.taskId ?? value.task_id ?? value.sessionId ?? value.session_id ?? '',
    block: value.block,
    full_session: value.full_session,
    include_thinking: value.include_thinking,
    include_tool_results: value.include_tool_results,
    message_limit: value.message_limit,
    since_message_id: value.since_message_id,
    thinking_max_chars: value.thinking_max_chars,
    timeout: value.timeout,
  }));

const backgroundCancelInputSchema = z
  .object({
    task_id: z.string().min(1).optional(),
    taskId: z.string().min(1).optional(),
    runId: z.string().min(1).optional(),
    session_id: z.string().min(1).optional(),
    sessionId: z.string().min(1).optional(),
    all: z.boolean().optional().default(false),
  })
  .superRefine((value, context) => {
    if (
      value.all !== true &&
      !value.taskId &&
      !value.task_id &&
      !value.runId &&
      !value.sessionId &&
      !value.session_id
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'taskId / task_id / runId / session_id / sessionId is required when all=false',
        path: ['taskId'],
      });
    }
  })
  .transform((value) => ({
    taskId: value.runId ?? value.taskId ?? value.task_id ?? value.sessionId ?? value.session_id,
    all: value.all,
  }));

export const backgroundOutputToolDefinition: ToolDefinition<
  typeof backgroundOutputInputSchema,
  z.ZodUnknown
> = {
  name: 'background_output',
  description:
    '获取后台任务输出。默认只回任务状态与**子代理最终总结**（摘要视图，明显更省上下文）；需要逐条消息时显式传 full_session=true（返回最近的消息，受字符预算约束，可配合 message_limit / include_tool_results / since_message_id 过滤）。后台任务完成时系统会主动通知，block=true 极少使用。Timeout 取值是**毫秒 ms**，不是秒。task_id / taskId / runId 传任务主键（task.id）；也可直接传子会话的 session_id / sessionId 或通知里的 sessionID，工具会自动按子会话反查对应任务。',
  inputSchema: backgroundOutputInputSchema,
  outputSchema: z.unknown(),
  timeout: 30000,
  execute: async () => {
    throw new Error('background_output must execute through the gateway-managed sandbox path');
  },
};

export const backgroundCancelToolDefinition: ToolDefinition<
  typeof backgroundCancelInputSchema,
  z.ZodUnknown
> = {
  name: 'background_cancel',
  description:
    '停止 / 取消运行中的后台任务（含后台子代理）。传 task_id / taskId / runId 或子会话 session_id / sessionId 取消单个任务，传 all=true 取消本会话下全部可取消任务。取消会把子代理任务置为 cancelled、中止在飞流，并清理其待审批 / 待提问交互与待注入消息；已取消 / 已完成 / 已失败的任务不可再取消。',
  inputSchema: backgroundCancelInputSchema,
  outputSchema: z.unknown(),
  timeout: 30000,
  execute: async () => {
    throw new Error('background_cancel must execute through the gateway-managed sandbox path');
  },
};
