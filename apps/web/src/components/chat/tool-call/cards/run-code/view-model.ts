/**
 * `run_code`（PTC）卡片的展示模型。
 *
 * ## 为什么要有这一层
 *
 * 卡片原先在组件体里内联了全部判定：解析 output、挑 calls、算耗时、判结论形态。
 * 那些判定恰恰是最容易错、也最需要被钉死的地方（结论为空 / 形态是对象 / 只有部分
 * 子调用有耗时 / 日志被截断），而它们一旦混在 JSX 里就只能靠 DOM 断言间接覆盖。
 *
 * 本模块是**纯函数、零 JSX、零 React**：输入网关的 `output` 与工具入参，输出一份
 * 「该显示什么」。组件只剩「怎么画」。
 *
 * ## 一条核心口径：结论的「形态」决定渲染方式
 *
 * `result` 是模型 `return` 的任意值。同一个字段可能是：
 * - 对象 / 数组（最常见）→ 纯 `<pre>` 会糊成一面 JSON 墙，需要结构化视图；
 * - 一段 markdown 报告 → 需要按 markdown 渲染；
 * - 一段普通文本 / 日志片段 → **必须**按纯文本渲染（markdown 会吞掉空白与换行）；
 * - `null` / 缺失 → 这是「模型没给结论」，必须显式说出来，而不是留一片空白。
 *
 * 因此 `result.kind` 是判别联合的判别位，调用方不允许自己再猜。
 */

import { formatElapsed } from '../../shared/format.js';
import { buildResultContext } from './result-context.js';
import { looksLikeDiff } from './result-shape.js';
import {
  formatResultSize,
  groupCallsByTool,
  isCallFailure,
  summarizeCallKinds,
  type RunCodeCallKind,
  type RunCodeToolGroup,
} from './insights.js';
import {
  parseRunCodeOutput,
  repairTruncatedJson,
  unwrapJsonStringLiteral,
  type RunCodeOutputLike,
} from './output-parse.js';

// 解析层独立成模块后，既有导入路径保持不变（`view-model` 仍是卡片的唯一入口）。
export { parseRunCodeOutput };
export type { ParsedRunCodeOutput, RunCodeOutputLike } from './output-parse.js';

/** 单条子调用（落库形态）。 */
export interface RunCodeCallLike {
  tool?: unknown;
  status?: unknown;
  isError?: unknown;
  preview?: unknown;
  durationMs?: unknown;
  resumed?: unknown;
}

/** 结论的渲染形态。 */
export type RunCodeResultKind = 'empty' | 'text' | 'markdown' | 'json';

/** 子调用行（已归一化，`index` 是落盘全文的键）。 */
export interface RunCodeCallRow {
  /** 在网关 `calls[]` 里的**原始下标**：全文落盘文件名用的就是它。 */
  index: number;
  tool: string;
  /** 原始状态值（`completed` / `error` / `skipped` / `pending` / `running`）。 */
  status: string;
  /** 中文化后的状态。 */
  statusLabel: string;
  isError: boolean;
  preview: string;
  durationMs?: number;
  /** 审批重放复用了上次结果、本次未真正执行。 */
  resumed: boolean;
}

/** 耗时时间线的一段。 */
export interface RunCodeTimelineSegment {
  index: number;
  tool: string;
  status: string;
  statusLabel: string;
  durationMs: number;
  /** 占总耗时的比例（0~1）。总耗时为 0 时统一为 0。 */
  ratio: number;
}

/** 运行中进度（只来自 `_batchProgress`）。 */
export interface RunCodeProgress {
  completed: number;
  total: number;
}

