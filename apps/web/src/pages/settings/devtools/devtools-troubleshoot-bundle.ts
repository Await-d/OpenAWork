import type { WorkerEntry } from '@openAwork/shared-ui';
import type {
  DevtoolsSourceKey,
  DevtoolsSourceState,
  SettingsDiagnosticRecord,
  SettingsDevLogRecord,
} from '../state/settings-types.js';
import { redactSecrets, redactUrl } from './devtools-redact.js';
import { stringifyDetails } from './devtools-workbench-primitives.js';

export interface TroubleshootBundleInput {
  generatedAt: string;
  appVersion: string;
  buildVersion: string;
  buildTime: string;
  gitHash: string;
  gitBranch: string;
  platform: string;
  userAgent: string;
  gatewayUrl: string;
  sourceStates: Record<DevtoolsSourceKey, DevtoolsSourceState>;
  diagnostics: SettingsDiagnosticRecord[];
  errorLogs: SettingsDevLogRecord[];
  workers: WorkerEntry[];
}

const SOURCE_STATUS_LABELS: Record<DevtoolsSourceState['status'], string> = {
  healthy: '正常',
  loading: '加载中',
  empty: '暂无数据',
  unavailable: '未接入',
  error: '失败',
};

function formatLogTimestamp(log: SettingsDevLogRecord): string {
  return log.createdAt ?? new Date(log.timestamp).toISOString();
}

/** 表格单元格：转义竖线与换行，避免破坏 Markdown 表格结构。 */
function tableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function codeBlock(value: unknown): string {
  return ['```json', stringifyDetails(value), '```'].join('\n');
}

/**
 * 问题性质。
 *
 * 「待排查问题合计」把所有 `is_error` 记录一视同仁，于是一份真实排障包里
 * 41 项中有 39 项是「模型参数被守卫拦下」「客户端断开了请求」「网络对端断开」，
 * 真正的产品缺陷（2 项）被淹掉。分类不改合计口径，只是把可判定的噪音
 * 单独标出，让读者先看 `other`。
 */
export type IssueCategory =
  | 'user-abort'
  | 'tool-guard'
  | 'benign-exit'
  | 'transport'
  | 'capability-unavailable'
  | 'expected-rejection'
  | 'concurrency-guard'
  | 'other';

export interface IssueBreakdown {
  /** 需人工判断（默认类别，含 Worker 异常）。 */
  other: number;
  /** 工具守卫拒绝：模型给出的参数违反工具契约，不是产品缺陷。 */
  toolGuard: number;
  /**
   * 退出码语义正常：bash 的退出码 1 实为「未匹配 / 存在差异」（`grep` / `rg` /
   * `git grep` / `diff` / `cmp` / `git diff --exit-code`），也可能是 `| head`
   * 截断管道造成的 SIGPIPE。
   *
   * 判据是 bash 工具自己写入的结构化字段 `output.benignExit`（
   * `tools/bash-tools.ts` 的 `isBenignExitOne`），不靠文案猜测。
   */
  benignExit: number;
  /** 网络中断 / 超时。 */
  transport: number;
  /**
   * 能力未启用：服务端明确返回 501，表示该功能在当前环境不可用。
   *
   * 典型是远端 sshd 未启用 SFTP 子系统（`GET /ssh/files` → 501）。这类记录的
   * `message` 已经带可执行指引（「请在远端 sshd 配置中启用 sftp…」），既不是
   * 产品缺陷，也不需要读者自己去查——它只差一个「配置好远端」的动作。
   *
   * 之前它落在 `other`（需人工判断），而每份排障包里 `other` 越小、
   * 真缺陷越显眼。
   */
  capabilityUnavailable: number;
  /**
   * 预期拒绝：服务端按契约拒绝了这次请求，**请求本身不合法**，按提示纠正即可。
   *
   * 典型是 `GET /ssh/file` 指向目录（400，客户端应改为进入目录）、上传超过
   * 体积上限（413）、语义校验失败（422）。这类记录带可执行的纠正指引，既不
   * 是服务端故障，也不需要读者去翻日志——它只差客户端改一个参数。
   *
   * **刻意只收 400 / 413 / 422**：401 / 403（凭据 / 权限可能是真配置问题）、
   * 404（路由或资源缺失，常指向真的接线错误）、409（并发保护另有专门类别）、
   * 429（容量问题）、5xx（服务端故障）一律留在 `other`。分类只会「少分」
   * 不会「误藏」。
   */
  expectedRejection: number;
  /**
   * 客户端主动断开在途请求。
   *
   * 不止「用户点了停止」：SPA 切会话 / effect 清理 / 取消轮询 / 等待超时都会
   * abort。标签必须写「客户端主动断开」，否则「服务端慢到客户端放弃」会被读成
   * 「用户自己按了取消」—— 正好把性能问题伪装成噪音。
   */
  userAbort: number;
  /**
   * 并发保护：同一会话已有在途回合，网关的单飞锁拒绝了这次请求。
   *
   * 这是**预期行为**，不是缺陷：前端在 `run-send-message.ts` 里按
   * `SESSION_ALREADY_RUNNING` 把消息回流到待发队列（内容不丢，只延后发送），
   * 用户看到的是「已加入待发送」。
   *
   * 放进 `other` 的代价：用户每连发两条消息就会多一条「需人工判断」，
   * 而这类记录在长会话里是常态，会把真缺陷的注意力稀释掉。
   */
  concurrencyGuard: number;
}

/**
 * 分类的中文标签。
 *
 * 必须**同时**用在概览与每条明细上：概览的拆分只说明「总数里有多少可忽略」，
 * 而读者（人或 AI）逐条看记录时看到的是 `严重级别：error` —— 一条 `grep` 无匹配
 * 的 benign exit 与一次真正的执行失败在明细里长得完全一样，只能靠回头数概览去
 * 反推是哪两条。把分类落到每条记录上，两边口径才一致。
 */
