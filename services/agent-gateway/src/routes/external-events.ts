import { createHash, timingSafeEqual } from 'node:crypto';
import type { RunEvent } from '@openAwork/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { sqliteGet, sqliteRun } from '../infra/db.js';
import { ApiError } from '../infra/error-response.js';
import {
  ExternalEventLedger,
  type ExternalEventsBatch,
  IngestError,
  externalEventsBatchSchema,
} from '../session/external-events-ingest.js';
import { publishSessionRunEvent } from '../session/session-run-events.js';
import { resolveCliUserId } from './openai-compat.js';

/**
 * `POST /sessions/:sessionId/external-events` —— CLI 把本地 run 的事件镜像到网关（L2-1）。
 *
 * 契约见 `.agentdocs/runtime/261208-CLI双模接入与首启引导方案/L2-protocol.md`。
 *
 * 这一层做四件事：鉴权、校验、幂等判定、把**新接受**的事件写进 run 事件表并广播。
 *
 * 落库复用 `session-run-events.ts` 的 `publishSessionRunEvent`（先 flush 队列再写行，
 * 并尊重 `meta.seq`），不自己碰 SQL —— 那张表有保留期、seq 游标、批处理队列等既有约束。
 *
 * **bookend 转成对应 chunk 再落库**：网关的 bookend 是**派生**的
 * （`deriveRunEventBookend` 从 `done`/`error` chunk 推导），不是独立数据。
 * 直接写 bookend 会制造双真相源且推导函数读不到它，详见 `bookendToRunEvent`。
 */

/** 与 `routes/openai-compat.ts` 共用同一个 env：CLI 只配一个 key。 */
const CLI_TOKEN_ENV = 'OPENAWORK_CLI_API_KEY';

/** 进程内账本。L2-2 换成持久化实现时，替换这一处即可。 */
const ledger = new ExternalEventLedger();

/** 测试用：清空账本，避免用例之间互相污染。 */
export const resetExternalEventsLedger = (): void => {
  ledger.reset();
};

const readCliToken = (): string => (globalThis.process?.env[CLI_TOKEN_ENV] ?? '').trim();

/**
 * 定长比较：两边都摘要成 32 字节再比，避免长度差异泄露密钥长度。
 * 与 `openai-compat.ts` 同款 —— 那个是模块私有，无法复用，所以这里复述。
 */
const tokenMatches = (expected: string, actual: string): boolean => {
  const left = createHash('sha256').update(expected).digest();
  const right = createHash('sha256').update(actual).digest();
  return timingSafeEqual(left, right);
};

/** 从 `Authorization: Bearer <t>` 或 `x-api-key: <t>` 取调用方凭据。 */
const readRequestToken = (request: FastifyRequest): string => {
  const authorization = request.headers.authorization;
  if (typeof authorization === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match !== null) {
      return (match[1] ?? '').trim();
    }
  }
  const apiKey = request.headers['x-api-key'];
  return typeof apiKey === 'string' ? apiKey.trim() : '';
};

/**
 * CLI 凭据校验。两条 CLI 路由（事件投递、镜像记录）共用。
 *
 * 返回 `null` 表示通过；否则是已经发好的错误响应（调用方直接 return 它）。
 */
const requireCliCredential = (
  request: FastifyRequest,
  reply: FastifyReply,
): FastifyReply | null => {
  const expected = readCliToken();
  if (expected.length === 0) {
    return reply.code(503).send({
      name: 'InternalError',
      data: {
        message: `CLI access is disabled: set ${CLI_TOKEN_ENV} in the gateway environment and restart.`,
        code: 'cli_key_absent',
      },
    });
  }
  const actual = readRequestToken(request);
  if (actual.length === 0 || !tokenMatches(expected, actual)) {
    return reply.code(401).send({
      name: 'Unauthorized',
      data: { message: 'missing or invalid CLI credential', code: 'unauthorized' },
    });
  }
  return null;
};

