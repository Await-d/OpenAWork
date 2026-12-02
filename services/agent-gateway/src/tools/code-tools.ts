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
 * `timeoutMs` 字段说明——**单一来源**。
 *
 * `tool-parameters/filesystem.ts` 的 `run_code` 参数 schema 直接引用本常量：模型看到的
 * 字段说明来自那份 schema（`tool-adapter` 的 zod→JSON Schema 不输出 `description`），
 * 两处各写一份必然漂移，而漂移的代价是模型不知道外层预算存在。
 *
 * 实测现场（两次各浪费一整轮）：模型给嵌套 `bash` 写 `timeout: 900000` / `1800000`，
 * 外层 120s 到点把整段代码杀掉（`run_code 执行超过 119998ms 预算，已中止`），子调用被
 * 记成 `aborted` 且标注「副作用可能已发生」。所以这里必须点明「嵌套声明的 timeout
 * 不会延长外层预算」，并给出长任务的正确路径。
 */
export const CODE_RUN_TIMEOUT_DESCRIPTION = [
  `执行预算（毫秒），默认 ${CODE_RUN_TIMEOUT_DEFAULT_MS}，硬上限 ${CODE_RUN_TIMEOUT_MAX_MS}（超出夹到上限）。`,
  '这是**整段代码**的预算：嵌套工具自己声明的更长 timeout 仍会被它掐断 —— ' +
    `\`tools.bash({ timeout: 900000 })\` 到 ${CODE_RUN_TIMEOUT_DEFAULT_MS / 1000}s 一样被中止，` +
    '子调用记为 aborted 且「副作用可能已发生」。',
  '长构建 / 跑测试请改用 `run_bash_in_background` + `bash_output`，不要用 `run_code` + `bash`。',
].join('\n');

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
 * 只读子调用的额度，与有副作用的调用**分开计**。
 *
 * 只读工具幂等（重放安全、不产生外部影响），且「扫几百个文件再汇总」正是 PTC 的主力
 * 场景。用一个 50 的统一上限卡住它，等于让能力在最需要的地方不可用。
 */
export const CODE_RUN_MAX_READ_TOOL_CALLS = 400;

/**
 * `calls[]` 明细的条数上限。
 *
 * 这些明细会原样进 tool_result（模型可见）。只读额度放宽到 400 后，按每条 300 字符
 * 预览算就是 ~120KB —— 足以打爆一轮上下文。因此明细封顶，超出部分只保留在
 * `totalCalls` / `callsTruncated` 里（模型仍知道「总共跑了几次」）。
 */
export const CODE_RUN_MAX_CALL_RECORDS = 200;

/**
 * 只读且幂等的子工具。
 *
 * **未登记的一律按有副作用算**（fail-closed）：额度分档是「放宽」，任何新工具默认
 * 不该继承放宽后的额度。要进这个表，必须同时满足「只读」与「重放无副作用」。
 */
export const CODE_RUN_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'glob',
  'grep',
  'list',
  'read_tool_output',
  'look_at',
  'workspace_review_status',
  'workspace_review_diff',
  'lsp_diagnostics',
  'lsp_goto_definition',
  'lsp_goto_implementation',
  'lsp_find_references',
  'lsp_symbols',
  'lsp_prepare_rename',
  'lsp_hover',
  'lsp_call_hierarchy',
  'codegraph_status',
  'codegraph_search',
  'codegraph_node',
  'codegraph_callers',
  'codegraph_impact',
  'models',
  'todoread',
  'subtodoread',
  'task_list',
  'task_get',
  'session_list',
  'session_read',
  'session_search',
  'session_info',
]);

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
 * `run_code` 的失败/中止种类。**正交**：彼此不可推导，调用方按它决定下一步动作。
 *
 * | kind | 含义 | 模型应该做什么 |
 * | --- | --- | --- |
 * | `exception` | 程序抛错或语法错误 | 改代码 |
 * | `timeout` | 预算耗尽 | 拆小或显式放宽 `timeoutMs` |
 * | `pending-approval` | 子调用等审批，**已暂停** | 等用户批准，不要重写代码 |
 * | `call-limit` | 子调用额度用尽 | 用 `batch` 分批，或收敛循环 |
 * | `blocked-tool` | 调用了禁止的子工具 | 拆到顶层单独发起 |
 * | `invalid-output` | 返回值无法序列化成 JSON | 只返回可序列化的值 |
 *
 * 刻意**不含** `worker-exit` / `sandbox-unavailable`：当前执行基底是进程内 vm，
 * 不存在"执行载体死亡"与"沙箱建立失败"这两种情形。留着就是永不命中的枚举噪声。
 */
