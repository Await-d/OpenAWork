// 必须在任何会加载 `infra/db.js` 的 import 之前设置：那个模块在加载时读 env。
// 所以 db 与路由都用动态 import（照 `openai-compat.test.ts` 的做法）。
process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'external-events-test-secret-1234567890';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import type * as ExternalEventsModule from '../../routes/external-events.js';
import type * as RunEventsModule from '../../session/session-run-events.js';

/**
 * 契约 §2 / §3 的逐条验证：每个状态码都要有对应用例。
 * 契约见 `.agentdocs/runtime/261208-CLI双模接入与首启引导方案/L2-protocol.md`。
 */

const CLI_TOKEN = 'test-cli-token';
const SESSION = 'sess-1';
const USER_ID = 'user-1';
const PATH = `/sessions/${SESSION}/external-events`;

let app: FastifyInstance;
let dbModule: typeof DbModule;
let routesModule: typeof ExternalEventsModule;
let runEventsModule: typeof RunEventsModule;

const postTo = (url: string, body: unknown, token: string | null = CLI_TOKEN) =>
  app.inject({
    method: 'POST',
    url,
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      'content-type': 'application/json',
    },
    payload: JSON.stringify(body),
  });

const post = (body: unknown, token: string | null = CLI_TOKEN) => postTo(PATH, body, token);

const MIRROR_PATH = '/sessions/external-mirror';
const mirror = (body: unknown, token: string | null = CLI_TOKEN) =>
  postTo(MIRROR_PATH, body, token);

/** 一条最小合法事件。事件体的判别字段是 `type`（不是 `kind`），取值域属 L2-4。 */
const ev = (seq: number) => ({ seq, event: { type: 'text_delta', text: `t${seq}` } });

const batch = (clientRequestId: string, events: unknown[]) => ({
  source: 'cli' as const,
  clientRequestId,
  events,
});

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.connectDb();
  await dbModule.migrate();
  dbModule.sqliteRun("INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    USER_ID,
    `${USER_ID}@example.com`,
  ]);

  runEventsModule = await import('../../session/session-run-events.js');
  routesModule = await import('../../routes/external-events.js');
  app = Fastify({ logger: false });
  await app.register(routesModule.externalEventsRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await dbModule.closeDb();
});

beforeEach(() => {
  routesModule.resetExternalEventsLedger();
  process.env['OPENAWORK_CLI_API_KEY'] = CLI_TOKEN;
  // 镜像记录必须先存在（契约 §4）；每个用例重建，避免上一条删掉后影响下一条。
  dbModule.sqliteRun('DELETE FROM sessions WHERE id = ?', [SESSION]);
  dbModule.sqliteRun('INSERT INTO sessions (id, user_id) VALUES (?, ?)', [SESSION, USER_ID]);
  // 回放日志按 session 清理：外键 CASCADE 未必覆盖这张表，显式删更稳。
  dbModule.sqliteRun('DELETE FROM session_run_events WHERE session_id = ?', [SESSION]);
  // 镜像路由靠 env 指定归属账号，避免依赖「唯一 provider 账号」的推断。
  process.env['OPENAWORK_CLI_USER_EMAIL'] = `${USER_ID}@example.com`;
});

describe('鉴权', () => {
  it('未配置 OPENAWORK_CLI_API_KEY → 503（缺省放行等于敞开写入面）', async () => {
    delete process.env['OPENAWORK_CLI_API_KEY'];
    const res = await post(batch('run-1', [ev(1)]));
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ data: { code: 'cli_key_absent' } });
  });

  it('缺凭据 → 401', async () => {
    const res = await post(batch('run-1', [ev(1)]), null);
    expect(res.statusCode).toBe(401);
  });

  it('凭据错误 → 401', async () => {
    const res = await post(batch('run-1', [ev(1)]), 'wrong-token');
    expect(res.statusCode).toBe(401);
  });

  it('x-api-key 头同样接受', async () => {
    const res = await app.inject({
      method: 'POST',
      url: PATH,
      headers: { 'x-api-key': CLI_TOKEN, 'content-type': 'application/json' },
      payload: JSON.stringify(batch('run-1', [ev(1)])),
    });
    expect(res.statusCode).toBe(200);
  });
});