/** 建镜像记录时允许携带的元数据。全部可选 —— CLI 能拿到多少就带多少。 */
const mirrorSessionSchema = z
  .object({
    sessionId: z.string().min(1),
    title: z.string().optional(),
    cwd: z.string().optional(),
    model: z.string().optional(),
  })
  .strict();

export async function externalEventsRoutes(app: FastifyInstance): Promise<void> {
  /**
   * `POST /sessions/external-mirror` —— 为 CLI 会话建网关侧的镜像记录（L2-5）。
   *
   * 与 `POST /sessions` 分开的理由：那条路由走 JWT（Web/Desktop 用户），CLI 只有
   * API key，且不传完整的 `metadata`。混在一条路由里会变成两套鉴权 + 两套 schema
   * 的 if/else，两边都不好维护。
   *
   * 幂等：同一 `sessionId` 重复调用返回 200 `{ created: false }`。**归属不一致时
   * 返回 403** —— 否则任何持有 CLI key 的调用方都能抢注别人的 session id。
   */
  app.post('/sessions/external-mirror', async (request: FastifyRequest, reply: FastifyReply) => {
    const denied = requireCliCredential(request, reply);
    if (denied !== null) {
      return denied;
    }

    // 归属账号：CLI 建的记录必须与它发的事件落在同一个 owner 下。
    const owner = resolveCliUserId();
    if ('error' in owner) {
      return reply.code(409).send({
        name: 'Conflict',
        data: { message: owner.error, code: 'cli_user_unresolved' },
      });
    }

    const parsed = mirrorSessionSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError(400, 'BadRequest', 'invalid mirror session', {
        kind: 'Body',
        issues: parsed.error.issues,
      });
    }

    const { sessionId, title, cwd, model } = parsed.data;
    const existing = sqliteGet<{ user_id: string }>(
      'SELECT user_id FROM sessions WHERE id = ? LIMIT 1',
      [sessionId],
    );
    if (existing !== undefined) {
      if (existing.user_id !== owner.userId) {
        return reply.code(403).send({
          name: 'Conflict',
          data: {
            message: `session ${sessionId} already belongs to another account`,
            code: 'session_owned_by_other_user',
          },
        });
      }
      return reply.code(200).send({ created: false, sessionId });
    }

    sqliteRun(`INSERT INTO sessions (id, user_id, title, metadata_json) VALUES (?, ?, ?, ?)`, [
      sessionId,
      owner.userId,
      title ?? null,
      JSON.stringify({ source: 'cli', ...(cwd ? { cwd } : {}), ...(model ? { model } : {}) }),
    ]);
    return reply.code(201).send({ created: true, sessionId });
  });

  app.post(
    '/sessions/:sessionId/external-events',
    async (request: FastifyRequest, reply: FastifyReply) => {
      // 1-2. 凭据：未配置 key → 503（网关默认监听 0.0.0.0，缺省放行等于把事件写入面
      // 敞开），不匹配 → 401。与 /sessions/external-mirror 共用同一个校验函数 ——
      // 两条路由的失败语义必须一致，否则「建记录能过、发事件 401」这种不对称会让排查
      // 从错误的一端开始。
      const denied = requireCliCredential(request, reply);
      if (denied !== null) {
        return denied;
      }

      // 3. 信封校验失败 → 400（带 zod issues，CLI 侧能直接定位字段）。
      const parsed = externalEventsBatchSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ApiError(400, 'BadRequest', 'invalid external events batch', {
          kind: 'Body',
          issues: parsed.error.issues,
        });
      }

      // 4. 镜像记录必须先存在（契约 §4）。落库会按 sessionId 查 owner，查不到时
      //    写进去的是一条无主事件 —— 对账时永远找不到归属，而且不会有任何报错。
      const { sessionId } = request.params as { sessionId: string };
      const session = sqliteGet<{ id: string }>('SELECT id FROM sessions WHERE id = ? LIMIT 1', [
        sessionId,
      ]);
      if (session === undefined) {
        return reply.code(404).send({
          name: 'NotFound',
          data: {
            message: `session ${sessionId} has no mirror record; create it before sending events`,
            code: 'session_not_found',
          },
        });
      }

      // 5. 幂等判定。`cursor_gap` / `run_closed` 都是 409，靠 `data.code` 区分 ——
      //    CLI 对前者的应对是「从 expected 重发」，对后者是「不重试」，行为不同，
      //    所以状态码之外必须带机器可读的 code。
      try {
        const { acceptedIndexes, ...result } = ledger.accept(sessionId, parsed.data);
        // 只落库**新接受**的那些：全量重放会把重复项写第二遍。
        persistAcceptedEvents(sessionId, parsed.data, acceptedIndexes);
        // `acceptedIndexes` 是落库用的内部下标，不进响应 —— 契约 §2 定义的
        // 成功体只有 `accepted` / `duplicates` / `cursor` 三个字段。
        return reply.code(200).send(result);
      } catch (error) {
        if (!(error instanceof IngestError)) {
          throw error;
        }
        return reply.code(error.statusCode).send({
          name: error.statusCode === 409 ? 'Conflict' : 'BadRequest',
          data: {
            message: error.message,
            code: error.code,
            ...(error.expected === undefined ? {} : { expected: error.expected }),
            ...(error.got === undefined ? {} : { got: error.got }),
          },
        });
      }
    },
  );
}

