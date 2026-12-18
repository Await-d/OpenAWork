import { describe, expect, it, vi } from 'vitest';
import type { BrowserLiveInputMessage } from '@openAwork/shared';
import { createLiveInputDispatcher } from '../../browser-live/input-dispatch.js';

/**
 * 可控的慢派发：每次 `dispatch` 都返回一个待兑现的 promise，由测试决定何时放行。
 *
 * 这正是问题现场的形状——重渲染页面上的 `Input.dispatchMouseEvent` 几十毫秒才回来，
 * 而客户端按动画帧持续上行。
 */
function createSlowDispatch() {
  const inFlight: Array<() => void> = [];
  const dispatched: BrowserLiveInputMessage[] = [];
  const dispatch = (message: BrowserLiveInputMessage): Promise<void> => {
    dispatched.push(message);
    return new Promise<void>((resolve) => {
      inFlight.push(resolve);
    });
  };
  return {
    dispatch,
    dispatched,
    /** 放行当前在飞的那一条（含等它把下一条也发出去的微任务）。 */
    async release(): Promise<void> {
      const resolve = inFlight.shift();
      resolve?.();
      await Promise.resolve();
      await Promise.resolve();
    },
    get inFlightCount(): number {
      return inFlight.length;
    },
  };
}

function move(x: number, y: number, buttons?: number): BrowserLiveInputMessage {
  return {
    ch: 'input',
    kind: 'mouse',
    type: 'mouseMoved',
    x,
    y,
    ...(buttons !== undefined ? { buttons } : {}),
  };
}

function wheel(deltaY: number, x = 10, y = 10): BrowserLiveInputMessage {
  return { ch: 'input', kind: 'wheel', x, y, deltaX: 0, deltaY };
}