const ISSUE_CATEGORY_LABELS: Record<IssueCategory, string> = {
  'user-abort': '客户端主动断开（切会话 / 取消轮询 / 等待超时）',
  'tool-guard': '工具守卫拒绝（模型参数不合工具契约）',
  'benign-exit': '退出码语义正常（未匹配 / 有差异，非失败）',
  transport: '网络 / 超时',
  'capability-unavailable': '能力未启用（服务端不支持该功能，已给出配置指引）',
  'expected-rejection': '预期拒绝（请求本身不合法，按提示纠正即可）',
  'concurrency-guard': '并发保护（上一回合仍在跑，消息已回流到待发队列）',
  other: '需人工判断',
};

export interface IssueCountSummary {
  /** 去重后的待排查问题合计（诊断记录 + 错误日志 + Worker 异常）。 */
  total: number;
  /** 错误日志中与诊断记录指向同一事件的条数。 */
  duplicatedLogs: number;
  /** 同口径的性质拆分，各项之和等于 `total`。 */
  breakdown: IssueBreakdown;
}

/**
 * 工具守卫的拒绝文案前缀。
 *
 * 这些是网关侧逐字硬编码的错误（`tools/bash-tools.ts`、`tools/edit-tools.ts`、
 * `tools/multi-edit-tool.ts`、`tools/sandbox/context.ts`），匹配它们等于读取产品
 * 自己的契约，而不是猜测语义：它们都表示「模型给的参数被守卫生效拦下」。
 *
 * 网关若改了措辞，这里会退化成 `other` —— 宁可多报，也不能把真缺陷误藏进
 * 「可忽略」。
 *
 * `Edit #` 只覆盖 **`multi_edit` 与远程多段编辑** 的逐条校验失败
 * （`multi-edit-tool.ts` / `ssh-remote-execution.ts`）。单文件 `edit` 走的是另外
 * 两条**不带前缀**的文案 —— `edit-replacers.ts` 的「oldString 不存在」与
 * `edit-tools.ts` 的「newString 与原文相同」—— 必须单独列出：这两类是最常见
 * 的模型参数错误，漏掉会让它们全落进 `other`，把「需人工判断」顶高。
 */
const TOOL_GUARD_MESSAGE_PREFIXES: readonly string[] = [
  'You must read file',
  'Edit #',
  'Could not find oldString',
  'newString must be different',
  'Command substitution',
  'Backtick command substitution',
  'Workdir is outside current session workspace',
  '目标路径超出当前工作区范围',
  'sudo is not allowed',
  // 多行命令拒绝（`DISALLOWED_PATTERNS` 的 `[\r\n]` 条目）：与 sudo 同类，
  // 模型给了不合契约的参数、被守卫拦下，不是产品故障。
  'Multi-line commands are not allowed',
  // 工具参数校验失败（`packages/agent-core/src/tools/tool-contract.ts` 的
  // `ToolValidationError`，由各工具的 Zod schema 抛出）：这是最纯粹的「参数不合
  // 契约」，与「守卫拦下」是同一类事实，只是拦截点更早。典型形态是模型把整个
  // 参数对象塞进某个字符串字段（`pattern: { pattern, output_mode }`）或给出超限
  // 数值（`limit: 2080` 而 schema 上限 2000）。
  //
  // 2026-12-03 的排障包里 5 条这类记录全部落在「需人工判断」，把噪音顶高。
  'Validation failed for tool',
  // grep 的正则编译失败。**两条都要**：`正则编译失败` 是网关侧改写后的可自纠
  // 文案（`tools/workspace-tools.ts` 的 `createGrepMatcher`），
  // `Invalid regular expression` 是改写前落库的存量记录（V8 原生报错）。
  //
  // 典型形态是未转义的括号（`a(|b(|c`），2026-12-03 的排障包里 9 条记录全部是它。
  '正则编译失败',
  'Invalid regular expression',
  // 目标不存在（`tools/workspace-tools.ts` 的 `buildMissingTargetMessage`）：
  // `read` 说「文件不存在：」，其余（grep / glob / list / review）说「路径不存在：」。
  //
  // 这是**模型把路径写错了**，不是产品缺陷：同一处文案已经列出父目录的真实条目并
  // 提示「请按上面的实际条目改正 path」。2026-12-04 的排障包里那条
  // `services/agent-gateway/src/settings`（真实位置在 `packages/agent-core/src/settings`）
  // 就是它，也是那份包里唯一一条「需人工判断」。
  //
  // 不收 `目标路径不存在。`：那是 workspace 批量删除路由的业务拒绝（404 语义），
  // 前缀不同，落在 `other` 是有意的。
  '路径不存在',
  '文件不存在',
  // 团队 handoff 指令（submit_execution_result / submit_review）失败时 tool-sandbox
  // 会给 message 统一加 `❌ ` 前缀（`tools/tool-sandbox.ts:739`），所以这两类必须带
  // 前缀匹配。2026-12-27 排障包里 9 条 `taskId 不匹配`（6 条 workspace:T005 之类、
  // 2 条 T001-T008、1 条会话 UUID）与 4 条 `changedFiles 超出 ownedPaths` 都属于
  // 「模型参数不合任务契约」，不是产品缺陷。
  '❌ taskId 不匹配',
  '❌ changedFiles 超出 ownedPaths',
  // ownedPaths 写前守卫（`session/executor-write-scope-guard.ts`）的拒绝文案。
  '[write_outside_owned_paths]',
  // 写前冲突守卫（`session/session-file-conflict-guard.ts`）：文件自上次读取后
  // 被其它会话或外部编辑器修改，模型需重新 read 再重试，不是产品故障。
  '[file_changed_since_read]',
  // 后台团队会话没有人工审批通道：命令含 `$()` / 反引号时 permission-ladder 直接
  // 拒绝（`tools/sandbox/permission-ladder.ts:892`）。这是既定的安全边界，模型按提示
  // 改写命令即可（2026-12-27 排障包里 15 条）。
  '后台团队会话无法请求人工审批该命令',
  // repo_overview 的路径白名单拒绝（`tools/repo-overview-tools.ts:173`）。
  'repo_overview path must live under the repos cache',
  // bash 的 PATH / LD_* / DYLD_* 环境变量覆盖守卫（`tools/bash-tools.ts:173`）。
  'Environment variable overrides for PATH/LD_*/DYLD_* are not allowed.',
  // 团队 handoff 指令（submit_execution_result / submit_review）的入参校验失败：
  // `builtin-instructions.ts` 抛出 `参数校验失败：…`，tool-sandbox 统一加 `❌ ` 前缀。
  '❌ 参数校验失败',
  // `builtin-instructions-impl.ts` 的完成契约校验：status=completed 却带 blocked/fail 项。
  '❌ status=completed 时 checklist 不得含 fail/blocked',
];

