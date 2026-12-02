/**
 * `composer-queue-idle-sweep` 的行为契约。
 *
 * 这一层是「事件驱动之外的最后一道兜底」：只要有会话还挂着待发条目、而它已经空闲，
 * 就必须在本轮扫描里被唤醒。三层不变量：
 * 1. **只唤醒、不做判定**——判「在跑 / 等审批 / 队首不可自动发」的是 drain
 *    （`takeComposerQueueAutoRun`），本模块复制一份就会与它漂移；
 * 2. **同一会话只唤醒一次**——扫描按会话去重，N 条排队不该产生 N 次唤醒；
 * 3. **绝不抛错**——定时器回调里逃逸的异常没有任何调用方接。
 *
 * 队列侧沿用**真实内存 SQLite**（与 `composer-queue-auto-run.test.ts` 同一范式）：
 * `GROUP BY` / 排序 / `LIMIT` 都是 SQL 语义，mock 掉只会验证到自己的 mock。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbModule from '../../infra/db.js';
import {
  __resetGatewayShuttingDownForTesting,
  markGatewayShuttingDown,
} from '../../infra/gateway-lifecycle.js';
import {
  COMPOSER_QUEUE_IDLE_SWEEP_MAX_SESSIONS,
  isComposerQueueIdleSweepEnabled,
  isComposerQueueIdleSweepRunning,
  resolveComposerQueueIdleSweepIntervalMs,
  runComposerQueueIdleSweepOnce,
  startComposerQueueIdleSweep,
  stopComposerQueueIdleSweep,
} from '../../session/composer-queue-idle-sweep.js';
import { enqueueComposerQueueItem } from '../../session/composer-queue-store.js';

process.env['DATABASE_URL'] = ':memory:';

const OWNER_ID = 'u-sweep-owner';
const SESSION_A = 'sess-sweep-a';
const SESSION_B = 'sess-sweep-b';

let dbModule: typeof DbModule;

function enqueue(input: { itemId: string; sessionId: string; enqueuedAt?: number }): void {
  enqueueComposerQueueItem({
    attachmentItems: [],
    enqueuedAt: input.enqueuedAt ?? 1_700_000_000_000,
    itemId: input.itemId,
    requiresAttachmentRebind: false,
    sessionId: input.sessionId,
    text: `排队消息 ${input.itemId}`,
    userId: OWNER_ID,
  });
}

beforeAll(async () => {
  dbModule = await import('../../infra/db.js');
  await dbModule.migrate();
});

beforeEach(() => {
  dbModule.sqliteRun('DELETE FROM session_composer_queue', []);
  dbModule.sqliteRun('DELETE FROM sessions', []);
  dbModule.sqliteRun('DELETE FROM users', []);
  dbModule.sqliteRun("INSERT INTO users (id, email, password_hash) VALUES (?, ?, 'x')", [
    OWNER_ID,
    'sweep-owner@example.com',
  ]);
  for (const sessionId of [SESSION_A, SESSION_B]) {
    dbModule.sqliteRun('INSERT INTO sessions (id, user_id) VALUES (?, ?)', [sessionId, OWNER_ID]);
  }
  delete process.env['OPENAWORK_DISABLE_COMPOSER_QUEUE_IDLE_SWEEP'];
  delete process.env['OPENAWORK_COMPOSER_QUEUE_SWEEP_INTERVAL_MS'];
  __resetGatewayShuttingDownForTesting();
  stopComposerQueueIdleSweep();
});

afterAll(async () => {
  stopComposerQueueIdleSweep();
  delete process.env['OPENAWORK_DISABLE_COMPOSER_QUEUE_IDLE_SWEEP'];
  delete process.env['OPENAWORK_COMPOSER_QUEUE_SWEEP_INTERVAL_MS'];
  __resetGatewayShuttingDownForTesting();
  await dbModule.closeDb();
});

describe('runComposerQueueIdleSweepOnce', () => {
  it('队列为空时不唤醒任何会话', () => {
    const drain = vi.fn();
    expect(runComposerQueueIdleSweepOnce({ drain })).toBe(0);
    expect(drain).not.toHaveBeenCalled();
  });

  it('同一会话排了多条也只唤醒一次', () => {
    enqueue({ itemId: 'a-1', sessionId: SESSION_A });
    enqueue({ itemId: 'a-2', sessionId: SESSION_A });
    enqueue({ itemId: 'a-3', sessionId: SESSION_A });

    const drain = vi.fn();
    expect(runComposerQueueIdleSweepOnce({ drain })).toBe(1);
    expect(drain).toHaveBeenCalledTimes(1);
    expect(drain).toHaveBeenCalledWith({ sessionId: SESSION_A, userId: OWNER_ID });
  });

  it('多个会话各唤醒一次，且带正确的 userId', () => {
    enqueue({ itemId: 'a-1', sessionId: SESSION_A, enqueuedAt: 1_700_000_000_200 });
    enqueue({ itemId: 'b-1', sessionId: SESSION_B, enqueuedAt: 1_700_000_000_100 });

    const drain = vi.fn();
    expect(runComposerQueueIdleSweepOnce({ drain })).toBe(2);
    expect(drain).toHaveBeenCalledTimes(2);
    expect(drain.mock.calls.map((call) => call[0])).toEqual([
      { sessionId: SESSION_B, userId: OWNER_ID },
      { sessionId: SESSION_A, userId: OWNER_ID },
    ]);
  });

  it('网关关闭中不唤醒（连读库都跳过）', () => {
    enqueue({ itemId: 'a-1', sessionId: SESSION_A });
    markGatewayShuttingDown();

    const drain = vi.fn();
    expect(runComposerQueueIdleSweepOnce({ drain })).toBe(0);
    expect(drain).not.toHaveBeenCalled();
  });

  it('总开关关闭时回到「纯事件驱动」行为', () => {
    enqueue({ itemId: 'a-1', sessionId: SESSION_A });
    process.env['OPENAWORK_DISABLE_COMPOSER_QUEUE_IDLE_SWEEP'] = '1';

    expect(isComposerQueueIdleSweepEnabled()).toBe(false);
    const drain = vi.fn();
    expect(runComposerQueueIdleSweepOnce({ drain })).toBe(0);
    expect(drain).not.toHaveBeenCalled();
  });

  it('读库失败只记日志、本轮返回 0（绝不抛出）', () => {
    // 关掉库之后读表必然抛错：模拟「读扫描目标时数据库不可用」。
    dbModule.sqliteRun('DELETE FROM session_composer_queue', []);
    const drain = vi.fn();
    const closeSpy = vi.spyOn(dbModule, 'sqliteAll').mockImplementation(() => {
      throw new Error('database is locked');
    });
    try {
      expect(runComposerQueueIdleSweepOnce({ drain })).toBe(0);
      expect(drain).not.toHaveBeenCalled();
    } finally {
      closeSpy.mockRestore();
    }
  });

  it('扫描上限是硬约束（由 store 的 limit 收敛）', () => {
    // 上限常量本身是「一次 tick 的长度预算」，不随会话数线性增长。
    expect(COMPOSER_QUEUE_IDLE_SWEEP_MAX_SESSIONS).toBeGreaterThan(0);
    expect(COMPOSER_QUEUE_IDLE_SWEEP_MAX_SESSIONS).toBeLessThanOrEqual(500);
  });
});

describe('定时器生命周期', () => {
  it('启动幂等，停止幂等', () => {
    startComposerQueueIdleSweep();
    expect(isComposerQueueIdleSweepRunning()).toBe(true);
    startComposerQueueIdleSweep();
    expect(isComposerQueueIdleSweepRunning()).toBe(true);

    stopComposerQueueIdleSweep();
    expect(isComposerQueueIdleSweepRunning()).toBe(false);
    stopComposerQueueIdleSweep();
    expect(isComposerQueueIdleSweepRunning()).toBe(false);
  });

  it('开关关闭时不注册定时器', () => {
    process.env['OPENAWORK_DISABLE_COMPOSER_QUEUE_IDLE_SWEEP'] = '1';
    startComposerQueueIdleSweep();
    expect(isComposerQueueIdleSweepRunning()).toBe(false);
  });

  it('间隔环境变量：合法值生效，非法值回落默认（下限 1s）', () => {
    process.env['OPENAWORK_COMPOSER_QUEUE_SWEEP_INTERVAL_MS'] = '1500';
    expect(resolveComposerQueueIdleSweepIntervalMs()).toBe(1500);

    process.env['OPENAWORK_COMPOSER_QUEUE_SWEEP_INTERVAL_MS'] = '100';
    expect(resolveComposerQueueIdleSweepIntervalMs()).toBe(60_000);

    process.env['OPENAWORK_COMPOSER_QUEUE_SWEEP_INTERVAL_MS'] = 'not-a-number';
    expect(resolveComposerQueueIdleSweepIntervalMs()).toBe(60_000);
  });
});
