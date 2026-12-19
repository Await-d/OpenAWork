/**
 * 移动端待发队列的纯逻辑。
 *
 * 语义与 Web 端同源（`apps/web/src/pages/chat-page/conversation/composer/`），但移动端
 * 只做最小闭环：**运行中排队 → 落网关 → 面板可撤 → 空闲时按序发出**。网关
 * `session_composer_queue` 是唯一真相源，本地这份只是缓存，所以这里所有状态迁移都是
 * 「不可变、可重放」的纯函数，宿主（`use-composer-queue.ts`）只负责搬运 fetch 与 state。
 *
 * 为什么排队而不是硬发：会话在跑时网关用单飞锁拒绝新请求（`SESSION_ALREADY_RUNNING`），
 * 在等审批 / 等回答时同样拒绝（`SESSION_PENDING_INTERACTION`）。硬发的结局是用户消息
 * 直接报错丢掉——这正是移动端原先的行为。
 *
 * **不做**的事（刻意划在范围外）：`composer_queue.changed` 跨端订阅（移动端没有
 * `/notification-events` 那条 WS），因此换端排队的条目要等「重进会话」水合才可见。
 * 附件随条目同步元数据；入队前已上传为会话产物，发送时凭 artifactId 还原。
 */

import type { ComposerQueueAttachment, ComposerQueueItem } from '@openAwork/web-client';

/** 待发条目：文本 + 网关侧附件元数据（含 artifactId 副本）。 */
export interface QueuedComposerMessage {
  /** 附件元数据；入队前已上传为会话产物，发送时凭 artifactId 还原。 */
  attachmentItems: ComposerQueueAttachment[];
  /** 入队时刻（毫秒）。仅用于展示与排查，排序仍以网关 FIFO 为准。 */
  enqueuedAt: number;
  /** 客户端生成的 UUID，同时是网关的幂等键（同 id 重发不会产生第二条）。 */
  id: string;
  /** 缺少可发送的附件副本（如换端后无 artifactId），需要用户重新选择附件。 */
  requiresAttachmentRebind: boolean;
  text: string;
}

/** 会话忙态。`paused` = 有工具结果在等审批 / 有提问在等回答。 */
export type MobileSessionBusyState = 'idle' | 'paused' | 'running';

/**
 * 队列发送权认领的四种结局。
 *
 * **三态不是两态**：客户端必须把「他端持有」和「会话仍被占用」分开处理，否则要么把
 * 条目丢掉（会话只是暂时忙，条目还该留），要么在别人正在发的条目上死等。
 */
export type QueueClaimOutcome =
  | { kind: 'claimed' }
  | { kind: 'held-by-other' }
  | { kind: 'session-running' }
  /** 没问成（网关不可达 / 未登录）：状态未知，条目必须保留。 */
  | { kind: 'failed' };

/** 拿到认领结局后该做什么。 */
export type QueueFlushAction =
  | { kind: 'send' }
  /** 丢掉本地副本，且**不要**重新水合（会立刻拉回同一条 → 死循环）。 */
  | { kind: 'drop-local' }
  | { kind: 'backoff'; retryAfterMs: number };

/**
 * 认领失败后的退避间隔。
 *
 * 取 2s：既不会让用户觉得「空闲了但消息没发」，也不会在「会话其实仍被另一端的 run
 * 占用」时把 claim 打成高频轮询。真实竞态窗口通常只持续一次请求往返。
 */
export const QUEUE_FLUSH_RETRY_MS = 2000;

/**
 * 由本地信号推导会话忙态。
 *
 * `pendingPermissionCount` 是移动端唯一能拿到的「等待人工介入」信号（`/status` 的
 * `pendingPermissions`）。刻意**不**把 `hasRunningSubagents` 算成忙：子代理在跑时父会话
 * 本身可能已经空闲，把队列卡住会让待发消息长时间发不出去。
 */
export function resolveMobileSessionBusyState(input: {
  isStreaming: boolean;
  pendingPermissionCount: number;
  /** 待回答问题数量；与审批一样会让会话进入 `paused`。 */
  pendingQuestionCount?: number;
}): MobileSessionBusyState {
  if (input.isStreaming) {
    return 'running';
  }
  if (input.pendingPermissionCount + (input.pendingQuestionCount ?? 0) > 0) {
    return 'paused';
  }
  return 'idle';
}

/**
 * 此刻按「发送」应该排队而不是真发。
 *
 * `isStreaming` 是本端信号，`sessionBusyState` 还包含另一端跑着 / 服务端在等审批的情况
 * ——两者任一命中都不能硬发。
 */
export function shouldQueueInsteadOfSend(input: {
  isStreaming: boolean;
  sessionBusyState: MobileSessionBusyState;
}): boolean {
  return (
    input.isStreaming || input.sessionBusyState === 'running' || input.sessionBusyState === 'paused'
  );
}

/**
 * 此刻可以把队首发出去。
 *
 * 三条同时成立才放行：队列非空、本端没在跑、会话不是 `running` / `paused`。
 * `paused` 必须排除——此时历史里挂着未回填的 tool_result，发新消息必被网关拒。
 */
