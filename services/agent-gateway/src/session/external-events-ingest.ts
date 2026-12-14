import { z } from 'zod';

/**
 * `POST /sessions/:sessionId/external-events` 的入站契约（L2-1）。
 *
 * 契约全文见 `.agentdocs/runtime/261208-CLI双模接入与首启引导方案/L2-protocol.md`。
 *
 * 这一层只负责**信封**：谁发的、哪一轮 run、第几条、是事件还是收尾。
 * 事件体（`RunEvent` 的 16 个变体）由 L2-4 收紧 —— 现在用「非空对象 + 可辨识 kind」
 * 放行，而不是 `z.unknown()` 全放。理由：信封校验错了会让游标算错，后果是消息丢失或重复；
 * 事件体校验错了只影响单条渲染，可以后补。
 */

/** 单批最多携带的事件数。超出由 CLI 自行分片（见契约 §2）。 */
export const MAX_EVENTS_PER_BATCH = 200;

/** 一次 run 的收尾类型，与网关既有 `RunEventBookend` 的 7 个变体对齐。 */
export const BOOKEND_KINDS = [
  'run_completed',
  'run_cancelled',
  'run_failed',
  'interaction_wait',
  'interaction_resumed',
  'tool_handoff',
  'permission_paused',
] as const;

export type BookendKind = (typeof BOOKEND_KINDS)[number];

/**
 * 事件体：必须是带 `type` 的对象。
 *
 * **注意字段名不对称**：事件体用 `type`（`StreamXxxChunk` 的判别字段，
 * 如 `text_delta` / `tool_result` / `permission_asked`），而 bookend 用 `kind`
 * （`RunEventBookend`，如 `run_completed`）。两者不是同一个字段，混用会让网关
 * 收下一条永远渲染不出来的事件。
 *
 * 这里只校验「存在且非空」；25 个具体取值域属于 L2-4 的映射表，收紧时改这一处。
 */
const eventBodySchema = z
  .record(z.unknown())
  .refine((body) => typeof body['type'] === 'string' && body['type'].length > 0, {
    message: 'event body must carry a non-empty `type`',
  });

const bookendSchema = z
  .object({
    kind: z.enum(BOOKEND_KINDS),
  })
  .passthrough();

/**
 * 一条投递项：`event` 与 `bookend` 恰好一个。
 * 两者都给或都不给都是 400 —— 含糊的输入不该由服务端猜。
 */
const deliverySchema = z
  .object({
    seq: z.number().int().min(1),
    event: eventBodySchema.optional(),
    bookend: bookendSchema.optional(),
  })
  .strict()
  .refine((item) => (item.event === undefined) !== (item.bookend === undefined), {
    message: 'exactly one of `event` / `bookend` is required',
  });

export const externalEventsBatchSchema = z
  .object({
    /** 固定 `cli`，留出未来 desktop / 其他来源。 */
    source: z.literal('cli'),
    /** 一次 run 一个，由 CLI 生成；幂等域就是它。 */
    clientRequestId: z.string().min(1),
    events: z.array(deliverySchema).min(1).max(MAX_EVENTS_PER_BATCH),
  })
  .strict()
  .superRefine((batch, ctx) => {
    // 批内 seq 必须**连续递增**，但不必从 1 起 —— 增量投递 `[7,8,9]` 是正常形状。
    //
    // 只校验「批内相邻两条是否 +1」，起点交给 ledger 判断：
    // - 批内跳号 `[1,3]` → 400（请求构造错了）
    // - 批内连续但起点大于服务端期望 `[5,6]` → 409 cursor_gap（传输丢了）
    //
    // 这两种错误必须回不同状态码：前者 CLI 改代码，后者 CLI 补发。
    batch.events.forEach((item, index) => {
      if (index === 0) {
        return;
      }
      const previous = batch.events[index - 1];
      if (previous === undefined || item.seq === previous.seq + 1) {
        return;
      }
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['events', index, 'seq'],
        message: `seq must follow the previous item (${previous.seq} + 1), got ${item.seq}`,
      });
    });

    // bookend 只能是最后一条：收尾之后还带事件，说明 CLI 侧状态已经乱了。
    const bookendIndex = batch.events.findIndex((item) => item.bookend !== undefined);
    if (bookendIndex !== -1 && bookendIndex !== batch.events.length - 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['events', bookendIndex, 'bookend'],
        message: 'a bookend must be the last item in the batch',
      });
    }
  });