export const CODE_RUN_FAILURE_KINDS = [
  'exception',
  'timeout',
  'pending-approval',
  'call-limit',
  'blocked-tool',
  'replay-divergence',
  'invalid-output',
] as const;

export type CodeRunFailureKind = (typeof CODE_RUN_FAILURE_KINDS)[number];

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
        '`await tools.call(工具名, 参数)` 或 `await tools.工具名(参数)` 调用其它工具。' +
        '注意 `tools.*` 返回的是各工具的**原始 output**（`glob` / `grep` 是字符串，`read` 是对象），' +
        '没有统一结构，详见工具说明里的返回值契约。',
    ),
  timeoutMs: z
    .number()
    .int()
    .min(1)
    .max(CODE_RUN_TIMEOUT_MAX_MS)
    .optional()
    .describe(CODE_RUN_TIMEOUT_DESCRIPTION),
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
  /**
   * 因超过 `CODE_RUN_LOG_MAX_ENTRIES` 被省略的日志条数（0 = 完整）。
   *
   * 必须显式回报，不能静默丢弃：模型会以为自己看全了日志，进而基于残缺信息
   * 下结论。与 DSH 的 `outputTruncated` 同口径——截断是展示层限制，既不取消
   * 执行（那会打断已经发生的外部动作），也不得伪装成完整输出。
   */
  logsTruncated: z.number().int().min(0),
  /** 每次工具调用的审计记录（预览级，非全文，最多 `CODE_RUN_MAX_CALL_RECORDS` 条）。 */
  calls: z.array(codeRunCallSchema),
  /**
   * 因超过 `CODE_RUN_MAX_CALL_RECORDS` 而未落明细的调用条数（0 = 明细完整）。
   *
   * 与 `logsTruncated` 同口径：封顶是上下文保护，必须显式回报。模型据此知道
   * 「明细只到第 200 条」，需要看某一条时单独重跑那一小段代码。
   */
  callsTruncated: z.number().int().min(0),
  totalCalls: z.number().int().min(0),
  /**
   * 失败/中止的**结构化**原因。成功时缺席。
   *
   * 与 `ok` / `result.error` 并存而不是替换它们：前者是给机器判定的枚举，后者是
   * 给人看的原文。三者描述同一件事，不要因为「有冗余」就删掉任何一个——UI 与历史
   * 会话都还在读 `ok` 与 `result`。
   */
  failure: z
    .object({
      kind: z.enum(CODE_RUN_FAILURE_KINDS),
      /** 与 `result.error` 同源，便于单独读取时不必再解一层。 */
      message: z.string(),
    })
    .optional(),
  /** 其中有多少条是「重放取回、未真正执行」的（>0 时结论可能基于预览）。 */
  degradedCalls: z.number().int().min(0),
});

export const codeRunToolDefinition: ToolDefinition<
  typeof codeRunToolInputSchema,
  typeof codeRunToolOutputSchema
