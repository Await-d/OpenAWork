/**
 * 回归：网关关闭流程与 `Database has closed`。
 *
 * ## 现场（2026-11-27 10:23:51–53）
 *
 * 4 个会话（1 父 + 3 子代理）在同一 2 秒窗口全部报 `Database has closed`，
 * 栈全部落在 `sqliteTransaction → emitEvent → appendSessionMessageV2`。
 *
 * ## 根因
 *
 * `closeDb()` 只在 `app.close()` 的 `onClose` 钩子里调用，而 `app.close()` 只等待
 * Fastify 管理的 in-flight **HTTP 请求**。`runSessionInBackground`（子代理唤醒 /
 * cron / 待发队列续跑 / task 父代理决策）是内存里的 fire-and-forget Promise，
 * 不受它约束——`onClose` 走到关库之后，它们下一次写入必然抛错。
 *
 * 更糟的是错误处理路径会二次失败：`persistFailedRoundMessage` 的三个调用点全在
 * `catch (err)` 块内，落库抛错会**覆盖**调用方正在处理的原始错误——用户看到的是
 * 「Database has closed」，真正的上游原因永久丢失。
 *
 * ## 本文件锁住的不变量
 *
 * 1. 关闭标志默认关闭、一旦置位不可回滚；
 * 2. 关闭期 `scheduleComposerQueueAutoRun` 早退（不消费队列、不起新轮）；
 * 3. `abortAllInFlightStreamRequests` 能枚举并中止**全部**在飞流，且有界等待；
 * 4. DB 已关闭时 `persistFailedRoundMessage` **不抛错**。
 *
 * ⚠️ 第 4 条必须排在最后：它真的会 `closeDb()`，之后无法再执行任何写库断言。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as ComposerQueueAutoRunModule from '../../session/composer-queue-auto-run.js';
import type * as ComposerQueueStoreModule from '../../session/composer-queue-store.js';
import type * as DbModule from '../../infra/db.js';
import type * as GatewayLifecycleModule from '../../infra/gateway-lifecycle.js';
import type * as StreamCancellationModule from '../../routes/stream-cancellation.js';
import type * as StreamModelRoundModule from '../../routes/stream-model-round.js';

process.env['DATABASE_URL'] = ':memory:';
process.env['JWT_SECRET'] = 'gateway-shutdown-lifecycle-secret-123456';

let db: typeof DbModule;
let lifecycle: typeof GatewayLifecycleModule;
let cancellation: typeof StreamCancellationModule;
let queueStore: typeof ComposerQueueStoreModule;
let autoRun: typeof ComposerQueueAutoRunModule;
let streamModelRound: typeof StreamModelRoundModule;

const USER_ID = 'u-shutdown';
const SESSION_ID = 'sess-shutdown';
const REQUEST_ID = 'req-shutdown';

beforeAll(async () => {
  db = await import('../../infra/db.js');
  lifecycle = await import('../../infra/gateway-lifecycle.js');
  cancellation = await import('../../routes/stream-cancellation.js');
  queueStore = await import('../../session/composer-queue-store.js');
  autoRun = await import('../../session/composer-queue-auto-run.js');
  streamModelRound = await import('../../routes/stream-model-round.js');
  await db.connectDb();
  await db.migrate();
  db.sqliteRun('INSERT OR IGNORE INTO users (id, email, password_hash) VALUES (?, ?, ?)', [
    USER_ID,
    'shutdown@example.test',
    'x',
  ]);
  db.sqliteRun(
    `INSERT OR IGNORE INTO sessions (id, user_id, messages_json, state_status, metadata_json, title)
     VALUES (?, ?, '[]', 'idle', '{}', ?)`,
    [SESSION_ID, USER_ID, SESSION_ID],
  );
});

afterAll(async () => {
  // 幂等：第 4 组用例已经关过库。
  await db.closeDb();
});

describe('gateway-lifecycle 关闭标志', () => {
  it('默认关闭', () => {
    expect(lifecycle.isGatewayShuttingDown()).toBe(false);
  });

  it('置位后恒为真，测试复位后才回到 false', () => {
    lifecycle.markGatewayShuttingDown();
    expect(lifecycle.isGatewayShuttingDown()).toBe(true);
    // 重复置位不改变语义（`onClose` 可能被多路径触发）。
    lifecycle.markGatewayShuttingDown();
    expect(lifecycle.isGatewayShuttingDown()).toBe(true);
    lifecycle.__resetGatewayShuttingDownForTesting();
    expect(lifecycle.isGatewayShuttingDown()).toBe(false);
  });
});

describe('关闭期不再起新的一轮', () => {
  function seedQueueItem(): void {
    db.sqliteRun('DELETE FROM session_composer_queue WHERE session_id = ?', [SESSION_ID]);
    queueStore.enqueueComposerQueueItem({
      attachmentItems: [],
      enqueuedAt: Date.now(),
      itemId: 'item-shutdown-1',
      requiresAttachmentRebind: false,
      sessionId: SESSION_ID,
      text: '排队的消息',
      userId: USER_ID,
    });
  }

  it('关闭标志置位时 scheduleComposerQueueAutoRun 直接早退，队列原样保留', () => {
    seedQueueItem();
    const startRun = vi.fn(async () => true);
    lifecycle.markGatewayShuttingDown();
    try {
      autoRun.scheduleComposerQueueAutoRun(
        { sessionId: SESSION_ID, userId: USER_ID },
        { startRun },
      );
    } finally {
      lifecycle.__resetGatewayShuttingDownForTesting();
    }
    // 早退发生在 takeComposerQueueAutoRun 之前：条目仍在，且没有起轮。
    expect(
      queueStore.listComposerQueueItems({ sessionId: SESSION_ID, userId: USER_ID }),
    ).toHaveLength(1);
    expect(startRun).not.toHaveBeenCalled();
  });

  it('标志复位后同一入口照常消费（证明上一条不是「本来就不消费」）', async () => {
    seedQueueItem();
    const startRun = vi.fn(async () => true);
    autoRun.scheduleComposerQueueAutoRun({ sessionId: SESSION_ID, userId: USER_ID }, { startRun });
    // `scheduleComposerQueueAutoRun` 是 fire-and-forget：等起轮回调被调用。
    await vi.waitFor(() => expect(startRun).toHaveBeenCalledTimes(1));
    expect(
      queueStore.listComposerQueueItems({ sessionId: SESSION_ID, userId: USER_ID }),
    ).toHaveLength(0);
  });
});

describe('abortAllInFlightStreamRequests', () => {
  it('枚举并中止全部在飞流；已 settle 的执行立即收敛', async () => {
    const first = cancellation.reserveInFlightStreamRequest({
      clientRequestId: 'req-a',
      sessionId: 'sess-a',
      userId: USER_ID,
    });
    const second = cancellation.reserveInFlightStreamRequest({
      clientRequestId: 'req-b',
      sessionId: 'sess-b',
      userId: USER_ID,
    });
    // 让两条执行先 settle（模拟「正常回合已收尾，只是注册表还没清」）。
    first.resolve({ statusCode: 200 });
    second.resolve({ statusCode: 200 });

    const result = await cancellation.abortAllInFlightStreamRequests({ timeoutMs: 1_000 });

    expect(result).toEqual({ aborted: 2, stillRunning: 0 });
    // 不设 reason 时保持默认的 user_aborted 语义（不扩共享词表）。
    expect(cancellation.readPendingCancelReason('sess-a', 'req-a')).toBe('user_aborted');

    cancellation.clearInFlightStreamRequest({
      clientRequestId: 'req-a',
      execution: first.execution,
      sessionId: 'sess-a',
    });
    cancellation.clearInFlightStreamRequest({
      clientRequestId: 'req-b',
      execution: second.execution,
      sessionId: 'sess-b',
    });
  });

  it('执行不 settle 时按预算超时返回，并把 abort 信号发出去', async () => {
    const stuck = cancellation.reserveInFlightStreamRequest({
      clientRequestId: 'req-stuck',
      sessionId: 'sess-stuck',
      userId: USER_ID,
    });

    const result = await cancellation.abortAllInFlightStreamRequests({ timeoutMs: 50 });

    // 信号已发出（这是重点：卡死的回合也必须收到 abort）。
    expect(stuck.abortController.signal.aborted).toBe(true);
    // 有界等待：不因一个卡死的回合把关闭流程挂死。
    expect(result.stillRunning).toBe(1);
    expect(result.aborted).toBe(0);

    // 收尾：让它 settle，再清掉注册表，避免影响后续用例。
    stuck.resolve({ statusCode: 200 });
    await stuck.execution.catch(() => undefined);
    cancellation.clearInFlightStreamRequest({
      clientRequestId: 'req-stuck',
      execution: stuck.execution,
      sessionId: 'sess-stuck',
    });
  });
});

describe('DB 已关闭后的写入（必须排在最后）', () => {
  it('persistFailedRoundMessage 吞掉写库失败，不覆盖调用方的原始错误', async () => {
    await db.closeDb();

    // 模拟调用方正在处理上游失败：它持有原始错误，落库只是「顺手记一笔」。
    expect(() =>
      streamModelRound.persistFailedRoundMessage({
        clientRequestId: REQUEST_ID,
        code: 'V2_UPSTREAM_ERROR',
        message: '上游返回 502',
        sessionId: SESSION_ID,
        userId: USER_ID,
      }),
    ).not.toThrow();
  });
});
