// @vitest-environment jsdom

import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RefObject } from 'react';
import {
  TEXTAREA_MAX_HEIGHT_FALLBACK_PX,
  TEXTAREA_MAX_HEIGHT_VAR,
  resolveTextareaMaxHeight,
  useComposerTextareaAutosize,
} from './use-composer-textarea-autosize.js';

/**
 * 造一个 scrollHeight 可控的 textarea。
 *
 * jsdom 不做布局，`scrollHeight` 恒为 0，而自动高度的全部行为都由它驱动，
 * 所以必须显式注入。用 `defineProperty` 而不是赋值：该属性是只读 getter。
 */
function createTextarea(scrollHeight: number): HTMLTextAreaElement {
  const textarea = document.createElement('textarea');
  Object.defineProperty(textarea, 'scrollHeight', { value: scrollHeight, configurable: true });
  document.body.appendChild(textarea);
  return textarea;
}

/**
 * 让 `getComputedStyle` 只回答高度上限这一个变量，其余返回空串。
 *
 * 走 stub 而不是给元素内联 `setProperty`：jsdom 对自定义属性的计算值支持不可靠，
 * 而这里要断言的恰恰是「读到什么就按什么算」这条分支。
 */
function stubMaxHeightVar(value: string | null): void {
  vi.spyOn(window, 'getComputedStyle').mockImplementation(
    () =>
      ({
        getPropertyValue: (name: string) => (name === TEXTAREA_MAX_HEIGHT_VAR ? (value ?? '') : ''),
      }) as unknown as CSSStyleDeclaration,
  );
}

function renderAutosize(textarea: HTMLTextAreaElement, value: string) {
  const ref: RefObject<HTMLTextAreaElement | null> = { current: textarea };
  return renderHook(({ text }: { text: string }) => useComposerTextareaAutosize(ref, text), {
    initialProps: { text: value },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('resolveTextareaMaxHeight', () => {
  it('读取 CSS 变量里的当前上限', () => {
    stubMaxHeightVar('200px');
    expect(resolveTextareaMaxHeight(createTextarea(0))).toBe(200);
  });

  it('变量缺失时回退到兜底值', () => {
    stubMaxHeightVar(null);
    expect(resolveTextareaMaxHeight(createTextarea(0))).toBe(TEXTAREA_MAX_HEIGHT_FALLBACK_PX);
  });

  it('变量值非法时回退到兜底值', () => {
    for (const bad of ['', '0', '0px', 'auto', 'abc']) {
      stubMaxHeightVar(bad);
      expect(resolveTextareaMaxHeight(createTextarea(0))).toBe(TEXTAREA_MAX_HEIGHT_FALLBACK_PX);
    }
  });
});

describe('useComposerTextareaAutosize', () => {
  it('内容未超过上限时高度贴合内容且不出滚动条', () => {
    stubMaxHeightVar('280px');
    const textarea = createTextarea(120);

    renderAutosize(textarea, '短内容');

    expect(textarea.style.height).toBe('120px');
    expect(textarea.style.overflowY).toBe('hidden');
  });

  it('内容超过上限时高度被钳到上限并出现滚动条', () => {
    stubMaxHeightVar('280px');
    const textarea = createTextarea(400);

    renderAutosize(textarea, '长内容');

    expect(textarea.style.height).toBe('280px');
    expect(textarea.style.overflowY).toBe('auto');
  });

  it('上限取自 CSS 变量：小屏 200px 档不得按 280px 判定', () => {
    // 回归点：旧实现用 TS 常量 280 判 overflowY，而 CSS 断点把 max-height 调到 200，
    // 于是 240px 的内容被 CSS 裁掉却没有滚动条（内容静默丢失）。
    stubMaxHeightVar('200px');
    const textarea = createTextarea(240);

    renderAutosize(textarea, '超过小屏上限的内容');

    expect(textarea.style.height).toBe('200px');
    expect(textarea.style.overflowY).toBe('auto');
  });

  it('矮视口 140px 档同样生效', () => {
    stubMaxHeightVar('140px');
    const textarea = createTextarea(300);

    renderAutosize(textarea, '横屏矮视口内容');

    expect(textarea.style.height).toBe('140px');
    expect(textarea.style.overflowY).toBe('auto');
  });

  it('读不到变量时按兜底上限处理', () => {
    stubMaxHeightVar(null);
    const textarea = createTextarea(400);

    renderAutosize(textarea, '长内容');

    expect(textarea.style.height).toBe('280px');
    expect(textarea.style.overflowY).toBe('auto');
  });

  it('内容变化后重新量取高度', () => {
    stubMaxHeightVar('280px');
    const textarea = createTextarea(80);
    const view = renderAutosize(textarea, '一行');

    expect(textarea.style.height).toBe('80px');

    Object.defineProperty(textarea, 'scrollHeight', { value: 360, configurable: true });
    view.rerender({ text: '一行\n两行\n三行' });

    expect(textarea.style.height).toBe('280px');
    expect(textarea.style.overflowY).toBe('auto');
  });

  it('窗口尺寸变化后按新的上限重算（断点切换）', async () => {
    // 同一个静默丢内容的形状：内容没变，但断点把上限调低了。
    stubMaxHeightVar('280px');
    const textarea = createTextarea(240);
    renderAutosize(textarea, '长内容');

    expect(textarea.style.height).toBe('240px');
    expect(textarea.style.overflowY).toBe('hidden');

    // 缩到矮视口：上限变成 140px。
    // 用 waitFor 而不是固定 sleep：重算是 rAF 驱动的，全量并行跑时
    // 帧回调会被推迟，写死 50ms 在本地单跑能过、在 CI 上就是随机失败。
    stubMaxHeightVar('140px');
    window.dispatchEvent(new Event('resize'));

    await waitFor(() => {
      expect(textarea.style.height).toBe('140px');
    });
    expect(textarea.style.overflowY).toBe('auto');
  });

  it('卸载后不再响应 resize', async () => {
    stubMaxHeightVar('280px');
    const textarea = createTextarea(120);
    const view = renderAutosize(textarea, '短内容');
    view.unmount();

    stubMaxHeightVar('140px');
    textarea.style.height = '999px';
    window.dispatchEvent(new Event('resize'));
    // 这条断言的是「什么都没发生」，只能等一个窗口；两帧以上足够。
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(textarea.style.height).toBe('999px');
  });

  it('支持 field-sizing 时跳过内联高度，只按上限切换滚动条', () => {
    stubMaxHeightVar('280px');
    vi.stubGlobal('CSS', { supports: () => true });
    const textarea = createTextarea(400);

    renderAutosize(textarea, '长内容');

    expect(textarea.style.height).toBe('');
    expect(textarea.style.overflowY).toBe('auto');
  });

  it('支持 field-sizing 且内容未超限时不出滚动条', () => {
    stubMaxHeightVar('280px');
    vi.stubGlobal('CSS', { supports: () => true });
    const textarea = createTextarea(120);

    renderAutosize(textarea, '短内容');

    expect(textarea.style.height).toBe('');
    expect(textarea.style.overflowY).toBe('hidden');
  });

  it('ref 未挂载时不抛错', () => {
    stubMaxHeightVar('280px');
    const ref: RefObject<HTMLTextAreaElement | null> = { current: null };

    expect(() => {
      renderHook(() => useComposerTextareaAutosize(ref, '内容'));
    }).not.toThrow();
  });
});