export interface RunCodeResultView {
  kind: RunCodeResultKind;
  /** 纯文本形态的正文 / JSON 形态的序列化文本（用于复制与 `<pre>` 兜底）。 */
  text: string;
  /** `kind === 'json'` 时的已解析值。 */
  value?: unknown;
  /** 折叠态一行摘要；空串表示没有可摘要的内容。 */
  summary: string;
  /**
   * 纯文本结论其实是 unified diff（交给 diff 视图渲染）。
   *
   * 单独立一个布尔而不是加一个 `kind`：`kind` 描述「用什么渲染器」，而 diff 是
   * **文本内容的语义**——它仍然是纯文本，只是碰巧能被 diff 视图画得更好。
   * 加 `kind` 会让所有按 `kind` 分支的既有调用点都要多一个分支。
   */
  diff: boolean;
  /**
   * 这份结论是**补闭合修出来的**：结构可读，但尾部字段物理缺失。
   *
   * 与 `RunCodeViewModel.recoveredFromTruncation`（整个 output 被截断）不是一回事：
   * 那个是「报文外壳断了」，这个是「结论本身断了」。两者都出现时两个提示都要给。
   */
  recovered?: boolean;
}

export interface RunCodeViewModel {
  failed: boolean;
  /** 失败归属的中文标签；空串表示没有 failure 字段。 */
  failureKindLabel: string;
  /** 失败说明正文；空串表示没有。 */
  failureMessage: string;
  /** 失败结论的原文（交给结构化失败卡二次解析）；空串表示没东西可解析。 */
  failureCandidate: string;
  calls: RunCodeCallRow[];
  /** 子调用的真实总数（明细被封顶时大于 `calls.length`）。 */
  totalCalls: number;
  errorCount: number;
  /** 停在等待用户批准的子调用数（**不计入** `errorCount`）。 */
  pendingCount: number;
  /** 本次执行整体停在等待批准（决定卡片走「等待」而不是「失败」呈现）。 */
  pendingApproval: boolean;
  /** 等待批准的子工具名（去重，用于提示文案）。 */
  pendingTools: string[];
  resumedCount: number;
  /** 明细被封顶省略的条数。 */
  callsTruncated: number;
  /** 因审批重放未重新执行、结论基于预览的调用数。 */
  degradedCalls: number;
  logs: string[];
  logsTruncated: number;
  code: string;
  result: RunCodeResultView;
  progress: RunCodeProgress | null;
  /** 头部右侧的一行元信息。 */
  headerMeta: string;
  timeline: RunCodeTimelineSegment[];
  /** 时间线总耗时（各子调用耗时之和）。 */
  timelineTotalMs: number;
  /** 工具级耗时兜底（纯计算场景没有子调用耗时）。 */
  elapsedMs: number;
  /**
   * 解析失败时的原始文本。
   *
   * **只在解析失败时非空**——「跑完了但没 return」不是失败，不能因此把整份
   * output 报文铺出来（旧实现正是这么做的）。
   */
  rawOutputText: string;
  /** output 靠截断修复救回来：字段可能缺失，展示层必须提示「内容不完整」。 */
  recoveredFromTruncation: boolean;
  /**
   * 结论本身被补闭合修复过（出口已修 / 前端兼修）：必须提示「尾部可能缺失」。
   *
   * 出口（`/recovery` 的 `slimRunCodeResult`）修好时会写 `resultRecovered`；
   * 老数据与绕过出口的读取路径没有该字段，由前端原地再修一次（见 `buildRunCodeResultView`）。
   */
  resultRecovered: boolean;
  /** 结论体量文案；空串表示没有结论。 */
  resultSizeLabel: string;
  /**
   * 结论被网关裁剪时的**原始**字符数（0 = 未裁剪）。
   *
   * 非 0 时卡片必须给「加载完整结论」入口：网关把完整序列化串落盘了
   * （`GET /sessions/:id/sub-call-results/:toolCallId`），否则用户只能看到
   * 20 000 字符的头部 + 一句提示，却无从判断后面还有什么。
   */
  resultTruncatedChars: number;

  /**
   * 结论区的「这次执行」说明（跑了什么工具、带什么参数、结论有哪些字段）。
   * 空串表示无从说明，不渲染这一行。
   *
   * 存在的理由见 `result-context.ts` 的模块注释：结论只有值、没有主语时，用户
   * 读不出「19」是什么的单位。
   */
  resultContext: string;
  /** 按工具聚合（分布条与筛选 chips 的数据源）。 */
  toolGroups: RunCodeToolGroup[];
  /** 按读 / 写 / 命令 / 其它归类后的计数（概览 chips 的数据源）。 */
  kindCounts: Array<{ kind: RunCodeCallKind; count: number }>;
}

