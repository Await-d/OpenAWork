/**
 * 待发队列的运行时胶水（fetch + state）。
 *
 * 三层分工，别混：
 * - `composer-queue.ts`：纯判定与状态迁移（可单测，无 React）；
 * - 本文件：把网关客户端、退避定时器与 React state 接起来；
 * - `ChatScreen.tsx`：只提供 `sessionId` / `token` / 发送函数，并把 `items` 交给 composer。
 *
 * **网关是唯一真相源**：本地 `items` 只是缓存。因此这里从不「发明」条目，只做三件事——
 * 水合（读）、入队 / 撤回（写）、空闲时按序消费（claim + send + remove）。
 *
 * 三条不可动的不变量（写错任何一条都会丢用户消息）：
 * 1. **claim 成功之后才动队列**。提前摘队首会在认领失败时把消息彻底弄丢。
 * 2. `claim === false` + `held_by_other` 说明**另一端正在发这一条** → 丢掉本地副本，
 *    且**绝不**就地重新水合（水合会立刻把同一条拉回来 → 认领失败 → 再水合，死循环）。
 * 3. 入队失败必须让调用方把文本退回输入框（`enqueue` 返回 `false`）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createComposerQueueClient, createRandomUuid } from '@openAwork/web-client';
import type { ComposerQueueAttachment } from '@openAwork/web-client';
import {
  appendQueuedMessage,
  headOfQueue,
  moveQueuedMessage,
  QUEUE_FLUSH_RETRY_MS,
  removeQueuedMessage,
  resolveMobileSessionBusyState,
  resolveQueueClaimOutcome,
  resolveQueueFlushAction,
  shouldFlushQueue,
  toQueuedComposerMessage,
  type QueueClaimOutcome,
  type QueueMoveDirection,
  type QueuedComposerMessage,
} from './composer-queue';

/**
 * 本设备的待发队列身份（`claim` 的持有者）。
 *
 * 放在模块级而不是组件内：ChatScreen 卸载重挂会换一个 id，而旧 id 可能还握着一条租约
 * （最长 60s）。换了 id 之后同一条条目会被判成「他端持有」，本地副本被丢掉，用户看到的是
 * 「刚排的消息自己消失了」，要等租约过期才回来。同一个进程内保持同一个 id 就能避免这类
 * 自撞。它不需要跨进程持久化：进程重启后残留租约本来就只能靠过期回收。
 */
let cachedComposerQueueClientId: string | null = null;

function resolveComposerQueueClientId(): string {
  if (cachedComposerQueueClientId === null) {
    cachedComposerQueueClientId = createRandomUuid();
  }
  return cachedComposerQueueClientId;
}

export interface UseComposerQueueOptions {
  accessToken: string | null;
  /** 会话归属校验（切会话 / 卸载后拒绝写入），与 ChatScreen 的既有守卫共用一份。 */
  canApplySessionMutation: (requestSessionId?: string) => boolean;
  gatewayUrl: string;
  /**
   * 本地是否正在跑（含图片生成）。
   *
   * 它同时是「该排队」与「该等」的判据：为真时入队要排队，为真时也不许 flush——
   * 会话在跑时发新消息必被网关单飞锁拒绝。
   */
  isStreaming: boolean;
  /** 待审批数量，用来区分 `paused`（等人工介入）与真正空闲。 */
  pendingPermissionCount: number;
  /** 待回答问题数量；与审批同属 `paused`。 */
  pendingQuestionCount?: number;
  sessionId: string;
  /**
   * 把队列里的一条消息（文本 + 附件元数据）真正发出去。返回 `false` 表示没发成——
   * 此时条目必须保留，否则用户消息会静默消失。
   */
  sendQueuedMessage: (item: QueuedComposerMessage) => Promise<boolean>;
}

export interface ComposerQueue {
  /** 入队一条消息（文本 + 已上传的附件元数据）。返回 `false` = 没落库。 */
  enqueue: (text: string, attachmentItems?: ComposerQueueAttachment[]) => Promise<boolean>;
  /** 待发条目（FIFO）。 */
  items: QueuedComposerMessage[];
  /** 撤回一条（本地先摘、服务端 best-effort）。 */
  remove: (itemId: string) => void;
  /**
   * 上移 / 下移一条，并把整队顺序同步给网关。
   *
   * 顺序决定「空闲后先发哪一条」，因此真相源必须是网关：本地先重排给出即时反馈，
   * 网关拒绝即回滚、快照过期（409）即重读。
   */
  move: (itemId: string, direction: QueueMoveDirection) => void;
}

