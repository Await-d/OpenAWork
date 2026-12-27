/**
 * agent 回合并发闸门的规则锁死。
 *
 * 这里断言的是**公平性与不泄漏**：槽位泄漏会让所有后续回合永久排队（表现为「发消息没
 * 反应」），而优先级失效会让后台会话把用户交互饿死（表现为「点发送什么都不发生」）。
 * 两者都是线上最难归因的故障，所以必须有断言钉住。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetSessionRunConcurrencyForTesting,
  acquireSessionRunSlot,
  DEFAULT_SESSION_RUN_CONCURRENCY,
  isSessionRunConcurrencyGateDisabled,
  isSessionRunQueued,
  MAX_SESSION_RUN_CONCURRENCY,
  readSessionRunConcurrencySnapshot,
  resolveSessionRunConcurrencyLimit,
  resolveSessionRunQueueLimit,
  shouldLimitInteractiveSessionRuns,
  type SessionRunPriority,
} from '../../session/session-run-concurrency.js';

/** 让已 resolve 的 Promise 链跑完（drain 通过 resolve 唤醒等待者）。 */
async function flushMicrotasks(times = 4): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

/** 当前测试的并发上限（对应生产里从数据库用户设置解析出的值）。 */
let resolvedLimit = 1;

function acquireRunSlot(input: {
  priority: SessionRunPriority;
  sessionId?: string;
}): ReturnType<typeof acquireSessionRunSlot> {
  return acquireSessionRunSlot({ ...input, resolveLimit: () => resolvedLimit });
}

function currentSnapshot() {
  return readSessionRunConcurrencySnapshot(resolvedLimit);
}

beforeEach(() => {
  __resetSessionRunConcurrencyForTesting();
  resolvedLimit = 1;
  vi.stubEnv('OPENAWORK_SESSION_QUEUE_LIMIT', '8');
});

afterEach(() => {
  vi.unstubAllEnvs();
  __resetSessionRunConcurrencyForTesting();
});

describe('resolveSessionRunConcurrencyLimit（数值归一）/ resolveSessionRunQueueLimit', () => {
  it('缺省 / 非法 / 非正数使用默认并发上限', () => {
    expect(resolveSessionRunConcurrencyLimit()).toBe(DEFAULT_SESSION_RUN_CONCURRENCY);
    expect(resolveSessionRunConcurrencyLimit(null)).toBe(DEFAULT_SESSION_RUN_CONCURRENCY);
    expect(resolveSessionRunConcurrencyLimit(0)).toBe(DEFAULT_SESSION_RUN_CONCURRENCY);
    expect(resolveSessionRunConcurrencyLimit(-1)).toBe(DEFAULT_SESSION_RUN_CONCURRENCY);
    expect(resolveSessionRunConcurrencyLimit(Number.NaN)).toBe(DEFAULT_SESSION_RUN_CONCURRENCY);
    expect(resolveSessionRunQueueLimit({})).toBeGreaterThan(0);
  });

  it('合法正整数被采用', () => {
    expect(resolveSessionRunConcurrencyLimit(8)).toBe(8);
    expect(resolveSessionRunQueueLimit({ OPENAWORK_SESSION_QUEUE_LIMIT: '5' })).toBe(5);
  });

  it.each(['0', '-1', 'abc', ''])('队列长度非法取值 %s 回落到默认值', (value) => {
    expect(resolveSessionRunQueueLimit({ OPENAWORK_SESSION_QUEUE_LIMIT: value })).toBeGreaterThan(
      0,
    );
  });

  it('超过硬上限时被截断（防误配置压垮机器）', () => {
    expect(resolveSessionRunConcurrencyLimit(999)).toBe(MAX_SESSION_RUN_CONCURRENCY);
  });
});

