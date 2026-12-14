/**
 * `run_code` 域 handler（PTC / Programmatic Tool Calling）。
 *
 * 与 `batch` 的关系：两者都是「一次工具调用 → N 个子调用」，但执行模型不同。
 * - `batch`：**并发**跑一组**预先声明**的调用，全部子结果都回到模型上下文。
 * - `run_code`：**顺序**跑一段**模型生成**的代码，代码自己消费子结果，
 *   只把 `return` 的结论回到上下文。省的是往返次数与上下文体积。
 *
 * 因此这里复用 `batch` 已经打磨过的三件套，而不是另起一套：
 *   1. 子调用统一经 `ctx.executeNestedTool`（完整权限阶梯 + 实时输出通道）；
 *   2. 审批挂起用 `pendingPermissionRequestId` 冒泡，不落成 `error`；
 *   3. 续跑用 `buildSubCallIdentity` + `ResumedSubCallPool`，避免副作用做两遍。
 *
 * 关于隔离：代码跑在 `node:vm` 的独立 realm 里，只注入 `tools` / `console` 与宿主
 * 计时器（`setTimeout` 那一族，见 `createCodeRunTimerGlobals`）。
 * **这不是安全边界** —— Bun 不认 `codeGeneration: { strings: false }`，实测
 * `this.constructor.constructor('return process')()` 仍能拿到宿主对象。所以
 * `run_code` 的定位与 `bash` 同级：默认需要用户批准（未注册权限分类 →
 * `resolvePermissionCategory` fail-closed 到 `custom` → 默认 ask）。
 */

import type { ToolCallRequest, ToolCallResult } from '@openAwork/agent-core';
import type { BatchSubToolProgress, FileDiffContent } from '@openAwork/shared';
import { SLIM_DIFF_TEXT_MAX_CHARS, truncateToSlimBudget } from '@openAwork/shared';
import { logGatewayInfo, logGatewayWarn } from '../../../infra/gateway-logger.js';
import { collectFileDiffsFromToolOutput } from '../../modified-files-summary.js';
import {
  CODE_RUN_CALL_PREVIEW_CHARS,
  CODE_RUN_FILE_DIFF_MAX_FILES,
  CODE_RUN_FILE_DIFF_TEXT_BUDGET_CHARS,
  CODE_RUN_LOG_LINE_MAX_CHARS,
  CODE_RUN_LOG_MAX_ENTRIES,
  CODE_RUN_MAX_CALL_RECORDS,
  CODE_RUN_MAX_METADATA_CALLS,
  CODE_RUN_MAX_CODE_CHARS,
  CODE_RUN_QUOTA_TIER_LABEL,
  CODE_RUN_READ_ONLY_TOOLS,
  type CodeRunFailureKind,
  CODE_RUN_RESULT_MAX_CHARS,
  CODE_RUN_TIMEOUT_DEFAULT_MS,
  CODE_RUN_TIMEOUT_MAX_MS,
  isCodeRunDisabled,
  isCodeRunDisallowedTool,
  resolveCodeRunCallQuota,
} from '../../code-tools.js';
import { getCanonicalToolName } from '../../tool-visible-names.js';
import { getCodeRuntimeProvider } from '../code-runtime/index.js';
import type { CodeRuntimeRunResult } from '../code-runtime/index.js';
import {
  isParkedRunEnabled,
  parkCodeRun,
  takeParkedCodeRun,
  type ParkedRunControls,
} from '../code-runtime/parked-run.js';
import { consumePendingCodeRun, recordPendingCodeRun } from '../code-runtime/parked-run-shadow.js';
import { grantCodeRunDelegation } from '../code-runtime/code-run-delegation.js';
import { revokeCodeRunDelegation } from '../code-runtime/code-run-delegation.js';
import { recordCodeRunPreamble } from '../code-runtime/preamble-repeat.js';
import { scanCodeSubCalls } from '../code-runtime/sub-call-scan.js';
import { spillCodeRunResult, spillSubCallOutput } from '../sub-call-output-spill.js';
import type { SandboxHandlerContext } from '../context.js';
import {
  buildReplayDivergenceNotice,
  detectReplayDivergence,
} from '../code-runtime/replay-divergence.js';
import { decideOrdinalReuse } from '../code-runtime/replay-ordinal.js';
import { buildSubCallIdentity, ResumedSubCallPool } from '../sub-call-identity.js';

type CodeRunStatus = 'completed' | 'error' | 'skipped' | 'pending' | 'aborted';

interface CodeRunCallRecord {
  tool: string;
  identity: string;
  status: CodeRunStatus;
  isError: boolean;
  preview: string;
  durationMs?: number;
  resumed?: boolean;
}

/**
 * 把任意值转成可读字符串。
 *
 * 不用 `String(value)` 兜底：对普通对象它会得到 `[object Object]`，把「工具返回了
 * 一个结构化结果」变成一句无信息量的废话（`no-base-to-string` 拦的正是这个）。
 * 按类型分派后，字符串/数字/布尔保持原样，其余一律 JSON 化。
 */
function stringifyUnknown(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  if (value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '[无法序列化的输出]';
  }
}

/**
 * 预览里**不铺内容**的字段：`before` / `after` 是整份文件内容，语义上只给 diff 用。
 *
 * 不处理它们时，`JSON.stringify` 的键顺序里 `before` 往往排第一，把 300 字符预算
 * 整个吃光 —— `path`（改了哪个文件）、`oldString` / `newString`（改了什么）全被
 * 挤出片段。于是界面展开子调用看到的是一屏「改动前那段文件的开头」，两条不同位置的
 * 编辑长得一模一样；模型读到的同样是这份没有信息的片段。
 *
 * **只摘要超长值**：短内容（`before: "on"` 这种）本身就是有效信息，替换掉反而丢线索。
 */
const PREVIEW_OPAQUE_KEYS = ['before', 'after'] as const;

/** 超过这个长度才摘要化。取值低于预览预算的一半，保证摘要后仍留得下其它字段。 */
const PREVIEW_OPAQUE_MIN_CHARS = 120;

/**
 * 把超长的 `before` / `after` 换成「多少字符」的说明，保留键顺序。
 *
 * 保留「这个字段有值」这个事实（换成说明而不是删除），否则模型会以为工具没返回它。
 * 重建对象而不是就地改：`output` 可能与其它路径共享（`turnFileDiffs` 之类），
 * 就地改会把别处的数据一起改掉。
 */
function shrinkOpaquePreviewFields(output: unknown): unknown {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return output;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(output as Record<string, unknown>)) {
    if (
      (PREVIEW_OPAQUE_KEYS as readonly string[]).includes(key) &&
      typeof value === 'string' &&
      value.length > PREVIEW_OPAQUE_MIN_CHARS
    ) {
      next[key] = `[${value.length} 字符，预览已略]`;
      changed = true;
      continue;
    }
    next[key] = value;
  }
  return changed ? next : output;
}

/**
 * bash 结果的预览重排：把 `command` / `description` / `cwd` 挡在预算之外。
 *
 * `BashExecutionResult` 的 JSON 键顺序是 `command` → `description` → `cwd` →
 * `exitCode` → `kind` → `output`，而 `buildPreview` 只取前
 * `CODE_RUN_CALL_PREVIEW_CHARS`（300）字符。一条带 4 个长路径的 `grep` 命令，光
 * `command` 字段就能把预算吃光——模型读到的是「命令回显 + 预览已截断」，
 * `exitCode` 与真正有用的 stdout 一个字节都进不去。现场（2026-12-02 排障）：
 * run_code 子调用失败，错误消息里只有命令本身，模型无从判断是「路径写错」还是
 * 「没匹配」，只能原样重试。
 *
 * 与 `describeTruncatedRead` 同一类问题的同一类解法：把决定性字段前置。
 * **`command` 直接丢弃**：模型自己知道它传了什么命令，回显没有信息量；
 * `description` / `cwd` 同理（cwd 在同一次 run_code 里通常是常量）。
 *
 * 只识别 bash 形态（`command` + `exitCode` 同时存在），其余值原样返回——这个函数
 * 在 `buildPreview` 内部调用，必须对任意工具输出保持无副作用。
 */
function reorderBashResultForPreview(output: unknown): unknown {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return output;
  const shaped = output as {
    command?: unknown;
    exitCode?: unknown;
    kind?: unknown;
    output?: unknown;
    benignExit?: unknown;
  };
  if (typeof shaped.command !== 'string' || typeof shaped.exitCode !== 'number') return output;
  return {
    exitCode: shaped.exitCode,
    kind: typeof shaped.kind === 'string' ? shaped.kind : 'exit',
    ...(shaped.benignExit === true ? { benignExit: true } : {}),
    output: typeof shaped.output === 'string' ? shaped.output : '',
  };
}

