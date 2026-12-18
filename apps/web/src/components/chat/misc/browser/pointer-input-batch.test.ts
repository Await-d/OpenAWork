import { describe, expect, it } from 'vitest';
import type { BrowserLiveClientMessage } from '@openAwork/shared';

import { createPointerInputBatch, type PointerFrameScheduler } from './pointer-input-batch.js';

/** 手动驱动的调度器：由测试显式决定「这一帧什么时候结束」。 */
function createManualScheduler(): {
  scheduler: PointerFrameScheduler;
  pendingCount: () => number;
  flush: () => void;
} {
  let nextHandle = 1;
  const callbacks = new Map<number, () => void>();
  return {
    scheduler: {
      request: (callback) => {
        const handle = nextHandle;
        nextHandle += 1;
        callbacks.set(handle, callback);
        return handle;
      },
      cancel: (handle) => {
        callbacks.delete(handle);
      },
    },
    pendingCount: () => callbacks.size,
    flush: () => {
      const pending = [...callbacks.entries()];
      callbacks.clear();
      for (const [, callback] of pending) callback();
    },
  };
}

function setup(): {
  sent: BrowserLiveClientMessage[];
  batch: ReturnType<typeof createPointerInputBatch>;
  pendingCount: () => number;
  flush: () => void;
} {
  const driver = createManualScheduler();
  const sent: BrowserLiveClientMessage[] = [];
  const batch = createPointerInputBatch((message) => {
    sent.push(message);
  }, driver.scheduler);
  return { sent, batch, pendingCount: driver.pendingCount, flush: driver.flush };
}

