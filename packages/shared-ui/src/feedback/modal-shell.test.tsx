// @vitest-environment jsdom

/**
 * 弹窗外壳的尺寸 / 关闭契约。
 *
 * 这套断言针对的是一个**已经发生过多次**的缺陷：模态框内容一多就把卡片撑到超屏，
 * 关闭按钮被挤出视口，而弹窗又只支持「点按钮关闭」——于是彻底关不掉（移动端只能刷新）。
 *
 * jsdom 不做布局计算，所以这里断言的是「保证布局正确的那些样式与规则存在」：
 * - 卡片必须有高度上限（注入的 `<style>` 里 `max-height: calc(100dvh - 2 * padding)`）；
 * - 只有内容区滚动（`overflowY: auto` + `minHeight: 0`，缺后者 flex 布局根本不滚）；
 * - 头脚不参与压缩（`flex: 0 0 auto`），内容再长按钮也点得到；
 * - Esc / 点击遮罩恒可关闭，且叠层时只有最上层响应。
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEffect, useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ModalBody, ModalFooter, ModalHeader, ModalShell } from './modal-shell.js';

afterEach(() => {
  cleanup();
});

/** 找到注入的样式表文本（ModalShell 用 `<style>` 提供 dvh 回落与动画）。 */
function readInjectedStyles(): string {
  return Array.from(document.querySelectorAll('style'))
    .map((node) => node.textContent ?? '')
    .join('\n');
}