/** 元数据保底记录的 preview 占位。
 *
 * 不用空串：空串与「这条调用真的没有输出」不可区分，用户会以为工具跑出了空结果。
 * 也不报错——它是正常的封顶降级，不是异常。
 */
const OMITTED_CALL_PREVIEW = '（明细超出上限，仅保留工具名、状态与耗时）';

/**
 * 把一条子调用记录收进 `calls[]`，超出明细上限时降级成「仅元数据」。
 *
 * 返回 false 表示连元数据档都满了，调用方负责累加 `callsTruncated`。
 *
 * 两档上限而不是一档：完整记录带 300 字符 preview（模型可见，200 条 ≈ 70KB），
 * 元数据记录只留 tool / status / 耗时（200 条 ≈ 24KB）。只做第一档时，第 201 次
 * 调用在界面上就只剩一个数字 —— 而「跑了几百次 read」恰恰是 PTC 的主力场景，
 * 那几百次读至少要能在明细里被数出来。
 */
function pushCallRecord(calls: CodeRunCallRecord[], record: CodeRunCallRecord): boolean {
  if (calls.length < CODE_RUN_MAX_CALL_RECORDS) {
    calls.push(record);
    return true;
  }
  if (calls.length < CODE_RUN_MAX_CALL_RECORDS + CODE_RUN_MAX_METADATA_CALLS) {
    calls.push({ ...record, preview: OMITTED_CALL_PREVIEW });
    return true;
  }
  return false;
}

/** 把任意值压成一行预览；超过 `CODE_RUN_CALL_PREVIEW_CHARS` 截断并标注。 */
function buildPreview(output: unknown): string {
  const text = stringifyUnknown(shrinkOpaquePreviewFields(reorderBashResultForPreview(output)));
  if (text.length <= CODE_RUN_CALL_PREVIEW_CHARS) return text;
  return `${text.slice(0, CODE_RUN_CALL_PREVIEW_CHARS)}…（预览已截断，共 ${text.length} 字符）`;
}

/**
 * `read` 在 run_code 里的默认窗口：**整篇读回**。
 *
 * run_code 的子结果不进上下文（只有 `CODE_RUN_CALL_PREVIEW_CHARS` 字符的 preview
 * 回传），所以「模型视图预算」在这里是纯误伤。现场：模型读 3019 行的文档只拿到
 * 前 2000 行，`tools.write` 写回时后 1019 行整段消失。
 *
 * 用 `full: true` 而不是「加大 limit」：`limit` 只是分页参数，加大它只把截断点
 * 往后挪，而且**管不到单行截断**（`MAX_READ_LINE_CHARS`）——「行数全了、某一行被
 * 切成两半」写回去同样是静默损坏，比整段缺失更难发现。
 *
 * 显式传 `limit` / `full` 时一律尊重调用方（它可能有意只读一段）。注入后的参数
 * 参与 `buildSubCallIdentity` 指纹，所以续跑/重放的识别口径一致。
 */
function withRunCodeReadDefaults(
  tool: string,
  parameters: Record<string, unknown>,
): Record<string, unknown> {
  if (tool !== 'read') return parameters;
  if (parameters['limit'] !== undefined || parameters['full'] !== undefined) return parameters;
  return { ...parameters, full: true };
}

/**
 * 子调用预览的截断告警。
 *
 * `read` 的输出是 `{ path, content, truncated, lineStart, lineEnd, totalLines }`，
 * 而 `buildPreview` 只取 `JSON.stringify` 的**前 300 字符** —— `content` 在第二位，
 * 会把 `truncated` / `totalLines` 整个挤出预览。于是模型看到的 preview 是
 * `{"path":"…","content":"# 标题…"}`，完全不知道后面还有内容。
 * 截断事实必须前置到预览里，否则「读不全」在模型侧完全不可见。
 */
function describeTruncatedRead(tool: string, output: unknown): string | undefined {
  if (tool !== 'read' || !output || typeof output !== 'object') return undefined;
  const shaped = output as {
    truncated?: unknown;
    lineStart?: unknown;
    lineEnd?: unknown;
    totalLines?: unknown;
    byteLimitReached?: unknown;
  };
  if (shaped.truncated !== true) return undefined;
  const window =
    typeof shaped.lineStart === 'number' && typeof shaped.lineEnd === 'number'
      ? `第 ${shaped.lineStart}–${shaped.lineEnd} 行`
      : '部分内容';
  const total = typeof shaped.totalLines === 'number' ? `（共 ${shaped.totalLines} 行）` : '';
  const byteHint = shaped.byteLimitReached === true ? '，文件超过 2 MiB 上限' : '';
  return `⚠ read 只返回了${window}${total}${byteHint}，truncated=true：直接把这个 content 写回会丢掉其余内容，请分页读全或改用 edit/patch。`;
}

/** 子调用预览：截断事实必须排在 content 头部之前（见 `describeTruncatedRead`）。 */
function buildSubCallPreview(tool: string, output: unknown): string {
  const warning = describeTruncatedRead(tool, output);
  const preview = buildPreview(output);
  return warning === undefined ? preview : `${warning} ${preview}`;
}

/**
 * 结论裁剪。
 *
 * 只对**序列化后**超长的值降级成「头部字符串 + 标记」，不改变短值的原始类型 ——
 * 前端与模型都依赖 `result` 的实际类型（对象/数组/数字），统一转成字符串会
 * 让「返回了 3 条」变成「返回了 "3"」。
 */
interface ClippedResult {
  value: unknown;
  invalid: boolean;
  /**
   * 被截断时的**完整**序列化串（供落盘）。
   *
   * 只有超限才出现：未截断时不需要落盘（结论已经原样在 output 里），
   * 无法序列化时也没有可落盘的东西。
   */
  truncatedSerialized?: string;
  /** 被截断时的原始字符数（前端据此决定要不要给「完整结论」入口）。 */
  truncatedChars?: number;
}

function clipResult(value: unknown): ClippedResult {
  if (value === undefined) return { value: null, invalid: false };
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? 'null';
  } catch {
    // 循环引用 / BigInt 之类：程序跑完了，但结论读不出来。交给调用方落成
    // `invalid-output`，而不是静默返回一句提示字符串装作成功。
    return { value: null, invalid: true };
  }
  if (serialized.length <= CODE_RUN_RESULT_MAX_CHARS) return { value, invalid: false };
  return {
    value: `${serialized.slice(0, CODE_RUN_RESULT_MAX_CHARS)}…（结论已截断，共 ${serialized.length} 字符）`,
    invalid: false,
    truncatedSerialized: serialized,
    truncatedChars: serialized.length,
  };
}

/** 日志参数格式化：`Error` 取名称+消息，其余走统一序列化。 */
function formatLogArg(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  return stringifyUnknown(value);
}

/**
 * 单主参数工具：字符串入参映射到哪个字段。
 *
 * 只收「第一个参数就是全部语义」的工具。`write` / `edit` 需要多个字段，把字符串
 * 塞进 `path` 只会掩盖真正的缺参错误 —— 那类工具保持「非对象即空参数」。
 */
const PRIMARY_ARGUMENT_KEY: Readonly<Record<string, string>> = {
  read: 'path',
  list: 'path',
  glob: 'pattern',
  grep: 'pattern',
  bash: 'command',
  interactive_bash: 'tmux_command',
  webfetch: 'url',
  websearch: 'query',
  codesearch: 'query',
  ast_grep_search: 'pattern',
  look_at: 'file_path',
};

/**
 * `tools.call(name, params)` 的入参归一。
 *
 * 三种形态：
 * - **对象** → 原样使用。
 * - **字符串** → 映射到该工具的主参数（`tools.read('a.ts')` → `{ path: 'a.ts' }`）。
 *   模型很自然会这么写，而旧实现把非对象一律当空参数，于是 `tools.read('a.ts')`
 *   变成 `read({})` 并报「path: Required」—— 错误信息指向「你忘了传 path」，
 *   真实原因是「你把参数直接传了」，模型通常要试错一两轮才学会。
 * - 其它（null / undefined / 数组 / 数字）→ 空对象，保持旧的保守行为。
 */
function toParameters(tool: string, value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    const key = PRIMARY_ARGUMENT_KEY[tool];
    if (key !== undefined) return { [key]: value };
  }
  return {};
}

