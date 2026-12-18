/**
 * 上行输入的「串行 + 合并」派发器。
 *
 * ## 为什么需要
 *
 * 客户端的 `pointer-input-batch` 已经把指针输入压到「每个动画帧最多一条」，也就是
 * 常态约 60 条/秒。这个频率在普通页面上毫无问题，但在**重渲染页面**（全屏 WebGL、
 * 持续粒子/着色器动画、大型 3D 场景）上会出事：
 *
 * `Input.dispatchMouseEvent` 要等浏览器进程把事件投递给渲染器并处理完才返回。渲染器
 * 主线程被自己的渲染循环占满时，单次派发可能是 30–100ms，而客户端仍按 60 条/秒上行。
 * 每个 WS 消息各自 `await` 一次派发（`@fastify/websocket` 不串行化 message handler），
 * 于是同时在飞的 CDP 命令越堆越多：**输入队列随卡片时间线性膨胀**，用户看到的是
 * 「鼠标已经停了，画面里的指针还在慢慢追」——现场描述就是「一点操作就卡爆」。
 *
 * ## 两条不变量
 *
 * 1. **同一时刻最多一条派发在飞**。队列深度由「生产速率」决定，不再由「页面有多慢」
 *    决定。页面卡 200ms 就只多积一条，而不是多积 12 条。
 * 2. **同类别可弃的消息合并**。`mouseMoved` 是绝对坐标，中间位置对远端页面没有价值
 *    （Chrome 自己的 pointer 事件合并就是这个语义）；`wheel` 的每一分增量都对应真实
 *    位移，因此**累加**而不是丢弃。
 *
 * ## 不能合并的东西
 *
 * `mousePressed` / `mouseReleased` / `key` / `text` 一律按原序追加：它们带状态语义
 * （按下建立选择锚点、按键顺序决定快捷键、文本是一条完整插入），丢一条就是行为错误。
 *
 * 合并只作用于**队尾**，且必须与队尾同类别。这一点保证顺序不被破坏：队列
 * `[move(buttons=0), mousePressed]` 之后再来一条 `move(buttons=1)`，队尾是 pressed，
 * 于是追加而不是替换——不会把「按下之后」的移动排到「按下之前」。
 */

import type { BrowserLiveInputMessage } from '@openAwork/shared';

/** 可用于合并的输入类别；`null` = 必须原序保留。 */
type CoalesceCategory = 'move' | 'wheel' | 'touchMove';

function coalesceCategoryOf(message: BrowserLiveInputMessage): CoalesceCategory | null {
  if (message.kind === 'wheel') {
    return 'wheel';
  }
  // 只有「移动」是可弃的：它的语义是「指针此刻在哪」，旧坐标到下一帧就失去意义。
  if (message.kind === 'mouse' && message.type === 'mouseMoved') {
    return 'move';
  }
  // 触摸滑动同理：`touchMove` 携带的是当前全部触点位置，同一帧内只保最新一组。
  // `touchStart` / `touchEnd` / `touchCancel` 带状态语义（触点增减），必须原序保留。
  if (message.kind === 'touch' && message.type === 'touchMove') {
    return 'touchMove';
  }
  return null;
}

/**
 * 把队尾消息与更新的同类别消息合成一条。
 *
 * - `move`：直接用新消息（绝对坐标，旧点没有价值）；
 * - `wheel`：保留新消息的落点，**累加**增量——滚轮位移不能像坐标那样丢弃，
 *   否则用户滚了 100px、页面只走 20px。
 */
function mergeCoalesced(
  tail: BrowserLiveInputMessage,
  next: BrowserLiveInputMessage,
): BrowserLiveInputMessage {
  if (tail.kind === 'wheel' && next.kind === 'wheel') {
    return {
      ...next,
      deltaX: tail.deltaX + next.deltaX,
      deltaY: tail.deltaY + next.deltaY,
    };
  }
  return next;
}

export interface LiveInputDispatcher {
  /** 入队一条输入；不返回 Promise——调用方（WS message handler）不该为它挂着。 */
  enqueue(message: BrowserLiveInputMessage): void;
  /** 队列排空（含在飞那一条）；仅测试与关流收尾需要。 */
  idle(): Promise<void>;
  /** 丢弃未派发的输入（连接关闭）。在飞那一条无法取消，会自然跑完。 */
  dispose(): void;
  /** 当前排队的条数（不含在飞）；仅测试与日志用。 */
  depth(): number;
}

/**
 * @param dispatch 真正执行派发的函数（通常是 `handle.session.dispatchInput`）。
 * @param onError 派发失败的处理；输入没有响应通道，失败只能记日志，**不得**冒泡成
 *   「连接错误」——一条派发失败不该把整条实时画面弄断。
 */
export function createLiveInputDispatcher(
  dispatch: (message: BrowserLiveInputMessage) => Promise<void>,
  onError: (error: unknown) => void = () => undefined,
): LiveInputDispatcher {
  const queue: BrowserLiveInputMessage[] = [];
  let busy = false;
  let disposed = false;
  let idleWaiters: Array<() => void> = [];

  const settleIdle = (): void => {
    if (idleWaiters.length === 0) {
      return;
    }
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  };

  const drain = (): void => {
    if (busy) {
      return;
    }
    if (disposed) {
      queue.length = 0;
      settleIdle();
      return;
    }
    const next = queue.shift();
    if (next === undefined) {
      settleIdle();
      return;
    }
    busy = true;
    void dispatch(next)
      .catch((error: unknown) => {
        onError(error);
      })
      .finally(() => {
        busy = false;
        drain();
      });
  };

  return {
    enqueue(message) {
      if (disposed) {
        return;
      }
      const category = coalesceCategoryOf(message);
      const tail = queue.at(-1);
      if (category !== null && tail !== undefined && coalesceCategoryOf(tail) === category) {
        queue[queue.length - 1] = mergeCoalesced(tail, message);
      } else {
        queue.push(message);
      }
      drain();
    },
    async idle() {
      if (!busy && queue.length === 0) {
        return;
      }
      await new Promise<void>((resolve) => {
        idleWaiters.push(resolve);
      });
    },
    dispose() {
      disposed = true;
      queue.length = 0;
      // 在飞的那条跑完会再次走 drain，届时才真正 settle；但已 dispose 时队列恒空，
      // 所以这里只在没有在飞时直接放行等待者，避免 idle() 永远挂着。
      if (!busy) {
        settleIdle();
      }
    },
    depth() {
      return queue.length;
    },
  };
}