/**
 * 无法用固定前缀表达的守卫文案（工具名等动态片段在前缀中间）。
 *
 * - sandbox 白名单 / SSH 远程工具的参数校验：`工具 "<name>" 参数校验失败：…`
 *   （`tools/sandbox/whitelist.ts`、`tools/ssh-remote-execution.ts`）。英文路径
 *   是 `Validation failed for tool`，中文路径必须同样归入 tool-guard，否则
 *   desktop_automation 这类模型写错参数会全部落进「需人工判断」。
 * - agentignore 路径保护拒绝：`Access denied: file "…" is protected by agentignore rules.`
 *   （`workspace/agentignore-denial.ts`）——模型尝试读取受保护路径，不是产品缺陷。
 */
const TOOL_GUARD_MESSAGE_PATTERNS: readonly RegExp[] = [
  /^工具 "[^"]+" 参数校验失败/,
  /^Access denied: (?:file|directory) ".*" is protected by agentignore rules\./,
];

/**
 * `run_code` 子调用失败的**两层信封**。
 *
 * 网关 `tools/sandbox/handlers/code.ts` 把子工具失败包成
 * `工具 <名> 返回错误：<子工具输出>` / `工具 <名> 执行失败：<异常>`；随后
 * `node-vm-provider.ts` 的 `buildExceptionDetail` 用 `String(error)` 取文本，
 * 又补上一层 `<ErrorName>: `，最终落库形如：
 *
 *   `Error: 工具 bash 返回错误：Command substitution \`$(...)\` is not allowed.`
 *
 * 不剥这两层，`TOOL_GUARD_MESSAGE_PREFIXES` 的 `startsWith` 全部失配：**同一个**
 * 守卫拒绝会因为「直接调 bash」还是「经 run_code 调 bash」被分到两类，后者顶高
 * 「需人工判断」—— 2026-12-01 的排障包里正是如此（同一次 run_code 调用留下两条
 * 记录：子调用是 tool-guard，run_code 本身却是 other）。
 *
 * 只剥**已知的**信封（可选错误名前缀 + 工具名 + 两种固定动词），不做 `includes`：
 * 放宽成包含会让「模型 grep 到守卫文案」的命令输出被误判成可忽略。
 *
 * 前端 `tool-failure-view.ts` 的 `RUN_CODE_TOOL_ERROR_PREFIX` 处理的是**另一层**：
 * 它把 run_code 的错误渲染成卡片，只需剥「工具 <名> 返回错误：」，因为调用方传入
 * 的 candidate 已经过上游处理；本函数的输入来自 `buildExceptionDetail` 的
 * `String(error)`，所以必须多剥一层 `<ErrorName>: `。两处不要合并成一个正则 ——
 * 合并会让 UI 把任意 `Error: xxx`（例如桌面桥报错）都当成 run_code 信封。
 */
const RUN_CODE_TOOL_ERROR_ENVELOPE =
  /^(?:(?:\w*Error)\s*:\s*)*工具\s+[A-Za-z_][\w.]*\s+(?:返回错误|执行失败)\s*[:：]\s*/;

function stripRunCodeToolErrorEnvelope(message: string): string {
  const stripped = message.replace(RUN_CODE_TOOL_ERROR_ENVELOPE, '');
  // 剥完为空说明整段就是一个前缀（不太可能，但别把候选清成空串）。
  return stripped.length > 0 ? stripped : message;
}

/**
 * 读取 `run_code` 输出的 `failure.<field>`（结构化契约：`kind` 取自
 * `tools/code-tools.ts` 的 `CODE_RUN_FAILURE_KINDS`，`message` 是人读说明）。
 *
 * 判据是 `calls` 数组（run_code 的子调用账本）：只有它会出现这个形状，因此不会
 * 把其它工具返回的 `failure` 字段误当 run_code 的失败信封。
 */