/**
 * 禁止子工具的拒绝理由。
 *
 * 五种原因不可混用 —— 说错原因会让模型照着错误的指引重试，白丢一整轮：
 * - 嵌套编排（`batch` / `run_code`）：审批上下文无法追踪
 * - 续跑机制不兼容（`question`）：回答由 `/questions/reply` 续跑，回填不到代码里
 * - 必然超时（`subagent` / `task`）：子代理几分钟 vs `run_code` 的 120s 预算
 * - 会话级副作用（`EnterPlanMode` / `ExitPlanMode`）：UI 上没有可追溯的工具卡
 * - 其余（`mcp_*`）：需要独立的权限审计与审批流
 */
function describeDisallowedSubTool(tool: string, canonical: string): string {
  if (canonical === 'run_code' || canonical === 'batch') {
    return `${tool} 不能作为 run_code 的子调用：嵌套编排会让审批上下文无法追踪。请把它拆到顶层单独发起。`;
  }
  if (canonical === 'question') {
    return (
      `${tool} 不能在 run_code 内提问：它的回答由网关侧独立续跑（/questions/reply），` +
      '而 run_code 的子调用 id 在历史里没有对应的 tool_use，回答无法回填到代码里，' +
      '这次执行也不会继续。请把提问拆到顶层单独发起，拿到答案后再决定是否用 run_code 编排后续步骤。'
    );
  }
  if (canonical === 'subagent' || canonical === 'task') {
    return (
      `${tool} 不能在 run_code 内委派：子代理通常要跑几分钟，而 run_code 的默认预算是 120s —— ` +
      '在这里等待必然超时中止，子代理却仍在后台继续，结束后以通知形式回到会话。' +
      '请把委派拆到顶层单独发起，用 run_in_background: true 启动后靠 background_output 轮询。'
    );
  }
  if (canonical === 'EnterPlanMode' || canonical === 'ExitPlanMode') {
    return (
      `${tool} 不能在 run_code 内切换计划模式：它会修改会话级设置（metadata），` +
      '而 run_code 的子调用只留一行摘要，用户无法在界面上判断模式为什么变了。' +
      '请把它拆到顶层单独发起。'
    );
  }
  return `${tool} 需要独立的权限审计与审批流，不能在 run_code 内执行。请把它拆到顶层单独发起。`;
}

/**
 * 续跑条目的输出归一。
 *
 * 两种来源：`batch` 留的是**完整 output**（任意值）；`run_code` 自己在
 * `calls[].preview` 里只留了头部，`readResumeCompletedSubCalls` 会把它包成
 * `{ preview, isError }`。直接对后者再 `buildPreview` 会得到
 * `{"preview":"..."}` 这种二次包装的字符串，所以先识别并拆包。
 */
function toResumedPreview(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const shaped = value as { preview?: unknown };
    if (typeof shaped.preview === 'string') return shaped.preview;
  }
  return buildPreview(value);
}

/**
 * 从续跑条目里取出「已还原的真值」。
 *
 * 形状由 `sub-call-output-spill` 定义：`{ kind, value }`。没有全文落盘时返回
 * `undefined`，调用方回退到 preview 并计一次降级。
 */
function readRestoredFullValue(value: unknown): unknown {
  if (!value || typeof value !== 'object') return undefined;
  const shaped = value as { kind?: unknown; value?: unknown };
  if (shaped.kind !== 'string' && shaped.kind !== 'json') return undefined;
  return shaped.value;
}

/**
 * 子调用返回值统一成「纯 JSON 值」再交给脚本。
 *
 * 脚本侧与 `calls[].preview` 必须看到**同一份数据**：preview 是 `JSON.stringify`
 * 的头部，而脚本拿到的是 output 的原始对象。类实例、跨 realm 包装对象、带
 * `toJSON` / getter 的结构在 stringify 时正常，按字段访问却可能取不到值 ——
 * 归一化把两边拉到同一表示上；不可序列化（循环引用 / BigInt）时抛明确错误。
 * `undefined` 原样保留（工具可以合法地不返回内容）。
 *
 * **它挡不住「字段值本身被污染」**：2026-12 那次 `JSON.parse(res.content)` 抛
 * `Unable to parse JSON string`，根因是 `read` 的 `content` 被追加了目录级
 * AGENTS.md（见 `tool-sandbox.ts` 注入点的 `scriptConsumedOutput` 判据），而 JSON 往返
 * 会**原样保留**那段尾巴。排查同类症状时看 `calls[].preview` 的**尾部**，不要
 * 只看头部 —— 追加内容总是落在末尾，300 字符的头部与真实文件开头逐字相同。
 */
function normalizeSubCallOutput(tool: string, output: unknown): unknown {
  if (output === undefined) return undefined;
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(output);
  } catch (error) {
    throw new Error(
      `子工具 ${tool} 的返回值无法序列化为 JSON（脚本只能消费 JSON 值）：` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (serialized === undefined) return undefined;
  return JSON.parse(serialized);
}

/** 宿主计时器句柄。按 `clear*` 的入参类型取，DOM / Node 两种 lib 下都对得上。 */
type TimeoutHandle = Parameters<typeof clearTimeout>[0];
type IntervalHandle = Parameters<typeof clearInterval>[0];
type ImmediateHandle = Parameters<typeof clearImmediate>[0];

interface CodeRunTimerGlobals {
  /** 待并入 `globals` 的计时器条目。 */
  readonly globals: Record<string, unknown>;
  /** 清掉本次执行创建的全部计时器。幂等，可重复调用。 */
  clearAll: () => void;
}

/**
 * 注入给用户代码的宿主计时器。
 *
 * **为什么必须有**：`node:vm` 的 context 是独立 realm，里面只有调用方显式放进去的
 * 对象，宿主全局一个都不在。而「等一会儿再看」是正当且常见的用法——等后台 bash
 * 任务出结果、轮询一个异步副作用。没有这一层，
 * `await new Promise((r) => setTimeout(r, 1000))` 会直接
 * `ReferenceError: setTimeout is not defined`，模型只能改成忙等（烧 CPU、还会撞预算）
 * 或者干脆放弃等待。
 *
 * **为什么必须自己记账**：这些是**宿主的**计时器，`run_code` 结束不会连带回收。
 * 一个 `setInterval` 就能把网关的事件循环永久钉住（进程不退出、每跑一次泄漏一个），
 * 而调用方完全看不出来——`run_code` 已经返回了。所以每个 id 都进集合，
 * `clearAll()` 由调用方在 `finally` 里无条件执行。
 *
 * **回调异常必须就地吞掉**：回调是 vm 里的函数，但调用者是宿主计时器，异常抛出去
 * 就是宿主的 `uncaughtException`（足以带走整个网关进程）；而模型看不到它，只会
 * 觉得「定时器没生效」。因此转成一条 `[error]` 日志随 `logs` 回传——那是模型唯一
 * 能看到这条信息的地方。
 *
 * @param onTimerError 计时器回调抛错时的上报口（调用方接到日志 shim 上）。
 */
function createCodeRunTimerGlobals(onTimerError: (error: unknown) => void): CodeRunTimerGlobals {
  const timeouts = new Set<TimeoutHandle>();
  const intervals = new Set<IntervalHandle>();
  const immediates = new Set<ImmediateHandle>();

  /** 把用户回调包成「异常不外泄」的形态；非函数按宿主口径抛 TypeError。 */
  const guard = (callback: unknown): ((...args: unknown[]) => void) => {
    if (typeof callback !== 'function') {
      throw new TypeError('setTimeout / setInterval / queueMicrotask 的第一个参数必须是函数。');
    }
    const fn = callback as (...args: unknown[]) => unknown;
    return (...args: unknown[]): void => {
      try {
        fn(...args);
      } catch (error) {
        onTimerError(error);
      }
    };
  };

  const globals: Record<string, unknown> = {
    setTimeout: (callback: unknown, delay?: number, ...args: unknown[]): TimeoutHandle => {
      const wrapped = guard(callback);
      // 一次性计时器触发后立即出账：长脚本里成百上千个 `setTimeout` 不该在集合里
      // 一直堆着（真正要清的只有「还没触发」的那些）。
      let handle: TimeoutHandle;
      handle = setTimeout(
        (...callbackArgs: unknown[]) => {
          timeouts.delete(handle);
          wrapped(...callbackArgs);
        },
        delay,
        ...args,
      );
      timeouts.add(handle);
      return handle;
    },
    clearTimeout: (handle?: TimeoutHandle): void => {
      timeouts.delete(handle);
      clearTimeout(handle);
    },
    setInterval: (callback: unknown, delay?: number, ...args: unknown[]): IntervalHandle => {
      // 周期计时器**不**在触发时出账：它要靠 `clearAll()` 或代码自己 `clearInterval` 收。
      const handle = setInterval(guard(callback), delay, ...args);
      intervals.add(handle);
      return handle;
    },
    clearInterval: (handle?: IntervalHandle): void => {
      intervals.delete(handle);
      clearInterval(handle);
    },
    queueMicrotask: (callback: unknown): void => {
      queueMicrotask(guard(callback));
    },
  };

  // `setImmediate` 不是所有运行时都有（浏览器就没有）：缺了就不注入，
  // 让 `typeof setImmediate` 在 vm 里如实反映「没有」，而不是给一个必然报错的空壳。
  if (typeof setImmediate === 'function' && typeof clearImmediate === 'function') {
    globals['setImmediate'] = (callback: unknown, ...args: unknown[]): ImmediateHandle => {
      const wrapped = guard(callback);
      let handle: ImmediateHandle;
      handle = setImmediate(
        (...callbackArgs: unknown[]) => {
          immediates.delete(handle);
          wrapped(...callbackArgs);
        },
        ...args,
      );
      immediates.add(handle);
      return handle;
    };
    globals['clearImmediate'] = (handle?: ImmediateHandle): void => {
      immediates.delete(handle);
      clearImmediate(handle);
    };
  }

  const clearAll = (): void => {
    for (const handle of timeouts) clearTimeout(handle);
    timeouts.clear();
    for (const handle of intervals) clearInterval(handle);
    intervals.clear();
    for (const handle of immediates) clearImmediate(handle);
    immediates.clear();
  };

  return { globals, clearAll };
}

function errorResult(request: ToolCallRequest, message: string): ToolCallResult {
  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: message,
    isError: true,
    durationMs: 0,
  };
}