export function useComposerQueue(options: UseComposerQueueOptions): ComposerQueue {
  const {
    accessToken,
    canApplySessionMutation,
    gatewayUrl,
    isStreaming,
    pendingPermissionCount,
    pendingQuestionCount = 0,
    sendQueuedMessage,
    sessionId,
  } = options;

  const client = useMemo(
    () => (gatewayUrl.length > 0 ? createComposerQueueClient(gatewayUrl) : null),
    [gatewayUrl],
  );

  const [items, setItems] = useState<QueuedComposerMessage[]>([]);
  /**
   * 退避重试的触发信号。
   *
   * 不用定时器直接调 `flush` 是为了避开「flush 依赖自己」的循环依赖：定时器只递增一个
   * 计数，由 flush effect 重跑。它同时保证「空闲但条目卡住」不会永远不动。
   */
  const [retryTick, setRetryTick] = useState(0);
  /** 认领 / 发送是异步的：同一时刻只允许一个 flush 在跑，否则两次 flush 会抢同一条。 */
  const flushingRef = useRef(false);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 惰性初始化：`useRef(createRandomUuid())` 会让表达式每次渲染都求值一次（值被丢弃）。
  const [clientId] = useState(resolveComposerQueueClientId);

  const scheduleRetry = useCallback((delayMs: number) => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
    }
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      setRetryTick((tick) => tick + 1);
    }, delayMs);
  }, []);

  // 卸载时必须清掉定时器：它持有本会话的闭包，组件已拆解后再跑只会白读一次网关。
  useEffect(() => {
    return () => {
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, []);

  /**
   * 进入会话时水合。
   *
   * 先清空再读：上一个会话的待发条目不属于这里，留着的后果是「在新会话里看到旧会话待发
   * 的一句话」——按下去还会以新会话的身份发出去。读失败时**保留当前本地状态**（可能是
   * 水合期间用户刚排的条目），不清空、不报错弹窗。
   */
  useEffect(() => {
    setItems([]);
    if (!client || !accessToken) {
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const remote = await client.list(accessToken, sessionId);
        if (cancelled || !canApplySessionMutation(sessionId)) {
          return;
        }
        setItems(remote.map(toQueuedComposerMessage));
      } catch (error) {
        // 水合失败不能打断会话渲染，也不能清掉本地条目（见上）。
        console.warn('移动端待发队列水合失败，保留本地状态', error);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [accessToken, canApplySessionMutation, client, sessionId]);

  const enqueue = useCallback(
    async (text: string, attachmentItems: ComposerQueueAttachment[] = []): Promise<boolean> => {
      const trimmed = text.trim();
      // 空文本且无附件不产生条目，也不算失败：用户只按了个空格不必提示错误。
      if (trimmed.length === 0 && attachmentItems.length === 0) {
        return true;
      }
      if (!client || !accessToken) {
        return false;
      }
      // 幂等键：重试 / 双端同时入队都不会在服务端产生第二条。
      const item: QueuedComposerMessage = {
        attachmentItems,
        enqueuedAt: Date.now(),
        id: createRandomUuid(),
        requiresAttachmentRebind: attachmentItems.some((attachment) => !attachment.artifactId),
        text: trimmed,
      };
      // 先乐观插入：面板要立刻有线可看，落库失败再回滚。
      setItems((prev) => appendQueuedMessage(prev, item));
      try {
        await client.enqueue(accessToken, sessionId, {
          attachmentItems: item.attachmentItems,
          itemId: item.id,
          requiresAttachmentRebind: item.requiresAttachmentRebind,
          text: item.text,
        });
        return true;
      } catch (error) {
        console.warn('移动端待发队列入队失败，回滚并退回输入框', error);
        setItems((prev) => removeQueuedMessage(prev, item.id));
        return false;
      }
    },
    [accessToken, client, sessionId],
  );

  const remove = useCallback(
    (itemId: string) => {
      // 本地先摘：撤回必须是「立刻消失」，等服务端往返会让按钮看起来失灵。
      // 服务端删失败时条目会在下次水合里重新出现，但那比「点了没反应」可解释得多。
      setItems((prev) => removeQueuedMessage(prev, itemId));
      if (!client || !accessToken) {
        return;
      }
      void client.remove(accessToken, sessionId, itemId).catch((error: unknown) => {
        console.warn('移动端待发队列条目移除失败', error);
      });
    },
    [accessToken, client, sessionId],
  );

  const move = useCallback(
    (itemId: string, direction: QueueMoveDirection) => {
      // 先算目标顺序再落地：reorder 要的是**整队**顺序，而 setState 的 updater 不一定同步执行。
      const previous = items;
      const next = moveQueuedMessage(previous, itemId, direction);
      if (next === previous) {
        return;
      }
      const previousIds = previous.map((entry) => entry.id);
      const nextIds = next.map((entry) => entry.id);
      setItems(next);
      if (!client || !accessToken) {
        return;
      }
      void client
        .reorder(accessToken, sessionId, nextIds)
        .then((applied) => {
          // null = 网关回 409：本地快照与当前队列不同集（另一端刚入队 / 消费过）。
          // 重读一次用服务端顺序覆盖，而不是把这份乐观顺序留在界面上。
          if (applied) {
            return;
          }
          return client
            .list(accessToken, sessionId)
            .then((remote) => {
              if (canApplySessionMutation(sessionId)) {
                setItems(remote.map(toQueuedComposerMessage));
              }
            })
            .catch((error: unknown) => {
              console.warn('移动端待发队列重水合失败', error);
            });
        })
        .catch((error: unknown) => {
          console.warn('移动端待发队列顺序同步失败，回滚本地顺序', error);
          if (!canApplySessionMutation(sessionId)) {
            return;
          }
          // 按 id 顺序回滚：期间新入队的条目（不在 previousIds 里）保留在队尾，
          // 直接写回整个旧数组会把它们丢掉。
          setItems((prev) => {
            const byId = new Map(prev.map((entry) => [entry.id, entry]));
            const known = new Set(previousIds);
            const restored = previousIds.flatMap((id) => {
              const entry = byId.get(id);
              return entry ? [entry] : [];
            });
            return [...restored, ...prev.filter((entry) => !known.has(entry.id))];
          });
        });
    },
    [accessToken, canApplySessionMutation, client, items, sessionId],
  );

  /**
   * 消费队首：claim → 发送 → 出队，一次一条。
   *
   * 只发队首是硬约束（顺序不能乱）；`held_by_other` 之外的失败一律保留条目并退避。
   */
  const flush = useCallback(async (): Promise<void> => {
    if (!client || !accessToken) {
      return;
    }
    // 重入保护：`items` 变化会让 flush effect 重跑，而上一次 flush 可能还在等网关。
    if (flushingRef.current) {
      return;
    }
    if (!canApplySessionMutation(sessionId)) {
      return;
    }
    const sessionBusyState = resolveMobileSessionBusyState({
      isStreaming,
      pendingPermissionCount,
      pendingQuestionCount,
    });
    if (!shouldFlushQueue({ isStreaming, queueLength: items.length, sessionBusyState })) {
      return;
    }
    const head = headOfQueue(items);
    if (!head) {
      return;
    }
    // 缺附件副本的条目不能自动发：静默丢附件不可接受，反复重试只会空转。
    // 交给用户在队列面板里撤回或重新选择附件。
    if (head.requiresAttachmentRebind) {
      return;
    }

    flushingRef.current = true;
    try {
      let outcome: QueueClaimOutcome;
      try {
        const result = await client.claim(accessToken, sessionId, head.id, { clientId });
        outcome = resolveQueueClaimOutcome(result);
      } catch (error) {
        // 没问成 = 状态未知（网关不可达 / 未登录）。此时硬发会出现「claim 失败但发送
        // 成功」的重复发送窗口，所以一律退避。
        console.warn('移动端待发队列认领失败，稍后重试', error);
        outcome = { kind: 'failed' };
      }

      const action = resolveQueueFlushAction(outcome);
      if (action.kind === 'drop-local') {
        // 另一端正在发这一条：丢掉本地副本即可。**不要**重新水合（见文件头不变量 2）。
        setItems((prev) => removeQueuedMessage(prev, head.id));
        return;
      }
      if (action.kind === 'backoff') {
        scheduleRetry(action.retryAfterMs);
        return;
      }

      let sent = false;
      try {
        sent = await sendQueuedMessage(head);
      } catch (error) {
        console.warn('移动端待发队列发送失败，保留条目', error);
        sent = false;
      }
      if (!sent) {
        // 发不出去就要交还租约：握着租约的条目要等租约过期才能被别的端接手。
        try {
          await client.releaseClaim(accessToken, sessionId, head.id, clientId);
        } catch (error) {
          // 交还失败不影响正确性（租约会自行过期），只记日志。
          console.warn('移动端待发队列发送权交还失败', error);
        }
        scheduleRetry(QUEUE_FLUSH_RETRY_MS);
        return;
      }

      setItems((prev) => removeQueuedMessage(prev, head.id));
      try {
        await client.remove(accessToken, sessionId, head.id);
      } catch (error) {
        // 服务端没删掉不会导致重复发送（条目已被消费），下次水合可能又见一次，但消息没丢。
        console.warn('移动端待发队列条目移除失败', error);
      }
    } finally {
      flushingRef.current = false;
    }
  }, [
    accessToken,
    canApplySessionMutation,
    client,
    clientId,
    isStreaming,
    items,
    pendingPermissionCount,
    pendingQuestionCount,
    scheduleRetry,
    sendQueuedMessage,
    sessionId,
  ]);

  // 空闲 + 队列非空时自动消费；`retryTick` 让退避到点后重新尝试（否则卡住的条目永远不动）。
  useEffect(() => {
    void flush();
  }, [flush, retryTick]);

  return { enqueue, items, move, remove };
}
