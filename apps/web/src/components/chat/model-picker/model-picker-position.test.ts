import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isCoarsePointer,
  resolveFloatingPanelPosition,
  resolveFloatingViewport,
  type FloatingPanelViewport,
} from './model-picker-utils.js';

/**
 * 浮层定位的回归守卫。
 *
 * 这一组断言的都是「只有真机小屏 / 软键盘弹出时才看得出来」的几何契约：
 * 面板整体必须落在可见区域内，且必须在锚点上方。纯函数测试，不渲染 DOM。
 *
 * 背景：模型选择器与思考等级面板都是 `position: fixed` + 手算坐标，
 * 一旦按布局视口（`window.innerHeight`）而不是视觉视口计算，键盘弹出后
 * 面板底部会有一截压在键盘下面 —— 表现为「列表下面的模型点不到」。
 */

/** 给 `window` 装一个假的 visualViewport（jsdom 本身不实现）。 */
function stubVisualViewport(viewport: FloatingPanelViewport | null): void {
  if (viewport === null) {
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: undefined });
    return;
  }
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: {
      offsetLeft: viewport.left,
      offsetTop: viewport.top,
      width: viewport.width,
      height: viewport.height,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    },
  });
}

afterEach(() => {
  stubVisualViewport(null);
  vi.unstubAllGlobals();
});

/** 断言面板整体落在视口内（留出 12px 安全边距）。 */
function expectInsideViewport(
  position: { top: number; left: number; maxHeight: number },
  viewport: FloatingPanelViewport,
  panelWidth: number,
): void {
  const margin = 12;
  expect(position.top).toBeGreaterThanOrEqual(viewport.top + margin - 0.001);
  expect(position.top + position.maxHeight).toBeLessThanOrEqual(
    viewport.top + viewport.height - margin + 0.001,
  );
  expect(position.left).toBeGreaterThanOrEqual(viewport.left + margin - 0.001);
  expect(position.left + panelWidth).toBeLessThanOrEqual(
    viewport.left + viewport.width - margin + 0.001,
  );
}

describe('resolveFloatingViewport', () => {
  it('有 visualViewport 时优先用它（软键盘只改视觉视口）', () => {
    stubVisualViewport({ left: 0, top: 120, width: 375, height: 340 });
    // 布局视口仍是整屏，绝不能拿它当可用空间。
    window.innerWidth = 375;
    window.innerHeight = 667;

    expect(resolveFloatingViewport()).toEqual({ left: 0, top: 120, width: 375, height: 340 });
  });

  it('没有 visualViewport 时回落到 innerWidth / innerHeight', () => {
    stubVisualViewport(null);
    window.innerWidth = 1024;
    window.innerHeight = 768;

    expect(resolveFloatingViewport()).toEqual({ left: 0, top: 0, width: 1024, height: 768 });
  });
});

describe('resolveFloatingPanelPosition 在窄视口 / 软键盘下不溢出', () => {
  const phone: FloatingPanelViewport = { left: 0, top: 0, width: 375, height: 667 };

  it('375 屏：按压缩后的宽度贴右边距，而不是被夹到左边距后空出一块', () => {
    // 面板 CSS 上是 `max-width: min(400px, calc(100vw - 24px))`，375 屏实际 351。
    const position = resolveFloatingPanelPosition(
      { left: 250, right: 350, top: 620, bottom: 644 },
      400,
      460,
      'end',
      true,
      phone,
    );

    expectInsideViewport(position, phone, 351);
    // 右边缘贴着 375 - 12 = 363，说明确实是按压缩宽度算的。
    expect(position.left + 351).toBeCloseTo(363, 0);
  });

  it('320 屏（iPhone SE 一代）：面板不得撑破视口', () => {
    const tiny: FloatingPanelViewport = { left: 0, top: 0, width: 320, height: 568 };
    const position = resolveFloatingPanelPosition(
      { left: 200, right: 300, top: 520, bottom: 544 },
      400,
      460,
      'end',
      true,
      tiny,
    );

    expectInsideViewport(position, tiny, 296);
  });

  it('软键盘弹出（视觉视口变矮）：maxHeight 跟着收，面板整体仍在键盘之上', () => {
    // 键盘占掉下半屏：可见区域只剩 0..340，输入框贴在 320 附近。
    const keyboard: FloatingPanelViewport = { left: 0, top: 0, width: 375, height: 340 };
    const position = resolveFloatingPanelPosition(
      { left: 250, right: 350, top: 300, bottom: 324 },
      400,
      460,
      'end',
      true,
      keyboard,
    );

    expectInsideViewport(position, keyboard, 351);
    // 必须是「在锚点上方」：面板底边不越过锚点顶边。
    expect(position.top + position.maxHeight).toBeLessThanOrEqual(300);
    expect(position.maxHeight).toBeLessThan(460);
  });

  it('iOS 把页面顶起（offsetTop > 0）时坐标跟着平移', () => {
    const shifted: FloatingPanelViewport = { left: 0, top: 200, width: 375, height: 400 };
    const position = resolveFloatingPanelPosition(
      { left: 250, right: 350, top: 560, bottom: 584 },
      400,
      460,
      'end',
      true,
      shifted,
    );

    expectInsideViewport(position, shifted, 351);
    expect(position.top).toBeGreaterThanOrEqual(200);
  });

  it('极矮视口（横屏 + 键盘）下 160px 下限不会把面板顶出视口', () => {
    const squat: FloatingPanelViewport = { left: 0, top: 0, width: 640, height: 180 };
    const position = resolveFloatingPanelPosition(
      { left: 400, right: 500, top: 150, bottom: 174 },
      400,
      460,
      'end',
      true,
      squat,
    );

    expectInsideViewport(position, squat, 400);
  });
});

describe('isCoarsePointer', () => {
  it('pointer: coarse 命中时返回 true（触屏）', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({ matches: query === '(pointer: coarse)' })),
    );
    expect(isCoarsePointer()).toBe(true);
  });

  it('精细指针（桌面）返回 false，面板保持自动聚焦', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: false })),
    );
    expect(isCoarsePointer()).toBe(false);
  });

  it('环境没有 matchMedia 时不抛错', () => {
    vi.stubGlobal('matchMedia', undefined);
    expect(isCoarsePointer()).toBe(false);
  });
});