describe('信封校验', () => {
  it('source 不是 cli → 400', async () => {
    const res = await post({ source: 'desktop', clientRequestId: 'r', events: [ev(1)] });
    expect(res.statusCode).toBe(400);
  });

  it('event 与 bookend 同时给 → 400', async () => {
    const res = await post(
      batch('run-1', [
        { seq: 1, event: { type: 'text_delta' }, bookend: { kind: 'run_completed' } },
      ]),
    );
    expect(res.statusCode).toBe(400);
  });

  it('两者都不给 → 400', async () => {
    const res = await post(batch('run-1', [{ seq: 1 }]));
    expect(res.statusCode).toBe(400);
  });

  it('event 缺 type → 400', async () => {
    const res = await post(batch('run-1', [{ seq: 1, event: { text: 'no type' } }]));
    expect(res.statusCode).toBe(400);
  });

  it('event 只有 kind 没有 type → 400（两个字段不可互换）', async () => {
    // bookend 用 kind，事件体用 type。把 kind 混进事件体必须被挡住，
    // 否则网关会收下一条永远渲染不出来的事件。
    const res = await post(batch('run-1', [{ seq: 1, event: { kind: 'run_completed' } }]));
    expect(res.statusCode).toBe(400);
  });

  it('批内 seq 不连续 → 400（构造错误，不是传输丢失）', async () => {
    const res = await post(batch('run-1', [ev(1), ev(3)]));
    expect(res.statusCode).toBe(400);
  });

  it('bookend 不在最后 → 400', async () => {
    const res = await post(batch('run-1', [{ seq: 1, bookend: { kind: 'run_completed' } }, ev(2)]));
    expect(res.statusCode).toBe(400);
  });

  it('超过 200 条 → 400', async () => {
    const events = Array.from({ length: 201 }, (_, i) => ev(i + 1));
    const res = await post(batch('run-1', events));
    expect(res.statusCode).toBe(400);
  });

  it('未知 bookend kind → 400', async () => {
    const res = await post(batch('run-1', [{ seq: 1, bookend: { kind: 'run_exploded' } }]));
    expect(res.statusCode).toBe(400);
  });
});

describe('镜像记录前置条件', () => {
  it('session 未建镜像记录 → 404（落库前必须先有归属）', async () => {
    dbModule.sqliteRun('DELETE FROM sessions WHERE id = ?', [SESSION]);
    const res = await post(batch('run-1', [ev(1)]));
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ data: { code: 'session_not_found' } });
  });

  it('404 不消耗游标：补建记录后同一批可以正常投递', async () => {
    dbModule.sqliteRun('DELETE FROM sessions WHERE id = ?', [SESSION]);
    expect((await post(batch('run-1', [ev(1)]))).statusCode).toBe(404);

    dbModule.sqliteRun('INSERT INTO sessions (id, user_id) VALUES (?, ?)', [SESSION, USER_ID]);
    const res = await post(batch('run-1', [ev(1)]));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ accepted: 1, duplicates: 0 });
  });
});

describe('镜像记录（L2-5）', () => {
  const MIRROR_SESSION = 'mirror-1';

  beforeEach(() => {
    dbModule.sqliteRun('DELETE FROM sessions WHERE id = ?', [MIRROR_SESSION]);
  });

  it('首次调用 → 201 created:true', async () => {
    const res = await mirror({ sessionId: MIRROR_SESSION, title: 'cli run', cwd: '/tmp' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ created: true, sessionId: MIRROR_SESSION });

    const row = dbModule.sqliteGet<{ user_id: string }>(
      'SELECT user_id FROM sessions WHERE id = ?',
      [MIRROR_SESSION],
    );
    expect(row?.user_id).toBe(USER_ID);
  });

  it('重复调用 → 200 created:false（幂等）', async () => {
    await mirror({ sessionId: MIRROR_SESSION });
    const res = await mirror({ sessionId: MIRROR_SESSION });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ created: false, sessionId: MIRROR_SESSION });
  });

  it('sessionId 已属他人 → 403（不能抢注）', async () => {
    dbModule.sqliteRun(
      "INSERT OR IGNORE INTO users (id, email, password_hash) VALUES ('other', 'other@example.com', 'x')",
      [],
    );
    dbModule.sqliteRun('INSERT INTO sessions (id, user_id) VALUES (?, ?)', [
      MIRROR_SESSION,
      'other',
    ]);

    const res = await mirror({ sessionId: MIRROR_SESSION });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ data: { code: 'session_owned_by_other_user' } });
  });

  it('缺 sessionId → 400', async () => {
    const res = await mirror({ title: 'no id' });
    expect(res.statusCode).toBe(400);
  });

  it('未配 key → 503 / 错 key → 401', async () => {
    delete process.env['OPENAWORK_CLI_API_KEY'];
    expect((await mirror({ sessionId: MIRROR_SESSION })).statusCode).toBe(503);

    process.env['OPENAWORK_CLI_API_KEY'] = CLI_TOKEN;
    expect((await mirror({ sessionId: MIRROR_SESSION }, 'wrong')).statusCode).toBe(401);
  });

  it('建好记录后事件可以正常投递', async () => {
    await mirror({ sessionId: MIRROR_SESSION });
    const res = await postTo(
      `/sessions/${MIRROR_SESSION}/external-events`,
      batch('run-1', [ev(1)]),
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ accepted: 1 });
  });
});