export function shouldFlushQueue(input: {
  isStreaming: boolean;
  queueLength: number;
  sessionBusyState: MobileSessionBusyState;
}): boolean {
  if (input.queueLength <= 0) {
    return false;
  }
  if (input.isStreaming) {
    return false;
  }
  return input.sessionBusyState !== 'running' && input.sessionBusyState !== 'paused';
}

/**
 * 追加一条待发消息。
 *
 * 按 `id` 幂等：入队重试会用同一个 id，重复追加会让面板出现两条一模一样的待发消息，
 * 而服务端仍然只有一条。
 */
export function appendQueuedMessage(
  queue: QueuedComposerMessage[],
  item: QueuedComposerMessage,
): QueuedComposerMessage[] {
  if (queue.some((existing) => existing.id === item.id)) {
    return queue;
  }
  return [...queue, item];
}

/**
 * 移除一条待发消息（按 id）。
 *
 * 不存在时返回**原数组引用**：调用方普遍写作 `setQueue((prev) => remove(prev, id))`，
 * 返回新数组会让状态变化触发无意义的重渲染与 flush 重入。
 */
export function removeQueuedMessage(
  queue: QueuedComposerMessage[],
  itemId: string,
): QueuedComposerMessage[] {
  const next = queue.filter((item) => item.id !== itemId);
  return next.length === queue.length ? queue : next;
}

/** 队列条目的可移动方向。 */
export type QueueMoveDirection = 'down' | 'up';

/**
 * 上下移动一条待发消息（返回新数组）。
 *
 * 三个「无变化」都返回**原数组引用**：找不到条目、越界（队首上移 / 队尾下移）、
 * 以及调用方写作 `setQueue((prev) => move(prev, id, dir))` 时——那些是用户点到了
 * 边界按钮，不该触发一次重渲染，更不该触发 flush 重入。
 *
 * 网关侧顺序由 `client.reorder` 落库；本函数只负责本地那份缓存的即时反馈。
 */
export function moveQueuedMessage(
  queue: QueuedComposerMessage[],
  itemId: string,
  direction: QueueMoveDirection,
): QueuedComposerMessage[] {
  const fromIndex = queue.findIndex((item) => item.id === itemId);
  if (fromIndex < 0) {
    return queue;
  }
  const toIndex = direction === 'up' ? fromIndex - 1 : fromIndex + 1;
  if (toIndex < 0 || toIndex >= queue.length) {
    return queue;
  }
  const next = [...queue];
  const moved = next[fromIndex];
  const displaced = next[toIndex];
  if (moved === undefined || displaced === undefined) {
    return queue;
  }
  next[fromIndex] = displaced;
  next[toIndex] = moved;
  return next;
}

/** 队首条目（FIFO：只发队首，顺序不可打乱）。 */
export function headOfQueue(queue: QueuedComposerMessage[]): QueuedComposerMessage | null {
  return queue[0] ?? null;
}

/**
 * 把网关条目收敛成本地形状。
 *
 * 附件元数据随条目保留；任一附件缺少 artifactId 时标记为需要重新选择附件，
 * 避免自动 flush 时静默丢附件或反复失败。文本为空也保留——它可能是纯附件消息的
 * 遗留条目，丢掉会让用户看到「队列里明明有过」却查无此事。
 */
export function toQueuedComposerMessage(item: ComposerQueueItem): QueuedComposerMessage {
  const attachmentItems = item.attachmentItems ?? [];
  return {
    attachmentItems,
    enqueuedAt: item.enqueuedAt,
    id: item.id,
    requiresAttachmentRebind:
      item.requiresAttachmentRebind || attachmentItems.some((attachment) => !attachment.artifactId),
    text: item.text,
  };
}

/**
 * 把 `createComposerQueueClient().claim()` 的返回值收敛成四态。
 *
 * `claimed: false` 不是失败，是正常结果。旧网关不返回 `reason`，此时按「他端持有」
 * 处理——与 web-client 的归一化口径逐字一致，不在这里另立一套判定。
 */
export function resolveQueueClaimOutcome(result: {
  claimed: boolean;
  reason?: 'held_by_other' | 'session_running';
}): QueueClaimOutcome {
  if (result.claimed) {
    return { kind: 'claimed' };
  }
  return result.reason === 'session_running'
    ? { kind: 'session-running' }
    : { kind: 'held-by-other' };
}

/**
 * 认领结局 → 动作。
 *
 * `session-running` 与 `failed` 都走退避：前者说明会话仍被单飞锁占用（此刻发出去必被
 * 拒成 SESSION_ALREADY_RUNNING），后者说明状态未知。两种情况都**不能**丢条目——丢了
 * 就是用户消息永久消失。
 */
export function resolveQueueFlushAction(outcome: QueueClaimOutcome): QueueFlushAction {
  if (outcome.kind === 'claimed') {
    return { kind: 'send' };
  }
  if (outcome.kind === 'held-by-other') {
    return { kind: 'drop-local' };
  }
  return { kind: 'backoff', retryAfterMs: QUEUE_FLUSH_RETRY_MS };
}
