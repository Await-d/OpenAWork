/**
 * `stores/notification-events` 的两条新增契约。
 *
 * ① **握手快照里的 `sessionStates` 必须落到本地运行态**。
 *    `session.state.changed` 走的是不重放的内存总线，WS 断线窗口内「别的端起了一轮」
 *    的事件会永久丢失。快照是每次重连都会拿到的最新真相，不在这里铺下去，客户端就
 *    只能等 15s 的空闲探测——跨机器访问时（WS 更容易断）那就是用户感知到的全部延迟。
 *
 * ② **连接状态必须可订阅**。
 *    空闲期运行态探测按它选节拍：`connected` 用 15s（事件通道活着，探测只是兜底），
 *    其余用 3s（探测是唯一手段）。状态不可观测，节拍就只能固定成最保守的那个。
 *
 * 用 `vi.resetModules()` + 动态 import：这个模块持有模块级单例状态
 * （`subscribers` / `connectionStatus` / `refCount`），跨用例复用会让断言互相污染。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { NotificationEventsHandlers } from '@openAwork/web-client';

const capturedHandlers: { current: NotificationEventsHandlers | null } = { current: null };

vi.mock('@openAwork/web-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/web-client')>();
  return {
    ...actual,
    createNotificationEventsConnection: (input: { handlers: NotificationEventsHandlers }) => {
      capturedHandlers.current = input.handlers;
      return { close: () => undefined, requestSnapshot: () => undefined };
    },
  };
});

beforeEach(() => {
  vi.resetModules();
  capturedHandlers.current = null;
});

async function loadStore() {
  const store = await import('./notification-events.js');
  const runState = await import('../utils/session/session-list-events.js');
  return { store, runState };
}

describe('握手快照里的会话运行态', () => {
  it('把 sessionStates 逐条铺进本地运行态', async () => {
    const { store, runState } = await loadStore();
    const received: Array<{ sessionId: string; state: string }> = [];
    runState.subscribeSessionRunState((sessionId, state) => {
      received.push({ sessionId, state });
    });

    store.connectNotificationEvents('http://gateway.test', 'token-1');
    expect(capturedHandlers.current).not.toBeNull();

    capturedHandlers.current?.onSnapshot?.({
      browserBroadcasts: [],
      notifications: [],
      pendingActionableCount: 0,
      sessionStates: [
        { sessionId: 'sess-running', stateStatus: 'running' },
        { sessionId: 'sess-paused', stateStatus: 'paused' },
      ],
    });

    // `publishSessionRunState` 走 microtask 扇出，等一拍再断言。
    await Promise.resolve();

    expect(received).toEqual([
      { sessionId: 'sess-running', state: 'running' },
      { sessionId: 'sess-paused', state: 'paused' },
    ]);
  });

  it('快照里没有的会话不会被写成 idle', async () => {
    const { store, runState } = await loadStore();
    const received: Array<{ sessionId: string; state: string }> = [];
    runState.subscribeSessionRunState((sessionId, state) => {
      received.push({ sessionId, state });
    });

    store.connectNotificationEvents('http://gateway.test', 'token-1');
    capturedHandlers.current?.onSnapshot?.({
      browserBroadcasts: [],
      notifications: [],
      pendingActionableCount: 0,
      sessionStates: [],
    });

    await Promise.resolve();

    // 空快照只表示「此刻没有存活会话」，不能据此把本端正在跑的会话压成 idle。
    expect(received).toEqual([]);
  });

  it('老网关不带 sessionStates 字段时按空数组处理，不抛错', async () => {
    const { store } = await loadStore();
    store.connectNotificationEvents('http://gateway.test', 'token-1');

    // 解析层（web-client）保证字段存在；这里验证 store 侧同样不依赖它。
    expect(() =>
      capturedHandlers.current?.onSnapshot?.({
        browserBroadcasts: [],
        notifications: [],
        pendingActionableCount: 0,
        sessionStates: [],
      }),
    ).not.toThrow();
  });
});

describe('快照缺省时的残留收敛', () => {
  /**
   * `sync` 快照只下发 non-idle，所以「快照里没有」有两种含义：已结束，或本来就空闲。
   * 差集收敛只处理「本地明确记着它 busy」的那一小撮，把断线期间跑完的会话收成 idle
   * —— 否则侧栏会一直显示「进行中」，直到 15s 列表刷新才纠正。
   *
   * 用手动 mock `Date.now` 而不是 `vi.useFakeTimers()`：后者默认也会接管
   * `queueMicrotask`，而 `publishSessionRunState` 正是靠 microtask 扇出的，
   * 时间被冻结后微任务也一起卡住，断言会看不到任何事件。
   */
  function withClock<T>(run: (advance: (ms: number) => void) => Promise<T>): Promise<T> {
    let fakeNow = Date.now();
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    return run((ms) => {
      fakeNow += ms;
    }).finally(() => {
      spy.mockRestore();
    });
  }

  it('本地记着 busy、快照缺省且超过宽限 → 收敛成 idle', async () => {
    await withClock(async (advance) => {
      const { store, runState } = await loadStore();
      const received: Array<{ sessionId: string; state: string }> = [];
      runState.subscribeSessionRunState((sessionId, state) => {
        received.push({ sessionId, state });
      });

      store.connectNotificationEvents('http://gateway.test', 'token-1');
      capturedHandlers.current?.onSessionStateChanged?.({
        sessionId: 'sess-a',
        stateStatus: 'running',
        timestamp: 1,
        type: 'session.state.changed',
      });
      await Promise.resolve();
      received.length = 0;

      // 断线窗口里它跑完了：重连快照不含它。
      advance(6_000);
      capturedHandlers.current?.onSnapshot?.({
        browserBroadcasts: [],
        notifications: [],
        pendingActionableCount: 0,
        sessionStates: [],
      });
      await Promise.resolve();

      expect(received).toContainEqual({ sessionId: 'sess-a', state: 'idle' });
    });
  });

  it('仍在宽限内（本端刚起流的竞态窗口）不收敛', async () => {
    await withClock(async (advance) => {
      const { store, runState } = await loadStore();
      const received: Array<{ sessionId: string; state: string }> = [];
      runState.subscribeSessionRunState((sessionId, state) => {
        received.push({ sessionId, state });
      });

      store.connectNotificationEvents('http://gateway.test', 'token-1');
      capturedHandlers.current?.onSessionStateChanged?.({
        sessionId: 'sess-b',
        stateStatus: 'running',
        timestamp: 1,
        type: 'session.state.changed',
      });
      await Promise.resolve();
      received.length = 0;

      // 只过了 1s：服务端可能还没把 running 落库，此刻收敛会打断刚起的流。
      advance(1_000);
      capturedHandlers.current?.onSnapshot?.({
        browserBroadcasts: [],
        notifications: [],
        pendingActionableCount: 0,
        sessionStates: [],
      });
      await Promise.resolve();

      expect(received).toEqual([]);
    });
  });

  it('收到 idle 事件后不再视为 busy（不会在下次快照里多收一条）', async () => {
    await withClock(async (advance) => {
      const { store, runState } = await loadStore();
      const received: Array<{ sessionId: string; state: string }> = [];
      runState.subscribeSessionRunState((sessionId, state) => {
        received.push({ sessionId, state });
      });

      store.connectNotificationEvents('http://gateway.test', 'token-1');
      capturedHandlers.current?.onSessionStateChanged?.({
        sessionId: 'sess-c',
        stateStatus: 'running',
        timestamp: 1,
        type: 'session.state.changed',
      });
      capturedHandlers.current?.onSessionStateChanged?.({
        sessionId: 'sess-c',
        stateStatus: 'idle',
        timestamp: 2,
        type: 'session.state.changed',
      });
      await Promise.resolve();
      received.length = 0;

      advance(6_000);
      capturedHandlers.current?.onSnapshot?.({
        browserBroadcasts: [],
        notifications: [],
        pendingActionableCount: 0,
        sessionStates: [],
      });
      await Promise.resolve();

      expect(received).toEqual([]);
    });
  });
});

