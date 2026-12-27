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

/** 「必须可见项」判定的可选口径。 */
export interface ForcedVisibleOptions {
  /**
   * 失败的工具（`isError` / `status === 'failed'`）是否算必须可见。默认 `true`。
   *
   * 「简洁」档传 `false`：失败轮次与普通轮次一样并进合并段、照常可折叠——折叠头
   * 仍会标红「N 失败」（`summarizeExecutionSegment.errorCount`），点开就是失败卡片。
   * 若把失败算强制可见，整段会被锁在展开态且折叠头置灰（`aria-disabled`）：
   * 一次工具报错就把整轮合并锁死（现场：「工具执行错误把合并搞没了、还折不起来」）。
   */
  includeFailures?: boolean;
  /**
   * 普通运行中项（`status === 'running'`）是否算必须可见。默认 `true`。
   *
   * 「简洁」档传 `false`：运行中的工具 / 事件由折叠头的「进行中」标签与活动摘要
   * 呈现，**不再把整段撑开**——否则每次工具执行都会「运行中撑开 → 结算后折回一行」，
   * 页面高度反复跳变（虚拟列表重排 + 滚动位置钳位/补位，现场：「执行操作突然撑开
   * 页面，折叠后窗口跳动」）。用户点开折叠头仍能实时看到工具卡；
   * 等待审批 / 等待回答（`paused` / `pendingPermissionRequestId`）不在此列，仍强制可见。
   */
  includeRunning?: boolean;
}

