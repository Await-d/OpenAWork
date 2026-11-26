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
 * 41 项中有 39 项是「模型参数被守卫拦下」「用户按了中止」「网络对端断开」，
 * 真正的产品缺陷（2 项）被淹掉。分类不改合计口径，只是把可判定的噪音
 * 单独标出，让读者先看 `other`。
 */
export type IssueCategory = 'user-abort' | 'tool-guard' | 'benign-exit' | 'transport' | 'other';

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
  /** 用户主动中止。 */
  userAbort: number;
}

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
 * 「可忽略」。`Edit #` 覆盖 `edit` / `multi_edit` 的逐条校验失败
 * （oldString 不存在、newString 与原文相同）。
 */
const TOOL_GUARD_MESSAGE_PREFIXES: readonly string[] = [
  'You must read file',
  'Edit #',
  'Command substitution',
  'Backtick command substitution',
  'Workdir is outside current session workspace',
  '目标路径超出当前工作区范围',
  'sudo is not allowed',
];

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

  // 退出码语义正常的退出，必须在传输标记之前判：`grep ': EOF'` 这类命令的
  // 自身输出会命中 `TRANSPORT_OUTPUT_MARKERS`，若先跑错误标记就会被错归成
  // 网络中断。`benignExit` 来自命令与退出码本身，是更强的结构信号。
  if (readOutputFlag(record.output, 'benignExit')) return 'benign-exit';

  if (TOOL_GUARD_MESSAGE_PREFIXES.some((prefix) => record.message.startsWith(prefix))) {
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
    breakdown.toolGuard + breakdown.benignExit + breakdown.transport + breakdown.userAbort;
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
  if (breakdown.userAbort > 0) {
    lines.push(`  - 用户主动中止：${breakdown.userAbort} 项`);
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
  const batchWrappers = new Set<string>();
  const retainedBatches = new Set<string>();
  for (const record of errors) {
    const tool = 'filePath' in record ? (record.toolName ?? record.filePath) : record.source;
    const requestId = record.requestId?.trim();
    if (tool !== 'batch' || !requestId) continue;
    if (hasRecordedBatchFailures(record.output, requestId, errorRequestIds)) {
      batchWrappers.add(requestId);
    } else {
      retainedBatches.add(requestId);
    }
  }
  for (const requestId of batchWrappers) {
    if (!retainedBatches.has(requestId)) categoriesByIdentity.delete(`request:${requestId}`);
  }

  const errorWorkers = input.workers.filter((worker) => worker.status === 'error').length;
  const breakdown: IssueBreakdown = {
    other: errorWorkers,
    toolGuard: 0,
    benignExit: 0,
    transport: 0,
    userAbort: 0,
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
      lines.push(
        `### ${index + 1}. ${diagnostic.message}`,
        '',
        `- 严重级别：${diagnostic.severity}`,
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
      lines.push(
        `### ${index + 1}. ${log.message}`,
        '',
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