/**
 * `run_code` 的编排层：决定「恢复已有执行 / 新建停放 / 走旧路径」。
 *
 * 三种形态的分工：
 * - **恢复**（`takeParkedCodeRun` 命中）：投递批准结果，`await` 执行体拿最终结论。
 * - **停放**（开关开 + `node-vm` 基底）：把执行体交给注册表，收到首个信号就返回。
 *   撞审批时信号是 `pending`，用户看到的与旧路径没有差别；批准后执行体自己继续。
 * - **旧路径**（其余情况）：与引入 parked-run 之前**完全一致**（重放 + 指纹去重）。
 *
 * 恢复必须排在最前，且**不受禁用开关影响**：已经开始的执行如果因为开关被关掉而
 * 无法收尾，用户批准后就什么都拿不到 —— 而那次执行可能已经产生了副作用。
 */
export async function handleCodeRunTool(
  ctx: SandboxHandlerContext,
): Promise<ToolCallResult | null> {
  const { request } = ctx;

  const parkedResume = takeParkedCodeRun(request.toolCallId);
  if (parkedResume !== undefined) {
    // INV-1：`awaitApproval` 的 `finally` 会清空 gate，所以这次投递是唯一生效的一次。
    parkedResume.deliver('approved');
    // **不能直接 `await body`**：执行体可能又撞下一个审批点（脚本里两个 `write`
    // 各撞一次）。那时它需要再次交出一个 pending 结果，而这个 HTTP 请求必须能返回
    // —— 否则请求挂到超时，同时另一条恢复请求会走重放路径，两个执行体并存。
    const resumeSignal = await parkedResume.nextSignal();
    if (resumeSignal.kind === 'pending') return resumeSignal.result;
    return parkedResume.body;
  }

  // 只在 `node-vm` 基底下停放：`bwrap` 是「spawn 一次跑完即 kill」，
  // 保活要改成常驻进程 + 帧协议，是独立量级的工作（方案 §3.2.1 修正 2）。
  if (isParkedRunEnabled() && getCodeRuntimeProvider().id === 'node-vm') {
    const parked = parkCodeRun({
      toolCallId: request.toolCallId,
      sessionId: ctx.sessionId,
      start: (controls) => executeCodeRun(ctx, controls),
    });
    if (parked !== undefined) {
      const signal = await parked.nextSignal();
      if (signal.kind === 'pending') return signal.result;
      return parked.body;
    }
    // 并发已达上限：`parkCodeRun` 已打日志，这里降级到旧路径。
  }

  return executeCodeRun(ctx, undefined);
}

/**
 * 执行层：`run_code` 的全部实际工作（校验 → 跑代码 → 组装结论）。
 *
 * `controls` 为 `undefined` 时是**旧路径**：撞审批一律抛错，等批准后重放整段代码。
 * 非 `undefined` 时是**parked 路径**：撞审批挂起、批准后重试那一个子调用，
 * 代码不会被重跑 —— 这正是 D1（重复副作用）从源头消失的原因。
 */