describe('默认放开：交互回合不进闸门（主对话不应看到「排队中」）', () => {
  it('后台占满槽位时交互回合仍立即开跑，且不占用计数', async () => {
    const background = await acquireRunSlot({
      priority: 'background',
      sessionId: 'sess-bg',
    });
    expect(background).not.toBeNull();
    expect(currentSnapshot().active).toBe(1);

    const interactive = await acquireRunSlot({
      priority: 'interactive',
      sessionId: 'sess-user',
    });
    expect(interactive).not.toBeNull();
    // 交互回合不占槽、不入队，但仍计入诊断计数（否则 /diagnostics 会假装没在跑）。
    expect(currentSnapshot()).toMatchObject({
      active: 1,
      activeUntracked: 1,
      queuedInteractive: 0,
      queuedBackground: 0,
    });
    expect(isSessionRunQueued('sess-user')).toBe(false);

    // 未取槽的租约 release 不得把别人的计数减掉，且自身计数要能收回。
    interactive?.release();
    interactive?.release();
    expect(currentSnapshot()).toMatchObject({ active: 1, activeUntracked: 0 });

    background?.release();
    expect(currentSnapshot()).toMatchObject({ active: 0, activeUntracked: 0 });
  });

  it('后台队列满时交互回合仍然可用（不会 429）', async () => {
    vi.stubEnv('OPENAWORK_SESSION_QUEUE_LIMIT', '1');

    const held = await acquireRunSlot({ priority: 'background' });
    expect(held).not.toBeNull();

    const queued = acquireRunSlot({ priority: 'background' });
    await flushMicrotasks();
    // 队列已满：再来一个后台请求被直接拒绝。
    expect(await acquireRunSlot({ priority: 'background' })).toBeNull();

    const interactive = await acquireRunSlot({
      priority: 'interactive',
      sessionId: 'sess-user',
    });
    expect(interactive).not.toBeNull();

    interactive?.release();
    held?.release();
    (await queued)?.release();
  });

  it('团队执行池独立于通用后台/chat 池：通用池满不影响团队槽位', async () => {
    const general = await acquireRunSlot({ priority: 'background', sessionId: 'chat-bg' });
    expect(general).not.toBeNull();

    const team = await acquireSessionRunSlot({
      priority: 'background',
      pool: 'team',
      sessionId: 'team-exec',
      resolveLimit: () => 2,
    });
    expect(team).not.toBeNull();
    expect(currentSnapshot()).toMatchObject({
      active: 1,
      teamActive: 1,
      queuedBackground: 0,
      queuedTeam: 0,
    });
    expect(readSessionRunConcurrencySnapshot(resolvedLimit, 2).teamLimit).toBe(2);

    general?.release();
    expect(currentSnapshot()).toMatchObject({ active: 0, teamActive: 1 });
    team?.release();
    expect(currentSnapshot()).toMatchObject({ active: 0, teamActive: 0 });
  });

  it('快照标注 interactiveGated=false（前端据此不把用户的会话报成排队）', () => {
    expect(currentSnapshot().interactiveGated).toBe(false);
  });

  it('shouldLimitInteractiveSessionRuns 只在显式开启时返回 true', () => {
    expect(shouldLimitInteractiveSessionRuns({})).toBe(false);
    expect(
      shouldLimitInteractiveSessionRuns({ OPENAWORK_SESSION_CONCURRENCY_LIMITS_INTERACTIVE: '0' }),
    ).toBe(false);
    expect(
      shouldLimitInteractiveSessionRuns({ OPENAWORK_SESSION_CONCURRENCY_LIMITS_INTERACTIVE: '1' }),
    ).toBe(true);
    expect(
      shouldLimitInteractiveSessionRuns({
        OPENAWORK_SESSION_CONCURRENCY_LIMITS_INTERACTIVE: 'true',
      }),
    ).toBe(true);
  });

  it('总开关打开后后台也不再排队（全部直接开跑）', async () => {
    expect(isSessionRunConcurrencyGateDisabled({})).toBe(false);
    vi.stubEnv('OPENAWORK_DISABLE_SESSION_RUN_CONCURRENCY', '1');
    expect(isSessionRunConcurrencyGateDisabled()).toBe(true);

    const first = await acquireRunSlot({ priority: 'background', sessionId: 'sess-1' });
    const second = await acquireRunSlot({ priority: 'background', sessionId: 'sess-2' });
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(currentSnapshot()).toMatchObject({
      active: 0,
      activeUntracked: 2,
      queuedBackground: 0,
    });
    expect(isSessionRunQueued('sess-2')).toBe(false);

    first?.release();
    second?.release();
    expect(currentSnapshot()).toMatchObject({ active: 0, activeUntracked: 0 });
  });
});

