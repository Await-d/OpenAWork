import { summarizeCallPreview } from '@openAwork/shared';

import type { MobileRunCodeCall } from '../chat/chat-message-content';

/**
 * `run_code` 卡片的**展示模型**（纯函数，零渲染依赖）。
 *
 * 把「根据网关输出决定显示什么」从「怎么画」里拆出来，理由有两个：
 *
 * 1. `apps/mobile` 没有组件测试基础设施（现有测试全是纯函数），为一张卡片引入
 *    `react-test-renderer` 之类的依赖会动 `package.json` / `bun.lock` ——
 *    这两个文件在任何多人并行的仓库里都是最容易被同时改的东西。
 * 2. 展示决策本身才是容易错的地方：失败该不该标红、结论取哪个字段、
 *    截断与降级要不要提示。这些判断与 React Native 无关，抽出来就能直接钉死。
 *
 * 卡片组件只剩「把字段放进 View/Text」，样式问题才需要人工看。
 *
 * ## 与 Web 端的关系
 *
 * 判据（失败归类、截断提示、`{ error }` 信封、原始输出兜底、读/写/命令归类）
 * 必须与 `apps/web/src/components/chat/tool-call/cards/run-code/` 同口径。
 * 两端各有独立的展示模型（移动端不能 import Web 的组件目录），因此**改一处必须
 * 同步另一处**——否则同一份 `run_code` 在桌面端与手机端会给出不同的结论。
 */

export const RUN_CODE_FAILURE_LABELS: Record<string, string> = {
  exception: '执行异常',
  timeout: '执行超时',
  'pending-approval': '等待审批',
  'call-limit': '子调用次数超限',
  'blocked-tool': '调用了禁止的工具',
  'invalid-output': '返回值无法序列化',
  'replay-divergence': '重放不一致，副作用可能重复',
};

/**
 * 子调用的语义类别（只用于可视化分组）。
 *
 * 与 Web 端 `insights.ts` 的集合逐条对应。按**工具名**粗分，不做动作级判定
 * （`skill_manage` 的 list 与 install 都算 write）——精确判定属于权限层，
 * 展示层重造一遍只会与权限层漂移。
 */
export type RunCodeCallKind = 'read' | 'write' | 'bash' | 'other';

export const RUN_CODE_KIND_LABELS: Record<RunCodeCallKind, string> = {
  read: '读',
  write: '写',
  bash: '命令',
  other: '其它',
};

const READ_TOOL_NAMES = new Set([
  'glob',
  'grep',
  'read',
  'list',
  'codesearch',
  'webfetch',
  'websearch',
  'look_at',
  'extract_media_info',
  'repo_overview',
  'permission_get',
  'session_info',
  'session_list',
  'session_read',
  'session_search',
  'tool_search',
  'tool_invoke',
  'mcp_call',
  'mcp_list_tools',
  'skill_mcp',
]);

const WRITE_TOOL_NAMES = new Set([
  'write',
  'edit',
  'patch',
  'multi_edit',
  'workspace_create_directory',
  'workspace_review_revert',
  'session_move',
  'session_rename',
  'memory_manage',
  'agent_manage',
  'schedule_manage',
  'mcp_manage_servers',
  'skill_manage',
  'plugin_manage',
  'team_workspace_manage',
]);

const BASH_TOOL_NAMES = new Set([
  'bash',
  'run_bash_in_background',
  'bash_output',
  'bash_kill',
  'interactive_bash',
]);

/** 工具名 → 语义类别。`codegraph_*` / `lsp_*` 前缀归「读」（它们是查询类能力）。 */
export function classifyRunCodeTool(tool: string): RunCodeCallKind {
  if (READ_TOOL_NAMES.has(tool)) return 'read';
  if (WRITE_TOOL_NAMES.has(tool)) return 'write';
  if (BASH_TOOL_NAMES.has(tool)) return 'bash';
  if (tool.startsWith('codegraph_') || tool.startsWith('lsp_')) return 'read';
  return 'other';
}