> = {
  name: 'run_code',
  description: [
    '**多步工具协作的首选工具**：当任务需要组合两个或更多工具步骤，且步骤之间有依赖、条件分支、循环、筛选、去重、比较或汇总时，用本工具在代码里编排 —— 而不是逐个调用，也不要用 `batch`（`batch` 的子结果会全部回到你的上下文）。',
    '执行一段 JavaScript 编排脚本，脚本内可以调用其它工具，只把**结论**回传。',
    '',
    '默认优先用于两个或更多工具步骤需要组合的任务：步骤有依赖 / 条件分支 / 循环，或需要对批量结果筛选、去重、比较、统计、校验。无需等到扫描数百个文件才用。',
    '例如先搜索候选，再根据命中结果决定读取哪些文件；脚本可检查完整子调用输出，最终返回命中数、关键字段、少量样本和来源等最小充分证据，不必把全文回传。',
    '单步操作直接调用对应工具；多个调用彼此独立、目标已知、结果有限且需要模型分别查看完整结果时，优先同轮并行或用 `batch`。结果还要筛选或决定后续步骤时，优先用本工具编排。',
    '',
    '写法：',
    '  const paths = (await tools.glob({ pattern: "**/*.ts" })).split("\\n").filter(Boolean);',
    '  const hits = [];',
    '  for (const p of paths) {',
    '    const out = await tools.grep({ pattern: "TODO", path: p });',
    '    if (out.includes("TODO")) hits.push(p);',
    '  }',
    '  return { count: hits.length, sample: hits.slice(0, 5) };',
    '',
    '**返回值契约**：`tools.*` 返回该工具**未经包装的原始 output**，形态因工具而异。',
    '不要假设统一的 `{ files: [] }` / `{ matches: [] }` 结构 —— 字段猜错**不会报错**，',
    '只会静默拿到 `undefined`（`for...of undefined` 才会抛，`x.y?.length ?? 0` 直接变成 0）。常见几个：',
    '  - `tools.glob(...)` → **字符串**，换行分隔的路径列表；**无匹配返回 `No files found`（不是空串）**，撞时间预算时还会追加 `...[truncated: 已达时间预算，结果可能不完整]` —— 先判掉这两种哨兵值再当路径用（`split("\\n")` 会把哨兵当成一个假文件名）',
    '  - `tools.grep(...)` → **字符串**，匹配到的文本（不是数组）；**无匹配同样返回 `No files found`**',
    '  - `tools.read(...)` → **对象**，正文在 `.content`，另有 `truncated` / `lineStart` / `lineEnd` / `totalLines`。**未传 `limit` / `full` 时按 `full: true` 读整篇**（子结果不进上下文，不受模型视图预算约束，单行也不截断）；显式传了 `limit` 且 `truncated === true` 时 content 不是全文 —— 直接 `tools.write` 写回会把文件截短',
    '  - `tools.bash(...)` → **对象**，正文在 `.output`（另有 `exitCode` / `kind`）',
    '拿不准时先 `return { type: typeof x, keys: Object.keys(x ?? {}) }` 自省一次再写正式脚本。',
    '',
    '**副作用调用的参数必须确定**：子调用撞审批后本工具会**重放整段代码**（跳过已完成的',
    '子调用），靠「工具名 + 参数指纹」识别同一次调用。若用 `Date.now()` / `Math.random()` /',
    '上一次 `read` 的结果去构造 `write` / `bash` 的参数，指纹每次不同 —— 重放时会被当成',
    '**新调用**再执行一遍，重复写文件或重复产生副作用。构造副作用参数请用固定字面量，',
    '或在代码开头一次性算好并复用（不要每次调用重算）。',
    '',
    '**读全文再写回**：`tools.read` + `tools.write` 是**覆盖式**写入 —— 只要读的那次 `truncated === true`，写回就会把没读到的部分整段抹掉（实测：3019 行文档只读了前 2000 行，写回后 1019 行消失）。三条规矩：① 未传 `limit` / `full` 的 `read` 会读整篇，写回场景**不要**给它传 `limit`；② 读到 `truncated === true` 时先按 `offset: lineEnd + 1` 续读到 `truncated === false` 再拼接，不要拿单页 `content` 直接覆盖（`byteLimitReached` 为 true 表示文件超过 2 MiB，分页也读不全，得改用 `bash` 分段处理）；③ 能局部改就别整篇重写 —— `tools.edit` / `tools.patch` 只动目标片段，天然免疫这个问题。',
    '',
    `约束：单次最多 ${CODE_RUN_MAX_TOOL_CALLS} 次**有副作用**调用，只读工具（read / glob / grep 等）另有 ${CODE_RUN_MAX_READ_TOOL_CALLS} 次额度 —— 扫几百个文件请用后者；` +
      '子调用输出只有头部预览会回到你这里，完整内容请在代码里自行消费；' +
      '必须用 `return` 交出 JSON 可序列化的结论。',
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