async function executeCodeRun(
  ctx: SandboxHandlerContext,
  controls: ParkedRunControls | undefined,
): Promise<ToolCallResult> {
  const { request, rawInput, executionContext } = ctx;
  /** 请求到达时刻。parked 快照用它算「已经等了多久」，与执行体开始时刻无关。 */
  const requestReceivedAt = Date.now();
  /**
   * 这次是不是「批准后重放整段代码」。
   *
   * 判据只有一条：`executionContext` 带没带上一轮已完成的子调用 —— 那只会发生在
   * `blocked-tool-call-resume` 重新派发时。与 `parked` 天然互斥：parked 的恢复走
   * `handleCodeRunTool` 的 `takeParkedCodeRun` 分支，根本进不到这个函数。
   */
  const replayed = (executionContext?.resumeCompletedSubCalls?.length ?? 0) > 0;

  // 整体停用开关。必须与 `tool-definitions` 的工具面过滤同时存在：只隐藏定义
  // 挡不住手工构造的请求（历史会话重放、第三方客户端），只拦执行又会让模型
  // 看到一个必然失败的工具。
  if (isCodeRunDisabled()) {
    return errorResult(
      request,
      'run_code 已被当前部署禁用（OPENAWORK_DISABLE_RUN_CODE=1）。请改用 batch 或单条工具调用。',
    );
  }

  const codeValue = rawInput.code;
  if (typeof codeValue !== 'string' || codeValue.trim().length === 0) {
    return errorResult(request, 'run_code 需要一个非空的 code（JavaScript 函数体）。');
  }
  if (codeValue.length > CODE_RUN_MAX_CODE_CHARS) {
    return errorResult(
      request,
      `run_code 的 code 有 ${codeValue.length} 字符，超过 ${CODE_RUN_MAX_CODE_CHARS} 上限。` +
        '请拆成多次调用，或把大段文本用 write 落盘再由代码读取。',
    );
  }

  // 走到 handler 说明外层 `run_code` 的审批已通过：把「本次执行覆盖哪些子工具」
  // 登记下来。只登记静态可见的名字 —— 动态拼出来的名字不在清单里，子调用仍会
  // 逐次请求批准（fail-closed）。
  grantCodeRunDelegation({
    toolCallId: request.toolCallId,
    tools: scanCodeSubCalls(codeValue).names,
  });

  // 埋点（T-08，零行为改动）：只统计「跨轮 preamble 重复率」，为「要不要做 REPL」
  // 提供数据（方案 D-01 的 R-01）。不落库、不改输出、失败也不影响执行。
  recordCodeRunPreamble({
    sessionId: ctx.sessionId,
    toolCallId: request.toolCallId,
    code: codeValue,
  });

  const requestedTimeout =
    typeof rawInput.timeoutMs === 'number' ? rawInput.timeoutMs : CODE_RUN_TIMEOUT_DEFAULT_MS;
  const timeoutMs = Math.min(Math.max(Math.trunc(requestedTimeout), 1), CODE_RUN_TIMEOUT_MAX_MS);

  const calls: CodeRunCallRecord[] = [];
  /**
   * 已发出但尚未结算的子调用（index → 元信息）。
   *
   * `settle` 只在调用**返回后**才 push 记录，而预算到点时 `callCount` 已经 +1、
   * 宿主侧的调用也真的发出去了。收尾时靠这张表把「可能已经产生副作用却没被记录」
   * 的调用补进 `calls`，否则 `totalCalls` 与 `calls` 会对不上，模型会以为什么都没发生。
   */
  const inFlightCalls = new Map<number, { tool: string; identity: string; startedAt: number }>();
  const progressStates: BatchSubToolProgress[] = [];
  const logs: string[] = [];
  /** 因超限被省略的日志条数；>0 时以 `logsTruncated` 显式回报。 */
  let droppedLogs = 0;
  let pendingRequestId: string | undefined;
  /** 首个失败/中止原因。脚本在第一次失败处就中止，因此「首个」即唯一有效的那个。 */
  let failureKind: CodeRunFailureKind | undefined;
  let callCount = 0;
  /** 只读 / 有副作用分开计数：两者额度不同，混在一起就退化成统一上限。 */
  let readOnlyCallCount = 0;
  let sideEffectCallCount = 0;
  /**
   * 管理类 / 重索引的**专项**计数。
   *
   * 它们同时占副作用总账（`sideEffectCallCount`）**且**另受更紧的专项上限约束：
   * 只算专项会让「5 个管理 + 50 个 bash」变成 55 次副作用，超出原设计。
   */
  let adminCallCount = 0;
  let reindexCallCount = 0;
  /** 因明细封顶而未落 `calls[]` 的条数。 */
  let droppedCallRecords = 0;
  let degradedCalls = 0;

  /**
   * 本次执行里子调用产生的文件改动，按文件去重（后写覆盖）。
   *
   * ## 为什么必须在这里收集
   *
   * diff 的持久化只发生在路由层：`routes/stream.ts` 在**顶层**工具结果收尾时用
   * `collectFileDiffsFromToolOutput(result.output)` 取 `filediff` / `diffs` / `files`，
   * 再 `traceFileDiffs` → `persistSessionFileDiffs` 落进 `session_file_diffs`。
   * 而 `run_code` 的顶层 output 原本只有 `ok` / `result` / `logs` / `calls` ——
   * 子调用（`tools.write` 等）的 `filediff` 留在代码内存里，**永远冒不上去**。
   * 结果是 PTC 改的文件在会话里没有任何 diff 记录：「本轮修改了 N 个文件」不计数、
   * 工具卡没有 diff、单文件撤回没有基线，而 `before_write` 备份已经白建了一份
   * （`backupBeforeRef` 挂在没人读得到的 `filediff` 上）。
   *
   * 采集口径**复用同一个函数**，不要另写一套字段识别：唯一的判据来源是
   * `collectFileDiffsFromToolOutput`，两处各写一份必然漂移（工具换了输出形态后，
   * 顶层认得、这里认不出）。
   */
  const fileDiffs = new Map<string, FileDiffContent>();
  /** 已挂 diff 的 `before` + `after` 字符总量（`CODE_RUN_FILE_DIFF_TEXT_BUDGET_CHARS` 的账）。 */
  let fileDiffTextChars = 0;
  /** 因封顶 / 预算未挂上 diff 的文件数；>0 时以 `fileDiffsTruncated` 显式回报。 */
  let droppedFileDiffs = 0;

  /**
   * 收一条子调用产出的文件改动。
   *
   * 三条判据缺一不可：
   * - `before === after`：没有真实改动（`bash` 的前后快照对同一文件可能给出这种空
   *   diff），记下来只会在变更清单里多一条 `+0 / -0`。
   * - **只在真正执行完的分支调用**：重放命中的子调用（序号复用 / 指纹复用）上一次
   *   已经采集并落过库，再收一次会让 `additions / deletions` 重复累加。
   * - **单侧按出口预算先裁**：`traceFileDiffs` 之后还会裁到 `SLIM_DIFF_TEXT_MAX_CHARS`，
   *   这里先裁是为了让「output 体积」与「最终落库体积」同一口径 —— 否则 output 只是
   *   白背一份传不出去的全量文本，还会把 output 顶过 200k 持久化上限。
   */
  const recordSubCallFileDiffs = (output: unknown): void => {
    for (const diff of collectFileDiffsFromToolOutput(output)) {
      if (diff.before === diff.after) continue;
      const before = truncateToSlimBudget(diff.before, SLIM_DIFF_TEXT_MAX_CHARS);
      const after = truncateToSlimBudget(diff.after, SLIM_DIFF_TEXT_MAX_CHARS);
      const cost = before.length + after.length;
      const existing = fileDiffs.get(diff.file);
      const previousCost =
        existing === undefined ? 0 : existing.before.length + existing.after.length;
      if (existing === undefined && fileDiffs.size >= CODE_RUN_FILE_DIFF_MAX_FILES) {
        droppedFileDiffs += 1;
        continue;
      }
      // 覆盖同名文件时用新成本替换旧成本：`after` 是最终内容，虚报体积会让后面的
      // 文件被无谓地挤掉。
      if (fileDiffTextChars - previousCost + cost > CODE_RUN_FILE_DIFF_TEXT_BUDGET_CHARS) {
        droppedFileDiffs += 1;
        continue;
      }
      // 显式挑字段，不用 `{ ...diff }`：`output` 端由 `fileDiffSchema`（.strict()）描述，
      // 采集器补上的 `clientRequestId` / `toolName` 之类一旦被序列化进 output，就会让
      // 任何按 schema 校验这个 output 的调用方直接失败。
      fileDiffs.set(diff.file, {
        file: diff.file,
        before,
        after,
        additions: diff.additions,
        deletions: diff.deletions,
        ...(diff.status === undefined ? {} : { status: diff.status }),
        ...(diff.backupBeforeRef === undefined ? {} : { backupBeforeRef: diff.backupBeforeRef }),
        ...(diff.backupAfterRef === undefined ? {} : { backupAfterRef: diff.backupAfterRef }),
      });
      fileDiffTextChars += cost - previousCost;
    }
  };
  /** 本次**真正执行过**（非续跑）的副作用工具名：重放不一致判定的第二个条件。 */
  const executedSideEffectTools = new Set<string>();
  /**
   * 本次执行到第几个副作用子调用（只读不占号）。
   *
   * 与重建侧（`readResumeSideEffectCalls`）必须同口径计数，否则序号对不上：
   * 那边统计「全部副作用调用（含 error / skipped）」，这边也是在执行前就 +1。
   */
  let sideEffectOrdinal = -1;
  const resumeSideEffectCalls = executionContext?.resumeSideEffectCalls;
  let abortedReason: string | undefined;

  const onProgress = executionContext?.onBatchProgress;
  const emitProgress = () => {
    if (!onProgress) return;
    // `pending`（撞审批挂起）不算终结：算进来会让进度条直接跳到 100%、
    // 文案变成「N/N 完成」，而用户眼前其实还挂着一个待批准的请求。
    const completedCount = progressStates.filter(
      (state) => state.status !== 'running' && state.status !== 'pending',
    ).length;
    onProgress([...progressStates], completedCount, progressStates.length);
  };

  const resumedPool = new ResumedSubCallPool(
    (executionContext?.resumeCompletedSubCalls ?? []).map((entry) => ({
      identity: entry.identity,
      output: {
        preview: toResumedPreview(entry.output),
        isError: entry.isError,
        durationMs: entry.durationMs,
        // 必须把落盘真值一起搬进来：消费方靠它把「预览」还原成原对象
        // （「read」 拿到的是对象、「grep」 拿到的是结构化结果）。漏搬这一项，
        // 全文落盘就只写不读 —— 重放拿到的永远是截断预览。
        full: (entry.output as { full?: unknown } | null | undefined)?.full,
      },
    })),
  );

  // 委派上下文必须随每次嵌套调用透传：权限阶梯靠它判断「外层已批准覆盖该子工具」。
  const nestedExecutionContext =
    executionContext === undefined
      ? undefined
      : { ...executionContext, codeRunDelegation: { toolCallId: request.toolCallId } };

  const pushLog = (level: string, args: unknown[]): void => {
    // 超限**不得静默丢弃**：模型会以为自己看全了日志，进而基于残缺信息下结论。
    // 只计数，最后以 `logsTruncated` 显式回报（与 DSH 的 `outputTruncated` 同口径：
    // 截断是展示层限制，既不取消执行，也不得伪装成完整输出）。
    if (logs.length >= CODE_RUN_LOG_MAX_ENTRIES) {
      droppedLogs += 1;
      return;
    }
    const line = `[${level}] ${args.map((arg) => formatLogArg(arg)).join(' ')}`;
    logs.push(
      line.length <= CODE_RUN_LOG_LINE_MAX_CHARS
        ? line
        : `${line.slice(0, CODE_RUN_LOG_LINE_MAX_CHARS)}…`,
    );
  };

  /**
   * 构造「请求 1 立即返回」的 pending 结果。
   *
   * 与正常收尾的三处差异，都是有意的：
   * - **不 revoke 委派**：批准后还要继续跑，撤了会让整段代码被逐条重新询问。
   * - **不落盘结论**：还没有结论。
   * - **不判重放不一致**：执行还没结束，残留是正常的。
   *
   * `calls` 里**包含**当前挂起的那条（`status: 'pending'`），所以
   * `totalCalls === calls.length + callsTruncated` 仍然成立；恢复路径会在重试前
   * 把它摘掉（`dropLastPendingCallRecord`），因此不会出现同一次调用两条记录。
   */
  const buildPendingSnapshot = (pending: { tool: string; identity: string }): ToolCallResult => ({
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: {
      ok: false,
      result: { error: `子调用 ${pending.tool} 正在等待用户批准` },
      logs,
      logsTruncated: droppedLogs,
      calls: [...calls],
      callsTruncated: droppedCallRecords,
      totalCalls: callCount,
      degradedCalls,
      ...(fileDiffs.size === 0 ? {} : { diffs: [...fileDiffs.values()] }),
      ...(droppedFileDiffs === 0 ? {} : { fileDiffsTruncated: droppedFileDiffs }),
      // 与 `replayed` 互斥：`parked` = 执行体还在，批准后自动继续；
      // `replayed` = 执行体已丢弃，批准后重跑整段代码。
      parked: true,
      failure: {
        kind: 'pending-approval',
        message:
          `子调用 ${pending.tool} 需要用户批准，run_code 已挂起等待。` +
          '批准后会自动从挂起点继续，已完成的子调用不会重跑。',
      },
    },
    isError: true,
    durationMs: Date.now() - requestReceivedAt,
    pendingPermissionRequestId: pendingRequestId,
  });

  const invokeTool = async (toolNameRaw: unknown, parametersRaw?: unknown): Promise<unknown> => {
    const tool = typeof toolNameRaw === 'string' ? toolNameRaw.trim() : '';
    if (!tool) throw new Error('tools.call(name, parameters) 需要一个非空的工具名。');
    if (abortedReason) throw new Error(`run_code 已中止：${abortedReason}`);
    // 额度分两层：**总账**（只读 400 / 副作用 50）与**专项**（管理类 5 / 重索引 1）。
    // 未登记的工具一律按有副作用算（fail-closed），因此新增工具不会静默继承放宽后的额度。
    const isReadOnly = CODE_RUN_READ_ONLY_TOOLS.has(tool);
    const quota = resolveCodeRunCallQuota(tool);
    const usedLedger = isReadOnly ? readOnlyCallCount : sideEffectCallCount;
    if (usedLedger >= quota.ledgerBudget) {
      const ledgerLabel = isReadOnly
        ? CODE_RUN_QUOTA_TIER_LABEL.read
        : CODE_RUN_QUOTA_TIER_LABEL.sideEffect;
      failureKind ??= 'call-limit';
      throw new Error(
        `单次 run_code 最多 ${quota.ledgerBudget} 次${ledgerLabel}工具调用，已用尽。` +
          '请收敛循环条件后重试，或改用 batch 分批执行。',
      );
    }
    if (quota.tierBudget !== undefined) {
      const usedTier = quota.tier === 'admin' ? adminCallCount : reindexCallCount;
      if (usedTier >= quota.tierBudget) {
        const tierLabel = CODE_RUN_QUOTA_TIER_LABEL[quota.tier];
        failureKind ??= 'call-limit';
        throw new Error(
          `单次 run_code 最多 ${quota.tierBudget} 次${tierLabel}工具调用，已用尽。` +
            '这类操作影响的是长期配置或整库索引（不在审查面板里、事后没有 diff 可看），' +
            '请把它们拆到顶层逐个发起，而不是在循环里重复调用。',
        );
      }
    }
    if (isReadOnly) readOnlyCallCount += 1;
    else sideEffectCallCount += 1;
    if (quota.tier === 'admin') adminCallCount += 1;
    else if (quota.tier === 'reindex') reindexCallCount += 1;
    if (!isReadOnly) sideEffectOrdinal += 1;

    const index = callCount;
    callCount += 1;
    const parameters = withRunCodeReadDefaults(tool, toParameters(tool, parametersRaw));
    const identity = buildSubCallIdentity(tool, parameters);
    progressStates[index] = { index, tool, status: 'running' };
    inFlightCalls.set(index, { tool, identity, startedAt: Date.now() });
    emitProgress();

    const settle = (
      // `aborted` 只由收尾补录产生，永不进实时进度：`BatchSubToolStatus` 没有这一档。
      record: CodeRunCallRecord & { status: Exclude<CodeRunStatus, 'aborted'> },
    ): void => {
      // 结算即离开「在途」表：再晚到的 settle 不应把同一条重复计入收尾补录。
      inFlightCalls.delete(index);
      // 明细封顶：这些记录会原样进 tool_result（模型可见）。只读额度放宽到 400 后，
      // 不封顶就是 ~120KB 的上下文炸弹。超出的先降级成元数据（仍可审计），
      // 再超才真正丢弃并计入 `callsTruncated`（总量仍由 `totalCalls` 表达）。
      if (!pushCallRecord(calls, record)) droppedCallRecords += 1;
      progressStates[index] = {
        index,
        tool,
        // 直接用 `record.status`（`completed | error | skipped | pending`），
        // 不要判 `isError`：pending 的 `isError` 也是 true（控制流信号），
        // 判错会让实时行先显示红叉、落盘后跳成「待审批」。
        status: record.status,
        output: record.preview,
        isError: record.isError,
        ...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
      };
      emitProgress();
    };

    /**
     * 摘掉最近一条 `pending` 记录。parked 路径专用。
     *
     * 撞审批时为了让「请求 1 的明细里看得见」而记了一条 pending；批准后这次子调用
     * 会被**重试并真正结算一次** —— 不摘掉就会出现两条记录（一条 pending、一条
     * completed），模型会以为这个工具被调用了两次。
     *
     * 只摘最近一条：每次挂起只对应一条，且脚本是顺序执行的。
     */
    const dropLastPendingCallRecord = (): void => {
      for (let position = calls.length - 1; position >= 0; position -= 1) {
        if (calls[position]?.status !== 'pending') continue;
        calls.splice(position, 1);
        return;
      }
    };

    // 判定必须经名字归一：模型写的是可见名（`AskUserQuestion`），而清单登记的是
    // 规范名（`question`）。直接 `has(tool)` 会让禁止静默失效。
    if (isCodeRunDisallowedTool(tool)) {
      const reason = describeDisallowedSubTool(tool, getCanonicalToolName(tool));
      settle({ tool, identity, status: 'skipped', isError: true, preview: reason });
      failureKind ??= 'blocked-tool';
      throw new Error(reason);
    }

    // 副作用优先按**序号**复用：指纹在参数不确定时必然失配，而重复执行不可逆。
    // 只读不走这条路（见 replay-ordinal.ts：序号错位会交出错误数据）。
    const ordinalDecision = decideOrdinalReuse({
      isReadOnly,
      ordinal: sideEffectOrdinal,
      tool,
      prior: resumeSideEffectCalls,
    });
    if (ordinalDecision.kind === 'diverged') {
      const reason =
        `重放路径分叉：上次第 ${sideEffectOrdinal + 1} 个副作用调用是「` +
        `${ordinalDecision.priorTool}」，这次却是「${tool}」。` +
        '脚本结构在两次执行之间发生了变化，为避免把副作用做到错误的对象上，已中止。' +
        '请把副作用调用移出 run_code，或让脚本的控制流不依赖执行期数据。';
      settle({ tool, identity, status: 'skipped', isError: true, preview: reason });
      failureKind ??= 'replay-divergence';
      throw new Error(reason);
    }
    if (ordinalDecision.kind === 'reuse') {
      const prior = ordinalDecision.entry;
      // 从池里取走同一条：既避免它算进「残留」被误判成重放不一致，
      // 也顺带拿到池里携带的落盘真值（序号记忆本身只带 preview）。
      const pooled = resumedPool.take(prior.identity);
      const cached = (pooled?.output ?? {}) as {
        preview?: unknown;
        isError?: unknown;
        durationMs?: unknown;
        full?: unknown;
      };
      const restoredFull = readRestoredFullValue(cached.full);
      const preview =
        typeof cached.preview === 'string'
          ? cached.preview
          : typeof prior.output === 'string'
            ? prior.output
            : '';
      const isError = cached.isError === true || prior.isError;
      // 落盘命中时**不算降级**：拿回的是真值，不是预览。
      //
      // 真值缺失时返回 preview 包（带 `__resumed` 标记）是**刻意契约**，不要改成
      // 抛错：序号复用只服务副作用工具，重跑会做第二遍，而中止会让「用户批准后
      // 继续」整段失败。代价是脚本可能把缺字段的对象当成正常输出 —— 消费方必须
      // 先判 `__resumed`，`calls[].preview` 与它同源、可用来核对拿到了什么。
      if (restoredFull === undefined) degradedCalls += 1;
      settle({
        tool,
        identity,
        status: isError ? 'error' : 'completed',
        isError,
        preview,
        ...(prior.durationMs === undefined ? {} : { durationMs: prior.durationMs }),
        resumed: true,
      });
      return restoredFull === undefined ? { __resumed: true, preview, isError } : restoredFull;
    }

    const resumed = resumedPool.take(identity);
    if (resumed) {
      const cached = (resumed.output ?? {}) as {
        preview?: unknown;
        isError?: unknown;
        durationMs?: unknown;
        full?: unknown;
      };
      const preview = typeof cached.preview === 'string' ? cached.preview : '';
      const isError = cached.isError === true;
      // 落盘命中时**不算降级**：拿回的是真值（对象仍是对象），不是预览。
      // 只有落盘缺失（首次运行前就中断 / 文件被 7 天清理）才回退 preview 并计降级。
      const restoredFull = readRestoredFullValue(cached.full);
      if (restoredFull === undefined) {
        degradedCalls += 1;
      }
      settle({
        tool,
        identity,
        status: isError ? 'error' : 'completed',
        isError,
        preview,
        ...(typeof cached.durationMs === 'number' ? { durationMs: cached.durationMs } : {}),
        resumed: true,
      });
      // 上一次已经真正执行过：这里**不能**再跑一遍（`write` / `bash` 会被做第二次）。
      // 落盘命中就把真值交回脚本；否则只能给预览，并显式打 `__resumed` 标记，
      // 让代码与模型都知道该数据可能不完整。
      return restoredFull === undefined ? { __resumed: true, preview, isError } : restoredFull;
    }

    if (!isReadOnly) executedSideEffectTools.add(tool);

    const subRequest: ToolCallRequest = {
      toolCallId: `${request.toolCallId}:code:${index}`,
      toolName: tool,
      rawInput: parameters,
    };

    let result: ToolCallResult;
    /**
     * 撞审批后的重试循环。
     *
     * 只有 parked 路径会真的循环：批准后**重试同一个子调用**（批准已落库，
     * 权限阶梯会放行），而不是让整段代码重跑 —— 这是 D1（重复副作用）消失的
     * 根本原因，因为「参数是否漂移」这个问题不再存在。
     * 旧路径（`controls === undefined`）必然在第一轮就 `throw`，行为与改动前一致。
     */
    for (;;) {
      const startedAt = Date.now();
      try {
        result = await ctx.executeNestedTool({
          executionContext: nestedExecutionContext,
          request: subRequest,
          // 子结果只被代码消费、不进模型上下文：注入类机制（目录级 AGENTS.md）必须
          // 跳过，否则脚本拿到的 `content` 不再是文件原文。
          // `batch` 不传这个标记 —— 它的子结果回到模型上下文，注入对它同样有用。
          scriptConsumedOutput: true,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logGatewayWarn(`[run_code] 子工具 ${tool}（#${index}）执行抛错：${message}`);
        settle({
          tool,
          identity,
          status: 'error',
          isError: true,
          preview: message,
          durationMs: Date.now() - startedAt,
        });
        throw new Error(`工具 ${tool} 执行失败：${message}`);
      }

      const pendingPermissionRequestId = result.pendingPermissionRequestId;
      if (pendingPermissionRequestId === undefined) break;

      pendingRequestId = pendingPermissionRequestId;
      failureKind ??= 'pending-approval';

      if (controls === undefined) {
        // 旧路径：抛错 → 整个 run_code 返回 pending → 批准后重放整段代码。
        //
        // 影子探针**只在这里记录**：它要验证的是「重放派发能否拿到同一个 toolCallId」，
        // 而这条路径是唯一会走重放的路径。parked 路径下恢复请求直接命中注册表、
        // 不经过 `executeCodeRun` 收尾（`consumePendingCodeRun` 在那里），记了也没人
        // 消费 —— 只会留下一条 10 分钟才过期的残留标记，把 `readShadowMarkerCount`
        // 的诊断值虚高，并让 T-01 的命中率统计失去意义。
        recordPendingCodeRun(request.toolCallId);
        abortedReason = `子调用 ${tool} 正在等待用户批准`;
        settle({
          tool,
          identity,
          status: 'pending',
          isError: true,
          preview: `${tool} 等待用户批准后才会执行。`,
        });
        throw new Error(
          `${tool} 需要用户批准，run_code 已暂停。批准后重新提交即可继续；` +
            '已完成的子调用不会重复执行 —— 前提是**参数与上次完全一致**（靠参数指纹识别）。' +
            '用时间戳/随机数构造的参数会被当成新调用再执行一遍，重跑时请改成稳定值。',
        );
      }

      // parked 路径：先让请求 1 的明细里看得见「有一条在等批准」，再挂起。
      settle({
        tool,
        identity,
        status: 'pending',
        isError: true,
        preview: `${tool} 等待用户批准后才会执行。`,
      });
      const outcome = await controls.awaitApproval({
        pending: { tool, identity, permissionRequestId: pendingPermissionRequestId },
        buildPendingResult: () => buildPendingSnapshot({ tool, identity }),
      });
      if (outcome === 'denied') {
        // 拒绝：把 pending 记录换成 error —— 「待批准」在这里已经不成立。
        dropLastPendingCallRecord();
        settle({
          tool,
          identity,
          status: 'error',
          isError: true,
          preview: `${tool} 被用户拒绝，run_code 已中止。`,
          durationMs: Date.now() - startedAt,
        });
        abortedReason = `子调用 ${tool} 被用户拒绝`;
        throw new Error(`${tool} 被用户拒绝，run_code 已中止。`);
      }
      // 批准：把刚记下的 pending 记录摘掉 —— 这次子调用马上会被真正结算一次，
      // 留着会让同一次调用在 `calls[]` 里出现两条（一条 pending、一条 completed）。
      dropLastPendingCallRecord();
      pendingRequestId = undefined;
      failureKind = undefined;
      progressStates[index] = { index, tool, status: 'running' };
      emitProgress();
    }

    // 全文落盘（**不进模型上下文**）：重放时脚本才能拿回真值，而不是 300 字符预览。
    // 写失败只会告警并返回 null —— 这是加速层，不能让工具执行因此失败。
    spillSubCallOutput({
      sessionId: ctx.sessionId,
      toolCallId: request.toolCallId,
      index,
      output: result.output,
    });

    // 采集本次子调用的文件改动（`write` / `edit` / `multi_edit` / `apply_patch` 的
    // `filediff`，`bash` 的前后快照 diff）。位置必须在 `isError` 分支抛错**之前**：
    // 工具可能已经落盘才失败（`bash` 命令写了文件但退出码非 0），漏了它就永远没有 diff。
    recordSubCallFileDiffs(result.output);

    settle({
      tool,
      identity,
      status: result.isError ? 'error' : 'completed',
      isError: result.isError,
      preview: buildSubCallPreview(tool, result.output),
      durationMs: Date.now() - startedAt,
    });

    if (result.isError) {
      // 复用 `buildSubCallPreview` 而不是 `buildPreview`：错误消息是模型唯一能
      // 看到失败细节的地方，必须享受与 `calls[].preview` 完全相同的重排
      // （bash 的 exitCode/output 前置、read 的截断告警前置）。两处各写一份
      // 的结果就是「预览里看得见、错误里看不见」。
      throw new Error(`工具 ${tool} 返回错误：${buildSubCallPreview(tool, result.output)}`);
    }
    return normalizeSubCallOutput(tool, result.output);
  };

  /**
   * `tools` 代理。
   *
   * 两种写法都要支持：`tools.call('read', {...})` 与 `tools.read({...})`。
   * **必须显式挡掉 `then`**：否则 `await tools`（或任何 await 到该对象的路径）
   * 会把它当成 thenable 去调用 `tools.then(...)`，返回一个函数后 await 永远不落定。
   *
   * **自省**：`ownKeys` / `has` / `getOwnPropertyDescriptor` 三个 trap 必须一起实现，
   * 模型才能在代码里发现「有哪些工具可用」（`Object.keys(tools)` / `'read' in tools`）。
   * 只实现 `ownKeys` 不够 —— `Object.keys` 还会读 descriptor 的 `enumerable`，缺了它
   * 依然返回空数组；只实现 `has` 也不够 —— 模型写不出名字就无从探测。
   */
  const availableSubTools = ctx.listAvailableSubTools?.() ?? [];
  const availableSubToolSet = new Set(availableSubTools);
  const toolsProxy = new Proxy(
    {},
    {
      get(_target, property) {
        if (typeof property !== 'string') return undefined;
        if (property === 'then') return undefined;
        if (property === 'call') {
          return (name: unknown, parameters?: unknown) => invokeTool(name, parameters);
        }
        return (parameters?: unknown) => invokeTool(property, parameters);
      },
      has(_target, property) {
        if (typeof property !== 'string') return false;
        return property === 'call' || availableSubToolSet.has(property);
      },
      ownKeys() {
        // `call` 也要出现在列表里：它是唯一能传「动态工具名」的入口，
        // 模型从 `Object.keys` 看不出它就只能靠猜。
        return [...new Set([...availableSubTools, 'call'])];
      },
      getOwnPropertyDescriptor(_target, property) {
        if (typeof property !== 'string') return undefined;
        if (property === 'call' || availableSubToolSet.has(property)) {
          return { configurable: true, enumerable: true, writable: true, value: undefined };
        }
        return undefined;
      },
    },
  );

  const consoleShim = {
    log: (...args: unknown[]) => pushLog('log', args),
    info: (...args: unknown[]) => pushLog('info', args),
    warn: (...args: unknown[]) => pushLog('warn', args),
    error: (...args: unknown[]) => pushLog('error', args),
    debug: (...args: unknown[]) => pushLog('debug', args),
  };

  // 影子探针（零行为改动）：上一次这个 toolCallId 若因审批挂起过，命中即证明
  // 「恢复派发能拿到同一个 id」—— 这是 parked-run 方案成立的前提。
  // 只打日志、不改任何执行分支；命中率低说明前提不成立，见
  // docs/architecture/ptc-no-replay-plan.md 的止损线。
  if (consumePendingCodeRun(request.toolCallId)) {
    logGatewayInfo('[run_code] parked-run 影子命中', {
      sessionId: ctx.sessionId,
      toolCallId: request.toolCallId,
    });
  }

  const startedAt = Date.now();
  // 计时器由 handler 记账、由 handler 收尾（见 `createCodeRunTimerGlobals`）：
  // 基底只负责把对象装进执行环境，它不知道里面有什么，也没法保证一定被清理。
  const timerGlobals = createCodeRunTimerGlobals((error) => {
    // 定时器回调里的异常没有 await 链可以传，只能走日志——但**必须**让模型看到，
    // 否则它只会以为「定时器没生效」，然后无限重试同一个写法。
    pushLog('error', [`计时器回调抛错：${formatLogArg(error)}`]);
  });
  let runtimeResult: CodeRuntimeRunResult;
  try {
    // 执行交给可替换的基底（见 `code-runtime/`）。handler 只负责三件与基底无关的事：
    // 注入什么全局、超时后置什么中止标记、结论怎么裁剪。
    runtimeResult = await getCodeRuntimeProvider().run({
      code: codeValue,
      timeoutMs,
      globals: { tools: toolsProxy, console: consoleShim, ...timerGlobals.globals },
      onTimeout: () => {
        abortedReason = `执行超过 ${timeoutMs}ms 预算`;
      },
      onLog: (level, text) => pushLog(level, [text]),
      // 独立进程基底靠这条把子调用送回宿主执行；vm 基底忽略它。
      invokeTool: (toolName, parameters) => invokeTool(toolName, parameters),
    });
  } finally {
    // 无条件收尾：成功、抛错、超时被切断，三条路径都会留下未清的计时器。
    // 一个 `setInterval` 没清就是网关事件循环上的一个永久句柄。
    timerGlobals.clearAll();
  }
  const sandboxError = runtimeResult.error;
  const produced = runtimeResult.value;
  if (runtimeResult.failure !== undefined) {
    failureKind ??= runtimeResult.failure;
  }

  // 执行已终结（没有待批准交互）就立即回收委派：不依赖 TTL 过期，把授权窗口压到最短。
  // 有 pending 时必须保留 —— 批准后的重放还要靠它，否则整段代码会被逐条重新询问。
  if (pendingRequestId === undefined) {
    revokeCodeRunDelegation(request.toolCallId);
  }

  const clipped = sandboxError === undefined ? clipResult(produced) : null;
  if (clipped?.invalid === true) {
    failureKind ??= 'invalid-output';
  }
  // 结论超限：把完整序列化串落盘，前端才能提供「查看完整结论」入口。
  //
  // 与子调用全文同一套生命周期（7 天过期、会话删除即清），写失败只告警 ——
  // 落盘不成功只代表前端少了那个按钮，不能让一次已经成功的执行变成失败。
  if (clipped?.truncatedSerialized !== undefined) {
    spillCodeRunResult({
      sessionId: ctx.sessionId,
      toolCallId: request.toolCallId,
      serialized: clipped.truncatedSerialized,
    });
  }

  // 重放不一致：上次已完成的副作用调用这次没被取回，而是重新执行了。
  // 判据要求「残留 + 本轮真的执行过同名副作用工具」，两条同时成立才报，
  // 避免把「脚本在更早处又停下」误判成重复执行。
  const replayDivergence = detectReplayDivergence({
    leftovers: resumedPool.remainingIdentities(),
    executedSideEffectTools,
  });
  const replayDivergenceNotice =
    replayDivergence.length === 0 ? undefined : buildReplayDivergenceNotice(replayDivergence);
  if (replayDivergenceNotice !== undefined) {
    failureKind ??= 'replay-divergence';
  }

  const invalidOutputMessage = '代码返回值无法序列化为 JSON，结论不可读；请只返回可序列化的值。';
  // `invalid-output` 也算失败：程序跑完了但结论不可读，给一个 ok:true 的空壳更误导人。
  const isError =
    pendingRequestId !== undefined ||
    sandboxError !== undefined ||
    failureKind === 'invalid-output' ||
    // 副作用可能已经重复执行过：必须以失败呈现，否则模型会把结果当成正常结论继续。
    failureKind === 'replay-divergence';
  const failureMessage =
    sandboxError ??
    (failureKind === 'invalid-output' ? invalidOutputMessage : undefined) ??
    (failureKind === 'replay-divergence' ? replayDivergenceNotice : undefined);
  const resultValue =
    sandboxError !== undefined
      ? { error: sandboxError }
      : clipped !== null && clipped.invalid
        ? { error: invalidOutputMessage }
        : (clipped?.value ?? null);

  /**
   * 收尾：把仍在执行的子调用显式落成 `aborted`。
   *
   * 不补这一步会破坏 `totalCalls = calls.length + callsTruncated`：预算是**外部** race
   * 中断的（`code-runtime/node-vm-provider.ts` 的 `withTimeout`），脚本被切断时那些
   * `await tools.*` 的宿主调用并没有被取消，`settle` 永远不会为它们执行。
   * 副作用可能已经落地，所以必须告诉模型「有一条没记录的调用」，而不是交一份空明细。
   */
  const unsettledCalls = [...inFlightCalls.entries()].sort((left, right) => left[0] - right[0]);
  for (const [, entry] of unsettledCalls) {
    const record: CodeRunCallRecord = {
      tool: entry.tool,
      identity: entry.identity,
      status: 'aborted',
      isError: true,
      preview:
        'run_code 结束时该子调用仍未结算（预算耗尽或代码未 await），结果未被记录：副作用可能已发生，重试前请先核实。',
      durationMs: Date.now() - entry.startedAt,
    };
    if (!pushCallRecord(calls, record)) droppedCallRecords += 1;
  }

  return {
    toolCallId: request.toolCallId,
    toolName: request.toolName,
    output: {
      ok: !isError,
      result: resultValue,
      // 结论被截断时带上原始字符数：前端据此显示「共 N 字符」并给「查看完整结论」入口。
      // 缺席 = 未截断（绝大多数调用），不需要额外判断文案。
      ...(clipped?.truncatedChars === undefined ? {} : { resultTruncated: clipped.truncatedChars }),
      logs,
      logsTruncated: droppedLogs,
      // 快照：迟到结算会继续改内部数组，回执必须是确定的（否则同一份结果会随时序变化）。
      calls: [...calls],
      callsTruncated: droppedCallRecords,
      totalCalls: callCount,
      degradedCalls,
      // 与 `parked` 互斥：`parked` = 执行体还在（批准后自动继续），
      // `replayed` = 执行体已丢弃、这次是**重跑整段代码**（D1 的风险窗口就在这里）。
      ...(replayed ? { replayed: true } : {}),
      // 子调用改过的文件（路由层据此写 `session_file_diffs`）。空集合不占位。
      ...(fileDiffs.size === 0 ? {} : { diffs: [...fileDiffs.values()] }),
      ...(droppedFileDiffs === 0 ? {} : { fileDiffsTruncated: droppedFileDiffs }),
      ...(replayDivergence.length === 0
        ? {}
        : { replayDivergence: { calls: replayDivergence, notice: replayDivergenceNotice } }),
      ...(failureKind === undefined || failureMessage === undefined
        ? {}
        : { failure: { kind: failureKind, message: failureMessage } }),
    },
    isError,
    durationMs: Date.now() - startedAt,
    ...(pendingRequestId ? { pendingPermissionRequestId: pendingRequestId } : {}),
  };
}
