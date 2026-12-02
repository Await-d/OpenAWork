/**
 * 执行过程段聚合 —— 把一条消息里的「思考 / 工具 / 事件」聚成可整体折叠的段。
 *
 * ## 为什么需要它
 *
 * 用户设置里的「折叠执行过程」是**过程级**语义（把整段执行过程收成一行摘要），
 * 而现有的全部折叠机制都是**卡片级**：
 *
 * - `groupMessageParts`（`../session/parts-grouping-helper.ts`）只合并连续的 tool parts；
 * - `groupConsecutiveTools` 只合并同桶工具；
 * - `detectCrossMessageToolGroups` 只处理跨消息的「纯工具轮」；
 * - 思考块与工具卡各自有独立的展开态。
 *
 * 于是一个跑了 6 轮命令 + 2 段思考的回合，即使全部收起也仍然是 8 行折叠头。
 * 本模块把「相邻的过程项」聚成一个段，交给 `ExecutionTraceSection` 统一折叠。
 *
 * ## 段的边界
 *
 * - **非空正文切断段**：`text` 是「边想边说」的过渡语或最终总结，它出现在过程
 *   中间就说明过程被用户可见的内容打断了，两段过程不应跨过它合并。
 * - **空正文不切断**：纯空白分片在渲染层本来就不产出任何 DOM（
 *   `part.text.length === 0` 直接返回 null），把它当成边界会让该合并的两段静默
 *   拆开且没有任何视觉线索。这与 `group-cross-message-tools` 的「空白不算内容」
 *   是同一条口径。
 * - **compaction 事件也归段**（不在这里特殊处理）：它是否强制可见由渲染层判定，
 *   聚合层只负责结构。
 *
 * ## 单项段不折叠
 *
 * `collapsible` 要求 `items.length >= 2`。单个过程项本身往往就已经是一行折叠头
 * （工具卡 / 工具 pill / 思考块都是），再套一层折叠容器会变成「折叠头套折叠头」，
 * 既没有压缩收益，也让人多点一次。这与 `groupConsecutiveTools` /
 * `detectCrossMessageToolGroups` 的「≥2 才成组」保持一致。
 *
 * ## 只读契约
 *
 * 纯函数，只读入参、不修改任何对象；聚合结果仅用于渲染，**不得**写回
 * `message.parts` / `message.content`——那些会被导出、分支、快照对账读取。
 */

import type { GroupedPart } from '../session/parts-grouping-helper.js';
import { isQuestionToolName } from '../tool-call/shared/question-tool-suppression.js';

/** 参与「执行过程」的过程型分组项（正文 `text` 不算过程）。 */
type ProcessItemType = 'reasoning' | 'event' | 'tool-single' | 'tool-group';

export type ExecutionProcessItem = Extract<GroupedPart, { type: ProcessItemType }>;

/** 正文型分组项。 */
export type ExecutionTextItem = Extract<GroupedPart, { type: 'text' }>;

export interface ExecutionProcessSegment {
  kind: 'process';
  /** React key：取段内首项的稳定标识。 */
  key: string;
  items: ExecutionProcessItem[];
  /**
   * 是否值得聚合折叠（`items.length >= 2`）。为 `false` 时渲染层直接平铺，
   * 不要包折叠容器。
   */
  collapsible: boolean;
}

export interface ExecutionTextSegment {
  kind: 'text';
  key: string;
  part: ExecutionTextItem['part'];
}

export type ExecutionSegment = ExecutionProcessSegment | ExecutionTextSegment;

/** 过程项的稳定标识：优先用 part id，工具组用「组键 + 首个子调用 id」。
 *
 * 导出是为了让渲染层生成 React key，与聚合层用同一套判据 —— 两处各写一份
 * key 生成器会让展开 / 折叠切换时 React 重建整个子树（折叠动画与 DOM 焦点全丢）。
 */
export function resolveExecutionProcessItemKey(item: ExecutionProcessItem): string {
  if (item.type === 'tool-group') {
    const firstCallId = item.calls[0]?.toolCallId ?? String(item.startIndex);
    return `group:${item.groupKey}:${firstCallId}`;
  }
  return item.part.id;
}

/**
 * 将 `groupMessageParts` 的输出聚合成「过程段 / 正文段」序列。
 *
 * 调用方必须传 `groupMessageParts(...)` 的结果（而不是原始 parts）——工具分组是
 * 段**内**的事，先分组合再聚段，摘要行的计数才与展开后看到的一致。
 */
