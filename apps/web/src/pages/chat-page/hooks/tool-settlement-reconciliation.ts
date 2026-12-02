/**
 * tool-settlement-reconciliation.ts — 收尾后对账「本次回合的工具卡是否都已结算」
 *
 * 为什么需要这个模块：
 *
 * 工具卡的终态只可能来自两条通道 —— 实时 `tool_result` 事件，或快照合并
 * （`trace-codec.ts` 的 `mergePartWithSnapshot`，对 `tool` 分片是快照优先）。
 * 一旦某条 `tool_result` 在传输上没接住，就只剩快照这一条退路；而收尾时那次
 * 快照是**一次性**的（`onDone` 里的 `setTimeout(800)`）。
 *
 * 现场形态：一轮发出十几条 `bash`，其中若干条撞审批 → `done(tool_permission)` →
 * 批准后网关通过 `publishSessionRunEvent` 旁路续跑剩余调用（没有 WS/SSE，客户端
 * 只能靠 attach 恰好订阅上）。续跑那批的 `tool_result` 一旦错过，卡片就停在
 * `running`；而收尾快照只给一次机会，错过之后**没有任何路径再对账**
 * （`/recovery` 的周期轮询只在会话 running 时跑），用户只能整页刷新 ——
 * 刷新走 recovery 快照所以立刻正常，这正是「看起来卡死、刷新就好」的成因。
 *
 * 本模块把「一次赌」升级为「有界确认」：按退避重试拉快照，直到本次回合不再有
 * 未结算的工具分片为止。判据只认**本请求身份**（base `clientRequestId` 及其
 * 中间轮派生 `${clientRequestId}:assistant:<n>`），不扫无关历史 —— 否则库里那些
 * 「撞审批未批准、永远是 `pending`」的旧工具会让每一次收尾都白重试。
 *
 * 与 `final-round-confirmation.ts` 的分工：那个回答「终轮正文有没有落库」（收尾时
 * 本轮无内容），这个回答「本轮工具卡有没有结算」（收尾时有内容但工具未终态）。
 * 两者判据互斥（有工具分片就已经算「本轮有可渲染内容」），但退避骨架同构 ——
 * 刻意各自独立成文件，避免改动其中一个把另一个的语义带偏。
 */

import type {
  ChatMessage,
  ChatToolPart,
} from '../../../components/conversation-runtime/messages/message-model.js';
import { isDerivedAssistantRequestId } from '../../../components/conversation-runtime/messages/request-id.js';
import { isQuestionToolName } from '../../../components/chat/tool-call/shared/question-tool-suppression.js';
import { logger } from '../../../utils/log/logger.js';

/**
 * 对账重试的退避节奏（毫秒）。
 *
 * 首档 800ms 与既有收尾快照同值，因此**正常路径一个请求都不多发**：这一次命中就
 * 直接收工。后续三档覆盖「事件循环被大工具输出占住 / 十几次工具结果连续落库」的
 * 尾延迟，合计约 11.3s，用尽后放弃（不抛错）。
 *
 * ## 首档不得压缩（已核实，别为了「更快」改小它）
 *
 * 网关的收尾顺序是 `emitChunk(done)` → `setPersistedSessionStateStatus('idle')`
 * （见 `routes/stream.ts` 的 abort 分支 3365→3372、暂停分支 3244→3250），也就是
 * **客户端先收到 done，服务端才写 idle**。而 `loadCurrentSessionSnapshot` 对
 * `setSessionStateStatus` 这类标量写**没有** streaming 守卫（只有 messages 合并有，
 * 见 `use-session-snapshot-loader.ts`）。
 *
 * 所以把首档压到 0～250ms 会在服务端还没写 idle 时就把快照的 `running` 写回本地 ——
 * 一条正在收敛的会话被重新点亮成「进行中」，正好制造出我们要消灭的那个观感。
 * 800ms 是给「done 传输 + idle 落库」留出的余量，不是随手取的数。
 *
 * ## 为什么必须是「有界重试」而不是「一次快照」
 *
 * 空闲期的探测轮询（`use-session-recovery-polling` 的 `IDLE_RUNTIME_PROBE_MS`）
 * **只拉 `/status` 运行态、不序列化消息体**，也就是说 done 之后没有任何第二个
 * 入口会把 `message_v2` / `part_v2` 重新取一遍。这条链是收尾后唯一的对账机会。
 */