function readCodeRunFailureField(output: unknown, field: string): string | null {
  if (output === null || typeof output !== 'object') return null;
  const record = output as Record<string, unknown>;
  if (!Array.isArray(record['calls'])) return null;
  const failure = record['failure'];
  if (failure === null || typeof failure !== 'object') return null;
  const value = (failure as Record<string, unknown>)[field];
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

/**
 * 读取 `run_code` 输出的 `failure.message`。
 *
 * 只为**存量记录**兜底：网关的 `extractAuditSummary` 修好之前，`run_code` 诊断的
 * `message` 一律是 `Tool error: run_code`，真实错误只留在 `output.failure.message`。
 * 排障包的用途是回看过去，不能只让新数据正确。
 */
function readCodeRunFailureMessage(output: unknown): string | null {
  return readCodeRunFailureField(output, 'message');
}

/**
 * 网络层中断标记，出现在 bash 工具的 `output` 文本里。
 *
 * 只认**传输错误的完整句式**，不认裸标识符：
 *
 * - `Get "https://…": EOF` 是 Go 标准库的形态，冒号前缀是它区别于 heredoc 提示 /
 *   被读取源码里 "EOF" 字样的关键；
 * - `ECONNRESET` / `ETIMEDOUT` **刻意不收**：它们是普通常量名，一条 `grep ECONNRESET
 *   src/net.ts` 的失败回显就会命中，把真缺陷误归进「可忽略」。
 *
 * 分类的目的是让读者先看 `other`；少分几条网络错误（它们仍留在 other 里）远比把
 * 真缺陷藏进「可忽略」可接受。
 *
 * 不加 `g` 标志：模块级常量带 `g` 时 `RegExp.test` 会因 `lastIndex` 残留而漏判。
 */
const TRANSPORT_OUTPUT_MARKERS: readonly RegExp[] = [
  /:\s*EOF\b/,
  /\bunexpected EOF\b/,
  /\bsocket hang up\b/,
];

/** 读取工具输出里的字符串字段（`kind` / `output` 等），非字符串一律视为缺失。 */
function readOutputField(output: unknown, field: string): string | null {
  if (output === null || typeof output !== 'object') return null;
  const value = (output as Record<string, unknown>)[field];
  return typeof value === 'string' ? value : null;
}

/**
 * 读取工具输出里的布尔标记。
 *
 * 只认 `=== true`：字符串 `'true'` 一律不算——审计表的 `output_json` 是写入方
 * 用 Zod 序列化后的 JSON，布尔不会变成字符串；放宽到真值判断只会把旧数据里
 * 偶然出现的同名字段误判成新语义。
 */
function readOutputFlag(output: unknown, field: string): boolean {
  if (output === null || typeof output !== 'object') return false;
  return (output as Record<string, unknown>)[field] === true;
}

/** 读取工具输出里的数值字段（`exitCode` 等）；非有限数值一律视为缺失。 */
function readOutputNumber(output: unknown, field: string): number | null {
  if (output === null || typeof output !== 'object') return null;
  const value = (output as Record<string, unknown>)[field];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 会「打断」命令的信号。
 *
 * 刻意**不收 SIGKILL（137）**：OOM killer 与 `kill -9` 都可能是真实的环境故障，
 * 归进「可忽略」等于把真问题藏起来。宁可让它们留在 `other`。
 */
const INTERRUPT_SIGNALS: readonly string[] = ['SIGINT', 'SIGTERM'];

/** 上述信号对应的 shell 退出码（`128 + signalNumber`）。 */
const INTERRUPT_EXIT_CODES: readonly number[] = [130, 143];

/**
 * 判定「命令是被信号打断的」。
 *
 * 为什么不只看 `kind: 'aborted'`：`killTerminal` 的兜底 `process.kill(-pid, 'SIGTERM')`、
 * 会话停止、关闭终端这些路径会让子进程的 `close` 先于 abort 结算到达，最终
 * 结算成 `kind: 'exit'` + `exitCode: 143`（SIGTERM），与「正常退出」在 `kind` 上
 * 无法区分。这类记录此前全部落进「需人工判断」，把排障面板的噪音顶得很高。
 *
 * 两条判据都来自网关的结构化输出，不解析 `<bash_metadata>` 文案：
 * - `signal` 字段（`tools/bash-tools.ts` 已随 bash 结果一并落库，新数据）；
 * - 存量数据没有该字段，退化为 shell 约定的 `128 + signalNumber`。
 */
function isInterruptedBySignal(output: unknown): boolean {
  const signal = readOutputField(output, 'signal');
  if (signal !== null) return INTERRUPT_SIGNALS.includes(signal);
  const exitCode = readOutputNumber(output, 'exitCode');
  return exitCode !== null && INTERRUPT_EXIT_CODES.includes(exitCode);
}

/**
 * 判定一条记录是「客户端主动断开」。
 *
 * 这类记录来自 `runtime/request-workflow.ts` 的 `onRequestAbort` →
 * `flushRequestWorkflow(request, 499, 'request aborted')`，形状与工具结果不同：
 * `output` 是 **workflow 步骤数组**，499 藏在 `fields.statusCode` 里，而
 * `readOutputField` 只读对象字段，于是取不到任何信号，全部落进「需人工判断」。
 *
 * 但 SPA 在切会话 / effect 清理 / 取消轮询时本来就会 abort 在途请求，这不是
 * 服务端故障。两条判据同时成立才收：message 指向 abort **且** 步骤里确有 499
 * —— 只认 message 会把「原因未知的 499」也一并藏掉。
 */
function isClientAbortedRequest(record: { message: string; output?: unknown }): boolean {
  if (!/aborted/i.test(record.message)) return false;
  const steps = record.output;
  if (!Array.isArray(steps)) return false;
  return steps.some((step) => {
    if (step === null || typeof step !== 'object') return false;
    const fields = (step as Record<string, unknown>)['fields'];
    if (fields === null || typeof fields !== 'object') return false;
    return (fields as Record<string, unknown>)['statusCode'] === 499;
  });
}

/**
 * 「能力未启用」：服务端返回 501（Not Implemented），表示该功能在当前环境不可用。
 *
 * 典型现场是远端 sshd 未启用 SFTP 子系统，`GET /ssh/files` 回 501 并附上
 * 「请在远端 sshd 配置中启用 sftp（推荐 Subsystem sftp internal-sftp…）」——
 * 这条指引本身已经是完整的处置方案，读者不需要再判断什么。
 *
 * 只认 **501 这个协议层状态码**，不匹配文案：网关的提示词会随版本改，
 * 而状态码是事实。
 */
function isCapabilityUnavailable(record: { message: string; output?: unknown }): boolean {
  const steps = record.output;
  if (!Array.isArray(steps)) return false;
  return steps.some((step) => {
    if (step === null || typeof step !== 'object') return false;
    const fields = (step as Record<string, unknown>)['fields'];
    if (fields === null || typeof fields !== 'object') return false;
    return (fields as Record<string, unknown>)['statusCode'] === 501;
  });
}

/**
 * 会被归为「预期拒绝」的 HTTP 状态码。
 *
 * 只收「请求本身不合法」这一档：400 参数 / 路径不合法、413 载荷超限、
 * 422 语义校验失败。**不收** 401 / 403（凭据与权限可能是真配置问题）、
 * 404（路由或资源缺失，常指向真的接线错误）、409（并发保护另有专门类别）、
 * 429（容量问题）——这些留在「需人工判断」。
 */
const EXPECTED_REJECTION_STATUS_CODES: ReadonlySet<number> = new Set([400, 413, 422]);

/**
 * 判定一条记录是「预期拒绝」。
 *
 * 与 `isCapabilityUnavailable` 同法读 workflow 步骤里的 `fields.statusCode`：
 * 状态码是协议层事实，而 4xx 的文案会随版本改。
 */
function isExpectedRejection(record: { message: string; output?: unknown }): boolean {
  const steps = record.output;
  if (!Array.isArray(steps)) return false;
  return steps.some((step) => {
    if (step === null || typeof step !== 'object') return false;
    const fields = (step as Record<string, unknown>)['fields'];
    if (fields === null || typeof fields !== 'object') return false;
    const statusCode = (fields as Record<string, unknown>)['statusCode'];
    return typeof statusCode === 'number' && EXPECTED_REJECTION_STATUS_CODES.has(statusCode);
  });
}

/**
 * 判定一条记录的性质。
 *
 * 只认结构化信号与网关硬编码文案：`kind: 'aborted'` 由 bash 工具在用户中止时
 * 写入，`kind: 'timeout'` 由超时路径写入，两者都不是猜测。判定不出来一律归
 * `other`，保证分类只会「少分」不会「误藏」。
 */
function classifyIssue(record: { message: string; output?: unknown }): IssueCategory {
  const kind = readOutputField(record.output, 'kind');
  if (kind === 'aborted') return 'user-abort';
  // 被 SIGTERM / SIGINT 打断时 `kind` 可能仍是 `exit`（close 先于 abort 结算），
  // 必须在这一步拦住，否则会漏进「需人工判断」。
  if (isInterruptedBySignal(record.output)) return 'user-abort';
  if (kind === 'timeout') return 'transport';
  // `run_code` 的超时写在 `output.failure.kind`（`tools/code-tools.ts` 的
  // `CODE_RUN_FAILURE_KINDS` 之一；预算耗尽时 runtime 基底返回 `timeout`），
  // 顶层**没有** `kind` 字段：不补读这一层，同一次超时经 run_code 转述后就会
  // 落进「需人工判断」——2026-12-04 排障包里 `run_code` 预算耗尽那条正是如此，
  // 而同一份包里的 `sleep 120` 超时已按顶层 `kind` 正确归入 transport。同类事实
  // 必须落在同一类别，否则「需人工判断」的信噪比会被分类规则自己稀释。
  //
  // 只收 `timeout`：`call-limit` / `blocked-tool` / `pending-approval` /
  // `replay-divergence` / `invalid-output` 都是模型侧写法问题，仍留在 `other`。
  if (readCodeRunFailureField(record.output, 'kind') === 'timeout') return 'transport';

  // 客户端断开必须在「传输标记」之前判：workflow 记录的 output 是数组，
  // 下面所有读字段的助手都拿不到东西，只能落到 `other`。
  if (isClientAbortedRequest(record)) return 'user-abort';

  // 能力未启用同样在传输标记之前判：501 是协议层事实，比任何文案匹配都硬。
  if (isCapabilityUnavailable(record)) return 'capability-unavailable';

  // 预期拒绝（400 / 413 / 422）同样按状态码判：它表示请求本身不合法、
  // 客户端按提示纠正即可，不是服务端故障。文案匹配之前判，避免 4xx 文案
  // 随版本变化后整类失配。
  if (isExpectedRejection(record)) return 'expected-rejection';

  // 退出码语义正常的退出，必须在传输标记之前判：`grep ': EOF'` 这类命令的
  // 自身输出会命中 `TRANSPORT_OUTPUT_MARKERS`，若先跑错误标记就会被错归成
  // 网络中断。`benignExit` 来自命令与退出码本身，是更强的结构信号。
  if (readOutputFlag(record.output, 'benignExit')) return 'benign-exit';

  // 并发保护同样在文案匹配之前判：它带结构化 `code`，比任何前缀匹配都硬。
  // 只认网关自己写入的 `code`，不靠「已有请求正在运行」这句文案猜测（文案会改）。
  if (readOutputField(record.output, 'code') === 'SESSION_ALREADY_RUNNING') {
    return 'concurrency-guard';
  }

  // 先剥 `run_code` 的两层信封再匹配：同一个守卫拒绝经子调用转述后，正文前面会多出
  // `<ErrorName>: 工具 <名> 返回错误：`，不剥就整类失配、落进「需人工判断」。
  //
  // 候选有两处：`message`（网关 `extractAuditSummary` 已能提取 `failure.message`，新
  // 数据直接是信封形态）与 `output.failure.message`（**存量记录**的 message 只有
  // `Tool error: run_code`，真正的错误留在这里）。
  const guardTexts = [record.message, readCodeRunFailureMessage(record.output)].filter(
    (text): text is string => text !== null,
  );
  const isToolGuard = guardTexts.some((text) => {
    const stripped = stripRunCodeToolErrorEnvelope(text);
    return (
      TOOL_GUARD_MESSAGE_PREFIXES.some((prefix) => stripped.startsWith(prefix)) ||
      TOOL_GUARD_MESSAGE_PATTERNS.some((pattern) => pattern.test(stripped))
    );
  });
  if (isToolGuard) {
    return 'tool-guard';
  }

  const toolOutput = readOutputField(record.output, 'output') ?? '';
  if (TRANSPORT_OUTPUT_MARKERS.some((marker) => marker.test(toolOutput))) return 'transport';

  return 'other';
}

function toBreakdownKey(category: IssueCategory): keyof IssueBreakdown {
  if (category === 'user-abort') return 'userAbort';
  if (category === 'tool-guard') return 'toolGuard';
  if (category === 'benign-exit') return 'benignExit';
  if (category === 'transport') return 'transport';
  if (category === 'capability-unavailable') return 'capabilityUnavailable';
  if (category === 'expected-rejection') return 'expectedRejection';
  if (category === 'concurrency-guard') return 'concurrencyGuard';
  return 'other';
}

/**
 * 概览里的性质拆分。
 *
 * 只在确有可忽略项时输出：全为 0 时多列几行只是新噪音。「需人工判断」固定排
 * 第一行——读者要的是这个数字，其余各行是它被虚高的原因。
 */
function buildIssueBreakdownLines(breakdown: IssueBreakdown): string[] {
  const ignorable =
    breakdown.toolGuard +
    breakdown.benignExit +
    breakdown.transport +
    breakdown.userAbort +
    breakdown.capabilityUnavailable +
    breakdown.expectedRejection +
    breakdown.concurrencyGuard;
  if (ignorable === 0) return [];

  const lines = [`  - 需人工判断：${breakdown.other} 项`];
  if (breakdown.toolGuard > 0) {
    lines.push(`  - 工具守卫拒绝（模型参数不合工具契约）：${breakdown.toolGuard} 项`);
  }
  if (breakdown.benignExit > 0) {
    lines.push(`  - 退出码语义正常（未匹配 / 有差异，非失败）：${breakdown.benignExit} 项`);
  }
  if (breakdown.transport > 0) {
    lines.push(`  - 网络 / 超时：${breakdown.transport} 项`);
  }
  if (breakdown.capabilityUnavailable > 0) {
    lines.push(
      `  - 能力未启用（服务端不支持该功能，已给出配置指引）：${breakdown.capabilityUnavailable} 项`,
    );
  }
  if (breakdown.expectedRejection > 0) {
    lines.push(`  - 预期拒绝（请求本身不合法，按提示纠正即可）：${breakdown.expectedRejection} 项`);
  }
  if (breakdown.concurrencyGuard > 0) {
    lines.push(
      `  - 并发保护（上一回合仍在跑，消息已回流到待发队列）：${breakdown.concurrencyGuard} 项`,
    );
  }
  if (breakdown.userAbort > 0) {
    lines.push(`  - 客户端主动断开：${breakdown.userAbort} 项`);
  }
  return lines;
}

/**
 * 跨数据源识别「同一条问题」的键。
 *
 * 优先用 `requestId`：网关的「诊断记录」与「错误日志」都取自 `audit_logs`，
 * 同一行的 `requestId`（工具调用 id / 请求 id）逐字相同，是唯一可靠的跨源身份；
 * 缺 `requestId` 时退回行 id（错误日志带审计行 id，workflow 行有 `workflow-`
 * 前缀，不会与审计行撞车）。两者都没有则返回 null —— 此时按「独立一条」计数，
 * 宁可高估也不把两条不同的问题合并成一条。
 */
function issueIdentity(record: { requestId?: string | null; id?: string | null }): string | null {
  const requestId = record.requestId?.trim();
  if (requestId && requestId.length > 0) return `request:${requestId}`;
  const id = record.id?.trim();
  return id && id.length > 0 ? `id:${id}` : null;
}

function hasRecordedBatchFailures(
  output: unknown,
  requestId: string,
  errorRequestIds: ReadonlySet<string>,
): boolean {
  if (!output || typeof output !== 'object' || !('results' in output)) return false;
  if (!Array.isArray(output.results) || ('error' in output && output.error != null)) return false;
  // 审计接口可能截断结果数组；未展示的子项也可能失败。
  if ('total' in output && output.total !== output.results.length) return false;

  // 批次处理器以结果数组的原始索引生成子调用请求 ID。
  let hasFailure = false;
  for (const [index, result] of (output.results as readonly unknown[]).entries()) {
    if (result && typeof result === 'object' && 'isError' in result && result.isError === true) {
      if (!errorRequestIds.has(`${requestId}:${index}`)) return false;
      hasFailure = true;
    }
  }
  return hasFailure;
}

/**
 * `run_code` 的包装层错误是否已被它的子调用记录解释掉。
 *
 * 与 `hasRecordedBatchFailures` 是**同一个问题、同一套判据**，只是容器字段不同：
 * `batch` 的子调用账本是 `results[]`、子调用 requestId 是 `${id}:${index}`；
 * `run_code` 的是 `calls[]`、requestId 是 `${id}:code:${index}`
 * （`tools/sandbox/handlers/code.ts` 的 `buildSubCallIdentity`）。
 *
 * 不补这一支的现场：一次 `grep` 参数写错会留下**两条** error ——
 * 子调用（`call_x:code:0`，真实的 `Invalid regular expression`）与 run_code
 * 本身（`call_x`，转述同一句话）。2026-12-03 的排障包里 5 组这样的重复把
 * 「需人工判断」从 15 顶到 20。
 *
 * 三条保守边界（与 batch 一致，宁可多报不可误藏）：
 * - `callsTruncated > 0` 或 `totalCalls !== calls.length` → 账本不完整，保留父记录；
 * - 有失败子项但其 requestId 不在 `errorRequestIds` 里 → 说明它没被单独记成诊断，
 *   父记录是唯一线索，保留；
 * - `failure.kind !== 'exception'` → 这是 run_code **自身**的失败（超时 / 预算耗尽 /
 *   审批中断），与子调用无关，必须保留。
 */
function hasRecordedCodeRunFailures(
  output: unknown,
  requestId: string,
  errorRequestIds: ReadonlySet<string>,
): boolean {
  if (!output || typeof output !== 'object') return false;
  const record = output as Record<string, unknown>;
  if (!Array.isArray(record['calls'])) return false;
  // 只有「代码被异常中断」才是子调用失败向上传播的形态；其余（timeout / budget /
  // aborted）是 run_code 自己的问题，父记录不可删。
  const failure = record['failure'];
  if (failure === null || typeof failure !== 'object') return false;
  if ((failure as Record<string, unknown>)['kind'] !== 'exception') return false;

  const calls = record['calls'] as readonly unknown[];
  // 审计接口可能截断子调用账本；未展示的子项也可能失败。
  const truncated = record['callsTruncated'];
  if (typeof truncated === 'number' && truncated > 0) return false;
  const totalCalls = record['totalCalls'];
  if (typeof totalCalls === 'number' && totalCalls !== calls.length) return false;

  let hasFailure = false;
  for (const [index, call] of calls.entries()) {
    if (call && typeof call === 'object' && (call as Record<string, unknown>)['isError'] === true) {
      if (!errorRequestIds.has(`${requestId}:code:${index}`)) return false;
      hasFailure = true;
    }
  }
  return hasFailure;
}

/**
 * 统计待排查问题。
 *
 * 「直接相加」会系统性虚高：诊断记录筛 `is_error = 1`，而错误日志是同一张表
 * 不过滤 `is_error`、再按 `is_error` 标成 `level: 'error'`，因此后者是前者的
 * 超集。2026-10-15 的一份排障包里 19 条诊断 + 8 条错误日志报成「27 项」，
 * 其中 7 条 requestId 与诊断记录逐字相同。
 */
export function summarizeIssues(input: {
  diagnostics: readonly SettingsDiagnosticRecord[];
  errorLogs: readonly SettingsDevLogRecord[];
  workers: readonly WorkerEntry[];
}): IssueCountSummary {
  // 身份 → 性质。用 Map 而非 Set，是为了让分类与去重共用同一份「保留哪些条目」的事实，
  // 避免两套判定漂移出「分类之和 ≠ 合计」。
  const categoriesByIdentity = new Map<string, IssueCategory>();
  const bareCategories: IssueCategory[] = [];

  for (const diagnostic of input.diagnostics) {
    const identity = issueIdentity(diagnostic);
    const category = classifyIssue(diagnostic);
    if (identity === null) bareCategories.push(category);
    else categoriesByIdentity.set(identity, category);
  }

  let duplicatedLogs = 0;
  for (const log of input.errorLogs) {
    const identity = issueIdentity(log);
    if (identity === null) {
      bareCategories.push(classifyIssue(log));
      continue;
    }
    if (categoriesByIdentity.has(identity)) duplicatedLogs += 1;
    else categoriesByIdentity.set(identity, classifyIssue(log));
  }

  const errors = [
    ...input.diagnostics.filter((record) => record.severity === 'error'),
    ...input.errorLogs.filter((record) => record.level === 'error'),
  ];
  const errorRequestIds = new Set(
    errors.map((record) => record.requestId?.trim()).filter((id) => id !== undefined),
  );
  // 包装层错误：`batch` 与 `run_code` 的子调用失败会各自独立成一条诊断，
  // 父记录只是转述同一句话。两边的账本字段与子调用 requestId 前缀不同，
  // 判据各自实现；共同点是「同一 requestId 只要有一条记录判『保留』就不能删」。
  const wrapperDroppable = new Set<string>();
  const wrapperRetained = new Set<string>();
  for (const record of errors) {
    const tool = 'filePath' in record ? (record.toolName ?? record.filePath) : record.source;
    const requestId = record.requestId?.trim();
    if (!requestId) continue;
    const explainedByChildren =
      tool === 'batch'
        ? hasRecordedBatchFailures(record.output, requestId, errorRequestIds)
        : tool === 'run_code'
          ? hasRecordedCodeRunFailures(record.output, requestId, errorRequestIds)
          : null;
    if (explainedByChildren === null) continue;
    if (explainedByChildren) wrapperDroppable.add(requestId);
    else wrapperRetained.add(requestId);
  }
  for (const requestId of wrapperDroppable) {
    if (!wrapperRetained.has(requestId)) categoriesByIdentity.delete(`request:${requestId}`);
  }

  const errorWorkers = input.workers.filter((worker) => worker.status === 'error').length;
  const breakdown: IssueBreakdown = {
    other: errorWorkers,
    toolGuard: 0,
    benignExit: 0,
    transport: 0,
    capabilityUnavailable: 0,
    expectedRejection: 0,
    userAbort: 0,
    concurrencyGuard: 0,
  };
  for (const category of [...categoriesByIdentity.values(), ...bareCategories]) {
    breakdown[toBreakdownKey(category)] += 1;
  }

  return {
    total: categoriesByIdentity.size + bareCategories.length + errorWorkers,
    duplicatedLogs,
    breakdown,
  };
}

/**
 * 构建「排障上下文」Markdown：一次性汇总环境信息、数据源状态、全部诊断记录、
 * 全部错误日志与 Worker 异常，便于直接粘贴给 AI 或同事排查。
 *
 * 诊断与日志的 `input` / `output` 会先经 `redactSecrets` 脱敏（密钥名、headers
 * 子树、带凭据的 URL），网关地址经 `redactUrl` 处理——排障包会被外发，不得携带凭据。
 *
 * 纯函数（无 React / 无 IO），单测覆盖格式稳定性。
 */
export function buildTroubleshootBundleMarkdown(input: TroubleshootBundleInput): string {
  const errorWorkers = input.workers.filter((worker) => worker.status === 'error');
  const failedSources = (
    Object.entries(input.sourceStates) as Array<[DevtoolsSourceKey, DevtoolsSourceState]>
  ).filter(([, source]) => source.status === 'error' && source.error);
  const issueSummary = summarizeIssues({
    diagnostics: input.diagnostics,
    errorLogs: input.errorLogs,
    workers: input.workers,
  });

  const lines: string[] = [
    '# OpenAWork 排障上下文',
    '',
    `- 生成时间：${input.generatedAt}`,
    `- 应用版本：${input.appVersion}（构建版本 ${input.buildVersion}）`,
    `- 构建时间：${input.buildTime}`,
    `- Git：${input.gitBranch} @ ${input.gitHash}`,
    `- 平台：${input.platform}`,
    `- 网关地址：${redactUrl(input.gatewayUrl)}`,
    `- User-Agent：${input.userAgent}`,
    '',
    '## 概览',
    '',
    `- 诊断记录：${input.diagnostics.length} 条`,
    `- 错误日志：${input.errorLogs.length} 条${
      issueSummary.duplicatedLogs > 0
        ? `（其中 ${issueSummary.duplicatedLogs} 条与诊断记录指向同一事件）`
        : ''
    }`,
    `- Worker 异常：${errorWorkers.length} 个`,
    `- 异常数据源：${failedSources.length} 个`,
    `- **待排查问题合计：${issueSummary.total} 项**${
      issueSummary.duplicatedLogs > 0 ? '（已按 requestId 跨数据源去重）' : ''
    }`,
    ...buildIssueBreakdownLines(issueSummary.breakdown),
    '',
    '## 数据源状态',
    '',
    '| 数据源 | 状态 | 说明 | 错误 |',
    '| --- | --- | --- | --- |',
  ];

  const sourceEntries = Object.entries(input.sourceStates) as Array<
    [DevtoolsSourceKey, DevtoolsSourceState]
  >;
  for (const [, source] of sourceEntries) {
    lines.push(
      `| ${tableCell(source.label)} | ${SOURCE_STATUS_LABELS[source.status]} | ${tableCell(source.detail)} | ${tableCell(source.error ?? '-')} |`,
    );
  }

  lines.push('', `## 诊断记录（${input.diagnostics.length} 条）`, '');

  if (input.diagnostics.length === 0) {
    lines.push('（无）', '');
  } else {
    input.diagnostics.forEach((diagnostic, index) => {
      const category = classifyIssue(diagnostic);
      lines.push(
        `### ${index + 1}. ${diagnostic.message}`,
        '',
        `- 严重级别：${diagnostic.severity}`,
        // `other` 就是「没判出来」，写出来只是噪音；有归因才补这一行。
        ...(category === 'other' ? [] : [`- 性质：${ISSUE_CATEGORY_LABELS[category]}`]),
        `- 工具：${diagnostic.toolName ?? '-'}`,
        `- 文件：${diagnostic.filePath}`,
        `- 请求 ID：${diagnostic.requestId ?? '-'}`,
        `- 会话：${diagnostic.sessionId ?? '-'}`,
        `- 耗时：${typeof diagnostic.durationMs === 'number' ? `${diagnostic.durationMs}ms` : '-'}`,
        `- 时间：${diagnostic.createdAt ?? '-'}`,
        '',
        '输入：',
        '',
        codeBlock(redactSecrets(diagnostic.input)),
        '',
        '输出 / 错误：',
        '',
        codeBlock(redactSecrets(diagnostic.output)),
        '',
      );
    });
  }

  lines.push('', `## 错误日志（${input.errorLogs.length} 条）`, '');

  if (input.errorLogs.length === 0) {
    lines.push('（无）', '');
  } else {
    input.errorLogs.forEach((log, index) => {
      const category = classifyIssue(log);
      lines.push(
        `### ${index + 1}. ${log.message}`,
        '',
        // 与诊断明细同口径：`ISSUE_CATEGORY_LABELS` 的约定是概览与明细都要标，
        // 漏掉这一处会让「客户端主动断开 / 网络超时」在明细里完全看不出归属——
        // 读者只能回头数概览，还不知道对应哪一条。
        ...(category === 'other' ? [] : [`- 性质：${ISSUE_CATEGORY_LABELS[category]}`]),
        `- 来源：${log.source ?? 'settings'}`,
        `- 请求 ID：${log.requestId ?? '-'}`,
        `- 会话：${log.sessionId ?? '-'}`,
        `- 耗时：${typeof log.durationMs === 'number' ? `${log.durationMs}ms` : '-'}`,
        `- 时间：${formatLogTimestamp(log)}`,
        '',
        '输入：',
        '',
        codeBlock(redactSecrets(log.input)),
        '',
        '输出：',
        '',
        codeBlock(redactSecrets(log.output)),
        '',
      );
    });
  }

  lines.push('', `## Worker 异常（${errorWorkers.length} 个）`, '');

  if (errorWorkers.length === 0) {
    lines.push('（无）', '');
  } else {
    errorWorkers.forEach((worker, index) => {
      lines.push(
        `### ${index + 1}. ${worker.name}`,
        '',
        `- ID：${worker.id}`,
        `- 状态：${worker.status}`,
        `- 模式：${worker.mode ?? 'unknown'}`,
        `- 端点：${worker.endpoint ?? '未配置端点'}`,
        '',
      );
    });
  }

  return lines.join('\n').trimEnd() + '\n';
}