describe('ModalShell', () => {
  it('卡片有高度上限，且只有内容区滚动', () => {
    render(
      <ModalShell ariaLabel="长内容" onDismiss={vi.fn()} maxWidth={520}>
        <ModalHeader>标题</ModalHeader>
        <ModalBody>正文</ModalBody>
        <ModalFooter>按钮</ModalFooter>
      </ModalShell>,
    );

    const card = screen.getByRole('dialog');
    expect(card.getAttribute('aria-modal')).toBe('true');
    // 卡片自身是 flex 列 + 裁掉溢出：高度上限由注入的 CSS 提供。
    expect(card.style.display).toBe('flex');
    expect(card.style.flexDirection).toBe('column');
    expect(card.style.overflow).toBe('hidden');
    expect(card.style.maxHeight).toBe('');
    // 居中靠 auto margin，**不靠 overlay 的 justify-content: center**：
    // 后者在内容超高时会把顶部推出可视区且滚不到（本文件要解决的就是这个）。
    expect(card.style.marginTop).toBe('auto');
    expect(card.style.marginBottom).toBe('auto');
    // 让调用方能在卡内 absolute 定位（例如右上角关闭按钮）。
    expect(card.style.position).toBe('relative');

    const body = card.querySelector('[data-modal-body]') as HTMLElement;
    // minHeight: 0 与 overflowY: auto 是一对：少了前者滚动区永远不会出现。
    // （jsdom 会把无单位 0 归一化成 `0px`。）
    expect(body.style.overflowY).toBe('auto');
    expect(body.style.minHeight).toBe('0px');
    expect(body.style.flex).toBe('1 1 auto');

    const header = card.querySelector('[data-modal-header]') as HTMLElement;
    const footer = card.querySelector('[data-modal-footer]') as HTMLElement;
    expect(header.style.flex).toBe('0 0 auto');
    expect(footer.style.flex).toBe('0 0 auto');

    const styles = readInjectedStyles();
    // dvh 不支持时靠前一条 vh 规则兜底，因此两条都必须存在。
    expect(styles).toContain('max-height: calc(100dvh - 48px)');
    expect(styles).toContain('max-height: calc(100vh - 48px)');
    // 小屏缩小遮罩内边距并同步放开上限，否则窄屏上按钮仍会被挤出去。
    expect(styles).toContain('@media (max-width: 480px)');
  });

  it('调用方可以用 maxHeight 覆盖高度上限（固定高度的面板）', () => {
    render(
      <ModalShell ariaLabel="固定高度" onDismiss={vi.fn()} maxHeight="min(70vh, 640px)">
        <ModalBody>正文</ModalBody>
      </ModalShell>,
    );

    expect(screen.getByRole('dialog').style.maxHeight).toBe('min(70vh, 640px)');
  });

  it('Esc 关闭；叠层时只有最上层响应', () => {
    const onDismissBottom = vi.fn();
    const onDismissTop = vi.fn();

    render(
      <ModalShell ariaLabel="底层" onDismiss={onDismissBottom}>
        <ModalBody>底层内容</ModalBody>
      </ModalShell>,
    );
    render(
      <ModalShell ariaLabel="顶层" onDismiss={onDismissTop}>
        <ModalBody>顶层内容</ModalBody>
      </ModalShell>,
    );

    fireEvent.keyDown(window, { key: 'Escape' });

    // 一次 Esc 只关最上层：两个都响应会把「确认框 + 业务弹窗」一起关掉，
    // 而底层弹窗的调用方还在 await 用户的回答。
    expect(onDismissTop).toHaveBeenCalledTimes(1);
    expect(onDismissBottom).not.toHaveBeenCalled();
  });

  it('栈顶卸载后，底层重新响应 Esc（栈必须清理干净）', () => {
    const onDismissBottom = vi.fn();
    const onDismissTop = vi.fn();

    render(
      <ModalShell ariaLabel="底层" onDismiss={onDismissBottom}>
        <ModalBody>底层内容</ModalBody>
      </ModalShell>,
    );
    const top = render(
      <ModalShell ariaLabel="顶层" onDismiss={onDismissTop}>
        <ModalBody>顶层内容</ModalBody>
      </ModalShell>,
    );

    top.unmount();
    fireEvent.keyDown(window, { key: 'Escape' });

    // 栈里残留已卸载的 id 会让 Esc 永远落到一个「死」弹窗上，底层就此失去键盘关闭能力。
    expect(onDismissBottom).toHaveBeenCalledTimes(1);
    expect(onDismissTop).not.toHaveBeenCalled();
  });

  it('点击遮罩关闭，点卡片不关闭', () => {
    const onDismiss = vi.fn();
    render(
      <ModalShell ariaLabel="遮罩" onDismiss={onDismiss} overlayTestId="shell-overlay">
        <ModalBody>正文</ModalBody>
      </ModalShell>,
    );

    fireEvent.click(screen.getByRole('dialog'));
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('shell-overlay'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('不传 onDismiss 时 Esc 与遮罩都不生效（锁屏这类不该被随手关掉）', () => {
    render(
      <ModalShell ariaLabel="锁屏" overlayTestId="shell-overlay">
        <ModalBody>正文</ModalBody>
      </ModalShell>,
    );

    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByTestId('shell-overlay'));

    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('打开时焦点进入弹窗内第一个可聚焦元素，关闭后归还触发元素', () => {
    const trigger = document.createElement('button');
    trigger.textContent = '打开弹窗';
    document.body.appendChild(trigger);
    trigger.focus();

    const view = render(
      <ModalShell ariaLabel="焦点" onDismiss={vi.fn()}>
        <ModalBody>
          <button type="button">第一个</button>
          <button type="button">第二个</button>
        </ModalBody>
      </ModalShell>,
    );

    expect(document.activeElement).toBe(screen.getByText('第一个'));

    view.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('卡内没有可聚焦元素时焦点落到卡片本身', () => {
    render(
      <ModalShell ariaLabel="无按钮" onDismiss={vi.fn()}>
        <ModalBody>纯文本</ModalBody>
      </ModalShell>,
    );

    expect(document.activeElement).toBe(screen.getByRole('dialog'));
  });

  it('调用方自己已聚焦卡内元素时不覆盖（app-dialogs 聚焦取消按钮的场景）', () => {
    function FocusCancelOnMount() {
      const ref = useRef<HTMLButtonElement>(null);
      useEffect(() => {
        ref.current?.focus();
      }, []);
      return (
        <button ref={ref} type="button">
          取消
        </button>
      );
    }

    render(
      <ModalShell ariaLabel="不覆盖" onDismiss={vi.fn()}>
        <ModalBody>
          <FocusCancelOnMount />
          <button type="button">确认</button>
        </ModalBody>
      </ModalShell>,
    );

    expect(document.activeElement).toBe(screen.getByText('取消'));
  });

  it('Tab 在弹窗内循环（末尾 → 开头；开头 Shift+Tab → 末尾）', () => {
    render(
      <ModalShell ariaLabel="循环" onDismiss={vi.fn()}>
        <ModalBody>
          <button type="button">第一个</button>
          <button type="button">第二个</button>
        </ModalBody>
      </ModalShell>,
    );

    const first = screen.getByText('第一个');
    const second = screen.getByText('第二个');
    expect(document.activeElement).toBe(first);

    second.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(second);
  });

  it('叠层时只有最上层响应 Tab', () => {
    render(
      <ModalShell ariaLabel="底层" onDismiss={vi.fn()}>
        <ModalBody>
          <button type="button">底层按钮</button>
        </ModalBody>
      </ModalShell>,
    );
    render(
      <ModalShell ariaLabel="顶层" onDismiss={vi.fn()}>
        <ModalBody>
          <button type="button">顶层按钮</button>
        </ModalBody>
      </ModalShell>,
    );

    const topButton = screen.getByText('顶层按钮');
    expect(document.activeElement).toBe(topButton);

    fireEvent.keyDown(window, { key: 'Tab' });
    // 底层弹窗的陷阱若也响应，会把焦点抢到底层按钮上。
    expect(document.activeElement).toBe(topButton);
  });

  it('closeOnEscape=false 只挡 Esc，遮罩仍可关闭', () => {
    const onDismiss = vi.fn();
    render(
      <ModalShell
        ariaLabel="禁用 Esc"
        onDismiss={onDismiss}
        closeOnEscape={false}
        overlayTestId="shell-overlay"
      >
        <ModalBody>正文</ModalBody>
      </ModalShell>,
    );

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('shell-overlay'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
