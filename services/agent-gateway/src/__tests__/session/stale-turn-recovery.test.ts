/**
 * `stale-turn-recovery` 的行为契约。
 *
 * 这一层解决的是「队列自动续跑被死锁残留永久挡住」：某个回合的 `execution` 卡在 `await`
 * 上不 settle 时，`stream.ts` 的 `finally` 不会执行，in-flight entry 永久占位，
 * `takeComposerQueueAutoRun` 与 `reconcileSessionStateStatus` 都把它当成「还在跑」。
 *
 * 六条不变量，缺一条就会造成真实损失：
 * 1. **长工具执行不得被误杀** —— 最后事件是 `terminal_started` / `tool_call_delta` 时一律
 *    不恢复（现场有 `sleep 560`，abort 会把正在跑的命令连同结果一起丢掉）；
 * 2. **等交互不算卡死** —— `paused` + pending 审批 / 提问一律不恢复；
 * 3. **判据不足宁可不动手** —— 没有在途请求、没有 run event、时间字段不可解析时返回 false；
 * 4. **同一会话不重复 abort** —— 收敛是异步的，60s 扫描会在它 settle 之前再次进来；
 * 5. **判定失败不得中断扫描** —— 读库异常只记日志；
 * 6. **收敛完不得自己 drain** —— 那会与 `stream.ts` finally 里的 drain 撞在「新一轮尚未
 *    注册 in-flight」的窗口上，重复出队并起两轮并发（源码守卫钉住，见该用例注释）。
 *
 * 队列 / 事件表沿用**真实内存 SQLite**（与 `composer-queue-idle-sweep.test.ts` 同一范式）：
 * `ORDER BY id DESC LIMIT 1` 与 `strftime` 回落都是 SQL 语义，mock 掉只会验证到自己的 mock。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import {
  __resetGatewayShuttingDownForTesting,
  markGatewayShuttingDown,
} from '../../infra/gateway-lifecycle.js';
import { runComposerQueueIdleSweepOnce } from '../../session/composer-queue-idle-sweep.js';
import { enqueueComposerQueueItem } from '../../session/composer-queue-store.js';
import {
  DEFAULT_STALE_TURN_RECOVERY_IDLE_MS,
  isStaleTurnRecoveryEnabled,
  isStaleTurnRecoveryInProgress,
  readSessionLastRunEvent,
  recoverStaleTurnBlockingComposerQueue,
  resetStaleTurnRecoveryStateForTests,
  resolveStaleTurnRecovery,
  resolveStaleTurnRecoveryIdleMs,
} from '../../session/stale-turn-recovery.js';
import {
  clearInFlightStreamRequest,
  registerInFlightStreamRequest,
} from '../../routes/stream-cancellation.js';

process.env['DATABASE_URL'] = ':memory:';

const OWNER_ID = 'u-stale-owner';
const NOW_MS = 1_800_000_000_000;

let dbModule: typeof DbModule;

interface InFlightHandle {
  abortController: AbortController;
  clientRequestId: string;
  execution: Promise<{ statusCode: number }>;
  sessionId: string;
}

const inFlightHandles: InFlightHandle[] = [];

function insertSession(input: { id: string; stateStatus?: string }): void {
  dbModule.sqliteRun('INSERT INTO sessions (id, user_id, state_status) VALUES (?, ?, ?)', [
    input.id,
    OWNER_ID,
    input.stateStatus ?? 'running',
  ]);
}

function insertRunEvent(input: {
  createdAtSql?: string;
  eventType: string;
  occurredAtMs: number | null;
  sessionId: string;
}): void {
  dbModule.sqliteRun(
    `INSERT INTO session_run_events (session_id, user_id, event_type, occurred_at_ms, payload_json, created_at)
     VALUES (?, ?, ?, ?, '{}', COALESCE(?, datetime('now')))`,
    [input.sessionId, OWNER_ID, input.eventType, input.occurredAtMs, input.createdAtSql ?? null],
  );
}

function reserveInFlight(input: { clientRequestId: string; sessionId: string }): InFlightHandle {
  const abortController = new AbortController();
  const execution = new Promise<{ statusCode: number }>(() => undefined);
  registerInFlightStreamRequest({
    abortController,
    clientRequestId: input.clientRequestId,
    execution,
    sessionId: input.sessionId,
    userId: OWNER_ID,
  });
  const handle: InFlightHandle = {
    abortController,
    clientRequestId: input.clientRequestId,
    execution,
    sessionId: input.sessionId,
  };
  inFlightHandles.push(handle);
  return handle;
}

function insertPendingPermission(sessionId: string): void {
  dbModule.sqliteRun(
    `INSERT INTO permission_requests
       (id, session_id, tool_name, scope, reason, risk_level, preview_action, request_payload_json, status)
     VALUES (?, ?, 'bash', 'echo hi', '需要执行命令', 'medium', 'run echo hi', '{}', 'pending')`,
    [`perm-${sessionId}`, sessionId],
  );
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM permission_requests', []);
  dbModule.sqliteRun('DELETE FROM question_requests', []);
  dbModule.sqliteRun('DELETE FROM session_run_events', []);
  dbModule.sqliteRun('DELETE FROM session_composer_queue', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OWNER_ID,
    'stale-owner@example.com',
  ]);
  delete process.env['OPENAWORK_DISABLE_STALE_TURN_RECOVERY'];
  delete process.env['OPENAWORK_COMPOSER_QUEUE_STALE_TURN_MINUTES'];
  __resetGatewayShuttingDownForTesting();
  resetStaleTurnRecoveryStateForTests();
});

afterEach(() => {
  for (const handle of inFlightHandles.splice(0)) {
    clearInFlightStreamRequest({
      clientRequestId: handle.clientRequestId,
      execution: handle.execution,
      sessionId: handle.sessionId,
    });
  }
});

afterAll(async () => {
  await dbModule.closeDb();
});

describe('阈值与环境变量', () => {
  it('默认 15 分钟；非法值回落默认；0 表示关闭', () => {
    expect(resolveStaleTurnRecoveryIdleMs()).toBe(DEFAULT_STALE_TURN_RECOVERY_IDLE_MS);
    expect(isStaleTurnRecoveryEnabled()).toBe(true);

    process.env['OPENAWORK_COMPOSER_QUEUE_STALE_TURN_MINUTES'] = 'abc';
    expect(resolveStaleTurnRecoveryIdleMs()).toBe(DEFAULT_STALE_TURN_RECOVERY_IDLE_MS);

    process.env['OPENAWORK_COMPOSER_QUEUE_STALE_TURN_MINUTES'] = '-5';
    expect(resolveStaleTurnRecoveryIdleMs()).toBe(DEFAULT_STALE_TURN_RECOVERY_IDLE_MS);

    process.env['OPENAWORK_COMPOSER_QUEUE_STALE_TURN_MINUTES'] = '0';
    expect(resolveStaleTurnRecoveryIdleMs()).toBe(0);
    expect(isStaleTurnRecoveryEnabled()).toBe(false);
  });

  it('总开关优先于阈值', () => {
    process.env['OPENAWORK_COMPOSER_QUEUE_STALE_TURN_MINUTES'] = '5';
    process.env['OPENAWORK_DISABLE_STALE_TURN_RECOVERY'] = '1';
    expect(resolveStaleTurnRecoveryIdleMs()).toBe(5 * 60_000);
    expect(isStaleTurnRecoveryEnabled()).toBe(false);
  });
});

describe('readSessionLastRunEvent', () => {
  it('取最后一条；occurred_at_ms 缺失时回落 created_at（按 UTC 解释）', () => {
    insertSession({ id: 'sess-a' });
    insertRunEvent({
      createdAtSql: '2026-01-01 00:00:00',
      eventType: 'text_delta',
      occurredAtMs: Date.UTC(2026, 0, 1, 0, 0, 0),
      sessionId: 'sess-a',
    });
    insertRunEvent({
      createdAtSql: '2026-01-01 01:00:00',
      eventType: 'terminal_started',
      occurredAtMs: null,
      sessionId: 'sess-a',
    });

    const last = readSessionLastRunEvent('sess-a');
    expect(last?.eventType).toBe('terminal_started');
    expect(last?.occurredAtMs).toBe(Date.UTC(2026, 0, 1, 1, 0, 0));
  });

  it('没有事件时返回 null（不把「刚起流」判成僵尸）', () => {
    insertSession({ id: 'sess-empty' });
    expect(readSessionLastRunEvent('sess-empty')).toBeNull();
  });
});

describe('resolveStaleTurnRecovery 的判据', () => {
  function arrange(input: {
    eventType: string;
    idleMs: number;
    sessionId: string;
    stateStatus?: string;
  }): void {
    insertSession({ id: input.sessionId, stateStatus: input.stateStatus });
    reserveInFlight({ clientRequestId: `req-${input.sessionId}`, sessionId: input.sessionId });
    insertRunEvent({
      eventType: input.eventType,
      occurredAtMs: NOW_MS - input.idleMs,
      sessionId: input.sessionId,
    });
  }

  it('无产出超过阈值且不在工具执行态 → 判定为僵尸', () => {
    arrange({
      eventType: 'text_delta',
      idleMs: DEFAULT_STALE_TURN_RECOVERY_IDLE_MS + 1,
      sessionId: 'sess-stale',
    });

    const decision = resolveStaleTurnRecovery({
      nowMs: NOW_MS,
      sessionId: 'sess-stale',
      userId: OWNER_ID,
    });
    expect(decision).toMatchObject({ shouldRecover: true, lastEventType: 'text_delta' });
  });

  it('最后事件是工具执行态时一律不恢复（长 bash 不得被误杀）', () => {
    for (const eventType of [
      'terminal_started',
      'terminal_output',
      'tool_call_delta',
      'tool_progress',
      'permission_asked',
      'question_asked',
    ]) {
      const sessionId = `sess-tool-${eventType}`;
      arrange({
        eventType,
        idleMs: DEFAULT_STALE_TURN_RECOVERY_IDLE_MS * 4,
        sessionId,
      });
      expect(resolveStaleTurnRecovery({ nowMs: NOW_MS, sessionId, userId: OWNER_ID })).toEqual({
        reason: 'tool_in_flight',
        shouldRecover: false,
      });
    }
  });

  it('无产出未达阈值 → fresh，不恢复', () => {
    arrange({ eventType: 'text_delta', idleMs: 60_000, sessionId: 'sess-fresh' });
    expect(
      resolveStaleTurnRecovery({ nowMs: NOW_MS, sessionId: 'sess-fresh', userId: OWNER_ID }),
    ).toEqual({ reason: 'fresh', shouldRecover: false });
  });

  it('没有在途请求 → no_in_flight（正常 drain 会处理）', () => {
    insertSession({ id: 'sess-idle-nolock' });
    insertRunEvent({
      eventType: 'text_delta',
      occurredAtMs: NOW_MS - DEFAULT_STALE_TURN_RECOVERY_IDLE_MS * 2,
      sessionId: 'sess-idle-nolock',
    });
    expect(
      resolveStaleTurnRecovery({
        nowMs: NOW_MS,
        sessionId: 'sess-idle-nolock',
        userId: OWNER_ID,
      }),
    ).toEqual({ reason: 'no_in_flight', shouldRecover: false });
  });

  it('state_status 不是 running → not_running（paused 是在等交互）', () => {
    for (const stateStatus of ['idle', 'paused']) {
      const sessionId = `sess-${stateStatus}`;
      arrange({
        eventType: 'text_delta',
        idleMs: DEFAULT_STALE_TURN_RECOVERY_IDLE_MS * 2,
        sessionId,
        stateStatus,
      });
      expect(resolveStaleTurnRecovery({ nowMs: NOW_MS, sessionId, userId: OWNER_ID })).toEqual({
        reason: 'not_running',
        shouldRecover: false,
      });
    }
  });

  it('存在 pending 审批 → pending_interaction，不恢复', () => {
    arrange({
      eventType: 'text_delta',
      idleMs: DEFAULT_STALE_TURN_RECOVERY_IDLE_MS * 2,
      sessionId: 'sess-pending',
    });
    insertPendingPermission('sess-pending');
    expect(
      resolveStaleTurnRecovery({ nowMs: NOW_MS, sessionId: 'sess-pending', userId: OWNER_ID }),
    ).toEqual({ reason: 'pending_interaction', shouldRecover: false });
  });

  it('没有 run event → no_run_events，不恢复', () => {
    insertSession({ id: 'sess-no-events' });
    reserveInFlight({ clientRequestId: 'req-no-events', sessionId: 'sess-no-events' });
    expect(
      resolveStaleTurnRecovery({ nowMs: NOW_MS, sessionId: 'sess-no-events', userId: OWNER_ID }),
    ).toEqual({ reason: 'no_run_events', shouldRecover: false });
  });

  it('会话不存在 → session_missing', () => {
    reserveInFlight({ clientRequestId: 'req-missing', sessionId: 'sess-missing' });
    expect(
      resolveStaleTurnRecovery({ nowMs: NOW_MS, sessionId: 'sess-missing', userId: OWNER_ID }),
    ).toEqual({ reason: 'session_missing', shouldRecover: false });
  });

  it('开关关闭 / 网关关闭中一律不动手', () => {
    arrange({
      eventType: 'text_delta',
      idleMs: DEFAULT_STALE_TURN_RECOVERY_IDLE_MS * 2,
      sessionId: 'sess-off',
    });

    process.env['OPENAWORK_DISABLE_STALE_TURN_RECOVERY'] = '1';
    expect(
      resolveStaleTurnRecovery({ nowMs: NOW_MS, sessionId: 'sess-off', userId: OWNER_ID }),
    ).toEqual({ reason: 'disabled', shouldRecover: false });
    delete process.env['OPENAWORK_DISABLE_STALE_TURN_RECOVERY'];

    markGatewayShuttingDown();
    expect(
      resolveStaleTurnRecovery({ nowMs: NOW_MS, sessionId: 'sess-off', userId: OWNER_ID }),
    ).toEqual({ reason: 'shutting_down', shouldRecover: false });
  });
});

describe('recoverStaleTurnBlockingComposerQueue', () => {
  function arrangeStaleSession(sessionId: string): void {
    insertSession({ id: sessionId });
    reserveInFlight({ clientRequestId: `req-${sessionId}`, sessionId });
    insertRunEvent({
      eventType: 'text_delta',
      occurredAtMs: NOW_MS - DEFAULT_STALE_TURN_RECOVERY_IDLE_MS * 2,
      sessionId,
    });
  }

  it('命中时收敛在途回合并释放恢复标记（不自调 drain）', async () => {
    arrangeStaleSession('sess-recover');
    const stop = vi.fn(async () => true);

    const taken = recoverStaleTurnBlockingComposerQueue({
      deps: { stop },
      nowMs: NOW_MS,
      sessionId: 'sess-recover',
      userId: OWNER_ID,
    });

    expect(taken).toBe(true);
    await vi.waitFor(() => {
      expect(isStaleTurnRecoveryInProgress({ sessionId: 'sess-recover', userId: OWNER_ID })).toBe(
        false,
      );
    });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  /**
   * 源码守卫：「收敛完再补一次 drain」看上去安全（drain 幂等），实际有一个真实并发窗口：
   * `stream.ts` 的 `finally` 先出队条目 A，新一轮的 `reserveInFlightStreamRequest` 要等
   * `await import()` 之后才执行——此时注册表是空的，第二次 take 会再出队一条，起两轮并发
   * 写 `message_v2`。因此本模块**只能 abort，不得自己 drain**。
   *
   * 用源码扫描而不是行为断言：这条约束是「不要写某行代码」，行为断言无法在单元测试里
   * 构造出那个微任务窗口（构造出来也依赖运行时调度，非常脆弱）。
   */
  it('不得自己调 scheduleComposerQueueAutoRun（会与回合收尾的 drain 重复出队）', async () => {
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(
      new URL('../../session/stale-turn-recovery.ts', import.meta.url),
      'utf8',
    );
    // 先去掉注释：文件头专门解释了「为什么不能这么做」，那段说明里必然出现这个名字。
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toContain('scheduleComposerQueueAutoRun');
  });

  it('同一会话在收敛 settle 之前不重复 abort，但仍接管本轮', async () => {
    arrangeStaleSession('sess-double');
    let release: (() => void) | undefined;
    const stop = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          release = () => resolve(true);
        }),
    );

    const first = recoverStaleTurnBlockingComposerQueue({
      deps: { stop },
      nowMs: NOW_MS,
      sessionId: 'sess-double',
      userId: OWNER_ID,
    });
    const second = recoverStaleTurnBlockingComposerQueue({
      deps: { stop },
      nowMs: NOW_MS,
      sessionId: 'sess-double',
      userId: OWNER_ID,
    });

    expect(first).toBe(true);
    // 第二次同样返回 true（本轮仍要让出 drain），但**不得**再 abort 一次。
    expect(second).toBe(true);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(isStaleTurnRecoveryInProgress({ sessionId: 'sess-double', userId: OWNER_ID })).toBe(
      true,
    );

    release?.();
    await vi.waitFor(() => {
      expect(isStaleTurnRecoveryInProgress({ sessionId: 'sess-double', userId: OWNER_ID })).toBe(
        false,
      );
    });
  });

  it('在途请求在收敛时已自行结束（stop=false）仍会释放标记', async () => {
    arrangeStaleSession('sess-self-ended');
    const stop = vi.fn(async () => false);

    expect(
      recoverStaleTurnBlockingComposerQueue({
        deps: { stop },
        nowMs: NOW_MS,
        sessionId: 'sess-self-ended',
        userId: OWNER_ID,
      }),
    ).toBe(true);

    await vi.waitFor(() => {
      expect(
        isStaleTurnRecoveryInProgress({ sessionId: 'sess-self-ended', userId: OWNER_ID }),
      ).toBe(false);
    });
  });

  it('收敛抛错不冒泡，且仍会释放标记', async () => {
    arrangeStaleSession('sess-stop-throws');
    const stop = vi.fn(async () => {
      throw new Error('boom');
    });

    expect(
      recoverStaleTurnBlockingComposerQueue({
        deps: { stop },
        nowMs: NOW_MS,
        sessionId: 'sess-stop-throws',
        userId: OWNER_ID,
      }),
    ).toBe(true);

    await vi.waitFor(() => {
      expect(
        isStaleTurnRecoveryInProgress({ sessionId: 'sess-stop-throws', userId: OWNER_ID }),
      ).toBe(false);
    });
  });

  it('收敛永不 settle 时按预算超时退出，标记仍释放', async () => {
    // 这条锁定「自愈自己不能成为新的死锁点」：`stopAnyInFlightStreamRequestForSession`
    // 内部 `await execution`，而僵尸回合的 execution 恰恰可能永不 settle。无界等待会让
    // `recoveringScopes` 的 key 永不释放，该会话此后每轮扫描都被判成「恢复中」并跳过
    // drain —— 队列反而永久停摆，比不自愈更糟。
    arrangeStaleSession('sess-hang');
    const stop = vi.fn(() => new Promise<boolean>(() => undefined));

    expect(
      recoverStaleTurnBlockingComposerQueue({
        deps: { stop, stopTimeoutMs: 30 },
        nowMs: NOW_MS,
        sessionId: 'sess-hang',
        userId: OWNER_ID,
      }),
    ).toBe(true);
    expect(isStaleTurnRecoveryInProgress({ sessionId: 'sess-hang', userId: OWNER_ID })).toBe(true);

    await vi.waitFor(() => {
      expect(isStaleTurnRecoveryInProgress({ sessionId: 'sess-hang', userId: OWNER_ID })).toBe(
        false,
      );
    });
  });

  it('判据不满足时返回 false（调用方照常 drain）', () => {
    insertSession({ id: 'sess-plain' });
    expect(
      recoverStaleTurnBlockingComposerQueue({
        deps: { stop: vi.fn(async () => true) },
        nowMs: NOW_MS,
        sessionId: 'sess-plain',
        userId: OWNER_ID,
      }),
    ).toBe(false);
  });
});