/**
 * 失败归属的中文标签。
 *
 * 七个 kind 的动作含义完全不同（重试 / 改代码 / 等审批 / 拆顶层 / 修返回值的序列化），
 * 统一显示「执行失败」等于把这层信息丢掉。
 */
export const RUN_CODE_FAILURE_KIND_LABELS: Record<string, string> = {
  exception: '代码抛错',
  timeout: '超时',
  'pending-approval': '等待审批',
  'call-limit': '子调用次数用尽',
  'blocked-tool': '调用了禁止的工具',
  // 这条必须说得直白：它意味着文件或命令可能已经被执行了第二次。
  'replay-divergence': '重放不一致，副作用可能重复',
  'invalid-output': '返回值无法序列化',
};

const CALL_STATUS_LABELS: Record<string, string> = {
  running: '进行中',
  completed: '完成',
  error: '失败',
  failed: '失败',
  skipped: '跳过',
  pending: '待审批',
  // 预算/中止时仍在执行的子调用：结果未知，副作用可能已经发生（不是普通失败）。
  aborted: '中止',
};

/** 折叠态摘要 / 头部副标题的字符上限。 */
export const RUN_CODE_SUMMARY_MAX_CHARS = 80;

function readString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function toCalls(value: unknown): RunCodeCallLike[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is RunCodeCallLike => !!entry && typeof entry === 'object');
}

function toLogs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

/** 结论序列化：字符串原样，其余 JSON 美化。空值返回空串（由 empty 分支接管）。 */
export function serializeRunCodeResult(result: unknown): string {
  if (result === undefined || result === null) return '';
  if (typeof result === 'string') return result;
  try {
    return JSON.stringify(result, null, 2) ?? '';
  } catch {
    // BigInt / 循环引用：给一句可读说明，不要 String(value) ——
    // 对普通对象它会得到 `[object Object]`，等于显示一句无信息量的废话。
    return typeof result === 'bigint' ? `${result}n` : '[返回值无法展示]';
  }
}

/**
 * 判断一段文本是否**值得**按 markdown 渲染。
 *
 * 判据刻意保守：宁可把 markdown 当纯文本显示（多看到几个 `**`），也不要把普通
 * 日志当 markdown 渲染——后者会吞掉换行与空白，把逐行结构毁掉，而工具结论里
 * 日志片段比 markdown 报告常见得多。因此要求「多行 + 至少一个块级标记」。
 */
export function looksLikeMarkdown(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  // 代码围栏是最强的信号：单行 ```js 也说明作者在写 markdown。
  if (trimmed.includes('```')) return true;
  const lines = trimmed.split('\n');
  if (lines.length < 2) return false;
  // 表格：**相邻两行都含竖线**才判。单行 `a | b` 只是文本里有个竖线，
  // 而 markdown 表格的每一行都只有一个竖线（`a | b`），所以不能要求「≥2 个」。
  for (let index = 1; index < lines.length; index += 1) {
    const current = lines[index] ?? '';
    const previous = lines[index - 1] ?? '';
    if (current.includes('|') && previous.includes('|')) return true;
  }
  return lines.some(
    (line) =>
      /^\s{0,3}#{1,6}\s+\S/.test(line) ||
      /^\s{0,3}[-*+]\s+\S/.test(line) ||
      /^\s{0,3}\d+\.\s+\S/.test(line) ||
      /^\s{0,3}>\s+\S/.test(line) ||
      /^\s{0,3}(?:---+|\*\*\*+)\s*$/.test(line),
  );
}

/** 字符串形态的结论是否其实是序列化后的 JSON（模型常 `JSON.stringify` 后 return）。 */
function tryParseJsonText(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    return { ok: false };
  }
}

function clamp(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= max) return oneLine;
  return `${oneLine.slice(0, max - 1)}…`;
}

