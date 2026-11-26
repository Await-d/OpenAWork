/**
 * final-round-confirmation.ts — 收尾后向服务端确认「这一轮的最终回复」已落库
 *
 * 为什么需要这个模块：
 *
 * 网关按轮持久化助手消息，而 `done` 是在 `finalizeAssistant` **之前**发给客户端的
 * （见 `routes/stream-model-round.ts` 的 `input.writeChunk` / `finalizeAssistant` 顺序）。
 * 也就是说「客户端已收尾」永远早于「服务端已落库」。正常情况下这条时间差只有毫秒级，
 * 收尾后那次延迟快照（800ms）就能把服务端版本取回来。
 *
 * 但只要最后一轮的正文**一个 delta 都没进到本地**（长工具执行期间传输被接管、回退
 * 连接重放窗口错位等），本地就会以「空内容」收尾：实时气泡消失、转录停在上一轮的
 * 工具卡片上，而收尾快照此刻又可能早于落库 —— 这一次错过之后就再没有任何路径去
 * 重新对账（`/recovery` 的周期轮询只在会话 running 时跑），用户只能整页刷新。
 *
 * 本模块把「一次性延迟快照」升级为「有界确认」：按退避重试，直到服务端快照里确实
 * 出现本次请求 `clientRequestId` 对应的助手消息为止。判定只认请求身份（服务端就是这么
 * 写的：终轮用裸 `clientRequestId`，中间轮用 `${clientRequestId}:assistant:<round>`），
 * 不做正文比较 —— 正文可能被上游改写 / 脱敏，按内容判会误判为「还没落库」而白重试。
 */

import type { ChatMessage } from '../../../components/conversation-runtime/messages/message-model.js';
import { logger } from '../../../utils/log/logger.js';

/**
 * 确认重试的退避节奏（毫秒）。
 *
 * 三档合计 ≈ 7.8s：既覆盖「落库慢 / 事件循环被大工具输出占住」的尾延迟，
 * 又不会在真正没有终轮（例如上游只回了工具调用）时长期空转。
 */
export const FINAL_ROUND_CONFIRM_DELAYS_MS = [800, 2000, 5000] as const;

/**
 * 这一轮（不是整个请求）是否有可渲染内容。
 *
 * 收尾时用它区分两件事：
 * - 有内容 → 正常定稿，把本轮写成一条助手消息；
 * - 没内容 → **不要**写一条空助手消息（它没有任何可见输出，却会占住「最新消息」
 *   的位置、并让后续快照把真正的回复判成重复），改为向服务端确认。
 *
 * 注意「轮」的口径：`liveToolCallCount` 只统计**本轮**尚未提交的工具调用。
 * 请求级的 `toolCallIds` 不能拿来判，否则「上一轮跑过 bash、这一轮正文全丢」
 * 会被误判成有内容（正是本模块要修的那个形态）。
 */
export function hasRenderableRoundContent(input: {
  accumulatedSegments: number;
  accumulatedText: string;
  accumulatedThinking: string;
  liveToolCallCount: number;
}): boolean {
  return (
    input.accumulatedText.trim().length > 0 ||
    input.accumulatedThinking.trim().length > 0 ||
    input.liveToolCallCount > 0 ||
    input.accumulatedSegments > 0
  );
}

/**
 * 收尾时该不该走「向服务端确认终轮」。
 *
 * 这是「哪条收尾需要确认」的**唯一裁决处**（`run-send-message` 与测试共用），三个条件
 * 各自有非平凡的理由，散在调用处很容易被后续改动开一个口：
 * - `cancelled`：用户主动停止，内容本来就可能不完整，不需要拿服务端版本覆盖；
 * - `error`：该终态不走 `onError` 回调，错误只能靠定稿消息的 status 呈现，
 *   吐掉那次定稿等于把错误彻底静音；
 * - 本轮有内容：正常定稿即可，确认是多余的往返。
 */
export function shouldRequestFinalRoundConfirmation(input: {
  stopReason: string;
  wasCancelled: boolean;
  roundHasRenderableContent: boolean;
}): boolean {
  if (input.wasCancelled) {
    return false;
  }
  if (input.stopReason === 'error') {
    return false;
  }
  return !input.roundHasRenderableContent;
}

