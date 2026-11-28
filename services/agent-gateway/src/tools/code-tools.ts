import type { ToolDefinition } from '@openAwork/agent-core';
import { z } from 'zod';

/**
 * `run_code`（PTC / Programmatic Tool Calling）的单次代码长度上限。
 *
 * 50k 字符约等于 1.2k 行紧凑 JS，足够写「遍历 → 过滤 → 汇总」这类编排脚本；
 * 再长就不是编排而是把整个应用塞进一次调用，那应该走 `write` + `bash`。
 * 上限同时也是落库体积的护栏：这段代码会进 `part_v2.data`。
 */
export const CODE_RUN_MAX_CODE_CHARS = 50_000;

/** 默认执行预算。与 `bash` 的默认超时一致，模型不必每次显式声明。 */
export const CODE_RUN_TIMEOUT_DEFAULT_MS = 120_000;

/** 单次执行预算硬上限。超过这个值的请求会被夹到上限，而不是报错。 */
export const CODE_RUN_TIMEOUT_MAX_MS = 600_000;

/**
 * 单次代码里允许发起的工具调用次数上限。
 *
 * 50 是一个刻意保守的值：PTC 的收益来自「一次调用替代 N 次往返」，N 通常在
 * 10–30 之间。设上限是为了拦住 `while (true) { await tools.read(...) }` 这类
 * 会把网关拖进长时间占用、且产生海量审计记录的死循环。超限直接抛错给代码，
 * 让模型自己收敛循环条件，而不是静默截断（静默截断会让模型以为跑完了）。
 */
export const CODE_RUN_MAX_TOOL_CALLS = 50;

/**
 * 单条子调用回传给模型的**预览**长度。
 *
 * 这是 PTC 省上下文的**关键**：完整输出只在代码内存里可用（`tools.read(...)`
 * 拿到的是全文），回传给模型的只有这段头部预览。若把全文都塞进 tool_result，
 * 30 次 `read` 就能把一轮上下文打满，PTC 反而比逐个调用更贵。
 */
export const CODE_RUN_CALL_PREVIEW_CHARS = 300;

/** 代码 `return` 值的序列化上限。这是模型的**结论**，给足空间。 */
export const CODE_RUN_RESULT_MAX_CHARS = 20_000;

/** 捕获的 `console.*` 条数上限。 */
export const CODE_RUN_LOG_MAX_ENTRIES = 200;

/** 单条日志的长度上限。 */
export const CODE_RUN_LOG_LINE_MAX_CHARS = 500;

/**
 * 不允许在 `run_code` 内部发起的工具。
 *
 * - `batch`：嵌套编排会让审批上下文无法追踪（与 `batch` 禁用自身同理）。
 * - `run_code`：递归自调用没有深度护栏，等价于允许写无限递归。
 * - `mcp_call` / `mcp_list_tools`：MCP 需要独立的权限审计与审批流。
 */
export const CODE_RUN_DISALLOWED = new Set(['batch', 'run_code', 'mcp_call', 'mcp_list_tools']);

/**
 * 是否整体停用了 `run_code`（PTC）。
 *
 * `OPENAWORK_DISABLE_RUN_CODE=1` 时：工具**不出现在模型工具面**（`tool-definitions`
 * 过滤），且即便被直接调用也**在入口拒绝**（handler 守卫）。两层都要，缺一不可——
 * 只隐藏定义挡不住手工构造的请求（历史会话重放、第三方客户端），只拦执行又会
 * 让模型看到一个必然失败的工具。
 *
 * 与 `isFlatMcpToolsDisabled` 同口径：**调用时**读 `process.env`，不是模块加载时
 * 快照，这样测试与嵌入式调用可以按需开关。
 *
 * 为什么需要它：`run_code` 能执行任意 JS，属于「要么全信、要么不用」的能力。
 * 共享网关 / 合规环境宁可整体关掉，也不希望它留在工具面里增加误用面。
 */
export function isCodeRunDisabled(): boolean {
  return globalThis.process?.env?.['OPENAWORK_DISABLE_RUN_CODE'] === '1';
}

