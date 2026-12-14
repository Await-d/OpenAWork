import type { ChatMessage } from '../../components/conversation-runtime/messages/message-model.js';

/**
 * 快照驱动的消息列表更新诊断（**默认关闭**，只读，无任何业务副作用）。
 *
 * 为什么需要它：用户报告「提交后历史消息被全量重新加载 4~5 次、整页闪屏」，而列表层
 * 有三道本应拦住这件事的闸门（`reconcileSnapshotChatMessages` 的引用回收、
 * `ChatGroupBlock` 的 memo、`setMessages` 的同引用短路）。现场到底哪一条闸门失效、
 * 又是哪个字段让 `isSameMessageRevision` 判成「变了」，**无法从渲染结果反推**：
 * 结果看起来都一样（整表重渲染），成因却分属「对象换了」「字段漂了」「根本没回收」
 * 三类，修法完全不同。
 *
 * 开启：控制台执行 `localStorage.setItem('openawork:debug:chat-perf', '1')` 后刷新；
 * 关闭：`localStorage.removeItem('openawork:debug:chat-perf')`。
 *
 * 输出只有一行：本次更新的复用/新增/删除条数，以及前几条变化消息的**字段级差异**。
 * 连续几次提交若都打印 `changed≈全表`，说明引用回收没生效；若只有 1~2 条，说明列表
 * 本身没问题，闪屏来自别处（滚动重定位 / 布局高度重算）。
 */
const TRACE_FLAG = 'openawork:debug:chat-perf';

/**
 * 同一拍的去重窗口（毫秒）。
 *
 * 诊断在 `setMessages` 的 updater 里跑，而 updater 在 StrictMode / 并发渲染下**可能被
 * 重复调用**。不去重的话一次快照会打出两行一模一样的日志，而这份日志的全部价值就是
 * 「提交一次到底重画了几次」——多出来的行会直接把结论带偏（把 4 次看成 8 次）。
 */
const TRACE_DEDUPE_WINDOW_MS = 400;
let lastTraceSignature: string | null = null;
let lastTraceAtMs = 0;

export function isChatMessageUpdateTraceEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(TRACE_FLAG) === '1';
  } catch {
    return false;
  }
}

/**
 * 参与「同一条消息是否变了」判定的非 content 字段。
 *
 * 与 `snapshot-reconciliation.ts` 的 `RECYCLED_SCALAR_FIELDS` 保持同一批语义：
 * 那边决定能否复用对象引用，这里只负责把「谁拦住了复用」翻译成人能读的字段名。
 */
const DIFF_SCALAR_FIELDS = [
  'status',
  'stopReason',
  'tokenEstimate',
  'createdAt',
  'durationMs',
  'firstTokenLatencyMs',
  'toolCallCount',
  'providerUsage',
  'modifiedFilesSummary',
  'reasoningBlocksEndedFlags',
  'reasoningBlocksDurationsMs',
] as const;

function sameJson(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || left === undefined || right === undefined) return false;
  if (typeof left !== 'object' || typeof right !== 'object') return false;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

/** 列出「这两份对象为什么不算同一条消息」的字段名（仅用于诊断输出）。 */
function diffMessageFields(previous: ChatMessage, next: ChatMessage): string[] {
  const fields: string[] = [];
  if (previous.content !== next.content) {
    fields.push(`content(${previous.content.length}->${next.content.length})`);
  }
  if (!sameJson(previous.rawContent, next.rawContent)) {
    fields.push('rawContent');
  }
  for (const field of DIFF_SCALAR_FIELDS) {
    if (!sameJson(previous[field], next[field])) {
      fields.push(field);
    }
  }
  const previousParts = previous.parts ?? [];
  const nextParts = next.parts ?? [];
  if (previousParts.length !== nextParts.length) {
    fields.push(`parts(${previousParts.length}->${nextParts.length})`);
  } else {
    const drifted = previousParts.some((part, index) => {
      const candidate = nextParts[index];
      return candidate === undefined || part.id !== candidate.id || part.type !== candidate.type;
    });
    if (drifted) fields.push('parts:identity');
  }
  return fields;
}

export interface SnapshotMessageUpdateTraceInput {
  next: readonly ChatMessage[];
  previous: readonly ChatMessage[];
  /** 触发来源标签，例如 `snapshot:reconcile` / `snapshot:replace`。 */
  source: string;
}

export function traceSnapshotMessageUpdate(input: SnapshotMessageUpdateTraceInput): void {
  if (!isChatMessageUpdateTraceEnabled()) return;

  const previousById = new Map<string, ChatMessage>();
  for (const message of input.previous) {
    if (!previousById.has(message.id)) previousById.set(message.id, message);
  }

  let added = 0;
  const changed: Array<{ id: string; role: string; fields: string[] }> = [];
  for (const message of input.next) {
    const before = previousById.get(message.id);
    if (before === undefined) {
      added += 1;
      continue;
    }
    if (Object.is(before, message)) continue;
    changed.push({
      id: message.id,
      role: message.role,
      fields: diffMessageFields(before, message),
    });
  }

  const nextIds = new Set(input.next.map((message) => message.id));
  const removed = input.previous.filter((message) => !nextIds.has(message.id)).length;

  const signature = [
    input.source,
    input.previous.length,
    input.next.length,
    added,
    removed,
    changed.map((entry) => entry.id).join(','),
  ].join('|');
  const nowMs = Date.now();
  if (signature === lastTraceSignature && nowMs - lastTraceAtMs < TRACE_DEDUPE_WINDOW_MS) {
    return;
  }
  lastTraceSignature = signature;
  lastTraceAtMs = nowMs;

  console.info('[chat-perf] message update', {
    source: input.source,
    previous: input.previous.length,
    next: input.next.length,
    reused: input.next.length - changed.length - added,
    changed: changed.length,
    added,
    removed,
    sample: changed.slice(0, 6),
  });
}
