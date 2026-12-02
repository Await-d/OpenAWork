/**
 * 移动端「接入已在运行的回合」（attach）的**纯逻辑**：判定、游标、SSE 解析。
 *
 * 为什么单独拆一个零 IO / 零 React 的模块：移动端的传输层（`useGatewayClient`）
 * 依赖 RN 的 fetch 与原生模块，跑不了单元测试；而这里的三条规则恰恰是最容易算错的
 * 部分——「什么时候该接入」「从哪个 seq 开始接」「一帧 SSE 到底怎么拆」，任何一个
 * 错都会表现为「内容重复一遍」或「接入前半段消失」，且都只在真机联网时暴露。
 *
 * 与 web 侧的关系：判定与游标与
 * `apps/web/src/hooks/gateway/gateway-attach-stream.ts` 同口径（简化版——移动端没有
 * sessionStorage 快照，也没有 recovery 游标），SSE envelope 形态与网关
 * `/sessions/:id/stream/attach` 的 `buildAttachRunEnvelope` 一致：
 * `{ seq, payload: { event, ... } }`。
 */
import type { RunEvent } from '@openAwork/shared';

/**
 * attach 需要的最小活跃流快照。
 *
 * 刻意只取三个字段（而不是直接复用 web-client 的 `SessionActiveStream`）：判定与游标
 * 只依赖它们，结构越小越不容易被无关字段的变动牵连。`SessionActiveStream` 结构上可
 * 直接赋给它。
 */
export interface AttachActiveStreamSnapshot {
  clientRequestId: string;
  lastSeq: number;
  sessionId: string;
}

export interface AttachDecisionInput {
  /** `/stream/active` 给出的活跃流；`null` 表示网关侧确实没有在跑的回合。 */
  activeStream: AttachActiveStreamSnapshot | null;
  /**
   * 本端是否已持有本轮的活跃流（自己起的 WS / 已建立的 attach）。
   *
   * **仅供参考，不参与判定**——它决定的是「游标」（见 `resolveAttachAfterSeq` 的
   * `localLastSeq`），不是「要不要接」。判定若把它当条件，会让「网关在跑、本端没有流」
   * 这个唯一该接入的场景被反向排除。
   */
  hasLocalStream: boolean;
  /** 页面/App 是否在前台。后台不建连接：RN 会在切后台后掐掉网络，接了也会立刻断。 */
  isPageActive: boolean;
  sessionId: string;
}

/**
 * 是否应当接入活跃流。
 *
 * 三个条件缺一不可：网关说**有**活跃流、它属于**当前会话**、本端**在前台**。
 *
 * 为什么要判会话归属：`/stream/active` 是同步拿到的快照，而用户完全可能在请求在途
 * 期间切到别的会话——此时接入会把上一个会话的内容追加进新会话的转录。
 *
 * 为什么没有活跃流时绝不能接：`/stream/attach` 会回 409（请求的流已不再活动），
 * 接入方若把它当失败重试，就是对着一个空流无限打网关。
 */
export function shouldAttachToActiveStream(input: AttachDecisionInput): boolean {
  const { activeStream, isPageActive, sessionId } = input;
  if (!isPageActive) {
    return false;
  }
  if (!activeStream) {
    return false;
  }
  return activeStream.sessionId === sessionId;
}

export interface AttachCursorInput {
  /**
   * 本端**已经消费到**的 seq（同一 `clientRequestId` 下），没有则为 `null`。
   *
   * `null` 与 `0` 语义不同：`null` 表示「本端什么都没有」，必须从 0 重放整轮；
   * 而 0 本身也是一个合法的游标（网关 seq 从 0 开始）。
   */
  localLastSeq: number | null;
  /** 网关侧 `activeStream.lastSeq`——本轮产出的高水位。 */
  activeStreamLastSeq: number;
}

/**
 * 解析 attach 的**排他**游标（`afterSeq` 语义：`<= afterSeq` 的内容我都有了）。
 *
 * 规则（与 web 端 `Math.min(local, active)` 同口径）：
 * - 本端什么都没有 → 0，让网关把整轮重放一遍；
 * - 否则取 `min(本地已消费, 网关高水位)`。
 *
 * 为什么必须取 min：
 * - 游标**大于**服务端高水位没有意义（重放从空集合开始，其后的实时事件照常接），
 *   而一旦算得比真实消费位置大，就会**静默丢内容**——接入点之后网关认为「你已经有了」；
 * - 算小一点只是多收几条已被消费过的边界行，调用方按同一个 `seq` 过滤即可。
 * 宁可重复，不可缺失。
 */