describe('createPointerInputBatch', () => {
  it('同一帧内多次移动只下发最后一次坐标', () => {
    const { batch, sent, flush } = setup();

    batch.move({ x: 1, y: 1 });
    batch.move({ x: 20, y: 30 });
    batch.move({ x: 40, y: 50 });
    flush();

    expect(sent).toEqual([{ ch: 'input', kind: 'mouse', type: 'mouseMoved', x: 40, y: 50 }]);
  });

  it('坐标与上一次下发相同则不再发', () => {
    const { batch, sent, flush } = setup();

    batch.move({ x: 10, y: 10 });
    flush();
    batch.move({ x: 10, y: 10 });
    flush();

    expect(sent).toHaveLength(1);

    batch.move({ x: 11, y: 10 });
    flush();
    expect(sent).toHaveLength(2);
  });

  it('同一帧内的滚轮增量累加为一条，零增量不下发', () => {
    const { batch, sent, flush } = setup();

    batch.wheel({ x: 5, y: 6 }, { x: 0, y: 40 });
    batch.wheel({ x: 5, y: 6 }, { x: 4, y: 60 });
    flush();

    expect(sent).toEqual([{ ch: 'input', kind: 'wheel', x: 5, y: 6, deltaX: 4, deltaY: 100 }]);

    batch.wheel({ x: 5, y: 6 }, { x: 0, y: 0 });
    flush();
    expect(sent).toHaveLength(1);
  });

  it('同一帧内移动与滚轮各下发一条，移动在前', () => {
    const { batch, sent, flush } = setup();

    batch.wheel({ x: 7, y: 8 }, { x: 0, y: 10 });
    batch.move({ x: 7, y: 8 });
    flush();

    expect(sent.map((message) => (message.ch === 'input' ? message.kind : message.ch))).toEqual([
      'mouse',
      'wheel',
    ]);
  });

  /**
   * 亚像素抖动不值得上行：每发一次 `mouseMoved`，远端页面都会重新命中测试并产出一帧
   * 全量 JPEG，而位移在 1px 以内时用户根本看不出画面变化。
   */
  it('位移不足阈值时不重复上行', () => {
    const { batch, sent, flush } = setup();

    batch.move({ x: 100, y: 100 });
    flush();
    expect(sent).toHaveLength(1);

    // 同一像素内的小幅抖动：丢弃。
    batch.move({ x: 100.2, y: 100.1 });
    flush();
    batch.move({ x: 100.5, y: 100.4 });
    flush();
    expect(sent).toHaveLength(1);

    // 跨过 1px：必须上行。
    batch.move({ x: 102, y: 100 });
    flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ ch: 'input', kind: 'mouse', type: 'mouseMoved', x: 102, y: 100 });
  });

  it('首帧移动不需要历史坐标也会上行', () => {
    const { batch, sent, flush } = setup();

    batch.move({ x: 0, y: 0 });
    flush();

    expect(sent).toEqual([{ ch: 'input', kind: 'mouse', type: 'mouseMoved', x: 0, y: 0 }]);
  });

  it('滚轮不参与阈值判定：每一分增量都必须送达', () => {
    const { batch, sent, flush } = setup();

    batch.wheel({ x: 10, y: 10 }, { x: 0, y: 0.5 });
    flush();

    // 增量为 0.5 也是真实位移，不能因为「幅度小」丢掉（否则滚动距离会缩水）。
    expect(sent).toEqual([{ ch: 'input', kind: 'wheel', x: 10, y: 10, deltaX: 0, deltaY: 0.5 }]);
  });

  it('一个动画帧只调度一次，dispose 后丢弃挂起的输入', () => {
    const { batch, sent, pendingCount, flush } = setup();

    batch.move({ x: 1, y: 2 });
    batch.move({ x: 3, y: 4 });
    expect(pendingCount()).toBe(1);

    batch.dispose();
    expect(pendingCount()).toBe(0);
    flush();

    expect(sent).toHaveLength(0);
  });

  it('moveImmediate 不等动画帧，当帧立即上行（拖动跟手）', () => {
    const { batch, sent, pendingCount } = setup();

    batch.moveImmediate({ x: 5, y: 6 });

    // 关键：一行 flush 都没调用就已经发出去了。
    expect(sent).toEqual([{ ch: 'input', kind: 'mouse', type: 'mouseMoved', x: 5, y: 6 }]);
    expect(pendingCount()).toBe(0);
  });

  it('moveImmediate 会作废已挂起的合并任务，避免同一坐标发两次', () => {
    const { batch, sent, pendingCount, flush } = setup();

    batch.move({ x: 1, y: 1 });
    expect(pendingCount()).toBe(1);

    batch.moveImmediate({ x: 9, y: 9 });
    expect(sent).toEqual([{ ch: 'input', kind: 'mouse', type: 'mouseMoved', x: 9, y: 9 }]);

    // 挂起的 rAF 已被取消：flush 不会再补发一次。
    flush();
    expect(sent).toHaveLength(1);
  });

  it('moveImmediate 仍然过位移阈值：同一像素内的抖动不产帧', () => {
    const { batch, sent, flush } = setup();

    batch.moveImmediate({ x: 10, y: 10 });
    expect(sent).toHaveLength(1);

    // 亚像素抖动对远端毫无意义，却会白白产出一帧全量 JPEG。
    batch.moveImmediate({ x: 10, y: 10 });
    expect(sent).toHaveLength(1);

    batch.moveImmediate({ x: 12, y: 10 });
    flush();
    expect(sent).toHaveLength(2);
  });

  it('拖动期间连续移动只保留最新坐标，避免以硬件频率洪泛 CDP', () => {
    const { batch, sent, pendingCount, flush } = setup();

    batch.moveImmediate({ x: 10, y: 10 });
    batch.moveImmediate({ x: 20, y: 20 });
    batch.moveImmediate({ x: 30, y: 30 });

    expect(sent).toHaveLength(1);
    expect(pendingCount()).toBe(1);

    flush();
    expect(sent).toEqual([
      { ch: 'input', kind: 'mouse', type: 'mouseMoved', x: 10, y: 10 },
      { ch: 'input', kind: 'mouse', type: 'mouseMoved', x: 30, y: 30 },
    ]);
  });

  /**
   * 回归：拖动期间的每一条移动都要带按键掩码。
   *
   * 这一层是批处理收口点——首点（立即上行）与后续点（按帧合并）都得带。漏掉任一条，
   * 远端就会把它读成「无按键移动」，文本选择在那一刻中断（「跟手一下就断」）。
   */
  it('拖动移动携带按键掩码：首点与合并后的点都不能丢', () => {
    const { batch, sent, flush } = setup();

    batch.moveImmediate({ x: 10, y: 10 }, 1);
    batch.moveImmediate({ x: 20, y: 20 }, 1);
    batch.moveImmediate({ x: 30, y: 30 }, 1);
    flush();

    expect(sent).toEqual([
      { ch: 'input', kind: 'mouse', type: 'mouseMoved', x: 10, y: 10, buttons: 1 },
      { ch: 'input', kind: 'mouse', type: 'mouseMoved', x: 30, y: 30, buttons: 1 },
    ]);
  });

  it('未提供按键掩码时不下发该字段（悬停 / 老宿主保持原语义）', () => {
    const { batch, sent, flush } = setup();

    batch.move({ x: 4, y: 4 });
    flush();

    expect(sent).toEqual([{ ch: 'input', kind: 'mouse', type: 'mouseMoved', x: 4, y: 4 }]);
  });

  describe('触摸输入', () => {
    const touch = (id: number, x: number, y: number) => ({ id, x, y });

    it('touchStart / touchEnd 立即上行，touchMove 同帧合并为最新一组触点', () => {
      const { batch, sent, pendingCount, flush } = setup();

      batch.touchStart([touch(1, 10, 20)]);
      expect(sent).toEqual([
        { ch: 'input', kind: 'touch', type: 'touchStart', points: [{ id: 1, x: 10, y: 20 }] },
      ]);

      batch.touchMove([touch(1, 12, 24)]);
      batch.touchMove([touch(1, 30, 40)]);
      expect(pendingCount()).toBe(1);
      flush();

      expect(sent.at(-1)).toEqual({
        ch: 'input',
        kind: 'touch',
        type: 'touchMove',
        points: [{ id: 1, x: 30, y: 40 }],
      });

      batch.touchEnd([]);
      expect(sent.at(-1)).toEqual({
        ch: 'input',
        kind: 'touch',
        type: 'touchEnd',
        points: [],
      });
    });

    it('touchEnd 丢弃待发的 touchMove，避免抬手之后重新激活手势', () => {
      const { batch, sent, pendingCount, flush } = setup();

      batch.touchStart([touch(1, 1, 1)]);
      batch.touchMove([touch(1, 5, 5)]);
      expect(pendingCount()).toBe(1);

      batch.touchEnd([]);
      expect(pendingCount()).toBe(0);
      flush();

      expect(
        sent.map((message) =>
          message.ch === 'input' && message.kind === 'touch' ? message.type : message.ch,
        ),
      ).toEqual(['touchStart', 'touchEnd']);
    });

    it('多指抬手时 touchEnd 携带剩余触点', () => {
      const { batch, sent } = setup();

      batch.touchStart([touch(1, 10, 10), touch(2, 20, 20)]);
      batch.touchEnd([touch(2, 20, 20)]);

      expect(sent.at(-1)).toEqual({
        ch: 'input',
        kind: 'touch',
        type: 'touchEnd',
        points: [{ id: 2, x: 20, y: 20 }],
      });
    });

    it('touchCancel 发送空触点并丢弃待发移动', () => {
      const { batch, sent, pendingCount, flush } = setup();

      batch.touchStart([touch(1, 1, 1)]);
      batch.touchMove([touch(1, 2, 2)]);
      batch.touchCancel();
      expect(pendingCount()).toBe(0);
      flush();

      expect(sent.at(-1)).toEqual({
        ch: 'input',
        kind: 'touch',
        type: 'touchCancel',
        points: [],
      });
    });

    it('触摸与鼠标各自调度，互不阻塞', () => {
      const { batch, sent, pendingCount, flush } = setup();

      batch.move({ x: 1, y: 1 });
      batch.touchStart([touch(1, 10, 10)]);
      batch.touchMove([touch(1, 20, 20)]);
      // 鼠标移动与触摸移动各占一个调度槽；touchStart 已立即上行。
      expect(pendingCount()).toBe(2);
      flush();

      expect(sent.map((message) => (message.ch === 'input' ? message.kind : message.ch))).toEqual([
        'touch',
        'mouse',
        'touch',
      ]);
    });
  });
});