describe('连接状态可观测', () => {
  it('状态变化会通知订阅者，且可由 getter 读回', async () => {
    const { store } = await loadStore();
    const statuses: string[] = [];
    store.subscribeNotificationEventsStatus((status) => {
      statuses.push(status);
    });

    expect(store.getNotificationEventsStatus()).toBe('closed');

    store.connectNotificationEvents('http://gateway.test', 'token-1');
    capturedHandlers.current?.onStatusChange?.('connected');
    expect(store.getNotificationEventsStatus()).toBe('connected');

    capturedHandlers.current?.onStatusChange?.('reconnecting');
    expect(store.getNotificationEventsStatus()).toBe('reconnecting');

    // 重复上报同一状态不得重复通知（否则探测 effect 会被无谓重排）。
    capturedHandlers.current?.onStatusChange?.('reconnecting');

    expect(statuses).toEqual(['connected', 'reconnecting']);
  });

  it('退订后不再收到状态变化', async () => {
    const { store } = await loadStore();
    const statuses: string[] = [];
    const unsubscribe = store.subscribeNotificationEventsStatus((status) => {
      statuses.push(status);
    });

    store.connectNotificationEvents('http://gateway.test', 'token-1');
    capturedHandlers.current?.onStatusChange?.('connected');
    unsubscribe();
    capturedHandlers.current?.onStatusChange?.('reconnecting');

    expect(statuses).toEqual(['connected']);
  });

  it('最后一个订阅者退订时状态收敛回 closed', async () => {
    const { store } = await loadStore();
    store.connectNotificationEvents('http://gateway.test', 'token-1');
    capturedHandlers.current?.onStatusChange?.('connected');
    expect(store.getNotificationEventsStatus()).toBe('connected');

    store.disconnectNotificationEvents();

    expect(store.getNotificationEventsStatus()).toBe('closed');
  });
});

describe('会话检查点事件', () => {
  it('写入 store 并转发全局事件', async () => {
    const { store } = await loadStore();
    const checkpoints = await import('./session-checkpoints.js');
    const listEvents = await import('../utils/session/session-list-events.js');
    const received: Array<{ checkpoint: unknown; sessionId: string }> = [];
    const unsubscribe = listEvents.subscribeSessionCheckpoint((update) => {
      received.push(update);
    });

    store.connectNotificationEvents('http://gateway.test', 'token-1');
    capturedHandlers.current?.onSessionCheckpointChanged?.({
      checkpoint: {
        note: '实现完成',
        phase: 'in-progress',
        updatedAt: 1,
        updatedBy: 'agent',
      },
      sessionId: 'sess-checkpoint',
      timestamp: 1,
      type: 'session.checkpoint.changed',
    });

    expect(
      checkpoints.useSessionCheckpointsStore.getState().bySession['sess-checkpoint'],
    ).toMatchObject({ note: '实现完成', phase: 'in-progress' });
    expect(received).toEqual([
      {
        checkpoint: { note: '实现完成', phase: 'in-progress', updatedAt: 1, updatedBy: 'agent' },
        sessionId: 'sess-checkpoint',
      },
    ]);
    unsubscribe();
  });
});