export function resolveAttachAfterSeq(input: AttachCursorInput): number {
  if (input.localLastSeq === null) {
    return 0;
  }
  const highWater = Number.isFinite(input.activeStreamLastSeq)
    ? Math.max(0, input.activeStreamLastSeq)
    : 0;
  return Math.max(0, Math.min(input.localLastSeq, highWater));
}

/** 一条可交付给流回调的 attach 事件。 */
export interface AttachDelivery {
  /**
   * envelope 的 `seq`；裸 chunk（没有 envelope 外壳）为 `null`。
   *
   * `null` 的行**必须照常消费**：旧网关 / 中间代理可能直接下发 `RunEvent` 本体，
   * 丢它会让界面完全静默（接上了、但一条内容都没有）。
   */
  seq: number | null;
  event: RunEvent;
}

export interface AttachSseParseResult {
  /** 尚未收全的尾部（半帧），调用方必须留到下一次追加时再解析。 */
  rest: string;
  deliveries: AttachDelivery[];
}

/** SSE 的帧分隔符是空行。 */
const FRAME_SEPARATOR = '\n\n';
/** SSE 的流结束哨兵，不是一个事件。 */
const SSE_DONE_SENTINEL = '[DONE]';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 把一个 `unknown` 收窄成 `RunEvent`。
 *
 * 只以「有字符串 `type`」为判据：`RunEvent` 是十几个变体的联合，逐个校验字段会把
 * 网关新增事件类型变成移动端的硬编码门槛（新类型一到就被丢）。真正的字段消费在
 * 分派层（每个分支各自读自己的字段），未知类型自然落到「无人处理」。
 */
function asRunEvent(value: Record<string, unknown>): RunEvent | null {
  return typeof value['type'] === 'string' ? (value as unknown as RunEvent) : null;
}

/**
 * 解析单个 SSE 帧（不含结尾空行）。
 *
 * 只认 `data:` 行：`event:` / `id:` / `retry:` 与注释行都不承载正文。返回 `null`
 * 表示这帧没有可交付的事件（`[DONE]`、`attach-replay-end` 这类控制帧、合法 JSON
 * 但不是事件、或 JSON 坏帧）。**坏帧不得抛错**——一条畸形帧不该让整条实时流中断。
 */
export function parseAttachSseFrame(frame: string): AttachDelivery | null {
  const dataLines: string[] = [];
  for (const line of frame.split('\n')) {
    if (!line.startsWith('data:')) {
      continue;
    }
    dataLines.push(line.slice('data:'.length).trimStart());
  }
  if (dataLines.length === 0) {
    return null;
  }

  const raw = dataLines.join('\n');
  if (raw.length === 0 || raw === SSE_DONE_SENTINEL) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }

  const payload = parsed['payload'];
  const seq = parsed['seq'];
  if (typeof seq === 'number' && Number.isFinite(seq) && isRecord(payload)) {
    const envelopeEvent = payload['event'];
    if (isRecord(envelopeEvent)) {
      const event = asRunEvent(envelopeEvent);
      return event ? { event, seq } : null;
    }
  }

  // 裸 chunk（无 envelope）：没有游标可过滤，收到即视为有效投递。
  const bare = asRunEvent(parsed);
  return bare ? { event: bare, seq: null } : null;
}

/**
 * 消费一段 SSE 文本，返回完整的帧与剩下的半帧。
 *
 * 调用方（传输层）每次收到网络分片就 `buffer = consume(buffer).rest`，把返回的
 * `deliveries` 逐条分派——分帧必须留在这里做，因为「一帧跨两个网络分片」是常态
 * （网关一条 `text_delta` 可能被 TCP 切成几次），在分派处各自拼字符串必然拼错。
 *
 * 行尾归一化是必需的：SSE 规范允许 `\r\n`，网关目前固定发 `\n`。不做归一化的话
 * `\r\n\r\n` 切不出帧，整条流会永远攒在缓冲区里——表现是「接上了，但界面一条内容
 * 都没有」，而网络日志看起来完全正常。
 */
export function consumeAttachSseFrames(chunk: string): AttachSseParseResult {
  const normalized = chunk.replace(/\r\n/g, '\n');
  const frames = normalized.split(FRAME_SEPARATOR);
  const rest = frames.pop() ?? '';
  const deliveries: AttachDelivery[] = [];
  for (const frame of frames) {
    const delivery = parseAttachSseFrame(frame);
    if (delivery) {
      deliveries.push(delivery);
    }
  }
  return { deliveries, rest };
}