export const TOOL_SETTLEMENT_RECONCILE_DELAYS_MS = [800, 1500, 3000, 6000] as const;

/**
 * 单条工具分片是否「仍可能被服务端改写」。
 *
 * 三条口径，缺一就会把合法状态当成残留：
 * - `completed` / `failed` 是终态，不再关心；
 * - `running` **一定**要重试：回合已收尾却还有人转圈，只可能是终态没接住；
 * - `paused` 要分两种：带 `pendingPermissionRequestId` 是**用户还没批**（合法等待，
 *   重试多少次都不会变，会话此刻是 `paused` 而不是 `idle`）；不带的就是残留 ——
 *   审批已消解但结果没接住，正是要修的那一类。
 */
export function isUnsettledToolPart(part: ChatToolPart): boolean {
  // 提问不是「执行中」：它在**等用户回答**，结果由回答驱动，与「终态没接住」无关。
  // 不排除的话，每次提问暂停都会白跑满整条退避链（4 次全量 `/recovery`）——
  // 而它永远不可能因为重试而变成终态。
  if (isQuestionToolName(part.toolName)) {
    return false;
  }
  if (part.status === 'running') {
    return true;
  }
  if (part.status === 'paused') {
    return part.pendingPermissionRequestId === undefined;
  }
  return false;
}

/**
 * 该条助手消息是否属于本次请求（base 或它的中间轮派生 id）。
 *
 * 方向刻意只认「消息 id 是 base 或其派生」，不做反方向与派生↔派生的放宽 ——
 * 这里只需要「是不是同一个请求的任何一轮」，两侧都是同一 base 的派生，
 * 用 `isDerivedAssistantRequestId` 单向判定即可，不必引入配对语义。
 */
function isMessageOfRequest(message: ChatMessage, clientRequestId: string): boolean {
  const messageRequestId = message.clientRequestId;
  if (messageRequestId === undefined) {
    return false;
  }
  if (messageRequestId === clientRequestId) {
    return true;
  }
  return isDerivedAssistantRequestId(messageRequestId, clientRequestId);
}

export interface ToolSettlementProbe {
  /**
   * 快照里是否存在本次请求的助手消息。
   *
   * **这个字段不能省**：`unsettled` 为空有两种截然不同的含义 —— 「工具都结算完了」
   * 与「这一轮压根还没落库」。少了它，收尾那拍快照只要早于落库就会被判成
   * 「已结算」，重试链立刻收工，缺陷原样复现（只是从「永不重试」变成「重试一次就放弃」）。
   */
  hasRequestMessages: boolean;
  /** 仍未结算的 `toolCallId`。 */
  unsettled: string[];
}

/**
 * 探测本次请求的结算进度。
 *
 * 只扫 `parts`：实时累积与快照归一的助手消息都带 parts，而「本回合还没结算」这个
 * 判断只对流式期间产生的消息有意义。旧格式消息（只有 `content` 没有 parts）不可能
 * 是刚跑完的这一轮 —— 漏判的方向是「不重试」，安全。
 */
export function probeToolSettlement(
  messages: readonly ChatMessage[],
  clientRequestId: string | null | undefined,
): ToolSettlementProbe {
  const requestId = clientRequestId?.trim() ?? '';
  if (requestId.length === 0) {
    return { hasRequestMessages: false, unsettled: [] };
  }
  let hasRequestMessages = false;
  const unsettled = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'assistant') {
      continue;
    }
    if (!isMessageOfRequest(message, requestId)) {
      continue;
    }
    hasRequestMessages = true;
    for (const part of message.parts ?? []) {
      if (part.type !== 'tool') {
        continue;
      }
      if (isUnsettledToolPart(part)) {
        unsettled.add(part.toolCallId);
      }
    }
  }
  return { hasRequestMessages, unsettled: [...unsettled] };
}