export function groupExecutionSegments(groupedParts: readonly GroupedPart[]): ExecutionSegment[] {
  const segments: ExecutionSegment[] = [];
  let processItems: ExecutionProcessItem[] = [];

  const flushProcess = (): void => {
    if (processItems.length === 0) return;
    const items = processItems;
    processItems = [];
    const head = items[0];
    if (!head) return;
    segments.push({
      kind: 'process',
      key: `process:${resolveExecutionProcessItemKey(head)}`,
      items,
      collapsible: items.length >= 2,
    });
  };

  for (const item of groupedParts) {
    if (item.type === 'text') {
      // 空正文既不产出段落，也不打断当前过程段（见文件头「段的边界」）。
      if (item.part.text.trim().length === 0) continue;
      flushProcess();
      segments.push({ kind: 'text', key: `text:${item.part.id}`, part: item.part });
      continue;
    }
    processItems.push(item);
  }

  flushProcess();
  return segments;
}

/**
 * 安全读取事件 payload 的 `kind`。
 *
 * `GroupedPart` 的 event payload 历史上被标成了 `any`（见 `parts-grouping-helper.ts`），
 * 这里用逐层判型而不是断言，避免脏数据把渲染打崩。
 */
function readEventKind(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const kind = (payload as { kind?: unknown }).kind;
  return typeof kind === 'string' ? kind : undefined;
}

/** 安全读取事件 payload 的 `status`。 */
function readEventStatus(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const status = (payload as { status?: unknown }).status;
  return typeof status === 'string' ? status : undefined;
}

/**
 * compaction 事件是会话结构节点（压缩发生在哪一轮），不是过程细节。
 * 任何档位下都不得把它折叠隐藏，否则用户回看时会话凭空分段。
 */
export function isCompactionEventItem(item: ExecutionProcessItem): boolean {
  return item.type === 'event' && readEventKind(item.part.payload) === 'compaction';
}

/** 单个工具调用是否处于「必须让用户立刻看到」的状态。 */
function requiresVisibleToolPart(part: {
  status?: string;
  pendingPermissionRequestId?: string;
  isError?: boolean;
  toolName?: string;
}): boolean {
  if (part.pendingPermissionRequestId) return true;
  if (part.isError === true) return true;
  /**
   * `status === 'failed'` 必须单独列：设置页对「简洁」档的文案承诺是
   * 「只保留最终回答；**待审批 / 失败**的工具仍会显示」，而失败的工具**不一定**带
   * `isError`（`isError` 来自工具结果的错误信封，`status` 来自调用生命周期，
   * 两者可以只有一个）。只认 `isError` 会让一部分失败卡片在「简洁」档里静默消失，
   * 用户既看不到失败原因、也不知道那一轮为什么没有结果。
   */
  if (part.status === 'failed') return true;
  /**
   * **已结算的提问**必须任何档位都保留：它不是「执行过程」，而是**对话记录**——
   * 历史会话重载时没有 pending 面板，那条只读问答摘要（`question-answer-preview`）
   * 是回看「当时问了什么、答了什么」的唯一依据。
   *
   * 这里不需要再判「是否已结算」：等待回答期间的那一条已在数据层被
   * `shouldSuppressQuestionToolCall` 剔除了（见 `AssistantPartsContent` 的 parts 预过滤），
   * 能走到本函数的 question 一定已结算。
   */
  if (part.toolName !== undefined && isQuestionToolName(part.toolName)) return true;
  return part.status === 'running' || part.status === 'paused';
}

/**
 * 该过程项是否**必须保持可见**。
 *
 * 判据（任一命中）：工具正在运行 / 等待审批 / 已失败，或事件仍在 running / paused。
 * 这类项被折叠隐藏会直接损害可用性：用户点不到「批准」，也看不出失败原因。
 * 「简洁」档靠这个判据做白名单，**不得**把整段直接 `return null`。
 *
 * 失败项也在白名单里，与 `buildAssistantMetaItems` 的「异常终态始终保留展示」
 * 同一口径——失败原因属于诊断信息，静默隐藏会让用户看不出对话为何中断。
 */
export function isForcedVisibleProcessItem(item: ExecutionProcessItem): boolean {
  if (isCompactionEventItem(item)) return true;
  if (item.type === 'tool-single') return requiresVisibleToolPart(item.part);
  if (item.type === 'tool-group') return item.calls.some((call) => requiresVisibleToolPart(call));
  if (item.type === 'event') {
    const status = readEventStatus(item.part.payload);
    return status === 'running' || status === 'paused';
  }
  return false;
}

/** 段内是否存在必须可见的过程项（供折叠状态 hook 做强制展开判定）。 */
export function hasForcedVisibleProcessItem(items: readonly ExecutionProcessItem[]): boolean {
  return items.some((item) => isForcedVisibleProcessItem(item));
}