/** 单条子调用在卡片里的形状。 */
export interface RunCodeCallRow {
  /**
   * 该子调用在网关 `calls[]` 里的**原始下标**。
   *
   * 落盘文件名用的就是这个下标（见 `sub-call-output-spill`），所以不能改用
   * 「过滤后的行号」—— 一旦某条脏数据被跳过，行号就会整体前移，取到别人的全文。
   */
  index: number;
  tool: string;
  /** 原始状态词（`completed` / `error` / …），用于着色与图标。 */
  status: string;
  /** 已中文化：完成 / 失败 / 跳过 / 执行中。 */
  statusLabel: string;
  /** 是否失败（`status === 'error'` 或明细自带 `isError`）。 */
  isError: boolean;
  /** 语义类别，用于概览的读/写/命令计数。 */
  kind: RunCodeCallKind;
  preview: string;
  /**
   * 行内可读摘要（转义已还原）。
   *
   * `preview` 是网关给的**输出前 300 字符**，对 `edit` / `write` 就是一段被砍断的
   * JSON，里面的 `\n` 是字面转义、不是真换行 —— 直接铺出去会把整段代码压成一行。
   * 解码与摘要逻辑与 Web 端**共用** `@openAwork/shared` 的同名函数，避免两端漂移。
   */
  previewInline: string;
  /** 展开正文（转义已还原，可能是多行）。 */
  previewExpanded: string;
  durationMs?: number;
  /** 审批重放时复用了上次结果、本次未真正执行。 */
  resumed: boolean;
}

/** 概览里的一枚 chip。 */
export interface RunCodeInsightChip {
  label: string;
  count: number;
  /** 语义类别；`failed` / `muted` 是两种非类别色档。 */
  tone: RunCodeCallKind | 'failed' | 'muted';
}

export interface RunCodeDisplay {
  /** 头部：子调用次数 + 失败归类。 */
  headerMeta: string;
  resultText: string;
  /**
   * 结论为空（脚本跑完但没 `return`）。
   *
   * 必须单独标出来：一片空白会被读成「还没跑完」，而实际上它已经结束了。
   * **解析失败不算空结论**——那种情况看 `rawOutputText`。
   */
  resultEmpty: boolean;
  /** 结论首行摘要（折叠态与其他地方引用）。 */
  resultSummary: string;
  /** 结论是否长到建议折叠（超过 12 行或 600 字符）。 */
  resultLong: boolean;
  /**
   * 结论体量（「1.2k 字符」）；结论为空时为空串。
   *
   * 它回答「这份结论要不要展开看」——比行数更直观，且与 Web 端的 chip 同口径。
   */
  resultSizeLabel: string;
  /**
   * 解析失败时的原始输出全文；能解析时为空串。
   *
   * 只有这一种情况允许把整份报文铺出来。「跑完了但没 return」不是解析失败，
   * 把它铺成 JSON 正是最刺眼的那一坨。
   */
  rawOutputText: string;
  /** 输出是 JSON 字符串、已被解析（跨端/旧数据常见）。 */
  parsedFromString: boolean;
  /** 执行概览 chips（读/写/命令 + 失败 + 结论体量）。 */
  insightChips: RunCodeInsightChip[];
  failureKindLabel: string;
  /** 失败说明正文；必须常驻，它才是「该怎么办」的来源。 */
  failureMessage: string;
  code: string;
  failed: boolean;
  calls: RunCodeCallRow[];
  logs: string[];
  /**
   * 截断提示；空串表示没有截断。
   *
   * **必须存在**：截断而不提示，用户会以为看到的是全部内容，
   * 从而基于残缺信息下结论 —— 这比不显示更糟。
   */
  truncatedNotice: string;
  /** 降级提示（有子调用因审批重放未重新执行，结论基于预览）；空串表示无降级。 */
  degradedNotice: string;
}

