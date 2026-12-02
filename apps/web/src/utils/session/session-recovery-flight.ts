/**
 * 会话 recovery 读模型的「在途单飞（single-flight）」层。
 *
 * ## 为什么需要
 *
 * 切换会话时，同一次 commit 内有两条互不知情的链路读取**同一份** recovery：
 *
 * 1. ChatPage 的会话切换大 effect（`run-chat-session-switch-effect.ts`）
 * 2. Layout 层权限 / 提问气泡（`useLayoutShared.loadPendingInteractionState`）
 *
 * 两条链路各自 `getRecovery` 会把同一份会话快照打两遍。而 recovery 响应体是
 * 会话状态的**超集**（消息、todos、子会话、任务、待处理权限、待处理问题、
 * 活跃流），所以在途请求可以被任一后来者直接复用 —— 前提是后来者要的
 * `messageLimit` 不超过在途请求已经取到的条数。
 *
 * `useLayoutShared` 原本用 `messageLimit: 1` 省流量，但既然 ChatPage 同一时刻
 * 必然要拉一份完整快照，统一到同一个 limit 就能把「两次请求 + 1 条消息」换成
 * 「一次请求 + 10 条消息」：请求数减半，总流量不变。
 *
 * ## 刻意不做的事
 *
 * - **不做结果 TTL 缓存**：切回上一个会话必须重新拉取，快照随时可能过期。
 *   本模块只合并「同时在途」的重复请求。
 * - **不合并 `since` 不同的请求**：增量 recovery 与全量 recovery 语义不同，
 *   响应不能互换。key 里带 `since` 保证不同增量窗口各走各的。
 * - **不把调用方的 signal 透传给共享请求**：多个订阅者共享一个网络请求，
 *   任一方 abort（如快速连切会话）不应掐断其他订阅者。取消只作用于自己的
 *   await，底层请求继续跑完。
 */

import { createSessionsClient } from '@openAwork/web-client';
import type { SessionRecoveryReadModel } from '@openAwork/web-client';

export interface SessionRecoveryFlightOptions {
  gatewayUrl: string;
  token: string;
  sessionId: string;
  /** 本次调用方需要的消息条数下限。 */
  messageLimit: number;
  /**
   * 每个子会话回多少条消息（0 = 只要元数据）。**必填**：
   *
   * chat / Layout 侧只读子会话的标题 / 状态 / 条数，一个字节的转录正文都不消费；
   * 而子会话转录实测能占整个 `/recovery` 响应体的 94%（22 个子代理 / 25 MiB /
   * 公网 8 秒）。做成必填是为了让新增调用点必须显式表态——漏传一个参数就会
   * 悄悄把「回到 25 MiB」的缺陷带回来，而不是在 code review 里被看见。
   */
  childTurnLimit: number;
  /** 增量窗口起点；不同 `since` 的响应不可互换。 */
  since?: number;
  /** 只取消本次调用方的等待，不影响共享请求与其他订阅者。 */
  signal?: AbortSignal;
}

/**
 * 会话首屏 recovery 的消息条数。
 *
 * 单一来源：ChatPage 的 `INITIAL_TURN_LIMIT` 与 Layout 层权限气泡必须同值，
 * 否则两条链路的在途请求无法合并成一次往返（见文件头说明）。任何一侧改动
 * 都要同步另一侧，因此统一从本模块取值。
 */
export const SESSION_RECOVERY_MESSAGE_LIMIT = 10;

/**
 * chat / Layout 侧的**子会话**消息预算：`0` = 只回元数据（`messages: []` + `messageCount`）。
 *
 * 这两侧的消费点全都不渲染子会话正文——`buildSubAgentRunItems` 只读 id / 标题 /
 * `state_status` / 时间 / 消息条数，`buildTaskToolRuntimeLookup` 只读状态。而子会话
 * 转录实测占整个 `/recovery` 响应体 94%（22 个子代理 → 25.59 MiB → 公网单次 8.5 秒），
 * 全部是传完就丢的死重量。
 *
 * team 页要渲染层级卡片正文，走自己的 `TEAM_CONVERSATION_CHILD_TURN_LIMIT`，不复用本值。
 */