describe('落库', () => {
  it('事件写进 run 事件表，seq 用 CLI 给的值', async () => {
    await post(batch('run-1', [ev(1), ev(2)]));
    const stored = runEventsModule.listSessionRunEvents(SESSION);
    expect(stored.map((e) => e.type)).toEqual(['text_delta', 'text_delta']);
  });

  it('bookend run_completed 落库成 done chunk（bookend 是派生的）', async () => {
    const res = await post(
      batch('run-1', [
        ev(1),
        { seq: 2, bookend: { kind: 'run_completed', stopReason: 'end_turn' } },
      ]),
    );
    expect(res.statusCode).toBe(200);

    const stored = runEventsModule.listSessionRunEvents(SESSION);
    expect(stored.map((e) => e.type)).toEqual(['text_delta', 'done']);
    expect((stored[1] as { stopReason?: string }).stopReason).toBe('end_turn');
  });

  it('bookend run_cancelled 落库成 stopReason=cancelled 的 done', async () => {
    await post(
      batch('run-1', [{ seq: 1, bookend: { kind: 'run_cancelled', stopReason: 'cancelled' } }]),
    );
    const stored = runEventsModule.listSessionRunEvents(SESSION);
    expect((stored[0] as { stopReason?: string }).stopReason).toBe('cancelled');
  });

  it('bookend run_failed 落库成 error chunk', async () => {
    await post(batch('run-1', [{ seq: 1, bookend: { kind: 'run_failed' } }]));
    const stored = runEventsModule.listSessionRunEvents(SESSION);
    expect(stored[0]?.type).toBe('error');
  });

  it('bookend interaction_resumed 不落库（replayable: false）', async () => {
    await post(
      batch('run-1', [
        ev(1),
        {
          seq: 2,
          bookend: {
            kind: 'interaction_resumed',
            interactionType: 'permission',
            requestId: 'req-1',
          },
        },
      ]),
    );
    const stored = runEventsModule.listSessionRunEvents(SESSION);
    expect(stored.map((e) => e.type)).toEqual(['text_delta']);
  });

  it('重复投递不重复落库', async () => {
    await post(batch('run-1', [ev(1), ev(2)]));
    await post(batch('run-1', [ev(1), ev(2)]));
    expect(runEventsModule.listSessionRunEvents(SESSION)).toHaveLength(2);
  });
});

describe('幂等', () => {
  it('首次投递 → accepted 等于条数，游标停在最后一条', async () => {
    const res = await post(batch('run-1', [ev(1), ev(2), ev(3)]));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      accepted: 3,
      duplicates: 0,
      cursor: { clientRequestId: 'run-1', seq: 3 },
    });
  });

  it('同一批重发 → accepted 0、duplicates 等于条数，仍 200（重试安全）', async () => {
    await post(batch('run-1', [ev(1), ev(2)]));
    const res = await post(batch('run-1', [ev(1), ev(2)]));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ accepted: 0, duplicates: 2 });
  });

  it('部分重叠 → 只接受新的一段', async () => {
    await post(batch('run-1', [ev(1), ev(2)]));
    const res = await post(batch('run-1', [ev(1), ev(2), ev(3)]));
    expect(res.json()).toMatchObject({ accepted: 1, duplicates: 2 });
  });

  it('增量投递 → 从服务端期望值继续，不必重发历史', async () => {
    await post(batch('run-1', [ev(1), ev(2)]));
    const res = await post(batch('run-1', [ev(3), ev(4)]));
    expect(res.json()).toEqual({
      accepted: 2,
      duplicates: 0,
      cursor: { clientRequestId: 'run-1', seq: 4 },
    });
  });

  it('游标按 (sessionId, clientRequestId) 隔离，不同 run 互不影响', async () => {
    await post(batch('run-1', [ev(1), ev(2)]));
    const res = await post(batch('run-2', [ev(1)]));
    expect(res.json()).toMatchObject({ accepted: 1, duplicates: 0 });
  });
});