/** 收集本次请求里仍未结算的工具 `toolCallId`（`probeToolSettlement` 的薄封装）。 */
export function collectUnsettledToolCallIds(
  messages: readonly ChatMessage[],
  clientRequestId: string | null | undefined,
): string[] {
  return probeToolSettlement(messages, clientRequestId).unsettled;
}

const DERIVED_ASSISTANT_INFIX = ':assistant:';

/**
 * 把中间轮派生 id（`<base>:assistant:<n>`）还原成请求 base id。
 *
 * 对账必须按 base 进行：`probeToolSettlement` 的匹配方向是「消息 id 等于 base，或
 * 是 base 的中间轮派生」。若直接拿某条中间轮的派生 id 去对账，同一请求的**其他轮**
 * （尤其是 base 那一轮）就都匹配不上 —— 残留工具恰好不在那一轮时会被静默漏掉。
 */
export function resolveBaseRequestId(requestId: string): string {
  const index = requestId.indexOf(DERIVED_ASSISTANT_INFIX);
  return index > 0 ? requestId.slice(0, index) : requestId;
}

/**
 * 收集「本地仍有未结算工具卡」的请求 base id（去重，按出现顺序）。
 *
 * 这是给**被动兜底**用的判据：`done` 事件若在传输上丢了，`onDone` 根本不会被调用，
 * 那条基于收尾的对账链就不会启动。此时唯一还能观察到的信号是「会话状态从
 * `running` 变成 `idle`」，而它只告诉我们「该对账了」，不告诉我们「对哪个请求」——
 * 所以要从本地消息里把身份反推出来。
 *
 * 只收 `assistant` 且带 `clientRequestId` 的消息：没有身份就无法对账。上限由
 * `limit` 控制（默认 2）——一次收尾出现多个残留请求属于异常，逐个重试没有意义。
 */
export function collectUnsettledRequestIds(
  messages: readonly ChatMessage[],
  options?: { limit?: number },
): string[] {
  const limit = options?.limit ?? 2;
  if (limit <= 0) {
    return [];
  }
  const collected = new Set<string>();
  for (const message of messages) {
    if (collected.size >= limit) {
      break;
    }
    if (message.role !== 'assistant') {
      continue;
    }
    const requestId = message.clientRequestId;
    if (requestId === undefined || requestId.trim().length === 0) {
      continue;
    }
    const hasUnsettled = (message.parts ?? []).some(
      (part) => part.type === 'tool' && isUnsettledToolPart(part),
    );
    if (!hasUnsettled) {
      continue;
    }
    collected.add(resolveBaseRequestId(requestId));
  }
  return [...collected];
}

export interface ReconcileToolSettlementInput {
  /** 本次请求 id；缺失时直接放弃（没有身份就无从区分本回合）。 */
  clientRequestId: string | null | undefined;
  /** 覆盖默认退避节奏（测试用）。 */
  delaysMs?: readonly number[];
  /** 每次重试前的归属校验：会话已切走 / 视图已换 / 新流已起时立刻停手。 */
  isStillCurrent: () => boolean;
  /** 触发一次快照加载，并把**服务端视图**交给回调（与终轮确认同一条通道）。 */
  loadSnapshot: (onSnapshot: (messages: ChatMessage[]) => void) => Promise<void>;
  /** 可注入的等待实现（测试用）。 */
  sleep?: (delayMs: number) => Promise<void>;
}

export interface ReconcileToolSettlementResult {
  attempts: number;
  settled: boolean;
  /** 用尽退避后仍未结算的 `toolCallId`（空数组表示已结算）。 */
  remaining: string[];
}