export const SESSION_RECOVERY_CHILD_TURN_LIMIT = 0;

interface InFlightRecovery {
  messageLimit: number;
  promise: Promise<SessionRecoveryReadModel>;
  controller: AbortController;
  /** 仍在等待该响应的订阅者数量；归零时真正取消底层请求。 */
  subscribers: number;
}

const inFlightRecoveries = new Map<string, InFlightRecovery>();

function buildRecoveryKey(options: SessionRecoveryFlightOptions): string {
  const since = typeof options.since === 'number' ? String(options.since) : 'full';
  // `childTurnLimit` 也必须进 key：它决定子会话消息回多少条，两份响应不可互换
  // （只按 sessionId + since 归并会让「要元数据」的调用方拿到「带完整转录」的那份，
  // 反过来则会让 team 侧拿到空 messages）。
  return `${options.gatewayUrl}\u0000${options.sessionId}\u0000${since}\u0000child:${options.childTurnLimit}`;
}

function createAbortError(): DOMException {
  return new DOMException('会话快照加载已取消', 'AbortError');
}

/**
 * 只让调用方自己的等待被 signal 打断。
 *
 * `onAbandon` 在调用方放弃等待时触发，用于递减订阅计数：共享请求不能被任一
 * 订阅者单独掐断，但最后一个订阅者离开时必须真正 `controller.abort()`，
 * 否则快速切会话后底层仍挂着没人要的网络请求。
 */
function awaitWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbandon: () => void,
): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    onAbandon();
    return Promise.reject(createAbortError());
  }

  return new Promise<T>((resolve, reject) => {
    const handleAbort = () => {
      onAbandon();
      reject(createAbortError());
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', handleAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', handleAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * 读取会话 recovery 读模型；同时在途的同 session / 同 since 请求会被合并为一次网络往返。
 *
 * 复用规则：在途请求已取的 `messageLimit` ≥ 本次需求 → 直接复用其响应；
 * 否则（调用方要的比在途的更多）独立发起，避免拿到被截断的子集冒充完整快照。
 */
export function fetchSessionRecoveryOnce(
  options: SessionRecoveryFlightOptions,
): Promise<SessionRecoveryReadModel> {
  const key = buildRecoveryKey(options);
  const existing = inFlightRecoveries.get(key);

  if (existing && existing.messageLimit >= options.messageLimit) {
    existing.subscribers += 1;
    return awaitWithSignal(existing.promise, options.signal, () => {
      existing.subscribers -= 1;
      if (existing.subscribers === 0) {
        inFlightRecoveries.delete(key);
        existing.controller.abort();
      }
    });
  }

  const controller = new AbortController();
  const request: Promise<SessionRecoveryReadModel> = createSessionsClient(
    options.gatewayUrl,
  ).getRecovery(options.token, options.sessionId, {
    messageLimit: options.messageLimit,
    childTurnLimit: options.childTurnLimit,
    ...(typeof options.since === 'number' ? { since: options.since } : {}),
    signal: controller.signal,
  });

  const entry: InFlightRecovery = {
    messageLimit: options.messageLimit,
    promise: request,
    controller,
    subscribers: 1,
  };
  inFlightRecoveries.set(key, entry);

  const settle = () => {
    if (inFlightRecoveries.get(key) === entry) {
      inFlightRecoveries.delete(key);
    }
  };
  request.then(settle, settle);

  return awaitWithSignal(request, options.signal, () => {
    entry.subscribers -= 1;
    if (entry.subscribers === 0) {
      inFlightRecoveries.delete(key);
      controller.abort();
    }
  });
}

/** 仅供测试：清空在途登记表。 */
export function resetSessionRecoveryFlightsForTesting(): void {
  inFlightRecoveries.clear();
}
