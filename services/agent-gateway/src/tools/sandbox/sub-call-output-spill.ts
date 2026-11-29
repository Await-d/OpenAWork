/**
 * 子调用全文落盘（`batch` / `run_code` 共用的一层薄封装）。
 *
 * ## 为什么需要它
 *
 * `run_code` 的子调用只把 300 字符预览落进 `tool_result.calls[]`（那是**模型可见**的
 * 上下文，不能放全文）。于是审批中断后重放时，脚本拿回的只有预览 —— 而
 * `tools.read` 返回的是对象、`tools.glob`/`grep` 返回裸字符串，预览还原出来的东西
 * 字段一猜错就静默变成 `undefined`，不会报错。
 *
 * 全文因此必须存在**模型上下文之外**。这里复用的是既有的
 * `tools/tool-output-spill.ts`（`<dataDir>/tool-outputs/<sessionId>/`）：它的清理链
 * 已经接好（会话删除时清、启动时清 7 天过期、写失败只告警不影响执行），
 * 我们只补一条「按子调用粒度寻址」的文件名规则。
 *
 * ## 为什么不新建表 / 不新增 RunEvent
 *
 * - 新建表要配套淘汰策略与迁移，而这份数据是**可丢弃的加速层**：丢了只是重放退化成
 *   预览，不是数据损坏。
 * - 新增 RunEvent 类型会让客户端 replay 把它当成流事件再还原一遍，等于让「展示」与
 *   「存储」耦合回去 —— 那正是本方案要拆开的。
 *
 * ## 文件内容必须带类型标记
 *
 * 存的是 `{ v: 1, kind: 'string' | 'json', text }`。只存文本的话，读回时一律给字符串，
 * 脚本里 `(await tools.read(p)).content` 就会变成 `undefined` —— 正是
 * `AGENTS.md` 反复警告的那类静默错误。`kind` 就是用来复原原始类型的。
 */

import { createHash } from 'node:crypto';
import { readSpilledToolOutput, spillToolOutput } from '../tool-output-spill.js';

/** 与 `tool-output-spill` 的 `SAFE_ID_PATTERN` 同口径。 */
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** 给 `__c<index>` 后缀留出余量，避免拼接后超出 128 字符上限。 */
const BASE_ID_MAX = 110;

export interface SubCallSpillRecord {
  /** 原始输出的类型：`string` 原样返回，`json` 走 `JSON.parse` 还原对象。 */
  readonly kind: 'string' | 'json';
  readonly value: unknown;
}

/**
 * 子调用的落盘键：`<safeToolCallId>__c<index>`。
 *
 * 不能用 `${toolCallId}:code:${index}`：`SAFE_ID_PATTERN` 不允许 `:`，那样所有写入
 * 都会静默返回 null（spill 的失败是静默的），表现为「功能写完但永远没有全文」。
 * 超长或含非法字符时改用 sha256 前 32 位，保证不同调用不会撞到同一个文件。
 */
export function subCallSpillKey(toolCallId: string, index: number): string {
  const base =
    SAFE_ID.test(toolCallId) && toolCallId.length <= BASE_ID_MAX
      ? toolCallId
      : createHash('sha256').update(toolCallId).digest('hex').slice(0, 32);
  return `${base}__c${index}`;
}

/**
 * 写入一条子调用的全文。
 *
 * 失败一律吞掉：这是**加速层**，写不进去只代表重放会退化成预览，绝不能让
 * 工具执行因此失败（与 `spillToolOutput` 的契约一致）。不可序列化的值（循环引用 /
 * BigInt）同样跳过 —— 它本来也无法还原。
 */
export function spillSubCallOutput(input: {
  sessionId: string;
  toolCallId: string;
  index: number;
  output: unknown;
}): void {
  const kind: 'string' | 'json' = typeof input.output === 'string' ? 'string' : 'json';
  let text: string;
  try {
    text =
      typeof input.output === 'string' ? input.output : (JSON.stringify(input.output) ?? 'null');
  } catch {
    return;
  }

  spillToolOutput({
    sessionId: input.sessionId,
    toolCallId: subCallSpillKey(input.toolCallId, input.index),
    content: JSON.stringify({ v: 1, kind, text }),
  });
}

/**
 * 读回一条子调用的全文；没有落盘 / 格式不认识 / 解析失败都返回 null。
 *
 * 返回 null 时调用方必须回退到 preview —— 不要抛错：这份数据是可丢弃的，
 * 抛错会把「重放降级」升级成「重放失败」。
 */
export function readSubCallOutput(input: {
  sessionId: string;
  toolCallId: string;
  index: number;
}): SubCallSpillRecord | null {
  const raw = readSpilledToolOutput(
    input.sessionId,
    subCallSpillKey(input.toolCallId, input.index),
  );
  if (raw === null) return null;

  try {
    const parsed = JSON.parse(raw) as { v?: unknown; kind?: unknown; text?: unknown };
    if (parsed.v !== 1 || typeof parsed.text !== 'string') return null;
    if (parsed.kind === 'string') return { kind: 'string', value: parsed.text };
    if (parsed.kind === 'json') return { kind: 'json', value: JSON.parse(parsed.text) };
    return null;
  } catch {
    return null;
  }
}