describe('createLiveInputDispatcher', () => {
  it('同一时刻最多一条派发在飞，排队中的移动被合并成最新坐标', async () => {
    const slow = createSlowDispatch();
    const dispatcher = createLiveInputDispatcher(slow.dispatch);

    dispatcher.enqueue(move(10, 10));
    // 首条立刻派发（同步），后续落进队列。
    expect(slow.dispatched).toHaveLength(1);
    expect(slow.inFlightCount).toBe(1);

    dispatcher.enqueue(move(20, 20));
    dispatcher.enqueue(move(30, 30));
    dispatcher.enqueue(move(40, 40));

    // 三次移动只留最新一条：队列深度恒为 1，不会随页面多慢而膨胀。
    expect(dispatcher.depth()).toBe(1);
    expect(slow.inFlightCount).toBe(1);

    await slow.release();
    expect(slow.dispatched).toHaveLength(2);
    expect(slow.dispatched[1]).toMatchObject({ kind: 'mouse', x: 40, y: 40 });
  });

  it('队列可以按节奏排空：每条在飞时最多再积一条', async () => {
    const slow = createSlowDispatch();
    const dispatcher = createLiveInputDispatcher(slow.dispatch);

    dispatcher.enqueue(move(1, 1));
    for (let index = 0; index < 10; index += 1) {
      dispatcher.enqueue(move(100 + index, 100 + index));
    }
    // 十条移动被压成一条待发。
    expect(dispatcher.depth()).toBe(1);

    await slow.release();
    // 排空后队列为空，累计只派发了两条（首条 + 最终位置）。
    expect(dispatcher.depth()).toBe(0);
    await slow.release();
    expect(slow.dispatched).toHaveLength(2);
    expect(slow.dispatched.at(-1)).toMatchObject({ x: 109, y: 109 });
  });

  it('滚轮增量累加而不是丢弃：总位移不丢', async () => {
    const slow = createSlowDispatch();
    const dispatcher = createLiveInputDispatcher(slow.dispatch);

    dispatcher.enqueue(wheel(50));
    dispatcher.enqueue(wheel(50));
    dispatcher.enqueue(wheel(50));

    await slow.release();
    expect(slow.dispatched).toHaveLength(2);
    // 后两条合成一条，deltaY = 100。
    expect(slow.dispatched[1]).toMatchObject({ kind: 'wheel', deltaY: 100 });
  });

  it('按键 / 文本 / 按下松开一律按序保留，不参与合并', async () => {
    const slow = createSlowDispatch();
    const dispatcher = createLiveInputDispatcher(slow.dispatch);

    dispatcher.enqueue(move(10, 10));
    dispatcher.enqueue({ ch: 'input', kind: 'key', type: 'keyDown', key: 'a' });
    dispatcher.enqueue({ ch: 'input', kind: 'key', type: 'keyUp', key: 'a' });
    dispatcher.enqueue({ ch: 'input', kind: 'text', text: '你好' });

    expect(dispatcher.depth()).toBe(3);

    await slow.release();
    await slow.release();
    await slow.release();
    await slow.release();
    expect(slow.dispatched.map((message) => message.kind)).toEqual(['mouse', 'key', 'key', 'text']);
  });

  it('合并只作用于队尾：按下之后的移动不会插到按下之前', async () => {
    const slow = createSlowDispatch();
    const dispatcher = createLiveInputDispatcher(slow.dispatch);

    // 首条占住在飞位置。
    dispatcher.enqueue(move(10, 10));
    dispatcher.enqueue(move(20, 20));
    dispatcher.enqueue({ ch: 'input', kind: 'mouse', type: 'mousePressed', x: 20, y: 20 });
    // 队尾是 pressed，这条移动必须追加而不是替换掉它。
    dispatcher.enqueue(move(30, 30, 1));

    expect(dispatcher.depth()).toBe(3);

    await slow.release();
    await slow.release();
    await slow.release();
    expect(
      slow.dispatched.map((message) => (message.kind === 'mouse' ? message.type : message.kind)),
    ).toEqual(['mouseMoved', 'mouseMoved', 'mousePressed', 'mouseMoved']);
  });

  it('触摸移动按最新触点合并，touchStart / touchEnd 保持原序', async () => {
    const slow = createSlowDispatch();
    const dispatcher = createLiveInputDispatcher(slow.dispatch);

    const touchStart: BrowserLiveInputMessage = {
      ch: 'input',
      kind: 'touch',
      type: 'touchStart',
      points: [{ id: 1, x: 10, y: 10 }],
    };
    const touchMove = (x: number, y: number): BrowserLiveInputMessage => ({
      ch: 'input',
      kind: 'touch',
      type: 'touchMove',
      points: [{ id: 1, x, y }],
    });
    const touchEnd: BrowserLiveInputMessage = {
      ch: 'input',
      kind: 'touch',
      type: 'touchEnd',
      points: [],
    };

    dispatcher.enqueue(touchStart);
    dispatcher.enqueue(touchMove(20, 20));
    dispatcher.enqueue(touchMove(30, 30));
    dispatcher.enqueue(touchEnd);

    // 首条 touchStart 立刻派发；两条 touchMove 合并为最新一条，touchEnd 追加在后。
    expect(dispatcher.depth()).toBe(2);

    await slow.release();
    await slow.release();
    await slow.release();
    expect(
      slow.dispatched.map((message) => (message.kind === 'touch' ? message.type : message.kind)),
    ).toEqual(['touchStart', 'touchMove', 'touchEnd']);
    expect(slow.dispatched[1]).toMatchObject({
      kind: 'touch',
      type: 'touchMove',
      points: [{ id: 1, x: 30, y: 30 }],
    });
  });

  it('派发失败只回调、不中断队列', async () => {
    const seen: BrowserLiveInputMessage[] = [];
    const onError = vi.fn();
    const dispatcher = createLiveInputDispatcher((message) => {
      seen.push(message);
      return message.kind === 'key' ? Promise.reject(new Error('boom')) : Promise.resolve();
    }, onError);

    dispatcher.enqueue({ ch: 'input', kind: 'key', type: 'keyDown', key: 'a' });
    dispatcher.enqueue(move(10, 10));
    await dispatcher.idle();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(seen).toHaveLength(2);
  });

  it('dispose 丢弃尚未派发的输入', async () => {
    const slow = createSlowDispatch();
    const dispatcher = createLiveInputDispatcher(slow.dispatch);

    dispatcher.enqueue(move(10, 10));
    dispatcher.enqueue(move(20, 20));
    expect(dispatcher.depth()).toBe(1);

    dispatcher.dispose();
    expect(dispatcher.depth()).toBe(0);

    await slow.release();
    // 只有被作废前已经发出的那一条落到 dispatch。
    expect(slow.dispatched).toHaveLength(1);

    dispatcher.enqueue(move(30, 30));
    expect(dispatcher.depth()).toBe(0);
  });
});