describe('acquireSessionRunSlot（显式开启交互限流时的闸门机制）', () => {
  // 旧行为（交互也排队）需显式开启：默认情况下交互回合不走闸门，无法验证排队机制。
  beforeEach(() => {
    vi.stubEnv('OPENAWORK_SESSION_CONCURRENCY_LIMITS_INTERACTIVE', '1');
  });

  it('上限内立即获得槽位，不排队', async () => {
    resolvedLimit = 2;

    const first = await acquireRunSlot({ priority: 'interactive' });
    const second = await acquireRunSlot({ priority: 'interactive' });

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(currentSnapshot()).toMatchObject({
      active: 2,
      queuedInteractive: 0,
      queuedBackground: 0,
    });
  });

  it('达到上限后排队，释放一个才前进一个', async () => {
    const held = await acquireRunSlot({ priority: 'interactive' });
    expect(held).not.toBeNull();

    let granted = false;
    const waiting = acquireRunSlot({ priority: 'interactive' }).then((lease) => {
      granted = true;
      return lease;
    });

    await flushMicrotasks();
    expect(granted).toBe(false);
    expect(currentSnapshot().queuedInteractive).toBe(1);

    held?.release();
    const next = await waiting;
    expect(granted).toBe(true);
    expect(next).not.toBeNull();
    expect(currentSnapshot().active).toBe(1);
  });

  it('release 幂等：重复调用不会把计数减成负数、也不会多放一个', async () => {
    const held = await acquireRunSlot({ priority: 'interactive' });
    held?.release();
    held?.release();
    held?.release();

    expect(currentSnapshot().active).toBe(0);
  });

  it('interactive 队列优先于 background（后台不得饿死用户交互）', async () => {
    const held = await acquireRunSlot({ priority: 'interactive' });
    expect(held).not.toBeNull();

    const order: string[] = [];
    const backgroundWait = acquireRunSlot({ priority: 'background' }).then((lease) => {
      order.push('background');
      return lease;
    });
    const interactiveWait = acquireRunSlot({ priority: 'interactive' }).then((lease) => {
      order.push('interactive');
      return lease;
    });

    await flushMicrotasks();
    expect(order).toEqual([]);

    held?.release();
    await flushMicrotasks();
    expect(order).toEqual(['interactive']);

    // 再释放一次，后台才拿到槽位。
    const interactiveLease = await interactiveWait;
    interactiveLease?.release();
    const backgroundLease = await backgroundWait;
    expect(order).toEqual(['interactive', 'background']);
    expect(backgroundLease).not.toBeNull();
  });

  it('两个队列都非空时新请求也必须排队（不能插队把老请求饿死）', async () => {
    const held = await acquireRunSlot({ priority: 'interactive' });

    let backgroundGranted = false;
    const backgroundWait = acquireRunSlot({ priority: 'background' }).then((lease) => {
      backgroundGranted = true;
      return lease;
    });
    await flushMicrotasks();
    expect(backgroundGranted).toBe(false);

    // 此时 background 在排队；新的 interactive 请求不能因为「优先级高」就直接取槽。
    let freshGranted = false;
    const freshWait = acquireRunSlot({ priority: 'interactive' }).then((lease) => {
      freshGranted = true;
      return lease;
    });
    await flushMicrotasks();
    expect(freshGranted).toBe(false);

    held?.release();
    const freshLease = await freshWait;
    expect(freshLease).not.toBeNull();
    // 必须显式交还：不释放的话后台那一位永远拿不到槽位（这正是本用例要区分的行为）。
    freshLease?.release();
    const backgroundLease = await backgroundWait;
    expect(backgroundLease).not.toBeNull();
  });

  it('队列满时返回 null（调用方据此返回 429，而不是无限排队）', async () => {
    vi.stubEnv('OPENAWORK_SESSION_QUEUE_LIMIT', '1');
    const held = await acquireRunSlot({ priority: 'interactive' });
    expect(held).not.toBeNull();

    // 第一个进队列：允许。
    const queued = acquireRunSlot({ priority: 'background' });
    await flushMicrotasks();

    // 第二个：队列已满 → 立即拒绝。
    const rejected = await acquireRunSlot({ priority: 'interactive' });
    expect(rejected).toBeNull();

    held?.release();
    const granted = await queued;
    expect(granted).not.toBeNull();
  });

  it('排队登记会话 id：排队期间为 true，拿到槽位后立即变 false', async () => {
    const held = await acquireRunSlot({ priority: 'interactive', sessionId: 'sess-a' });
    expect(held).not.toBeNull();

    const waiting = acquireRunSlot({ priority: 'interactive', sessionId: 'sess-b' });
    await flushMicrotasks();
    expect(isSessionRunQueued('sess-b')).toBe(true);
    // 已在跑的会话不算排队。
    expect(isSessionRunQueued('sess-a')).toBe(false);

    held?.release();
    const next = await waiting;
    expect(next).not.toBeNull();
    // 关键：grant 时先摘标记，不留「已取到槽但仍报排队」的窗口。
    expect(isSessionRunQueued('sess-b')).toBe(false);
  });

  it('队列满被拒时不留下排队标记（它从未入队）', async () => {
    vi.stubEnv('OPENAWORK_SESSION_QUEUE_LIMIT', '1');
    const held = await acquireRunSlot({ priority: 'interactive' });
    expect(held).not.toBeNull();

    const queued = acquireRunSlot({ priority: 'background', sessionId: 'sess-queued' });
    await flushMicrotasks();
    expect(isSessionRunQueued('sess-queued')).toBe(true);

    const rejected = await acquireRunSlot({
      priority: 'interactive',
      sessionId: 'sess-rejected',
    });
    expect(rejected).toBeNull();
    expect(isSessionRunQueued('sess-rejected')).toBe(false);

    held?.release();
    await queued;
  });

  it('快照同时反映运行中与两类排队数', async () => {
    const held = await acquireRunSlot({ priority: 'interactive' });
    void acquireRunSlot({ priority: 'background' });
    void acquireRunSlot({ priority: 'interactive' });
    await flushMicrotasks();

    expect(currentSnapshot()).toMatchObject({
      active: 1,
      queuedInteractive: 1,
      queuedBackground: 1,
      limit: 1,
      interactiveGated: true,
    });

    held?.release();
  });
});