/** 标量的展示文本（用于摘要）。 */
function summarizeScalar(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  return '';
}

/**
 * JSON 结论的一行摘要。
 *
 * 不能直接取 `JSON.stringify` 的第一行——那必然是 `{` 或 `[`，对折叠态毫无信息量。
 * 对象取前三个键（标量给值，容器给条数），数组给长度与首项。
 */
export function summarizeJsonValue(value: unknown): string {
  if (Array.isArray(value)) {
    const first = summarizeScalar(value[0]);
    return first.length > 0 ? `[${value.length} 项] ${first}` : `[${value.length} 项]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 3);
    if (entries.length === 0) return '{}';
    const parts = entries.map(([key, item]) => {
      const scalar = summarizeScalar(item);
      if (scalar.length > 0) return `${key}: ${scalar}`;
      if (Array.isArray(item)) return `${key}: [${item.length}]`;
      if (item && typeof item === 'object') return `${key}: {…}`;
      return key;
    });
    return `{ ${parts.join(', ')} }`;
  }
  return summarizeScalar(value);
}

/**
 * 结论视图的构造。
 *
 * 顺序不可调换：空 → JSON 文本 → markdown → 纯文本。把「JSON 文本」放在 markdown
 * 之前，是因为 `{"a": 1}` 这种单行内容既不满足 markdown 判据、又确实是结构化数据，
 * 先解析能让它拿到键值视图而不是一坨字符串。
 */
export function buildRunCodeResultView(result: unknown): RunCodeResultView {
  if (result === undefined || result === null) {
    return { kind: 'empty', text: '', summary: '', diff: false };
  }
  if (typeof result === 'string') {
    if (result.trim().length === 0) {
      return { kind: 'empty', text: '', summary: '', diff: false };
    }
    // 先剥「被 stringify 两次」的外壳：`"\"{...}\""` 直接铺出来就是带转义引号的
    // 原始报文，用户读不出任何结构。只剥一层，再往里属于数据本身的问题。
    const unwrapped = unwrapJsonStringLiteral(result);
    if (unwrapped !== undefined && unwrapped.trim().length > 0) {
      const inner = buildRunCodeResultView(unwrapped);
      // 内层形态直接沿用（可能是 JSON / markdown / 文本），但复制文本用剥壳后的。
      return inner.kind === 'empty'
        ? {
            kind: 'text',
            text: unwrapped,
            summary: clamp(firstNonEmptyLine(unwrapped), RUN_CODE_SUMMARY_MAX_CHARS),
            diff: false,
          }
        : inner;
    }
    const parsed = tryParseJsonText(result);
    if (parsed.ok) {
      return {
        kind: 'json',
        text: result,
        value: parsed.value,
        summary: clamp(summarizeJsonValue(parsed.value), RUN_CODE_SUMMARY_MAX_CHARS),
        diff: false,
      };
    }
    // 严格 parse 失败：可能是被**截断**的 JSON（存储层的 `clipResult` 或出口的
    // 瘦身把它切断了）。出口已经会尝试修复并写 `resultRecovered`，但老数据与任何
    // 绕过出口的读取路径拿到的仍是断串 —— 这里必须再修一次。
    //
    // 修不出来就继续往下走（markdown / diff / 纯文本）：单个值就超上限的结论没有
    // 完整字段可截，纯文本才是诚实的展示。
    const repaired = repairTruncatedJson(result);
    if (repaired !== null) {
      return {
        kind: 'json',
        text: serializeRunCodeResult(repaired),
        value: repaired,
        summary: clamp(summarizeJsonValue(repaired), RUN_CODE_SUMMARY_MAX_CHARS),
        diff: false,
        recovered: true,
      };
    }
    // diff 必须排在 markdown 之前：diff 里的 `- 已删除的一行` 会命中 markdown 的
    // 无序列表判据，先判 markdown 会把整份 diff 渲染成一份「列表」，`+` / `-` 的
    // 增删语义随之丢失。
    if (looksLikeDiff(result)) {
      return {
        kind: 'text',
        text: result,
        summary: clamp(firstNonEmptyLine(result), RUN_CODE_SUMMARY_MAX_CHARS),
        diff: true,
      };
    }
    if (looksLikeMarkdown(result)) {
      return {
        kind: 'markdown',
        text: result,
        summary: clamp(firstNonEmptyLine(result), RUN_CODE_SUMMARY_MAX_CHARS),
        diff: false,
      };
    }
    return {
      kind: 'text',
      text: result,
      summary: clamp(firstNonEmptyLine(result), RUN_CODE_SUMMARY_MAX_CHARS),
      diff: false,
    };
  }
  return {
    kind: 'json',
    text: serializeRunCodeResult(result),
    value: result,
    summary: clamp(summarizeJsonValue(result), RUN_CODE_SUMMARY_MAX_CHARS),
    diff: false,
  };
}

function firstNonEmptyLine(text: string): string {
  const line = text
    .split('\n')
    .map((value) => value.trim())
    .find((value) => value.length > 0);
  return line ?? '';
}

/**
 * 失败信封：`{ error: "…" }`。
 *
 * 网关在 `sandboxError` 存在时把 `result` 写成这个形状（见 `sandbox/handlers/code.ts`
 * 的 `resultValue`）。它不是「模型返回的结论」，而是**错误正文**——按 JSON 键值视图
 * 渲染会让用户先读到一个 `error:` 标签再读原因，而失败时他唯一想看的就是原因。
 * 因此失败且命中这个形状时，直接把正文当纯文本结论展示（复制/选择都更顺手）。
 *
 * 只认「单键且值为非空字符串」这一种形态：多键对象可能真的是一份结构化结论，
 * 不能因为里面恰好有个 `error` 字段就把整份结论降级成一句话。
 */
export function readErrorEnvelopeText(result: unknown): string {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return '';
  const entries = Object.entries(result as Record<string, unknown>);
  if (entries.length !== 1) return '';
  const only = entries[0];
  if (!only || only[0] !== 'error') return '';
  return typeof only[1] === 'string' ? only[1].trim() : '';
}

/** 失败归属的原始 kind（判定「是否停在等批准」用，不经过中文映射）。 */
export function readFailureKind(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const kind = (value as { kind?: unknown }).kind;
  return typeof kind === 'string' ? kind : '';
}

/** 失败归属的中文标签（未知 kind 原样展示 —— 吞掉线索比「不干净」糟糕得多）。 */
export function readFailureKindLabel(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const kind = (value as { kind?: unknown }).kind;
  if (typeof kind !== 'string' || kind.length === 0) return '';
  return RUN_CODE_FAILURE_KIND_LABELS[kind] ?? kind;
}

export function readFailureMessage(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  return readString((value as { message?: unknown }).message).trim();
}

/**
 * 取「原始失败文本」（给失败卡做结构化解析）。
 *
 * 优先级：`result.error`（网关把 `sandboxError` 原样塞在这里）→ `failure.message`
 * （两者同源，但旧数据可能只有其一）。
 */
export function readFailureCandidate(result: unknown, failureMessage: string): string {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const error = (result as { error?: unknown }).error;
    if (typeof error === 'string' && error.trim().length > 0) return error;
  }
  return failureMessage;
}

/**
 * 运行中的实时子调用行。
 *
 * 网关在子调用边界发 `tool_progress`，前端把它写回工具的 `input._batchProgress`
 * （与 batch / computer_use 同源，见 `streaming-segments.ts`）。**不读它，卡片在
 * 整个执行期间就只剩「执行中…」**——而网关明明在发进度，长脚本会看起来像卡死。
 */
export function readLiveCalls(progress: unknown): RunCodeCallLike[] {
  if (!progress || typeof progress !== 'object') return [];
  const subTools = (progress as { subTools?: unknown }).subTools;
  if (!Array.isArray(subTools)) return [];
  return subTools
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object')
    .map((entry) => ({
      tool: entry['tool'],
      status: entry['status'],
      isError: entry['isError'],
      // 实时行里内容在 `output`；`partialOutput` 只有 bash 会填。
      preview: entry['output'] ?? entry['partialOutput'],
      durationMs: entry['durationMs'],
    }));
}

/**
 * 运行中进度。
 *
 * 只在「有 totalCount 且还没有最终 output」时有意义：一旦结算，头部改用
 * 「N 次调用」的真实总数（进度条的 completed 会恰好等于 total，纯属噪声）。
 */
export function readProgress(progress: unknown): RunCodeProgress | null {
  if (!progress || typeof progress !== 'object') return null;
  const record = progress as { completedCount?: unknown; totalCount?: unknown };
  const completed = readNumber(record.completedCount);
  const total = readNumber(record.totalCount);
  if (total === undefined || total <= 0) return null;
  return { completed: Math.min(Math.max(completed ?? 0, 0), total), total };
}

function normalizeCalls(raw: RunCodeCallLike[]): RunCodeCallRow[] {
  return raw
    .map((call, index) => {
      const tool = readString(call.tool);
      const status = readString(call.status);
      const isError = call.isError === true || status === 'error' || status === 'failed';
      const durationMs = readNumber(call.durationMs);
      return {
        index,
        tool,
        status: status.length > 0 ? status : 'unknown',
        statusLabel: CALL_STATUS_LABELS[status] ?? (status.length > 0 ? status : '未知'),
        isError,
        preview: readString(call.preview),
        ...(durationMs === undefined ? {} : { durationMs }),
        resumed: call.resumed === true,
      };
    })
    .filter((row) => row.tool.length > 0);
}

/**
 * 时间线。
 *
 * 子调用是**顺序**执行的（batch 才是并发），所以各段耗时可以直接相加得到总耗时，
 * 每一段的宽度就是它在总耗时里的占比——这正是「为什么这次跑得慢」的答案。
 * 缺 `durationMs` 的历史行仍然列出来（占比 0），不能因为量不到就把它从时间线上删掉。
 */
export function buildTimeline(calls: readonly RunCodeCallRow[]): {
  segments: RunCodeTimelineSegment[];
  totalMs: number;
} {
  const totalMs = calls.reduce((sum, call) => sum + (call.durationMs ?? 0), 0);
  const segments = calls.map((call) => ({
    index: call.index,
    tool: call.tool,
    status: call.status,
    statusLabel: call.statusLabel,
    durationMs: call.durationMs ?? 0,
    ratio: totalMs > 0 ? (call.durationMs ?? 0) / totalMs : 0,
  }));
  return { segments, totalMs };
}

export interface BuildRunCodeViewInput {
  input: Record<string, unknown>;
  output?: unknown;
  /** 由 `resolveToolVisualStatus` 算好的可视状态（本模块不依赖 shared-ui）。 */
  visualState: string;
  durationMs?: number;
}

/**
 * 组装完整的展示模型。
 *
 * `failed` 必须同时看两处：`output.ok === false`（脚本跑完了但结论被判失败）
 * 与 `visualState === 'failed'`（工具级错误）。只看一个会让另一类失败显示成成功。
 */
export function buildRunCodeView({
  input,
  output,
  visualState,
  durationMs,
}: BuildRunCodeViewInput): RunCodeViewModel {
  const parsed = parseRunCodeOutput(output);
  const persistedCalls = toCalls(parsed?.data.calls);
  const liveCalls = readLiveCalls(input['_batchProgress']);
  // 落库结果优先：否则同一批子调用会被渲染两遍（实时 + 历史）。
  const rawCalls = persistedCalls.length > 0 ? persistedCalls : liveCalls;
  const calls = normalizeCalls(rawCalls);

  const logs = toLogs(parsed?.data.logs);
  const logsTruncated = readNumber(parsed?.data.logsTruncated) ?? 0;
  const callsTruncated = readNumber(parsed?.data.callsTruncated) ?? 0;
  const degradedCalls = readNumber(parsed?.data.degradedCalls) ?? 0;
  const reportedTotal = readNumber(parsed?.data.totalCalls);
  // 明细封顶时头部必须取真实总数：否则「210 次」配 200 行，看起来像渲染 bug。
  const totalCalls =
    reportedTotal !== undefined && reportedTotal > calls.length ? reportedTotal : calls.length;
  // 「失败」不含「在等批准」：pending 的 `isError` 也是 true（控制流信号），
  // 混在一起会让头部写成「N 失败」，而同一行状态标签却写着「待审批」。
  const errorCount = calls.filter((call) => isCallFailure(call)).length;
  const pendingCalls = calls.filter((call) => call.status === 'pending');
  const pendingCount = pendingCalls.length;
  const pendingTools = [...new Set(pendingCalls.map((call) => call.tool))];
  const resumedCount = calls.filter((call) => call.resumed).length;

  const failureKind = readFailureKind(parsed?.data.failure);
  const failureKindLabel = readFailureKindLabel(parsed?.data.failure);
  const failureMessage = readFailureMessage(parsed?.data.failure);
  /**
   * 本次执行停在「等用户批准」。
   *
   * 两个信号任一成立即可：`calls[]` 里有 pending 子调用（网关 `settle` 写的），
   * 或 `failure.kind === 'pending-approval'`（外层失败归属）。这类结果**不是失败**：
   * 脚本没跑完，但也没有出错，批准后会自动继续。
   */
  const pendingApproval = pendingCount > 0 || failureKind === 'pending-approval';
  const failed = !pendingApproval && (parsed?.data.ok === false || visualState === 'failed');
  // 失败信封 `{ error }` 当纯文本结论：失败时用户唯一想看的就是原因本身，
  // 而不是一个 `error:` 键名后面跟着的那句话。
  const errorEnvelope = failed ? readErrorEnvelopeText(parsed?.data.result) : '';
  // 非 0 表示网关按 `CODE_RUN_RESULT_MAX_CHARS` 裁过结论，且已把全文落盘。
  const resultTruncatedChars = readNumber(parsed?.data.resultTruncated) ?? 0;
  const result = pendingApproval
    ? // 等待批准时没有结论：`result` 里那个 `{ error }` 是流程提示而不是模型返回值，
      // 铺成键值树会让用户以为脚本返回了一份错误对象。
      { kind: 'empty' as const, text: '', summary: '', diff: false }
    : errorEnvelope.length > 0
      ? {
          kind: 'text' as const,
          text: errorEnvelope,
          summary: clamp(firstNonEmptyLine(errorEnvelope), RUN_CODE_SUMMARY_MAX_CHARS),
          // 失败信封是错误正文，不是 diff —— 即使它恰好含 `@@`。
          diff: false,
        }
      : buildRunCodeResultView(parsed?.data.result);
  const failureCandidate = readFailureCandidate(parsed?.data.result, failureMessage);

  const { segments, totalMs } = buildTimeline(calls);
  // 无子调用时退回工具级 durationMs，避免「纯计算跑了 3 秒却显示无耗时」。
  const elapsedMs = totalMs > 0 ? totalMs : (durationMs ?? 0);

  const progress = parsed === undefined ? readProgress(input['_batchProgress']) : null;

  const rawOutputText = parsed?.rawText ?? '';
  const headerMeta = buildHeaderMeta({
    totalCalls,
    errorCount,
    pendingCount,
    resumedCount,
    progress,
    running: visualState === 'running',
    unparsed: rawOutputText.length > 0,
  });

  // 概览数据：把上百行子调用压成「读 N / 写 N / 命令 N」与工具分布。
  const toolGroups = groupCallsByTool(calls);
  const kindCounts = summarizeCallKinds(calls);
  const resultContext = buildResultContext({
    calls,
    // 失败时结论会被失败卡 / 错误正文替换掉，此时列「结论字段」描述的是那份**被替换
    // 掉的东西**（往往只有一个 `error`），留着只会让人去找一段不存在的结构化结论。
    resultKeys: failed ? [] : readResultKeys(result.value),
  });

  return {
    failed,
    failureKindLabel,
    failureMessage,
    failureCandidate,
    calls,
    totalCalls,
    errorCount,
    pendingCount,
    pendingApproval,
    pendingTools,
    resumedCount,
    callsTruncated,
    degradedCalls,
    logs,
    logsTruncated,
    code: readString(input['code']),
    result,
    progress,
    headerMeta,
    timeline: segments,
    timelineTotalMs: totalMs,
    elapsedMs,
    // 原始输出**只在解析失败时**才给：旧实现用「result 为空 + output 是字符串」
    // 判断，于是「跑完没 return」也会把整份 output 报文铺出来。
    rawOutputText,
    recoveredFromTruncation: parsed?.recovered === true,
    resultRecovered: parsed?.data.resultRecovered === true || result.recovered === true,
    resultSizeLabel: formatResultSize(result.text),
    resultTruncatedChars,
    resultContext,
    toolGroups,
    kindCounts,
  };
}

/**
 * 结论的顶层字段名（仅普通对象）。
 *
 * 数组与标量返回空数组：`[0] / [1] / [2]` 不是「结论有哪些字段」，把它当字段列出来
 * 只会让上下文行变成一串没有信息量的下标。
 */
function readResultKeys(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value);
}

function buildHeaderMeta(input: {
  totalCalls: number;
  errorCount: number;
  pendingCount: number;
  resumedCount: number;
  progress: RunCodeProgress | null;
  running: boolean;
  /** 报文彻底解析失败（`rawOutputText` 非空）：此时 `calls` 是空的，但那是**解析**
   *  没读出子调用，不是「脚本没调用工具」。 */
  unparsed: boolean;
}): string {
  const parts: string[] = [];
  if (input.unparsed) {
    // 不能写「无子调用」：那次执行可能跑了几十次子调用，只是整份报文被落库上限
    // 切断到无法解析。把「读不出来」说成「没有」会把用户引向错误结论。
    parts.push('输出无法解析');
  } else if (input.progress) {
    // 「子调用 3/3」而不是「已完成 3/3」：后者说的是子调用数，读起来却像「整个任务
    // 已完成」——而同一屏的代码块正写着「执行中」，两个标签并排就是自相矛盾
    // （都已完成了怎么还在执行）。限定语放在数字前，语义才不会外溢。
    parts.push(`子调用 ${input.progress.completed}/${input.progress.total}`);
  } else if (input.totalCalls > 0) {
    // 「子调用」而不是「调用」：这张卡上下两处都在说次数，段头是「调用了 N 次工具」
    // （模型调了几次 run_code），这里是自己跑了几次子工具，同词不同义会读成一件事。
    parts.push(`${input.totalCalls} 个子调用`);
  } else {
    parts.push(input.running ? '执行中…' : '无子调用');
  }
  // 「待审批」排在「失败」之前：前者是当前需要用户动作的状态，后者是既有结论。
  if (input.pendingCount > 0) parts.push(`${input.pendingCount} 待审批`);
  if (input.errorCount > 0) parts.push(`${input.errorCount} 失败`);
  // 「未重跑」只在有降级风险时说出来：它是「这份结论可不可信」的依据。
  if (input.resumedCount > 0) parts.push(`${input.resumedCount} 未重跑`);
  return parts.join(' · ');
}

/** 折叠态头部的那一行摘要：等批准 > 结论 > 失败说明。 */
export function resolveRunCodeHeadline(view: RunCodeViewModel): string {
  // 等批准时 `result` 是空的，若不先判它，收起态会显示「（没有返回结论）」——
  // 而实际状态是「在等用户点批准」。
  if (view.pendingApproval) {
    const tools = view.pendingTools.join('、');
    return tools.length > 0 ? `等待批准：${tools}` : '等待批准';
  }
  if (view.result.summary.length > 0) return view.result.summary;
  if (view.result.kind === 'empty' && view.failureMessage.length > 0) return view.failureMessage;
  if (view.result.kind === 'empty') return '（没有返回结论）';
  return '';
}

/** 耗时文案（纯计算场景用工具级耗时，有子调用时用累加值）。 */
export function formatRunCodeElapsed(ms: number): string {
  return ms > 0 ? formatElapsed(ms) : '';
}