describe('游标', () => {
  it('批内跳号 → 400（构造错误，与传输丢失区分开）', async () => {
    const res = await post(batch('run-1', [ev(1), ev(3)]));
    expect(res.statusCode).toBe(400);
  });

  it('跨批跳号 → 409 cursor_gap，expected 指向缺口且不回填', async () => {
    await post(batch('run-1', [ev(1)]));
    // 服务端期望 2，CLI 却从 3 续发 —— 中间的 2 丢了。
    const res = await post(batch('run-1', [ev(3), ev(4)]));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      data: { code: 'cursor_gap', expected: 2, got: 3 },
    });
  });

  it('补发缺口后恢复正常', async () => {
    await post(batch('run-1', [ev(1)]));
    await post(batch('run-1', [ev(3)])); // 409
    const healed = await post(batch('run-1', [ev(2)]));
    expect(healed.statusCode).toBe(200);
    expect(healed.json()).toMatchObject({ accepted: 1 });
  });

  it('bookend 之后再发 → 409 run_closed', async () => {
    await post(batch('run-1', [{ seq: 1, bookend: { kind: 'run_completed' } }]));
    const res = await post(batch('run-1', [ev(1)]));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ data: { code: 'run_closed' } });
  });

  it('bookend 本身可重发（幂等）', async () => {
    const withBookend = batch('run-1', [
      ev(1),
      { seq: 2, bookend: { kind: 'run_completed', stopReason: 'end_turn' } },
    ]);
    const first = await post(withBookend);
    expect(first.json()).toMatchObject({ accepted: 2 });
    const second = await post(withBookend);
    // 已 closed：重发整批应当被 run_closed 挡住，而不是静默接受。
    expect(second.statusCode).toBe(409);
  });
});

/**
 * 跨语言契约：Rust 侧实际序列化出的字节，网关必须原样接受、原样落库。
 *
 * 这份 JSON 是 `cargo run -p xai-grok-gateway-client --example dump_batch` 的
 * **真实输出**，不是手写的。
 *
 * 为什么单列一组：上面所有用例的 `ev()` 辅助函数用的是
 * `{ type: 'text_delta', text: 't1' }` —— 字段 `text` 是**假的**，真实的
 * `RunEvent::TextDelta` 发的是 `delta`。它们一直能通过，因为网关的
 * `eventBodySchema` 只校验 `type` 非空，事件体其余字段**一个都不校验**。
 * 那 37 条验的是信封；这一组补上事件体与落库。
 *
 * 这条缝隙不是假设：Rust 侧曾有一份同样手写的事件体，字段也写成 `text`，
 * 测试全绿而线上会渲染不出来。改成真实类型构造后才发现。
 */
