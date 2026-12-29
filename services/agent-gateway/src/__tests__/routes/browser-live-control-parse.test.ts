import { describe, expect, it } from 'vitest';
import { parseBrowserLiveClientMessage } from '../../routes/browser-live.js';

describe('browser-live 控制消息解析', () => {
  it('解析浏览器历史后退 / 前进', () => {
    expect(parseBrowserLiveClientMessage({ ch: 'control', action: 'goBack' })).toEqual({
      ch: 'control',
      action: 'goBack',
    });
    expect(parseBrowserLiveClientMessage({ ch: 'control', action: 'goForward' })).toEqual({
      ch: 'control',
      action: 'goForward',
    });
  });

  it('已支持的动作保持原语义', () => {
    expect(parseBrowserLiveClientMessage({ ch: 'control', action: 'reload' })).toEqual({
      ch: 'control',
      action: 'reload',
    });
    expect(
      parseBrowserLiveClientMessage({ ch: 'control', action: 'navigate', url: 'https://a.test/' }),
    ).toEqual({ ch: 'control', action: 'navigate', url: 'https://a.test/' });
  });

  it('未知动作一律拒绝', () => {
    expect(parseBrowserLiveClientMessage({ ch: 'control', action: 'goForwardX' })).toBeNull();
    expect(
      parseBrowserLiveClientMessage({ ch: 'control', action: 'navigate', url: '' }),
    ).toBeNull();
  });

  it('copySelection 作为独立控制动作透传', () => {
    expect(parseBrowserLiveClientMessage({ ch: 'control', action: 'copySelection' })).toEqual({
      ch: 'control',
      action: 'copySelection',
    });
  });

  it('page.extract 支持 selection / page 两种范围，缺失或非法范围拒绝', () => {
    expect(
      parseBrowserLiveClientMessage({
        ch: 'control',
        action: 'page.extract',
        scope: 'selection',
      }),
    ).toEqual({ ch: 'control', action: 'page.extract', scope: 'selection' });
    expect(
      parseBrowserLiveClientMessage({
        ch: 'control',
        action: 'page.extract',
        scope: 'page',
      }),
    ).toEqual({ ch: 'control', action: 'page.extract', scope: 'page' });
    expect(parseBrowserLiveClientMessage({ ch: 'control', action: 'page.extract' })).toBeNull();
    expect(
      parseBrowserLiveClientMessage({
        ch: 'control',
        action: 'page.extract',
        scope: 'body',
      }),
    ).toBeNull();
  });

  it('screencast.refresh 用于「静态页不再产帧」时强制补一帧', () => {
    expect(parseBrowserLiveClientMessage({ ch: 'control', action: 'screencast.refresh' })).toEqual({
      ch: 'control',
      action: 'screencast.refresh',
    });
  });

  it('screencast.start 支持 PNG 无损格式并拒绝未知格式', () => {
    expect(
      parseBrowserLiveClientMessage({
        ch: 'control',
        action: 'screencast.start',
        format: 'png',
      }),
    ).toEqual({ ch: 'control', action: 'screencast.start', format: 'png' });
    expect(
      parseBrowserLiveClientMessage({
        ch: 'control',
        action: 'screencast.start',
        format: 'webp',
      }),
    ).toBeNull();
  });

  it('滚动指标读取与拖动滚动条的控制动作', () => {
    expect(parseBrowserLiveClientMessage({ ch: 'control', action: 'scroll.metrics' })).toEqual({
      ch: 'control',
      action: 'scroll.metrics',
    });
    expect(parseBrowserLiveClientMessage({ ch: 'control', action: 'scrollTo', y: 320.5 })).toEqual({
      ch: 'control',
      action: 'scrollTo',
      y: 320.5,
    });

    // 非有限数 / 非数字一律拒绝：不能让 NaN / Infinity 流进 CDP 的滚动表达式。
    expect(parseBrowserLiveClientMessage({ ch: 'control', action: 'scrollTo' })).toBeNull();
    expect(
      parseBrowserLiveClientMessage({ ch: 'control', action: 'scrollTo', y: '20' }),
    ).toBeNull();
    expect(
      parseBrowserLiveClientMessage({
        ch: 'control',
        action: 'scrollTo',
        y: Number.POSITIVE_INFINITY,
      }),
    ).toBeNull();
  });
});