describe('并发上限按请求实时解析（设置保存后立即生效）', () => {
  it('排队期间把上限从 1 调大到 2，一次释放会把两个等待者都放行', async () => {
    let limit = 1;
    const resolveLimit = () => limit;

    const held = await acquireSessionRunSlot({ priority: 'background', resolveLimit });
    expect(held).not.toBeNull();

    let firstGranted = false;
    let secondGranted = false;
    const firstWait = acquireSessionRunSlot({ priority: 'background', resolveLimit }).then(
      (lease) => {
        firstGranted = true;
        return lease;
      },
    );
    const secondWait = acquireSessionRunSlot({ priority: 'background', resolveLimit }).then(
      (lease) => {
        secondGranted = true;
        return lease;
      },
    );
    await flushMicrotasks();
    expect(firstGranted).toBe(false);
    expect(secondGranted).toBe(false);

    // 页面把「同时活跃上限」从 1 保存为 2：等待者每次判定都重新调用 resolveLimit。
    limit = 2;
    held?.release();

    const [firstLease, secondLease] = await Promise.all([firstWait, secondWait]);
    expect(firstGranted).toBe(true);
    expect(secondGranted).toBe(true);
    expect(firstLease).not.toBeNull();
    expect(secondLease).not.toBeNull();
    expect(readSessionRunConcurrencySnapshot(limit).active).toBe(2);
  });
});