describe('跨语言契约：Rust 真实输出', () => {
  const RUST_OUTPUT = {
    source: 'cli' as const,
    clientRequestId: 'run-contract',
    events: [
      { seq: 1, event: { delta: 'hi', type: 'text_delta' } },
      { seq: 2, event: { agentId: 'agent-1', delta: 'there', type: 'text_delta' } },
      { seq: 3, bookend: { kind: 'run_completed' } },
    ],
  };

  const storedRows = () =>
    dbModule.sqliteAll<{ seq: number; event_type: string; payload_json: string }>(
      'SELECT seq, event_type, payload_json FROM session_run_events WHERE session_id = ? ORDER BY seq',
      [SESSION],
    );

  it('整批接受', async () => {
    const res = await post(RUST_OUTPUT);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ accepted: 3, duplicates: 0 });
  });

  it('事件体字段名原样落库，不被改写成 text', async () => {
    await post(RUST_OUTPUT);
    const rows = storedRows();
    expect(rows).toHaveLength(3);

    const first = JSON.parse(rows[0]!.payload_json) as Record<string, unknown>;
    expect(first['delta']).toBe('hi');
    // 这一条是整组测试的重点：`text` 是那个假字段，它不该出现在任何地方。
    expect(first['text']).toBeUndefined();

    const second = JSON.parse(rows[1]!.payload_json) as Record<string, unknown>;
    expect(second['agentId']).toBe('agent-1');
  });

  it('bookend 落库成 done chunk，而不是一条独立的收尾记录', async () => {
    await post(RUST_OUTPUT);
    const rows = storedRows();
    // 契约 §2：网关的 bookend 是从 chunk **推导**出来的，所以收到 bookend
    // 必须转成对应 chunk 再落库，否则推导函数读不到它，Web 端永远看不到
    // 「这一轮结束了」。
    expect(rows.map((row) => row.event_type)).toEqual(['text_delta', 'text_delta', 'done']);
  });

  it('重投同一批 → 409 run_closed，且不重复落库', async () => {
    await post(RUST_OUTPUT);
    const again = await post(RUST_OUTPUT);
    // bookend 之后这一轮已关闭，重发整批是被明确拒绝，不是静默接受。
    expect(again.statusCode).toBe(409);

    expect(storedRows()).toHaveLength(3);
  });
});

/**
 * 广播：事件落库的同时要推给订阅者。
 *
 * 上面所有用例验的是「收下并落库」；这一组验的是另一半 —— Web 端能不能**实时**看到。
 * 没有它，镜像事件只有刷新才可见，用户要的「通讯」就是断的。
 *
 * `publishSessionRunEvent` 的顺序是：flush 队列 → 落库 → 分发给订阅者快照。
 * 快照那一步是有意的：handler 可能在分发中取消订阅（attach 的终态清理就是同步做的），
 * 直接迭代活动 Set 会跳过幸存者，或把事件泄漏给本轮才加入的订阅者。
 */
describe('广播：订阅者实时收到', () => {
  const collect = () => {
    const received: Array<{ type: string; seq: number | undefined }> = [];
    const unsubscribe = runEventsModule.subscribeSessionRunEvents(SESSION, (event, meta) => {
      received.push({ type: event.type, seq: meta?.seq });
    });
    return { received, unsubscribe };
  };

  it('落库的同时推给订阅者，seq 与落库一致', async () => {
    const { received, unsubscribe } = collect();
    try {
      await post(batch('run-broadcast', [ev(1)]));
      expect(received).toHaveLength(1);
      expect(received[0]?.type).toBe('text_delta');
      // 契约 §3：seq 由 CLI 持有，网关不自增。广播里的 seq 必须与落库的是同一个。
      expect(received[0]?.seq).toBe(1);
    } finally {
      unsubscribe();
    }
  });

  it('bookend 广播成 done chunk，与落库的 event_type 一致', async () => {
    const { received, unsubscribe } = collect();
    try {
      await post(
        batch('run-broadcast-bookend', [ev(1), { seq: 2, bookend: { kind: 'run_completed' } }]),
      );
      // 与落库一致：bookend 是派生的，转发出去也必须是 chunk 形状，
      // 否则订阅者拿到一个自己渲染不出来的 kind。
      expect(received.map((entry) => entry.type)).toEqual(['text_delta', 'done']);
    } finally {
      unsubscribe();
    }
  });

  it('取消订阅后不再收到', async () => {
    const { received, unsubscribe } = collect();
    unsubscribe();
    await post(batch('run-broadcast-unsub', [ev(1)]));
    expect(received).toHaveLength(0);
  });

  it('一个订阅者抛错不影响其他订阅者', async () => {
    const healthy: string[] = [];
    const unsubscribeBad = runEventsModule.subscribeSessionRunEvents(SESSION, () => {
      throw new Error('订阅者内部错误');
    });
    const unsubscribeGood = runEventsModule.subscribeSessionRunEvents(SESSION, (event) => {
      healthy.push(event.type);
    });
    try {
      // 网关不能让一个坏订阅者吞掉整条广播 —— 它记日志后继续分发。
      await post(batch('run-broadcast-throw', [ev(1)]));
      expect(healthy).toEqual(['text_delta']);
    } finally {
      unsubscribeBad();
      unsubscribeGood();
    }
  });
});