describe('browser-live 输入消息解析', () => {
  it('输入法整段文本走 kind=text，空文本拒绝', () => {
    expect(
      parseBrowserLiveClientMessage({ ch: 'input', kind: 'text', text: '你好，世界' }),
    ).toEqual({
      ch: 'input',
      kind: 'text',
      text: '你好，世界',
    });
    expect(parseBrowserLiveClientMessage({ ch: 'input', kind: 'text', text: '' })).toBeNull();
    expect(parseBrowserLiveClientMessage({ ch: 'input', kind: 'text', text: 42 })).toBeNull();
  });

  /**
   * 鼠标移动的按键位掩码。
   *
   * CDP 靠它区分「带按下的拖动」与「悬停移动」；网关是白名单式重建消息，不显式
   * 解析就会被丢掉，前端发的 `buttons` 永远到不了 Chromium——拖选文本在第一次
   * 移动后中断（现场就是「跟手一下就断」）。
   */
  it('鼠标移动透传按键位掩码，非法掩码整条拒绝', () => {
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'mouse',
        type: 'mouseMoved',
        x: 12,
        y: 34,
        buttons: 1,
      }),
    ).toEqual({ ch: 'input', kind: 'mouse', type: 'mouseMoved', x: 12, y: 34, buttons: 1 });

    // 0（松开 / 悬停）也是合法值：必须能表达「明确没有按键」。
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'mouse',
        type: 'mouseMoved',
        x: 1,
        y: 2,
        buttons: 0,
      }),
    ).toEqual({ ch: 'input', kind: 'mouse', type: 'mouseMoved', x: 1, y: 2, buttons: 0 });

    // 只有三位有意义（左 / 右 / 中）。
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'mouse',
        type: 'mouseMoved',
        x: 1,
        y: 2,
        buttons: 8,
      }),
    ).toBeNull();
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'mouse',
        type: 'mouseMoved',
        x: 1,
        y: 2,
        buttons: 1.5,
      }),
    ).toBeNull();
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'mouse',
        type: 'mouseMoved',
        x: 1,
        y: 2,
        buttons: '1',
      }),
    ).toBeNull();

    // 老客户端不带该字段：保持原语义（不额外补 0，交给 CDP 缺省）。
    expect(
      parseBrowserLiveClientMessage({ ch: 'input', kind: 'mouse', type: 'mouseMoved', x: 1, y: 2 }),
    ).toEqual({ ch: 'input', kind: 'mouse', type: 'mouseMoved', x: 1, y: 2 });
  });

  it('modifiers 只接受 CDP 的 0–15 位掩码', () => {
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'key',
        type: 'keyDown',
        key: 'Enter',
        modifiers: 8,
      }),
    ).toEqual({ ch: 'input', kind: 'key', type: 'keyDown', key: 'Enter', modifiers: 8 });

    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'key',
        type: 'keyDown',
        modifiers: 16,
      }),
    ).toBeNull();
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'key',
        type: 'keyDown',
        modifiers: 1.5,
      }),
    ).toBeNull();
  });

  it('编辑命令只在合法时透传（条数与长度受限）', () => {
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'key',
        type: 'keyDown',
        key: 'a',
        commands: ['selectAll'],
      }),
    ).toEqual({
      ch: 'input',
      kind: 'key',
      type: 'keyDown',
      key: 'a',
      commands: ['selectAll'],
    });

    // 空数组 / 超长命令 / 非字符串都不能透传进 CDP。
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'key',
        type: 'keyDown',
        commands: [],
      }),
    ).toBeNull();
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'key',
        type: 'keyDown',
        commands: ['x'.repeat(33)],
      }),
    ).toBeNull();
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'key',
        type: 'keyDown',
        commands: [1],
      }),
    ).toBeNull();
  });

  it('触摸消息解析：触点白名单重建并校验上限', () => {
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'touch',
        type: 'touchStart',
        points: [{ id: 0, x: 12.5, y: 34, radiusX: 4, radiusY: 4, force: 0.5 }],
      }),
    ).toEqual({
      ch: 'input',
      kind: 'touch',
      type: 'touchStart',
      points: [{ id: 0, x: 12.5, y: 34, radiusX: 4, radiusY: 4, force: 0.5 }],
    });

    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'touch',
        type: 'touchEnd',
        points: [],
      }),
    ).toEqual({ ch: 'input', kind: 'touch', type: 'touchEnd', points: [] });

    // iOS Safari 的 Touch.identifier 可能是较大整数：只拒绝小数 / 负数 / 越界。
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'touch',
        type: 'touchStart',
        points: [{ id: 123456789, x: 1, y: 2 }],
      }),
    ).toEqual({
      ch: 'input',
      kind: 'touch',
      type: 'touchStart',
      points: [{ id: 123456789, x: 1, y: 2 }],
    });

    // 未知类型 / 非法坐标 / 非法 id / 超过触点上限 / cancel 带触点 → 整条拒绝。
    expect(
      parseBrowserLiveClientMessage({ ch: 'input', kind: 'touch', type: 'tap', points: [] }),
    ).toBeNull();
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'touch',
        type: 'touchStart',
        points: [{ x: '1', y: 2 }],
      }),
    ).toBeNull();
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'touch',
        type: 'touchStart',
        points: [{ id: 1.5, x: 1, y: 2 }],
      }),
    ).toBeNull();
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'touch',
        type: 'touchStart',
        points: Array.from({ length: 6 }, (_, id) => ({ id, x: id, y: id })),
      }),
    ).toBeNull();
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'touch',
        type: 'touchCancel',
        points: [{ x: 1, y: 2 }],
      }),
    ).toBeNull();
    expect(
      parseBrowserLiveClientMessage({
        ch: 'input',
        kind: 'touch',
        type: 'touchMove',
        points: 'nope',
      }),
    ).toBeNull();
    // touchStart / touchMove 空触点没有合法语义；touchEnd / touchCancel 空触点才合法。
    expect(
      parseBrowserLiveClientMessage({ ch: 'input', kind: 'touch', type: 'touchStart', points: [] }),
    ).toBeNull();
    expect(
      parseBrowserLiveClientMessage({ ch: 'input', kind: 'touch', type: 'touchMove', points: [] }),
    ).toBeNull();
  });
});