const STATUS_LABELS: Record<string, string> = {
  completed: '完成',
  error: '失败',
  skipped: '跳过',
  running: '执行中',
  pending: '等待审批',
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * 结论序列化：字符串原样，对象缩进 JSON，空值不显示。
 */
export function formatRunCodeResult(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    // 循环引用 / BigInt 之类：给一句可读的说明，不要 String(value) ——
    // 对普通对象它会得到 [object Object]，等于显示一句无信息量的废话。
    return typeof value === 'bigint' ? `${value}n` : '（结论无法序列化，已省略）';
  }
}

/** 结论体量文案：与 Web 端 `formatResultSize` 同口径。 */
export function formatResultSize(text: string): string {
  if (text.length === 0) return '';
  if (text.length < 1000) return `${text.length} 字符`;
  const k = text.length / 1000;
  return `${k >= 10 ? Math.round(k) : k.toFixed(1)}k 字符`;
}

/**
 * 把 `output` 归一成结构化记录。
 *
 * 三种入参都要能处理，因为同一份数据在不同路径上形状不同：
 * - **对象**：正常情况（网关投影后的 part 内容）；
 * - **JSON 字符串**：历史数据 / 二次序列化（`JSON.stringify` 了两次）留下的外壳，
 *   不剥壳会让整张卡退化成「原始输出」；
 * - **解析失败**：截断、非 JSON 文本 —— 返回 `rawText`，由卡片原样展示。
 *
 * 注意**不要**因为「解析出来是数组 / 标量」就当成失败：那不是 `run_code` 的 output
 * 形状，但也确实有内容，铺原文比假装空结论诚实。
 */
function resolveRunCodeOutput(output: unknown): {
  data: Record<string, unknown> | undefined;
  rawText: string;
  fromString: boolean;
} {
  if (output === undefined || output === null)
    return { data: undefined, rawText: '', fromString: false };
  if (typeof output === 'object') {
    return { data: asRecord(output), rawText: '', fromString: false };
  }
  if (typeof output !== 'string') return { data: undefined, rawText: '', fromString: false };
  const text = output.trim();
  if (text.length === 0) return { data: undefined, rawText: '', fromString: false };
  try {
    const parsed: unknown = JSON.parse(text);
    const data = asRecord(parsed);
    if (data !== undefined) return { data, rawText: '', fromString: true };
    return { data: undefined, rawText: text, fromString: true };
  } catch {
    return { data: undefined, rawText: text, fromString: false };
  }
}

function collectCallRows(value: unknown): RunCodeCallRow[] {
  if (!Array.isArray(value)) return [];
  const rows: RunCodeCallRow[] = [];
  for (const [index, item] of value.entries()) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const tool = readString(record['tool']);
    if (tool.length === 0) continue;
    const status = readString(record['status']);
    const durationMs = readNumber(record['durationMs']);
    const preview = readString(record['preview']);
    const summary = summarizeCallPreview(preview);
    rows.push({
      index,
      tool,
      status,
      statusLabel: STATUS_LABELS[status] ?? status,
      // 与 Web 端同口径：明细自带 `isError` 也算失败，因为个别路径只标这个。
      isError: status === 'error' || record['isError'] === true,
      kind: classifyRunCodeTool(tool),
      preview,
      previewInline: summary.inline,
      previewExpanded: summary.expanded,
      ...(durationMs === undefined ? {} : { durationMs }),
      resumed: record['resumed'] === true,
    });
  }
  return rows;
}

function collectLogs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

/** 首行非空文本；没有时返回空串。 */
function firstNonEmptyLine(text: string): string {
  return (
    text
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ''
  );
}

/**
 * 截断提示。
 *
 * 两个计数器分开说：日志被裁与明细被裁是两件不同的事，
 * 合成一句「部分内容已省略」会让人无法判断到底缺了什么。
 */