describe('与 60s 兜底扫描的接线', () => {
  function enqueue(sessionId: string): void {
    enqueueComposerQueueItem({
      attachmentItems: [],
      enqueuedAt: NOW_MS,
      itemId: `item-${sessionId}`,
      requiresAttachmentRebind: false,
      sessionId,
      text: '排队消息',
      userId: OWNER_ID,
    });
  }

  it('自愈接管时跳过 drain（避免与 abort 竞争）', () => {
    insertSession({ id: 'sess-sweep-a' });
    enqueue('sess-sweep-a');
    const drain = vi.fn();
    const recover = vi.fn(() => true);

    expect(runComposerQueueIdleSweepOnce({ drain, recover })).toBe(1);
    expect(recover).toHaveBeenCalledWith({ sessionId: 'sess-sweep-a', userId: OWNER_ID });
    expect(drain).not.toHaveBeenCalled();
  });

  it('自愈未接管时照常 drain', () => {
    insertSession({ id: 'sess-sweep-b' });
    enqueue('sess-sweep-b');
    const drain = vi.fn();
    const recover = vi.fn(() => false);

    expect(runComposerQueueIdleSweepOnce({ drain, recover })).toBe(1);
    expect(drain).toHaveBeenCalledWith({ sessionId: 'sess-sweep-b', userId: OWNER_ID });
  });
});