const codeRunToolInputSchema = z.object({
  code: z
    .string()
    .min(1)
    .max(CODE_RUN_MAX_CODE_CHARS)
    .describe(
      '要执行的 JavaScript 源码（函数体）。用 `return` 交出结论；' +
        '`await tools.call(工具名, 参数)` 或 `await tools.工具名(参数)` 调用其它工具。',
    ),
  timeoutMs: z
    .number()
    .int()
    .min(1)
    .max(CODE_RUN_TIMEOUT_MAX_MS)
    .optional()
    .describe(`执行预算（毫秒），默认 ${CODE_RUN_TIMEOUT_DEFAULT_MS}。`),
});

const codeRunCallSchema = z.object({
  tool: z.string(),
  /** 与 `batch` 同源的子调用指纹，续跑时用它跳过已完成调用。 */
  identity: z.string(),
  /** `pending` = 撞审批挂起，需要用户批准后重跑。 */
  status: z.enum(['completed', 'error', 'skipped', 'pending']),
  isError: z.boolean(),
  /** 该子调用输出的**头部预览**（不是全文；全文只在代码内存里）。 */
  preview: z.string(),
  durationMs: z.number().optional(),
  /**
   * 该调用是「审批中断后重放」时从上次结果里取回的，**没有重新执行**。
   *
   * 为什么需要这个标记：重放时为了不重复产生副作用（`write` / `bash` 做第二遍），
   * 已完成的子调用不再执行；但上次只落了预览、没留全文，所以代码拿到的
   * 是预览而不是完整输出。模型看到该标记就应当知道「这条数据可能不完整」，
   * 需要完整内容时单独再调一次那个工具。
   */
  resumed: z.boolean().optional(),
});

const codeRunToolOutputSchema = z.object({
  ok: z.boolean(),
  /** 代码 `return` 的值（已按 `CODE_RUN_RESULT_MAX_CHARS` 裁剪）。 */
  result: z.unknown(),
  /** 代码里 `console.*` 的输出。 */
  logs: z.array(z.string()),
  /** 每次工具调用的审计记录（预览级，非全文）。 */
  calls: z.array(codeRunCallSchema),
  totalCalls: z.number().int().min(0),
  /** 其中有多少条是「重放取回、未真正执行」的（>0 时结论可能基于预览）。 */
  degradedCalls: z.number().int().min(0),
});

export const codeRunToolDefinition: ToolDefinition<
  typeof codeRunToolInputSchema,
  typeof codeRunToolOutputSchema
> = {
  name: 'run_code',
  description: [
    '执行一段 JavaScript 编排脚本，脚本内可以调用其它工具，只把**结论**回传。',
    '',
    '适用：需要对多个文件/多条命令做「批量 → 过滤 → 汇总」，逐条调用会浪费大量往返与上下文时。',
    '不适用：单步操作（直接调那个工具）、需要人逐步确认的破坏性操作。',
    '',
    '写法：',
    '  const files = await tools.glob({ pattern: "**/*.ts" });',
    '  const hits = [];',
    '  for (const f of files.files) {',
    '    const r = await tools.grep({ pattern: "TODO", path: f });',
    '    if (r.matches.length) hits.push(f);',
    '  }',
    '  return { count: hits.length, sample: hits.slice(0, 5) };',
    '',
    `约束：单次最多 ${CODE_RUN_MAX_TOOL_CALLS} 次工具调用；子调用输出只有头部预览会回到你这里，` +
      '完整内容请在代码里自己消费；必须用 `return` 交出 JSON 可序列化的结论。',
    '',
    '注意：这里不是安全沙箱。执行它等同于允许在本机跑代码（与 bash 同级），' +
      '因此该工具默认需要用户批准；代码内的工具调用仍各自走各自的审批。',
  ].join('\n'),
  inputSchema: codeRunToolInputSchema,
  outputSchema: codeRunToolOutputSchema,
  // 外层守卫给到硬上限：真正的预算由 handler 内的 timeoutMs 控制，
  // 这里若用默认 120s 会把用户显式要求的长任务提前掐断。
  timeout: CODE_RUN_TIMEOUT_MAX_MS,
  execute: async () => {
    throw new Error('run_code must execute through the gateway-managed sandbox path');
  },
};