/**
 * 把新接受的事件写进 run 事件表并广播。
 *
 * `publishSessionRunEvent` 内部会先 flush 队列再落库，且**尊重 `meta.seq`**
 * （`persistRunEventRow` 的 `meta?.seq ?? …`）—— 这正是契约要的：seq 由 CLI 持有，
 * 网关不自增。
 */
function persistAcceptedEvents(
  sessionId: string,
  batch: ExternalEventsBatch,
  indexes: readonly number[],
): void {
  for (const index of indexes) {
    const item = batch.events[index];
    if (item === undefined) {
      continue;
    }

    const event =
      item.event !== undefined
        ? (item.event as unknown as RunEvent)
        : item.bookend !== undefined
          ? bookendToRunEvent(item.bookend)
          : null;
    if (event === null) {
      continue;
    }

    publishSessionRunEvent(sessionId, event, {
      clientRequestId: batch.clientRequestId,
      seq: item.seq,
    });
  }
}

/**
 * bookend → 落库用的 `RunEvent`。
 *
 * **网关的 bookend 是派生的，不是独立数据**：`deriveRunEventBookend` 从
 * `done`/`error` chunk 推导出它（`session/run-event-envelope.ts`）。所以 bookend
 * 投递项必须转成对应的 chunk 再落库 —— 直接把 bookend 写进表会制造双真相源，
 * 而且推导函数根本读不到它。
 *
 * 五个 kind 有对应 chunk；两个没有：
 * - `interaction_wait`：由 `permission_asked` / `question_asked` chunk 推导，不需要单独写。
 * - `interaction_resumed`：`replayable: false`，本就不该进回放日志。
 */
function bookendToRunEvent(bookend: Record<string, unknown>): RunEvent | null {
  switch (bookend['kind']) {
    case 'run_completed':
      return {
        type: 'done',
        // bookend 的 stopReason 已是同一取值域；缺省按正常结束处理。
        stopReason: (bookend['stopReason'] as DoneStopReason | undefined) ?? 'end_turn',
      };
    case 'run_cancelled':
      return { type: 'done', stopReason: 'cancelled' };
    case 'run_failed':
      // bookend 不携带错误详情，给一个可读的通用说明；具体原因由 CLI 的 error
      // chunk（如果发了）承载。
      return {
        type: 'error',
        code: 'run_failed',
        message: 'CLI reported this run as failed',
      };
    case 'tool_handoff':
      return { type: 'done', stopReason: 'tool_use' };
    case 'permission_paused':
      return { type: 'done', stopReason: 'tool_permission' };
    default:
      return null;
  }
}

/** `StreamDoneChunk.stopReason` 的取值域，与 bookend 共用。 */
type DoneStopReason =
  'end_turn' | 'tool_use' | 'max_tokens' | 'error' | 'cancelled' | 'tool_permission';