/**
 * 正在对账中的请求 id（进程内单飞）。
 *
 * 同一个请求可能**同时**被两条链启动：`onDone`（收到了 done）与
 * `useToolSettlementWatchdog`（会话落到 idle 时补一次）。两者互相不可见，而每次
 * `reconcileToolSettlement` 最多打 4 次**全量** `/recovery` —— 那是全站最贵的读接口
 * （要对每条会话做 runtime reconcile），双份纯属浪费。
 *
 * 后来者立刻让位，返回 `attempts: 0`（「已有链在跑，本次未参与」）。调用方都是
 * fire-and-forget，让位无需额外处理；真正结算由先到的那条负责。
 */
const inFlightRequestIds = new Set<string>();

/**
 * 有界对账：按退避重试加载快照，直到本次请求不再有未结算的工具分片。
 *
 * 语义约束（与 `confirmFinalRoundPersisted` 同口径）：
 * - **先等再问**：收尾瞬间就问等同于没问（落库与合并都还没发生）；
 * - 命中即停，最多 `delaysMs.length` 次；
 * - **单档失败不终结整链**（超时 / 抖动是常态，下一档往往就成功），总请求数仍有上界；
 * - 放弃时**不抛错**：这是兜底路径，不能把「对账没问成」升级成发送失败。
 * - **同 requestId 单飞**：已有链在跑时本次立即让位（`attempts: 0`、`settled: false`）。
 */
export async function reconcileToolSettlement(
  input: ReconcileToolSettlementInput,
): Promise<ReconcileToolSettlementResult> {
  const requestId = input.clientRequestId?.trim() ?? '';
  if (requestId.length === 0) {
    return { attempts: 0, settled: true, remaining: [] };
  }
  if (inFlightRequestIds.has(requestId)) {
    return { attempts: 0, settled: false, remaining: [] };
  }
  inFlightRequestIds.add(requestId);
  try {
    return await reconcileToolSettlementOnce(input, requestId);
  } finally {
    // 无论成功 / 放弃 / 抛错都必须交还名额，否则该请求**永久**无法再对账。
    inFlightRequestIds.delete(requestId);
  }
}

/** 对账链本体（由 `reconcileToolSettlement` 独占调用，不负责单飞）。 */
async function reconcileToolSettlementOnce(
  input: ReconcileToolSettlementInput,
  requestId: string,
): Promise<ReconcileToolSettlementResult> {
  const delays = input.delaysMs ?? TOOL_SETTLEMENT_RECONCILE_DELAYS_MS;
  const sleep =
    input.sleep ??
    ((delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs)));

  let attempts = 0;
  let remaining: string[] = [];
  /** 上一拍快照里有没有本次请求的消息（没有 = 落库还没发生，不能判成已结算）。 */
  let sawRequestMessages = false;
  for (const delay of delays) {
    await sleep(delay);
    if (!input.isStillCurrent()) {
      return { attempts, settled: false, remaining };
    }
    attempts += 1;
    try {
      await input.loadSnapshot((messages) => {
        const probe = probeToolSettlement(messages, requestId);
        sawRequestMessages = probe.hasRequestMessages;
        remaining = probe.unsettled;
      });
    } catch (error) {
      // 与终轮确认一致：一次超时 / 网关抖动不终结整链，下一档仍有上界内的机会。
      logger.warn(
        'tool settlement reconcile attempt failed',
        `attempt=${attempts} of ${delays.length}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      sawRequestMessages = false;
      continue;
    }
    // 两个条件同时成立才收工：本次请求的消息已落库 **且** 其工具分片全是终态。
    // 只看 `remaining` 为空会把「快照早于落库」误判成已结算（那是本次缺陷的原形态）。
    if (sawRequestMessages && remaining.length === 0) {
      return { attempts, settled: true, remaining: [] };
    }
  }
  // 退避用尽仍有残留：留痕便于定位「到底哪几条没结算」，但绝不打扰用户 ——
  // 界面此刻已可正常阅读（卡片转圈是唯一残留），下一次打开会话会自然对账。
  logger.warn(
    'tool settlement reconcile gave up',
    `attempts=${attempts} remaining=${remaining.length}: ${remaining.slice(0, 5).join(', ')}`,
  );
  return { attempts, settled: false, remaining };
}