function buildTruncatedNotice(input: { logsTruncated: number; callsTruncated: number }): string {
  const parts: string[] = [];
  if (input.logsTruncated > 0) parts.push(`${input.logsTruncated} 条日志`);
  if (input.callsTruncated > 0) parts.push(`${input.callsTruncated} 条子调用明细`);
  if (parts.length === 0) return '';
  return `还有 ${parts.join('、')}未显示（已达单次展示上限），结论不受影响。`;
}

/**
 * 概览 chips。
 *
 * 顺序固定为「读 / 写 / 命令 / 其它 → 失败 → 结论体量」，只输出有内容的项：
 * 手机上多一枚 `其它 0` 就少一行正文，而零计数不携带任何信息。
 */
function buildInsightChips(input: {
  calls: readonly RunCodeCallRow[];
  errorCount: number;
  resultSizeLabel: string;
}): RunCodeInsightChip[] {
  const chips: RunCodeInsightChip[] = [];
  const kinds: RunCodeCallKind[] = ['read', 'write', 'bash', 'other'];
  for (const kind of kinds) {
    const count = input.calls.filter((row) => row.kind === kind).length;
    if (count === 0) continue;
    chips.push({ label: RUN_CODE_KIND_LABELS[kind], count, tone: kind });
  }
  if (input.errorCount > 0) {
    chips.push({ label: '失败', count: input.errorCount, tone: 'failed' });
  }
  if (input.resultSizeLabel.length > 0) {
    chips.push({ label: '结论', count: 0, tone: 'muted' });
  }
  return chips;
}

export function describeRunCodeCall(call: MobileRunCodeCall): RunCodeDisplay {
  const resolved = resolveRunCodeOutput(call.output);
  const output = resolved.data;
  const failure = asRecord(output?.['failure']);

  const failureKind = readString(failure?.['kind']);
  const failureKindLabel =
    failureKind.length === 0 ? '' : (RUN_CODE_FAILURE_LABELS[failureKind] ?? failureKind);
  const failureMessage = readString(failure?.['message']);

  const calls = collectCallRows(output?.['calls']);
  const errorCount = calls.filter((row) => row.isError).length;
  const totalCalls = readNumber(output?.['totalCalls']) ?? calls.length;
  // 明细被封顶时头部必须显示**真实总数**：否则「3 次」配 200 行，两处自相矛盾。
  const displayCount = Math.max(totalCalls, calls.length);

  const headerMeta = [
    displayCount > 0 ? `${displayCount} 次子调用` : '无子调用',
    errorCount > 0 ? `${errorCount} 失败` : '',
    failureKindLabel,
  ]
    .filter((item) => item.length > 0)
    .join(' · ');

  const degradedCalls = readNumber(output?.['degradedCalls']) ?? 0;
  const resultText = formatRunCodeResult(output?.['result']);
  const resultSizeLabel = formatResultSize(resultText);

  return {
    headerMeta,
    resultText,
    resultEmpty: resultText.trim().length === 0,
    resultSummary: firstNonEmptyLine(resultText),
    resultLong: resultText.split('\n').length > 12 || resultText.length > 600,
    resultSizeLabel,
    rawOutputText: resolved.rawText,
    parsedFromString: resolved.fromString,
    insightChips: buildInsightChips({ calls, errorCount, resultSizeLabel }),
    failureKindLabel,
    failureMessage,
    code: readString(call.input['code']),
    // 网关的 `ok === false` 与工具级 `isError` 任一成立都算失败：
    // 只看其中一个会让「脚本跑完但结论被判失败」显示成成功。
    failed: output?.['ok'] === false || call.isError,
    calls,
    logs: collectLogs(output?.['logs']),
    truncatedNotice: buildTruncatedNotice({
      logsTruncated: readNumber(output?.['logsTruncated']) ?? 0,
      callsTruncated: readNumber(output?.['callsTruncated']) ?? 0,
    }),
    degradedNotice:
      degradedCalls > 0
        ? `有 ${degradedCalls} 次子调用因审批重放未重新执行，结论可能基于截断后的预览。`
        : '',
  };
}