export type ExternalEventsBatch = z.infer<typeof externalEventsBatchSchema>;
export type Delivery = z.infer<typeof deliverySchema>;

/** 入站失败的分类。路由据此选状态码，ledger 只抛不带 HTTP 概念的错误。 */
export type IngestErrorCode = 'bad_request' | 'cursor_gap' | 'run_closed';

export class IngestError extends Error {
  readonly code: IngestErrorCode;
  readonly statusCode: number;
  /** `cursor_gap` 时告诉 CLI 该从哪重发。 */
  readonly expected?: number;
  /** `cursor_gap` 时告诉 CLI 它发到了哪。 */
  readonly got?: number;

  constructor(code: IngestErrorCode, message: string, extra?: { expected?: number; got?: number }) {
    super(message);
    this.name = 'IngestError';
    this.code = code;
    this.statusCode = code === 'bad_request' ? 400 : 409;
    this.expected = extra?.expected;
    this.got = extra?.got;
  }
}

export interface AcceptResult {
  /** 新接受的条数。 */
  accepted: number;
  /** 已存在而跳过的条数。重复不报错 —— CLI 因此可以无脑重试。 */
  duplicates: number;
  cursor: { clientRequestId: string; seq: number };
  /**
   * 新接受的条目在 `batch.events` 里的下标。
   *
   * 落库必须只处理这些：`accepted` 是个数字，光靠它无法区分「哪几条是新的」，
   * 全量重放会把重复项写第二遍。
   */
  acceptedIndexes: number[];
}

interface RunState {
  /** 下一条期望的 seq。 */
  nextSeq: number;
  /** 已收到 bookend，不再接受该 run 的新事件。 */
  closed: boolean;
}

/**
 * 幂等账本：`(sessionId, clientRequestId)` → 游标状态。
 *
 * 内存实现，进程重启即失效 —— 这是 L2-1 的刻意边界。L2-2 会把它换成持久化版本，
 * 接口保持不变，这样幂等规则（本类）与存储（L2-2）可以分别测试。
 *
 * 语义要点：
 * - `seq < nextSeq` → 重复，计入 `duplicates`，**不报错**（重试安全）
 * - `seq === nextSeq` → 接受，游标前进
 * - `seq > nextSeq` → `cursor_gap`，**网关不回填空洞**
 *
 * 不回填的理由：事件序必须与实际执行序一致。网关替 CLI 补一条它没发过的事件，
 * Web 端就会看到一条本地根本不存在的记录，之后对账永远对不上。
 */
export class ExternalEventLedger {
  readonly #runs = new Map<string, Map<string, RunState>>();

  accept(sessionId: string, batch: ExternalEventsBatch): AcceptResult {
    const runs = this.#runs.get(sessionId) ?? new Map<string, RunState>();
    this.#runs.set(sessionId, runs);

    const existing = runs.get(batch.clientRequestId);
    if (existing?.closed === true) {
      throw new IngestError(
        'run_closed',
        `run ${batch.clientRequestId} already received its bookend`,
      );
    }

    const state: RunState = existing ?? { nextSeq: 1, closed: false };
    runs.set(batch.clientRequestId, state);

    let accepted = 0;
    let duplicates = 0;
    const acceptedIndexes: number[] = [];

    for (const [index, item] of batch.events.entries()) {
      if (item.seq < state.nextSeq) {
        duplicates += 1;
        continue;
      }
      if (item.seq > state.nextSeq) {
        throw new IngestError('cursor_gap', `expected seq ${state.nextSeq}, got ${item.seq}`, {
          expected: state.nextSeq,
          got: item.seq,
        });
      }
      state.nextSeq += 1;
      accepted += 1;
      acceptedIndexes.push(index);
      if (item.bookend !== undefined) {
        state.closed = true;
      }
    }

    return {
      accepted,
      duplicates,
      cursor: { clientRequestId: batch.clientRequestId, seq: state.nextSeq - 1 },
      acceptedIndexes,
    };
  }

  /** 该 run 的当前游标；未见过返回 `undefined`。给测试和 L2-6 的重连对账用。 */
  cursorOf(sessionId: string, clientRequestId: string): number | undefined {
    const state = this.#runs.get(sessionId)?.get(clientRequestId);
    return state === undefined ? undefined : state.nextSeq - 1;
  }

  /** 测试用：清空全部状态。 */
  reset(): void {
    this.#runs.clear();
  }
}