/** 单个工具调用是否处于「必须让用户立刻看到」的状态。 */
function requiresVisibleToolPart(
  part: {
    status?: string;
    pendingPermissionRequestId?: string;
    isError?: boolean;
    toolName?: string;
  },
  includeFailures: boolean,
  includeRunning: boolean,
): boolean {
  if (part.pendingPermissionRequestId) return true;
  // `status === 'failed'` 与 `isError` 是两个独立信号（前者来自调用生命周期、
  // 后者来自工具结果的错误信封），判失败要两个都看。
  if (includeFailures && (part.isError === true || part.status === 'failed')) return true;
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
  // 等待审批 / 等待回答是阻塞态：用户不点批准 / 不回答流程就走不下去，任何档位都要展开。
  if (part.status === 'paused') return true;
  // 普通运行中项：只有非「简洁」档强制展开；简洁档由折叠头「进行中」呈现。
  return includeRunning && part.status === 'running';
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
export function isForcedVisibleProcessItem(
  item: ExecutionProcessItem,
  options?: ForcedVisibleOptions,
): boolean {
  const includeFailures = options?.includeFailures ?? true;
  const includeRunning = options?.includeRunning ?? true;
  if (isCompactionEventItem(item)) return true;
  if (item.type === 'tool-single') {
    return requiresVisibleToolPart(item.part, includeFailures, includeRunning);
  }
  if (item.type === 'tool-group') {
    return item.calls.some((call) =>
      requiresVisibleToolPart(call, includeFailures, includeRunning),
    );
  }
  if (item.type === 'event') {
    const status = readEventStatus(item.part.payload);
    if (status === 'paused') return true;
    return includeRunning && status === 'running';
  }
  return false;
}

/** 段内是否存在必须可见的过程项（供折叠状态 hook 做强制展开判定）。 */
export function hasForcedVisibleProcessItem(
  items: readonly ExecutionProcessItem[],
  options?: ForcedVisibleOptions,
): boolean {
  return items.some((item) => isForcedVisibleProcessItem(item, options));
}

/**
 * 单个工具调用是否仍「在跑 / 等审批」（`status` 层面的活跃态）。
 *
 * 与 {@link requiresVisibleToolPart} 的区别：那个回答「折叠后会不会让用户
 * 看不到必须看的东西」（含失败 / compaction / 提问），本函数只回答
 * 「现在还在不在执行」—— 失败是**终态**，不是「进行中」。
 */
function isActiveToolStatus(part: { status?: string }): boolean {
  return part.status === 'running' || part.status === 'paused';
}

/**
 * 段内是否仍有「运行中 / 待审批」的过程项（折叠头「进行中」标签的判据）。
 *
 * **不能复用 `hasForcedVisibleProcessItem`**：后者把失败的工具、已结算的提问、
 * compaction 事件也算作「必须可见」，用它的结果渲染「进行中」会让段内只要出现
 * 过失败调用，折叠头就永久显示「进行中」—— 实际早已结束。
 */
export function hasRunningProcessItem(items: readonly ExecutionProcessItem[]): boolean {
  for (const item of items) {
    if (item.type === 'tool-single') {
      if (isActiveToolStatus(item.part)) return true;
      continue;
    }
    if (item.type === 'tool-group') {
      if (item.calls.some((call) => isActiveToolStatus(call))) return true;
      continue;
    }
    if (item.type === 'event') {
      const status = readEventStatus(item.part.payload);
      if (status === 'running' || status === 'paused') return true;
    }
  }
  return false;
}

/**
 * 「连续同类」过程项 run —— 简洁档展开体里的中间层。
 *
 * ## 为什么再分一层
 *
 * 段（`ExecutionProcessSegment`）的边界是**正文**：一段连续过程被过渡语 / 最终回答
 * 切断。段内部仍然是「思考 → 工具 → 思考 → 工具」这样交替的过程项，直接逐项平铺
 * 会得到一长串同级条目，思考与其他过程项混在一起、彼此没有分界。
 *
 * 参照 opencode compact 档的口径：**展开后按「连续同类」再聚一次**——连续思考聚成
 * 一行「思考」，连续工具聚成一组，连续事件行聚成一串。这样一层摘要（段头）之下
 * 只剩 2–4 个同类块，而不是 N 个不同类条目。
 *
 * ## 三条边界规则
 *
 * - **类型变化即切 run**：`reasoning` / 工具（`tool-single` + `tool-group`）/
 *   `event` 三类互不合并——思考与工具混在一个 run 里就又回到「什么都在一起」。
 * - **工具组算同类**：`tool-group` 是渲染层对连续同桶工具的合并，它和单个工具同属
 *   「工具」类，不应因类型名不同而切断（否则 `read → tool-group(read)` 会被拆成两段）。
 * - **空入参返回空数组**：不得凭空造 run，调用方据 `length === 0` 决定不渲染。
 *
 * ## 只读契约
 *
 * 纯函数，只读入参；run 内的 `items` 是原数组元素的引用，不复制、不改写。
 */
export type ExecutionProcessRunKind = 'thought' | 'tool' | 'event';

export interface ExecutionProcessRun {
  kind: ExecutionProcessRunKind;
  /** React key：取 run 内首个过程项的稳定标识（与段 key 同一生成器）。 */
  key: string;
  items: ExecutionProcessItem[];
}

/** 过程项归到哪一类 run。工具组与单个工具同类。 */
function resolveRunKind(item: ExecutionProcessItem): ExecutionProcessRunKind {
  if (item.type === 'reasoning') return 'thought';
  if (item.type === 'event') return 'event';
  return 'tool';
}

/**
 * 把一段过程项按「连续同类」切成 run。
 *
 * 调用方必须传**段内**的 `items`（`ExecutionProcessSegment.items`）——段是正文切出
 * 来的边界，跨段合并会把过渡语两侧的过程并成一个块。
 */
export function groupProcessItemsIntoRuns(
  items: readonly ExecutionProcessItem[],
): ExecutionProcessRun[] {
  const runs: ExecutionProcessRun[] = [];
  let current: ExecutionProcessRun | undefined;

  for (const item of items) {
    // 空思考块不产出任何可见内容（与 `mergeReasoningDisplayBlocks` 的「空块不进正文」、
    // `partsFromAssistantTrace` 的「Skip empty reasoning blocks」同一口径）：它若自成一
    // run，展开体里就会出现一串只有「思考」二字、点开什么都没有的空行（12 轮工具 =
    // 12 个空思考块，这是真实会话的常态）。跳过它还能让两侧的同类 run 接上。
    if (item.type === 'reasoning' && item.part.text.trim().length === 0) continue;
    const kind = resolveRunKind(item);
    const head = current;
    if (head && head.kind === kind) {
      head.items.push(item);
      continue;
    }
    const next: ExecutionProcessRun = {
      kind,
      key: `run:${kind}:${resolveExecutionProcessItemKey(item)}`,
      items: [item],
    };
    runs.push(next);
    current = next;
  }

  return runs;
}

/**
 * 紧凑统计行的消息级收敛：把一条消息里的**多个**过程段合并到首个过程段的位置，
 * 让整条消息只剩一行统计摘要（「+ 38 命令 · 62 编辑 · 40 思考」）。
 *
 * 为什么需要：parts 渲染路径按 wire 顺序把「边想边说」的过渡正文与过程段交错排列，
 * 一段过程（文本前 / 文本后）各出一行折叠头；截图那种终端式观感是**每条消息恰
 * 一行**统计——不合并的话，一条夹了过渡语的消息会顶着两行统计摘要。
 *
 * 三条不变量：
 * 1. **正文段位置不变**：只搬过程项的归属，text 段原序保留在原来的相对位置（过程
 *    细节集中到首个过程段处展开，折叠时仍只占一行）。
 * 2. **过程段 ≤ 1 时原样返回同一数组引用**（含 0 个）：调用方据此不触发无谓重渲。
 * 3. **不得写回 message / parts**：派生结果仅用于渲染（与 `groupExecutionSegments`
 *    同一只读契约）。
 *
 * 只应在「有折叠头且允许整轮收敛」的档位调用（`never-collapse` 会平铺过程项，搬移
 * 会打乱过程与正文的真实顺序；`minimal`（简洁）要保留「正文过渡语各自成行」的
 * 分界，收敛成一行会抹掉它）——由宿主按 `executionTraceMode` 门控。
 */
export function mergeProcessSegmentsForCompactStats(
  segments: readonly ExecutionSegment[],
): ExecutionSegment[] {
  let processCount = 0;
  for (const segment of segments) {
    if (segment.kind === 'process') processCount += 1;
  }
  if (processCount <= 1) return segments as ExecutionSegment[];

  const mergedItems: ExecutionProcessItem[] = [];
  for (const segment of segments) {
    if (segment.kind === 'process') {
      mergedItems.push(...segment.items);
    }
  }

  const result: ExecutionSegment[] = [];
  let emittedMergedProcess = false;
  for (const segment of segments) {
    if (segment.kind !== 'process') {
      result.push(segment);
      continue;
    }
    if (emittedMergedProcess) continue;
    emittedMergedProcess = true;
    result.push({
      ...segment,
      items: mergedItems,
      collapsible: mergedItems.length >= 2,
    });
  }
  return result;
}
