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
  /** 已中文化：完成 / 失败 / 跳过 / 执行中。 */
  statusLabel: string;
  preview: string;
  durationMs?: number;
  /** 审批重放时复用了上次结果、本次未真正执行。 */
  resumed: boolean;
}

export interface RunCodeDisplay {
  /** 头部：子调用次数 + 失败归类。 */
  headerMeta: string;
  resultText: string;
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

/** 结论序列化：字符串原样，对象缩进 JSON，空值不显示。 */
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
    rows.push({
      index,
      tool,
      statusLabel: STATUS_LABELS[status] ?? status,
      preview: readString(record['preview']),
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

export function describeRunCodeCall(call: MobileRunCodeCall): RunCodeDisplay {
  const output = asRecord(call.output);
  const failure = asRecord(output?.['failure']);

  const failureKind = readString(failure?.['kind']);
  const failureKindLabel =
    failureKind.length === 0 ? '' : (RUN_CODE_FAILURE_LABELS[failureKind] ?? failureKind);
  const failureMessage = readString(failure?.['message']);

  const calls = collectCallRows(output?.['calls']);
  const errorCount = calls.filter((row) => row.statusLabel === '失败').length;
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

  return {
    headerMeta,
    resultText: formatRunCodeResult(output?.['result']),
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