/**
 * 服务端快照里是否已有「本次请求的终轮」助手消息。
 *
 * 只认裸 `clientRequestId`：网关的终轮写入用的是请求 id 本身
 * （`finalizeAssistant` 里 `reason === 'tool_use'` 才会追加 `:assistant:<round>`），
 * 所以中间轮不会被误当成终轮。请求 id 为空时一律返回 false —— 没有身份就无法确认，
 * 交给下一档重试 / 下一次自然对账。
 */
export function snapshotContainsRequestFinalRound(
  messages: ChatMessage[],
  clientRequestId: string | null | undefined,
): boolean {
  const requestId = clientRequestId?.trim() ?? '';
  if (requestId.length === 0) {
    return false;
  }
  return messages.some(
    (message) => message.role === 'assistant' && message.clientRequestId === requestId,
  );
}

export interface ConfirmFinalRoundPersistedInput {
  /** 本次请求 id；缺失时直接放弃（没有身份就无从确认）。 */
  clientRequestId: string | null | undefined;
  /** 覆盖默认退避节奏（测试用）。 */
  delaysMs?: readonly number[];
  /** 每次重试前的归属校验：会话已切走 / 视图已换时立刻停手。 */
  isStillCurrent: () => boolean;
  /**
   * 触发一次快照加载，并把**服务端视图**（归一化后、未经本地合流）交给回调。
   * 加载本身仍会照常与本地状态合流，这里只是额外观察服务端那一份。
   */
  loadSnapshot: (onSnapshot: (messages: ChatMessage[]) => void) => Promise<void>;
  /** 可注入的等待实现（测试用）。 */
  sleep?: (delayMs: number) => Promise<void>;
}

export interface ConfirmFinalRoundPersistedResult {
  attempts: number;
  confirmed: boolean;
}

/**
 * 有界确认：按退避重试加载快照，直到服务端出现本次请求的终轮。
 *
 * 语义约束：
 * - 每次重试都**先等再问**：收尾瞬间就问等同于没问（落库还没发生）；
 * - 命中即停，最多 `delaysMs.length` 次；
 * - **单档失败不终结整链**（超时 / 抖动是常态，下一档往往就成功），总请求数仍有上界；
 * - 放弃时**不抛错**：这是兜底路径，不能把「确认没问成」升级成发送失败。
 */
export async function confirmFinalRoundPersisted(
  input: ConfirmFinalRoundPersistedInput,
): Promise<ConfirmFinalRoundPersistedResult> {
  const requestId = input.clientRequestId?.trim() ?? '';
  if (requestId.length === 0) {
    return { attempts: 0, confirmed: false };
  }
  const delays = input.delaysMs ?? FINAL_ROUND_CONFIRM_DELAYS_MS;
  const sleep =
    input.sleep ??
    ((delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs)));

  let attempts = 0;
  for (const delay of delays) {
    await sleep(delay);
    if (!input.isStillCurrent()) {
      return { attempts, confirmed: false };
    }
    attempts += 1;
    let confirmed = false;
    try {
      await input.loadSnapshot((messages) => {
        confirmed = snapshotContainsRequestFinalRound(messages, requestId);
      });
    } catch (error) {
      // 单档失败**不终结整链**：`getRecovery` 走 `fetchWithTimeout`，一次超时 / 网关抖动
      // 非常常见，而下一档往往就能成功——在第一次失败就放弃，等于把「有界重试」降级成
      // 「一次机会」。总请求数仍有 `delays.length` 上界，不会放大故障。
      logger.warn(
        'final round confirmation attempt failed',
        `attempt=${attempts} of ${delays.length}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      continue;
    }
    if (confirmed) {
      return { attempts, confirmed: true };
    }
  }
  // 退避用尽仍未命中：与调用方的「收尾时本轮无内容」告警组成完整排障链。
  logger.warn('final round confirmation gave up', `attempts=${attempts}`);
  return { attempts, confirmed: false };
}
